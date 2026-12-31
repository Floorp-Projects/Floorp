// SPDX-License-Identifier: MPL-2.0

import { verifySignedFeaturePackage } from "../../browser-features/modules/modules/feature-host/package/FeaturePackageVerifier.ts";
import type { VerifiedFeaturePackage } from "../../browser-features/modules/modules/feature-host/package/types.ts";
import type {
  DropsStoreApprovalDecision,
  DropsStoreBrowseMetadata,
  DropsStoreCatalogEntry,
  DropsStoreChannel,
  DropsStoreCoreDecisionArtifactEvidence,
  DropsStoreInstallRequest,
  DropsStoreManualApproval,
  DropsStoreRequestAction,
  DropsStoreTrustBasis,
  OfflineDropsApprovalOffer,
  OfflineDropsContractFixture,
  OfflineDropsContractResult,
  OfflineDropsInstallRequestRecord,
  OfflineDropsLifecycleHookName,
  OfflineDropsLifecycleState,
  OfflineDropsLifecycleStateInput,
  OfflineDropsMeasurementRecorder,
  OfflineDropsMeasurements,
  OfflineDropsRejectionStage,
  PrepareOfflineDropsOptions,
  ResolveOfflineDropsApprovalOptions,
} from "./drops_store_contract.types.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const sha256Pattern = /^[0-9a-f]{64}$/;
const safeFixtureFilePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const keyIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const versionPattern = /^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$/;
const capabilityPattern = /^[a-z][a-z0-9-]{0,63}$/;
const requestIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const canonicalUtcDatePattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const channels: readonly DropsStoreChannel[] = ["starlight", "daylight"];
const requestActions: readonly DropsStoreRequestAction[] = [
  "install",
  "update",
  "enable",
  "disable",
  "delete",
  "restore",
];
const lifecycleStates: readonly OfflineDropsLifecycleState[] = [
  "not-installed",
  "installed-enabled",
  "installed-disabled",
  "deleted",
];
const approvalKeys = [
  "artifactSha256",
  "decision",
  "expiresAt",
  "manifestFingerprint",
  "offerId",
  "requestId",
] as const;

class DropsStoreContractError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "DropsStoreContractError";
  }
}

function validationError(
  code: string,
  detail: string,
): DropsStoreContractError {
  return new DropsStoreContractError(code, detail);
}

function inconsistentFixture(detail: string): DropsStoreContractError {
  return validationError("inconsistent-fixture", detail);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && sha256Pattern.test(value);
}

