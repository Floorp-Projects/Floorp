// SPDX-License-Identifier: MPL-2.0

// The feature package selects this command. Its destination and browser
// privileges belong to the core, for both the hosted and built-in menu.
export const HUB_PANEL_MENU_COMMAND = "open-hub";
export { HUB_PANEL_MENU_FEATURE_ID } from "../../../packages/hub-panel-menu/identity.ts";
export const HUB_PANEL_MENU_BUTTON_ID = "appMenu-floorp-hub-button";
export const HUB_PANEL_MENU_TRIGGER_ID = "PanelUI-menu-button";
export const HUB_PANEL_MENU_SLOT = "afterSettings";
export const HUB_PANEL_MENU_LOCALIZATION_KEY = "hub.menu.title";
export const HUB_PANEL_MENU_URL = "about:hub";

export interface HubMenuWindow extends Window {
  gBrowser: {
    addTab(
      url: typeof HUB_PANEL_MENU_URL,
      options: { relatedToCurrent: true; triggeringPrincipal: nsIPrincipal },
    ): XULElement;
    selectedTab: XULElement;
  };
  PanelUI: { hide(): void };
}

export function openHubTab(window: HubMenuWindow): void {
  const browser = window.gBrowser;
  browser.selectedTab = browser.addTab(HUB_PANEL_MENU_URL, {
    relatedToCurrent: true,
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
}
