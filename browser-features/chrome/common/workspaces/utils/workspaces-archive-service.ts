/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { logWorkspace } from "./workspace-log.ts";
import type { TWorkspace, TWorkspaceSnapshot } from "./type.ts";
import type {
  WorkspaceArchiveFile,
  WorkspaceArchiveSummary,
} from "./archive-types.ts";

const SNAPSHOT_FILE_EXTENSION = ".json";

const ensureDirectory = async (path: string, canSave?: () => boolean) => {
  try {
    if (!(await IOUtils.exists(path))) {
      if (canSave && !canSave()) return false;
      await IOUtils.makeDirectory(path);
    }
    return true;
  } catch (error) {
    logWorkspace(
      "error",
      "WorkspacesArchiveService: failed to ensure directory",
    );
    throw error;
  }
};

const normalizeUUID = (uuid: string): string => uuid.replace(/[{}]/g, "");

const createArchiveId = () =>
  normalizeUUID(Services.uuid.generateUUID().toString());

export const buildSummary = (
  archiveId: string,
  snapshot: TWorkspaceSnapshot,
  filePath: string,
): WorkspaceArchiveSummary => {
  const summary: WorkspaceArchiveSummary = {
    archiveId,
    workspaceId: snapshot.workspace.workspaceId,
    name: snapshot.workspace.name,
    userContextId: snapshot.workspace.userContextId,
    capturedAt: snapshot.capturedAt,
    filePath,
    tabCount: snapshot.tabs.length,
  };
  if (Object.hasOwn(snapshot.workspace, "icon")) {
    summary.icon = snapshot.workspace.icon;
  }
  return summary;
};

export const createArchiveFile = (
  snapshot: TWorkspaceSnapshot,
): WorkspaceArchiveFile => ({
  version: 1,
  snapshot,
});

export const applyWorkspaceSnapshotMetadata = (
  workspace: TWorkspace,
  snapshotWorkspace: TWorkspaceSnapshot["workspace"],
): TWorkspace => {
  const restoredWorkspace: TWorkspace = {
    ...workspace,
    name: snapshotWorkspace.name,
    userContextId: snapshotWorkspace.userContextId,
  };
  if (Object.hasOwn(snapshotWorkspace, "icon")) {
    restoredWorkspace.icon = snapshotWorkspace.icon;
  } else {
    delete restoredWorkspace.icon;
  }
  return restoredWorkspace;
};

export const filterJsonFiles = (paths: string[]) =>
  paths.filter((path) => path.toLowerCase().endsWith(SNAPSHOT_FILE_EXTENSION));

const getArchiveDirectory = () =>
  PathUtils.join(PathUtils.profileDir, "workspaces", "archive");

const getSnapshotPath = (archiveId: string) =>
  PathUtils.join(
    getArchiveDirectory(),
    `${archiveId}${SNAPSHOT_FILE_EXTENSION}`,
  );

const safeReadJSON = async <T>(path: string): Promise<T | null> => {
  try {
    const json = await IOUtils.readJSON(path);
    return json as T;
  } catch {
    logWorkspace("error", "WorkspacesArchiveService: failed to read JSON");
    return null;
  }
};

const safeWriteJSON = async (
  path: string,
  data: WorkspaceArchiveFile,
  current?: () => boolean,
) => {
  const expected = JSON.stringify(data);
  const bytes = new TextEncoder().encode(expected).byteLength;
  if (current && !current()) return false;
  let receipt: unknown;
  try {
    receipt = await IOUtils.writeJSON(path, data, {
      mode: "create",
      flush: true,
    });
  } catch (error) {
    logWorkspace("error", "WorkspacesArchiveService: failed to write JSON");
    throw error;
  }
  // The generated declaration still describes a numeric return. The
  // current Runtime reports {jsonLength, size} for an uncompressed write.
  const size = receipt && typeof receipt === "object" && "size" in receipt
    ? receipt.size
    : receipt;
  if (size !== bytes || (current && !current())) return false;
  // A complete count does not prove the same snapshot can be restored.
  // Never close live members or remove an unrecognized file on mismatch.
  const saved = await safeReadJSON<unknown>(path);
  return JSON.stringify(saved) === expected && (!current || current());
};

const safeRemoveFile = async (
  path: string,
  canRemove?: () => boolean,
  expected?: string,
) => {
  try {
    if (!await IOUtils.exists(path)) return expected === undefined;
    if (expected !== undefined) {
      // The restoration can wait on native tabs and SessionStore. Recheck
      // the file after that work, including metadata unknown to the reader.
      if (canRemove && !canRemove()) return false;
      const current = await safeReadJSON<unknown>(path);
      if (JSON.stringify(current) !== expected) return false;
    }
    if (canRemove && !canRemove()) return false;
    await IOUtils.remove(path);
    return true;
  } catch (error) {
    logWorkspace("error", "WorkspacesArchiveService: failed to remove file");
    throw error;
  }
};

