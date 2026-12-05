/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { noraComponent, NoraComponentBase } from "#features-chrome/utils/base";
import { MultirowTabbarClass } from "./multirow-tabbar/multirow-tabbar";
import { TabbarStyleClass } from "./tabbbar-style/tabbar-style";
import {
  getTabbarPositionCSS,
  TABBAR_MODIFY_CSS_ELEMENT_ID,
} from "./tabbbar-style/tabbar-style-element.tsx";
import { config } from "#features-chrome/common/designs/configs.ts";

/**
 * Inserts, replaces, or removes the positional tabbar stylesheet without
 * depending on Solid rendering.
 */
export function upsertTabbarPositionStyle(
  css: string | null,
  targetDocument: Document = document,
): void {
  const head = targetDocument.head;
  if (!head) {
    return;
  }

  let styleElement = targetDocument.getElementById(
    TABBAR_MODIFY_CSS_ELEMENT_ID,
  ) as HTMLStyleElement | null;
  if (!css) {
    styleElement?.remove();
    return;
  }

  if (!styleElement) {
    styleElement = targetDocument.createElement("style");
    styleElement.id = TABBAR_MODIFY_CSS_ELEMENT_ID;
    head.appendChild(styleElement);
  }
  styleElement.textContent = css;
}

/**
 * Applies the configured positional tabbar CSS before normal feature
 * initialization so the first browser paint already reflects it.
 */
export function initBeforeSessionStoreInit() {
  // Solid rendering starts after SessionStore initialization. Insert the
  // stylesheet directly here; full initialization replaces it by ID.
  upsertTabbarPositionStyle(
    getTabbarPositionCSS(config().tabbar.tabbarPosition),
  );
}

@noraComponent(import.meta.hot)
export default class TabBar extends NoraComponentBase {
  init() {
    new TabbarStyleClass();
    new MultirowTabbarClass();
  }
}
