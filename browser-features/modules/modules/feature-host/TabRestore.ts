// SPDX-License-Identifier: MPL-2.0

// SessionStore's startup promises stay resolved across later restores. A
// session opened by a Busy listener has already missed that notification.
// Core records only readiness, never a serialized window or its tab data.
interface RestoreState {
  registered: boolean;
  phase: "ready" | "restoring" | "busy";
  epoch: number;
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
  let watchingHide = false;
  const update = (event: Event) => {
    if (detached || event.target !== win || win.document !== doc) return;
    if (event.type === "SSWindowRestoring") {
      // Gecko announces a full replacement before Busy. Close admission
      // in capture, before an earlier listener can reuse the old cursor.
      // Nested work within Busy gets no second Busy, only the outer Ready.
      if (state.phase === "ready") {
        state.phase = "restoring";
        state.epoch++;
      }
    } else if (event.type === "SSWindowStateBusy") {
      // A lazy tab may send Busy directly. Count a full restore only once.
      if (state.phase !== "restoring") state.epoch++;
      state.phase = "busy";
    } else if (state.phase === "busy") {
      state.phase = "ready";
    }
  };
  const onHide = (event: Event) => {
    // The same outer window can host a replacement chrome document.
    // Ignore content navigation and notifications from other documents.
    if (event.isTrusted && event.target === doc) detach();
  };
  const detach = () => {
    if (detached) return;
    detached = true;
    state.registered = false;
    // Release owned hides while the departing tab strip still exists.
    // Cancel pending sessions too, even if startup never finishes.
    retirement.abort();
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
  }
}
