// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals } from "@std/assert";
import {
  isSyncableWorkspaceURL,
  isWorkspaceSyncId,
  liveWorkspaceSyncTabs,
  parseWorkspaceSyncDocument,
  updateWorkspaceSyncDocument,
} from "../../browser-features/modules/common/workspace-sync.ts";
import {
  workspaceMetadataRecord,
  workspaceTabRecord,
} from "../../browser-features/modules/common/workspace-sync-record.ts";

// Keep apply, tab enumeration, identity lookup and removal on the actual
// adapter. The test owns the windows, session state and asynchronous replies.
const file = new URL(
  "../../browser-features/chrome/common/workspaces/workspacesSync.ts",
  import.meta.url,
);
const source = (await Deno.readTextFile(file))
  .replace(/^import [^;]+;$/gm, "")
  .replace(/^export /gm, "");
const { extractUrlFromState } = await import(
  new URL("./utils/workspace-snapshot.ts", file).href
);
const { create } = await import(
  "data:application/typescript," + encodeURIComponent(`
export function create({window, id, events, bindings, isWorkspaceSyncId, liveWorkspaceSyncTabs, isSyncableWorkspaceURL, extractUrlFromState}) {
  const Ci = {nsIDocShell: {}};
  let gBrowser = window.gBrowser;
  const Services = {io: {newURI: spec => ({spec})}};
  const WORKSPACE_TAB_ATTRIBUTION_ID = "floorpWorkspaceId";
  const workspaceDataReady = () => true, getWorkspaceContainerBindings = () => bindings;
  const workspacesDataStore = {data: new Map(), order: [id]};
  function setWorkspacesDataStore(key, update) {
    events.push("metadata");
    workspacesDataStore[key] = update(workspacesDataStore[key]);
  }
  ${source}
  return Object.assign(Object.create(WorkspacesSyncController.prototype), {
    window, active: true, stopped: false, api: {isRetired: () => false},
    ctx: {getRawWorkspace: () => ({userContextId: 0}),
      tabManagerCtx: {updateTabsVisibility: () => events.push("visibility")}},
    sessionStore: {
      getCustomTabValue: (tab, key) => tab.values[key] ?? "",
      setCustomTabValue: (tab, key, value) => { tab.values[key] = value; },
    },
    replacementTabs: new WeakSet(), programmaticClosures: new WeakSet(),
    incomingNavigations: new Map(), physicalOrder: new Map(),
    containerPendingDefaults: new Set(), revision: [null, () => {}],
    scheduleCapture: () => events.push("capture"),
    replaceBrowser() { gBrowser = {...gBrowser}; },
  });
}
`)
);

const syncId = "floorp-workspace-sync-id";
const reopen = "floorp-workspace-sync-reopen-target";
const uuid = () => crypto.randomUUID();

function fixture(wait?: "container" | "navigation" | "order") {
  const id = uuid();
  const events: string[] = [];
  const account = new AbortController();
  const gate = Promise.withResolvers<void>();
  const tab = (name: string, workspace = id) => ({
    name,
    workspace,
    history: ["about:blank", "https://example.invalid/" + name],
    values: {
      [syncId]: uuid(),
      "floorp-workspace-sync-owner": workspace,
    } as Record<string, string>,
    getAttribute(key: string) {
      return key === "floorpWorkspaceId" ? this.workspace : null;
    },
    closing: false,
    pinned: false,
    hasAttribute(key: string) {
      if (key === "pinned") return this.pinned;
      return key === "closing" && this.closing;
    },
  });
  type Tab = ReturnType<typeof tab>;
  const first = tab("first"), second = tab("second");
  const selected = tab("selected", wait === "navigation" ? id : uuid());
  const tabs = [first, second, selected];
  const peer: Tab[] = [];
  const gBrowser = {
    tabs,
    selectedTab: selected,
    getBrowserForTab: (tab: Tab) => ({ currentURI: { spec: tab.history[1] } }),
    afterFirst() {},
    afterPin() {},
    pinTab(tab: Tab) {
      tab.pinned = true;
      events.push("pin " + tab.name);
      this.afterPin();
    },
    moveTabTo(tab: Tab, { tabIndex }: { tabIndex: number }) {
      events.push("move " + tab.name + " " + tabIndex);
    },
    removeTab(tab: Tab) {
      events.push("close " + tab.name);
      if (tabs.includes(tab)) tabs.splice(tabs.indexOf(tab), 1);
      if (tab === first) this.afterFirst();
    },
  };
  const window = Object.assign(new EventTarget(), {
    closed: false,
    document: {},
    gBrowser,
    clearTimeout,
    setTimeout,
  });
  const controller = create({
    window,
    id,
    events,
    isWorkspaceSyncId,
    liveWorkspaceSyncTabs,
    isSyncableWorkspaceURL,
    extractUrlFromState,
    bindings: {
      async resolve() {
        events.push("resolve");
        await gate.promise;
        return { status: "resolved", userContextId: 0 };
      },
    },
  });
  const metadata = { modifiedAt: 1, modifiedBy: uuid() };
  const container = wait === "container" ? { kind: "none" } : undefined;
  const document = parseWorkspaceSyncDocument({
    workspaceId: id,
    name: "Synthetic",
    icon: null,
    metadata,
    version: container ? 2 : 1,
    defaultContainer: container,
    tabs: tabs.filter((tab) => tab.workspace === id).map((tab, position) => ({
      id: tab.values[syncId],
      url: tab.history[1],
      title: tab.name,
      deleted: wait !== "order" && tab !== selected,
      pinned: wait === "order",
      position,
      container,
      ...metadata,
    })),
  });
  if (wait === "navigation") {
    // Same URL and account reuse an already pending navigation.
    controller.incomingNavigations.set(selected, {
      signal: account.signal,
      url: selected.history[1],
      promise: gate.promise,
    });
  }
  return {
    id,
    controller,
    account,
    gate,
    events,
    gBrowser,
    first,
    second,
    selected,
    peer,
    apply: (): Promise<unknown> =>
      controller.apply(document, new Set(), account.signal),
  };
}

