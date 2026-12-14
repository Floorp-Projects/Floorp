/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { onCleanup } from "solid-js";
import {
  advanceTabRestore,
  type TabRestorePhase,
} from "#modules/common/tab-restore-phase.ts";
import {
  sameTabWorkspace,
  WORKSPACE_TAB_ATTRIBUTION_ID,
} from "#features-chrome/utils/tab-workspace.ts";
import {
  splitViewConfig,
  splitViewPaneSizes,
  splitViewWindowOnly,
} from "../data/config.js";
import {
  getGBrowser,
  PREF_SPLIT_VIEW_SESSION_STATE,
  SPLIT_VIEW_GROUP_ATTRIBUTE,
  SPLIT_VIEW_GROUP_SESSION_KEY,
  SPLIT_VIEW_PANE_INDEX_ATTRIBUTE,
  SPLIT_VIEW_PANE_INDEX_SESSION_KEY,
  type SplitViewGBrowser,
  type SplitViewLayout,
  type SplitViewPaneSizes,
  type SplitViewTab,
} from "../data/types.js";
import { orderSplitGroupTabsForRestore } from "../utils/order-split-group-tabs.js";
import { collectRestorableSplitGroups } from "../utils/collect-restorable-split-groups.js";
import {
  getGroupLayoutFromStore,
  getGroupPaneSizesFromStore,
  type GroupLayoutEntry,
  type GroupLayoutStore,
  parseGroupLayoutStore,
  parseGroupLayoutStoreForUpdate,
  upsertGroupLayoutInStore,
  upsertGroupPaneSizesInStore,
} from "../utils/group-layout-store.js";

type SessionStoreWin = {
  promiseInitialized?: Promise<void>;
  promiseAllWindowsRestored?: Promise<void>;
  persistTabAttribute?(name: string): void;
  setCustomTabValue?(tab: XULElement, key: string, value: string): void;
  getCustomTabValue?(tab: XULElement, key: string): string;
  deleteCustomTabValue?(tab: XULElement, key: string): void;
};

// Private layouts belong to the current chrome window. Native wrappers
// provide their in-memory identity without writing tab attributes or extData.
let privateLayouts: WeakMap<XULElement, GroupLayoutEntry> | undefined;

// Deactivation also fires when switching tabs. Use native membership rather
// than that event to distinguish suspended splits from removed ones. Never
// retain a second index by ID that could outlive a wrapper or a generation.
function livePrivateSplits(): readonly XULElement[] {
  if (!privateLayouts || globalThis.closed) return [];
  try {
    return (getGBrowser()?.splitViews ?? []).filter((wrapper) =>
      wrapper.isConnected && wrapper.ownerDocument === document
    );
  } catch {
    return [];
  }
}

function privateGroup(groupId: string): GroupLayoutEntry | undefined {
  for (const wrapper of livePrivateSplits()) {
    const entry = privateLayouts?.get(wrapper);
    if (entry?.groupId === groupId) return entry;
  }
}

function getSessionStore(): SessionStoreWin | null {
  if (splitViewWindowOnly) return null;
  const g = globalThis as typeof globalThis & {
    SessionStore?: SessionStoreWin;
  };
  return g.SessionStore ?? null;
}

const SESSION_WINDOWS_RESTORED_TOPIC = "sessionstore-windows-restored";

function initSessionStoreSplitPersistence(
  ss: SessionStoreWin,
  logger: ConsoleInstance,
): void {
  if (typeof ss.persistTabAttribute === "function") {
    try {
      ss.persistTabAttribute(SPLIT_VIEW_GROUP_ATTRIBUTE);
      ss.persistTabAttribute(SPLIT_VIEW_PANE_INDEX_ATTRIBUTE);
      logger.debug(
        `[session-restore] persistTabAttribute("${SPLIT_VIEW_GROUP_ATTRIBUTE}", "${SPLIT_VIEW_PANE_INDEX_ATTRIBUTE}") registered`,
      );
    } catch (e) {
      logger.error(`[session-restore] persistTabAttribute threw: ${e}`);
    }
    return;
  }
  if (typeof ss.setCustomTabValue === "function") {
    logger.debug(
      `[session-restore] using SessionStore.setCustomTabValue(key="${SPLIT_VIEW_GROUP_SESSION_KEY}") — persistTabAttribute not available`,
    );
    return;
  }
  logger.warn(
    "[session-restore] SessionStore has neither persistTabAttribute nor setCustomTabValue; split group will not persist",
  );
}

