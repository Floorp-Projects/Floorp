// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { createRoot } from "solid-js";
import { WorkspacesSyncController } from "../workspacesSync.ts";
import { WorkspacesTabManager } from "../workspacesTabManager.tsx";
import { getWorkspaceContainerBindings } from "../workspace-container-ui.ts";
import { setWorkspacesDataStore, workspacesDataStore } from "../data/data.ts";
import type {
  TWorkspace,
  TWorkspaceID,
  TWorkspacesStoreData,
} from "../utils/type.ts";
import type { WorkspaceSyncDocument } from "#modules/common/workspace-sync-types.ts";
import type {
  SyncSessionStore,
  WorkspaceSyncAPI,
  WorkspaceSyncProgressListener,
  WorkspaceSyncTabBrowser,
} from "../workspacesSyncTypes.ts";
import type { WorkspacesService } from "../workspacesService.ts";
import {
  WORKSPACE_DATA_PREF_NAME,
  WORKSPACE_TAB_ATTRIBUTION_ID,
  WORKSPACE_TAB_MOVED_EVENT,
} from "../utils/workspaces-static-names.ts";
import {
  assert,
  assertEquals,
  assertThrows,
  runTests,
} from "../../../test/utils/test_harness.ts";

async function testPendingContainersNeverOpenOrOverwrite(): Promise<void> {
  const id = Services.uuid.generateUUID().toString().slice(
    1,
    -1,
  ) as TWorkspaceID;
  const tabId = Services.uuid.generateUUID().toString().slice(1, -1);
  const containerId = Services.uuid.generateUUID().toString().slice(1, -1);
  const reference = { kind: "container" as const, containerId };
  const desired: WorkspaceSyncDocument = {
    version: 2,
    workspaceId: id,
    name: "Container adapter fixture",
    icon: null,
    defaultContainer: reference,
    metadata: { modifiedAt: 1, modifiedBy: id },
    tabs: [{
      id: tabId,
      url: "https://example.invalid/container-pending",
      title: "Remote account",
      pinned: false,
      container: reference,
      position: 0,
      deleted: false,
      modifiedAt: 1,
      modifiedBy: id,
    }],
  };
  const bindings = getWorkspaceContainerBindings();
  const originalResolve = bindings.resolve;
  const originalLookup = bindings.lookup;
  const originalReady = bindings.isReady;
  const originalCapture = bindings.captureReference;
  const originalData = new Map(
    workspacesDataStore.data as unknown as Map<TWorkspaceID, TWorkspace>,
  );
  const originalOrder = [...workspacesDataStore.order];
  const { SessionStore: sessionStore } = ChromeUtils.importESModule(
    "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
  ) as { SessionStore: SyncSessionStore };
  let localTab: XULElement | undefined;
  let ready = false;
  let defaultPending = true;
  let resolvedLocalId = 9876;
  let capturedReferences = 0;
  const resolution = () =>
    ready
      ? {
        status: "resolved" as const,
        userContextId: resolvedLocalId,
        instanceId: "new-instance",
      }
      : {
        status: "pending" as const,
        reason: "confirmation" as const,
        containerId,
        candidates: [],
      };
  try {
    bindings.resolve = () => Promise.resolve(resolution());
    bindings.lookup = resolution;
    bindings.isReady = () => true;
    bindings.captureReference = () => {
      capturedReferences++;
      return { ref: reference };
    };
    const api = {
      isContainerSyncEnabled: () => true,
      isContainerDefaultPending: () => defaultPending,
      isContainerApplyPending: () => true,
      isSelected: () => true,
      isRetired: () => false,
      isPendingClose: () => false,
      getSyncedWorkspace: () => desired,
      getSyncedTab: (_workspaceId: string, candidate: string) =>
        candidate === tabId ? desired.tabs[0] : null,
    } as unknown as WorkspaceSyncAPI;
    const ctx = {
      getRawWorkspace: (workspaceId: TWorkspaceID) =>
        (workspacesDataStore.data as unknown as Map<TWorkspaceID, TWorkspace>)
          .get(workspaceId),
      tabManagerCtx: { updateTabsVisibility: () => {} },
    } as unknown as WorkspacesService;
    // Exercise the production adapter with the native gBrowser and SessionStore;
    // replace only the account/binding boundary and omit constructor registration.
    const controller = Object.assign(
      Object.create(WorkspacesSyncController.prototype),
      {
        window,
        api,
        ctx,
        sessionStore,
        stopped: false,
        active: false,
        applying: false,
        revision: [() => 0, () => 0],
        physicalOrder: new Map(),
        containerPendingTabs: new Set(),
        containerPendingDefaults: new Set(),
        replacementTabs: new WeakSet(),
        programmaticClosures: new WeakSet(),
        explicitlyOpened: new WeakSet(),
        incomingNavigations: new Map(),
      },
    ) as WorkspacesSyncController;
    const count = gBrowser.tabs.length;
    const original = Services.prefs.getStringPref(WORKSPACE_DATA_PREF_NAME);
    try {
      // Replace the pref while apply awaits container resolution. Capture must
      // report a failed observation to Sync, never a missing workspace.
      const applying = controller.apply(desired, new Set([tabId]));
      Services.prefs.setStringPref(WORKSPACE_DATA_PREF_NAME, "{incomplete");
      const failure = await applying.then(
        () => null,
        (error: unknown) => error,
      );
      assert(
        failure instanceof Error &&
          failure.message === "Workspace store unavailable",
        "an unreadable store interrupts an in-flight Sync apply",
      );
      assertEquals(
        assertThrows(() => controller.capture(id, new Set()), "stale capture")
          ?.message,
        "Workspace store unavailable",
        "Sync never receives a stale or empty snapshot",
      );
      assertEquals(
        ctx.getRawWorkspace(id),
        undefined,
        "no metadata is applied",
      );
      assertEquals(gBrowser.tabs.length, count, "no tab is created");
      assertEquals(
        Services.prefs.getStringPref(WORKSPACE_DATA_PREF_NAME),
        "{incomplete",
        "unreadable workspace data is preserved",
      );
    } finally {
      Services.prefs.setStringPref(WORKSPACE_DATA_PREF_NAME, original);
    }
    const pending = await controller.apply(desired, new Set([tabId]));
    assert(pending, "unresolved apply returns durable UI pending state");
    assertEquals(
      pending.pendingDefaultContainer,
      true,
      "empty/default container must remain pending",
    );
    assertEquals(
      pending.pendingContainerTabIds.join(),
      tabId,
      "missing remote tab must be retained as pending",
    );
    assertEquals(
      gBrowser.tabs.length,
      count,
      "no browsing context or request is created before resolution",
    );

    localTab = gBrowser.addTab("about:blank", {
      inBackground: true,
      userContextId: 0,
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    });
    localTab.setAttribute(WORKSPACE_TAB_ATTRIBUTION_ID, id);
    sessionStore.setCustomTabValue(localTab, "floorp-workspace-sync-id", tabId);
    sessionStore.setCustomTabValue(localTab, "floorp-workspace-sync-owner", id);
    ready = true;
    defaultPending = false;
    const mismatch = await controller.apply(desired, new Set());
    assertEquals(
      mismatch?.pendingContainerTabIds.join(),
      tabId,
      "existing wrong-container tab requires explicit reopen",
    );
    assertEquals(
      gBrowser.getBrowserForTab(localTab).currentURI?.spec,
      "about:blank",
      "remote URL is not loaded under the old account",
    );
    const snapshot = controller.capture(id, new Set());
    assert(snapshot, "workspace can still be captured while its tab waits");
    assertEquals(
      snapshot.tabs[0]?.url,
      desired.tabs[0].url,
      "old page does not replace the pending remote URL",
    );
    assertEquals(
      JSON.stringify(snapshot.tabs[0]?.container),
      JSON.stringify(reference),
      "capture retains the desired logical container",
    );
    assertEquals(
      snapshot.protectedTabIds?.join(),
      tabId,
      "pending physical tab is protected from inferred deletion",
    );

    // The engine marks only references affected by an association change before
    // capture, so the stale local default cannot mint another logical UUID.
    resolvedLocalId = 9877;
    defaultPending = true;
    const captureCount = capturedReferences;
    const reboundSnapshot = controller.capture(id, new Set());
    assertEquals(
      JSON.stringify(reboundSnapshot?.defaultContainer),
      JSON.stringify(reference),
      "a rebound default preserves the desired logical container before apply",
    );
    assertEquals(
      capturedReferences,
      captureCount,
      "the previous local default is not captured as a new logical container",
    );
    const reboundApply = await controller.apply(desired, new Set());
    assertEquals(
      ctx.getRawWorkspace(id)?.userContextId,
      resolvedLocalId,
      "apply updates future workspace tabs to the rebound local container",
    );
    assertEquals(
      reboundApply?.pendingContainerTabIds.join(),
      tabId,
      "the existing physical tab still waits for explicit reopen after rebinding",
    );
    assertEquals(
      Number(localTab.getAttribute("usercontextid") || 0),
      0,
      "rebinding does not replace or move the existing native browsing context",
    );
  } finally {
    bindings.resolve = originalResolve;
    bindings.lookup = originalLookup;
    bindings.isReady = originalReady;
    bindings.captureReference = originalCapture;
    if (localTab) gBrowser.removeTab(localTab, { animate: false });
    setWorkspacesDataStore(
      "data",
      originalData as unknown as TWorkspacesStoreData["data"],
    );
    setWorkspacesDataStore("order", originalOrder);
  }
}

