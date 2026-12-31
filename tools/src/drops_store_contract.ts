// SPDX-License-Identifier: MPL-2.0

import {
  FEATURE_PACKAGE_MAX_BYTES,
  FeaturePackageError,
  verifySignedFeaturePackage,
} from "../../browser-features/modules/modules/feature-host/package/FeaturePackageVerifier.ts";
import type { FeaturePackagePolicy } from "../../browser-features/modules/modules/feature-host/package/types.ts";
import type {
  DropsStoreBrowseMetadata,
  DropsStoreCatalog,
  DropsStoreCatalogEntry,
  DropsStoreChannel,
  DropsStoreFixtureManifest,
  DropsStoreInstallRequest,
  DropsStoreOfficialSigner,
  DropsStoreRevocationEntry,
  DropsStoreTrustBasis,
  OfflineDropsContractFixture,
  OfflineDropsContractResult,
  OfflineDropsInstallRequest,
} from "./drops_store_contract.types.ts";

const STORE_JSON_MAX_BYTES = 65_536;
const hashPattern = /^[a-f0-9]{64}$/;
const channels: readonly DropsStoreChannel[] = [
  "stable",
  "daylight",
  "starlight",
];

class DropsStoreContractError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "DropsStoreContractError";
  }
}

function fail(code: string): never {
  throw new DropsStoreContractError(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length &&
    actual.every((key, index) => key === expected[index]);
}

function boundedString(value: unknown, maximum = 256): value is string {
  return typeof value === "string" && value.length > 0 &&
    value.length <= maximum;
}

function hashString(value: unknown): value is string {
  return typeof value === "string" && hashPattern.test(value);
}

function dateString(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 &&
    !Number.isNaN(Date.parse(value));
}

function channel(value: unknown): value is DropsStoreChannel {
  return typeof value === "string" &&
    channels.includes(value as DropsStoreChannel);
}

function artifactFileName(value: unknown): value is string {
  return typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) &&
    !value.includes("..");
}

function stringArray(value: unknown, maximum: number): value is string[] {
  return Array.isArray(value) && value.length <= maximum &&
    value.every((item) => boundedString(item, 128));
}

function validateManifest(value: unknown): DropsStoreFixtureManifest {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      "testOnly",
      "purpose",
      "generatedAt",
      "productionEndpoints",
      "artifacts",
      "signer",
    ]) ||
    value.testOnly !== true ||
    !boundedString(value.purpose, 512) ||
    !dateString(value.generatedAt) ||
    !Array.isArray(value.productionEndpoints) ||
    value.productionEndpoints.length !== 0 ||
    !stringArray(value.artifacts, 16) ||
    !boundedString(value.signer, 128)
  ) fail("invalid-fixture-manifest");
  return value as unknown as DropsStoreFixtureManifest;
}

function validateCatalogEntry(value: unknown): DropsStoreCatalogEntry {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      "testOnly",
      "dropId",
      "title",
      "summary",
      "featureId",
      "version",
      "releaseSequence",
      "channel",
      "artifactFile",
      "artifactSha256",
      "sourceSha256",
      "signerKeyId",
      "isOfficial",
      "validFrom",
      "validUntil",
      "capabilities",
    ]) ||
    value.testOnly !== true ||
    !boundedString(value.dropId, 128) ||
    !boundedString(value.title, 128) ||
    !boundedString(value.summary, 512) ||
    !boundedString(value.featureId, 64) ||
    !boundedString(value.version, 64) ||
    typeof value.releaseSequence !== "number" ||
    !Number.isSafeInteger(value.releaseSequence) ||
    value.releaseSequence <= 0 ||
    !channel(value.channel) ||
    !artifactFileName(value.artifactFile) ||
    !hashString(value.artifactSha256) ||
    !hashString(value.sourceSha256) ||
    !boundedString(value.signerKeyId, 128) ||
    typeof value.isOfficial !== "boolean" ||
    !stringArray(value.capabilities, 16)
  ) fail("invalid-catalog-entry");
  if (
    !dateString(value.validFrom) ||
    !dateString(value.validUntil) ||
    !(Date.parse(value.validFrom) < Date.parse(value.validUntil))
  ) fail("invalid-validity");
  return value as unknown as DropsStoreCatalogEntry;
}