Deno.test("pending workspace Sync sends the focused URL without Core identity or other session values", () => {
  const { id, controller, second, gBrowser } = fixture();
  const url = second.history[1];
  const core = uuid();
  const annotation = uuid();
  const ignoredURL = "https://example.invalid/other-history";
  second.history[1] = "about:blank";
  second.values["floorp-workspace-sync-url"] =
    "https://example.invalid/fallback";
  second.values["floorp-core-tab-id"] = "v1:" + core;
  second.values["unknown-local-annotation"] = annotation;
  gBrowser.tabs.splice(0, gBrowser.tabs.length, second);
  controller.explicitlyOpened = new WeakSet();
  controller.api.isPendingClose = () => false;
  controller.api.getSyncedTab = () => undefined;
  controller.ctx.getRawWorkspace = () => ({ name: "Synthetic", icon: null });
  let reads = 0;
  controller.sessionStore.getTabState = (tab: typeof second) => {
    assert(tab === second);
    reads++;
    return JSON.stringify({
      entries: [{ url }, { url: ignoredURL }],
      index: 1,
      extData: tab.values,
    });
  };
  const snapshot = controller.capture(id, new Set());
  assertEquals(reads, 1);
  assertEquals(snapshot.tabs, [{
    id: second.values[syncId],
    url,
    title: "",
    pinned: false,
  }]);
  const document = updateWorkspaceSyncDocument(null, snapshot, uuid(), 1);
  const metadata = workspaceMetadataRecord(document);
  const record = workspaceTabRecord(id, document.tabs[0]);
  assertEquals(metadata.name, "Synthetic");
  assertEquals(record.tab.id, second.values[syncId]);
  assertEquals(record.tab.url, url);
  assertEquals(record.tab.pinned, false);
  const serialized = JSON.stringify([snapshot, document, metadata, record]);
  for (
    const value of [
      "extData",
      "floorp-core-tab-id",
      core,
      "unknown-local-annotation",
      annotation,
      ignoredURL,
      second.values["floorp-workspace-sync-url"],
    ]
  ) assert(!serialized.includes(value), "local state escaped Sync capture");
});

