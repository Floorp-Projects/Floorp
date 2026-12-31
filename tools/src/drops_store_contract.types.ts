// SPDX-License-Identifier: MPL-2.0

import type { FeaturePackagePolicy } from "../../browser-features/modules/modules/feature-host/package/types.ts";

export type DropsStoreChannel = "stable" | "daylight" | "starlight";
export type DropsStoreApprovalDecision = "pending" | "approve" | "cancel";

export interface DropsStoreFixtureManifest {
  testOnly: true;
  purpose: string;
  generatedAt: string;
  productionEndpoints: string[];
  artifacts: string[];
  signer: string;
}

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
  artifactSha256: string;
  sourceSha256: string;
  signerKeyId: string;
  isOfficial: boolean;
  validFrom: string;
  validUntil: string;
  capabilities: string[];
}

export interface DropsStoreCatalog {
  testOnly: true;
  entries: DropsStoreCatalogEntry[];
}

export interface DropsStoreRevocationEntry {
  testOnly: true;
  dropId: string;
  artifactSha256: string;
  revokedAt: string;
  reason: string;
}

export interface DropsStoreInstallRequest {
  testOnly: true;
  requestId: string;
  action: "install";
  dropId: string;
  artifactSha256: string;
  channel: DropsStoreChannel;
  requestedAt: string;
}

export interface DropsStoreOfficialSigner {
  testOnly: true;
  keyId: string;
  publicKey: string;
}

export interface OfflineDropsContractFixture {
  manifest: DropsStoreFixtureManifest;
  catalog: DropsStoreCatalog;
  revocations: DropsStoreRevocationEntry[];
  installRequest: DropsStoreInstallRequest;
  corePolicy: FeaturePackagePolicy;
  officialSigner: DropsStoreOfficialSigner;
  artifacts: Record<string, Uint8Array>;
}

export interface DropsStoreBrowseMetadata {
  readonly dropId: string;
  readonly title: string;
  readonly summary: string;
  readonly featureId: string;
  readonly version: string;
  readonly releaseSequence: number;
  readonly channel: DropsStoreChannel;
  readonly capabilities: readonly string[];
  readonly isOfficial: boolean;
}

export interface OfflineDropsInstallRequest {
  readonly requestId: string;
  readonly action: "install";
  readonly dropId: string;
  readonly artifactSha256: string;
  readonly channel: DropsStoreChannel;
  readonly requestedAt: string;
  readonly manualApprovalRequired: true;
}

export interface DropsStoreVerificationSummary {
  readonly featureId: string;
  readonly version: string;
  readonly releaseSequence: number;
  readonly keyId: string;
  readonly packageSha256: string;
}

export interface DropsStoreTrustBasis {
  readonly storeIsOfficialConsulted: false;
  readonly signer: "core-policy-and-core-verifier";
  readonly integrity: "core-policy-and-core-verifier";
  readonly compatibility: "core-policy-and-core-verifier";
  readonly permissions: "core-policy-and-core-verifier";
  readonly executability: "core-controlled-not-exercised-in-offline-harness";
}

export interface OfflineDropsContractResult {
  readonly state:
    | "manual-approval-pending"
    | "cancelled"
    | "rejected"
    | "verified-not-installed";
  readonly approvalStatus: "pending" | "cancelled" | "approved";
  readonly rejectionStage: "pre-handoff" | "core-verification" | null;
  readonly rejectionCode: string | null;
  readonly coreVerificationInvoked: boolean;
  readonly coreVerificationHandoffOccurred: boolean;
  readonly installHandoffOccurred: false;
  readonly installOccurred: false;
  readonly executionOccurred: false;
  readonly browseMetadata: DropsStoreBrowseMetadata | null;
  readonly installRequest: OfflineDropsInstallRequest | null;
  readonly verification: DropsStoreVerificationSummary | null;
  readonly trustBasis: DropsStoreTrustBasis;
  readonly trace: readonly string[];
}
