// SPDX-License-Identifier: MPL-2.0

import { createRoot, getOwner, onCleanup } from "solid-js";
import type { WorkspaceStartupWindow } from "./type.ts";
import {
  WORKSPACE_EMPTY_DEFAULT_ID,
  WORKSPACE_TAB_ATTRIBUTION_ID,
} from "./workspaces-static-names.ts";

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
  migrate: (canStart: () => boolean) => Promise<void>,
  activate: () => void,
): Promise<void> {
  if (win.closed || !available()) return;
  const owner = getOwner();
  const canceled = Promise.withResolvers<void>();
  let disposed = false;
  let disposeActivation: (() => void) | undefined;
  onCleanup(() => {
    disposed = true;
    canceled.resolve();
    disposeActivation?.();
  });

  const milestones = [
    win.delayedStartupPromise,
    win.SessionStore.promiseInitialized,
    win.SessionStore.promiseAllWindowsRestored,
  ];
  if (milestones.some((promise) => typeof promise?.then !== "function")) {
    throw new Error("Missing Workspaces startup prerequisite");
  }
  await Promise.race([Promise.all(milestones), canceled.promise]);
  const canStart = () =>
    !disposed && !win.closed && available() &&
    Boolean(win.gBrowser?.selectedTab) &&
    win.gBrowser.tabs.includes(win.gBrowser.selectedTab);
  if (!canStart()) return;
  await Promise.race([migrate(canStart), canceled.promise]);
  if (!canStart()) return;

  // The promise callback has no Solid owner. Dispose this child on unload,
  // hot replacement and partial initialization failure, without retrying.
  try {
    createRoot((dispose) => {
      disposeActivation = dispose;
      activate();
    }, owner);
  } catch (error) {
    const cleanup = disposeActivation;
    disposeActivation = undefined;
    cleanup?.();
    throw error;
  }
}
