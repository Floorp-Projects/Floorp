/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { onCleanup } from "solid-js";
import {
  getGBrowser,
  type SplitViewGBrowser,
  type SplitViewTab,
} from "../data/types.js";
import { ensureSplitPaneTabBrowsersAreWarmed } from "./activate-split-pane-browsers.js";
import { hasLiveSplitPanelsState } from "../utils/live-split-ui.js";
import { syncSplitDeckSelectedClasses } from "../utils/sync-split-deck-selected.js";

const log = console.createInstance({
  prefix: "nora@split-view:active-pane",
});

/** Ignore class mutations caused by our own `syncSplitViewDeckSelectedClass` (avoids observer ↔ sync loops). */
let suppressDeckClassObserver = false;

/**
 * `gBrowser.activeSplitView` is often null during session restore even when
 * `tabpanels.splitViewPanels` is already populated. Build the ordered tab list
 * from panel ids in that case.
 */
function splitTabsForActiveIndicator(
  gBrowser: SplitViewGBrowser,
): SplitViewTab[] | null {
  const wrapper = gBrowser.activeSplitView;
  if (wrapper?.tabs && wrapper.tabs.length >= 2) {
    return wrapper.tabs;
  }
  const hasFloorpSplitAttr = Boolean(
    document
      ?.getElementById("tabbrowser-tabpanels")
      ?.hasAttribute("data-floorp-split"),
  );
  const ids = gBrowser.tabpanels?.splitViewPanels;
  if (!hasLiveSplitPanelsState(ids?.length ?? 0, hasFloorpSplitAttr) || !ids) {
    return null;
  }
  const tabs: SplitViewTab[] = [];
  for (const id of ids) {
    let found: SplitViewTab | undefined;
    for (const t of gBrowser.tabs) {
      if (t.linkedPanel === id) {
        found = t;
        break;
      }
    }
    if (found) {
      tabs.push(found);
    }
  }
  return tabs.length >= 2 ? tabs : null;
}

function isMultiPaneSplitUiActive(gBrowser: SplitViewGBrowser): boolean {
  const hasFloorpSplitAttr = Boolean(
    document
      ?.getElementById("tabbrowser-tabpanels")
      ?.hasAttribute("data-floorp-split"),
  );
  return (
    !!gBrowser.activeSplitView ||
    hasLiveSplitPanelsState(
      gBrowser.tabpanels?.splitViewPanels?.length ?? 0,
      hasFloorpSplitAttr,
    )
  );
}

/**
 * In N-pane split, Gecko still uses single-pane deck rules: only one child tends
 * to keep `.deck-selected`, which can dim/hide other panes' subtrees. Put
 * `.deck-selected` on **every** `splitViewPanels` row so none are treated as
 * deck-discarded, and strip it from every other panel, including the normal
 * tab that was shown before the split was selected (see
 * `syncSplitDeckSelectedClasses` for why that one can otherwise stay stale).
 */
export function syncSplitViewDeckSelectedClass(
  gBrowser: SplitViewGBrowser,
): void {
  const ids = gBrowser.tabpanels?.splitViewPanels;
  const root = document?.getElementById("tabbrowser-tabpanels");
  const selected = gBrowser.selectedTab as SplitViewTab | undefined;
  if (!ids || ids.length < 2 || !root || !selected?.linkedPanel) {
    return;
  }
  if (!root.hasAttribute("data-floorp-split")) {
    return;
  }
  const selectedId = selected.linkedPanel;
  let selectedInSplit = false;
  for (const id of ids) {
    if (id === selectedId) {
      selectedInSplit = true;
      break;
    }
  }
  if (!selectedInSplit) {
    return;
  }
  let cleared: string[] = [];
  suppressDeckClassObserver = true;
  try {
    cleared = syncSplitDeckSelectedClasses(root.children, ids);
  } finally {
    suppressDeckClassObserver = false;
  }
  log.debug(
    `[syncDeckSelected] allPanels=${ids.length} selectedTab="${selectedId}" ` +
      `clearedNonSplit=[${cleared.join(", ")}]`,
  );
}

