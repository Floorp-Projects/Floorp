// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { WorkspacesSyncController } from "../workspacesSync.ts";
import { WorkspacesTabManager } from "../workspacesTabManager.tsx";
import { getWorkspaceContainerBindings } from "../workspace-container-ui.ts";
import type { WorkspaceContainerPrompt } from "../workspace-container-ui-types.ts";
import type {
  SyncSessionStore,
  WorkspaceSyncTabBrowser,
} from "../workspacesSyncTypes.ts";
import type { TWorkspaceID } from "../utils/type.ts";
import { WORKSPACE_TAB_ATTRIBUTION_ID } from "../utils/workspaces-static-names.ts";
import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";

async function testSelection(
  action:
    | "type"
    | "move"
    | "resolve-move"
    | "begin-reassign"
    | "target-closed"
    | "target-reassigned"
    | "stop-select"
    | "stop-open"
    | "stop-unload"
    | "stop-transfer"
    | "stop-finish"
    | "foreground"
    | "foreground-input"
    | "foreground-owner"
    | "foreground-replacement"
    | "unchanged",
) {
  // Refuse to run against a build without the instance-local prompt seam.
  // No native dialog or observer should be involved in this fixture.
  assert(
    "containerPrompt" in WorkspacesSyncController.prototype,
    "the test can supply its own workspace container prompt",
  );
  const uuid = () => Services.uuid.generateUUID().toString().slice(1, -1);
  const id = uuid() as TWorkspaceID;
  const destination = uuid() as TWorkspaceID;
  const oldId = uuid();
  const newId = uuid();
  const token = uuid();
  const input = "https://example.invalid/edited";
  const idKey = "floorp-workspace-sync-id";
  const ownerKey = "floorp-workspace-sync-owner";
  const sourceKey = "floorp-workspace-sync-reopen-source";
  const targetKey = "floorp-workspace-sync-reopen-target";
  const { SessionStore: store } = ChromeUtils.importESModule(
    "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
  ) as { SessionStore: SyncSessionStore };
  const bindings = getWorkspaceContainerBindings();
  const { isReady, resolve, lookup } = bindings;
  const resolved = {
    status: "resolved" as const,
    userContextId: 0,
    instanceId: "fixture-instance",
  };
  const desired = {
    id: oldId,
    url: "https://example.invalid/desired",
    title: "Reopen fixture",
    container: { kind: "container", containerId: uuid() },
    pinned: false,
  };
  const late: string[] = [];
  let stopped = false;
  const manager = Object.assign(
    Object.create(WorkspacesTabManager.prototype),
    {
      updateTabsVisibility() {
        if (stopped) late.push("visibility");
      },
    },
  ) as WorkspacesTabManager;
  const selected = gBrowser.selectedTab;
  const source = gBrowser.addTab("about:blank", {
    inBackground: true,
    skipAnimation: true,
    userContextId: 0,
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
  const created: XULElement[] = [];
  try {
    const order = [...gBrowser.tabs];
    const browser = gBrowser.getBrowserForTab(source);
    manager.setWorkspaceIdToAttribute(source, id);
    store.setCustomTabValue(source, idKey, oldId);
    store.setCustomTabValue(source, ownerKey, id);
    // The attribute changes synchronously. A queued Sync notification may
    // not yet have retired the old identity when the pending call resumes.
    const move = () => manager.setWorkspaceIdToAttribute(source, destination);
    bindings.isReady = () => true;
    bindings.lookup = () => resolved;
    bindings.resolve = async () => {
      await Promise.resolve();
      if (action === "resolve-move") move();
      return resolved;
    };
    let confirmations = 0;
    const prompt: WorkspaceContainerPrompt = {
      select: (_title, _message, items) => {
        if (action === "stop-select") stop();
        return items.length === 1 ? 0 : null;
      },
      confirm() {
        confirmations++;
        if (stopped) late.push("confirm");
        return true;
      },
      alert() {
        if (stopped) late.push("alert");
      },
    };
    let begins = 0;
    let unloads = 0;
    const finishes: string[] = [];
    const closed: XULElement[] = [];
    const controller = Object.assign(
      Object.create(WorkspacesSyncController.prototype),
      {
        window,
        active: true,
        stopped: false,
        sessionStore: {
          getCustomTabValue: store.getCustomTabValue.bind(store),
          setCustomTabValue(
            ...args: Parameters<SyncSessionStore["setCustomTabValue"]>
          ) {
            const [tab, key, value] = args;
            if (stopped && tab !== source && value) late.push(key);
            store.setCustomTabValue(...args);
          },
        },
        revision: [() => 0, () => {
          if (stopped) late.push("revision");
        }],
        containerPendingTabs: new Set([oldId]),
        replacementTabs: new WeakSet(),
        programmaticClosures: new WeakSet(),
        incomingNavigations: new Map(),
        containerPrompt: () => prompt,
        scheduleCapture() {
          if (stopped) late.push("capture");
        },
        // Use native blank tabs and SessionStore, with no account, remote
        // request or change to a real container binding.
        navigateIncoming: () => ({ promise: Promise.resolve() }),
        ctx: {
          tabManagerCtx: manager,
          withExplicitTabUserContext: (_id: number, open: () => XULElement) => {
            const tab = open();
            created.push(tab);
            if (action === "stop-open") stop();
            return tab;
          },
        },
        api: {
          isContainerSyncEnabled: () => true,
          isSelected: (workspace: string) => workspace === id,
          isRetired: () => false,
          isPendingClose: () => false,
          getSyncedTab: (workspace: string, tab: string) =>
            workspace === id && tab === oldId ? desired : null,
          async beginContainerReopen() {
            begins++;
            await Promise.resolve();
            if (action === "begin-reassign") {
              store.setCustomTabValue(source, idKey, newId);
            }
            return token;
          },
          finishContainerReopen(value: string, success: boolean) {
            finishes.push(`${value}/${success}`);
            if (action === "stop-finish") stop();
            return Promise.resolve();
          },
        },
      },
    ) as WorkspacesSyncController;
    const stop = () => {
      stopped = true;
      Object.assign(controller, { active: false, stopped: true });
    };
    const assign = manager.setWorkspaceIdToAttribute.bind(manager);
    manager.setWorkspaceIdToAttribute = (...args) => {
      const result = assign(...args);
      if (action === "stop-transfer" && args[0] === created[0]) stop();
      return result;
    };
    const native = gBrowser as unknown as WorkspaceSyncTabBrowser;
    Object.defineProperty(controller, "tabBrowser", {
      value: {
        getBrowserForTab: native.getBrowserForTab.bind(native),
        async runBeforeUnloadForTabs(tabs: XULElement[]) {
          if (tabs.length === 1 && tabs[0] === source) unloads++;
          await Promise.resolve();
          if (action === "stop-unload") stop();
          if (action === "type") browser.userTypedValue = input;
          if (action === "move") move();
          if (action === "target-closed") {
            gBrowser.removeTab(created[0], { animate: false });
          }
          if (action === "target-reassigned") {
            store.setCustomTabValue(created[0], targetKey, "");
            store.setCustomTabValue(created[0], idKey, newId);
            store.setCustomTabValue(created[0], ownerKey, destination);
            manager.setWorkspaceIdToAttribute(created[0], destination);
          }
          return false;
        },
        removeTab(...args: Parameters<WorkspaceSyncTabBrowser["removeTab"]>) {
          closed.push(args[0]);
          native.removeTab(...args);
        },
      },
    });
    if (action.startsWith("foreground")) {
      gBrowser.selectedTab = source;
      let observed = 0;
      const selectedTarget = (event: Event) => {
        if (!created.length || event.target !== created[0]) return;
        observed++;
        if (action === "foreground-input") browser.userTypedValue = input;
        if (
          action === "foreground-owner" || action === "foreground-replacement"
        ) {
          const changed = action === "foreground-owner" ? source : created[0];
          manager.setWorkspaceIdToAttribute(changed, destination);
          store.setCustomTabValue(changed, idKey, newId);
          store.setCustomTabValue(changed, ownerKey, destination);
          if (changed !== source) {
            store.setCustomTabValue(changed, targetKey, "");
          }
        }
      };
      gBrowser.tabContainer.addEventListener("TabSelect", selectedTarget);
      try {
        await controller.reopenContainerTab(id);
      } finally {
        gBrowser.tabContainer.removeEventListener("TabSelect", selectedTarget);
      }
      assertEquals(confirmations, 1, "foreground reopen confirmed once");
      assertEquals(unloads, 1, "foreground source checked before transfer");
      assertEquals(observed, 1, "the target became selected during transfer");
      const target = created[0];
      if (action === "foreground") {
        assert(
          closed.length === 1 && closed[0] === source &&
            !gBrowser.tabs.includes(source) &&
            gBrowser.selectedTab === target &&
            store.getCustomTabValue(target, idKey) === oldId &&
            store.getCustomTabValue(target, ownerKey) === id &&
            !store.getCustomTabValue(target, targetKey),
          "unchanged foreground transfer completes",
        );
      } else {
        assert(
          gBrowser.tabs.includes(source) && !source.hasAttribute("closing"),
          "a change during native selection keeps the source open",
        );
        const reassigned = action === "foreground-owner";
        assert(
          store.getCustomTabValue(source, idKey) ===
              (reassigned ? newId : oldId) &&
            store.getCustomTabValue(source, ownerKey) ===
              (reassigned ? destination : id) &&
            source.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID) ===
              (reassigned ? destination : id) &&
            !store.getCustomTabValue(source, sourceKey),
          "the latest source owner survives",
        );
        if (action === "foreground-input") {
          assert(
            browser.userTypedValue === input,
            "the new input is preserved",
          );
        }
        if (action === "foreground-replacement") {
          assert(
            !closed.length && gBrowser.selectedTab === target &&
              store.getCustomTabValue(target, idKey) === newId &&
              store.getCustomTabValue(target, ownerKey) === destination &&
              !store.getCustomTabValue(target, targetKey),
            "a replacement with a new owner survives",
          );
        } else {
          assert(
            closed.length === 1 && closed[0] === target &&
              !gBrowser.tabs.includes(target),
            "only the unused target is released",
          );
        }
      }
      assertEquals(
        finishes.join(),
        `${token}/${action === "foreground"}`,
        "a changed transfer settles exactly once as unsuccessful",
      );
      return;
    }
    await controller.reopenContainerTab(id);
    if (action.startsWith("stop-")) {
      assert(stopped, "the requested stop occurred");
      assertEquals(late.join(), "", "no new effects after stop");
      assertEquals(
        confirmations,
        action === "stop-select" ? 0 : 1,
        "only current requests confirm",
      );
      assertEquals(
        begins,
        action === "stop-select" ? 0 : 1,
        "no begin after stop",
      );
      assertEquals(
        created.length,
        begins,
        "one new tab per started transaction",
      );
      assertEquals(
        unloads,
        action === "stop-open" ? 0 : begins,
        "unload checks while live",
      );
      const committed = action === "stop-finish";
      assertEquals(
        finishes.join(),
        begins ? `${token}/${committed}` : "",
        "settle each started transaction exactly once",
      );
      const survivor = committed ? created[0] : source;
      assert(
        gBrowser.tabs.includes(survivor) && !survivor.hasAttribute("closing") &&
          store.getCustomTabValue(survivor, idKey) === oldId &&
          store.getCustomTabValue(survivor, ownerKey) === id &&
          store.getCustomTabValue(survivor, sourceKey) === "" &&
          store.getCustomTabValue(survivor, targetKey) === "",
        "one clean owner survives stop",
      );
      assert(
        gBrowser.selectedTab === selected,
        "stopping keeps the current selection",
      );
      if (action === "stop-open") {
        assert(
          gBrowser.tabs.includes(created[0]) && closed.length === 0 &&
            !store.getCustomTabValue(created[0], targetKey),
          "an unclaimed tab stays untouched",
        );
      } else if (begins) {
        assert(
          closed.length === 1 &&
            closed[0] === (committed ? source : created[0]),
          "only the owned tab was closed",
        );
      }
      return;
    }
    assertEquals(confirmations, 1, "the original selection was confirmed");
    const early = action === "resolve-move" || action === "begin-reassign";
    assertEquals(begins, action === "resolve-move" ? 0 : 1, "begin count");
    assertEquals(created.length, early ? 0 : 1, "replacement count");
    assertEquals(unloads, early ? 0 : 1, "unload check count");
    assert(gBrowser.selectedTab === selected, "foreground tab unchanged");
    const target = created[0];
    if (action === "unchanged") {
      assert(
        closed.length === 1 && closed[0] === source &&
          !gBrowser.tabs.includes(source) && gBrowser.tabs.includes(target),
        "an unchanged source is replaced exactly once",
      );
      assert(
        store.getCustomTabValue(target, idKey) === oldId &&
          store.getCustomTabValue(target, ownerKey) === id &&
          target.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID) === id &&
          store.getCustomTabValue(target, targetKey) === "",
        "the confirmed target receives the source identity",
      );
    } else if (action === "target-closed" || action === "target-reassigned") {
      assert(
        gBrowser.tabs.includes(source) && !source.hasAttribute("closing") &&
          store.getCustomTabValue(source, idKey) === oldId &&
          store.getCustomTabValue(source, ownerKey) === id &&
          store.getCustomTabValue(source, sourceKey) === "",
        "loss of the replacement preserves the original tab and identity",
      );
      assertEquals(closed.length, 0, "no removal after target ownership loss");
      if (action === "target-closed") {
        assert(!gBrowser.tabs.includes(target), "the target was closed");
      } else {
        assert(
          gBrowser.tabs.includes(target) &&
            store.getCustomTabValue(target, idKey) === newId &&
            store.getCustomTabValue(target, ownerKey) === destination &&
            target.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID) === destination &&
            store.getCustomTabValue(target, targetKey) === "",
          "the next owner keeps its tab and identity",
        );
      }
    } else {
      assert(
        order.length === gBrowser.tabs.length &&
          order.every((tab, index) => gBrowser.tabs[index] === tab) &&
          !source.hasAttribute("closing"),
        "an intervening user action preserves the source tab and order",
      );
      assert(
        early
          ? closed.length === 0
          : closed.length === 1 && closed[0] === target,
        "only an unused temporary replacement may be closed",
      );
      assertEquals(
        source.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID),
        action === "move" || action === "resolve-move" ? destination : id,
        "the user's current workspace is preserved",
      );
      assertEquals(
        store.getCustomTabValue(source, idKey),
        action === "begin-reassign" ? newId : oldId,
        "the current stable identity survives",
      );
      assertEquals(
        store.getCustomTabValue(source, sourceKey),
        "",
        "no transfer",
      );
      if (action === "type") {
        assert(browser.userTypedValue === input, "uncommitted input survives");
      }
    }
    assertEquals(
      finishes.join(),
      begins ? `${token}/${action === "unchanged"}` : "",
      "only the unchanged selection commits and each started operation finishes once",
    );
  } finally {
    bindings.isReady = isReady;
    bindings.resolve = resolve;
    bindings.lookup = lookup;
    if (action.startsWith("foreground") && gBrowser.tabs.includes(selected)) {
      gBrowser.selectedTab = selected;
    }
    for (const tab of [source, ...created]) {
      if (gBrowser.tabs.includes(tab)) {
        gBrowser.removeTab(tab, { animate: false });
      }
    }
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("workspaceReopenSelection.test.ts", [
    ...([
      "foreground",
      "foreground-input",
      "foreground-owner",
      "foreground-replacement",
    ] as const).map((action) => ({
      name: `revalidate source and target on TabSelect for ${action}`,
      fn: () => testSelection(action),
    })),
    ...([
      "stop-select",
      "stop-open",
      "stop-unload",
      "stop-transfer",
      "stop-finish",
    ] as const).map((action) => ({
      name: `reopen stops work and settles its token at ${action}`,
      fn: () => testSelection(action),
    })),
    {
      name: "typing a new address during unload keeps the original tab",
      fn: () => testSelection("type"),
    },
    {
      name: "moving the source during unload keeps its new workspace",
      fn: () => testSelection("move"),
    },
    {
      name: "moving during resolution prevents a stale begin",
      fn: () => testSelection("resolve-move"),
    },
    {
      name: "reassignment during begin prevents opening a replacement",
      fn: () => testSelection("begin-reassign"),
    },
    {
      name: "closing the target during unload preserves the original",
      fn: () => testSelection("target-closed"),
    },
    {
      name: "reassignment of the target during unload preserves both tabs",
      fn: () => testSelection("target-reassigned"),
    },
    {
      name: "an unchanged selection still transfers to the replacement",
      fn: () => testSelection("unchanged"),
    },
  ]);
}
