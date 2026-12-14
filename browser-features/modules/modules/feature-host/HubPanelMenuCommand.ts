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

export function openHubTab(
  window: HubMenuWindow,
  current: () => boolean,
): boolean {
  const document = window.document;
  const browser = window.gBrowser;
  const panel = window.PanelUI;
  const live = () =>
    !window.closed && window.document === document &&
    window.gBrowser === browser && current();
  const principal = Services.scriptSecurityManager.getSystemPrincipal();
  if (!live()) return false;
  const tab = browser.addTab(HUB_PANEL_MENU_URL, {
    relatedToCurrent: true,
    triggeringPrincipal: principal,
  });
  // Both TabOpen and TabSelect run listeners synchronously. Keep any
  // created tab, but do not continue a command whose owner disappeared.
  if (!live()) return false;
  browser.selectedTab = tab;
  if (window.PanelUI !== panel || !live()) return false;
  panel?.hide?.();
  return true;
}
