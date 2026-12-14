/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type {
  TWorkspaceID,
  TWorkspaceSnapshot,
  TWorkspaceSnapshotTab,
} from "./type.ts";
import {
  WORKSPACE_LAST_SHOW_ID,
  WORKSPACE_TAB_ATTRIBUTION_ID,
} from "./workspaces-static-names.ts";
import type { WorkspacesDataManagerBase } from "../workspacesDataManagerBase.tsx";

interface SessionStoreModule {
  promiseInitialized: Promise<void> | undefined;
  getTabState(tab: XULElement): string;
  setTabState(tab: XULElement, state: string): void;
}

type SessionStoreImporter = () => SessionStoreModule;

const createSessionStoreImporter = (): SessionStoreImporter => {
  let cache: SessionStoreModule | null = null;
  return () => {
    if (!cache) {
      const module = ChromeUtils.importESModule(
        "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
      ) as { SessionStore: SessionStoreModule };
      cache = module.SessionStore;
    }
    return cache;
  };
};

const sessionStoreImporter = createSessionStoreImporter();

export const ensureSessionStore = async (): Promise<SessionStoreModule> => {
  const sessionStore = sessionStoreImporter();
  if (sessionStore.promiseInitialized) await sessionStore.promiseInitialized;
  return sessionStore;
};

export const toNumber = (value: string | null, fallback = 0): number => {
  if (value === null) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
};

export const extractUrlFromState = (
  state: Record<string, unknown>,
): string | null => {
  const entries = state.entries;
  if (!Array.isArray(entries)) {
    return null;
  }

  const indexRaw = state.index;
  if (
    typeof indexRaw === "number" &&
    indexRaw > 0 &&
    indexRaw <= entries.length
  ) {
    const focused = entries[indexRaw - 1];
    if (focused && typeof focused === "object" && "url" in focused) {
      const urlValue = (focused as { url?: unknown }).url;
      if (typeof urlValue === "string") {
        return urlValue;
      }
    }
  }

  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry && typeof entry === "object" && "url" in entry) {
      const urlValue = (entry as { url?: unknown }).url;
      if (typeof urlValue === "string") {
        return urlValue;
      }
    }
  }
  return null;
};

export const createWorkspaceSnapshotMetadata = (
  workspaceId: TWorkspaceID,
  workspace: {
    name: string;
    icon?: string | null | undefined;
    userContextId: number;
  },
): TWorkspaceSnapshot["workspace"] => {
  const metadata: TWorkspaceSnapshot["workspace"] = {
    workspaceId,
    name: workspace.name,
    userContextId: workspace.userContextId ?? 0,
  };
  if (Object.hasOwn(workspace, "icon")) {
    metadata.icon = workspace.icon;
  }
  return metadata;
};

const extractTitleFromTab = (
  tab: XULElement,
  state: Record<string, unknown> | null,
): string | null => {
  const label = tab.getAttribute("label");
  if (label) {
    return label;
  }

  const browser = (
    tab as unknown as {
      linkedBrowser?: {
        contentTitle?: string | null;
      };
    }
  ).linkedBrowser;
  if (browser?.contentTitle) {
    return browser.contentTitle;
  }

  if (state && Array.isArray(state.entries)) {
    for (let i = state.entries.length - 1; i >= 0; i--) {
      const entry = state.entries[i];
      if (entry && typeof entry === "object" && "title" in entry) {
        const titleValue = (entry as { title?: unknown }).title;
        if (typeof titleValue === "string") {
          return titleValue;
        }
      }
    }
  }
  return null;
};

const extractUrlFromTab = (
  tab: XULElement,
  state: Record<string, unknown> | null,
): string | null => {
  const browser = (
    tab as unknown as {
      linkedBrowser?: {
        currentURI?: { spec?: string | null };
      };
    }
  ).linkedBrowser;
  const currentUrl = browser?.currentURI?.spec;
  if (typeof currentUrl === "string" && currentUrl.length > 0) {
    return currentUrl;
  }

  if (state) {
    return extractUrlFromState(state);
  }
  return null;
};

