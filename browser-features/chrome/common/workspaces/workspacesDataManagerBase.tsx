/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */
import { WORKSPACE_EMPTY_DEFAULT_ID } from "./utils/workspaces-static-names.ts";
import { logWorkspace } from "./utils/workspace-log.ts";
import { type TWorkspace, zWorkspaceID } from "./utils/type";
import type { TWorkspaceSnapshot, TWorkspacesStoreData } from "./utils/type";
import { applyWorkspaceSnapshotMetadata } from "./utils/workspaces-archive-service.ts";
import {
  selectedWorkspaceID,
  setSelectedWorkspaceID,
  setWorkspacesDataStore,
  workspacesDataStore,
} from "./data/data";
import type { TWorkspaceID } from "./utils/type";
import { isRight } from "fp-ts/Either";

export interface WorkspacesDataManagerBase {
  createWorkspace(name: string): TWorkspaceID;
  deleteWorkspace(id: TWorkspaceID): void;
  setCurrentWorkspaceID(id: TWorkspaceID): void;
  setDefaultWorkspace(id: TWorkspaceID): void;
  isWorkspaceID(id: string): id is TWorkspaceID;
  getRawWorkspace(id: TWorkspaceID): TWorkspace | undefined;
  getSelectedWorkspaceID(): TWorkspaceID;
  getDefaultWorkspaceID(): TWorkspaceID;
}

export class WorkspacesDataManager implements WorkspacesDataManagerBase {
  private findFallbackWorkspaceID(
    excludeId: TWorkspaceID,
  ): TWorkspaceID | null {
    for (
      const id of (workspacesDataStore.data as unknown as Map<
        TWorkspaceID,
        TWorkspace
      >).keys()
    ) {
      if (id !== excludeId) {
        return id;
      }
    }

    return null;
  }

  private newWorkspaceID(
    requireCurrent?: () => void,
    restoredFrom?: TWorkspaceID,
  ): TWorkspaceID {
    // A partial store can still refer to a workspace outside the map.
    // Never adopt those references, or the source of an archived copy.
    for (let attempt = 0; attempt < 4; attempt++) {
      const candidate = zWorkspaceID.decode(
        Services.uuid.generateUUID().toString().replaceAll(/[{}]/g, ""),
      );
      if (!isRight(candidate)) break;
      requireCurrent?.();
      const id = candidate.right;
      if (
        id !== WORKSPACE_EMPTY_DEFAULT_ID && id !== restoredFrom &&
        id !== workspacesDataStore.defaultID && id !== selectedWorkspaceID() &&
        !workspacesDataStore.order.includes(id) &&
        workspacesDataStore.data instanceof Map &&
        !workspacesDataStore.data.has(id)
      ) return id;
    }
    throw new Error("Failed to generate a fresh workspace ID");
  }

  /**
   * Returns new workspace object.
   * @param name The name of the workspace.
   * @returns The new workspace id.
   * @deprecated Use WorkspacesServices.createWorkspace
   */
  public createWorkspace(
    name: string,
    requireCurrent?: () => void,
    restoredFrom?: TWorkspaceSnapshot["workspace"],
  ): TWorkspaceID {
    const initial: TWorkspace = {
      name,
      icon: null,
      userContextId: 0,
      isSelected: null,
      isDefault: null,
    };
    const workspace = restoredFrom
      ? applyWorkspaceSnapshotMetadata(initial, restoredFrom)
      : initial;
    const id = this.newWorkspaceID(requireCurrent, restoredFrom?.workspaceId);
    setWorkspacesDataStore("data", (prev) => {
      const temp = new Map(
        prev as unknown as Iterable<[TWorkspaceID, TWorkspace]>,
      );
      temp.set(id, workspace);
      return temp as unknown as TWorkspacesStoreData["data"];
    });
    return id;
  }

  /**
   * Delete workspace by id.
   * @param workspaceId The workspace id.
   */
  public deleteWorkspace(id: TWorkspaceID): void {
    const currentID = selectedWorkspaceID();
    const defaultID = workspacesDataStore.defaultID as TWorkspaceID;
    const fallbackID = defaultID !== id && this.isWorkspaceID(defaultID)
      ? defaultID
      : this.findFallbackWorkspaceID(id);

    if (defaultID === id && fallbackID) {
      this.setDefaultWorkspace(fallbackID);
    }

    if (
      fallbackID &&
      (currentID === id || currentID === null || !this.isWorkspaceID(currentID))
    ) {
      this.setCurrentWorkspaceID(fallbackID);
    }

    setWorkspacesDataStore("data", (prev) => {
      const map = prev as unknown as Map<TWorkspaceID, TWorkspace>;
      map.delete(id);
      return new Map(map) as unknown as TWorkspacesStoreData["data"];
    });
  }

