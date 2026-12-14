// SPDX-License-Identifier: MPL-2.0

import {
  assert,
  assertEquals,
  assertNotStrictEquals,
  assertThrows,
} from "@std/assert";
import { liveWorkspaceSyncTabs } from "../../browser-features/modules/common/workspace-sync.ts";

// Run the real window adapter, readiness barrier, mutation queue and Sync
// deletion together. Only the Gecko bindings and profile storage are local.
const sources = await Promise.all([
  "chrome/common/workspaces/workspacesSync.ts",
  "modules/modules/workspaces/FloorpWorkspacesSync.sys.mts",
  "chrome/common/workspaces/data/window-scope.ts",
].map(async (path) => {
  const file = new URL("../../browser-features/" + path, import.meta.url);
  return (await Deno.readTextFile(file))
    .replace(/^import [^;]+;$/gm, "")
    .replace(/^export /gm, "");
}));
const { create } = await import(
  "data:application/typescript," + encodeURIComponent(`
export function create({load, events, privateWindow, console = globalThis.console, liveWorkspaceSyncTabs}) {
  const Ci = {nsIDocShell: {}}, PathUtils = {join: () => "memory"};
  const WORKSPACE_SYNC_CHANGED = "sync-changed";
  const WORKSPACE_SYNC_COLLECTION = "workspaces";
  const WORKSPACE_CONTAINER_BINDINGS_CHANGED = "bindings";
  const WORKSPACE_CONTAINER_ASSOCIATION_CHANGED = "association";
  const isWorkspaceSyncId = id => !!id;
  const Services = {
    obs: {
      addObserver() {},
      notifyObservers(_, topic, id) { events.push([topic, id]); },
    },
    prefs: {addObserver() {}, getStringPref: () => "device", getBoolPref: () => true},
    wm: {getEnumerator: () => []},
  };
  let durable;
  const IOUtils = {readJSON: () => structuredClone(durable)};
  const ChromeUtils = {
    importESModule: () => ({
      JSONFile: class {
        data = emptyState();
        load = load;
        saveSoon() { events.push(["save"]); }
        _save() { durable = structuredClone(this.data); }
      },
      WorkspaceContainerBindings: {ready() {}, flush() {}},
      SyncEngine: class {
        // Gecko accepted these records. Their window updates are still pending.
        _applyRecords(records) {
          for (const record of records) this.incomingWorkspaces.add(record.entity.workspaceId);
          return [];
        }
      },
      Store: class {}, LegacyTracker: class {},
      CryptoWrapper: class {}, Utils: {deferGetSet() {}},
    }),
  };
  ${sources.join("\n")}
  const api = FloorpWorkspacesSync;
  const controller = Object.assign(
    Object.create(WorkspacesSyncController.prototype), {api, privateWindow, window:{closed:false}},
  );
  return {controller, api, state: state(), mutate, get tail() { return mutationTail; },
    engine: () => new FloorpWorkspacesEngine()};
}
`)
);

const id = crypto.randomUUID();
const tabId = crypto.randomUUID();