function validateCatalog(value: unknown): DropsStoreCatalog {
  if (
    !isRecord(value) || !hasExactKeys(value, ["testOnly", "entries"]) ||
    value.testOnly !== true || !Array.isArray(value.entries) ||
    value.entries.length === 0 || value.entries.length > 16
  ) fail("invalid-catalog");
  return {
    testOnly: true,
    entries: value.entries.map(validateCatalogEntry),
  };
}

function validateRevocations(value: unknown): DropsStoreRevocationEntry[] {
  if (
    !isRecord(value) || !hasExactKeys(value, ["testOnly", "revocations"]) ||
    value.testOnly !== true || !Array.isArray(value.revocations) ||
    value.revocations.length > 64
  ) fail("invalid-revocation-list");
  return value.revocations.map((entry) => {
    if (
      !isRecord(entry) ||
      !hasExactKeys(entry, [
        "testOnly",
        "dropId",
        "artifactSha256",
        "revokedAt",
        "reason",
      ]) ||
      entry.testOnly !== true ||
      !boundedString(entry.dropId, 128) ||
      !hashString(entry.artifactSha256) ||
      !dateString(entry.revokedAt) ||
      !boundedString(entry.reason, 256)
    ) fail("invalid-revocation-list");
    return entry as unknown as DropsStoreRevocationEntry;
  });
}

function validateInstallRequest(value: unknown): DropsStoreInstallRequest {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      "testOnly",
      "requestId",
      "action",
      "dropId",
      "artifactSha256",
      "channel",
      "requestedAt",
    ]) ||
    value.testOnly !== true ||
    !boundedString(value.requestId, 128) ||
    value.action !== "install" ||
    !boundedString(value.dropId, 128) ||
    !hashString(value.artifactSha256) ||
    !channel(value.channel) ||
    !dateString(value.requestedAt)
  ) fail("invalid-install-request");
  return value as unknown as DropsStoreInstallRequest;
}

function validateOfficialSigner(value: unknown): DropsStoreOfficialSigner {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["testOnly", "keyId", "publicKey"]) ||
    value.testOnly !== true ||
    !boundedString(value.keyId, 128) ||
    typeof value.publicKey !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(value.publicKey)
  ) fail("invalid-signer-fixture");
  return value as unknown as DropsStoreOfficialSigner;
}

async function readJson(root: URL, name: string): Promise<unknown> {
  const bytes = await Deno.readFile(new URL(name, root));
  if (bytes.length > STORE_JSON_MAX_BYTES) fail("invalid-fixture");
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    fail("invalid-fixture");
  }
}

export async function loadOfflineDropsContractFixture(
  root: URL,
): Promise<OfflineDropsContractFixture> {
  const [
    manifestValue,
    catalogValue,
    revocationsValue,
    installRequestValue,
    corePolicyValue,
    officialSignerValue,
  ] = await Promise.all([
    readJson(root, "fixture-manifest.json"),
    readJson(root, "catalog.json"),
    readJson(root, "revocations.json"),
    readJson(root, "install-request.json"),
    readJson(root, "core-policy.json"),
    readJson(root, "official-test-signer-public-key.json"),
  ]);
  const manifest = validateManifest(manifestValue);
  const catalog = validateCatalog(catalogValue);
  const revocations = validateRevocations(revocationsValue);
  const installRequest = validateInstallRequest(installRequestValue);
  const officialSigner = validateOfficialSigner(officialSignerValue);
  if (
    !isRecord(corePolicyValue) ||
    !hasExactKeys(corePolicyValue, ["testOnly", "policy"]) ||
    corePolicyValue.testOnly !== true ||
    !isRecord(corePolicyValue.policy)
  ) fail("invalid-core-policy-fixture");
  const artifacts: Record<string, Uint8Array> = Object.create(null);
  for (const entry of catalog.entries) {
    if (artifacts[entry.artifactFile]) continue;
    const bytes = await Deno.readFile(new URL(entry.artifactFile, root));
    if (bytes.length === 0 || bytes.length > FEATURE_PACKAGE_MAX_BYTES) {
      fail("invalid-artifact-fixture");
    }
    artifacts[entry.artifactFile] = bytes;
  }
  return {
    manifest,
    catalog,
    revocations,
    installRequest,
    corePolicy: corePolicyValue.policy as unknown as FeaturePackagePolicy,
    officialSigner,
    artifacts,
  };
}

