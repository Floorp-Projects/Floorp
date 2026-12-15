// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert";

const root = new URL(
  "../../browser-features/chrome/common/workspaces/",
  import.meta.url,
);
const read = (path: string) => Deno.readTextFile(new URL(path, root));
const services = await Promise.all([
  "utils/workspace-log.ts",
  "utils/workspaces-archive-service.ts",
  "workspacesService.ts",
].map(async (path) =>
  (await read(path)).replace(/^import [^;]+;$/gm, "").replace(/^export /gm, "")
));
const popup = await read("toolbar/popup-element.tsx");
const handlers = popup.slice(
  popup.indexOf("\n", popup.indexOf("const [restoreError,")),
  popup.indexOf("const formatRelativeTime ="),
) + popup.slice(
  popup.indexOf("const loadArchivedWorkspaces ="),
  popup.indexOf("addI18nObserver(()"),
);
// Exercise the real service methods and popup handlers without profile I/O,
// a Solid render, or redirecting the process-wide console.
const { create } = await import(
  "data:application/typescript," + encodeURIComponent(`
export function create({console, IOUtils, PathUtils, Services}) {
  // Supply a window-local target for the real restore focus guard.
  const tabContainer = new EventTarget();
  const globalThis = {gBrowser: {selectedTab: {}, tabContainer}};
  ${services.join("\n")}
  const archive = new WorkspacesArchiveService();
  const service = Object.assign(Object.create(WorkspacesService.prototype), {
    archiveService: archive, workspaceActive: () => true,
    tabManagerCtx: {restoreEpoch: 1},
    archiveLifetime: new AbortController(),
    getSelectedWorkspaceID: () => "workspace-canary",
  });
  function handlers(ctx, setRestoreError) {
    const props = {ctx}, texts = () => ({restoreError: "restore failed"});
    let cleanup = () => {};
    const onCleanup = fn => { cleanup = fn; };
    let mode = false, loading = false, entries = [];
    const setIsRestoreMode = value => { mode = value; };
    const isRestoreMode = () => mode;
    const setIsLoadingRestore = value => { loading = value; };
    const isLoadingRestore = () => loading;
    const setArchivedWorkspaces = value => { entries = value; };
    const archivedWorkspaces = () => entries;
    ${handlers}
    return {
      loadArchivedWorkspaces, toggleRestoreMode, handleRestore, handleDelete,
      state: () => ({ mode, loading, entries }),
      dispose: () => cleanup(),
    };
  }
  return {archive, service, handlers};
}
`)
);

const id = "archive-canary";
const profile = "/synthetic/profile-canary";
const directory = profile + "/workspaces/archive";
const url = "https://archive.invalid/tab-canary";
const snapshot = {
  capturedAt: 1,
  workspace: { workspaceId: "workspace-canary", name: "name-canary" },
  tabs: [{ url }],
};
const failure = new Error(profile + "/" + id + ": " + url);
const fail = () => Promise.reject(failure);

function fixture(broken = false, onError?: () => void) {
  const logs: unknown[][] = [];
  const io = {
    exists: () => Promise.resolve(true),
    makeDirectory: fail,
    writeJSON: fail,
    remove: fail,
    getChildren: () =>
      Promise.resolve([
        directory + "/" + id + ".json",
        directory + "/good.json",
      ]),
    readJSON: (path: string): Promise<unknown> =>
      Promise.resolve(
        path.endsWith("/good.json") ? { version: 1, snapshot } : {},
      ),
  };
  const api = create({
    console: {
      error: (...args: unknown[]) => {
        logs.push(["error", ...args]);
        onError?.();
        if (broken) throw new Error("console unavailable");
      },
      warn: (...args: unknown[]) => logs.push(["warn", ...args]),
    },
    IOUtils: io,
    PathUtils: {
      profileDir: profile,
      join: (...parts: string[]) => parts.join("/"),
    },
    Services: { uuid: { generateUUID: () => id } },
  });
  return { ...api, io, logs };
}

for (const stop of ["exists", "children", "first"] as const) {
  for (const cause of ["retired", "restored"] as const) {
    Deno.test(`archive enumeration stops after ${stop} when ${cause}`, async () => {
      const { service, io, logs } = fixture();
      const calls: string[] = [];
      let live = true;
      service.workspaceActive = () => live;
      const visit = (phase: string) => {
        calls.push(phase);
        if (stop !== phase) return;
        if (cause === "retired") live = false;
        else service.tabManagerCtx.restoreEpoch++;
      };
      io.exists = () => {
        visit("exists");
        return Promise.resolve(true);
      };
      io.getChildren = () => {
        visit("children");
        return Promise.resolve([directory + "/a.json", directory + "/b.json"]);
      };
      io.readJSON = (path: string) => {
        visit(path.endsWith("a.json") ? "first" : "second");
        return Promise.resolve({ version: 1, snapshot });
      };
      assertEquals(await service.listArchivedWorkspaces(), []);
      const order = ["exists", "children", "first", "second"];
      assertEquals(calls, order.slice(0, order.indexOf(stop) + 1));
      assertEquals(logs, []);
    });
  }
}

