// SPDX-License-Identifier: MPL-2.0

import type { FeaturePackagePolicy } from "../../browser-features/modules/modules/feature-host/package/types.ts";

export type DropsStoreChannel = "starlight" | "daylight";
export type DropsStoreRequestAction =
  | "install"
  | "update"
  | "enable"
  | "disable"
  | "delete"
  | "restore";
export type DropsStoreApprovalDecision = "approve" | "cancel";
export type OfflineDropsLifecycleState =
  | "not-installed"
  | "installed-enabled"
  | "installed-disabled"
  | "deleted";
export type OfflineDropsLifecycleHookName =
  | "install"
  | "update"
  | "enable"
  | "disable"
  | "delete"
  | "restore";

export interface DropsStoreCatalogEntry {
  testOnly: true;
  dropId: string;
  title: string;
  summary: string;
  featureId: string;
  version: string;
  releaseSequence: number;
  channel: DropsStoreChannel;
  artifactFile: string;
  sourceFile: string;
  artifactSha256: string;
  sourceSha256: string;
  signerKeyId: string;
  isOfficial: boolean;
  capabilities: readonly string[];
}

export interface DropsStoreCatalog {
  testOnly: true;
  entries: DropsStoreCatalogEntry[];
}

export interface DropsStoreOfficialSignerFixture {
  testOnly: true;
  keyId: string;
  algorithm: "Ed25519";
  publicKey: string;
}

export interface DropsStoreInstallRequest {
  testOnly: true;
  requestId: string;
  action: DropsStoreRequestAction;
  dropId: string;
  artifactSha256: string | null;
  channel: DropsStoreChannel;
  requestedAt: string;
}

export interface DropsStoreFixtureManifest {
  testOnly: true;
  generatedAt: string;
  purpose: string;
  artifacts: readonly string[];
  signer: string;
  productionEndpoints: readonly string[];
}

export interface DropsStoreCoreDecisionArtifactEvidence {
  artifactSha256: string;
  channel: DropsStoreChannel;
  validFrom: string;
  validUntil: string;
}

export type DropsStoreRevocationScope = "artifact" | "drop";

export interface DropsStoreCoreRevocationEvidence {
  testOnly: true;
  scope: DropsStoreRevocationScope;
  dropId: string;
  artifactSha256: string | null;
  effectiveAt: string;
  reason: string;
}

export interface DropsStoreCoreDecisionPolicy {
  testOnly: true;
  decisionPolicyId: string;
  evidenceKind: "test-only-offline-evidence";
  productionSignedEvidence: "unspecified";
  artifacts: DropsStoreCoreDecisionArtifactEvidence[];
  revocations: DropsStoreCoreRevocationEvidence[];
}

export interface OfflineDropsContractFixture {
  catalog: DropsStoreCatalog;
  corePolicy: FeaturePackagePolicy;
  coreDecisionPolicy: DropsStoreCoreDecisionPolicy;
  officialSigner: DropsStoreOfficialSignerFixture;
  manifest: DropsStoreFixtureManifest;
  installRequest: DropsStoreInstallRequest;
  artifacts: Record<string, Uint8Array>;
  sources: Record<string, Uint8Array>;
}

export type OfflineDropsForbiddenLifecycleHooks = Record<
  OfflineDropsLifecycleHookName,
  () => void
>;

export interface OfflineDropsMeasurementRecorder {
  coreVerificationInvocations: number;
  readonly forbiddenHookCalls: Record<OfflineDropsLifecycleHookName, number>;
  readonly hooks: OfflineDropsForbiddenLifecycleHooks;
}

export interface OfflineDropsMeasurements {
  readonly coreVerificationInvocations: number;
  readonly forbiddenHookCalls: Record<OfflineDropsLifecycleHookName, number>;
  readonly executionCanaryObserved: boolean;
}

export interface DropsStoreBrowseMetadata {
  readonly dropId: string;
  readonly title: string;
  readonly summary: string;
  readonly featureId: string;
  readonly version: string;
  readonly releaseSequence: number;
  readonly channel: DropsStoreChannel;
  readonly artifactSha256: string;
  readonly signerKeyId: string;
  readonly isOfficial: boolean;
  readonly capabilities: readonly string[];
}

