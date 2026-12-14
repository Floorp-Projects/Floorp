// SPDX-License-Identifier: MPL-2.0

import { createRoot, getOwner, onCleanup } from "solid-js";
import type { WorkspaceStartupWindow } from "./type.ts";
import {
  WORKSPACE_EMPTY_DEFAULT_ID,
  WORKSPACE_TAB_ATTRIBUTION_ID,
} from "./workspaces-static-names.ts";

// Measurement bound for the existing dev-only tab-session experiment.
// A normal profile can legitimately take longer to restore.
const TRIAL_STARTUP_MS = 15000;
function tabSessionTrial(): boolean {
  if (import.meta.env.MODE !== "dev" && import.meta.env.MODE !== "test") {
    return false;
  }
  const mode = Services.prefs.getStringPref("nora.startup.mode", "");
  return (mode === "dev" || mode === "test") &&
    Services.prefs.getBoolPref("nora.dev.workspace_tab_session", false);
}

/** Called only for a store with zero records. Tabbrowser can copy the initial
 * defaultID onto restored tabs without membership before Workspaces starts. */
export function canCreateInitialWorkspace(
  defaultID: string,
  order: readonly string[],
  tabs: readonly Pick<XULElement, "getAttribute">[],
): boolean {
  return defaultID === WORKSPACE_EMPTY_DEFAULT_ID && order.length === 0 &&
    tabs.every((tab) => {
      const id = tab.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID);
      return id === null || id === WORKSPACE_EMPTY_DEFAULT_ID;
    });
}

/**
 * The profile-wide SessionStore milestones cannot establish that this window
 * is ready. In particular, TabOpen may precede restored workspace attributes
 * (#2343). Never use a partial tab list as input to migration or first run.
 */
export async function startWorkspacesAfterRestore(
  win: WorkspaceStartupWindow,
  available: () => boolean,
  migrate: (canStart: () => boolean, signal: AbortSignal) => Promise<void>,
  activate: () => void,
  trial = tabSessionTrial(),
): Promise<void> {
  if (win.closed || !available()) return;
  const owner = getOwner();
  // Migration may already have acquired a Core tab session by the time
  // readiness is invalidated. Its lease belongs to this startup attempt
  // until activation succeeds, then to the component's lifetime.
  const lifetime = new AbortController();
  const canceled = Promise.withResolvers<void>();
  let disposed = false;
  let activated = false;
  let disposeActivation: (() => void) | undefined;
  const cancel = () => {
    disposed = true;
    canceled.resolve();
    lifetime.abort();
  };
  onCleanup(() => {
    cancel();
    // Activation can synchronously dispose the parent. In that case its
    // child may still be registering cleanup callbacks on the same stack.
    if (activated) disposeActivation?.();
  });

  let timer: number | undefined;
  let timedOut = false;
  const deadline = trial ? win.performance.now() + TRIAL_STARTUP_MS : undefined;
  const inTime = () =>
    deadline === undefined || win.performance.now() < deadline;
  const interrupted = () => {
    if (timedOut || (!disposed && !inTime())) {
      throw new Error("Workspaces startup deadline exceeded");
    }
    return disposed || win.closed;
  };
  try {
    win.addEventListener("unload", cancel);
    if (trial) {
      timer = win.setTimeout(() => {
        timedOut = true;
        cancel();
      }, TRIAL_STARTUP_MS);
    }
    const milestones = [
      win.delayedStartupPromise,
      win.SessionStore.promiseInitialized,
      win.SessionStore.promiseAllWindowsRestored,
    ];
    if (milestones.some((promise) => typeof promise?.then !== "function")) {
      throw new Error("Missing Workspaces startup prerequisite");
    }
    await Promise.race([Promise.all(milestones), canceled.promise]);
    if (interrupted()) return;

    // Only a subsequent full restore retires this migration. A lazy tab
    // produces Busy/Ready without replacing the window's session.
    win.addEventListener("SSWindowRestoring", cancel);
    const browser = win.gBrowser;
    const current = () => {
      const ready = !disposed && !win.closed && available() &&
        win.gBrowser === browser && Boolean(browser?.selectedTab) &&
        browser.tabs.includes(browser.selectedTab);
      // A pref or native getter can synchronously deliver SSWindowRestoring
      // and still return a valid value from the previous window session.
      return ready && !disposed;
    };
    if (!current()) return;
    // Once a migration has observed an invalid input it may have skipped
    // reading the legacy file or publishing the destination. A later Ready
    // cannot turn that attempt into a successful first run.
    let interruptedMigration = false;
    const canMigrate = () => {
      if (!interruptedMigration && (!current() || !inTime())) {
        interruptedMigration = true;
      }
      return !interruptedMigration;
    };
    await Promise.race([
      migrate(canMigrate, lifetime.signal),
      canceled.promise,
    ]);
    if (interrupted() || interruptedMigration || !current()) return;

    // The promise callback has no Solid owner. Dispose this child on unload,
    // hot replacement and partial initialization failure, without retrying.
    createRoot((dispose) => {
      disposeActivation = dispose;
      activate();
    }, owner);
    // A restore, a pref observer or a menu command can invalidate the
    // admission during construction. Transfer ownership only after return.
    if (interrupted() || !current()) return;
    activated = true;
  } finally {
    disposed = true;
    if (!activated) lifetime.abort();
    win.removeEventListener("unload", cancel);
    win.removeEventListener("SSWindowRestoring", cancel);
    if (timer !== undefined) win.clearTimeout(timer);
    if (!activated) {
      const cleanup = disposeActivation;
      disposeActivation = undefined;
      cleanup?.();
    }
  }
}