async function testIncomingTabChange(action: "close" | "pin" | "pin-move") {
  const uuid = () => Services.uuid.generateUUID().toString().slice(1, -1);
  const id = uuid(), destination = uuid();
  const { SessionStore: store } = ChromeUtils.importESModule(
    "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
  ) as { SessionStore: SyncSessionStore };
  const previous = new Map(
    workspacesDataStore.data as unknown as Map<TWorkspaceID, TWorkspace>,
  );
  const order = [...workspacesDataStore.order];
  const selected = gBrowser.selectedTab;
  const owned: XULElement[] = [];
  const ids = [uuid(), uuid()];
  const key = "floorp-workspace-sync-id";
  const pin = action !== "close";
  const eventType = pin ? "TabPinned" : "TabClose";
  const url = "https://example.invalid/synthetic";
  // Reuse pending requests to exercise actual pinning without navigation.
  const incomingNavigations = new Map();
  let displays = 0;
  const controller = Object.assign(
    Object.create(WorkspacesSyncController.prototype),
    {
      window,
      sessionStore: store,
      active: false,
      stopped: false,
      api: { isRetired: () => false },
      replacementTabs: new WeakSet(),
      programmaticClosures: new WeakSet(),
      physicalOrder: new Map(),
      incomingNavigations,
      ctx: {
        getRawWorkspace: () => undefined,
        tabManagerCtx: {
          updateTabsVisibility() {
            displays++;
          },
        },
      },
    },
  ) as WorkspacesSyncController;
  let moved = 0;
  const move = (event: Event) => {
    if (event.target !== owned[pin ? 1 : 0]) return;
    moved++;
    if (action !== "pin") {
      owned[pin ? 0 : 1].setAttribute(
        WORKSPACE_TAB_ATTRIBUTION_ID,
        destination,
      );
    }
  };
  try {
    for (const tabId of ids) {
      const tab = gBrowser.addTab("about:blank", {
        inBackground: true,
        userContextId: 0,
        triggeringPrincipal: Services.scriptSecurityManager
          .getSystemPrincipal(),
      });
      owned.push(tab);
      if (pin) {
        incomingNavigations.set(tab, { url, promise: Promise.resolve() });
      }
      tab.setAttribute(WORKSPACE_TAB_ATTRIBUTION_ID, id);
      store.setCustomTabValue(tab, key, tabId);
      store.setCustomTabValue(tab, "floorp-workspace-sync-owner", id);
    }
    const document: WorkspaceSyncDocument = {
      version: 1,
      workspaceId: id,
      name: "Incoming tab change fixture",
      icon: null,
      metadata: { modifiedAt: 1, modifiedBy: id },
      tabs: ids.map((tabId, position) => ({
        id: tabId,
        position,
        deleted: !pin,
        title: "",
        url: pin ? url : "",
        pinned: pin,
        modifiedAt: 1,
        modifiedBy: id,
      })),
    };
    gBrowser.tabContainer.addEventListener(eventType, move, true);
    const rejected = await controller.apply(document, new Set()).then(
      () => false,
      () => true,
    );
    if (pin) {
      assertEquals(moved, 1, "the second tab was pinned once");
      assert(
        owned.every((tab, i) =>
          gBrowser.tabs.includes(tab) && tab.hasAttribute("pinned") &&
          store.getCustomTabValue(tab, key) === ids[i]
        ) && gBrowser.selectedTab === selected,
        "the native tabs and selection survive pinning",
      );
      assertEquals(
        owned[0].getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID),
        action === "pin" ? id : destination,
        "current membership survives",
      );
      assertEquals(
        rejected,
        action === "pin-move",
        "only a current pair may finish reordering",
      );
      assertEquals(
        displays,
        action === "pin" ? 1 : 0,
        "a stale anchor cannot publish a visibility change",
      );
      return;
    }
    assert(
      moved === 1 && !gBrowser.tabs.includes(owned[0]),
      "native TabClose moved the second tab",
    );
    assert(
      gBrowser.tabs.includes(owned[1]) && !owned[1].hasAttribute("closing") &&
        owned[1].getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID) === destination &&
        store.getCustomTabValue(owned[1], key) === ids[1] &&
        gBrowser.selectedTab === selected,
      "an earlier workspace cannot close a tab after it moved",
    );
    assert(rejected, "a stale batch must remain unconfirmed");
  } finally {
    gBrowser.tabContainer.removeEventListener(eventType, move, true);
    for (const tab of owned) {
      if (gBrowser.tabs.includes(tab)) {
        gBrowser.removeTab(tab, { animate: false });
      }
    }
    setWorkspacesDataStore(
      "data",
      previous as unknown as TWorkspacesStoreData["data"],
    );
    setWorkspacesDataStore("order", order);
  }
}

