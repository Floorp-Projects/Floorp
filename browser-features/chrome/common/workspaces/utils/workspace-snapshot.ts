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
import type { RestorableTab } from "./backup-types.ts";
import {
  isRestorableTabUrl,
  sanitizeTabState,
} from "./workspaces-backup-helpers.ts";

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

/**
 * Resolves SessionStore and waits for its initialization.
 *
 * Rejections are propagated on purpose: capturing or restoring tabs from a
 * half-initialized SessionStore silently produces empty tab states, so callers
 * must fail closed instead.
 */
export const ensureSessionStore = async (): Promise<SessionStoreModule> => {
  const sessionStore = sessionStoreImporter();
  if (sessionStore.promiseInitialized) {
    await sessionStore.promiseInitialized;
  }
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
  // A pending (not yet restored) tab can report about:blank as its current
  // URI while its session state holds the real page; prefer the state then.
  const isPlaceholder = tab.hasAttribute("pending") ||
    currentUrl === "about:blank";
  if (isPlaceholder && state) {
    const stateUrl = extractUrlFromState(state);
    if (stateUrl) {
      return stateUrl;
    }
  }
  if (typeof currentUrl === "string" && currentUrl.length > 0) {
    return currentUrl;
  }

  if (state) {
    return extractUrlFromState(state);
  }
  return null;
};