// A notification is not proof that the panes still belong to this normal
// window. In particular, never inspect SessionStore for a foreign pane.
function localPane(browser: SplitViewGBrowser, tab: SplitViewTab): boolean {
  const el = tabEl(tab) as XULElement & { closing?: boolean };
  return el?.ownerDocument === globalThis.document && el.isConnected &&
    !el.closing && browser.tabs.includes(tab);
}

export function getSplitViewGroupIdForTab(
  tab: SplitViewTab,
  ss: SessionStoreWin | null = getSessionStore(),
): string | null {
  if (splitViewWindowOnly) {
    if (tabEl(tab)?.ownerDocument !== document) return null;
    const wrapper = tab.splitview;
    if (
      !wrapper ||
      !livePrivateSplits().includes(wrapper) || !privateLayouts
    ) {
      return null;
    }
    let entry = privateLayouts.get(wrapper);
    if (!entry) {
      // The picker updates the default for future splits. Capture it once
      // like normal activation, including before the first pane resize.
      entry = {
        groupId: newGroupId(),
        layout: splitViewConfig().layout,
        paneSizes: splitViewPaneSizes(),
      };
      privateLayouts.set(wrapper, entry);
    }
    return entry.groupId;
  }
  try {
    const browser = getGBrowser();
    return browser && localPane(browser, tab) ? readGroupId(tab, ss) : null;
  } catch {
    // Display can fall back. A restore or marker write cannot.
    return null;
  }
}

function readGroupId(tab: SplitViewTab, ss: SessionStoreWin | null) {
  const el = tabEl(tab);
  return el.getAttribute(SPLIT_VIEW_GROUP_ATTRIBUTE) ||
    ss?.getCustomTabValue?.(el, SPLIT_VIEW_GROUP_SESSION_KEY) || null;
}

// A synchronous attribute change can itself start and finish a new restore.
// Check the operation's original epoch before each end of the mirrored write.
function writeMarker(
  tab: SplitViewTab,
  ss: SessionStoreWin | null,
  attribute: string,
  key: string,
  value: string | null,
  current: () => boolean,
): void {
  if (!current()) return;
  const el = tabEl(tab);
  if (value === null) el.removeAttribute(attribute);
  else el.setAttribute(attribute, value);
  if (!current()) return;
  try {
    if (value === null) ss?.deleteCustomTabValue?.(el, key);
    else ss?.setCustomTabValue?.(el, key, value);
  } catch {
    console.warn("[session-restore] Cannot update session marker");
  }
}

function writeSplitMarkers(
  tab: SplitViewTab,
  ss: SessionStoreWin | null,
  current: () => boolean,
  pair: { groupId: string; index: number } | null,
): void {
  writeMarker(
    tab,
    ss,
    SPLIT_VIEW_GROUP_ATTRIBUTE,
    SPLIT_VIEW_GROUP_SESSION_KEY,
    pair?.groupId ?? null,
    current,
  );
  writeMarker(
    tab,
    ss,
    SPLIT_VIEW_PANE_INDEX_ATTRIBUTE,
    SPLIT_VIEW_PANE_INDEX_SESSION_KEY,
    pair ? String(pair.index) : null,
    current,
  );
}

