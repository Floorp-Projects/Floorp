// SPDX-License-Identifier: MPL-2.0

import type { HUB_PANEL_MENU_URL } from "./HubPanelMenuCommand.ts";

export interface HubMenuWindow extends Window {
  gBrowser: {
    readonly tabs: readonly XULElement[];
    addTab(
      url: typeof HUB_PANEL_MENU_URL,
      options: { relatedToCurrent: true; triggeringPrincipal: nsIPrincipal },
    ): XULElement;
    selectedTab: XULElement;
  };
  PanelUI: { hide(): void };
}
