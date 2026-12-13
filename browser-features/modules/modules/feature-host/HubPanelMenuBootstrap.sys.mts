// SPDX-License-Identifier: MPL-2.0

import { featureRecovery } from "../FeatureRecovery.sys.mts";
import type { M0FeatureHost } from "./FeatureHost.sys.mts";
import {
  type AppMenuAdapter,
  type AppMenuAdapterConnection,
  getSharedAppMenuRegistry,
} from "./AppMenuRegistry.sys.mts";
import {
  HUB_MENU_FEATURE_PREF_DEFAULT,
  HUB_MENU_MANUAL_HOST_PREF_DEFAULT,
  selectHubPanelMenuStartupMode,
} from "./HubPanelMenuStartupSelection.ts";
import { isCandidateFeatureWindow } from "./WindowIdentity.sys.mts";

const STARTUP_SELECTION = featureRecovery.blocked ||
    (import.meta.env.MODE !== "dev" && import.meta.env.MODE !== "test")
  ? "legacy"
  : selectHubPanelMenuStartupMode(
    Services.prefs.getStringPref("nora.startup.mode", ""),
    Services.prefs.getBoolPref(
      "nora.dev.hub_menu_feature",
      HUB_MENU_FEATURE_PREF_DEFAULT,
    ),
    Services.prefs.getBoolPref(
      "nora.dev.hub_menu_manual_host",
      HUB_MENU_MANUAL_HOST_PREF_DEFAULT,
    ),
  );

let hostStartup: Promise<M0FeatureHost> | null = null;

export function hubPanelMenuStartupSelectionForTests() {
  return STARTUP_SELECTION;
}

export function initializeHubPanelMenuFeature() {
  if (STARTUP_SELECTION === "manual") return "manual";
  if (STARTUP_SELECTION !== "pinned") return null;
  const { M0FeatureHost } = ChromeUtils.importESModule(
    "resource://noraneko/modules/feature-host/FeatureHost.sys.mjs",
  ) as typeof import("./FeatureHost.sys.mts");
  return hostStartup ??= M0FeatureHost.openHubPanelMenu(true);
}

export function usesExperimentalHubPanelMenu(window: Window): boolean {
  return STARTUP_SELECTION !== "legacy" && isCandidateFeatureWindow(window);
}

export function registerHubPanelMenuAdapter(
  window: Window,
  adapter: AppMenuAdapter,
): AppMenuAdapterConnection | null {
  if (!usesExperimentalHubPanelMenu(window)) return null;
  // The Core bootstrap owns startup and its rejection handler. Registering
  // an adapter must never retry a failed host or bypass recovery mode.
  return getSharedAppMenuRegistry().registerAdapter(window, adapter);
}

export interface HubPanelMenuBootstrapModule {
  usesExperimentalHubPanelMenu: typeof usesExperimentalHubPanelMenu;
  registerHubPanelMenuAdapter: typeof registerHubPanelMenuAdapter;
}