function clearActivePaneIndicator(): void {
  const tabpanels = document?.getElementById("tabbrowser-tabpanels");
  if (!tabpanels) return;

  for (const el of tabpanels.querySelectorAll("[data-floorp-active-pane]")) {
    el.removeAttribute("data-floorp-active-pane");
  }
}

/**
 * Re-apply `split-view-panel-active` to every panel in `splitViewPanels`.
 * Call after `showSplitViewPanels` when upstream may lag (e.g. session restore).
 */
export function ensureSplitPanelsActiveClassFromState(): void {
  const gBrowser = getGBrowser();
  const ids = gBrowser?.tabpanels?.splitViewPanels;
  const root = document?.getElementById("tabbrowser-tabpanels");
  if (
    !ids ||
    !root ||
    !hasLiveSplitPanelsState(ids.length, root.hasAttribute("data-floorp-split"))
  ) {
    log.debug(
      `[ensureActiveClass] skip ids=${
        ids?.length ?? "undef"
      } root=${!!root} floorpSplit=${
        root?.hasAttribute("data-floorp-split") ?? false
      }`,
    );
    return;
  }
  let added = 0;
  let skippedNotPanel = 0;
  let missingEl = 0;
  for (const id of ids) {
    const child = root.querySelector(`#${CSS.escape(id)}`);
    if (!child) {
      missingEl++;
      log.debug(`[ensureActiveClass] no DOM node for splitViewPanels id=${id}`);
      continue;
    }
    if (!child.classList.contains("split-view-panel")) {
      skippedNotPanel++;
      log.debug(
        `[ensureActiveClass] id=${id} missing .split-view-panel class list=[${
          [...child.classList].join(", ")
        }]`,
      );
      continue;
    }
    if (!child.classList.contains("split-view-panel-active")) {
      child.classList.add("split-view-panel-active");
      added++;
    }
  }
  log.debug(
    `[ensureActiveClass] ids=${ids.length} addedActiveClass=${added} missingEl=${missingEl} skippedNotPanel=${skippedNotPanel}`,
  );
}

/** Keep split pane deck-selected state in sync without adding visual emphasis. */
export function refreshActiveSplitPaneIndicator(): void {
  const gBrowser = getGBrowser();
  if (!gBrowser) {
    clearActivePaneIndicator();
    return;
  }

  const splitTabs = splitTabsForActiveIndicator(gBrowser);
  if (!splitTabs) {
    log.debug(
      "[refreshIndicator] no split tabs (no wrapper and splitViewPanels<2) → clear",
    );
    clearActivePaneIndicator();
    return;
  }

  const selectedTab = gBrowser.selectedTab;
  const activeIndex = splitTabs.indexOf(selectedTab);

  log.debug(
    `[refreshIndicator] splitTabs=${splitTabs.length} source=${
      gBrowser.activeSplitView ? "wrapper" : "splitViewPanels"
    } ` +
      `activeIndex=${activeIndex}`,
  );

  if (activeIndex === -1) {
    log.warn(
      "[refreshIndicator] selectedTab not in split tab list → skip split selection sync",
    );
    clearActivePaneIndicator();
    return;
  }

  clearActivePaneIndicator();
  syncSplitViewDeckSelectedClass(gBrowser);
}

/**
 * Tracks split view selection changes and keeps pane presentation state in sync.
 */