Deno.test("a restore during the invalid archive diagnostic stops enumeration", async () => {
  const { service, io, logs } = fixture(false, () => {
    service.tabManagerCtx.restoreEpoch++;
  });
  const calls: string[] = [];
  const read = io.readJSON;
  io.readJSON = (path: string) => {
    calls.push(path);
    return read(path);
  };
  assertEquals(await service.listArchivedWorkspaces(), []);
  assertEquals(logs.length, 1);
  assertEquals(calls, [directory + "/" + id + ".json"]);
});

Deno.test("a failed console cannot replace I/O errors or hide readable archives", async () => {
  const { archive, service, logs } = fixture(true);
  assertStrictEquals(
    await assertRejects(() => archive.saveSnapshot(snapshot)),
    failure,
  );
  assertEquals(await service.deleteArchivedWorkspace(id), false);
  assertEquals((await archive.listSnapshots()).length, 1);
  assertEquals(logs.length, 4);
});

Deno.test("archive I/O preserves errors for callers but logs only the failed operation", async () => {
  const { archive, io, logs } = fixture();
  io.exists = () => Promise.resolve(false);
  const save = () => archive.saveSnapshot(snapshot);
  assertStrictEquals(await assertRejects(save), failure);
  io.exists = () => Promise.resolve(true);
  assertStrictEquals(await assertRejects(save), failure);
  assertStrictEquals(
    await assertRejects(() => archive.removeSnapshot(id)),
    failure,
  );
  assertEquals(await archive.loadSnapshot(id), null);
  const list = await archive.listSnapshots();
  assertEquals(list.length, 1);
  assertEquals(list[0].filePath, directory + "/good.json");
  io.readJSON = fail;
  assertEquals(await archive.loadSnapshot(id), null);
  assertEquals(
    logs,
    [
      "failed to ensure directory",
      "failed to write JSON",
      "failed to remove file",
      "failed to decode snapshot",
      "skipping invalid archive",
      "failed to read JSON",
    ].map((message) => ["error", "WorkspacesArchiveService: " + message]),
  );
});

Deno.test("failed archive deletion and missing snapshots never print the ID or exception", async () => {
  const { service, io, logs } = fixture();
  assertEquals(await service.deleteArchivedWorkspace(id), false);
  io.readJSON = () => Promise.resolve(null);
  assertEquals(await service.restoreArchivedWorkspace(id), null);
  assertEquals(service.releaseRestoreFocus, undefined);
  assertEquals(logs, [
    ["error", "WorkspacesArchiveService: failed to remove file"],
    ["error", "WorkspacesService: failed to delete archived workspace"],
    ["warn", "WorkspacesService: no snapshot found for archive"],
  ]);
});

Deno.test("archive popup failures retain the user-facing error but never log rejected values", async () => {
  const { handlers, logs } = fixture();
  const errors: string[] = [];
  const ctx = {
    listArchivedWorkspaces: (): Promise<unknown[]> => fail(),
    restoreArchivedWorkspace: fail,
    deleteArchivedWorkspace: fail,
  };
  const ui = handlers(ctx, (text: string | null) => {
    if (text) errors.push(text);
  });
  await ui.loadArchivedWorkspaces();
  ctx.listArchivedWorkspaces = () => Promise.resolve([]);
  await ui.handleRestore(id);
  await ui.handleDelete(id, new Event("click"));
  assertEquals(errors, Array(3).fill("restore failed"));
  assertEquals(logs, [
    ["error", "WorkspacesPopup: failed to load archives"],
    ["error", "WorkspacesPopup: failed to restore workspace"],
    ["error", "WorkspacesPopup: failed to delete archive"],
  ]);
});

