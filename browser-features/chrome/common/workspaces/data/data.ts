/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createSignal } from "solid-js";
import type { Accessor, Setter } from "solid-js";
import {
  type TWorkspace,
  type TWorkspaceID,
  type TWorkspacesStoreData,
  zWorkspace,
  zWorkspaceID,
  zWorkspacesServicesStoreData,
} from "../utils/type.ts";
import {
  WORKSPACE_DATA_PREF_NAME,
  WORKSPACE_EMPTY_DEFAULT_ID,
} from "../utils/workspaces-static-names.ts";
import { createRootHMR } from "@nora/solid-xul";
import { isRight } from "fp-ts/Either";
import { createWorkspacePreference } from "./preference.ts";

function decodeStore(
  input: unknown,
  current?: TWorkspacesStoreData,
): TWorkspacesStoreData | null {
  if (!input || typeof input !== "object" || !("data" in input)) return null;
  if (!Array.isArray(input.data)) return null;
  // Replacing a populated window's store with the initial stub would let
  // reactive readers synthesize a default over the incoming bytes. First
  // load has no current value. An explicit local reset has already emptied
  // the map before its own preference notification arrives.
  if (input.data.length === 0 && current?.data.size) return null;
  // The enclosing record codec cannot check Map entries. Every key can become
  // the default during recovery, including entries missing from the order.
  const data = new Map<TWorkspaceID, TWorkspace>();
  for (const entry of input.data) {
    if (!Array.isArray(entry) || entry.length !== 2) return null;
    const [id, value] = entry;
    if (!zWorkspaceID.is(id) || data.has(id)) return null;
    // decode accepts omitted legacy flags, whereas is requires own properties.
    const workspace = zWorkspace.decode(value);
    if (!isRight(workspace)) return null;
    const { userContextId } = workspace.right;
    // Gecko uses an unsigned 32-bit ID. An unavailable container's ID remains
    // valid metadata and must not be reset to the default container.
    if (
      !Number.isInteger(userContextId) || userContextId < 0 ||
      userContextId > 0xffffffff
    ) return null;
    data.set(id, workspace.right);
  }
  const result = zWorkspacesServicesStoreData.decode({ ...input, data });
  return isRight(result) ? result.right : null;
}

export function createWorkspacesData() {
  return createWorkspacePreference<TWorkspacesStoreData>(
    WORKSPACE_DATA_PREF_NAME,
    {
      defaultID: WORKSPACE_EMPTY_DEFAULT_ID as TWorkspaceID,
      data: new Map() as unknown as TWorkspacesStoreData["data"],
      order: [],
    },
    decodeStore,
  );
}

export const [workspacesDataStore, setWorkspacesDataStore, workspaceDataReady] =
  createRootHMR(createWorkspacesData, import.meta.hot);

/**
 * A Signal that holds the selected workspace ID.
 * Selected Workspace ID should not be stored in the store,
 * a Window should have only one selected workspace ID. Not need to track this value in Preferences.
 */
function createSelectedWorkspaceID(): [
  Accessor<TWorkspaceID | null>,
  Setter<TWorkspaceID | null>,
] {
  const [selectedWorkspaceID, setSelectedWorkspaceID] = createSignal<
    TWorkspaceID | null
  >(null);
  return [selectedWorkspaceID, setSelectedWorkspaceID];
}

/** Selected workspace ID */
export const [selectedWorkspaceID, setSelectedWorkspaceID] = createRootHMR(
  createSelectedWorkspaceID,
  import.meta.hot,
);