function getPaneIndexForTab(
  tab: SplitViewTab,
  ss: SessionStoreWin | null,
): number | null {
  const el = tabEl(tab);
  const fromAttr = el.getAttribute(SPLIT_VIEW_PANE_INDEX_ATTRIBUTE);
  if (fromAttr !== null && fromAttr !== "") {
    const n = Number.parseInt(fromAttr, 10);
    if (!Number.isNaN(n)) {
      return n;
    }
  }
  if (ss && typeof ss.getCustomTabValue === "function") {
    const v = ss.getCustomTabValue(el, SPLIT_VIEW_PANE_INDEX_SESSION_KEY);
    if (v !== undefined && v !== null && String(v) !== "") {
      const n = Number.parseInt(String(v), 10);
      if (!Number.isNaN(n)) {
        return n;
      }
    }
  }
  return null;
}

function newGroupId(): string {
  return (
    Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
  );
}

function tabEl(tab: SplitViewTab): XULElement {
  return tab as unknown as XULElement;
}

function isEligibleRestoreTab(tab: SplitViewTab): boolean {
  const el = tabEl(tab);
  if (tab.splitview || el.hasAttribute("pinned") || el.hasAttribute("hidden")) {
    return false;
  }
  const browser = tab.linkedBrowser as
    | { currentURI?: { spec?: string } }
    | null;
  if (!browser) {
    return false;
  }
  const spec = browser.currentURI?.spec ?? "";
  if (spec === "about:opentabs") {
    return false;
  }
  return true;
}

function readGroupLayoutStore() {
  if (splitViewWindowOnly) return { groups: [] };
  try {
    return parseGroupLayoutStore(
      Services.prefs.getStringPref(PREF_SPLIT_VIEW_SESSION_STATE, "{}"),
    );
  } catch {
    console.error("[session-restore] readGroupLayoutStore failed");
    return { groups: [] };
  }
}

export function getPersistedGroupLayout(
  groupId: string,
): SplitViewLayout | null {
  if (splitViewWindowOnly) return privateGroup(groupId)?.layout ?? null;
  return getGroupLayoutFromStore(readGroupLayoutStore(), groupId);
}

export function getPersistedGroupPaneSizes(
  groupId: string,
): SplitViewPaneSizes | null {
  if (splitViewWindowOnly) return privateGroup(groupId)?.paneSizes ?? null;
  return getGroupPaneSizesFromStore(readGroupLayoutStore(), groupId);
}

function updateGroupLayoutStore(
  update: (current: GroupLayoutStore) => GroupLayoutStore,
  allowed?: () => boolean,
): void {
  if (splitViewWindowOnly) return;
  const prefs = Services.prefs;
  const key = PREF_SPLIT_VIEW_SESSION_STATE;
  try {
    const current = prefs.getPrefType(key) === prefs.PREF_INVALID
      ? { groups: [] }
      : parseGroupLayoutStoreForUpdate(prefs.getStringPref(key));
    if (!current) return;
    const updated = update(current);
    if (updated === current) return;
    const next = JSON.stringify(updated);
    if (next !== JSON.stringify(current) && (!allowed || allowed())) {
      prefs.setStringPref(key, next);
    }
  } catch {
    console.error("[session-restore] Cannot update group layouts");
  }
}

export function setPersistedGroupLayout(
  groupId: string,
  layout: SplitViewLayout,
): void {
  if (splitViewWindowOnly) {
    const entry = privateGroup(groupId);
    if (entry) entry.layout = layout;
    return;
  }
  updateGroupLayoutStore((store) =>
    upsertGroupLayoutInStore(store, groupId, layout)
  );
}

export function setPersistedGroupPaneSizes(
  groupId: string,
  paneSizes: SplitViewPaneSizes,
): void {
  if (splitViewWindowOnly) {
    const entry = privateGroup(groupId);
    if (entry) entry.paneSizes = paneSizes;
    return;
  }
  updateGroupLayoutStore((store) =>
    upsertGroupPaneSizesInStore(store, groupId, paneSizes)
  );
}