export const toWorkspaceSnapshotTab = (
  tab: XULElement,
  state: Record<string, unknown> | null,
  dataManager: Pick<WorkspacesDataManagerBase, "isWorkspaceID">,
  isSelected = tab === globalThis.gBrowser.selectedTab,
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
    isSelected,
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

export const parseTabState = (
  sessionStore: SessionStoreModule,
  tab: XULElement,
): Record<string, unknown> | null => {
  try {
    const stateString = sessionStore.getTabState(tab);
    const parsed = JSON.parse(stateString) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch (error) {
    console.error("WorkspacesSnapshot: Failed to parse tab state", error);
  }
  return null;
};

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

/* -------------------------------------------------------------------------
 * Restore primitive
 * ---------------------------------------------------------------------- */

/** Subset of `gBrowser` needed to recreate tabs in a target window. */
export interface RestoreTargetBrowser {
  addTab(
    url: string,
    options: {
      skipAnimation?: boolean;
      inBackground?: boolean;
      createLazyBrowser?: boolean;
      skipLoad?: boolean;
      userContextId?: number;
      triggeringPrincipal?: unknown;
    },
  ): XULElement;
  getBrowserForTab(tab: XULElement): {
    loadURI(uri: unknown, options?: unknown): void;
  };
  pinTab(tab: XULElement): void;
  removeTab?(tab: XULElement): void;
  selectedTab: XULElement | null;
  tabs: XULElement[];
}

export interface RestoreTabOutcome {
  /** Index of the tab inside the restored array. */
  index: number;
  ok: boolean;
  error?: string;
  /** True when the tab was intentionally not opened (not a failure). */
  skipped?: true;
  reason?: "unsupported-url";
  /** The created tab element, when creation succeeded. */
  tab?: XULElement;
}

export interface RestoreTabsOptions<T extends RestorableTab> {
  /** Observes creation so a caller can roll back even if this restore throws. */
  onTabCreated?: (tab: XULElement) => void;
  /** Window that receives the tabs. */
  gBrowser: RestoreTargetBrowser;
  /**
   * Workspace assigned to each restored tab. Return `null` to leave the tab
   * unattributed (tabs mode / workspaces disabled).
   */
  resolveWorkspaceId: (tab: T) => TWorkspaceID | null;
  /**
   * Skip the URL allowlist and state sanitization and load with the system
   * principal, as the workspace archive restore did before backups existed.
   * Backup files are untrusted input and must leave this unset.
   */
  trustedSource?: boolean;
}

/**
 * Fixed internal pages the allowlist accepts. They are not web content, so a
 * null principal cannot load them; the system principal is safe here because
 * the target is one of these exact pages, never a file-derived arbitrary URL.
 */
const INTERNAL_RESTORE_URLS = new Set([
  "about:blank",
  "about:newtab",
  "about:home",
]);

/** `about:NewTab?x#y` → `about:newtab`; null for other schemes or bad input. */
const toAboutPage = (url: string): string | null => {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "about:"
      ? `about:${parsed.pathname.toLowerCase()}`
      : null;
  } catch {
    return null;
  }
};

const isExtensionUrl = (url: string): boolean => {
  try {
    return new URL(url).protocol === "moz-extension:";
  } catch {
    return false;
  }
};

/**
 * Triggering principal for loading `url` from a backup file:
 * - the fixed internal pages above: system principal (null cannot load them);
 * - moz-extension pages: the extension's own content principal, so the page
 *   loads as if it opened itself and never with system privileges;
 * - web URLs: a null principal scoped to the tab's container, like a link from
 *   an opaque origin.
 * With `trustedSource` the archive behavior (system principal) is kept.
 */
const createRestorePrincipal = (
  url: string,
  userContextId: number,
  trustedSource: boolean,
): unknown => {
  const ssm = Services.scriptSecurityManager;
  const aboutPage = toAboutPage(url);
  if (trustedSource || (aboutPage && INTERNAL_RESTORE_URLS.has(aboutPage))) {
    return ssm.getSystemPrincipal();
  }
  if (isExtensionUrl(url)) {
    try {
      return ssm.createContentPrincipal(Services.io.newURI(url), {
        userContextId,
      });
    } catch {
      // Fall through to the null principal.
    }
  }
  return ssm.createNullPrincipal({ userContextId });
};

/**
 * SessionStore restores each history entry with its stored
 * `triggeringPrincipal_base64`, falling back to a null principal, which cannot
 * load internal or extension pages. Backup files never supply principals (the
 * sanitizer drops them), so derive one per top-level entry from its URL with
 * the same rules as the tab load. Web entries keep the null-principal
 * fallback. Child (subframe) entries are left alone: an extension principal
 * there would let a crafted file embed a non-web-accessible extension page.
 */
const attachEntryPrincipals = (
  entries: Array<Record<string, unknown>>,
  userContextId: number,
): void => {
  const e10s = (
    globalThis as unknown as {
      E10SUtils?: { serializePrincipal?: (principal: unknown) => string };
    }
  ).E10SUtils;
  if (!e10s || typeof e10s.serializePrincipal !== "function") {
    return;
  }
  for (const entry of entries) {
    const url = typeof entry.url === "string" ? entry.url : "";
    const aboutPage = toAboutPage(url);
    if (
      (aboutPage && INTERNAL_RESTORE_URLS.has(aboutPage)) ||
      isExtensionUrl(url)
    ) {
      try {
        entry.triggeringPrincipal_base64 = e10s.serializePrincipal(
          createRestorePrincipal(url, userContextId, false),
        );
      } catch (error) {
        console.error(
          "WorkspacesSnapshot: failed to derive entry principal",
          error,
        );
      }
    }
  }
};

/**
 * A container deleted since the backup was taken must not be recreated as an
 * orphan cookie jar; such tabs open in the default container instead.
 */
const resolveRestoreUserContextId = (userContextId: number): number => {
  if (userContextId === 0) {
    return 0;
  }
  try {
    const { ContextualIdentityService } = ChromeUtils.importESModule(
      "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs",
    ) as {
      ContextualIdentityService: {
        getPublicIdentityFromId(id: number): unknown;
      };
    };
    return ContextualIdentityService.getPublicIdentityFromId(userContextId)
      ? userContextId
      : 0;
  } catch (error) {
    console.error("WorkspacesSnapshot: failed to look up container", error);
    return 0;
  }
};

/**
 * `about:reader?url=X` → X. A reader entry cannot get a safe triggering
 * principal (the null principal cannot load it), so restore the article page
 * itself rather than an empty tab.
 */
const unwrapReaderUrl = (url: string): string => {
  if (toAboutPage(url) !== "about:reader") {
    return url;
  }
  try {
    const inner = new URL(url).searchParams.get("url");
    return inner && toAboutPage(inner) !== "about:reader" &&
        isRestorableTabUrl(inner)
      ? inner
      : url;
  } catch {
    return url;
  }
};

/** Restored tabs between event-loop yields, so a large restore keeps the UI responsive. */
const RESTORE_YIELD_INTERVAL = 10;

/**
 * Sanitizes a stored tab state for restore and removes history entries whose
 * URL is not restorable. Returns null when no usable entry remains, so the
 * caller falls back to loading the tab URL.
 */
const sanitizeRestoreState = (
  state: Record<string, unknown>,
  userContextId: number,
): Record<string, unknown> | null => {
  const sanitized = sanitizeTabState(structuredClone(state));
  if (!sanitized) {
    return null;
  }
  const entries = Array.isArray(sanitized.entries)
    ? (sanitized.entries as Array<Record<string, unknown> | null>)
    : [];
  const kept = entries.filter((entry) =>
    !!entry && typeof entry.url === "string" && isRestorableTabUrl(entry.url)
  ) as Array<Record<string, unknown>>;
  for (const entry of kept) {
    entry.url = unwrapReaderUrl(entry.url as string);
  }
  if (kept.length === 0) {
    return null;
  }
  sanitized.entries = kept;
  if (kept.length !== entries.length) {
    const index = typeof sanitized.index === "number"
      ? sanitized.index
      : kept.length;
    sanitized.index = Math.min(Math.max(1, index), kept.length);
  }
  attachEntryPrincipals(
    sanitized.entries as Array<Record<string, unknown>>,
    userContextId,
  );
  return sanitized;
};

/**
 * Opens tabs in `options.gBrowser` without touching the workspace store.
 *
 * Every tab is reported individually so destructive callers can decide whether
 * to proceed (for example, only close replaced tabs when every restore
 * succeeded). Failures never throw out of this function.
 */
export const restoreTabsIntoWindow = async <T extends RestorableTab>(
  tabs: T[],
  options: RestoreTabsOptions<T>,
): Promise<RestoreTabOutcome[]> => {
  if (tabs.length === 0) {
    return [];
  }

  const sessionStore = await ensureSessionStore();
  const gBrowser = options.gBrowser;
  const outcomes: RestoreTabOutcome[] = [];
  let targetTab: XULElement | null = null;

  for (let index = 0; index < tabs.length; index++) {
    if (index > 0 && index % RESTORE_YIELD_INTERVAL === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    const tabSnapshot = tabs[index];
    const userContextId = resolveRestoreUserContextId(
      tabSnapshot.userContextId,
    );
    let ok = true;
    let errorMessage: string | undefined;

    const recordFailure = (error: unknown, label: string): void => {
      ok = false;
      errorMessage = error instanceof Error ? error.message : String(error);
      console.error(`WorkspacesSnapshot: failed to restore ${label}`, error);
    };

    const trusted = options.trustedSource === true;

    // Backup files are untrusted input: never open a URL the allowlist rejects.
    if (!trusted && tabSnapshot.url && !isRestorableTabUrl(tabSnapshot.url)) {
      outcomes.push({
        index,
        ok: false,
        skipped: true,
        reason: "unsupported-url",
      });
      continue;
    }

    // Re-sanitize the session state and drop history entries with unsafe URLs.
    let safeState: Record<string, unknown> | null = null;
    if (tabSnapshot.state) {
      try {
        safeState = trusted
          ? structuredClone(tabSnapshot.state)
          : sanitizeRestoreState(tabSnapshot.state, userContextId);
      } catch (error) {
        console.error(
          "WorkspacesSnapshot: failed to sanitize tab state",
          error,
        );
        safeState = null;
      }
    }
    const loadUrl = tabSnapshot.url
      ? unwrapReaderUrl(tabSnapshot.url)
      : "about:blank";

    // Never load a file-derived web URL with the system principal; see
    // createRestorePrincipal for the per-scheme choice.
    const triggeringPrincipal = createRestorePrincipal(
      loadUrl,
      userContextId,
      trusted,
    );

    let tab: XULElement;
    try {
      // With a session state the tab starts as a blank placeholder that
      // SessionStore.setTabState then replaces (avoids loading the URL twice).
      tab = gBrowser.addTab(safeState ? "about:blank" : loadUrl, {
        skipAnimation: true,
        inBackground: true,
        // Let SessionStore perform the only initial navigation. A competing
        // default blank load can append a third entry to a two-page history.
        skipLoad: !!safeState,
        // SessionStore restores a state into a lazy browser on first select,
        // so hundreds of restored tabs do not each create a browser.
        createLazyBrowser: !!safeState && !tabSnapshot.isSelected,
        userContextId,
        triggeringPrincipal: safeState
          ? Services.scriptSecurityManager.getSystemPrincipal()
          : triggeringPrincipal,
      });
      if (!tab) throw new Error("tab-creation-failed");
    } catch (error) {
      recordFailure(error, "tab");
      outcomes.push({ index, ok: false, error: errorMessage });
      continue;
    }

    options.onTabCreated?.(tab);
    const workspaceId = options.resolveWorkspaceId(tabSnapshot);

    try {
      if (workspaceId) {
        tab.setAttribute(WORKSPACE_TAB_ATTRIBUTION_ID, workspaceId);
      } else {
        tab.removeAttribute(WORKSPACE_TAB_ATTRIBUTION_ID);
      }
      tab.setAttribute("usercontextid", String(userContextId));

      if (workspaceId && tabSnapshot.lastShownWorkspaceId) {
        tab.setAttribute(
          WORKSPACE_LAST_SHOW_ID,
          tabSnapshot.lastShownWorkspaceId,
        );
      } else {
        tab.removeAttribute(WORKSPACE_LAST_SHOW_ID);
      }
    } catch (error) {
      recordFailure(error, "tab attributes");
    }

    if (safeState) {
      try {
        const clonedState = safeState;
        const attributes =
          (clonedState.attributes as Record<string, unknown> | undefined) ??
            {};
        if (workspaceId) {
          attributes[WORKSPACE_TAB_ATTRIBUTION_ID] = workspaceId;
        } else if (WORKSPACE_TAB_ATTRIBUTION_ID in attributes) {
          delete attributes[WORKSPACE_TAB_ATTRIBUTION_ID];
        }
        if (workspaceId && tabSnapshot.lastShownWorkspaceId) {
          attributes[WORKSPACE_LAST_SHOW_ID] = tabSnapshot.lastShownWorkspaceId;
        } else if (WORKSPACE_LAST_SHOW_ID in attributes) {
          delete attributes[WORKSPACE_LAST_SHOW_ID];
        }
        // Keep the top-level representation consistent with `attributes`.
        if (workspaceId) {
          clonedState[WORKSPACE_TAB_ATTRIBUTION_ID] = workspaceId;
        } else if (WORKSPACE_TAB_ATTRIBUTION_ID in clonedState) {
          delete clonedState[WORKSPACE_TAB_ATTRIBUTION_ID];
        }
        if (workspaceId && tabSnapshot.lastShownWorkspaceId) {
          clonedState[WORKSPACE_LAST_SHOW_ID] =
            tabSnapshot.lastShownWorkspaceId;
        } else if (WORKSPACE_LAST_SHOW_ID in clonedState) {
          delete clonedState[WORKSPACE_LAST_SHOW_ID];
        }
        clonedState.attributes = attributes;
        if ("userContextId" in clonedState) {
          clonedState.userContextId = userContextId;
        }
        sessionStore.setTabState(tab, JSON.stringify(clonedState));
      } catch (error) {
        recordFailure(error, "tab state");
      }
    } else if (tabSnapshot.url) {
      try {
        gBrowser.getBrowserForTab(tab).loadURI(
          Services.io.newURI(loadUrl),
          { triggeringPrincipal },
        );
      } catch (error) {
        recordFailure(error, "tab URL");
      }
    }

    if (tabSnapshot.pinned) {
      try {
        gBrowser.pinTab(tab);
      } catch (error) {
        recordFailure(error, "tab pin");
      }
    }

    if (tabSnapshot.isSelected && !targetTab) {
      targetTab = tab;
    }

    outcomes.push({ index, ok, error: errorMessage, tab });
  }

  if (targetTab) {
    try {
      gBrowser.selectedTab = targetTab;
    } catch (error) {
      console.error("WorkspacesSnapshot: failed to select restored tab", error);
    }
  }

  return outcomes;
};