function isCanonicalUtcDate(value: unknown): value is string {
  if (typeof value !== "string" || !canonicalUtcDatePattern.test(value)) {
    return false;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function requireCanonicalUtcDate(value: unknown, label: string): string {
  if (!isCanonicalUtcDate(value)) {
    throw validationError(
      "invalid-date",
      `${label} must be a canonical UTC ISO date-time with milliseconds.`,
    );
  }
  return value;
}

function requireString(
  value: unknown,
  label: string,
  pattern?: RegExp,
): string {
  if (
    typeof value !== "string" || value.length === 0 ||
    (pattern !== undefined && !pattern.test(value))
  ) {
    throw validationError("invalid-fixture", `${label} is invalid.`);
  }
  return value;
}

function requireFixtureFile(value: unknown, label: string): string {
  return requireString(value, label, safeFixtureFilePattern);
}

function requireSha256(value: unknown, label: string): string {
  if (!isSha256(value)) {
    throw validationError(
      "invalid-fixture",
      `${label} must be a SHA-256 hex digest.`,
    );
  }
  return value;
}

function requireStringArray(
  value: unknown,
  label: string,
  pattern?: RegExp,
): readonly string[] {
  if (!Array.isArray(value) || value.length > 64) {
    throw validationError(
      "invalid-fixture",
      `${label} must be a bounded string array.`,
    );
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const checked = requireString(item, label, pattern);
    if (seen.has(checked)) {
      throw validationError(
        "invalid-fixture",
        `${label} contains a duplicate.`,
      );
    }
    seen.add(checked);
    result.push(checked);
  }
  return result;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", buffer)),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

function sameSortedStrings(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return JSON.stringify([...left].sort()) ===
    JSON.stringify([...right].sort());
}

function sameOrderedStrings(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function fixtureFileUrl(root: URL, fileName: string): URL {
  return new URL(encodeURIComponent(fileName), root);
}

async function readJsonFile(root: URL, fileName: string): Promise<unknown> {
  try {
    return JSON.parse(await Deno.readTextFile(fixtureFileUrl(root, fileName)));
  } catch {
    throw validationError(
      "invalid-fixture",
      `${fileName} is missing or is not valid JSON.`,
    );
  }
}

function validateCatalogEntry(
  value: unknown,
): asserts value is DropsStoreCatalogEntry {
  if (!isRecord(value) || value.testOnly !== true) {
    throw validationError("invalid-fixture", "catalog entry is invalid.");
  }
  requireString(value.dropId, "catalog dropId", requestIdPattern);
  requireString(value.title, "catalog title");
  requireString(value.summary, "catalog summary");
  requireString(value.featureId, "catalog featureId", /^[a-z][a-z0-9-]{0,63}$/);
  requireString(value.version, "catalog version", versionPattern);
  if (
    !Number.isSafeInteger(value.releaseSequence) ||
    (value.releaseSequence as number) < 1
  ) {
    throw validationError(
      "invalid-fixture",
      "catalog releaseSequence is invalid.",
    );
  }
  if (!channels.includes(value.channel as DropsStoreChannel)) {
    throw validationError("invalid-fixture", "catalog channel is invalid.");
  }
  requireFixtureFile(value.artifactFile, "catalog artifactFile");
  requireFixtureFile(value.sourceFile, "catalog sourceFile");
  requireSha256(value.artifactSha256, "catalog artifactSha256");
  requireSha256(value.sourceSha256, "catalog sourceSha256");
  requireString(value.signerKeyId, "catalog signerKeyId", keyIdPattern);
  if (typeof value.isOfficial !== "boolean") {
    throw validationError("invalid-fixture", "catalog isOfficial is invalid.");
  }
  requireStringArray(
    value.capabilities,
    "catalog capabilities",
    capabilityPattern,
  );
}

function validateCatalog(fixture: OfflineDropsContractFixture): void {
  const catalog = fixture.catalog as unknown;
  if (
    !isRecord(catalog) || catalog.testOnly !== true ||
    !Array.isArray(catalog.entries)
  ) {
    throw validationError("invalid-fixture", "catalog is invalid.");
  }
  if (catalog.entries.length === 0 || catalog.entries.length > 100) {
    throw validationError("invalid-fixture", "catalog entry count is invalid.");
  }
  const artifactHashes = new Set<string>();
  const artifactFiles = new Set<string>();
  const versionIdentities = new Set<string>();
  for (const entryValue of catalog.entries) {
    validateCatalogEntry(entryValue);
    const entry = entryValue as DropsStoreCatalogEntry;
    if (artifactHashes.has(entry.artifactSha256)) {
      throw validationError(
        "duplicate-catalog-artifact",
        "artifactSha256 must uniquely identify a catalog artifact.",
      );
    }
    artifactHashes.add(entry.artifactSha256);
    if (artifactFiles.has(entry.artifactFile)) {
      throw validationError(
        "duplicate-catalog-artifact-file",
        "artifactFile must be unique in the catalog.",
      );
    }
    artifactFiles.add(entry.artifactFile);
    const versionIdentity = JSON.stringify([
      entry.dropId,
      entry.version,
      entry.releaseSequence,
    ]);
    if (versionIdentities.has(versionIdentity)) {
      throw validationError(
        "duplicate-catalog-version",
        "the same drop/version/releaseSequence catalog tuple is ambiguous.",
      );
    }
    versionIdentities.add(versionIdentity);
  }
}

function validateCorePolicyShape(fixture: OfflineDropsContractFixture): void {
  const policy = fixture.corePolicy as unknown;
  if (
    !isRecord(policy) || typeof policy.featureId !== "string" ||
    !Number.isSafeInteger(policy.hostSchema) ||
    typeof policy.hostBuildId !== "string" ||
    typeof policy.runtimeBuildId !== "string" ||
    !Array.isArray(policy.allowedCapabilities) ||
    !Number.isSafeInteger(policy.minimumReleaseSequence) ||
    !Array.isArray(policy.trustedKeys)
  ) {
    throw validationError("invalid-fixture", "Core package policy is invalid.");
  }
}

function validateCoreDecisionPolicy(
  fixture: OfflineDropsContractFixture,
): void {
  const policy = fixture.coreDecisionPolicy as unknown;
  if (
    !isRecord(policy) || policy.testOnly !== true ||
    policy.decisionPolicyId !== "test-only-offline-core-decision-policy-v2" ||
    policy.evidenceKind !== "test-only-offline-evidence" ||
    policy.productionSignedEvidence !== "unspecified" ||
    !Array.isArray(policy.artifacts) || !Array.isArray(policy.revocations)
  ) {
    throw validationError(
      "invalid-fixture",
      "Core decision policy is invalid.",
    );
  }
  const seenArtifacts = new Set<string>();
  for (const artifactValue of policy.artifacts) {
    if (!isRecord(artifactValue)) {
      throw validationError(
        "invalid-fixture",
        "Core artifact evidence is invalid.",
      );
    }
    const artifactSha256 = requireSha256(
      artifactValue.artifactSha256,
      "Core evidence artifactSha256",
    );
    if (seenArtifacts.has(artifactSha256)) {
      throw validationError(
        "inconsistent-fixture",
        "Core artifact evidence contains a duplicate artifact.",
      );
    }
    seenArtifacts.add(artifactSha256);
    if (!channels.includes(artifactValue.channel as DropsStoreChannel)) {
      throw validationError(
        "invalid-fixture",
        "Core evidence channel is invalid.",
      );
    }
    const validFrom = requireCanonicalUtcDate(
      artifactValue.validFrom,
      "Core evidence validFrom",
    );
    const validUntil = requireCanonicalUtcDate(
      artifactValue.validUntil,
      "Core evidence validUntil",
    );
    if (Date.parse(validUntil) <= Date.parse(validFrom)) {
      throw validationError(
        "invalid-validity",
        "Core evidence validity range is empty or inverted.",
      );
    }
  }
  if (policy.artifacts.length === 0) {
    throw validationError(
      "invalid-fixture",
      "Core artifact evidence is empty.",
    );
  }
  for (const revocationValue of policy.revocations) {
    if (!isRecord(revocationValue) || revocationValue.testOnly !== true) {
      throw validationError(
        "invalid-fixture",
        "Core revocation evidence is invalid.",
      );
    }
    requireCanonicalUtcDate(
      revocationValue.effectiveAt,
      "revocation effectiveAt",
    );
    requireString(
      revocationValue.dropId,
      "revocation dropId",
      requestIdPattern,
    );
    requireString(revocationValue.reason, "revocation reason");
    if (revocationValue.scope === "artifact") {
      requireSha256(
        revocationValue.artifactSha256,
        "artifact revocation artifactSha256",
      );
    } else if (revocationValue.scope === "drop") {
      if (revocationValue.artifactSha256 !== null) {
        throw validationError(
          "invalid-fixture",
          "drop-scope revocation must not name one artifact.",
        );
      }
    } else {
      throw validationError("invalid-fixture", "revocation scope is invalid.");
    }
  }
}

function validateFixtureShape(fixture: OfflineDropsContractFixture): void {
  if (!isRecord(fixture)) {
    throw validationError("invalid-fixture", "fixture root is invalid.");
  }
  validateCatalog(fixture);
  validateCorePolicyShape(fixture);
  validateCoreDecisionPolicy(fixture);
  const signer = fixture.officialSigner as unknown;
  if (
    !isRecord(signer) || signer.testOnly !== true ||
    signer.algorithm !== "Ed25519"
  ) {
    throw validationError(
      "invalid-fixture",
      "official signer fixture is invalid.",
    );
  }
  requireString(signer.keyId, "official signer keyId", keyIdPattern);
  requireString(signer.publicKey, "official signer publicKey");
  const manifest = fixture.manifest as unknown;
  if (
    !isRecord(manifest) || manifest.testOnly !== true ||
    typeof manifest.purpose !== "string" || manifest.purpose.length === 0 ||
    typeof manifest.signer !== "string" ||
    !Array.isArray(manifest.productionEndpoints) ||
    manifest.productionEndpoints.length !== 0
  ) {
    throw validationError("invalid-fixture", "fixture manifest is invalid.");
  }
  requireCanonicalUtcDate(manifest.generatedAt, "fixture generatedAt");
  requireStringArray(
    manifest.artifacts,
    "fixture artifact names",
    safeFixtureFilePattern,
  );
  const request = fixture.installRequest as unknown;
  if (!isRecord(request) || request.testOnly !== true) {
    throw validationError(
      "invalid-fixture",
      "install request fixture is invalid.",
    );
  }
  requireString(request.requestId, "requestId", requestIdPattern);
  if (!requestActions.includes(request.action as DropsStoreRequestAction)) {
    throw validationError("invalid-fixture", "request action is invalid.");
  }
  requireString(request.dropId, "request dropId", requestIdPattern);
  if (!channels.includes(request.channel as DropsStoreChannel)) {
    throw validationError("invalid-fixture", "request channel is invalid.");
  }
  requireCanonicalUtcDate(request.requestedAt, "request requestedAt");
  const packageAction = request.action === "install" ||
    request.action === "update";
  if (packageAction) {
    requireSha256(request.artifactSha256, "request artifactSha256");
  } else if (request.artifactSha256 !== null) {
    throw validationError(
      "invalid-install-request",
      "non-package lifecycle requests must not name an artifact.",
    );
  }
  if (!isRecord(fixture.artifacts) || !isRecord(fixture.sources)) {
    throw validationError(
      "invalid-fixture",
      "fixture artifact/source maps are invalid.",
    );
  }
  for (const [name, bytes] of Object.entries(fixture.artifacts)) {
    requireFixtureFile(name, "artifact map key");
    if (!(bytes instanceof Uint8Array)) {
      throw validationError(
        "invalid-fixture",
        `artifact ${name} is not bytes.`,
      );
    }
  }
  for (const [name, bytes] of Object.entries(fixture.sources)) {
    requireFixtureFile(name, "source map key");
    if (!(bytes instanceof Uint8Array)) {
      throw validationError("invalid-fixture", `source ${name} is not bytes.`);
    }
  }
}

export async function validateOfflineDropsFixtureConsistency(
  fixture: OfflineDropsContractFixture,
): Promise<void> {
  validateFixtureShape(fixture);
  const entries = fixture.catalog.entries;
  const catalogArtifactFiles = entries.map((entry) => entry.artifactFile);
  const catalogSourceFiles = entries.map((entry) => entry.sourceFile);
  if (!sameSortedStrings(fixture.manifest.artifacts, catalogArtifactFiles)) {
    throw inconsistentFixture(
      "fixture-manifest artifact names do not exactly match catalog artifact files.",
    );
  }
  if (
    !sameSortedStrings(Object.keys(fixture.artifacts), catalogArtifactFiles)
  ) {
    throw inconsistentFixture(
      "artifact map keys do not match catalog artifact files.",
    );
  }
  if (!sameSortedStrings(Object.keys(fixture.sources), catalogSourceFiles)) {
    throw inconsistentFixture(
      "source map keys do not match catalog source files.",
    );
  }
  if (fixture.manifest.signer !== fixture.officialSigner.keyId) {
    throw inconsistentFixture(
      "fixture manifest signer does not match the official signer fixture.",
    );
  }
  const trustedKey = fixture.corePolicy.trustedKeys.find((key) =>
    key.keyId === fixture.officialSigner.keyId
  );
  if (
    !trustedKey || trustedKey.publicKey !== fixture.officialSigner.publicKey
  ) {
    throw inconsistentFixture(
      "official signer public key does not match the Core trusted test key.",
    );
  }
  const decisionArtifacts = new Map(
    fixture.coreDecisionPolicy.artifacts.map((artifact) => [
      artifact.artifactSha256,
      artifact,
    ]),
  );
  const catalogDropIds = new Set(entries.map((entry) => entry.dropId));
  const catalogArtifactHashes = new Set(
    entries.map((entry) => entry.artifactSha256),
  );
  for (const entry of entries) {
    if (entry.signerKeyId !== fixture.officialSigner.keyId) {
      throw inconsistentFixture(
        `catalog signer for ${entry.artifactFile} does not match official signer.`,
      );
    }
    const artifactBytes = fixture.artifacts[entry.artifactFile];
    const sourceBytes = fixture.sources[entry.sourceFile];
    if (!artifactBytes || !sourceBytes) {
      throw inconsistentFixture(
        `artifact/source bytes for ${entry.artifactFile} are missing.`,
      );
    }
    if (await sha256Hex(artifactBytes) !== entry.artifactSha256) {
      throw inconsistentFixture(
        `artifact digest for ${entry.artifactFile} does not match catalog.`,
      );
    }
    if (await sha256Hex(sourceBytes) !== entry.sourceSha256) {
      throw inconsistentFixture(
        `standalone source digest for ${entry.sourceFile} does not match catalog.`,
      );
    }
    let envelope: {
      keyId?: unknown;
      manifest?: {
        featureId?: unknown;
        version?: unknown;
        releaseSequence?: unknown;
        sourceSha256?: unknown;
        compatibility?: { capabilities?: unknown };
      };
      source?: unknown;
    };
    try {
      envelope = JSON.parse(decoder.decode(artifactBytes)) as typeof envelope;
    } catch {
      throw inconsistentFixture(
        `signed artifact ${entry.artifactFile} is not parseable JSON.`,
      );
    }
    if (envelope.keyId !== entry.signerKeyId) {
      throw inconsistentFixture(
        `signed artifact keyId for ${entry.artifactFile} does not match catalog.`,
      );
    }
    if (envelope.source !== decoder.decode(sourceBytes)) {
      throw inconsistentFixture(
        `standalone source for ${entry.sourceFile} does not match embedded signed source.`,
      );
    }
    const manifest = envelope.manifest;
    if (!manifest) {
      throw inconsistentFixture(
        `signed artifact ${entry.artifactFile} has no manifest.`,
      );
    }
    if (manifest.sourceSha256 !== entry.sourceSha256) {
      throw inconsistentFixture(
        `signed manifest source digest for ${entry.artifactFile} does not match catalog.`,
      );
    }
    if (
      manifest.featureId !== entry.featureId ||
      manifest.version !== entry.version ||
      manifest.releaseSequence !== entry.releaseSequence ||
      !sameOrderedStrings(
        Array.isArray(manifest.compatibility?.capabilities)
          ? manifest.compatibility.capabilities as string[]
          : [],
        [...entry.capabilities],
      )
    ) {
      throw inconsistentFixture(
        `catalog metadata for ${entry.artifactFile} does not match the signed manifest.`,
      );
    }
    const decisionArtifact = decisionArtifacts.get(entry.artifactSha256);
    if (!decisionArtifact || decisionArtifact.channel !== entry.channel) {
      throw inconsistentFixture(
        `Core decision evidence for ${entry.artifactFile} is missing or inconsistent.`,
      );
    }
  }
  for (const revocation of fixture.coreDecisionPolicy.revocations) {
    if (!catalogDropIds.has(revocation.dropId)) {
      throw inconsistentFixture(
        "revocation evidence references an unknown dropId.",
      );
    }
    if (
      revocation.scope === "artifact" &&
      !catalogArtifactHashes.has(revocation.artifactSha256 ?? "")
    ) {
      throw inconsistentFixture(
        "artifact revocation references an unknown artifactSha256.",
      );
    }
  }
}

export async function loadOfflineDropsContractFixture(
  root: URL,
): Promise<OfflineDropsContractFixture> {
  const catalog = await readJsonFile(root, "catalog.json");
  const corePolicyFile = await readJsonFile(root, "core-policy.json");
  if (
    !isRecord(corePolicyFile) || corePolicyFile.testOnly !== true ||
    !isRecord(corePolicyFile.policy)
  ) {
    throw validationError(
      "invalid-fixture",
      "core-policy.json must be an explicit test-only wrapper around the verifier policy.",
    );
  }
  const corePolicy = corePolicyFile.policy;
  const coreDecisionPolicy = await readJsonFile(
    root,
    "core-decision-policy.json",
  );
  const officialSigner = await readJsonFile(
    root,
    "official-test-signer-public-key.json",
  );
  const manifest = await readJsonFile(root, "fixture-manifest.json");
  const installRequest = await readJsonFile(root, "install-request.json");
  const artifactNames = isRecord(manifest) && Array.isArray(manifest.artifacts)
    ? manifest.artifacts.filter((name): name is string =>
      typeof name === "string"
    )
    : [];
  const sourceNames = isRecord(catalog) && Array.isArray(catalog.entries)
    ? catalog.entries.flatMap((entry) =>
      isRecord(entry) && typeof entry.sourceFile === "string"
        ? [entry.sourceFile]
        : []
    )
    : [];
  const artifacts: Record<string, Uint8Array> = {};
  for (const name of artifactNames) {
    artifacts[name] = await Deno.readFile(fixtureFileUrl(root, name));
  }
  const sources: Record<string, Uint8Array> = {};
  for (const name of new Set(sourceNames)) {
    sources[name] = await Deno.readFile(fixtureFileUrl(root, name));
  }
  const fixture = {
    catalog,
    corePolicy,
    coreDecisionPolicy,
    officialSigner,
    manifest,
    installRequest,
    artifacts,
    sources,
  } as unknown as OfflineDropsContractFixture;
  await validateOfflineDropsFixtureConsistency(fixture);
  return fixture;
}

export function createOfflineDropsMeasurementRecorder(): OfflineDropsMeasurementRecorder {
  const forbiddenHookCalls = {
    install: 0,
    update: 0,
    enable: 0,
    disable: 0,
    delete: 0,
    restore: 0,
  };
  const hook = (name: OfflineDropsLifecycleHookName) => () => {
    forbiddenHookCalls[name] += 1;
  };
  return {
    coreVerificationInvocations: 0,
    forbiddenHookCalls,
    hooks: {
      install: hook("install"),
      update: hook("update"),
      enable: hook("enable"),
      disable: hook("disable"),
      delete: hook("delete"),
      restore: hook("restore"),
    },
  };
}

function measure(
  recorder: OfflineDropsMeasurementRecorder,
): OfflineDropsMeasurements {
  return {
    coreVerificationInvocations: recorder.coreVerificationInvocations,
    forbiddenHookCalls: { ...recorder.forbiddenHookCalls },
    executionCanaryObserved:
      (globalThis as Record<string, unknown>).__floorpDropsContractExecuted ===
        true,
  };
}

function trustBasis(): DropsStoreTrustBasis {
  return {
    boundary: "offline-harness-model-not-production-core",
    storeIsOfficialConsulted: false,
    signer: "existing-feature-package-verifier",
    integrity:
      "existing-feature-package-verifier-plus-core-decision-digest-binding",
    compatibility: "existing-feature-package-verifier",
    permissions: "existing-feature-package-verifier-core-policy",
    executability: "not-assessed-offline-no-execution",
    revocation: "offline-harness-core-decision-boundary-test-only",
    channel: "offline-harness-core-decision-boundary-test-only",
    validity: "offline-harness-core-decision-boundary-test-only",
    signedDistributionEvidence: "unspecified-test-only-offline-evidence",
    independentLedgerCreated: false,
  };
}

function resultWith(values: {
  readonly state: OfflineDropsContractResult["state"];
  readonly approvalStatus: OfflineDropsContractResult["approvalStatus"];
  readonly rejectionStage: OfflineDropsRejectionStage;
  readonly rejectionCode: string | null;
  readonly browseMetadata: DropsStoreBrowseMetadata | null;
  readonly installRequest: OfflineDropsInstallRequestRecord | null;
  readonly approvalOffer: OfflineDropsApprovalOffer | null;
  readonly lifecycleTransition:
    OfflineDropsContractResult["lifecycleTransition"];
  readonly recorder: OfflineDropsMeasurementRecorder;
  readonly trace: readonly string[];
}): OfflineDropsContractResult {
  return {
    state: values.state,
    approvalStatus: values.approvalStatus,
    rejectionStage: values.rejectionStage,
    rejectionCode: values.rejectionCode,
    browseMetadata: values.browseMetadata,
    installRequest: values.installRequest,
    approvalOffer: values.approvalOffer,
    lifecycleTransition: values.lifecycleTransition,
    measurements: measure(values.recorder),
    trustBasis: trustBasis(),
    trace: Object.freeze([...values.trace]),
  };
}

function rejectionResult(
  stage: Exclude<OfflineDropsRejectionStage, null>,
  code: string,
  recorder: OfflineDropsMeasurementRecorder,
  trace: readonly string[],
  details: Partial<
    Pick<
      OfflineDropsContractResult,
      | "browseMetadata"
      | "installRequest"
      | "approvalOffer"
      | "lifecycleTransition"
    >
  > = {},
): OfflineDropsContractResult {
  return resultWith({
    state: "rejected",
    approvalStatus: stage === "approval-validation"
      ? "pending"
      : "not-requested",
    rejectionStage: stage,
    rejectionCode: code,
    browseMetadata: details.browseMetadata ?? null,
    installRequest: details.installRequest ?? null,
    approvalOffer: details.approvalOffer ?? null,
    lifecycleTransition: details.lifecycleTransition ?? null,
    recorder,
    trace: [...trace, `rejected:${stage}:${code}`],
  });
}

function validationRejection(
  error: unknown,
  recorder: OfflineDropsMeasurementRecorder,
): OfflineDropsContractResult {
  const code = error instanceof DropsStoreContractError
    ? error.code
    : "invalid-fixture";
  return rejectionResult("fixture-validation", code, recorder, [
    "fixture-input-validation-started",
  ]);
}

function validatePrepareOptions(options: PrepareOfflineDropsOptions): void {
  requireCanonicalUtcDate(options.now, "evaluation now");
  if (!channels.includes(options.targetChannel)) {
    throw validationError("invalid-fixture", "target channel is invalid.");
  }
}

function lifecycleStateOrDefault(
  input: OfflineDropsLifecycleStateInput | undefined,
): OfflineDropsLifecycleStateInput {
  if (input === undefined) {
    return { state: "not-installed" };
  }
  if (!isRecord(input) || !lifecycleStates.includes(input.state)) {
    throw validationError(
      "invalid-fixture",
      "lifecycle state input is invalid.",
    );
  }
  return input;
}

function lifecycleTarget(
  action: DropsStoreRequestAction,
  fromState: OfflineDropsLifecycleState,
): OfflineDropsLifecycleState | null {
  if (action === "install") {
    return fromState === "not-installed" ? "installed-enabled" : null;
  }
  if (action === "update") {
    return fromState === "installed-enabled" ||
        fromState === "installed-disabled"
      ? fromState
      : null;
  }
  if (action === "enable") {
    return fromState === "installed-disabled" ? "installed-enabled" : null;
  }
  if (action === "disable") {
    return fromState === "installed-enabled" ? "installed-disabled" : null;
  }
  if (action === "delete") {
    return fromState === "installed-enabled" ||
        fromState === "installed-disabled"
      ? "deleted"
      : null;
  }
  return fromState === "deleted" ? "installed-disabled" : null;
}

function projectBrowseMetadata(
  entry: DropsStoreCatalogEntry,
): DropsStoreBrowseMetadata {
  return {
    dropId: entry.dropId,
    title: entry.title,
    summary: entry.summary,
    featureId: entry.featureId,
    version: entry.version,
    releaseSequence: entry.releaseSequence,
    channel: entry.channel,
    artifactSha256: entry.artifactSha256,
    signerKeyId: entry.signerKeyId,
    isOfficial: entry.isOfficial,
    capabilities: Object.freeze([...entry.capabilities]),
  };
}

function requestRecord(
  input: DropsStoreInstallRequest,
  manualApprovalRequired: boolean,
): OfflineDropsInstallRequestRecord {
  return {
    requestId: input.requestId,
    action: input.action,
    dropId: input.dropId,
    artifactSha256: input.artifactSha256,
    channel: input.channel,
    requestedAt: input.requestedAt,
    manualApprovalRequired,
    testOnly: true,
  };
}

interface CoreDecisionSuccess {
  readonly verified: VerifiedFeaturePackage;
  readonly evidence: DropsStoreCoreDecisionArtifactEvidence;
}

type CoreDecisionOutcome =
  | { readonly ok: true; readonly value: CoreDecisionSuccess }
  | { readonly ok: false; readonly code: string };

async function runOfflineHarnessCoreDecision(input: {
  readonly fixture: OfflineDropsContractFixture;
  readonly entry: DropsStoreCatalogEntry;
  readonly request: OfflineDropsInstallRequestRecord;
  readonly artifactBytes: Uint8Array;
  readonly targetChannel: DropsStoreChannel;
  readonly now: string;
  readonly recorder: OfflineDropsMeasurementRecorder;
  readonly trace: string[];
}): Promise<CoreDecisionOutcome> {
  input.trace.push("offline-core-decision-started");
  input.recorder.coreVerificationInvocations += 1;
  let verified: VerifiedFeaturePackage;
  try {
    verified = await verifySignedFeaturePackage(
      input.artifactBytes,
      input.fixture.corePolicy,
    );
  } catch (error) {
    const code = error instanceof Error && "code" in error &&
        typeof error.code === "string"
      ? error.code
      : "invalid-envelope";
    return { ok: false, code };
  }
  input.trace.push("core-package-verification-succeeded");

  if (verified.packageSha256 !== input.request.artifactSha256) {
    return { ok: false, code: "artifact-digest-mismatch" };
  }
  input.trace.push("core-whole-package-digest-validated");

  const manifestCapabilities = verified.manifest.compatibility.capabilities;
  if (
    input.entry.featureId !== verified.manifest.featureId ||
    input.entry.version !== verified.manifest.version ||
    input.entry.releaseSequence !== verified.manifest.releaseSequence ||
    input.entry.signerKeyId !== verified.keyId ||
    !sameOrderedStrings([...input.entry.capabilities], [
      ...manifestCapabilities,
    ])
  ) {
    return { ok: false, code: "catalog-manifest-mismatch" };
  }
  input.trace.push("catalog-manifest-match-validated");

  const evidence = input.fixture.coreDecisionPolicy.artifacts.find((artifact) =>
    artifact.artifactSha256 === input.request.artifactSha256
  );
  if (!evidence) {
    return { ok: false, code: "core-decision-evidence-missing" };
  }
  input.trace.push("core-decision-evidence-matched");

  if (
    evidence.channel !== input.targetChannel ||
    evidence.channel !== input.request.channel ||
    input.entry.channel !== evidence.channel
  ) {
    return { ok: false, code: "channel-mismatch" };
  }
  input.trace.push("core-channel-validated");

  const nowTime = Date.parse(input.now);
  if (nowTime < Date.parse(evidence.validFrom)) {
    return { ok: false, code: "drop-not-yet-valid" };
  }
  if (nowTime >= Date.parse(evidence.validUntil)) {
    return { ok: false, code: "drop-expired" };
  }
  input.trace.push("core-validity-validated");

  let artifactRevoked = false;
  let dropRevoked = false;
  for (const revocation of input.fixture.coreDecisionPolicy.revocations) {
    if (Date.parse(revocation.effectiveAt) > nowTime) {
      continue;
    }
    if (
      revocation.scope === "artifact" &&
      revocation.artifactSha256 === input.request.artifactSha256
    ) {
      artifactRevoked = true;
    }
    if (
      revocation.scope === "drop" && revocation.dropId === input.request.dropId
    ) {
      dropRevoked = true;
    }
  }
  if (artifactRevoked) {
    return { ok: false, code: "artifact-revoked" };
  }
  if (dropRevoked) {
    return { ok: false, code: "drop-revoked" };
  }
  input.trace.push("core-revocation-validated");
  return { ok: true, value: { verified, evidence } };
}

async function approvalFingerprint(
  verified: VerifiedFeaturePackage,
  evidence: DropsStoreCoreDecisionArtifactEvidence,
): Promise<string> {
  const payload = {
    artifactSha256: verified.packageSha256,
    featureId: verified.manifest.featureId,
    version: verified.manifest.version,
    releaseSequence: verified.manifest.releaseSequence,
    capabilities: [...verified.manifest.compatibility.capabilities],
    signerKeyId: verified.keyId,
    channel: evidence.channel,
    revocationVerdict: "not-revoked",
    executabilityVerdict: "not-assessed-offline-no-execution",
  };
  return await sha256Hex(encoder.encode(JSON.stringify(payload)));
}

async function createApprovalOffer(input: {
  readonly request: OfflineDropsInstallRequestRecord;
  readonly verified: VerifiedFeaturePackage;
  readonly evidence: DropsStoreCoreDecisionArtifactEvidence;
  readonly now: string;
}): Promise<OfflineDropsApprovalOffer> {
  const fingerprint = await approvalFingerprint(input.verified, input.evidence);
  const expiresAtTime = Math.min(
    Date.parse(input.now) + 5 * 60_000,
    Date.parse(input.evidence.validUntil),
  );
  const expiresAt = new Date(expiresAtTime).toISOString();
  const offerDigest = await sha256Hex(encoder.encode(JSON.stringify({
    requestId: input.request.requestId,
    artifactSha256: input.verified.packageSha256,
    manifestFingerprint: fingerprint,
    expiresAt,
  })));
  return Object.freeze({
    offerId: `test-only-offer-${offerDigest.slice(0, 32)}`,
    requestId: input.request.requestId,
    action: input.request.action as "install" | "update",
    dropId: input.request.dropId,
    artifactSha256: input.verified.packageSha256,
    manifestFingerprint: fingerprint,
    featureId: input.verified.manifest.featureId,
    version: input.verified.manifest.version,
    releaseSequence: input.verified.manifest.releaseSequence,
    capabilities: Object.freeze([
      ...input.verified.manifest.compatibility.capabilities,
    ]),
    signerKeyId: input.verified.keyId,
    channel: input.evidence.channel,
    revocationVerdict: "not-revoked",
    validityVerdict: "currently-valid",
    executabilityVerdict: "not-assessed-offline-no-execution",
    createdAt: input.now,
    expiresAt,
  });
}

export function createOfflineDropsManualApproval(
  offer: OfflineDropsApprovalOffer,
  decision: DropsStoreApprovalDecision,
): DropsStoreManualApproval {
  return {
    decision,
    requestId: offer.requestId,
    artifactSha256: offer.artifactSha256,
    offerId: offer.offerId,
    manifestFingerprint: offer.manifestFingerprint,
    expiresAt: offer.expiresAt,
  };
}

export async function prepareOfflineDropsApprovalOffer(
  fixture: OfflineDropsContractFixture,
  options: PrepareOfflineDropsOptions,
): Promise<OfflineDropsContractResult> {
  const recorder = options.recorder ?? createOfflineDropsMeasurementRecorder();
  const trace: string[] = ["fixture-input-validation-started"];
  let lifecycleInput: OfflineDropsLifecycleStateInput;
  try {
    validatePrepareOptions(options);
    validateFixtureShape(fixture);
    lifecycleInput = lifecycleStateOrDefault(options.lifecycleState);
  } catch (error) {
    return validationRejection(error, recorder);
  }
  trace.push("fixture-input-validated");

  const requestInput = fixture.installRequest;
  const fromState = lifecycleInput.state;
  const toState = lifecycleTarget(requestInput.action, fromState);
  if (toState === null) {
    return rejectionResult(
      "store-request",
      "invalid-lifecycle-transition",
      recorder,
      trace,
      {
        installRequest: requestRecord(
          requestInput,
          requestInput.action === "install" || requestInput.action === "update",
        ),
        lifecycleTransition: null,
      },
    );
  }
  const transition = {
    action: requestInput.action,
    fromState,
    toState,
    validation: "offline-state-transition-only" as const,
  };
  const isPackageAction = requestInput.action === "install" ||
    requestInput.action === "update";
  const record = requestRecord(requestInput, isPackageAction);

  if (!isPackageAction) {
    const matchingDrop = fixture.catalog.entries.some((entry) =>
      entry.dropId === requestInput.dropId
    );
    if (!matchingDrop) {
      return rejectionResult(
        "store-request",
        "drop-not-found",
        recorder,
        trace,
        {
          installRequest: record,
          lifecycleTransition: transition,
        },
      );
    }
    trace.push(
      "lifecycle-transition-validated",
      "lifecycle-boundary-no-handoff",
    );
    return resultWith({
      state: "lifecycle-transition-validated",
      approvalStatus: "not-requested",
      rejectionStage: null,
      rejectionCode: null,
      browseMetadata: null,
      installRequest: record,
      approvalOffer: null,
      lifecycleTransition: transition,
      recorder,
      trace,
    });
  }

  const selected = fixture.catalog.entries.filter((entry) =>
    entry.dropId === requestInput.dropId &&
    entry.artifactSha256 === requestInput.artifactSha256
  );
  if (selected.length === 0) {
    return rejectionResult("store-request", "drop-not-found", recorder, trace, {
      installRequest: record,
      lifecycleTransition: transition,
    });
  }
  if (selected.length > 1) {
    return rejectionResult(
      "store-request",
      "ambiguous-catalog-selection",
      recorder,
      trace,
      {
        installRequest: record,
        lifecycleTransition: transition,
      },
    );
  }
  const entry = selected[0];
  trace.push("catalog-entry-selected");
  const browseMetadata = projectBrowseMetadata(entry);
  trace.push("browse-metadata-projected", "install-request-created");
  const artifactBytes = fixture.artifacts[entry.artifactFile];
  if (!(artifactBytes instanceof Uint8Array)) {
    return rejectionResult(
      "fixture-validation",
      "inconsistent-fixture",
      recorder,
      trace,
      {
        browseMetadata,
        installRequest: record,
        lifecycleTransition: transition,
      },
    );
  }

  const decision = await runOfflineHarnessCoreDecision({
    fixture,
    entry,
    request: record,
    artifactBytes,
    targetChannel: options.targetChannel,
    now: options.now,
    recorder,
    trace,
  });
  if (!decision.ok) {
    return rejectionResult(
      "core-verification",
      decision.code,
      recorder,
      trace,
      {
        browseMetadata,
        installRequest: record,
        lifecycleTransition: transition,
      },
    );
  }

  const offer = await createApprovalOffer({
    request: record,
    verified: decision.value.verified,
    evidence: decision.value.evidence,
    now: options.now,
  });
  trace.push("verified-approval-offer-created", "manual-approval-pending");
  return resultWith({
    state: "manual-approval-pending",
    approvalStatus: "pending",
    rejectionStage: null,
    rejectionCode: null,
    browseMetadata,
    installRequest: record,
    approvalOffer: offer,
    lifecycleTransition: transition,
    recorder,
    trace,
  });
}

function approvalRejection(
  preparation: OfflineDropsContractResult,
  code: string,
  recorder: OfflineDropsMeasurementRecorder,
  traceDetail: string,
): OfflineDropsContractResult {
  return rejectionResult("approval-validation", code, recorder, [
    ...preparation.trace,
    traceDetail,
  ], {
    browseMetadata: preparation.browseMetadata ?? undefined,
    installRequest: preparation.installRequest ?? undefined,
    approvalOffer: preparation.approvalOffer ?? undefined,
    lifecycleTransition: preparation.lifecycleTransition ?? undefined,
  });
}

export function resolveOfflineDropsApprovalOffer(
  preparation: OfflineDropsContractResult,
  approvalInput: unknown,
  options: ResolveOfflineDropsApprovalOptions,
): OfflineDropsContractResult {
  const recorder = options.recorder ?? createOfflineDropsMeasurementRecorder();
  try {
    requireCanonicalUtcDate(options.now, "approval evaluation now");
  } catch (error) {
    return validationRejection(error, recorder);
  }
  if (
    preparation.state !== "manual-approval-pending" ||
    preparation.approvalOffer === null
  ) {
    return approvalRejection(
      preparation,
      "approval-invalid",
      recorder,
      "approval-offer-unavailable",
    );
  }
  const offer = preparation.approvalOffer;
  if (approvalInput === undefined || approvalInput === null) {
    return approvalRejection(
      preparation,
      "approval-missing",
      recorder,
      "approval-missing",
    );
  }
  if (!isRecord(approvalInput)) {
    return approvalRejection(
      preparation,
      "approval-invalid",
      recorder,
      "approval-not-object",
    );
  }
  const actualKeys = Object.keys(approvalInput).sort();
  if (!sameOrderedStrings(actualKeys, [...approvalKeys].sort())) {
    return approvalRejection(
      preparation,
      "approval-invalid",
      recorder,
      "approval-shape-invalid",
    );
  }
  if (
    approvalInput.decision !== "approve" && approvalInput.decision !== "cancel"
  ) {
    return approvalRejection(
      preparation,
      "approval-invalid-decision",
      recorder,
      "approval-decision-invalid",
    );
  }
  if (!isCanonicalUtcDate(approvalInput.expiresAt)) {
    return approvalRejection(
      preparation,
      "approval-invalid",
      recorder,
      "approval-expiry-invalid",
    );
  }
  if (
    approvalInput.requestId !== offer.requestId ||
    approvalInput.artifactSha256 !== offer.artifactSha256 ||
    approvalInput.offerId !== offer.offerId ||
    approvalInput.manifestFingerprint !== offer.manifestFingerprint ||
    approvalInput.expiresAt !== offer.expiresAt
  ) {
    return approvalRejection(
      preparation,
      "approval-binding-mismatch",
      recorder,
      "approval-binding-mismatch",
    );
  }
  if (Date.parse(options.now) >= Date.parse(offer.expiresAt)) {
    return approvalRejection(
      preparation,
      "approval-expired",
      recorder,
      "approval-expired",
    );
  }

  const trace = [
    ...preparation.trace,
    "manual-approval-validated",
    approvalInput.decision === "cancel"
      ? "manual-approval-cancelled-no-handoff"
      : "manual-approval-approved-no-handoff",
  ];
  if (approvalInput.decision === "cancel") {
    return resultWith({
      state: "cancelled",
      approvalStatus: "cancelled",
      rejectionStage: null,
      rejectionCode: null,
      browseMetadata: preparation.browseMetadata,
      installRequest: preparation.installRequest,
      approvalOffer: offer,
      lifecycleTransition: preparation.lifecycleTransition,
      recorder,
      trace,
    });
  }
  return resultWith({
    state: offer.action === "install"
      ? "verified-not-installed"
      : "verified-not-updated",
    approvalStatus: "approved",
    rejectionStage: null,
    rejectionCode: null,
    browseMetadata: preparation.browseMetadata,
    installRequest: preparation.installRequest,
    approvalOffer: offer,
    lifecycleTransition: preparation.lifecycleTransition,
    recorder,
    trace,
  });
}