export function getSplitViewGroupIdForTabs(
  tabs: SplitViewTab[],
): string | null {
  // A valid first pane does not make a mixed group local.
  if (splitViewWindowOnly) {
    if (!tabs.every((tab) => tabEl(tab)?.ownerDocument === document)) {
      return null;
    }
  } else {
    const browser = getGBrowser();
    if (!browser || !tabs.every((tab) => localPane(browser, tab))) return null;
  }
  for (const tab of tabs) {
    const groupId = getSplitViewGroupIdForTab(tab);
    if (groupId) {
      return groupId;
    }
  }
  return null;
}

export function getActiveSplitViewGroupId(): string | null {
  const gBrowser = getGBrowser();
  const tabs = gBrowser?.activeSplitView?.tabs;
  if (!tabs || tabs.length < 2) {
    return null;
  }
  return getSplitViewGroupIdForTabs(tabs);
}

export function resolveLayoutForSplitTabs(
  tabs: SplitViewTab[] | null | undefined,
): SplitViewLayout {
  const fallback = splitViewConfig().layout;
  if (!tabs || tabs.length < 2) {
    return fallback;
  }
  const groupId = getSplitViewGroupIdForTabs(tabs);
  if (!groupId) {
    return fallback;
  }
  return getPersistedGroupLayout(groupId) ?? fallback;
}

export function resolveLayoutForPanelIds(
  panelIds: string[],
): SplitViewLayout {
  const gBrowser = getGBrowser();
  if (!gBrowser?.tabs || panelIds.length < 2) {
    return splitViewConfig().layout;
  }
  const panelSet = new Set(panelIds);
  const tabs = gBrowser.tabs.filter((tab) => panelSet.has(tab.linkedPanel));
  return resolveLayoutForSplitTabs(tabs);
}

export function resolvePaneSizesForSplitTabs(
  tabs: SplitViewTab[] | null | undefined,
): SplitViewPaneSizes {
  const fallback = splitViewPaneSizes();
  if (!tabs || tabs.length < 2) {
    return fallback;
  }
  const groupId = getSplitViewGroupIdForTabs(tabs);
  if (!groupId) {
    return fallback;
  }
  return getPersistedGroupPaneSizes(groupId) ?? fallback;
}

export function resolvePaneSizesForPanelIds(
  panelIds: string[],
): SplitViewPaneSizes {
  const gBrowser = getGBrowser();
  if (!gBrowser?.tabs || panelIds.length < 2) {
    return splitViewPaneSizes();
  }
  const panelSet = new Set(panelIds);
  const tabs = gBrowser.tabs.filter((tab) => panelSet.has(tab.linkedPanel));
  return resolvePaneSizesForSplitTabs(tabs);
}

export function persistPaneSizesForPanelIds(
  panelIds: string[],
  paneSizes: SplitViewPaneSizes,
): void {
  const gBrowser = getGBrowser();
  if (!gBrowser?.tabs || panelIds.length < 2) {
    return;
  }
  const panelSet = new Set(panelIds);
  const tabs = gBrowser.tabs.filter((tab) => panelSet.has(tab.linkedPanel));
  const groupId = getSplitViewGroupIdForTabs(tabs);
  if (!groupId) {
    return;
  }
  setPersistedGroupPaneSizes(groupId, paneSizes);
}

// Gecko can activate a native wrapper while SessionStore is still copying
// extData onto its tabs. At that point missing markers are not evidence of a
// new group. Gate both the patched panel setter and activation events.
let activeRestore: {
  doc: Document;
  browser: ReturnType<typeof getGBrowser>;
  restore: TabRestorePhase;
  capture(): () => boolean;
  dispose(): void;
} | undefined;

type TabSplitViewActivateDetail = { tabs?: SplitViewTab[] };

/**
 * Ensure split tabs carry `floorpSplitViewGroupId` so SessionStore persists them.
 * Call from TabSplitViewActivate and from patched showSplitViewPanels — upstream
 * does not always dispatch the former when N-pane split is driven from our UI.
 */