function testInterruptedRegistration() {
  const browser = gBrowser as unknown as WorkspaceSyncTabBrowser;
  const add = browser.addTabsProgressListener;
  const remove = browser.removeTabsProgressListener;
  const installed = Object.getOwnPropertyDescriptor(
    browser,
    "addTabsProgressListener",
  );
  const removed = Object.getOwnPropertyDescriptor(
    browser,
    "removeTabsProgressListener",
  );
  const fault = new Error("after progress registration");
  let listener: WorkspaceSyncProgressListener | undefined;
  let releases = 0;
  // Forward to the real window, then fail before provider initialization.
  // Do not yield to other browser tasks while the methods are replaced.
  try {
    browser.addTabsProgressListener = (value) => {
      add.call(browser, value);
      listener = value;
      throw fault;
    };
    browser.removeTabsProgressListener = (value) => {
      remove.call(browser, value);
      if (listener === value) releases++;
    };
    createRoot((dispose) => {
      try {
        const error = assertThrows(
          () => new WorkspacesSyncController({} as WorkspacesService),
          "native registration failure reaches the activation owner",
        );
        assert(
          error === fault && !!listener,
          "the browser accepted this provider's listener",
        );
      } finally {
        dispose();
      }
    });
    assertEquals(
      releases,
      1,
      "the original browser removed this listener exactly once",
    );
  } finally {
    if (installed) {
      Object.defineProperty(browser, "addTabsProgressListener", installed);
    } else Reflect.deleteProperty(browser, "addTabsProgressListener");
    if (removed) {
      Object.defineProperty(browser, "removeTabsProgressListener", removed);
    } else Reflect.deleteProperty(browser, "removeTabsProgressListener");
    if (listener && !releases) remove.call(browser, listener);
  }
}