for (
  const change of [
    "stop",
    "abort",
    "workspace",
    "sync id",
    "owner",
    "closing",
    "closed",
    "document",
    "browser",
    "move window",
    "replacement",
    "reopen target",
    "unchanged",
  ]
) {
  Deno.test(
    "Sync rechecks the second deletion after TabClose: " + change,
    async () => {
      const {
        controller,
        account,
        events,
        gBrowser,
        second,
        selected,
        peer,
        apply,
      } = fixture();
      const history = [...second.history];
      let expected;
      gBrowser.afterFirst = () => {
        if (change === "stop") controller.stopped = true;
        if (change === "abort") account.abort();
        if (change === "workspace") second.workspace = uuid();
        if (change === "sync id") second.values[syncId] = uuid();
        if (change === "owner") {
          second.values["floorp-workspace-sync-owner"] = uuid();
        }
        if (change === "closing") second.closing = true;
        if (change === "closed") controller.window.closed = true;
        if (change === "document") controller.window.document = {};
        if (change === "browser") controller.replaceBrowser();
        if (change === "move window") {
          gBrowser.tabs.splice(gBrowser.tabs.indexOf(second), 1);
          peer.push(second);
        }
        if (change === "replacement") controller.replacementTabs.add(second);
        if (change === "reopen target") {
          second.values[reopen] = JSON.stringify({
            token: uuid(),
            workspaceId: second.workspace,
            tabId: second.values[syncId],
          });
        }
        expected = {
          workspace: second.workspace,
          values: { ...second.values },
        };
      };
      const failure = await apply().then(() => null, (error) => error);
      assert(gBrowser.selectedTab === selected);
      if (change === "unchanged") {
        assertEquals(failure, null);
        assertEquals(events, [
          "metadata",
          "close first",
          "close second",
          "visibility",
          "capture",
        ]);
        assertEquals(gBrowser.tabs, [selected]);
        return;
      }
      assertEquals(events, ["metadata", "close first"]);
      assert(failure instanceof Error && failure.name === "Error");
      assertEquals(
        gBrowser.tabs,
        change === "move window" ? [selected] : [second, selected],
      );
      assertEquals(peer, change === "move window" ? [second] : []);
      assertEquals(
        { workspace: second.workspace, values: second.values },
        expected,
      );
      assertEquals(second.history, history);
    },
  );
}

for (
  const change of [
    "moved anchor",
    "reassigned anchor",
    "different owner",
    "closing anchor",
    "staged anchor",
    "retiring anchor",
    "abort",
    "retire at last owner read",
    "reassigned target",
    "unchanged",
  ]
) {
  Deno.test(
    "Sync revalidates both tabs after native pinning: " + change,
    async () => {
      const {
        apply,
        controller,
        gBrowser,
        events,
        account,
        first,
        second,
        selected,
      } = fixture("order");
      const history = [first, second, selected].map((tab) => [...tab.history]);
      const owner = "floorp-workspace-sync-owner";
      let pins = 0;
      let changed = false;
      gBrowser.afterPin = () => {
        if (++pins !== 2) return;
        if (change === "moved anchor") first.workspace = uuid();
        if (change === "reassigned anchor") first.values[syncId] = uuid();
        if (change === "different owner") first.values[owner] = uuid();
        if (change === "closing anchor") first.closing = true;
        if (change === "staged anchor") first.values[reopen] = "pending";
        if (change === "retiring anchor") controller.replacementTabs.add(first);
        if (change === "abort") account.abort();
        if (change === "retire at last owner read") {
          const value = second.values[owner];
          Object.defineProperty(second.values, owner, {
            get() {
              controller.stopped = true;
              changed = true;
              return value;
            },
          });
        } else changed = true;
        if (change === "reassigned target") second.values[syncId] = uuid();
      };
      const error = await apply().then(() => null, (error) => error);
      assertEquals(pins, 2);
      assert(changed);
      assert(gBrowser.selectedTab === selected);
      assertEquals(gBrowser.tabs.map((tab) => tab.history), history);
      const before = ["metadata", "pin first", "pin second"];
      if (change === "unchanged") {
        assertEquals(error, null);
        assertEquals(events, [
          ...before,
          "move second 1",
          "visibility",
          "capture",
        ]);
      } else {
        assertEquals(events, before);
        assert(error instanceof Error);
      }
    },
  );
}

for (const wait of ["container", "navigation"] as const) {
  for (const change of ["stop", "abort", "unchanged"]) {
    Deno.test(
      "Sync apply while waiting for " + wait + ": " + change,
      async () => {
        const { apply, events, controller, account, gate } = fixture(wait);
        const pending = apply();
        const before = wait === "container"
          ? ["resolve"]
          : ["metadata", "close first", "close second", "visibility"];
        assertEquals(events, before);
        // Gecko can complete navigation and retire its cancellation hook
        // before the awaiting apply resumes. Revoke in that same turn.
        if (wait === "navigation") {
          controller.incomingNavigations.clear();
          gate.resolve();
        }
        if (change === "stop") controller.stopped = true;
        if (change === "abort") account.abort();
        if (wait === "container") gate.resolve();
        const failure = await pending.then(() => null, (error) => error);
        if (change === "unchanged") {
          assertEquals(failure, null);
          assertEquals(events, [
            ...(wait === "container" ? ["resolve"] : []),
            "metadata",
            "close first",
            "close second",
            "visibility",
            "capture",
          ]);
        } else {
          assertEquals(events, before);
          assert(failure instanceof Error && failure.name === "Error");
        }
      },
    );
  }
}
