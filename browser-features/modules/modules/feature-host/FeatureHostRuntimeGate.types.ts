// SPDX-License-Identifier: MPL-2.0

import type { HubPanelMenuStartupSelection } from "./HubPanelMenuStartupSelection.types.ts";
import type { FeaturePackagePolicy } from "./package/types.ts";

export type FeatureHostSignedBundleBlockReason =
  | "recovery-blocked"
  | "compile-target-missing"
  | "product-mismatch"
  | "feature-not-allowlisted"
  | "user-disabled"
  | "trust-unconfigured"
  | "trust-invalid"
  | "host-mismatch"
  | "runtime-mismatch";

export interface FeatureHostRuntimeGateInput {
  readonly buildMode: string;
  readonly startupMode: string;
  readonly featureEnabled: boolean;
  readonly manualHostEnabled: boolean;
  readonly recoveryBlocked: boolean;
  readonly compiledStarlight: boolean;
  readonly updateChannel: string;
  readonly defaultUpdateChannel: string;
  readonly runtimeBuildId: string;
  readonly hostSchema: number;
  readonly hostBuildId: string;
  readonly featureId: string;
  readonly starlightDisabled: boolean;
  readonly trustedPolicies: readonly FeaturePackagePolicy[];
}

export interface FeatureHostRuntimeGateDecision {
  readonly startupSelection: HubPanelMenuStartupSelection;
  readonly developmentSelection: HubPanelMenuStartupSelection;
  readonly signedBundle: {
    readonly eligible: boolean;
    readonly reason: FeatureHostSignedBundleBlockReason | null;
    readonly policy: FeaturePackagePolicy | null;
  };
}
