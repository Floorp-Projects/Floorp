// SPDX-License-Identifier: MPL-2.0

import { featureRecovery } from "../FeatureRecovery.sys.mts";
import type { M0FeatureHost } from "./FeatureHost.sys.mts";
import {
  type AppMenuAdapter,
  type AppMenuAdapterConnection,
  getSharedAppMenuRegistry,
} from "./AppMenuRegistry.sys.mts";
import { evaluateStarlightHubPanelMenuRuntimeGate } from "./FeatureHostRuntimeGate.sys.mts";
import { isCandidateFeatureWindow } from "./WindowIdentity.sys.mts";

const STARTUP_GATE = evaluateStarlightHubPanelMenuRuntimeGate(
  featureRecovery.blocked,
);
const STARTUP_SELECTION = STARTUP_GATE.startupSelection;
const STARTUP_SIGNED_BUNDLE_ELIGIBLE = STARTUP_GATE.signedBundle.eligible;

let hostStartup: Promise<M0FeatureHost> | null = null;

export function hubPanelMenuStartupSelectionForTests() {
  return STARTUP_SELECTION;
}

export function initializeHubPanelMenuFeature() {
  if (STARTUP_SELECTION === "manual") return "manual";
  if (STARTUP_SELECTION === "pinned") {
    const { M0FeatureHost } = ChromeUtils.importESModule(
      "resource://noraneko/modules/feature-host/FeatureHost.sys.mjs",
    ) as typeof import("./FeatureHost.sys.mts");
    return hostStartup ??= M0FeatureHost.openHubPanelMenu(true);
  }
  if (!STARTUP_SIGNED_BUNDLE_ELIGIBLE) return null;
  const signedStartup = ChromeUtils.importESModule(
    "resource://noraneko/modules/feature-host/StarlightSignedHubPanelMenu.sys.mjs",
  ) as typeof import("./StarlightSignedHubPanelMenu.sys.mts");
  const opened = signedStartup.startStarlightSignedHubPanelMenu();
  return opened === null ? null : hostStartup ??= opened;
}

export function usesExperimentalHubPanelMenu(window: Window): boolean {
  // Positive startup authority remains frozen at module load. The negative
  // control is reread here only so a user-disabled signed menu cannot keep
  // replacing the conventional menu in newly controlled windows.
  const signedBundleEligible = STARTUP_SIGNED_BUNDLE_ELIGIBLE &&
    evaluateStarlightHubPanelMenuRuntimeGate(featureRecovery.blocked)
      .signedBundle.eligible;
  return (STARTUP_SELECTION === "pinned" || STARTUP_SELECTION === "manual" ||
    signedBundleEligible) &&
    isCandidateFeatureWindow(window);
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