const toWorkspaceSnapshotTab = (
  tab: XULElement,
  state: Record<string, unknown> | null,
  dataManager: WorkspacesDataManagerBase,
): TWorkspaceSnapshotTab => {
  const pinned = tab.hasAttribute("pinned") ||
    Boolean((tab as unknown as { pinned?: boolean }).pinned);
  const sessionState = state ?? null;
  const title = extractTitleFromTab(tab, sessionState);
  const url = extractUrlFromTab(tab, sessionState);
  const userContextId = toNumber(tab.getAttribute("usercontextid"));
  const lastShownRaw = tab.getAttribute(WORKSPACE_LAST_SHOW_ID);
  const lastShownWorkspaceId = typeof lastShownRaw === "string" &&
      lastShownRaw.length > 0 &&
      dataManager.isWorkspaceID(lastShownRaw)
    ? lastShownRaw
    : null;

  return {
    state: sessionState,
    title,
    url,
    pinned,
    isSelected: tab === globalThis.gBrowser.selectedTab,
    userContextId,
    lastShownWorkspaceId,
  };
};

// Match the live tab manager, including older brace-wrapped memberships.
// Never use a broader set for closing than for collecting the archive.
export function workspaceTabs(id: TWorkspaceID) {
  return Array.from(globalThis.gBrowser.tabs).filter((tab) =>
    tab.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID)?.replace(/[{}]/g, "") === id
  );
}

// Check the entire recovery source before creating a workspace or closing
// any live tab. A URL-only legacy record is distinct from a failed history.
function canRestoreTab(saved: TWorkspaceSnapshotTab): boolean {
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return false;
  const { state, url, userContextId = 0 } = saved;
  if (!Number.isSafeInteger(userContextId) || userContextId < 0) return false;
  if (state == null) return typeof url === "string" && url.length > 0;
  const { entries, index, extData } = state;
  if (
    !Array.isArray(entries) ||
    (state.userContextId !== undefined &&
      state.userContextId !== userContextId) ||
    (extData != null &&
      (typeof extData !== "object" || Array.isArray(extData) ||
        Object.values(extData).some((value) => typeof value !== "string")))
  ) return false;
  if (!entries.length) {
    return url === "about:blank" && (index === undefined || index === 0);
  }
  return (index === undefined ||
    (typeof index === "number" && Number.isInteger(index) &&
      index >= 1 && index <= entries.length)) &&
    entries.every((entry) =>
      typeof entry?.url === "string" && entry.url.length > 0
    );
}

export function canRestoreSnapshot(snapshot: TWorkspaceSnapshot): boolean {
  return typeof snapshot.workspace?.name === "string" &&
    Array.isArray(snapshot.tabs) && snapshot.tabs.every(canRestoreTab);
}

// Core's v1 IDs belong to SessionStore, including undo. A workspace copy
// can outlive the original tab or be restored while it is still open.
// Project only at export so the close guard still sees a changed identity.
export function workspaceSnapshotForExport(
  snapshot: TWorkspaceSnapshot,
): TWorkspaceSnapshot {
  const key = "floorp-core-tab-id";
  const tabs = snapshot.tabs.map((row) => {
    const values = row.state?.extData;
    if (!values || typeof values !== "object" || !Object.hasOwn(values, key)) {
      return row;
    }
    const extData = { ...values } as Record<string, unknown>;
    const id = extData[key];
    if (
      typeof id !== "string" ||
      !/^v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
        .test(id)
    ) return row;
    delete extData[key];
    return { ...row, state: { ...row.state, extData } };
  });
  return { ...snapshot, tabs };
}

const readTab = (
  tab: XULElement,
  manager: WorkspacesDataManagerBase,
): TWorkspaceSnapshotTab | null => {
  try {
    const stateString = sessionStoreImporter().getTabState(tab);
    const parsed = JSON.parse(stateString) as unknown;
    if (
      parsed && typeof parsed === "object" && "entries" in parsed &&
      Array.isArray(parsed.entries)
    ) {
      const saved = toWorkspaceSnapshotTab(tab, parsed, manager);
      return canRestoreTab(saved) ? saved : null;
    }
  } catch {
    // A failed read is not evidence of an old URL-only tab.
  }
  return null;
};

