/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { SplitViewOverrides } from "./owned-overrides.js";
import type { SplitViewLayout, SplitViewTab } from "../data/types.js";
import { getGBrowser } from "../data/types.js";
import { clearSplitHandles } from "../components/split-view-splitters.js";
import { clearGridStyles } from "../layout.js";
import type { PatchState } from "./patch-state.js";
import {
  applySplitViewSessionMarkersForTabs,
  resolveLayoutForPanelIds,
} from "./session-restore.js";
import {
  ensureSplitPanelsActiveClassFromState,
  refreshActiveSplitPaneIndicator,
} from "./active-pane-tracker.js";
import { resetSplitPanelPresentationState } from "../utils/reset-split-panel-presentation.js";
import { ensureSelectedPanelDeckSelected } from "../utils/sync-split-deck-selected.js";
import { forceCleanupDragState } from "../utils/force-cleanup.js";
import {
  ensureSplitPaneTabBrowsersAreWarmed,
} from "./activate-split-pane-browsers.js";

export interface TabpanelsPatchResult {
  unpatch(): void;
}

/**
 * Monkey-patches MozTabpanels to support N-pane split view:
 * - splitViewPanels setter: ensures all panels get active class, cleans stale panels, applies layout
 * - isSplitViewActive setter: manages floorp attributes and cleanup on deactivation
 * - showSplitViewPanels: filters out tabs with destroyed browsers
 */
export function patchTabpanels(
  logger: ConsoleInstance,
  state: PatchState,
  onPanelsChanged: (panelIds: string[], layout: SplitViewLayout) => void,
): TabpanelsPatchResult | null {
  const overrides = new SplitViewOverrides();
  try {
    return installTabpanels(overrides, logger, state, onPanelsChanged);
  } catch (error) {
    overrides.release();
    throw error;
  }
}