function trustBasis(): DropsStoreTrustBasis {
  return Object.freeze({
    storeIsOfficialConsulted: false,
    signer: "core-policy-and-core-verifier",
    integrity: "core-policy-and-core-verifier",
    compatibility: "core-policy-and-core-verifier",
    permissions: "core-policy-and-core-verifier",
    executability: "core-controlled-not-exercised-in-offline-harness",
  });
}

function browseMetadata(
  entry: DropsStoreCatalogEntry,
): DropsStoreBrowseMetadata {
  return Object.freeze({
    dropId: entry.dropId,
    title: entry.title,
    summary: entry.summary,
    featureId: entry.featureId,
    version: entry.version,
    releaseSequence: entry.releaseSequence,
    channel: entry.channel,
    capabilities: Object.freeze([...entry.capabilities]),
    isOfficial: entry.isOfficial,
  });
}

function internalInstallRequest(
  request: DropsStoreInstallRequest,
): OfflineDropsInstallRequest {
  return Object.freeze({
    requestId: request.requestId,
    action: "install",
    dropId: request.dropId,
    artifactSha256: request.artifactSha256,
    channel: request.channel,
    requestedAt: request.requestedAt,
    manualApprovalRequired: true,
  });
}

function makeResult(input: {
  readonly state: OfflineDropsContractResult["state"];
  readonly approvalStatus: OfflineDropsContractResult["approvalStatus"];
  readonly rejectionStage?: OfflineDropsContractResult["rejectionStage"];
  readonly rejectionCode?: string | null;
  readonly coreVerificationInvoked?: boolean;
  readonly browseMetadata: DropsStoreBrowseMetadata | null;
  readonly installRequest: OfflineDropsInstallRequest | null;
  readonly verification?: OfflineDropsContractResult["verification"];
  readonly trace: readonly string[];
}): OfflineDropsContractResult {
  const coreVerificationInvoked = input.coreVerificationInvoked ?? false;
  return Object.freeze({
    state: input.state,
    approvalStatus: input.approvalStatus,
    rejectionStage: input.rejectionStage ?? null,
    rejectionCode: input.rejectionCode ?? null,
    coreVerificationInvoked,
    coreVerificationHandoffOccurred: coreVerificationInvoked,
    installHandoffOccurred: false,
    installOccurred: false,
    executionOccurred: false,
    browseMetadata: input.browseMetadata,
    installRequest: input.installRequest,
    verification: input.verification ?? null,
    trustBasis: trustBasis(),
    trace: Object.freeze([...input.trace]),
  });
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", buffer)),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

function validationFailure(
  error: unknown,
  trace: string[],
): OfflineDropsContractResult {
  return makeResult({
    state: "rejected",
    approvalStatus: "pending",
    rejectionStage: "pre-handoff",
    rejectionCode: error instanceof DropsStoreContractError
      ? error.code
      : "invalid-fixture",
    browseMetadata: null,
    installRequest: null,
    trace: [...trace, "fixture-input-rejected"],
  });
}

export async function evaluateOfflineDropsContract(
  fixture: OfflineDropsContractFixture,
  options: {
    readonly approval: "pending" | "approve" | "cancel";
    readonly now: string;
    readonly targetChannel: DropsStoreChannel;
  },
): Promise<OfflineDropsContractResult> {
  const trace: string[] = [];
  let catalog: DropsStoreCatalog;
  let revocations: DropsStoreRevocationEntry[];
  let request: DropsStoreInstallRequest;
  try {
    catalog = validateCatalog(fixture.catalog);
    revocations = validateRevocations({
      testOnly: true,
      revocations: fixture.revocations,
    });
    request = validateInstallRequest(fixture.installRequest);
    if (!channel(options.targetChannel) || !dateString(options.now)) {
      fail("invalid-evaluation-input");
    }
    trace.push("fixture-input-validated");
  } catch (error) {
    return validationFailure(error, trace);
  }

  const entry = catalog.entries.find((candidate) =>
    candidate.dropId === request.dropId
  );
  if (!entry) {
    return makeResult({
      state: "rejected",
      approvalStatus: "pending",
      rejectionStage: "pre-handoff",
      rejectionCode: "drop-not-found",
      browseMetadata: null,
      installRequest: null,
      trace: [...trace, "pre-handoff-gate-rejected"],
    });
  }
  trace.push("catalog-entry-selected");
  const browse = browseMetadata(entry);
  trace.push("browse-metadata-projected");
  const installRequest = internalInstallRequest(request);
  trace.push("install-request-created");

  const rejectPreHandoff = (code: string): OfflineDropsContractResult =>
    makeResult({
      state: "rejected",
      approvalStatus: "pending",
      rejectionStage: "pre-handoff",
      rejectionCode: code,
      browseMetadata: browse,
      installRequest,
      trace: [...trace, "pre-handoff-gate-rejected"],
    });

  if (
    request.channel !== entry.channel ||
    options.targetChannel !== entry.channel
  ) return rejectPreHandoff("channel-mismatch");
  const now = Date.parse(options.now);
  if (now < Date.parse(entry.validFrom)) {
    return rejectPreHandoff("drop-not-yet-valid");
  }
  if (now >= Date.parse(entry.validUntil)) {
    return rejectPreHandoff("drop-expired");
  }
  if (
    revocations.some((revocation) =>
      revocation.dropId === entry.dropId ||
      revocation.artifactSha256 === entry.artifactSha256
    )
  ) return rejectPreHandoff("drop-revoked");
  const artifactBytes = fixture.artifacts[entry.artifactFile];
  if (!(artifactBytes instanceof Uint8Array)) {
    return rejectPreHandoff("artifact-digest-mismatch");
  }
  const artifactSha256 = await sha256Hex(artifactBytes);
  if (
    artifactSha256 !== entry.artifactSha256 ||
    artifactSha256 !== request.artifactSha256
  ) return rejectPreHandoff("artifact-digest-mismatch");

  trace.push("pre-handoff-gate-passed", "manual-approval-pending");
  if (options.approval === "pending") {
    return makeResult({
      state: "manual-approval-pending",
      approvalStatus: "pending",
      browseMetadata: browse,
      installRequest,
      trace,
    });
  }
  if (options.approval === "cancel") {
    trace.push("manual-approval-cancelled");
    return makeResult({
      state: "cancelled",
      approvalStatus: "cancelled",
      browseMetadata: browse,
      installRequest,
      trace,
    });
  }

  trace.push("manual-approval-approved", "core-verification-started");
  try {
    const verified = await verifySignedFeaturePackage(
      artifactBytes,
      fixture.corePolicy,
    );
    trace.push("core-verification-succeeded");
    return makeResult({
      state: "verified-not-installed",
      approvalStatus: "approved",
      coreVerificationInvoked: true,
      browseMetadata: browse,
      installRequest,
      verification: Object.freeze({
        featureId: verified.manifest.featureId,
        version: verified.manifest.version,
        releaseSequence: verified.manifest.releaseSequence,
        keyId: verified.keyId,
        packageSha256: verified.packageSha256,
      }),
      trace,
    });
  } catch (error) {
    trace.push("core-verification-rejected");
    return makeResult({
      state: "rejected",
      approvalStatus: "approved",
      rejectionStage: "core-verification",
      rejectionCode: error instanceof FeaturePackageError
        ? error.code
        : "core-verification-failed",
      coreVerificationInvoked: true,
      browseMetadata: browse,
      installRequest,
      trace,
    });
  }
}