export function applySplitViewSessionMarkersForTabs(
  logger: ConsoleInstance,
  tabs: SplitViewTab[],
  source: string,
): void {
  const owner = activeRestore;
  if (!owner) return;
  const valid = owner.capture();
  const browser = owner.browser;
  if (
    !valid() || !browser || !Array.isArray(tabs) || tabs.length < 2 ||
    tabs.length > browser.tabs.length
  ) return;
  const members = [...tabs];
  if (new Set(members).size !== members.length) return;
  const current = () =>
    valid() && members.length === tabs.length &&
    members.every((tab, index) =>
      tab === tabs[index] && localPane(browser, tab)
    ) && valid();
  if (!current()) return;

  let savedGroupId: string | null = null;
  const ss = getSessionStore();
  try {
    // A read failure on any member must not be treated as an empty group.
    for (const tab of tabs) {
      if (!current()) return;
      const existing = readGroupId(tab, ss);
      if (!savedGroupId) savedGroupId = existing;
    }
  } catch {
    if (!current()) return;
    owner.dispose();
    logger.error("[session-restore] Cannot read group markers");
    return;
  }
  const groupId = savedGroupId || newGroupId();

  for (let i = 0; i < tabs.length; i++) {
    if (!current()) return;
    const tab = tabs[i]!;
    writeSplitMarkers(tab, ss, current, { groupId, index: i });
  }

  if (!current()) return;
  // Derive missing values from one validated read. A display fallback
  // after a failed read must never overwrite a saved layout or ratio.
  let layout: SplitViewLayout | undefined;
  updateGroupLayoutStore((store) => {
    const saved = store.groups.find((group) => group.groupId === groupId);
    layout = saved?.layout ?? splitViewConfig().layout;
    if (saved?.paneSizes) return store;
    const withLayout = saved
      ? store
      : upsertGroupLayoutInStore(store, groupId, layout);
    return upsertGroupPaneSizesInStore(
      withLayout,
      groupId,
      splitViewPaneSizes(),
    );
  }, current);

  logger.debug(
    `[session-restore:markers] source=${source}, tabs=${tabs.length}, layout=${
      layout ?? "unavailable"
    }, linkedPanels=[${tabs.map((t) => t.linkedPanel).join(", ")}]`,
  );
}

function onTabSplitViewActivate(
  logger: ConsoleInstance,
  e: Event,
  current: () => boolean,
): void {
  const detail = (e as CustomEvent).detail as
    | TabSplitViewActivateDetail
    | undefined;
  const tabs = detail?.tabs;
  if (!Array.isArray(tabs) || tabs.length < 2) {
    return;
  }
  if (current()) {
    applySplitViewSessionMarkersForTabs(logger, tabs, "TabSplitViewActivate");
  }
}

function onTabSplitViewDeactivate(e: Event, current: () => boolean): void {
  // Deactivation also fires on a simple selection change. Only tabs detached
  // from this wrapper can have their annotations removed.
  const tabs =
    ((e as CustomEvent).detail as TabSplitViewActivateDetail | undefined)?.tabs;
  const browser = getGBrowser();
  if (!browser || !Array.isArray(tabs)) return;
  const ss = getSessionStore();
  for (const tab of tabs) {
    if (!current()) return;
    if (!localPane(browser, tab) || tab.splitview) continue;
    const detached = () =>
      current() && localPane(browser, tab) && !tab.splitview && current();
    writeSplitMarkers(tab, ss, detached, null);
    if (!detached()) return;
  }
}

