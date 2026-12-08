// SPDX-License-Identifier: MPL-2.0

import type { HubMenuWindow } from "./HubPanelMenuCommand.types.ts";

// The feature package selects this command. Its destination and browser
// privileges belong to the core, for both the hosted and built-in menu.
export const HUB_PANEL_MENU_COMMAND = "open-hub";
export { HUB_PANEL_MENU_FEATURE_ID } from "../../../packages/hub-panel-menu/identity.ts";
export const HUB_PANEL_MENU_BUTTON_ID = "appMenu-floorp-hub-button";
export const HUB_PANEL_MENU_TRIGGER_ID = "PanelUI-menu-button";
export const HUB_PANEL_MENU_SLOT = "afterSettings";
export const HUB_PANEL_MENU_LOCALIZATION_KEY = "hub.menu.title";
export const HUB_PANEL_MENU_URL = "about:hub";

export function openHubTab(window: HubMenuWindow): void {
  const browser = window.gBrowser;
  browser.selectedTab = browser.addTab(HUB_PANEL_MENU_URL, {
    relatedToCurrent: true,
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
}
