/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { onCleanup } from "solid-js";
import { getGBrowser } from "../data/types.js";
import { applyLayoutAttribute } from "../layout.js";
import {
  hasNativeHorizontalSplitter,
  updateHandles,
} from "../components/split-view-splitters.js";
import { updatePaneDragGrips } from "../components/split-view-pane-drag.js";
import { getEffectiveSplitViewLayout } from "../utils/effective-layout.js";
import { resolveLayoutForSplitTabs } from "./session-restore.js";

/**
 * Keeps split view controls aligned with the active split.
 */
export function initSplitViewEvents(
  logger: ConsoleInstance,
): void {
  const tabContainer = getGBrowser()?.tabContainer;
  if (!tabContainer) return;

  const onSplitViewActivate = (e: Event): void => {
    // Reconcile controls after the entire event cascade has settled.
    const detail = (e as CustomEvent).detail;
    const tabs = detail?.tabs;
    console.debug(
      "[event-listeners:onSplitViewActivate]",
      "event fired",
      JSON.stringify({
        hasTabs: Array.isArray(tabs),
        tabCount: tabs?.length ?? 0,
      }),
    );
    if (!Array.isArray(tabs) || tabs.length < 2) return;

    requestAnimationFrame(() => {
      const gBrowser = getGBrowser();
      const tabpanels = document?.getElementById(
        "tabbrowser-tabpanels",
      );
      if (!tabpanels) return;

      const panels = gBrowser?.tabpanels?.splitViewPanels;
      console.debug(
        "[event-listeners:onSplitViewActivate:rAF]",
        "panel check",
        JSON.stringify({
          eventTabsLength: tabs.length,
          splitViewPanelsLength: panels?.length ?? 0,
          panelIds: panels?.join(", ") ?? "(none)",
          match: tabs.length === panels?.length,
        }),
      );
      const activeTabs = gBrowser?.activeSplitView?.tabs;
      if (!panels || panels.length < 2 || !activeTabs) return;

      // The outgoing split can clear the new grips later in the TabSelect event.
      updatePaneDragGrips(logger, panels);

      const layout = resolveLayoutForSplitTabs(activeTabs);
      const currentLayoutAttr =
        tabpanels.getAttribute("split-view-layout") ?? "";
      const expectedLayoutResolved = getEffectiveSplitViewLayout(
        layout,
        panels.length,
      );
      const expectedLayout =
        expectedLayoutResolved === "horizontal" ? "" : expectedLayoutResolved;

      console.debug(
        "[event-listeners:onSplitViewActivate:rAF]",
        "evaluating",
        JSON.stringify({
          resolvedLayout: layout,
          currentLayoutAttr,
          expectedLayout,
          panelCount: panels?.length,
        }),
      );

      if (currentLayoutAttr === expectedLayout) {
        // A pane selection within the same split should keep its native width.
        if (
          expectedLayoutResolved === "horizontal" &&
          hasNativeHorizontalSplitter(panels)
        ) return;

        const handleCount = tabpanels.querySelectorAll(
          ".floorp-split-handle, .floorp-grid-handle",
        ).length;
        if (handleCount > 0) {
          console.debug("[event-listeners:onSplitViewActivate:rAF]", "skipping (already correct)");
          logger.debug(
            `[onSplitViewActivate:rAF] layout already correct (${expectedLayout || "horizontal"}), handles=${handleCount}, skipping`,
          );
          return;
        }
      }

      console.debug("[event-listeners:onSplitViewActivate:rAF]", "re-applying layout");
      logger.debug(
        `[onSplitViewActivate:rAF] re-applying layout=${layout}, panels=${panels.length} (current="${currentLayoutAttr}", expected="${expectedLayout}")`,
      );
      applyLayoutAttribute(logger, layout, panels.length);
      updateHandles(panels, layout);
    });
  };

  const onSplitViewDeactivate = (): void => {
    logger.debug("[onSplitViewDeactivate] clearing layout state");
    updatePaneDragGrips(logger, []);
  };

  tabContainer.addEventListener(
    "TabSplitViewActivate",
    onSplitViewActivate,
  );
  tabContainer.addEventListener(
    "TabSplitViewDeactivate",
    onSplitViewDeactivate,
  );

  onCleanup(() => {
    tabContainer.removeEventListener(
      "TabSplitViewActivate",
      onSplitViewActivate,
    );
    tabContainer.removeEventListener(
      "TabSplitViewDeactivate",
      onSplitViewDeactivate,
    );
  });

  logger.debug(
    "[events] TabSplitViewActivate/Deactivate listeners attached",
  );
}
