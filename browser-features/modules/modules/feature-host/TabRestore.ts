// SPDX-License-Identifier: MPL-2.0

import {
  advanceTabRestore,
  type TabRestorePhase,
} from "../../common/tab-restore-phase.ts";

// SessionStore's startup promises stay resolved across later restores. A
// session opened by a Busy listener has already missed that notification.
// Core records only readiness, never a serialized window or its tab data.
interface RestoreState extends TabRestorePhase {
  registered: boolean;
  signal: AbortSignal;
}
const restores = new WeakMap<Document, RestoreState>();

// Core recovery stays usable with FeatureHost and the tab trial disabled.
// Watching a document grants no API access and retains no tab identifiers.
export function watchTabRestore(win: Window): Readonly<RestoreState> {
  const doc = win.document;
  const current = restores.get(doc);
  if (current) return current;
  const retirement = new AbortController();
  // Window registration can re-enter through another startup notification.
  // Reserve the document first, without granting observation or visibility.
  const state: RestoreState = {
    registered: false,
    phase: "ready",
    epoch: 0,
    signal: retirement.signal,
  };
  restores.set(doc, state);
  let detached = false;
  let registering = true;
  let watchingHide = false;
  const update = (event: Event) => {
    if (detached || event.target !== win || win.document !== doc) return;
    advanceTabRestore(state, event.type);
  };
  const onHide = (event: Event) => {
    // The same outer window can host a replacement chrome document.
    // Ignore content navigation and notifications from other documents.
    if (event.isTrusted && event.target === doc) detach();
  };
  const release = () => {
    // A failed registration may have missed Busy or left a listener behind.
    // Keep this document unavailable. A replacement gets its own tracker.
    for (
      const remove of [
        () => win.removeEventListener("SSWindowStateBusy", update, true),
        () => win.removeEventListener("SSWindowRestoring", update, true),
        () => win.removeEventListener("SSWindowStateReady", update, true),
        () => win.removeEventListener("unload", detach),
        () => {
          if (watchingHide) win.removeEventListener("pagehide", onHide, true);
        },
      ]
    ) {
      try {
        remove();
      } catch {
        // Invalidate before removal so even a surviving Ready is inert.
      }
    }
  };
  const detach = () => {
    if (detached) return;
    detached = true;
    state.registered = false;
    // Revoke access immediately, while the departing tab strip still exists.
    // An in-flight add may not have installed its listener yet. Remove all
    // listeners together when it returns, including if it throws.
    retirement.abort();
    if (!registering) release();
  };
  try {
    win.addEventListener("SSWindowStateBusy", update, true);
    win.addEventListener("SSWindowRestoring", update, true);
    win.addEventListener("SSWindowStateReady", update, true);
    win.addEventListener("unload", detach, { once: true });
    if (!detached) {
      watchingHide = true;
      win.addEventListener("pagehide", onHide, true);
    }
    if (win.closed || win.document !== doc) detach();
    if (!detached) state.registered = true;
    return state;
  } catch (error) {
    detach();
    throw error;
  } finally {
    registering = false;
    if (detached) release();
  }
}