export function initActivePaneTracker(logger: ConsoleInstance): void {
  const gb = getGBrowser();
  const tabContainer = gb?.tabContainer;
  const panels = gb?.tabpanels;
  if (!gb || !tabContainer || !panels) return;
  const doc = document;
  const detach: Array<() => void> = [];
  let live = true;
  type Refresh = {
    id?: number;
    tab: SplitViewTab;
    wrapper: SplitViewTab["splitview"];
    deckOnly: boolean;
  };
  let pending: Refresh | undefined;
  const current = () =>
    live && document === doc && getGBrowser() === gb &&
    gb.tabContainer === tabContainer && gb.tabpanels === panels;
  const cancel = () => {
    const work = pending;
    pending = undefined;
    if (work?.id !== undefined) cancelAnimationFrame(work.id);
  };

  // Switcher postActions can run after the first paint. Keep one pending
  // frame per document, including for the second pass. New native signals
  // supersede stale work, never select a tab and never start retry timers.
  const schedule = (deckOnly = false) => {
    if (!current()) return;
    if (doc.hidden) {
      cancel();
      return;
    }
    const tab = gb.selectedTab;
    const wrapper = tab?.splitview;
    if (!tab || !wrapper) {
      cancel();
      if (!deckOnly) clearActivePaneIndicator();
      return;
    }
    if (
      pending?.id !== undefined && pending.tab === tab &&
      pending.wrapper === wrapper
    ) {
      if (!deckOnly) pending.deckOnly = false;
      return;
    }
    cancel();
    const work: Refresh = { tab, wrapper, deckOnly };
    pending = work;
    const valid = () =>
      pending === work && current() && !doc.hidden &&
      gb.selectedTab === tab && tab.splitview === wrapper &&
      isMultiPaneSplitUiActive(gb);
    const paint = (second = false) => {
      if (pending !== work) return;
      work.id = undefined;
      try {
        if (!valid()) return;
        if (work.deckOnly) {
          syncSplitViewDeckSelectedClass(gb);
          return;
        }
        ensureSplitPanelsActiveClassFromState();
        if (!valid()) return;
        refreshActiveSplitPaneIndicator();
        if (!valid()) return;
        ensureSplitPaneTabBrowsersAreWarmed(log);
        if (!second && valid()) {
          work.id = requestAnimationFrame(() => paint(true));
        }
      } finally {
        if (pending === work && work.id === undefined) pending = undefined;
      }
    };
    work.id = requestAnimationFrame(() => paint());
  };
  const refresh = (event: Event) => {
    if (!current()) return;
    if (
      event.type === "SSTabRestored" &&
      !(gb.activeSplitView?.tabs.includes(
        event.target as unknown as SplitViewTab,
      ))
    ) return;
    if (
      event.type === "TabSwitched" &&
      (event as CustomEvent).detail?.tab !== gb.selectedTab
    ) return;
    schedule();
  };
  const deactivate = () => {
    if (!current()) return;
    cancel();
    clearActivePaneIndicator();
  };

  const stop = () => {
    if (!live) return;
    live = false;
    for (const remove of [cancel, ...detach.splice(0).reverse()]) {
      try {
        remove();
      } catch {
        logger.warn("[active-pane-tracker] Cannot remove listener");
      }
    }
  };
  onCleanup(stop);
  try {
    for (
      const [target, name, handler] of [
        [tabContainer, "TabSelect", refresh],
        [tabContainer, "TabSplitViewActivate", refresh],
        [tabContainer, "TabSplitViewDeactivate", deactivate],
        [tabContainer, "SSTabRestored", refresh],
        [panels, "TabSwitched", refresh],
        [doc, "visibilitychange", refresh],
      ] as const
    ) {
      detach.push(() => target.removeEventListener(name, handler));
      target.addEventListener(name, handler);
    }
    const observer = new MutationObserver((records) => {
      if (!current() || suppressDeckClassObserver) return;
      if (
        records.some((rec) =>
          rec.type === "attributes" && rec.attributeName === "class" &&
          (rec.target as HTMLElement).classList?.contains("split-view-panel")
        )
      ) schedule(true);
    });
    detach.push(() => observer.disconnect());
    observer.observe(panels, {
      subtree: true,
      attributes: true,
      attributeFilter: ["class"],
    });
  } catch (error) {
    stop();
    throw error;
  }
  logger.debug("[active-pane-tracker] listeners attached");
}