// Exercise the coordinator's local diagnostics without replacing the process
// console. The synthetic provider fails after registration, as it can on sync.
for (const throwing of [false, true]) {
  const sink = throwing ? "throwing console" : "recording console";
  const diagnostics = () => {
    const events: string[][] = [];
    const calls: unknown[][] = [];
    const sync = create({
      load: () => Promise.resolve(),
      events,
      liveWorkspaceSyncTabs,
      console: {
        error(...args: unknown[]) {
          calls.push(args);
          if (throwing) throw new Error("console unavailable");
        },
      },
    });
    const fault = new Error("https://example.invalid/?form=synthetic title");
    return { ...sync, events, calls, fault };
  };

  Deno.test(
    "UV-20 capture preserves retry state and visits the next workspace with a " +
      sink,
    async () => {
      const { api, state, calls, events, fault } = diagnostics();
      const peer = crypto.randomUUID();
      const visited: string[] = [];
      await api.register({
        window: { closed: false },
        capture(workspace: string) {
          visited.push(workspace);
          if (workspace === id) throw fault;
          return null;
        },
      });
      state.selected.push(id, peer);
      await api.capture();
      assertEquals(visited, [id, peer]);
      assertEquals(api.errorFor(id), "invalid-workspace");
      assertEquals(api.errorFor(peer), null);
      assertEquals(events, [["save"], ["sync-changed", id]]);
      assertEquals(calls, [["[WorkspacesSync] Could not capture workspace"]]);
    },
  );

  for (const rejectReason of [false, true]) {
    Deno.test(
      "UV-20 deferred apply retains the failed record with a " + sink +
        (rejectReason ? " and failed reason reporting" : ""),
      async () => {
        const { api, state, calls, engine, fault } = diagnostics();
        let attempts = 0;
        await api.register({
          window: { closed: false },
          capture: () => null,
          tabIds: () => [],
          apply() {
            attempts++;
            return Promise.reject(fault);
          },
        });
        state.selected.push(id);
        state.records[id] = { workspaceId: id, tabs: [] };
        const reasons: string[] = [];
        const failed = await engine()._applyRecords(
          [{ id: tabId, entity: { kind: "tab", workspaceId: id } }],
          {
            addIncomingFailedReason(reason: string) {
              reasons.push(reason);
              if (rejectReason) throw new Error("reporter unavailable");
            },
          },
        );
        assertEquals(attempts, 1);
        assertEquals(failed, [tabId]);
        assertEquals(state.incomingFailures, [tabId]);
        assertEquals(state.pendingApplies, [id]);
        assertEquals(api.errorFor(id), "incoming-failed");
        assertEquals(reasons, ["Workspace UI apply failed"]);
        assertEquals(calls, [[
          "[WorkspacesSync] Deferred workspace apply failed",
        ]]);
      },
    );
  }
}

// UV-05/06. The coordinator keeps a copy of the providers while it awaits
// native work in each window. A replacement must never inherit that copy.
for (
  const boundary of ["live", "enumerate", "await", "reply", "confirm"] as const
) {
  Deno.test(
    "workspace Sync rechecks registered windows before " + boundary,
    async () => {
      const calls: string[] = [];
      const events: string[][] = [];
      const { api, engine, state } = create({
        events,
        liveWorkspaceSyncTabs,
        load: () => Promise.resolve(),
        console: { error: (msg: string) => calls.push(msg) },
      });
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      let reads = 0;
      const primary = {
        window: { closed: false },
        capture: () => null,
        tabIds() {
          calls.push("primary-ids");
          reads++;
          if (
            boundary === "enumerate" && reads === 1 ||
            boundary === "confirm" && reads === 2
          ) releasePeer();
          return [];
        },
        async apply() {
          calls.push("primary-apply");
          entered.resolve();
          if (boundary === "await") await gate.promise;
          if (boundary === "reply") releasePeer();
          return {
            pendingContainerTabIds: [tabId],
            pendingDefaultContainer: true,
          };
        },
      };
      const release = await api.register(primary);
      const releasePeer = await api.register({
        window: { closed: false },
        capture: () => null,
        tabIds() {
          calls.push("peer-ids");
          return [];
        },
        apply() {
          calls.push("peer-apply");
          return Promise.resolve();
        },
      });
      state.selected.push(id);
      state.records[id] = { workspaceId: id, tabs: [] };
      const requests = engine()._applyRecords(
        [{ id: tabId, entity: { kind: "tab", workspaceId: id } }],
        { addIncomingFailedReason: (reason: string) => calls.push(reason) },
      );
      if (boundary === "await") {
        await entered.promise;
        releasePeer();
        gate.resolve();
      }
      const failed = await requests;
      const live = boundary === "live";
      const beforeApply = boundary === "enumerate";
      assertEquals(
        calls.filter((v) => v === "peer-ids").length,
        live ? 2 : beforeApply ? 0 : 1,
      );
      assertEquals(calls.includes("primary-apply"), !beforeApply);
      assertEquals(
        calls.includes("peer-apply"),
        live || boundary === "confirm",
      );
      assertEquals(failed, live ? [] : [tabId]);
      assertEquals(state.incomingFailures, failed);
      assertEquals(state.pendingApplies, live ? [] : [id]);
      assertEquals(
        state.containerPending,
        live ? { [id]: { tabs: [tabId], defaultContainer: true } } : {},
      );
      assertEquals(calls.includes("Workspace UI apply failed"), !live);
      releasePeer();
      release();
    },
  );
}