export function archiveGuard(
  snapshot: TWorkspaceSnapshot,
  members: XULElement[],
  manager: WorkspacesDataManagerBase,
) {
  const { workspace, tabs } = snapshot;
  const id = workspace.workspaceId;
  // Gecko's selected tab reports Date.now() for lastAccessed on every
  // collection. Keep the captured value in the archive, not in the comparison.
  const comparable = (row: TWorkspaceSnapshotTab | null) =>
    row && JSON.stringify({
      ...row,
      state: { ...row.state, lastAccessed: undefined },
    });
  const sameMembers = () => {
    const current = workspaceTabs(id);
    return current.length === members.length &&
      current.every((tab, i) => tab === members[i]);
  };
  return {
    current() {
      const latest = manager.getRawWorkspace(id);
      return !!latest && tabs.length === members.length &&
        JSON.stringify(createWorkspaceSnapshotMetadata(id, latest)) ===
          JSON.stringify(workspace) &&
        members.every((tab, i) =>
          comparable(readTab(tab, manager)) === comparable(tabs[i])
        ) && sameMembers();
    },
    // Selecting a fallback can itself change visibility, last-access time
    // and selection. Recheck the exact tab and its content before each close.
    canClose(tab: XULElement, index: number) {
      if (members[index] !== tab) return false;
      const latest = readTab(tab, manager);
      const saved = tabs[index];
      if (
        !latest || !saved || latest.url !== saved.url ||
        latest.userContextId !== saved.userContextId ||
        latest.pinned !== saved.pinned
      ) return false;
      const content = (state: TWorkspaceSnapshotTab["state"]) =>
        JSON.stringify({
          ...state,
          hidden: undefined,
          lastAccessed: undefined,
        });
      return content(latest.state) === content(saved.state);
    },
  };
}

// A successful call alone does not show that Gecko kept the restored history.
// Older archives with only a URL do not carry a history to compare.
export function restoredTabMatches(
  tab: XULElement,
  saved: TWorkspaceSnapshotTab,
  manager: WorkspacesDataManagerBase,
) {
  if (
    saved.pinned && !tab.hasAttribute("pinned") &&
    !(tab as XULElement & { pinned?: boolean }).pinned
  ) return false;
  if (!saved.state) {
    return !!saved.url &&
      globalThis.gBrowser.getBrowserForTab(tab).currentURI?.spec ===
        Services.io.newURI(saved.url).spec;
  }
  const actual = readTab(tab, manager)?.state;
  // SessionStore replaces the destination's custom values during restore.
  // Check every saved value before dropping the recovery copy. Other
  // components may have added new keys since the tab was restored.
  const savedValues = saved.state.extData;
  if (savedValues != null) {
    if (typeof savedValues !== "object" || Array.isArray(savedValues)) {
      return false;
    }
    const values = actual?.extData;
    for (const [key, value] of Object.entries(savedValues)) {
      if (
        typeof value !== "string" || !values || typeof values !== "object" ||
        Array.isArray(values) || !Object.hasOwn(values, key) ||
        (values as Record<string, unknown>)[key] !== value
      ) return false;
    }
  }
  const entries = saved.state.entries;
  const restored = actual?.entries;
  if (
    !Array.isArray(entries) || !Array.isArray(restored) ||
    entries.length !== restored.length ||
    (saved.state.index ?? entries.length) !== (actual?.index ?? restored.length)
  ) return false;
  return entries.every((entry, index) =>
    typeof entry?.url === "string" && entry.url === restored[index]?.url
  );
}

export const createWorkspaceSnapshot = async (
  workspaceId: TWorkspaceID,
  dataManager: WorkspacesDataManagerBase,
  current: () => boolean,
): Promise<TWorkspaceSnapshot | null> => {
  if (!dataManager.isWorkspaceID(workspaceId)) {
    return null;
  }

  const workspace = dataManager.getRawWorkspace(workspaceId);
  if (!workspace) {
    return null;
  }

  try {
    await ensureSessionStore();
  } catch {
    return null;
  }
  if (!current()) return null;
  const tabs: TWorkspaceSnapshotTab[] = [];
  for (const tab of workspaceTabs(workspaceId)) {
    if (!current()) return null;
    const state = readTab(tab, dataManager);
    if (!state) return null;
    tabs.push(state);
  }

  return {
    capturedAt: Date.now(),
    workspace: createWorkspaceSnapshotMetadata(workspaceId, workspace),
    tabs,
  };
};
