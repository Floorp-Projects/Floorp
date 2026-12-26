// SPDX-License-Identifier: MPL-2.0

import { HUB_PANEL_MENU_FEATURE_ID } from "../../../packages/hub-panel-menu/identity.ts";

export function starlightHubPanelMenuCapabilitiesAllowed(
  featureId: string,
  capabilities: readonly string[],
): boolean {
  return featureId === HUB_PANEL_MENU_FEATURE_ID &&
    capabilities.length === 1 && capabilities[0] === "app-menu";
}