Deno.test("UV-05 releasing a retired registration twice cannot detach its successor", async () => {
  const { api, state } = create({
    events: [],
    liveWorkspaceSyncTabs,
    load: () => Promise.resolve(),
  });
  const reads: string[] = [];
  const provider = {
    window: { closed: false },
    capture(workspace: string) {
      reads.push(workspace);
      return null;
    },
  };
  const first = await api.register(provider);
  first();
  const second = await api.register(provider);
  try {
    first();
    state.selected.push(id);
    await api.capture();
    assertEquals(reads, [id]);
    second();
    await api.capture();
    assertEquals(reads, [id]);
  } finally {
    second();
  }
});

Deno.test("UV-05 stale capture never describes the result of a partial window list", async () => {
  const seen: string[] = [];
  const { api, state } = create({
    events: [],
    liveWorkspaceSyncTabs,
    load: () => Promise.resolve(),
    console: { error: () => {} },
  });
  const first = await api.register({
    window: { closed: false },
    capture() {
      seen.push("first");
      stop();
      return null;
    },
  });
  const stop = await api.register({
    window: { closed: false },
    capture() {
      seen.push("retired");
      return null;
    },
  });
  state.selected.push(id);
  const previous = { workspaceId: id, tabs: [] };
  state.records[id] = previous;
  await api.capture();
  assertEquals(seen, ["first"]);
  assertEquals(api.errorFor(id), "invalid-workspace");
  assertEquals(state.records[id], previous);
  first();
});

Deno.test("UV-05 registration rejects a duplicate owner and a cancelled request before publication", async () => {
  const { api, state } = create({
    events: [],
    liveWorkspaceSyncTabs,
    load: () => Promise.resolve(),
  });
  const reads: string[] = [];
  const provider = {
    window: { closed: false },
    capture(workspace: string) {
      reads.push(workspace);
      return null;
    },
  };
  const release = await api.register(provider);
  try {
    const duplicate = await api.register(provider).then(
      () => null,
      (e: unknown) => e,
    );
    assert(
      duplicate instanceof Error &&
        duplicate.message === "Workspace window already registered",
    );
    const cancelled = await api.register({ ...provider }, AbortSignal.abort())
      .then(() => null, (e: unknown) => e);
    assert(
      cancelled instanceof Error &&
        cancelled.message === "Workspace window registration cancelled",
    );
    state.selected.push(id);
    await api.capture();
    assertEquals(reads, [id]);
  } finally {
    release();
  }
});

for (const fault of ["attach", "detach", "closed", "capture"] as const) {
  Deno.test(
    "UV-05/06 interrupted Workspace registration cleans up on " + fault,
    async () => {
      const loaded = Promise.withResolvers<void>();
      const { api, state } = create({
        events: [],
        liveWorkspaceSyncTabs,
        load: () => loaded.promise,
        console: { error() {} },
      });
      const cancel = new AbortController();
      const signal: EventTarget = cancel.signal;
      const attach = signal.addEventListener.bind(signal);
      const detach = signal.removeEventListener.bind(signal);
      let listeners = 0;
      signal.addEventListener = (...args) => {
        attach(...args);
        listeners++;
        if (fault === "attach") throw new Error("listener setup");
      };
      signal.removeEventListener = (...args) => {
        detach(...args);
        listeners--;
        if (fault === "detach") throw new Error("listener cleanup");
      };
      let reads = 0;
      const provider = {
        window: { closed: false },
        capture() {
          reads++;
          if (fault === "capture" && reads === 1) cancel.abort();
          return null;
        },
      };
      // Use the real mutation queue and the callback whose cleanup is at
      // issue. Keep the runtime functions for the abort signal itself.
      if (fault === "capture") state.selected.push(id);
      const pending = api.register(provider, signal);
      if (fault === "closed") provider.window.closed = true;
      loaded.resolve();
      const result = await pending.then(
        (release: () => void) => release,
        (error: unknown) => error,
      );
      if (fault === "detach") {
        assert(typeof result === "function");
        assertThrows(() => result(), Error, "listener cleanup");
      } else {
        assert(
          result instanceof Error,
          "no successful publication after interruption",
        );
      }
      provider.window.closed = false;
      if (!state.selected.includes(id)) state.selected.push(id);
      await api.capture();
      assertEquals(
        reads,
        fault === "capture" ? 1 : 0,
        "no calls after interrupted registration",
      );
      assertEquals(listeners, 0, "removed the abort listener");
      const replacement = await api.register(provider);
      const baseline = reads;
      cancel.abort();
      await api.capture();
      assertEquals(
        reads,
        baseline + 1,
        "late cancellation cannot detach a replacement",
      );
      replacement();
    },
  );
}