async function testRetiredProviderRequests(
  boundary: "before" | "read" | "write",
) {
  // Use an actual controller, native tab and SessionStore. Hold registration
  // locally so neither this test nor a replay can reach a Sync account.
  const { SessionStore: store } = ChromeUtils.importESModule(
    "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
  ) as { SessionStore: SyncSessionStore };
  await store.promiseAllWindowsRestored;
  const id = Services.uuid.generateUUID().toString().slice(
    1,
    -1,
  ) as TWorkspaceID;
  const tab = gBrowser.addTab("about:blank", {
    inBackground: true,
    userContextId: 0,
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
  const keys = ["floorp-workspace-sync-id", "floorp-workspace-sync-owner"];
  const values = () =>
    keys.map((key) => store.getCustomTabValue(tab, key)).join("|");
  const reset = () => {
    for (const key of keys) store.setCustomTabValue(tab, key, "");
  };
  const calls: string[] = [];
  const gate = Promise.withResolvers<void>();
  let dispose: (() => void) | undefined;
  let replay = false;
  let committed = "";
  function retire() {
    const stop = dispose;
    dispose = undefined;
    stop?.();
  }
  try {
    tab.setAttribute(WORKSPACE_TAB_ATTRIBUTION_ID, id);
    reset();
    const provider = createRoot((stop) => {
      dispose = stop;
      const controller = new WorkspacesSyncController({
        getRawWorkspace() {
          calls.push("workspace");
          return null;
        },
      } as unknown as WorkspacesService);
      Object.assign(controller, {
        api: {
          ready: () => gate.promise,
          register() {
            calls.push("register");
            return Promise.resolve(() => {});
          },
          deleteWorkspace() {
            calls.push("delete");
            return Promise.resolve();
          },
        },
        sessionStore: {
          getCustomTabValue(target: XULElement, key: string) {
            const result = store.getCustomTabValue(target, key);
            if (
              replay && boundary === "read" && target === tab && key === keys[1]
            ) retire();
            return result;
          },
          setCustomTabValue(target: XULElement, key: string, value: string) {
            calls.push(key);
            store.setCustomTabValue(target, key, value);
            if (
              replay && boundary === "write" && target === tab &&
              key === keys[0]
            ) {
              committed = value;
              retire();
            }
          },
        },
      });
      return controller;
    });
    const assigned = provider.tabIds(id);
    assert(
      assigned.length === 1 && !!assigned[0] &&
        values() === assigned[0] + "|" + id,
      "current provider can assign the identity",
    );
    reset();
    calls.length = 0;
    replay = true;
    if (boundary === "before") retire();
    let rejected: unknown;
    try {
      provider.tabIds(id);
    } catch (error) {
      rejected = error;
    }
    assert(!dispose, "provider was retired at the requested boundary");
    if (boundary === "write") {
      assert(
        !!committed && values() === committed + "|",
        "a completed ID write survives without a late ownership write",
      );
      assertEquals(calls.join(), keys[0], "only the in-progress write ran");
      calls.length = 0;
    } else {
      assert(
        values() === "|",
        "a retired provider cannot stamp the native tab",
      );
    }
    assert(rejected instanceof Error, "retired identity request must throw");
    assertEquals(
      (rejected as Error).message,
      "Workspace window is shutting down",
      "identity refusal",
    );
    for (
      const query of [
        () => provider.capture(id, new Set()),
        () => provider.containerTabIds([0]),
      ]
    ) {
      assertEquals(
        assertThrows(query, "retired provider read")?.message,
        "Workspace window is shutting down",
        "do not confuse refusal with an empty observation",
      );
    }
    const deletion = await provider.deleteWorkspace(id).then(
      () => null,
      (error: unknown) => error,
    );
    assert(
      deletion instanceof Error &&
        deletion.message === "Workspace window is shutting down",
      "retired provider cannot forward deletion",
    );
    assertEquals(
      calls.length,
      0,
      "no external requests or durable writes from the retired provider",
    );
    assert(
      gBrowser.tabs.includes(tab) &&
        tab.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID) === id,
      "tab and membership survive",
    );
  } finally {
    retire();
    gate.resolve();
    reset();
    gBrowser.removeTab(tab, { animate: false });
  }
}

async function testRetiredReopenRecovery() {
  // Use actual browser tabs and the real controller lifetime. Hold only the
  // local provider's readiness. Do not connect a Sync account or send data.
  const uuid = () => Services.uuid.generateUUID().toString().slice(1, -1);
  const { SessionStore: store } = ChromeUtils.importESModule(
    "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
  ) as { SessionStore: SyncSessionStore };
  await store.promiseAllWindowsRestored;
  const keys = ["reopen-source", "reopen-target", "id", "owner"]
    .map((name) => "floorp-workspace-sync-" + name);
  const selected = gBrowser.selectedTab;
  const added: XULElement[] = [];
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const events: string[] = [];
  let stop: (() => void) | undefined;
  try {
    const marker = JSON.stringify({
      token: uuid(),
      workspaceId: uuid(),
      tabId: uuid(),
    });
    for (const key of keys.slice(0, 2)) {
      const tab = gBrowser.addTab("about:blank", {
        inBackground: true,
        userContextId: 0,
        triggeringPrincipal: Services.scriptSecurityManager
          .getSystemPrincipal(),
      });
      added.push(tab);
      store.setCustomTabValue(tab, key, marker);
    }
    const values = () =>
      JSON.stringify(
        added.map((tab) =>
          keys.map((key) => store.getCustomTabValue(tab, key))
        ),
      );
    const before = values();
    const order = [...gBrowser.tabs];
    createRoot((dispose) => {
      stop = dispose;
      const controller = new WorkspacesSyncController({} as WorkspacesService);
      // initialize first awaits SessionStore, so no profile provider is
      // touched before this per-instance substitute is installed.
      Object.assign(controller, {
        api: {
          ready() {
            entered.resolve();
            return gate.promise;
          },
          isRetired: () => false,
          finishContainerReopen() {
            events.push("finish");
            return Promise.resolve();
          },
          register() {
            events.push("register");
            return Promise.resolve(() => {});
          },
        },
      });
    });
    await entered.promise;
    stop!();
    stop = undefined;
    gate.resolve();
    await new Promise<void>((resolve) =>
      Services.tm.dispatchToMainThread(resolve)
    );
    assert(
      gBrowser.selectedTab === selected &&
        order.length === gBrowser.tabs.length &&
        order.every((tab, i) => gBrowser.tabs[i] === tab),
      "late provider readiness must not close a restored tab",
    );
    assertEquals(
      values(),
      before,
      "both sides retain their original reopen markers and IDs",
    );
    assertEquals(
      events.length,
      0,
      "no registration or transaction completion after stop",
    );
  } finally {
    stop?.();
    gate.resolve();
    for (const tab of added) {
      if (![...gBrowser.tabs].includes(tab)) continue;
      for (const key of keys) store.setCustomTabValue(tab, key, "");
      gBrowser.removeTab(tab, { animate: false });
    }
  }
}

async function testRestoredReplacementSourceKeepsItsNewIdentity(): Promise<
  void
> {
  const uuid = () => Services.uuid.generateUUID().toString().slice(1, -1);
  const workspaceId = uuid();
  const previousId = uuid();
  const restoredId = uuid();
  const transaction = { token: uuid(), workspaceId, tabId: previousId };
  const { SessionStore: sessionStore } = ChromeUtils.importESModule(
    "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
  ) as { SessionStore: SyncSessionStore };
  const source = gBrowser.addTab("about:blank", {
    inBackground: true,
    userContextId: 0,
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
  try {
    sessionStore.setCustomTabValue(
      source,
      "floorp-workspace-sync-id",
      restoredId,
    );
    sessionStore.setCustomTabValue(
      source,
      "floorp-workspace-sync-reopen-source",
      JSON.stringify(transaction),
    );
    const finished: boolean[] = [];
    const controller = Object.assign(
      Object.create(WorkspacesSyncController.prototype),
      {
        sessionStore,
        api: {
          isRetired: () => false,
          finishContainerReopen: (_token: string, success: boolean) => {
            finished.push(success);
            return Promise.resolve();
          },
        },
      },
    ) as { recoverContainerReopens(current: () => boolean): Promise<void> };
    await controller.recoverContainerReopens(() => !window.closed);
    assertEquals(
      sessionStore.getCustomTabValue(source, "floorp-workspace-sync-id"),
      restoredId,
      "Undo Close's newer stable ID is not replaced by a stale transaction ID",
    );
    assertEquals(
      sessionStore.getCustomTabValue(
        source,
        "floorp-workspace-sync-reopen-source",
      ),
      "",
      "the stale source transaction is consumed once",
    );
    assertEquals(
      finished.join(),
      "false",
      "recovery rolls back the old operation",
    );

    sessionStore.setCustomTabValue(source, "floorp-workspace-sync-id", "");
    sessionStore.setCustomTabValue(
      source,
      "floorp-workspace-sync-reopen-source",
      JSON.stringify(transaction),
    );
    await controller.recoverContainerReopens(() => !window.closed);
    assertEquals(
      sessionStore.getCustomTabValue(source, "floorp-workspace-sync-id"),
      previousId,
      "a genuinely interrupted transfer restores its unowned original ID",
    );
  } finally {
    sessionStore.setCustomTabValue(
      source,
      "floorp-workspace-sync-reopen-source",
      "",
    );
    gBrowser.removeTab(source, { animate: false });
  }
}

async function testRestoredReplacementTarget(reassigned: boolean) {
  const uuid = () => Services.uuid.generateUUID().toString().slice(1, -1);
  const transaction = { token: uuid(), workspaceId: uuid(), tabId: uuid() };
  const restoredId = uuid();
  const destination = uuid();
  const targetKey = "floorp-workspace-sync-reopen-target";
  const idKey = "floorp-workspace-sync-id";
  const ownerKey = "floorp-workspace-sync-owner";
  const { SessionStore: sessionStore } = ChromeUtils.importESModule(
    "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
  ) as { SessionStore: SyncSessionStore };
  const selected = gBrowser.selectedTab;
  const target = gBrowser.addTab("about:blank", {
    inBackground: true,
    userContextId: 0,
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
  try {
    sessionStore.setCustomTabValue(
      target,
      targetKey,
      JSON.stringify(transaction),
    );
    if (reassigned) {
      target.setAttribute(WORKSPACE_TAB_ATTRIBUTION_ID, destination);
      sessionStore.setCustomTabValue(target, idKey, restoredId);
      sessionStore.setCustomTabValue(target, ownerKey, destination);
    }
    const order = [...gBrowser.tabs];
    const finished: string[] = [];
    const controller = Object.assign(
      Object.create(WorkspacesSyncController.prototype),
      {
        sessionStore,
        programmaticClosures: new WeakSet(),
        api: {
          isRetired: () => false,
          finishContainerReopen: (token: string, success: boolean) => {
            finished.push(`${token}/${success}`);
            return Promise.resolve();
          },
        },
      },
    ) as { recoverContainerReopens(current: () => boolean): Promise<void> };
    await controller.recoverContainerReopens(() => !window.closed);
    if (reassigned) {
      assert(
        order.length === gBrowser.tabs.length &&
          order.every((tab, index) => gBrowser.tabs[index] === tab) &&
          !target.hasAttribute("closing"),
        "a stale reopen marker cannot close a reassigned target or reorder tabs",
      );
      assertEquals(
        target.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID),
        destination,
        "physical membership retained",
      );
      assertEquals(
        sessionStore.getCustomTabValue(target, idKey),
        restoredId,
        "newer stable identity retained",
      );
      assertEquals(
        sessionStore.getCustomTabValue(target, ownerKey),
        destination,
        "newer owner retained",
      );
      assertEquals(
        sessionStore.getCustomTabValue(target, targetKey),
        "",
        "only the stale target marker was consumed",
      );
    } else {
      assert(!gBrowser.tabs.includes(target), "unclaimed replacement removed");
    }
    assert(
      gBrowser.selectedTab === selected,
      "the original selection survives",
    );
    await controller.recoverContainerReopens(() => !window.closed);
    assertEquals(
      finished.join(),
      `${transaction.token}/false`,
      "the interrupted replacement is rolled back exactly once",
    );
  } finally {
    if (gBrowser.tabs.includes(target)) {
      for (const key of [targetKey, idKey, ownerKey]) {
        sessionStore.setCustomTabValue(target, key, "");
      }
      gBrowser.removeTab(target, { animate: false });
    }
  }
}

async function testExplicitPendingTabMoveClosesOriginalIdentity(): Promise<
  void
> {
  const uuid = () => Services.uuid.generateUUID().toString().slice(1, -1);
  const fromId = uuid() as TWorkspaceID;
  const toId = uuid() as TWorkspaceID;
  const previousId = uuid();
  const { SessionStore: sessionStore } = ChromeUtils.importESModule(
    "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
  ) as { SessionStore: SyncSessionStore };
  const tab = gBrowser.addTab("about:blank", {
    inBackground: true,
    userContextId: 0,
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
  const closures: string[] = [];
  const controller = Object.assign(
    Object.create(WorkspacesSyncController.prototype),
    {
      window,
      active: false,
      privateWindow: false,
      stopped: false,
      sessionStore,
      containerPendingTabs: new Set([previousId]),
      scheduleCapture: () => {},
      api: {
        isRetired: () => false,
        noteTabClosed: (workspaceId: string, tabId: string, reason: string) => {
          closures.push(`${workspaceId}/${tabId}/${reason}`);
          return Promise.resolve();
        },
      },
    },
  ) as {
    onWorkspaceTabMoved(event: Event): void;
    tabId(tab: XULElement, seen: Set<string>): string;
  };
  const manager = Object.assign(
    Object.create(WorkspacesTabManager.prototype),
    {
      ownsTabVisibility: () => true,
      dataManagerCtx: { isWorkspaceID: () => true },
    },
  ) as WorkspacesTabManager;
  const onMove = (event: Event) => controller.onWorkspaceTabMoved(event);
  globalThis.addEventListener(WORKSPACE_TAB_MOVED_EVENT, onMove);
  try {
    tab.setAttribute(WORKSPACE_TAB_ATTRIBUTION_ID, fromId);
    sessionStore.setCustomTabValue(tab, "floorp-workspace-sync-id", previousId);
    sessionStore.setCustomTabValue(tab, "floorp-workspace-sync-owner", fromId);
    manager.moveTabToWorkspace(toId, tab);
    await Promise.resolve();
    assertEquals(
      closures.join(),
      `${fromId}/${previousId}/move`,
      "an explicit move before provider readiness still closes the original workspace record",
    );
    assert(
      controller.tabId(tab, new Set()) !== previousId,
      "the destination owns a fresh UUID instead of the original pending record",
    );
    manager.moveTabToWorkspace(toId, tab);
    manager.setWorkspaceIdToAttribute(tab, fromId);
    assertEquals(
      closures.length,
      1,
      "same-workspace and programmatic incoming attribution do not emit a move",
    );
  } finally {
    globalThis.removeEventListener(WORKSPACE_TAB_MOVED_EVENT, onMove);
    gBrowser.removeTab(tab, { animate: false });
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("workspaceContainerAdapter.test.ts", [
    ...(["before", "read", "write"] as const).map((boundary) => ({
      name: "refuse stale Sync operations at identity boundary " + boundary,
      fn: () => testRetiredProviderRequests(boundary),
    })),
    {
      name: "native TabClose cannot authorize deletion after a workspace move",
      fn: () => testIncomingTabChange("close"),
    },
    ...(["pin", "pin-move"] as const).map((action) => ({
      name: "native TabPinned rechecks both workspace members for " + action,
      fn: () => testIncomingTabChange(action),
    })),
    {
      name:
        "a partial Sync registration relinquishes its native progress listener",
      fn: testInterruptedRegistration,
    },
    {
      name:
        "a retired provider preserves both restored tabs after delayed readiness",
      fn: testRetiredReopenRecovery,
    },
    {
      name:
        "moving a pending tab before provider readiness removes its old workspace identity once",
      fn: testExplicitPendingTabMoveClosesOriginalIdentity,
    },
    {
      name:
        "private windows do not wait for an intentionally inactive sync provider",
      fn: () => {
        const controller = Object.assign(
          Object.create(WorkspacesSyncController.prototype),
          { privateWindow: true, active: false, revision: [() => 0, () => 0] },
        ) as WorkspacesSyncController;
        assertEquals(
          controller.defaultContainerPending("private" as TWorkspaceID),
          false,
          "private-window new tabs remain available without sync registration",
        );
      },
    },
    {
      name:
        "restored replacement sources preserve new IDs and recover interrupted transfers",
      fn: testRestoredReplacementSourceKeepsItsNewIdentity,
    },
    {
      name: "a restored replacement keeps its newer tab ID and workspace",
      fn: () => testRestoredReplacementTarget(true),
    },
    {
      name: "an interrupted and unclaimed replacement is still removed",
      fn: () => testRestoredReplacementTarget(false),
    },
    {
      name:
        "unresolved and mismatched container refs never open under another account or overwrite desired state",
      fn: testPendingContainersNeverOpenOrOverwrite,
    },
  ]);
}