function restoreSplitViewFromSession(
  logger: ConsoleInstance,
  current: () => boolean,
): void {
  const gBrowser = getGBrowser();
  if (!gBrowser?.tabs) {
    logger.debug("[session-restore:restore] skip: no gBrowser.tabs");
    return;
  }

  const splitEnabled = Services.prefs.getBoolPref(
    "browser.tabs.splitView.enabled",
    false,
  );
  if (!splitEnabled) {
    logger.debug(
      "[session-restore:restore] skip: browser.tabs.splitView.enabled=false",
    );
    return;
  }

  // If a split view is already active (e.g. from a previous restore attempt
  // or user action), do not interfere.
  if (gBrowser.activeSplitView) {
    logger.debug(
      "[session-restore:restore] skip: activeSplitView already exists",
    );
    return;
  }

  const allTabs = gBrowser.tabs;
  const ss = getSessionStore();
  logger.debug(
    `[session-restore:restore] scanning ${allTabs.length} tab(s) for split group (attr="${SPLIT_VIEW_GROUP_ATTRIBUTE}" or session key="${SPLIT_VIEW_GROUP_SESSION_KEY}")`,
  );

  const groupsToRestore = collectRestorableSplitGroups(
    allTabs,
    allTabs.length,
    (tab) => readGroupId(tab, ss),
    (tabs, tabsInStripOrder) =>
      orderSplitGroupTabsForRestore(
        tabs,
        tabsInStripOrder,
        (tab) => {
          const n = getPaneIndexForTab(tab, ss);
          return n === null ? undefined : n;
        },
      ),
  );

  logger.debug(
    `[session-restore:restore] restorableGroups=${groupsToRestore.length}`,
  );

  for (const { tabs } of groupsToRestore) {
    // Grouping moves tabs. Defer partial, non-contiguous or reordered groups
    // rather than changing the user's tab strip to fit a saved layout.
    const start = allTabs.indexOf(tabs[0]!);
    // A native split locks all panes together. A mixed group would make
    // visibility depend on which layout feature happened to start first.
    // Defer the group without dropping either pane's session metadata.
    const first = tabEl(tabs[0]!).getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID);
    if (
      tabs.length > splitViewConfig().maxPanes ||
      !tabs.every((tab, i) =>
        isEligibleRestoreTab(tab) && allTabs[start + i] === tab &&
        sameTabWorkspace(
          first,
          tabEl(tab).getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID),
        )
      )
    ) continue;
    if (!current()) return;
    try {
      // Gecko allocates a numeric splitViewId. Floorp's string group id stays
      // in SessionStore and must survive a refused or failed creation.
      gBrowser.addTabSplitView(tabs, { insertBefore: tabs[0] });
    } catch {
      logger.error(
        "[session-restore] Cannot restore split, preserving annotations",
      );
    }
  }
}