function fixture(load = () => Promise.resolve(), privateWindow = false) {
  const events: string[][] = [];
  const sync = create({ load, events, privateWindow });
  const { state } = sync;
  const tab = { id: tabId };
  state.records[id] = { workspaceId: id, tabs: [tab] };
  state.selected.push(id);
  state.metadataKnown.push(id);
  state.pendingApplies.push(id);
  state.pendingCloses[id] = [tab];
  state.pendingBaselines[id] = { workspaceId: id, tabs: [tab] };
  state.protectedTabs[id] = [tabId];
  state.containerPending[id] = { tabs: [tabId], defaultContainer: true };
  const original = structuredClone(state);
  function assertPreserved() {
    assertEquals(state, original);
    assert(sync.api.isSelected(id));
    assert(!sync.api.isRetired(id));
    assert(!sync.api.isRetired(tabId));
    assertEquals(events, []);
  }
  return { sync, events, assertPreserved };
}

Deno.test("cancelling a workspace close during Sync startup leaves parent and tab records intact", async () => {
  const loading = Promise.withResolvers<void>();
  const { sync, assertPreserved } = fixture(() => loading.promise);
  const close = new AbortController();
  const pending = sync.controller.deleteWorkspace(id, close.signal);
  close.abort();
  loading.resolve();
  await pending;
  assertPreserved();
});

Deno.test("a cancelled deletion already queued behind another mutation leaves no tombstones or notifications", async () => {
  const { sync, assertPreserved } = fixture();
  await sync.api.ready();
  const gate = Promise.withResolvers<void>();
  const earlier = sync.mutate(() => gate.promise);
  const tail = sync.tail;
  const close = new AbortController();
  const pending = sync.controller.deleteWorkspace(id, close.signal);
  // Cross the same readiness barrier after deleteWorkspace and verify the
  // operation has actually entered the queue before cancelling it.
  await sync.api.ready();
  assertNotStrictEquals(sync.tail, tail);
  close.abort();
  gate.resolve();
  await Promise.all([earlier, pending]);
  assertPreserved();
});

Deno.test("confirmed deletion and legacy private-window requests still retire the workspace and its tab", async () => {
  for (const legacy of [false, true]) {
    const { sync, events } = fixture(undefined, legacy);
    if (legacy) await sync.controller.deleteWorkspace(id);
    else {await sync.controller.deleteWorkspace(
        id,
        new AbortController().signal,
      );}
    const { state, api } = sync;
    assert(!api.isSelected(id));
    assert(api.isRetired(id) && api.isRetired(tabId));
    assertEquals(Object.keys(state.deleted).sort(), [id, tabId].sort());
    assertEquals(state.excluded, [id]);
    assertEquals(state.records, {});
    assertEquals(state.pendingCloses, {});
    assertEquals(state.pendingBaselines, {});
    assertEquals(state.pendingApplies, []);
    assertEquals(state.protectedTabs, {});
    assertEquals(state.containerPending, {});
    assertEquals(state.metadataKnown, []);
    assertEquals(
      events.filter(([topic]) =>
        topic === "floorp.workspaces.sync.local-change"
      )
        .map(([, key]) => key).sort(),
      [id, tabId].sort(),
    );
  }
});

