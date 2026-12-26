/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import hideHorizontalTabbar from "./styles/hide-horizontal-tabbar.css?inline";
import optimiseToVerticalTabbar from "./styles/optimise-vertical-tabbar.css?inline";
import bottomOfNavigationToolbar from "./styles/bottom-of-navigation-toolbar.css?inline";
import bottomOfWindow from "./styles/bottom-of-window.css?inline";
import type { TabbarPosition } from "../types.ts";

export const TABBAR_MODIFY_CSS_ELEMENT_ID = "floorp-tabbar-modify-css";

/**
 * Returns the positional stylesheet for a tabbar position, or null when the
 * default position needs no additional CSS.
 */
export function getTabbarPositionCSS(
  style: TabbarPosition,
): string | null {
  switch (style) {
    case "hide-horizontal-tabbar":
      return hideHorizontalTabbar;
    case "optimise-to-vertical-tabbar":
      return optimiseToVerticalTabbar;
    case "bottom-of-navigation-toolbar":
      return bottomOfNavigationToolbar;
    case "bottom-of-window":
      return bottomOfWindow;
    default:
      return null;
  }
}

/**
 * Renders the positional stylesheet element used by normal tabbar initialization.
 */
export function TabbarStyleModifyCSSElement(props: {
  style: TabbarPosition;
}) {
  const styleSheet = () => getTabbarPositionCSS(props.style);

  return <style id={TABBAR_MODIFY_CSS_ELEMENT_ID}>{styleSheet()}</style>;
}