export interface OfflineDropsInstallRequestRecord {
  readonly requestId: string;
  readonly action: DropsStoreRequestAction;
  readonly dropId: string;
  readonly artifactSha256: string | null;
  readonly channel: DropsStoreChannel;
  readonly requestedAt: string;
  readonly manualApprovalRequired: boolean;
  readonly testOnly: true;
}

export interface OfflineDropsApprovalOffer {
  readonly offerId: string;
  readonly requestId: string;
  readonly action: "install" | "update";
  readonly dropId: string;
  readonly artifactSha256: string;
  readonly manifestFingerprint: string;
  readonly featureId: string;
  readonly version: string;
  readonly releaseSequence: number;
  readonly capabilities: readonly string[];
  readonly signerKeyId: string;
  readonly channel: DropsStoreChannel;
  readonly revocationVerdict: "not-revoked";
  readonly validityVerdict: "currently-valid";
  readonly executabilityVerdict: "not-assessed-offline-no-execution";
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface DropsStoreManualApproval {
  readonly decision: DropsStoreApprovalDecision;
  readonly requestId: string;
  readonly artifactSha256: string;
  readonly offerId: string;
  readonly manifestFingerprint: string;
  readonly expiresAt: string;
}

export interface OfflineDropsLifecycleTransition {
  readonly action: DropsStoreRequestAction;
  readonly fromState: OfflineDropsLifecycleState;
  readonly toState: OfflineDropsLifecycleState;
  readonly validation: "offline-state-transition-only";
}

export interface DropsStoreTrustBasis {
  readonly boundary: "offline-harness-model-not-production-core";
  readonly storeIsOfficialConsulted: false;
  readonly signer: "existing-feature-package-verifier";
  readonly integrity:
    "existing-feature-package-verifier-plus-core-decision-digest-binding";
  readonly compatibility: "existing-feature-package-verifier";
  readonly permissions: "existing-feature-package-verifier-core-policy";
  readonly executability: "not-assessed-offline-no-execution";
  readonly revocation: "offline-harness-core-decision-boundary-test-only";
  readonly channel: "offline-harness-core-decision-boundary-test-only";
  readonly validity: "offline-harness-core-decision-boundary-test-only";
  readonly signedDistributionEvidence: "unspecified-test-only-offline-evidence";
  readonly independentLedgerCreated: false;
}

export type OfflineDropsContractState =
  | "manual-approval-pending"
  | "verified-not-installed"
  | "verified-not-updated"
  | "cancelled"
  | "rejected"
  | "lifecycle-transition-validated";

export type OfflineDropsRejectionStage =
  | "fixture-validation"
  | "store-request"
  | "core-verification"
  | "approval-validation"
  | null;

export interface OfflineDropsContractResult {
  readonly state: OfflineDropsContractState;
  readonly approvalStatus:
    | "not-requested"
    | "pending"
    | "approved"
    | "cancelled";
  readonly rejectionStage: OfflineDropsRejectionStage;
  readonly rejectionCode: string | null;
  readonly browseMetadata: DropsStoreBrowseMetadata | null;
  readonly installRequest: OfflineDropsInstallRequestRecord | null;
  readonly approvalOffer: OfflineDropsApprovalOffer | null;
  readonly lifecycleTransition: OfflineDropsLifecycleTransition | null;
  readonly measurements: OfflineDropsMeasurements;
  readonly trustBasis: DropsStoreTrustBasis;
  readonly trace: readonly string[];
}

export interface OfflineDropsLifecycleStateInput {
  state: OfflineDropsLifecycleState;
}

export interface PrepareOfflineDropsOptions {
  readonly now: string;
  readonly targetChannel: DropsStoreChannel;
  readonly lifecycleState?: OfflineDropsLifecycleStateInput;
  readonly recorder?: OfflineDropsMeasurementRecorder;
  readonly hooks?: OfflineDropsForbiddenLifecycleHooks;
}

export interface ResolveOfflineDropsApprovalOptions {
  readonly now: string;
  readonly recorder?: OfflineDropsMeasurementRecorder;
  readonly hooks?: OfflineDropsForbiddenLifecycleHooks;
}