// Exercise the actual constructor and its cleanup while Sync is starting.
// Keep the window alive across component replacement, just as on hot reload.
const { startAdapter } = await import(
  "data:application/typescript," + encodeURIComponent(`
export function startAdapter(window, SessionStore, FloorpWorkspacesSync, hooks = {}) {
  const gBrowser = window.gBrowser, Ci = {
    nsIDocShell: {LOAD_CMD_HISTORY: 2, LOAD_CMD_PUSHSTATE: 4},
    nsIWebProgressListener: hooks.progress,
    nsIWebNavigation: {STOP_ALL: 3},
  };
  const Components = { results: {NS_BINDING_ABORTED: 0x804b0002, NS_BINDING_CANCELLED_OLD_LOAD: 0x805d0027} };
  const cleanups = [], onCleanup = fn => cleanups.push(fn);
  const createSignal = () => [() => 0, () => {}];
  const WORKSPACE_SYNC_CHANGED = "changed", WORKSPACE_SYNC_ENGINE_PREF = "engine";
  const WORKSPACE_TAB_MOVED_EVENT = "move", WORKSPACE_DATA_PREF_NAME = "data";
  const WORKSPACE_TAB_ATTRIBUTION_ID = "floorpWorkspaceId";
  const WORKSPACE_CONTAINER_BINDINGS_CHANGED = "bindings";
  const isWorkspaceSyncId = id => !!id;
  const observers = hooks.observers ?? {addObserver() {}, removeObserver() {}};
  const Services = {prefs: observers, obs: observers, wm: {getEnumerator: () => [...(hooks.otherWindows ?? []), window]}};
  Services.io = {newURI: spec => ({spec})};
  Services.scriptSecurityManager = {getSystemPrincipal: () => ({})};
  const ChromeUtils = {importESModule: () => ({
    PrivateBrowsingUtils: {isWindowPrivate: w => w === window ? false : w.isPrivate}, SessionStore, FloorpWorkspacesSync,
  })};
  class MutationObserver {
    observe() { hooks.attach?.("mutation", this); }
    disconnect() { hooks.detach?.("mutation", this); }
  }
  ${sources[2]}
  ${sources[0]}
  const stop = () => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); };
  try { new WorkspacesSyncController({}, hooks.lifetime); } catch (error) {
    stop();
    throw error;
  }
  return stop;
}
`)
);

// Drain all continuations of the released barrier before asserting absence
// of side effects. The constructor does not return an initialization promise.
function nextTurn() {
  const { port1, port2 } = new MessageChannel();
  return new Promise<void>((resolve) => {
    port1.onmessage = () => {
      port1.close();
      port2.close();
      resolve();
    };
    port2.postMessage(null);
  });
}

const sourceKey = "floorp-workspace-sync-reopen-source";
const targetKey = "floorp-workspace-sync-reopen-target";
const syncId = "floorp-workspace-sync-id";
const ownerKey = "floorp-workspace-sync-owner";

// Event targets and observers keep strong references to this window adapter.
// Make registration fail after taking ownership, or throw after removal.
for (
  const fault of [
    "attach progress",
    "attach mutation",
    "attach engine",
    "detach progress",
    "detach bindings",
    "unregister",
  ]
) {
  Deno.test(
    "workspace provider unwinds independent listeners after " + fault,
    async () => {
      const active = new Map<string, unknown>();
      const removed: string[] = [];
      const actions: string[] = [];
      function attach(name: string, listener: unknown) {
        assert(!active.has(name));
        active.set(name, listener);
        if (fault === "attach " + name) throw new Error(fault);
      }
      function detach(name: string, listener: unknown) {
        if (active.get(name) !== listener) return;
        removed.push(name);
        active.delete(name);
        if (fault === "detach " + name) throw new Error(fault);
      }
      const hooks = {
        attach,
        detach,
        observers: {
          addObserver(a: unknown, b: unknown) {
            if (typeof a === "string") attach(a, b);
            else attach(String(b), a);
          },
          removeObserver(a: unknown, b: unknown) {
            if (typeof a === "string") detach(a, b);
            else detach(String(b), a);
          },
        },
      };
      const container = {
        addEventListener: attach,
        removeEventListener: detach,
      };
      const browser = {
        tabs: [],
        tabContainer: container,
        addTabsProgressListener: (listener: unknown) =>
          attach("progress", listener),
        removeTabsProgressListener: (listener: unknown) =>
          detach("progress", listener),
      };
      const start = () =>
        startAdapter(
          {
            ...container,
            gBrowser: browser,
            closed: false,
            document: {},
            clearTimeout() {},
            dispatchEvent() {},
          },
          { promiseAllWindowsRestored: Promise.resolve() },
          {
            ready() {
              actions.push("ready");
            },
            register() {
              actions.push("register");
              return () => {
                actions.push("unregister");
                if (fault === "unregister") throw new Error(fault);
              };
            },
          },
          hooks,
        );
      if (fault.startsWith("attach")) {
        assertThrows(start, Error, fault);
        await nextTurn();
        assertEquals(actions, []);
      } else {
        const stop = start();
        await nextTurn();
        assertEquals(active.size, 14);
        assertEquals(actions, ["ready", "register"]);
        stop();
        stop();
        assertEquals(actions, ["ready", "register", "unregister"]);
        assertEquals(removed.length, 14);
      }
      assertEquals([...active.keys()], []);
      assert(removed.includes("move") && removed.includes("progress"));
    },
  );
}