function installTabpanels(
  overrides: SplitViewOverrides,
  logger: ConsoleInstance,
  state: PatchState,
  onPanelsChanged: (panelIds: string[], layout: SplitViewLayout) => void,
): TabpanelsPatchResult | null {
  const gBrowser = getGBrowser();
  if (!gBrowser?.tabpanels) {
    logger.warn("[patch] gBrowser.tabpanels not available, skipping patch");
    return null;
  }

  const tabpanels = gBrowser.tabpanels;
  const proto = Object.getPrototypeOf(tabpanels);

  let lastMarkerFingerprint = "";

  const syncSplitTabMarkerAttrs = (): number => {
    const tabs = document?.querySelectorAll<HTMLElement>(
      "#tabbrowser-tabs .tabbrowser-tab",
    );

    let splitTabCount = 0;
    const ids: string[] = [];
    for (const tab of tabs) {
      const hasSplit = Boolean(
        (tab as unknown as { splitview?: unknown }).splitview,
      );
      if (hasSplit) {
        splitTabCount++;
        tab.setAttribute("data-floorp-split-tab", "true");
        ids.push(tab.id);
      } else {
        tab.removeAttribute("data-floorp-split-tab");
      }
    }

    // Early return if the split-tab set has not changed
    const fp = `${splitTabCount}:${ids.join(",")}`;
    if (fp === lastMarkerFingerprint) {
      return splitTabCount;
    }
    lastMarkerFingerprint = fp;

    return splitTabCount;
  };

  // --- Patch splitViewPanels setter ---
  const origPanelsDesc = Object.getOwnPropertyDescriptor(
    proto,
    "splitViewPanels",
  );

  if (origPanelsDesc?.set && origPanelsDesc?.get) {
    overrides.define(tabpanels, "splitViewPanels", {
      set(newPanels: string[]) {
        if (!overrides.live) return;
        // Always call the original setter to ensure upstream state:
        // - .split-view-panel class on panels
        // - column attributes
        // - click/mouseover/mouseout event listeners on browserContainer
        try {
          origPanelsDesc.set!.call(this, newPanels);
        } catch (e) {
          logger.error(
            `[patch:splitViewPanels.set] original setter threw: ${e}`,
          );
          state.lastPanelIds = null;
          return;
        }

        if (!overrides.live) return;
        console.debug("[patch:splitViewPanels.set]", "setter called", {
          panelsLength: newPanels.length,
          panelIds: newPanels,
          lastPanelIds: state.lastPanelIds,
          willSkip: newPanels.join(",") === state.lastPanelIds,
        });

        const splitTabCount = syncSplitTabMarkerAttrs();

        // Grid cell placement follows `column="0"`…`"3"`. After tab reorder,
        // keep attributes aligned with splitViewPanels order.
        if (
          newPanels.length === 4 &&
          this.getAttribute("split-view-layout") === "grid-2x2"
        ) {
          for (let i = 0; i < 4; i++) {
            const id = newPanels[i]!;
            const child = this.querySelector(`#${CSS.escape(id)}`);
            if (child) {
              child.setAttribute("column", String(i));
            }
          }
        }

        // Also set column attributes for grid-3pane layouts (3 panes).
        // The CSS uses column="0", "1", "2" to place panels in grid cells.
        if (newPanels.length === 3) {
          const layoutAttr = this.getAttribute(
            "split-view-layout",
          );
          if (layoutAttr?.startsWith("grid-3pane-")) {
            for (let i = 0; i < 3; i++) {
              const id = newPanels[i]!;
              const child = this.querySelector(`#${CSS.escape(id)}`);
              if (child) {
                child.setAttribute("column", String(i));
              }
            }
          }
        }

        // Ensure ALL split-view panels have split-view-panel-active class.
        // Also clean up stale classes from panels NOT in the current split view.
        const currentPanelSet = new Set(newPanels);

        for (const child of this.children) {
          const childId = child.id;
          if (currentPanelSet.has(childId)) {
            if (!child.classList.contains("split-view-panel-active")) {
              child.classList.add("split-view-panel-active");
            }
          } else {
            if (child.classList.contains("split-view-panel")) {
              child.classList.remove("split-view-panel");
              child.removeAttribute("column");
            }
            if (child.classList.contains("split-view-panel-active")) {
              child.classList.remove("split-view-panel-active");
            }
          }
        }

        // Re-entrancy guard
        if (state.inSplitViewPanelsSet) {
          logger.warn(
            `[patch:splitViewPanels.set] skipped (re-entrant); incoming=[${
              newPanels.join(", ")
            }]`,
          );
          return;
        }

        // Skip if panels haven't changed
        const panelKey = newPanels.join(",");
        if (panelKey === state.lastPanelIds) {
          return;
        }

        state.inSplitViewPanelsSet = true;
        // Only a completed layout of the same native panes may suppress
        // subsequent notifications. The layout callback can reenter or throw.
        state.lastPanelIds = null;
        try {
          // Floorp enhancement: update handles and layout
          if (newPanels.length >= 2) {
            this.setAttribute("data-floorp-split", "true");
            // Ensure multibar is set for Lepton theme compatibility
            const tabsToolbar = document?.getElementById("TabsToolbar");
            if (tabsToolbar) {
              if (!tabsToolbar.hasAttribute("multibar")) {
                tabsToolbar.setAttribute("multibar", "true");
                state.multibarSetBySplitView = true;
              }
              tabsToolbar.setAttribute("splitview-multibar", "true");
            }
            const layout = resolveLayoutForPanelIds(newPanels);
            onPanelsChanged(newPanels, layout);
          } else {
            // Split view panels cleared — clean up splitview-multibar
            const tabsToolbar = document?.getElementById("TabsToolbar");
            if (tabsToolbar) {
              const hasSplitTabs = splitTabCount > 0;
              if (hasSplitTabs) {
                if (!tabsToolbar.hasAttribute("multibar")) {
                  tabsToolbar.setAttribute("multibar", "true");
                  state.multibarSetBySplitView = true;
                }
                tabsToolbar.setAttribute("splitview-multibar", "true");
              } else {
                tabsToolbar.removeAttribute("splitview-multibar");
                if (state.multibarSetBySplitView) {
                  tabsToolbar.removeAttribute("multibar");
                  state.multibarSetBySplitView = false;
                }
              }
            }
          }
          if (
            overrides.live && state.lastPanelIds === null &&
            this.splitViewPanels.join(",") === panelKey
          ) {
            state.lastPanelIds = panelKey;
          }
        } finally {
          state.inSplitViewPanelsSet = false;
        }
      },
      get() {
        return origPanelsDesc.get!.call(this);
      },
      configurable: true,
    });
    logger.debug("[patch] splitViewPanels setter/getter patched");
  } else {
    logger.warn("[patch] splitViewPanels descriptor not found on prototype");
  }

  // --- Patch setSplitViewActive method ---
  // Firefox uses setSplitViewActive(updatedValue) method on MozTabpanels
  // (not an isSplitViewActive property setter) to toggle split view state.
  const origSetSplitViewActive = proto.setSplitViewActive as
    | ((updatedValue: boolean) => void)
    | undefined;

  if (typeof origSetSplitViewActive === "function") {
    const setActive = function (this: HTMLElement, updatedValue: boolean) {
      if (!overrides.live) return;
      // Capture split panel IDs BEFORE they are cleared by native code:
      const panelsForBefore = (
        this as unknown as { splitViewPanels?: string[] }
      ).splitViewPanels;
      const beforeSplitPanelIds = panelsForBefore ? [...panelsForBefore] : [];

      // Reproduce the native logic: isActive is true only when the
      // selected tab actually belongs to a split view AND the caller
      // requested activation.
      const gBrowserRef = getGBrowser();
      const selectedSplitview = (
        gBrowserRef?.selectedTab as { splitview?: unknown } | undefined
      )?.splitview;
      const isActive = !!selectedSplitview && !!updatedValue;

      try {
        origSetSplitViewActive.call(this, updatedValue);
      } catch (e) {
        logger.error(`[patch:setSplitViewActive] original threw: ${e}`);
      }

      if (!overrides.live) return;
      const splitTabCount = syncSplitTabMarkerAttrs();

      const tabsToolbar = document?.getElementById("TabsToolbar");

      if (isActive) {
        this.setAttribute("data-floorp-split", "true");
        // Enable multibar attribute so Lepton theme doesn't
        // apply negative margins that hide split-view tabs.
        // Record whether multibar was already set (by multirow tabs)
        // so we don't remove it on deactivation.
        if (tabsToolbar) {
          if (!tabsToolbar.hasAttribute("multibar")) {
            tabsToolbar.setAttribute("multibar", "true");
            state.multibarSetBySplitView = true;
          }
          tabsToolbar.setAttribute("splitview-multibar", "true");
        }
      } else {
        this.removeAttribute("data-floorp-split");
        this.removeAttribute("split-view-layout");
        this.removeAttribute("data-floorp-dragging");
        this.removeAttribute("data-floorp-tab-dragging");
        clearSplitHandles();
        clearGridStyles(this);
        // Safety net: leaving split view is a definitive teardown moment.
        // Sweep Floorp drag attributes (`data-floorp-dragging` and
        // `data-floorp-tab-dragging`) plus lingering overlays so web content
        // regains mouse input. Gecko-owned `movingtab` is left for native
        // drag finalization. Idempotent; no-op when nothing is leaked.
        forceCleanupDragState(logger);
        // When leaving split view, Gecko can keep `.split-view-panel`
        // / `.deck-selected` on old panes until the next native refresh.
        // Those stale classes can mask the newly selected normal tab panel.
        // Firefox 151+ removes `split-view-panel-active` in native
        // `removeTabsFromSplitview`, so the `hasSplitMarker` guard in
        // `resetSplitPanelPresentationState` would skip cleanup. Use
        // `beforeSplitPanelIds` to identify former split panels and
        // force cleanup with the `force` flag.
        const selectedPanel = (
          this as unknown as { selectedPanel?: HTMLElement | null }
        ).selectedPanel;
        const beforePanelSet = new Set(beforeSplitPanelIds);
        for (const child of (this as HTMLElement).children) {
          if (beforePanelSet.has(child.id)) {
            resetSplitPanelPresentationState(
              child,
              selectedPanel,
              true,
            );
          }
        }
        // Returning to a normal tab before the async tab switcher showed the
        // split pane leaves no panel with `.deck-selected`; restore it.
        if (ensureSelectedPanelDeckSelected(selectedPanel)) {
          logger.debug(
            `[patch:setSplitViewActive] restored deck-selected on ${selectedPanel?.id}`,
          );
        }

        // Clean up active pane indicator
        const staleActivePanes = this.querySelectorAll(
          "[data-floorp-active-pane]",
        );
        for (const el of staleActivePanes) {
          el.removeAttribute("data-floorp-active-pane");
        }
        // Reset panel cache so next activation re-applies layout
        state.lastPanelIds = "";
        // Only remove splitview-multibar / multibar when no split
        // panels remain. The tab group can still exist in the tab bar
        // even after setSplitViewActive is called with false.
        const panels = (this as unknown as { splitViewPanels?: string[] })
          .splitViewPanels;
        const hasPanels = panels && panels.length >= 2;
        const hasSplitTabs = splitTabCount > 0;
        if (hasSplitTabs && tabsToolbar) {
          if (!tabsToolbar.hasAttribute("multibar")) {
            tabsToolbar.setAttribute("multibar", "true");
            state.multibarSetBySplitView = true;
          }
          tabsToolbar.setAttribute("splitview-multibar", "true");
        } else if (!hasPanels && tabsToolbar) {
          tabsToolbar.removeAttribute("splitview-multibar");
          if (state.multibarSetBySplitView) {
            tabsToolbar.removeAttribute("multibar");
            state.multibarSetBySplitView = false;
          }
        }
      }
    };
    overrides.method(tabpanels, "setSplitViewActive", setActive);
    logger.debug("[patch] setSplitViewActive method patched");
  } else {
    logger.warn("[patch] setSplitViewActive method not found on prototype");
  }

  // --- Patch removeTabsFromSplitview method ---
  // When tabs are removed from a split view, Gecko native code mutates its
  // internal #splitViewPanels list and calls setSplitViewActive(false). We intercept
  // removeTabsFromSplitview to deactivate the compositor/rendering state for the
  // background tabs that were in the split. Gecko's switcher can then properly
  // repaint them later.
  const origRemoveTabsFromSplitview = proto.removeTabsFromSplitview as
    | ((tabs: SplitViewTab[]) => void)
    | undefined;

  if (typeof origRemoveTabsFromSplitview === "function") {
    const removeTabs = function (
      this: HTMLElement,
      tabs: SplitViewTab[],
    ) {
      if (!overrides.live) return;
      // Capture panel IDs BEFORE native clears #splitViewPanels.
      // The native code splices all panels from #splitViewPanels and then
      // calls setSplitViewActive(false) internally, so by the time our
      // patched setSplitViewActive runs, splitViewPanels is already empty
      // and beforeSplitPanelIds would be [] — skipping deck-selected cleanup.
      const dismissedPanelIds = tabs
        .filter((t) => t?.linkedPanel)
        .map((t) => t.linkedPanel);

      try {
        origRemoveTabsFromSplitview.call(this, tabs);
      } catch (e) {
        logger.error(`[patch:removeTabsFromSplitview] original threw: ${e}`);
      }

      // Direct cleanup of presentation state for dismissed panels.
      if (!overrides.live) return;
      // The native setSplitViewActive(false) already ran inside
      // origRemoveTabsFromSplitview, but it couldn't capture panel IDs
      // because #splitViewPanels was already cleared.
      const selectedPanel = (
        this as unknown as { selectedPanel?: HTMLElement | null }
      ).selectedPanel;
      for (const id of dismissedPanelIds) {
        const panelEl = document?.getElementById(id);
        if (panelEl) {
          resetSplitPanelPresentationState(
            panelEl,
            selectedPanel,
            true,
          );
        }
      }

      // Do NOT manually set docShellIsActive=false or preserveLayers here.
      // Directly manipulating these properties corrupts the AsyncTabSwitcher
      // state machine: the switcher sees STATE_LOADING but docShell is
      // inactive, so the load never completes and the tab stays in
      // pendingpaint with opacity:0. Let the switcher handle deactivation
      // through its normal unloadNonRequiredTabs flow.
    };
    overrides.method(tabpanels, "removeTabsFromSplitview", removeTabs);
    logger.debug("[patch] removeTabsFromSplitview method patched");
  } else {
    logger.warn(
      "[patch] removeTabsFromSplitview method not found on prototype",
    );
  }

  // --- Patch showSplitViewPanels ---
  // Direct pane changes need not dispatch a native activation. Keep just
  // the latest set of panes until the next frame in that case.
  let pendingShow: SplitViewTab[] = [];
  let showFrame: number | undefined;
  if (typeof gBrowser.showSplitViewPanels === "function") {
    const origShowSplitViewPanels = gBrowser.showSplitViewPanels.bind(gBrowser);
    const show = (tabs: SplitViewTab[]) => {
      if (!overrides.live) return;
      if (state.inShowSplitViewPanels) {
        logger.warn(
          `[patch:showSplitViewPanels] skipped (re-entrant); argTabs=${tabs.length} ` +
            `linkedPanels=[${
              tabs.map((t) => t?.linkedPanel ?? "?").join(", ")
            }]`,
        );
        return;
      }

      console.debug("[patch:showSplitViewPanels]", "called", {
        tabsLength: tabs.length,
        linkedPanels: tabs.map((t) => t?.linkedPanel ?? "(null)").join(", "),
        hasLinkedBrowser: tabs.map((t) => !!t?.linkedBrowser),
      });

      // The wrapper's private #tabs field can become stale after pane
      // swaps (reorderSplitTabsForDesiredOrder updates DOM order but
      // cannot touch the private field).  When #activate() later calls
      // showSplitViewPanels(this.#tabs), the stale order would revert
      // the swap.  Fix: prefer the wrapper's public `tabs` getter
      // (DOM child order) which is always kept in sync by moveTabBefore.
      const wrapper = gBrowser.activeSplitView;
      if (wrapper) {
        const domTabs = wrapper.tabs as SplitViewTab[];
        if (domTabs.length === tabs.length && domTabs.length >= 2) {
          const passedSet = new Set(tabs);
          if (domTabs.every((t: SplitViewTab) => passedSet.has(t))) {
            if (domTabs.some((t: SplitViewTab, i: number) => t !== tabs[i])) {
              logger.debug(
                `[patch:showSplitViewPanels] corrected stale tab order to DOM order: ` +
                  `passed=[${tabs.map((t) => t.linkedPanel).join(", ")}] ` +
                  `dom=[${domTabs.map((t) => t.linkedPanel).join(", ")}]`,
              );
            }
            tabs = domTabs;
          }
        }
      }

      const validTabs = tabs.filter(
        (tab: SplitViewTab) => tab && tab.linkedBrowser,
      );
      console.debug("[patch:showSplitViewPanels]", "after filter", {
        originalLength: tabs.length,
        validLength: validTabs.length,
        filteredOut: tabs.length - validTabs.length,
      });
      const invalidCount = tabs.length - validTabs.length;
      if (invalidCount > 0) {
        logger.warn(
          `[patch:showSplitViewPanels] filtered out ${invalidCount} tab(s) with null linkedBrowser`,
        );
      }
      if (validTabs.length < 2) {
        logger.warn(
          "[patch:showSplitViewPanels] less than 2 valid tabs, skipping",
        );
        return;
      }

      // Ensure tabbar attributes are present whenever split view panels are
      // shown. This prevents theme CSS races where Lepton's not([multibar])
      // height clamps can re-apply and hide non-selected split tabs.
      const tabsToolbar = document?.getElementById("TabsToolbar");
      if (tabsToolbar) {
        if (!tabsToolbar.hasAttribute("multibar")) {
          tabsToolbar.setAttribute("multibar", "true");
          state.multibarSetBySplitView = true;
        }
        tabsToolbar.setAttribute("splitview-multibar", "true");
      }

      state.inShowSplitViewPanels = true;
      try {
        origShowSplitViewPanels(validTabs);
        if (!overrides.live) return;
        syncSplitTabMarkerAttrs();
        if (!overrides.live) return;
        applySplitViewSessionMarkersForTabs(
          logger,
          validTabs,
          "showSplitViewPanels",
        );
        if (!overrides.live) return;
        const bumpSplitViewUi = (): void => {
          if (!overrides.live) return;
          ensureSplitPaneTabBrowsersAreWarmed(logger);
          ensureSplitPanelsActiveClassFromState();
          refreshActiveSplitPaneIndicator();
        };
        bumpSplitViewUi();
        if (!overrides.live) return;
        pendingShow = validTabs;
        if (showFrame === undefined) {
          showFrame = requestAnimationFrame(() => {
            showFrame = undefined;
            const requested = pendingShow;
            pendingShow = [];
            if (
              !overrides.live || getGBrowser() !== gBrowser ||
              gBrowser.tabpanels !== tabpanels || document.hidden
            ) return;
            const ids = tabpanels.splitViewPanels;
            if (
              ids.length === requested.length && requested.every((tab, i) =>
                tab.linkedPanel === ids[i] &&
                gBrowser.tabs.includes(tab)
              ) && requested.includes(gBrowser.selectedTab)
            ) {
              bumpSplitViewUi();
            }
          });
        }
      } catch (e) {
        logger.error(`[patch:showSplitViewPanels] original threw: ${e}`);
      } finally {
        state.inShowSplitViewPanels = false;
      }
    };
    overrides.method(gBrowser, "showSplitViewPanels", show);
    logger.debug("[patch] showSplitViewPanels patched");
  } else {
    logger.warn("[patch] showSplitViewPanels not found on gBrowser");
  }

  logger.debug("[patch] MozTabpanels patched successfully");

  return {
    unpatch() {
      const restored = overrides.release();
      pendingShow = [];
      const id = showFrame;
      showFrame = undefined;
      if (id !== undefined) cancelAnimationFrame(id);
      if (
        !restored || getGBrowser() !== gBrowser ||
        gBrowser.tabpanels !== tabpanels
      ) return;
      tabpanels.removeAttribute("data-floorp-split");
      tabpanels.removeAttribute("split-view-layout");
      const tabsToolbar = document?.getElementById("TabsToolbar");
      if (tabsToolbar) {
        tabsToolbar.removeAttribute("splitview-multibar");
      }
      // Final teardown: sweep Floorp-owned drag attributes and overlays so
      // unpatching cannot leave Floorp UI blocking mouse input on content.
      forceCleanupDragState(logger);
      const splitMarkerTabs = document?.querySelectorAll<HTMLElement>(
        "#tabbrowser-tabs .tabbrowser-tab[data-floorp-split-tab]",
      );
      if (splitMarkerTabs) {
        for (const tab of splitMarkerTabs) {
          tab.removeAttribute("data-floorp-split-tab");
        }
      }
      logger.debug("[unpatch] MozTabpanels restored");
    },
  };
}
