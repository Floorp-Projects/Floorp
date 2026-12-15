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
import type { TWorkspaceID, WorkspaceStartupWindow } from "../utils/type.ts";
import { startWorkspacesAfterRestore } from "../utils/workspace-startup.ts";
import { withWindows } from "./workspace-last-tab-test-utils.ts";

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

function interruptedRegistration() {
  const calls: string[] = [];
  const { manager, dispose } = createRoot((dispose) => ({
    dispose,
    manager: new WorkspacesTabManager(
      {} as WorkspaceIcons,
      {} as WorkspacesDataManager,
    ),
  }));
  try {
    manager.onTabSessionEnd(() => calls.push("first"));
    manager.onTabSessionEnd(() => {
      calls.push("failed");
      throw new Error("test removal failure");
    });
    let interrupted: unknown;
    const error = new Error("late installation failed");
    try {
      manager.bindTabListener(
        () => {
          manager.cleanup();
          calls.push("registered");
          throw error;
        },
        () => calls.push("detached"),
      );
    } catch (reason) {
      interrupted = reason;
    }
    assert(interrupted === error, "the original installation still fails");
    let rejected = false;
    try {
      manager.bindTabListener(
        () => calls.push("late"),
        () => calls.push("unowned"),
      );
    } catch {
      rejected = true;
    }
    assert(rejected, "cannot subscribe to a retired window");
  } finally {
    dispose();
  }
  assertEquals(
    calls.join(),
    "failed,first,registered,detached",
    "finish a late installation, detach it once and never strand the earlier listener",
  );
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

async function managedStartup(
  stage: "entry" | "selection" | "apply" | "ready",
) {
  const prefs = Services.prefs;
  const pending = WORKSPACE_PENDING_EXIT_PREF_NAME;
  const enabled = WORKSPACE_ENABLED_PREF_NAME;
  const prior = [pending, enabled].map((key) =>
    prefs.prefHasUserValue(key) ? prefs.getBoolPref(key) : null
  );
  const original = prefs.getStringPref(WORKSPACE_DATA_PREF_NAME);
  let dispose: (() => void) | undefined;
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
    prefs.setBoolPref(pending, true);
    const lifetime = new AbortController();
    let busy = false;
    let selections = 0, applied = 0, published = 0, released = 0;
    const session: NonNullable<
      ConstructorParameters<typeof WorkspacesTabManager>[2]
    > = {
      signal: lifetime.signal,
      get current() {
        return !lifetime.signal.aborted && !busy;
      },
      restoreEpoch: 0,
      observe: () => ({ epoch: "test", cursor: "test", revision: 0, tabs: [] }),
      apply() {
        applied++;
        if (stage === "apply") throw new Error("APPLY_FAILED");
        return { revision: 0, durability: "memory" };
      },
      canMoveMember: () => false,
      selectMember() {
        throw new Error("unexpected tab selection during startup");
      },
      moveMember: () => false,
      assignMissingMember: () => false,
      assignOpenedMember: () => false,
      recordLastShown() {
        throw new Error("unexpected marker write during startup");
      },
      reserveArchiveRestore() {
        throw new Error("unexpected archive restoration during startup");
      },
      captureMove: () => {
        throw new Error("unexpected move during startup");
      },
      revealSplit: () => false,
      changes: () => [],
      close() {
        lifetime.abort();
      },
    };
    const data = {
      getSelectedWorkspaceID: () => id,
      setCurrentWorkspaceID() {
        selections++;
        if (stage === "selection") session.close();
      },
    } as unknown as WorkspacesDataManager;
    const startup = createRoot((cleanup) => ({
      cleanup,
      done: startWorkspacesAfterRestore(
        globalThis as unknown as WorkspaceStartupWindow,
        () => session.current,
        (_canStart, signal) => {
          signal.addEventListener("abort", () => {
            session.close();
            released++;
          }, { once: true });
          return Promise.resolve();
        },
        () => {
          const manager = new WorkspacesTabManager(
            {} as WorkspaceIcons,
            data,
            session,
          );
          // Don't adopt or rewrite any of the real browser's memberships.
          manager.getWorkspaceIdFromAttribute = () => id;
          if (stage === "entry") session.close();
          manager.initializeWorkspace();
          published++;
        },
        true,
      ),
    }));
    dispose = startup.cleanup;
    const reason = await startup.done.then(
      () => null,
      (error: unknown) => error,
    );
    if (stage !== "ready") {
      assertEquals(
        published,
        0,
        "an interrupted manager cannot publish the service",
      );
      assert(reason instanceof Error, "interruption reaches the startup owner");
      assertEquals(selections, stage === "entry" ? 0 : 1, "no late selection");
      assertEquals(applied, stage === "apply" ? 1 : 0, "no late application");
      assertEquals(released, 1, "owner releases partial startup");
      assert(
        session.signal.aborted,
        "an interrupted startup ends the tab session",
      );
      assert(prefs.getBoolPref(pending), "keep pending exit on interruption");
      return;
    }
    assertEquals(reason, null, "healthy startup");
    assertEquals(published, 1, "publish after a successful update");
    assert(!session.signal.aborted, "a published session remains live");
    assert(!prefs.getBoolPref(pending), "consume pending exit after startup");
    const ready = () =>
      globalThis.dispatchEvent(new Event("SSWindowStateReady"));
    const baseline = applied;
    for (let i = 0; i < 8; i++) ready();
    await Promise.resolve();
    assertEquals(applied, baseline + 1, "one refresh per burst");
    ready();
    busy = true;
    await Promise.resolve();
    assertEquals(
      applied,
      baseline + 1,
      "restore busy protects the next snapshot",
    );
    busy = false;
    ready();
    await Promise.resolve();
    assertEquals(applied, baseline + 2, "a later ready can refresh");
    ready();
    dispose();
    dispose = undefined;
    ready();
    await Promise.resolve();
    assertEquals(applied, baseline + 2, "no refresh after disposal");
    assertEquals(released, 1, "owner released once");
    assert(session.signal.aborted, "disposal ends the published session");
  } finally {
    dispose?.();
    if (prefs.getStringPref(WORKSPACE_DATA_PREF_NAME) !== original) {
      prefs.setStringPref(WORKSPACE_DATA_PREF_NAME, original);
    }
    [pending, enabled].forEach((key, i) => {
      const value = prior[i];
      if (value === null) prefs.clearUserPref(key);
      else prefs.setBoolPref(key, value);
    });
  }
}

