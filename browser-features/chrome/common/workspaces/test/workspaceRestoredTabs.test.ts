// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { createRoot } from "solid-js";
import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";
import {
  WORKSPACE_DATA_PREF_NAME,
  WORKSPACE_ENABLED_PREF_NAME,
  WORKSPACE_PENDING_EXIT_PREF_NAME,
  WORKSPACE_TAB_ATTRIBUTION_ID,
  WORKSPACED_CONFIG_PREF_NAME,
} from "../utils/workspaces-static-names.ts";
import { WorkspacesTabManager } from "../workspacesTabManager.tsx";
import type { WorkspacesDataManager } from "../workspacesDataManagerBase.tsx";
import type { WorkspaceIcons } from "../utils/workspace-icons.ts";
import type { TWorkspaceID } from "../utils/type.ts";

const id = "10000000-0000-0000-0000-000000000001" as TWorkspaceID;
const orphan = "10000000-0000-0000-0000-000000000002";

function managerFixture() {
  const calls: string[] = [];
  const data = {
    isWorkspaceID: (value: string) => value === id,
    getDefaultWorkspaceID: () => id,
    setCurrentWorkspaceID: (value: string) => calls.push(value),
    getSelectedWorkspaceID: () => {
      throw new Error("should not access stale data");
    },
  } as unknown as WorkspacesDataManager;
  return createRoot((dispose) => {
    const manager = new WorkspacesTabManager({} as WorkspaceIcons, data);
    manager.changeWorkspace = () => calls.push("switch");
    assert(!manager.ownsTabVisibility(), "no ownership before startup");
    // Keep the real window's visibility under its existing controller. Only
    // call the production visibility method when writes must be suppressed.
    const update = manager.updateTabsVisibility.bind(manager);
    manager.updateTabsVisibility = () => {};
    try {
      manager.initializeWorkspace();
    } catch (error) {
      dispose();
      throw error;
    }
    return { manager, calls, update, dispose };
  });
}

function preserveTabs() {
  const prefs = Services.prefs;
  const pending = WORKSPACE_PENDING_EXIT_PREF_NAME;
  const previous = prefs.prefHasUserValue(pending)
    ? prefs.getBoolPref(pending)
    : null;
  const selected = gBrowser.selectedTab;
  const tabs: XULElement[] = [];
  try {
    for (const value of [id, orphan, null]) {
      const tab = gBrowser.addTab("about:blank", {
        inBackground: true,
        triggeringPrincipal: Services.scriptSecurityManager
          .getSystemPrincipal(),
      });
      tabs.push(tab);
      if (value) tab.setAttribute(WORKSPACE_TAB_ATTRIBUTION_ID, value);
      else tab.removeAttribute(WORKSPACE_TAB_ATTRIBUTION_ID);
    }
    gBrowser.selectedTab = tabs[2];
    prefs.setBoolPref(pending, true);
    const { manager, calls, dispose } = managerFixture();
    dispose();
    assert(!manager.ownsTabVisibility(), "cleanup revokes ownership");
    assert(
      tabs.every((tab) => gBrowser.tabs.includes(tab)),
      "keep every restored blank",
    );
    assertEquals(gBrowser.selectedTab, tabs[2], "keep the restored selection");
    assertEquals(
      tabs[1].getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID),
      orphan,
      "retain membership",
    );
    assertEquals(calls.join(), id, "adopt the workspace without a user switch");
    assert(!prefs.getBoolPref(pending), "consume a successful pending exit");
  } finally {
    gBrowser.selectedTab = selected;
    for (const tab of tabs) {
      if (gBrowser.tabs.includes(tab)) gBrowser.removeTab(tab);
    }
    if (previous === null) prefs.clearUserPref(pending);
    else prefs.setBoolPref(pending, previous);
  }
}

function visibilityOwnership() {
  const prefs = Services.prefs;
  const enabled = WORKSPACE_ENABLED_PREF_NAME;
  const previous = prefs.getBoolPref(enabled, true);
  const original = prefs.getStringPref(WORKSPACE_DATA_PREF_NAME);
  const empty = JSON.stringify({
    defaultID: "00000000-0000-0000-0000-000000000000",
    data: [],
    order: [],
  });
  const tab = document.createXULElement("tab") as XULElement;
  let cleanup: (() => void) | undefined;
  try {
    prefs.setBoolPref(enabled, true);
    if (JSON.parse(original).data.length === 0) {
      prefs.setStringPref(
        WORKSPACE_DATA_PREF_NAME,
        JSON.stringify({
          defaultID: id,
          data: [[id, { name: "Restored", userContextId: 0 }]],
          order: [id],
        }),
      );
    }
    const { manager, update, dispose } = managerFixture();
    cleanup = dispose;
    tab.setAttribute(WORKSPACE_TAB_ATTRIBUTION_ID, id);
    assert(
      manager.ownsTabVisibility(tab),
      "valid restored membership is owned",
    );
    tab.setAttribute(WORKSPACE_TAB_ATTRIBUTION_ID, orphan);
    assert(
      !manager.ownsTabVisibility(tab),
      "orphan ownership remains available to Core",
    );
    for (const key of [WORKSPACE_DATA_PREF_NAME, WORKSPACED_CONFIG_PREF_NAME]) {
      const before = prefs.getStringPref(key);
      try {
        prefs.setStringPref(key, "{");
        assert(
          !manager.ownsTabVisibility(),
          "suspend on unreadable preferences",
        );
        update();
        assertEquals(
          prefs.getStringPref(key),
          "{",
          "preserve unreadable value",
        );
      } finally {
        prefs.setStringPref(key, before);
      }
      assert(manager.ownsTabVisibility(), "resume after repair");
    }
    const healthy = prefs.getStringPref(WORKSPACE_DATA_PREF_NAME);
    prefs.setStringPref(WORKSPACE_DATA_PREF_NAME, empty);
    assert(
      !manager.ownsTabVisibility(),
      "a live window cannot treat lost records as first run",
    );
    update();
    assertEquals(
      prefs.getStringPref(WORKSPACE_DATA_PREF_NAME),
      empty,
      "no synthetic default",
    );
    prefs.setStringPref(WORKSPACE_DATA_PREF_NAME, healthy);
    prefs.setBoolPref(enabled, false);
    assert(!manager.ownsTabVisibility(), "disabled manager yields ownership");
    update();
  } finally {
    cleanup?.();
    prefs.setStringPref(WORKSPACE_DATA_PREF_NAME, original);
    prefs.setBoolPref(enabled, previous);
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("workspaceRestoredTabs.test.ts", [
    {
      name: "pending exit preserves restored tabs and selection",
      fn: preserveTabs,
    },
    {
      name: "suspend visibility writes while unavailable",
      fn: visibilityOwnership,
    },
  ]);
}