const parseArchiveIdFromPath = (path: string): string => {
  const directory = getArchiveDirectory();
  let archiveId = path.startsWith(directory)
    ? path.substring(directory.length)
    : path;
  archiveId = archiveId.replace(/^[/\\]/, "");
  if (archiveId.toLowerCase().endsWith(SNAPSHOT_FILE_EXTENSION)) {
    archiveId = archiveId.slice(0, -SNAPSHOT_FILE_EXTENSION.length);
  }
  return archiveId;
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isWorkspaceArchiveFile = (
  value: unknown,
): value is WorkspaceArchiveFile => {
  if (!isRecord(value)) {
    return false;
  }
  if (value.version !== 1) {
    return false;
  }
  if (!("snapshot" in value) || !isRecord(value.snapshot)) {
    return false;
  }
  return true;
};

const decodeSnapshot = (data: unknown): TWorkspaceSnapshot => {
  if (!isWorkspaceArchiveFile(data)) {
    throw new Error("WorkspacesArchiveService: invalid archive file format");
  }
  return data.snapshot;
};

export class WorkspacesArchiveService {
  private readonly loaded = new WeakMap<
    TWorkspaceSnapshot,
    { path: string; contents: string }
  >();

  public saveSnapshot(snapshot: TWorkspaceSnapshot): Promise<string>;
  public saveSnapshot(
    snapshot: TWorkspaceSnapshot,
    canSave: () => boolean,
  ): Promise<string | null>;
  public async saveSnapshot(
    snapshot: TWorkspaceSnapshot,
    canSave?: () => boolean,
  ): Promise<string | null> {
    const archiveDirectory = getArchiveDirectory();
    if (!await ensureDirectory(archiveDirectory, canSave)) return null;

    const archiveId = createArchiveId();
    const path = getSnapshotPath(archiveId);

    // A window can lose its lease during either directory lookup or creation.
    if (canSave && !canSave()) return null;
    if (!await safeWriteJSON(path, createArchiveFile(snapshot), canSave)) {
      if (canSave) return null;
      throw new Error("Unconfirmed workspace archive");
    }

    return archiveId;
  }

  public async loadSnapshot(
    archiveId: string,
  ): Promise<TWorkspaceSnapshot | null> {
    const path = getSnapshotPath(archiveId);
    const data = await safeReadJSON<unknown>(path);
    if (!data) {
      return null;
    }
    try {
      const snapshot = decodeSnapshot(data);
      this.loaded.set(snapshot, { path, contents: JSON.stringify(data) });
      return snapshot;
    } catch {
      logWorkspace(
        "error",
        "WorkspacesArchiveService: failed to decode snapshot",
      );
      return null;
    }
  }

  public async removeSnapshot(
    archiveId: string,
    canRemove?: () => boolean,
    restored?: TWorkspaceSnapshot,
  ): Promise<boolean> {
    const path = getSnapshotPath(archiveId);
    // Explicit deletion retains its existing semantics. Automatic removal
    // consumes only the revision read for this specific restore.
    if (!restored) return await safeRemoveFile(path, canRemove);
    const record = this.loaded.get(restored);
    if (!record || record.path !== path) return false;
    this.loaded.delete(restored);
    return await safeRemoveFile(path, canRemove, record.contents);
  }

  public async listSnapshots(
    current?: () => boolean,
  ): Promise<WorkspaceArchiveSummary[]> {
    if (current && !current()) return [];
    const archiveDirectory = getArchiveDirectory();
    const exists = await IOUtils.exists(archiveDirectory);
    if (!exists || (current && !current())) {
      return [];
    }

    const children = await IOUtils.getChildren(archiveDirectory);
    if (current && !current()) return [];
    const summaries: WorkspaceArchiveSummary[] = [];

    for (const child of filterJsonFiles(children)) {
      const archiveId = parseArchiveIdFromPath(child);
      const data = await safeReadJSON<unknown>(child);
      // A completed restore can leave the window ready again but with a
      // different owner or epoch. Stop before decoding or reading a peer.
      if (current && !current()) return [];
      if (!data) {
        continue;
      }
      try {
        const snapshot = decodeSnapshot(data);
        const summary = buildSummary(archiveId, snapshot, child);
        summaries.push(summary);
      } catch {
        logWorkspace(
          "error",
          "WorkspacesArchiveService: skipping invalid archive",
        );
        if (current && !current()) return [];
      }
    }

    return summaries.sort((a, b) => b.capturedAt - a.capturedAt);
  }

  public async clearAll(): Promise<void> {
    const archiveDirectory = getArchiveDirectory();
    const exists = await IOUtils.exists(archiveDirectory);
    if (!exists) {
      return;
    }

    const children = await IOUtils.getChildren(archiveDirectory);
    for (const child of filterJsonFiles(children)) {
      await safeRemoveFile(child);
    }
  }
}
