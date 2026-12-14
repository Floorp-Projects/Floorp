/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { SplitViewOverrides } from "./owned-overrides.js";
import type { SplitViewWrapper } from "../data/types.js";
import { getGBrowser } from "../data/types.js";
import { reorderSplitTabsForDesiredOrder } from "../utils/reorder-panes.js";

export interface WrapperPatchResult {
  unpatch(): void;
}

/**
 * Patches MozTabSplitViewWrapper.reverseTabs to support N-pane (>2) reversal.
 * The upstream implementation only handles 2-pane reversal.
 */
export function patchSplitViewWrapper(
  logger: ConsoleInstance,
): WrapperPatchResult | null {
  const WrapperClass = customElements.get("tab-split-view-wrapper");
  if (!WrapperClass) {
    logger.warn(
      "[patch] tab-split-view-wrapper not registered, skipping",
    );
    return null;
  }

  const wrapperProto = WrapperClass.prototype as
    & SplitViewWrapper
    & Record<string, unknown>;
  const origReverseTabs = wrapperProto.reverseTabs;

  const overrides = new SplitViewOverrides();
  try {
    overrides.method(
      wrapperProto,
      "reverseTabs",
      function (this: SplitViewWrapper) {
        if (!overrides.live) return;
        const tabs = this.tabs;
        logger.debug(`[patch:reverseTabs] tabs.length=${tabs.length}`);
        if (tabs.length === 2 && origReverseTabs) {
          origReverseTabs.call(this);
          return;
        }

        const gBrowser = getGBrowser();
        if (!gBrowser) return;
        const reversed = [...tabs].reverse();
        reorderSplitTabsForDesiredOrder(gBrowser, reversed);
        gBrowser.showSplitViewPanels(reversed);
      },
    );
    logger.debug("[patch] MozTabSplitViewWrapper.reverseTabs patched");
  } catch (error) {
    overrides.release();
    throw error;
  }

  return {
    unpatch() {
      if (overrides.release()) {
        logger.debug("[unpatch] MozTabSplitViewWrapper.reverseTabs restored");
      }
    },
  };
}