function interruptedTransfers(
  otherWindows: object[] = [],
  lifetime?: AbortSignal,
) {
  const operations = Array.from({ length: 3 }, () => ({
    workspaceId: id,
    tabId: crypto.randomUUID(),
    token: crypto.randomUUID(),
  }));
  const tab = (name: string, data: Record<string, string>) => ({
    name,
    history: ["about:blank", "about:robots#" + name],
    data,
  });
  type Tab = ReturnType<typeof tab>;
  // Two interrupted replacements and a final orphaned source exercise
  // both the target loop and the subsequent scan for remaining sources.
  const sources = operations.map((op, i) =>
    tab("source" + i, { [sourceKey]: JSON.stringify(op) })
  );
  const targets = operations.slice(0, 2).map((op, i) =>
    tab("target" + i, {
      [targetKey]: JSON.stringify(op),
      [syncId]: op.tabId,
      [ownerKey]: id,
    })
  );
  const tabs = [sources[0], targets[0], sources[1], targets[1], sources[2]];
  const actions: string[] = [];
  const ready = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const gBrowser = {
    tabs,
    selectedTab: targets[1],
    tabContainer: new EventTarget(),
    addTabsProgressListener() {},
    removeTabsProgressListener() {},
    removeTab(tab: Tab, options: { skipSessionStore: boolean }) {
      actions.push("close " + tab.name + " skip=" + options.skipSessionStore);
      tabs.splice(tabs.indexOf(tab), 1);
      if (this.selectedTab === tab) this.selectedTab = tabs[0];
    },
  };
  const window = Object.assign(new EventTarget(), {
    gBrowser,
    document: {},
    closed: false,
    clearTimeout() {},
    setTimeout() {
      actions.push("retry");
    },
  });
  const stop = startAdapter(window, {
    promiseAllWindowsRestored: Promise.resolve(),
    getCustomTabValue: (tab: Tab, key: string) => tab.data[key] ?? "",
    setCustomTabValue(tab: Tab, key: string, value: string) {
      tab.data[key] = value;
    },
  }, {
    ready() {
      actions.push("ready");
      return ready.promise;
    },
    isRetired: () => false,
    finishContainerReopen(token: string, committed: boolean) {
      const index = operations.findIndex((op) => op.token === token);
      actions.push("finish " + index + " " + committed);
      return finish.promise;
    },
    register() {
      actions.push("register");
      return Promise.resolve(() => actions.push("unregister"));
    },
  }, { otherWindows, lifetime });
  return { ready, finish, stop, actions, operations, gBrowser, window };
}

Deno.test("restored transfers never inspect Private or unclassified browser tabs", async () => {
  let inspected = 0;
  const others = [true, undefined, "unavailable"].map((value) => ({
    get isPrivate() {
      if (value === "unavailable") throw new Error("window removed");
      return value;
    },
    get gBrowser() {
      inspected++;
      return { tabs: [] };
    },
  }));
  const s = interruptedTransfers(others);
  try {
    s.ready.resolve();
    s.finish.resolve();
    await nextTurn();
    assert(s.actions.includes("finish 2 false"));
    assert(s.actions.includes("register"));
    assertEquals(inspected, 0);
  } finally {
    s.stop();
  }
});