for (const late of ["entries", "error", "shutdown"] as const) {
  Deno.test(`older archive popup ${late} cannot replace a later request`, async () => {
    const { handlers, logs } = fixture();
    const errors: string[] = [];
    const older = Promise.withResolvers<unknown[]>();
    const later = Promise.withResolvers<unknown[]>();
    let reads = 0;
    const ui = handlers({
      listArchivedWorkspaces: () =>
        ++reads === 1 ? older.promise : later.promise,
    }, (message: string | null) => {
      if (message) errors.push(message);
    });
    const initial = ui.toggleRestoreMode();
    assertEquals(ui.state(), { mode: true, loading: true, entries: [] });
    await ui.toggleRestoreMode();
    assertEquals(ui.state(), { mode: false, loading: false, entries: [] });
    const fresh = ui.toggleRestoreMode();
    if (late === "entries") {
      later.resolve(["latest"]);
      await fresh;
      older.resolve(["stale"]);
      await initial;
      assertEquals(ui.state(), {
        mode: true,
        loading: false,
        entries: ["latest"],
      });
    } else {
      if (late === "shutdown") ui.dispose();
      const atClose = ui.state();
      older.reject(failure);
      await initial;
      assertEquals(ui.state(), atClose);
      later.resolve(["current"]);
      await fresh;
      assertEquals(
        ui.state(),
        late === "shutdown"
          ? atClose
          : { mode: true, loading: false, entries: ["current"] },
      );
    }
    assertEquals(errors, []);
    assertEquals(logs, []);
    assertEquals(reads, 2);
  });
}

for (const op of ["restore", "delete"] as const) {
  for (const outcome of ["success", "false", "error"] as const) {
    Deno.test(`a late archive ${op} ${outcome} cannot close or refresh another view`, async () => {
      const { handlers, logs } = fixture();
      const errors: string[] = [];
      const pending = Promise.withResolvers<unknown>();
      let reads = 0;
      const ui = handlers({
        listArchivedWorkspaces: () => Promise.resolve([++reads]),
        restoreArchivedWorkspace: () => pending.promise,
        deleteArchivedWorkspace: () => pending.promise,
      }, (message: string | null) => {
        if (message) errors.push(message);
      });
      await ui.toggleRestoreMode();
      const action = op === "restore"
        ? ui.handleRestore(id)
        : ui.handleDelete(id, new Event("click"));
      assertEquals(ui.state().loading, true);
      await ui.toggleRestoreMode();
      await ui.toggleRestoreMode();
      assertEquals(ui.state(), { mode: true, loading: false, entries: [2] });
      if (outcome === "error") pending.reject(failure);
      else pending.resolve(outcome === "success" ? id : false);
      await action;
      assertEquals(ui.state(), { mode: true, loading: false, entries: [2] });
      assertEquals(reads, 2);
      assertEquals(errors, []);
      assertEquals(logs, []);
    });
  }
}

Deno.test("the archive popup bounds stalled reads and releases both slots on completion", async () => {
  const { handlers, logs } = fixture();
  const errors: string[] = [];
  const held = Promise.withResolvers<unknown[]>();
  let reads = 0;
  const ui = handlers({
    listArchivedWorkspaces: () =>
      ++reads <= 2 ? held.promise : Promise.resolve(["current"]),
  }, (message: string | null) => {
    if (message) errors.push(message);
  });
  const a = ui.toggleRestoreMode();
  await ui.toggleRestoreMode();
  const b = ui.toggleRestoreMode();
  assertEquals(reads, 2);
  for (let i = 0; i < 32; i++) {
    await ui.toggleRestoreMode();
    await ui.toggleRestoreMode();
    assertEquals(reads, 2);
    assertEquals(ui.state(), { mode: true, loading: false, entries: [] });
  }
  assertEquals(errors, Array(32).fill("restore failed"));
  held.reject(failure);
  await Promise.all([a, b]);
  assertEquals(logs, []);
  await ui.toggleRestoreMode();
  await ui.toggleRestoreMode();
  assertEquals(ui.state(), {
    mode: true,
    loading: false,
    entries: ["current"],
  });
  assertEquals(reads, 3);
});

for (const stop of ["close", "dispose"] as const) {
  Deno.test(`a popup ${stop} ends its in-flight archive enumeration before the next file`, async () => {
    const { handlers, service, io, logs } = fixture();
    const active = Promise.withResolvers<void>();
    const held = Promise.withResolvers<unknown>();
    const reads: string[] = [];
    io.readJSON = (path: string) => {
      reads.push(path);
      active.resolve();
      return held.promise;
    };
    const ui = handlers(service, () => {});
    const pending = ui.toggleRestoreMode();
    await active.promise;
    if (stop === "close") await ui.toggleRestoreMode();
    else ui.dispose();
    held.resolve({ version: 1, snapshot });
    await pending;
    assertEquals(reads, [directory + "/" + id + ".json"]);
    assertEquals(logs, []);
    assertEquals((await service.listArchivedWorkspaces()).length, 2);
    assertEquals(reads.length, 3);
  });
}
