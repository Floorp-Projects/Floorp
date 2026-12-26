/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { onCleanup } from "solid-js";
import {
  getGBrowser,
  type SplitViewTab,
  type SplitViewWrapper,
} from "../data/types.js";
import { applyLayoutAttribute } from "../layout.js";
import {
  hasNativeHorizontalSplitter,
  updateHandles,
} from "../components/split-view-splitters.js";
import { updatePaneDragGrips } from "../components/split-view-pane-drag.js";
import { getEffectiveSplitViewLayout } from "../utils/effective-layout.js";
import { resolveLayoutForSplitTabs } from "./session-restore.js";

/**
 * Listens for TabSplitViewActivate/Deactivate events and re-applies
 * layout when returning to a split view from a non-split tab.
 */
export function initSplitViewEvents(
  logger: ConsoleInstance,
): void {
  const browser = getGBrowser();
  const tabContainer = browser?.tabContainer;
  if (!tabContainer) return;
  const doc = document;
  let disposed = false;
  type Frame = { wrapper: SplitViewWrapper; id?: number };
  let pending: Frame | undefined;
  const live = () =>
    !disposed && document === doc && getGBrowser() === browser &&
    browser.tabContainer === tabContainer;

  const cancel = () => {
    const frame = pending;
    pending = undefined;
    if (frame?.id !== undefined) cancelAnimationFrame(frame.id);
  };

  const onSplitViewActivate = (e: Event): void => {
    if (!live()) return;
    const detail = (e as CustomEvent<{
      tabs?: (SplitViewTab & XULElement)[];
      splitview?: SplitViewWrapper & XULElement;
    }>).detail;
    const wrapper = detail?.splitview;
    const tabs = detail?.tabs;
    if (!wrapper || !Array.isArray(tabs) || tabs.length < 2) return;
    if (tabs.length > browser.tabs.length) return;
    const members = [...tabs];
    const attached = () =>
      members.every((tab) =>
        tab.splitview === wrapper &&
        tab.isConnected &&
        tab.ownerDocument === doc && browser.tabs.includes(tab)
      );
    if (!attached()) return;

    // Gecko has not yet notified the window of the new active wrapper.
    // Capture the panes here and check both wrapper and order at paint.
    cancel();
    const frame: Frame = { wrapper };
    pending = frame;
    frame.id = requestAnimationFrame(() => {
      frame.id = undefined;
      try {
        if (pending !== frame || !live()) return;
        const tabpanels = browser.tabpanels;
        if (
          !tabpanels ||
          !Object.is(doc.getElementById("tabbrowser-tabpanels"), tabpanels)
        ) return;
        const panels = [...tabpanels.splitViewPanels];
        const current = () => {
          if (
            pending !== frame || !live() ||
            browser.activeSplitView !== wrapper ||
            browser.tabpanels !== tabpanels || !attached()
          ) return false;
          const active = wrapper.tabs;
          const displayed = tabpanels.splitViewPanels;
          return active.length === members.length &&
            panels.length === members.length &&
            displayed.length === panels.length && members.every((tab, index) =>
              tab === active[index] && tab.linkedPanel === panels[index] &&
              displayed[index] === panels[index]
            ) && pending === frame && live();
        };
        if (!current()) {
          return;
        }
        // The outgoing split can clear the new grips later in the TabSelect
        // cascade. Restore them even when the layout itself is already right.
        updatePaneDragGrips(logger, panels);

        const layout = resolveLayoutForSplitTabs(members);
        const expected = getEffectiveSplitViewLayout(layout, panels.length);
        const actual = tabpanels.getAttribute("split-view-layout") ?? "";
        const expectedAttribute = expected === "horizontal" ? "" : expected;
        if (actual === expectedAttribute) {
          // A pane selection within the same native horizontal split keeps
          // the native divider and its width.
          if (expected === "horizontal" && hasNativeHorizontalSplitter(panels)) {
            return;
          }
          if (
            tabpanels.querySelectorAll(
              ".floorp-split-handle, .floorp-grid-handle",
            ).length
          ) {
            return;
          }
        }
        // Layout updates can dispatch another activation or tear down this
        // manager synchronously. Do not attach handles to its successor.
        if (!current()) {
          return;
        }
        applyLayoutAttribute(logger, layout, panels.length);
        if (!current()) {
          return;
        }
        updateHandles(panels, layout);
        if (current()) {
          updatePaneDragGrips(logger, panels);
        }
      } finally {
        if (pending === frame) pending = undefined;
      }
    });
  };

  const onSplitViewDeactivate = (e: Event): void => {
    const wrapper = (e as CustomEvent).detail?.splitview;
    if (
      !live() || !wrapper ||
      (pending
        ? pending.wrapper !== wrapper
        : browser.activeSplitView && browser.activeSplitView !== wrapper)
    ) return;
    cancel();
    updatePaneDragGrips(logger, []);
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    try {
      cancel();
    } finally {
      try {
        tabContainer.removeEventListener(
          "TabSplitViewActivate",
          onSplitViewActivate,
        );
      } finally {
        tabContainer.removeEventListener(
          "TabSplitViewDeactivate",
          onSplitViewDeactivate,
        );
      }
    }
  };
  onCleanup(dispose);
  try {
    tabContainer.addEventListener("TabSplitViewActivate", onSplitViewActivate);
    tabContainer.addEventListener(
      "TabSplitViewDeactivate",
      onSplitViewDeactivate,
    );
  } catch (error) {
    dispose();
    throw error;
  }
  logger.debug("[events] TabSplitViewActivate/Deactivate listeners attached");
}