for (const cause of ["closed", "new document"]) {
  Deno.test(
    "a late Sync initialization cannot follow its window when " + cause,
    async () => {
      const s = interruptedTransfers();
      try {
        await nextTurn();
        assertEquals(s.actions, ["ready"]);
        const before = structuredClone(s.gBrowser.tabs);
        const selected = s.gBrowser.selectedTab;
        if (cause === "closed") s.window.closed = true;
        else s.window.document = {};
        s.ready.resolve();
        s.finish.resolve();
        await nextTurn();
        assertEquals(s.gBrowser.tabs, before);
        assert(s.gBrowser.selectedTab === selected);
        assertEquals(s.actions, ["ready"]);
      } finally {
        s.stop();
      }
    },
  );
}

for (const stage of ["before", "ready", "first finish", "after registration"]) {
  Deno.test(
    "a revoked workspace lease stops the Sync adapter without a component unload at " +
      stage,
    async () => {
      const controller = new AbortController();
      if (stage === "before") controller.abort();
      const s = interruptedTransfers([], controller.signal);
      try {
        await nextTurn();
        assertEquals(s.actions, stage === "before" ? [] : ["ready"]);
        if (stage === "first finish" || stage === "after registration") {
          s.ready.resolve();
          await nextTurn();
          assertEquals(s.actions.at(-1), "finish 0 false");
        }
        if (stage === "after registration") {
          s.finish.resolve();
          await nextTurn();
          assertEquals(s.actions.at(-1), "register");
        }
        const members = structuredClone(s.gBrowser.tabs);
        const selected = s.gBrowser.selectedTab;
        const actions = [...s.actions];
        if (stage === "after registration") actions.push("unregister");
        controller.abort();
        assertEquals(s.actions, actions);
        s.ready.resolve();
        s.finish.resolve();
        await nextTurn();
        assertEquals(s.gBrowser.tabs, members);
        assert(s.gBrowser.selectedTab === selected);
        assertEquals(s.actions, actions);
        s.stop();
        assertEquals(s.actions, actions);
      } finally {
        s.stop();
      }
    },
  );
}

for (const stopAt of ["ready", "first finish", "after registration"]) {
  Deno.test("restored workspace transfers with stop at " + stopAt, async () => {
    const s = interruptedTransfers();
    await nextTurn();
    assertEquals(s.actions, ["ready"]);
    if (stopAt !== "ready") {
      s.ready.resolve();
      await nextTurn();
      assertEquals(s.actions, [
        "ready",
        "close target0 skip=true",
        "finish 0 false",
      ]);
    }
    const before = structuredClone({
      tabs: s.gBrowser.tabs,
      actions: s.actions,
    });
    const selected = s.gBrowser.selectedTab;
    if (stopAt !== "after registration") s.stop();
    s.ready.resolve();
    s.finish.resolve();
    await nextTurn();
    if (stopAt !== "after registration") {
      assertEquals(s.gBrowser.tabs, before.tabs);
      assert(s.gBrowser.selectedTab === selected);
      assertEquals(s.actions, before.actions);
      return;
    }
    s.stop();
    assertEquals(s.actions, [
      "ready",
      "close target0 skip=true",
      "finish 0 false",
      "close target1 skip=true",
      "finish 1 false",
      "finish 2 false",
      "register",
      "unregister",
    ]);
    assertEquals(s.gBrowser.tabs.map((tab) => tab.name), [
      "source0",
      "source1",
      "source2",
    ]);
    for (const [i, tab] of s.gBrowser.tabs.entries()) {
      assertEquals(tab.data[syncId], s.operations[i].tabId);
      assertEquals(tab.data[ownerKey], id);
      assertEquals(tab.data[sourceKey], "");
    }
  });
}