export function initSessionRestore(logger: ConsoleInstance): void {
  const previous = activeRestore;
  previous?.dispose();
  if (globalThis.closed) return;
  if (splitViewWindowOnly) {
    const owner = new WeakMap<XULElement, GroupLayoutEntry>();
    privateLayouts = owner;
    onCleanup(() => {
      if (privateLayouts === owner) privateLayouts = undefined;
    });
    return;
  }
  const browser = getGBrowser();
  const tabContainer = browser?.tabContainer;
  if (!tabContainer) {
    logger.warn("[session-restore] init skip: no tabContainer");
    return;
  }

  const ss = getSessionStore();
  const { delayedStartupPromise } = globalThis as typeof globalThis & {
    delayedStartupPromise?: Promise<void>;
  };
  if (!ss?.promiseInitialized || !delayedStartupPromise) {
    logger.warn("[session-restore] Missing startup prerequisites");
    return;
  }
  // The same browser can be initialized twice (including during HMR).
  // Nothing from an earlier owner may clear the new owner's readiness.
  const doc = globalThis.document;
  // On immediate replacement keep the pending Busy/Ready pair, never the
  // prior owner's ability to apply an operation or its startup result.
  const restore: TabRestorePhase =
    previous?.doc === doc && previous?.browser === browser
      ? previous.restore
      : { phase: "ready", epoch: 0 };
  let startupComplete = false;
  let started = false;
  const detach: Array<() => void> = [];
  const owner = { doc, browser, restore, capture, dispose };
  function capture() {
    const epoch = restore.epoch;
    return () =>
      current() && started && restore.phase === "ready" &&
      restore.epoch === epoch;
  }
  function startWhenReady() {
    if (
      !startupComplete || started || !current() || restore.phase !== "ready"
    ) return;
    started = true;
    try {
      restoreSplitViewFromSession(logger, capture());
    } catch {
      failed();
    }
  }
  function onRestore(event: Event) {
    if (event.target !== globalThis || !current()) return;
    advanceTabRestore(restore, event.type);
    if (event.type === "SSWindowStateReady") startWhenReady();
  }
  function current(): boolean {
    if (activeRestore !== owner) return false;
    try {
      if (
        !globalThis.closed && globalThis.document === doc &&
        getGBrowser() === browser &&
        browser?.tabContainer === tabContainer && getSessionStore() === ss &&
        activeRestore === owner
      ) return true;
    } catch {
      // The window may already be unavailable.
    }
    dispose();
    return false;
  }
  function dispose() {
    if (activeRestore !== owner) return;
    activeRestore = undefined;
    for (const remove of detach.splice(0)) {
      try {
        remove();
      } catch {
        // A retained native callback is inert after retirement.
        logger.warn("[session-restore] Cannot detach listener");
      }
    }
  }
  function failed() {
    if (activeRestore !== owner) return;
    dispose();
    logger.error("[session-restore] Session restore failed");
  }
  const onActivate = (e: Event) => {
    const valid = capture();
    if (valid()) onTabSplitViewActivate(logger, e, valid);
  };
  const onDeactivate = (e: Event) => {
    const valid = capture();
    if (valid()) onTabSplitViewDeactivate(e, valid);
  };

  activeRestore = owner;
  onCleanup(dispose);
  try {
    detach.push(() => globalThis.removeEventListener("unload", dispose));
    globalThis.addEventListener("unload", dispose);
    for (
      const type of [
        "SSWindowStateBusy",
        "SSWindowRestoring",
        "SSWindowStateReady",
      ]
    ) {
      detach.push(() => globalThis.removeEventListener(type, onRestore, true));
      globalThis.addEventListener(type, onRestore, true);
    }
    detach.push(() =>
      tabContainer.removeEventListener("TabSplitViewActivate", onActivate)
    );
    tabContainer.addEventListener("TabSplitViewActivate", onActivate);
    detach.push(() =>
      tabContainer.removeEventListener("TabSplitViewDeactivate", onDeactivate)
    );
    tabContainer.addEventListener("TabSplitViewDeactivate", onDeactivate);

    // Prefer the sticky promise. Older builds may only provide the observer.
    let restored = ss.promiseAllWindowsRestored;
    if (!restored) {
      const fallback = Promise.withResolvers<void>();
      restored = fallback.promise;
      let observing = true;
      const remove = () => {
        if (!observing) return;
        observing = false;
        Services.obs.removeObserver(observer, SESSION_WINDOWS_RESTORED_TOPIC);
      };
      const observer = {
        observe() {
          if (!observing || !current()) return;
          try {
            remove();
            fallback.resolve();
          } catch {
            failed();
          }
        },
      };
      detach.push(remove);
      Services.obs.addObserver(observer, SESSION_WINDOWS_RESTORED_TOPIC);
    }

    // Schedule work only once all registrations have succeeded.
    const initialized = Promise.all([
      ss.promiseInitialized,
      delayedStartupPromise,
    ]).then(() => {
      if (current()) initSessionStoreSplitPersistence(ss, logger);
    });
    void Promise.all([initialized, restored]).then(() => {
      if (!current()) return;
      startupComplete = true;
      startWhenReady();
    }).catch(failed);
  } catch (error) {
    dispose();
    throw error;
  }
}
