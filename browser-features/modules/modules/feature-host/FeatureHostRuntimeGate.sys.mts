// SPDX-License-Identifier: MPL-2.0

import { HOST_BUILD_ID, HOST_SCHEMA } from "./FeatureHostBuild.ts";
import { HUB_PANEL_MENU_FEATURE_ID } from "../../../packages/hub-panel-menu/identity.ts";
import {
  evaluateFeatureHostRuntimeGate,
  FEATURE_HOST_STARLIGHT_HUB_PANEL_MENU_DISABLE_PREF,
} from "./FeatureHostRuntimeGate.ts";
import {
  HUB_MENU_FEATURE_PREF_DEFAULT,
  HUB_MENU_MANUAL_HOST_PREF_DEFAULT,
} from "./HubPanelMenuStartupSelection.ts";
import type { FeaturePackagePolicy } from "./package/types.ts";

const STARLIGHT_TRUST_POLICIES: readonly FeaturePackagePolicy[] = Object.freeze(
  [],
);

function bakedUpdateChannel(): string {
  try {
    const { AppConstants } = ChromeUtils.importESModule(
      "resource://gre/modules/AppConstants.sys.mjs",
    );
    const channel: unknown = AppConstants.MOZ_UPDATE_CHANNEL;
    return typeof channel === "string" ? channel : "";
  } catch {
    return "";
  }
}

function stringPreference(name: string): string {
  try {
    const value = Services.prefs.getStringPref(name, "");
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
}

function defaultUpdateChannel(): string {
  try {
    const value: unknown = Services.prefs.getDefaultBranch("").getCharPref(
      "app.update.channel",
      "",
    );
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
}

function booleanPreference(
  name: string,
  fallback: boolean,
  unreadable: boolean,
): boolean {
  try {
    return Services.prefs.getBoolPref(name, fallback) === true;
  } catch {
    return unreadable;
  }
}

export interface CurrentFeatureHostRuntimeGateOptions {
  readonly featureId: string;
  readonly featureEnabledPref: string;
  readonly featureEnabledDefault: boolean;
  readonly manualHostPref: string;
  readonly manualHostDefault: boolean;
  readonly starlightDisabledPref: string;
  readonly recoveryBlocked: boolean;
}

export function evaluateCurrentFeatureHostRuntimeGate(
  options: CurrentFeatureHostRuntimeGateOptions,
) {
  const compiledStarlight =
    import.meta.env.NORA_FEATURE_HOST_STARLIGHT === "true";
  const inspectProduct = compiledStarlight && !options.recoveryBlocked;
  const updateChannel = inspectProduct ? bakedUpdateChannel() : "";
  let runtimeBuildId = "";
  if (inspectProduct) {
    try {
      const buildId: unknown = Services.appinfo.appBuildID;
      if (typeof buildId === "string") runtimeBuildId = buildId;
    } catch {
      runtimeBuildId = "";
    }
  }
  return evaluateFeatureHostRuntimeGate({
    buildMode: typeof import.meta.env.MODE === "string"
      ? import.meta.env.MODE
      : "",
    startupMode: options.recoveryBlocked
      ? ""
      : stringPreference("nora.startup.mode"),
    featureEnabled: options.recoveryBlocked ? false : booleanPreference(
      options.featureEnabledPref,
      options.featureEnabledDefault,
      false,
    ),
    manualHostEnabled: options.recoveryBlocked ? false : booleanPreference(
      options.manualHostPref,
      options.manualHostDefault,
      false,
    ),
    recoveryBlocked: options.recoveryBlocked,
    compiledStarlight,
    updateChannel,
    defaultUpdateChannel: inspectProduct ? defaultUpdateChannel() : "",
    runtimeBuildId,
    hostSchema: HOST_SCHEMA,
    hostBuildId: HOST_BUILD_ID,
    featureId: options.featureId,
    starlightDisabled: options.recoveryBlocked ? false : booleanPreference(
      options.starlightDisabledPref,
      false,
      true,
    ),
    trustedPolicies: STARLIGHT_TRUST_POLICIES,
  });
}

export function evaluateStarlightHubPanelMenuRuntimeGate(
  recoveryBlocked: boolean,
) {
  return evaluateCurrentFeatureHostRuntimeGate({
    featureId: HUB_PANEL_MENU_FEATURE_ID,
    featureEnabledPref: "nora.dev.hub_menu_feature",
    featureEnabledDefault: HUB_MENU_FEATURE_PREF_DEFAULT,
    manualHostPref: "nora.dev.hub_menu_manual_host",
    manualHostDefault: HUB_MENU_MANUAL_HOST_PREF_DEFAULT,
    starlightDisabledPref: FEATURE_HOST_STARLIGHT_HUB_PANEL_MENU_DISABLE_PREF,
    recoveryBlocked,
  });
}
