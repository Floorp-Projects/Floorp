// SPDX-License-Identifier: MPL-2.0

import { HUB_PANEL_MENU_FEATURE_ID } from "../../../packages/hub-panel-menu/identity.ts";
import { selectHubPanelMenuStartupMode } from "./HubPanelMenuStartupSelection.ts";
import { snapshotFeaturePackagePolicy } from "./package/FeaturePackageVerifier.ts";
import type {
  FeatureHostRuntimeGateDecision,
  FeatureHostRuntimeGateInput,
  FeatureHostSignedBundleBlockReason,
} from "./FeatureHostRuntimeGate.types.ts";
import type { FeaturePackagePolicy } from "./package/types.ts";

export const FEATURE_HOST_STARLIGHT_UPDATE_CHANNEL = "starlight";
export const FEATURE_HOST_STARLIGHT_HUB_PANEL_MENU_DISABLE_PREF =
  "nora.featurehost.starlight.hub-panel-menu.disabled";

function signedBundleDecision(
  input: FeatureHostRuntimeGateInput,
): FeatureHostRuntimeGateDecision["signedBundle"] {
  const ineligible = (
    reason: FeatureHostSignedBundleBlockReason,
  ): FeatureHostRuntimeGateDecision["signedBundle"] =>
    Object.freeze({ eligible: false, reason, policy: null });

  if (input.recoveryBlocked) return ineligible("recovery-blocked");
  if (input.compiledStarlight !== true) {
    return ineligible("compile-target-missing");
  }
  if (
    input.updateChannel !== FEATURE_HOST_STARLIGHT_UPDATE_CHANNEL ||
    input.defaultUpdateChannel !== input.updateChannel
  ) {
    return ineligible("product-mismatch");
  }
  if (input.featureId !== HUB_PANEL_MENU_FEATURE_ID) {
    return ineligible("feature-not-allowlisted");
  }
  if (input.starlightDisabled === true) return ineligible("user-disabled");
  if (input.trustedPolicies.length === 0) {
    return ineligible("trust-unconfigured");
  }

  const snapshots: FeaturePackagePolicy[] = [];
  for (const candidate of input.trustedPolicies) {
    try {
      snapshots.push(snapshotFeaturePackagePolicy(candidate));
    } catch {
      return ineligible("trust-invalid");
    }
  }
  const matching = snapshots.filter((policy) =>
    policy.featureId === input.featureId
  );
  if (matching.length === 0) return ineligible("trust-unconfigured");
  if (matching.length !== 1 || matching[0].trustedKeys.length === 0) {
    return ineligible("trust-invalid");
  }
  const policy = matching[0];
  if (
    policy.hostSchema !== input.hostSchema ||
    policy.hostBuildId !== input.hostBuildId
  ) return ineligible("host-mismatch");
  if (policy.runtimeBuildId !== input.runtimeBuildId) {
    return ineligible("runtime-mismatch");
  }
  return Object.freeze({ eligible: true, reason: null, policy });
}

export function evaluateFeatureHostRuntimeGate(
  input: FeatureHostRuntimeGateInput,
): FeatureHostRuntimeGateDecision {
  const developmentSelection = input.recoveryBlocked ||
      (input.buildMode !== "dev" && input.buildMode !== "test")
    ? "legacy"
    : selectHubPanelMenuStartupMode(
      input.startupMode,
      input.featureEnabled,
      input.manualHostEnabled,
    );
  const signedBundle = signedBundleDecision(input);
  return Object.freeze({
    startupSelection: developmentSelection,
    developmentSelection,
    signedBundle,
  });
}