  public setCurrentWorkspaceID(id: TWorkspaceID): void {
    setSelectedWorkspaceID(id);
  }

  public setDefaultWorkspace(id: TWorkspaceID): void {
    setWorkspacesDataStore("defaultID", id);
  }

  public isWorkspaceID(id: string): id is TWorkspaceID {
    // WorkspaceID の形式を検証
    const parseResult = zWorkspaceID.decode(id);
    if (!isRight(parseResult)) {
      logWorkspace("warn", "WorkspacesDataManager: invalid WorkspaceID format");
      return false;
    }
    const parsedId = parseResult.right;
    const exists =
      (workspacesDataStore.data as unknown as Map<TWorkspaceID, TWorkspace>)
        .has(parsedId);
    if (!exists) {
      logWorkspace("warn", "WorkspacesDataManager: WorkspaceID not found");
    }
    return exists;
  }

  public getRawWorkspace(id: TWorkspaceID): TWorkspace | undefined {
    return (workspacesDataStore.data as unknown as Map<
      TWorkspaceID,
      TWorkspace
    >).get(id);
  }

  public getSelectedWorkspaceID(): TWorkspaceID {
    const selected = selectedWorkspaceID();
    if (selected === null) {
      return this.getDefaultWorkspaceID();
    }

    if (this.isWorkspaceID(selected)) {
      return selected;
    }

    // Selected ID is invalid: try to recover instead of throwing an exception
    logWorkspace(
      "warn",
      "WorkspacesDataManager: Not valid selected workspace ID, attempting recovery",
    );

    // 1) Try default workspace ID if valid
    const defaultID = workspacesDataStore.defaultID as TWorkspaceID;
    if (this.isWorkspaceID(defaultID)) {
      // Reset selected to a valid default and return it
      setSelectedWorkspaceID(defaultID);
      return defaultID;
    }

    // 2) Try to pick any existing workspace from the data map
    const firstEntry =
      (workspacesDataStore.data as unknown as Map<TWorkspaceID, TWorkspace>)
        .keys().next();
    if (!firstEntry.done) {
      const anyID = firstEntry.value as TWorkspaceID;
      logWorkspace(
        "info",
        "WorkspacesDataManager: falling back to existing workspace ID",
      );
      // Make this the new default & selected
      setWorkspacesDataStore("defaultID", anyID);
      setSelectedWorkspaceID(anyID);
      return anyID;
    }

    // 3) No existing workspace found — create a new one and use it
    logWorkspace(
      "info",
      "WorkspacesDataManager: no existing workspaces found, creating a new default workspace",
    );
    const newID = this.createWorkspace("Default Workspace");
    this.setDefaultWorkspace(newID);
    this.setCurrentWorkspaceID(newID);
    return newID;
  }

  public getDefaultWorkspaceID(): TWorkspaceID {
    const defaultID = workspacesDataStore.defaultID as TWorkspaceID;
    if (this.isWorkspaceID(defaultID)) {
      return defaultID;
    }

    // Default ID is invalid — attempt recovery instead of throwing.
    // Throwing here would risk crashing code paths that assume a default
    // workspace exists. Recovery strategy (in order):
    //  1) reuse any existing workspace ID from the store,
    //  2) if none exist, create a new "Default Workspace" and persist it.
    // This keeps the app stable when stored IDs are stale or corrupted.
    logWorkspace(
      "warn",
      "WorkspacesDataManager: Not valid default workspace ID, attempting recovery",
    );

    // Try to pick any existing workspace
    const firstEntry =
      (workspacesDataStore.data as unknown as Map<TWorkspaceID, TWorkspace>)
        .keys().next();
    if (!firstEntry.done) {
      const anyID = firstEntry.value as TWorkspaceID;
      logWorkspace(
        "info",
        "WorkspacesDataManager: using existing workspace ID as default",
      );
      setWorkspacesDataStore("defaultID", anyID);
      return anyID;
    }

    // No existing workspace — create one
    logWorkspace(
      "info",
      "WorkspacesDataManager: creating a new default workspace because none exist",
    );
    const newID = this.createWorkspace("Default Workspace");
    this.setDefaultWorkspace(newID);
    return newID;
  }
}