async function openingMembership() {
  const pref = "nora.dev.workspace_tab_session";
  const prefs = Services.prefs;
  const previous = prefs.prefHasUserValue(pref)
    ? prefs.getBoolPref(pref)
    : null;
  try {
    prefs.setBoolPref(pref, true);
    await withWindows(false, false, async (open) => {
      const win = await open();
      const browser = win.gBrowser;
      const membership = WORKSPACE_TAB_ATTRIBUTION_ID;
      const workspace = win.workspacesFuncs?.getSelectedWorkspaceID();
      const selected = browser.selectedTab;
      const owner = "open-claim@example.invalid";
      const ss = globalThis.SessionStore;
      assert(
        workspace && selected.getAttribute(membership) === workspace,
        "the initial workspace is usable",
      );
      const add = () =>
        browser.addTab("about:blank", {
          inBackground: true,
          triggeringPrincipal: Services.scriptSecurityManager
            .getSystemPrincipal(),
        }) as XULElement;
      let opening: Event | undefined;
      const claim = (event: Event) => {
        opening = event;
        ss.setCustomTabValue(event.target as XULElement, "hiddenBy", owner);
      };
      browser.tabContainer.addEventListener("TabOpen", claim, {
        capture: true,
        once: true,
      });
      const protectedTab = add();
      try {
        assert(
          opening?.target === protectedTab && opening.isTrusted,
          "the browser fired the native opening notification",
        );
        assert(
          !protectedTab.hasAttribute(membership) &&
            ss.getCustomTabValue(protectedTab, "hiddenBy") === owner,
          "TabOpen respects a preceding visibility claim",
        );
        const ordinary = add();
        assert(
          ordinary.getAttribute(membership) === workspace &&
            browser.selectedTab === selected &&
            !protectedTab.hasAttribute(membership) && !ordinary.hidden,
          "another opening assigns only the live ordinary tab",
        );
      } finally {
        browser.tabContainer.removeEventListener("TabOpen", claim, true);
        assert(
          "deleteCustomTabValue" in ss &&
            typeof ss.deleteCustomTabValue === "function",
          "native claim cleanup",
        );
        ss.deleteCustomTabValue(protectedTab, "hiddenBy");
      }
      win.dispatchEvent(new Event("SSWindowStateReady"));
      await Promise.resolve();
      assert(
        protectedTab.getAttribute(membership) === workspace &&
          browser.selectedTab === selected,
        "a fresh observation may assign the released tab",
      );
    });
  } finally {
    if (previous === null) prefs.clearUserPref(pref);
    else prefs.setBoolPref(pref, previous);
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("workspaceRestoredTabs.test.ts", [
    {
      name: "Core verifies a new workspace tab during its native TabOpen",
      fn: openingMembership,
    },
    {
      name: "pending exit preserves restored tabs and selection",
      fn: preserveTabs,
    },
    {
      name: "suspend visibility writes while unavailable",
      fn: visibilityOwnership,
    },
    {
      name: "listener installation retires its own Workspaces session",
      fn: interruptedRegistration,
    },
    ...(["entry", "selection", "apply", "ready"] as const).map((stage) => ({
      name: "managed initial visibility and restore notifications: " + stage,
      fn: () => managedStartup(stage),
    })),
  ]);
}
