/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import * as t from "io-ts";

/* io-ts codecs */
export const zWorkspace = t.intersection([
  t.type({
    name: t.string,
    userContextId: t.number,
    isSelected: t.union([t.boolean, t.null, t.undefined]),
    isDefault: t.union([t.boolean, t.null, t.undefined]),
  }),
  t.partial({
    icon: t.union([t.string, t.null, t.undefined]),
  }),
]);

// Brand type for WorkspaceID
export type WorkspaceIDBrand = { readonly WorkspaceID: unique symbol };
export const zWorkspaceID = t.brand(
  t.string,
  (s): s is t.Branded<string, WorkspaceIDBrand> =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s),
  "WorkspaceID",
);

export const zWorkspacesServicesStoreData = t.type({
  defaultID: zWorkspaceID,
  data: t.record(t.string, t.unknown), // Map is stored as record in JSON
  order: t.array(zWorkspaceID),
});

export const zWorkspaceBackupTab = t.type({
  title: t.string,
  url: t.string,
  favicon: t.string,
  pinned: t.boolean,
  selected: t.boolean,
});

export const zWorkspaceBackup = t.type({
  workspace: t.array(
    t.intersection([
      zWorkspace,
      t.type({
        tabs: t.array(zWorkspaceBackupTab),
      }),
    ]),
  ),
});

export const zWorkspacesServicesBackup = t.type({
  workspaces: t.array(zWorkspaceBackup),
  currentWorkspaceId: t.string,
  timestamp: t.number,
});

export const zWorkspacesServicesConfigs = t.type({
  manageOnBms: t.boolean,
  showWorkspaceNameOnToolbar: t.boolean,
  closePopupAfterClick: t.boolean,
  exitOnLastTabClose: t.boolean,
});

export const zWorkspaceSnapshotTab = t.type({
  state: t.union([t.UnknownRecord, t.null]),
  title: t.union([t.string, t.null]),
  url: t.union([t.string, t.null]),
  pinned: t.boolean,
  isSelected: t.boolean,
  userContextId: t.number,
  lastShownWorkspaceId: t.union([zWorkspaceID, t.null]),
});

export const zWorkspaceSnapshot = t.type({
  capturedAt: t.number,
  workspace: t.intersection([
    t.type({
      workspaceId: zWorkspaceID,
      name: t.string,
      userContextId: t.number,
    }),
    t.partial({
      icon: t.union([t.string, t.null, t.undefined]),
    }),
  ]),
  tabs: t.array(zWorkspaceSnapshotTab),
});

/* Export as types */
export type TWorkspaceID = t.TypeOf<typeof zWorkspaceID>;
export type TWorkspace = t.TypeOf<typeof zWorkspace>;
export type TWorkspacesStoreData = t.TypeOf<
  typeof zWorkspacesServicesStoreData
>;
export type TWorkspaceBackupTab = t.TypeOf<typeof zWorkspaceBackupTab>;
export type TWorkspaceBackup = t.TypeOf<typeof zWorkspaceBackup>;
export type TWorkspacesBackup = t.TypeOf<typeof zWorkspacesServicesBackup>;
export type TWorkspacesServicesConfigs = t.TypeOf<
  typeof zWorkspacesServicesConfigs
>;
export type TWorkspaceSnapshotTab = t.TypeOf<typeof zWorkspaceSnapshotTab>;
export type TWorkspaceSnapshot = t.TypeOf<typeof zWorkspaceSnapshot>;

/* XUL Elements */
export type PanelMultiViewParentElement = XULElement & {
  hidePopup: () => void;
};

/* Container dropdown */
/** Subset of a ContextualIdentityService public identity used by the edit dialog. */
export type TWorkspaceContainerIdentity = {
  userContextId: number;
  name?: string;
};

export interface WorkspaceStartupWindow {
  closed: boolean;
  addEventListener(name: string, listener: () => void): void;
  removeEventListener(name: string, listener: () => void): void;
  performance: Pick<Performance, "now">;
  setTimeout(callback: () => void, delay: number): number;
  clearTimeout(id: number): void;
  delayedStartupPromise: Promise<unknown>;
  SessionStore: {
    promiseInitialized: Promise<unknown>;
    promiseAllWindowsRestored: Promise<unknown>;
  };
  gBrowser: Pick<GBrowser, "selectedTab" | "tabs">;
}