// A native STOP for the cancelled load can arrive one task before the
// browser reports the superseding navigation. The incoming apply must
// neither suppress the new navigation nor declare it a failed download.
for (
  const signal of [
    "start",
    "history",
    "no-content",
    "unconfirmed",
    "replacement",
    "blank",
    "other-error",
    "same-url-retry",
  ]
) {
  Deno.test("workspace incoming STOP before " + signal, async () => {
    const flags = {
      STATE_START: 1,
      STATE_STOP: 16,
      STATE_IS_DOCUMENT: 0x20000,
      STATE_IS_NETWORK: 0x40000,
    };
    const old = "https://example.invalid/original";
    const incoming = "https://example.invalid/remote";
    const tab = {};
    const browser = {
      currentURI: { spec: signal === "blank" ? "about:blank" : old },
      isNavigating: ["start", "replacement", "blank", "other-error"].includes(
        signal,
      ),
      loadURI() {},
    };
    type Listener = {
      onStateChange(...args: unknown[]): void;
      onLocationChange(...args: unknown[]): void;
    };
    let listener!: Listener;
    const gBrowser = {
      tabs: [tab],
      tabContainer: new EventTarget(),
      addTabsProgressListener(value: Listener) {
        listener = value;
      },
      removeTabsProgressListener() {},
      getBrowserForTab: () => browser,
    };
    const timers = new Map<number, { delay: number; run(): void }>();
    let next = 1;
    const win = Object.assign(new EventTarget(), {
      document: {},
      gBrowser,
      setTimeout(run: () => void, delay: number) {
        timers.set(++next, { run, delay });
        return next;
      },
      clearTimeout(id: number) {
        timers.delete(id);
      },
    });
    const flush = (limit: number) => {
      for (const [id, timer] of Array.from(timers)) {
        if (timer.delay <= limit && timers.delete(id)) timer.run();
      }
    };
    type Controller = {
      navigateIncoming(
        tab: object,
        url: string,
        title: string,
      ): { promise: Promise<void> };
      incomingNavigations: Map<object, unknown>;
      replacementTabs: WeakSet<object>;
    };
    let controller!: Controller;
    const stop = startAdapter(win, {
      promiseAllWindowsRestored: Promise.resolve(),
      getCustomTabValue: () => "",
    }, {
      ready: () => Promise.resolve(),
      register(value: Controller) {
        controller = value;
        return () => {};
      },
    }, { progress: flags });
    try {
      await nextTurn();
      if (signal === "replacement") controller.replacementTabs.add(tab);
      const progress = {
        isTopLevel: true,
        isLoadingDocument: false,
        loadType: 1,
      };
      const request = (spec: string) => ({
        QueryInterface: () => ({ originalURI: { spec } }),
      });
      if (signal === "same-url-retry") {
        browser.loadURI = () => {
          browser.isNavigating = true;
          listener.onStateChange(
            browser,
            progress,
            request(incoming),
            flags.STATE_STOP | flags.STATE_IS_NETWORK,
            0x804b0002,
          );
          browser.isNavigating = false;
        };
      }
      const navigation = controller.navigateIncoming(tab, incoming, "title");
      const outcome = navigation.promise.then(
        () => "resolved",
        () => "rejected",
      );
      if (signal === "same-url-retry") {
        flush(0);
        assert(controller.incomingNavigations.get(tab) === navigation);
        browser.currentURI.spec = incoming;
        listener.onLocationChange(
          browser,
          progress,
          request(incoming),
          browser.currentURI,
          0,
        );
        assertEquals(await outcome, "resolved");
        assertEquals(controller.incomingNavigations.size, 0);
        return;
      }
      listener.onStateChange(
        browser,
        progress,
        request(incoming),
        flags.STATE_STOP | flags.STATE_IS_NETWORK,
        signal === "history"
          ? 0x805d0027
          : signal === "other-error"
          ? 0x80004005
          : signal === "unconfirmed"
          ? 0
          : 0x804b0002,
      );
      browser.isNavigating = false;
      flush(0);
      if (signal === "start") {
        listener.onStateChange(
          browser,
          progress,
          request(old),
          flags.STATE_START | flags.STATE_IS_DOCUMENT,
          0,
        );
      } else if (signal === "history") {
        listener.onLocationChange(browser, { ...progress, loadType: 2 }, null, {
          spec: old,
        }, 0);
      } else if (signal === "unconfirmed") {
        flush(30_000);
      }
      assertEquals(controller.incomingNavigations.size, 0);
      assertEquals(
        await outcome,
        signal === "start" || signal === "history" ? "resolved" : "rejected",
      );
      assertEquals(
        browser.currentURI.spec,
        signal === "blank" ? "about:blank" : old,
      );
    } finally {
      stop();
    }
    assertEquals(timers.size, 0);
  });
}
