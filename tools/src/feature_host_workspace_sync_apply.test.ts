// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals } from "@std/assert";
import {
  isWorkspaceSyncId,
  liveWorkspaceSyncTabs,
  parseWorkspaceSyncDocument,
} from "../../browser-features/modules/common/workspace-sync.ts";

// Keep apply, tab enumeration, identity lookup and removal on the actual
// adapter. The test owns the windows, session state and asynchronous replies.
const file = new URL(
  "../../browser-features/chrome/common/workspaces/workspacesSync.ts",
  import.meta.url,
);
const source = (await Deno.readTextFile(file))
  .replace(/^import [^;]+;$/gm, "")
  .replace(/^export /gm, "");
const { create } = await import(
  "data:application/typescript," + encodeURIComponent(`
export function create({window, id, events, bindings, isWorkspaceSyncId, liveWorkspaceSyncTabs}) {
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

function fixture(wait?: "container" | "navigation") {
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
    hasAttribute(key: string) {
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
      deleted: tab !== selected,
      pinned: false,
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
    controller,
    account,
    gate,
    events,
    gBrowser,
    second,
    selected,
    peer,
    apply: (): Promise<unknown> =>
      controller.apply(document, new Set(), account.signal),
  };
}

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
