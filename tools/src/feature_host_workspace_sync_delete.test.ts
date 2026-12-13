// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertNotStrictEquals } from "@std/assert";

// Run the real window adapter, readiness barrier, mutation queue and Sync
// deletion together. Only the Gecko bindings and profile storage are local.
const sources = await Promise.all([
  "chrome/common/workspaces/workspacesSync.ts",
  "modules/modules/workspaces/FloorpWorkspacesSync.sys.mts",
].map(async (path) => {
  const file = new URL("../../browser-features/" + path, import.meta.url);
  return (await Deno.readTextFile(file))
    .replace(/^import [^;]+;$/gm, "")
    .replace(/^export /gm, "");
}));
const { create } = await import(
  "data:application/typescript," + encodeURIComponent(`
export function create({load, events, privateWindow}) {
  const Ci = {nsIDocShell: {}}, PathUtils = {join: () => "memory"};
  const WORKSPACE_SYNC_CHANGED = "sync-changed";
  const WORKSPACE_CONTAINER_BINDINGS_CHANGED = "bindings";
  const WORKSPACE_CONTAINER_ASSOCIATION_CHANGED = "association";
  const isWorkspaceSyncId = id => !!id;
  const Services = {
    obs: {
      addObserver() {},
      notifyObservers(_, topic, id) { events.push([topic, id]); },
    },
    prefs: {addObserver() {}, getStringPref: () => "device"},
  };
  const ChromeUtils = {
    importESModule: () => ({
      JSONFile: class {
        data = emptyState();
        load = load;
        saveSoon() { events.push(["save"]); }
      },
      WorkspaceContainerBindings: {ready() {}},
      SyncEngine: class {}, Store: class {}, LegacyTracker: class {},
      CryptoWrapper: class {}, Utils: {deferGetSet() {}},
    }),
  };
  ${sources.join("\n")}
  const api = FloorpWorkspacesSync;
  const controller = Object.assign(
    Object.create(WorkspacesSyncController.prototype), {api, privateWindow},
  );
  return {controller, api, state: state(), mutate, get tail() { return mutationTail; }};
}
`)
);

const id = crypto.randomUUID();
const tabId = crypto.randomUUID();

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
