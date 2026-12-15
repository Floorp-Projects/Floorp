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
    const setIsLoadingRestore = () => {}, setArchivedWorkspaces = () => {};
    ${handlers}
    return {loadArchivedWorkspaces, handleRestore, handleDelete};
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

function fixture(broken = false) {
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
