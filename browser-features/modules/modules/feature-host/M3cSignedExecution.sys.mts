// SPDX-License-Identifier: MPL-2.0

import { featureRecovery } from "../FeatureRecovery.sys.mts";
import {
  armRecoveryDeadline,
  DISABLE_WAIT_MS,
  isRecoveryDeadline,
  readBeforeDeadline,
  RECOVERY_BUDGET_MS,
  waitForCommand,
} from "../RecoveryDeadline.ts";
import {
  createM0EmptyRecordForSignedTests,
  createSignedTestPresentation,
  FEATURE_HOST_TEST_BUILD,
  M0FeatureHost,
  type M0FeatureHostTestOptions,
  m0IsolatedPolicyForTests,
  M0ProviderInfrastructureFailure,
  M0RecoveryPermissionLost,
  m0SignedCapabilitiesAllowedForTests,
  type M0SignedHostOpenOptions,
  m0SignedPolicyBindingForTests,
  retireM0FeatureHostOwnerAfterSignedTests,
} from "./FeatureHost.sys.mts";
import { FINDBAR_PLACEMENT_FEATURE_ID } from "../../../packages/findbar-placement/identity.ts";
import { decode as decodeFindbarTrialData } from "./FindbarTrialData.ts";
import type { M0PackageProvider } from "./M0FeatureHostAdapters.types.ts";
import {
  M3C_SIGNED_PACKAGE_LIMIT,
  M3cIdentityCatalog,
  M3cJournalError,
} from "./M3cSignedJournal.ts";
import type { M3cPackageMetadata } from "./M3cSignedJournal.types.ts";
import { classifyM3cProviderFailure } from "./M3cProviderTaxonomy.ts";
import {
  downloadTestDistributedPackage,
  FeaturePackageDownloadError,
} from "./package/FeaturePackageDownloader.sys.mts";
import { M3cSerialQueue } from "./M3cSerialQueue.ts";
import type { M3cQueueKind } from "./M3cSerialQueue.types.ts";
import { M3cSignedJournalStore } from "./M3cSignedJournalStore.sys.mts";
import { isHubIdentifier } from "./HubPageDescriptorValidation.ts";
import {
  FeaturePackageCacheError,
  openTestProfileFeaturePackageCache,
} from "./package/FeaturePackageCache.sys.mts";
import {
  FeaturePackageError,
  isValidFeaturePackageId,
  snapshotFeaturePackageBytes,
  snapshotFeaturePackagePolicy,
  verifySignedFeaturePackage,
} from "./package/FeaturePackageVerifier.ts";
import type {
  FeaturePackageCache,
  FeaturePackagePolicy,
  VerifiedFeaturePackage,
} from "./package/types.ts";

const testIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hashPattern = /^[a-f0-9]{64}$/;
const owners = new Map<string, symbol>();
// Trial grace for already accepted commands, not a bound on durable I/O.
const CLOSE_GRACE_MS = 3_000;
const now = () => (ChromeUtils as typeof ChromeUtils & { now(): number }).now();
const safeEngineErrors = new Set([
  "invalid-policy",
  "invalid transaction ID",
  "invalid expected revision",
  "invalid transaction descriptor",
  "transaction ID payload conflict",
  "stale_revision",
  "update-deferred-window-cleanup",
  "busy",
  "not installed",
  "already disabled",
  "already enabled",
  "invalid install",
  "missing target version",
  "rollback target is already selected",
  "rollback target lacks current-build health proof",
  "recovery required before new transaction",
  "quarantined",
  "package-unavailable",
  "corrupt-data",
  "incompatible-data",
  "M0 host closed",
  "M0 host shutdown",
  "host shutdown",
  "storage_failed",
  "window cleanup failed before activation finalized",
  "signed-test-recovery-completed",
]);
const safeFacadeCodes = new Set([
  "invalid-test-id",
  "invalid-feature-id",
  "experimental-opt-in-required",
  "dev-test-only",
  "owner-active",
  "root-exists",
  "journal-missing",
  "unsafe-layout",
  "invalid-authorization",
  "invalid-policy",
  "invalid-test-hook",
  "invalid-transaction-id",
  "invalid-package-hash",
  "invalid-expected-revision",
  "invalid-fault-mode",
  "invalid-fault-offset",
  "invalid-cleanup",
  "cleanup-unproven",
  "stale-owner",
  "invalid-journal",
  "journal-too-large",
  "catalog-full",
  "package-conflict",
  "sequence-too-low",
  "sequence-equivocation",
  "package-unavailable",
  "invalid-envelope",
  "invalid-metadata",
  "invalid-source",
  "invalid-signing-key",
  "unsupported-crypto",
  "unsupported-version",
  "untrusted-key",
  "invalid-signature",
  "source-digest-mismatch",
  "feature-mismatch",
  "host-incompatible",
  "runtime-incompatible",
  "capability-denied",
  "size-limit",
  "invalid-window-id",
  "operation-failed",
  ...safeEngineErrors,
  "provider-cache-io",
  "provider-unsafe-layout",
  "provider-cache-contract",
  "provider-unsupported-crypto",
  "provider-unexpected",
]);
const providerReasons = new Set([
  "cache-io",
  "unsafe-layout",
  "cache-contract",
  "unsupported-crypto",
  "unexpected",
]);

export class M3cSignedFacadeError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "M3cSignedFacadeError";
  }
}

export interface M3cSignedAuthorization {
  readonly trustKind: "core-system-principal";
  readonly policy: FeaturePackagePolicy;
}

export interface M3cSignedTestHooks {
  readonly isolatedWindowPolicyForTests?: boolean;
  // Core-owned synthetic bytes only. Never exposed to the child policy.
  readonly readFindbarDataForTests?: () => Promise<Uint8Array | null>;
  readonly excludeWindowsForTests?: boolean;
  readonly failInitialJournalForTests?: boolean;
  readonly afterDurableWriteForTests?: (
    snapshot: Readonly<Record<string, unknown>>,
  ) => void | Promise<void>;
  readonly failAfterRecoveryForTests?: boolean;
}

export type M3cSignedOutcome = Awaited<
  ReturnType<M0FeatureHost["install"]>
>;

export interface M3cSignedFeatureHost {
  readonly featureId: string;
  stage(bytes: Uint8Array): Promise<M3cPackageMetadata>;
  acquireFromTestDistribution(
    origin: string,
    distributionPublicKey: string,
  ): Promise<M3cPackageMetadata>;
  install(
    txId: string,
    expectedRevision: number,
    packageSha256: string,
  ): Promise<M3cSignedOutcome>;
  update(
    txId: string,
    expectedRevision: number,
    packageSha256: string,
  ): Promise<M3cSignedOutcome>;
  enable(txId: string, expectedRevision: number): Promise<M3cSignedOutcome>;
  disable(txId: string, expectedRevision: number): Promise<M3cSignedOutcome>;
  rollback(txId: string, expectedRevision: number): Promise<M3cSignedOutcome>;
  queryOutcome(txId: string): M3cSignedOutcome | "outcome_unknown_or_expired";
  metadata(): readonly M3cPackageMetadata[];
  diagnostics(): Readonly<Record<string, unknown>>;
  cleanupDiagnosticsForTests(): Readonly<{
    proven: boolean;
    evidence: readonly string[];
  }>;
  windowIdsForTests(): readonly string[];
  setNextWriteFaultForTests(
    mode: "before_replace" | "after_replace",
    skip?: number,
  ): Promise<void>;
  registerWindowCleanupForTests(
    windowId: string,
    cleanup: () => void | Promise<void>,
  ): Promise<void>;
  close(): Promise<void>;
}

function child(parent: nsIFile, name: string): nsIFile {
  const file = parent.clone();
  file.append(name);
  return file;
}

function assertCacheRootAbsent(testId: string, featureId: string): void {
  const profile = Services.dirsvc.get(
    "ProfD",
    Components.interfaces.nsIFile,
  );
  if (profile.isSymlink() || !profile.isDirectory()) {
    throw new M3cSignedFacadeError("unsafe-layout");
  }
  const namespace = child(profile, "floorp-signed-package-cache-v1");
  const tests = child(namespace, "tests");
  const testRoot = child(tests, testId);
  const root = child(testRoot, featureId);
  for (const directory of [namespace, tests, testRoot]) {
    if (
      directory.exists() &&
      (directory.isSymlink() || !directory.isDirectory())
    ) throw new M3cSignedFacadeError("unsafe-layout");
  }
  if (root.exists()) throw new M3cSignedFacadeError("root-exists");
}

function cacheRootPath(testId: string, featureId: string): string {
  return PathUtils.join(
    PathUtils.profileDir,
    "floorp-signed-package-cache-v1",
    "tests",
    testId,
    featureId,
  );
}

async function removeCreatedDirectories(
  directories: readonly nsIFile[],
  featureLeaves: ReadonlySet<string>,
): Promise<boolean> {
  for (const directory of [...directories].reverse()) {
    if (!directory.exists()) continue;
    if (directory.isSymlink() || !directory.isDirectory()) return false;
    const entries = directory.directoryEntries;
    const hasEntries = entries.nextFile !== null;
    entries.close();
    if (hasEntries) {
      if (featureLeaves.has(directory.path)) return false;
      continue;
    }
    try {
      await IOUtils.remove(directory.path);
    } catch {
      return false;
    }
  }
  return true;
}

function snapshotTestHooks(
  input: M3cSignedTestHooks | undefined,
): Readonly<{
  isolated: boolean;
  readFindbarData: M3cSignedTestHooks["readFindbarDataForTests"];
  excludeWindows: boolean;
  failInitialJournal: boolean;
  afterWrite: M3cSignedTestHooks["afterDurableWriteForTests"] | undefined;
  failAfterRecovery: boolean;
}> {
  if (input === undefined) {
    return Object.freeze({
      isolated: false,
      readFindbarData: undefined,
      excludeWindows: false,
      failInitialJournal: false,
      afterWrite: undefined,
      failAfterRecovery: false,
    });
  }
  if (typeof input !== "object" || input === null) {
    throw new M3cSignedFacadeError("invalid-test-hook");
  }
  const isolated = input.isolatedWindowPolicyForTests;
  const readFindbarData = input.readFindbarDataForTests;
  const excludeWindows = input.excludeWindowsForTests;
  const failInitialJournal = input.failInitialJournalForTests;
  const afterWrite = input.afterDurableWriteForTests;
  const failAfterRecovery = input.failAfterRecoveryForTests;
  if (
    (readFindbarData !== undefined &&
      (isolated !== true || typeof readFindbarData !== "function")) ||
    (isolated !== undefined && typeof isolated !== "boolean") ||
    (excludeWindows !== undefined && typeof excludeWindows !== "boolean") ||
    (failInitialJournal !== undefined &&
      typeof failInitialJournal !== "boolean") ||
    (afterWrite !== undefined && typeof afterWrite !== "function") ||
    (failAfterRecovery !== undefined &&
      typeof failAfterRecovery !== "boolean")
  ) throw new M3cSignedFacadeError("invalid-test-hook");
  return Object.freeze({
    isolated: isolated === true,
    readFindbarData,
    excludeWindows: excludeWindows === true,
    failInitialJournal: failInitialJournal === true,
    afterWrite,
    failAfterRecovery: failAfterRecovery === true,
  });
}

function snapshotPolicy(
  authorizationInput: unknown,
  featureId: string,
): FeaturePackagePolicy {
  if (
    typeof authorizationInput !== "object" ||
    authorizationInput === null
  ) throw new M3cSignedFacadeError("invalid-authorization");
  const authorization = authorizationInput as {
    readonly trustKind?: unknown;
    readonly policy?: unknown;
  };
  if (authorization.trustKind !== "core-system-principal") {
    throw new M3cSignedFacadeError("invalid-authorization");
  }
  const policyInput = authorization.policy;
  if (typeof policyInput !== "object" || policyInput === null) {
    throw new M3cSignedFacadeError("invalid-policy");
  }
  const source = policyInput as {
    readonly featureId?: unknown;
    readonly allowedCapabilities?: unknown;
    readonly minimumReleaseSequence?: unknown;
    readonly trustedKeys?: unknown;
  };
  const sourceFeatureId = source.featureId;
  const sourceCapabilities = source.allowedCapabilities;
  const minimumReleaseSequence = source.minimumReleaseSequence;
  const sourceKeys = source.trustedKeys;
  if (
    sourceFeatureId !== featureId || !Array.isArray(sourceCapabilities) ||
    !Array.isArray(sourceKeys)
  ) throw new M3cSignedFacadeError("invalid-policy");
  const binding = m0SignedPolicyBindingForTests();
  let policy: FeaturePackagePolicy;
  try {
    policy = snapshotFeaturePackagePolicy({
      featureId,
      hostSchema: binding.hostSchema,
      hostBuildId: binding.hostBuildId,
      runtimeBuildId: binding.runtimeBuildId,
      allowedCapabilities: sourceCapabilities,
      minimumReleaseSequence,
      trustedKeys: sourceKeys,
    } as FeaturePackagePolicy);
  } catch {
    throw new M3cSignedFacadeError("invalid-policy");
  }
  if (
    !m0SignedCapabilitiesAllowedForTests(featureId, policy.allowedCapabilities)
  ) throw new M3cSignedFacadeError("invalid-policy");
  return policy;
}

function policyFingerprint(policy: FeaturePackagePolicy): string {
  return JSON.stringify({
    featureId: policy.featureId,
    hostSchema: policy.hostSchema,
    hostBuildId: policy.hostBuildId,
    runtimeBuildId: policy.runtimeBuildId,
    allowedCapabilities: [...policy.allowedCapabilities].sort(),
    minimumReleaseSequence: policy.minimumReleaseSequence,
    trustedKeys: [...policy.trustedKeys].sort((left, right) =>
      left.keyId.localeCompare(right.keyId)
    ),
  });
}

function metadataFromVerified(
  verified: VerifiedFeaturePackage,
): M3cPackageMetadata {
  return Object.freeze({
    packageSha256: verified.packageSha256,
    sourceSha256: verified.manifest.sourceSha256,
    version: verified.manifest.version,
    releaseSequence: verified.manifest.releaseSequence,
  });
}

class CandidateUnavailable extends Error {}

function providerFailure(error: unknown): Error {
  let code = "unexpected";
  try {
    if (error instanceof FeaturePackageCacheError) {
      code = error.code;
    }
    if (error instanceof FeaturePackageError) code = error.code;
  } catch {
    code = "unexpected";
  }
  const result = classifyM3cProviderFailure(code);
  return result.kind === "candidate-unavailable"
    ? new CandidateUnavailable("package-unavailable")
    : new M0ProviderInfrastructureFailure(result.reason);
}

// This trial accepts only an exact existing child policy, in addition to
// signature, sequence, capability and current Core/Runtime verification.
function requireIsolatedPin(verified: VerifiedFeaturePackage) {
  const { featureId, version, sourceSha256, compatibility } = verified.manifest;
  const catalog = m0IsolatedPolicyForTests(featureId);
  const pinned = catalog && Object.values(catalog.fixtures).find(
    (item) => item.version === version,
  );
  if (
    !pinned || pinned.digest !== sourceSha256 ||
    pinned.source !== verified.source ||
    pinned.compatibility.capabilities.length !== 1 ||
    compatibility.capabilities.length !== 1 ||
    compatibility.capabilities[0] !== pinned.compatibility.capabilities[0] ||
    compatibility.runtimeBuildIds.length !== 1 ||
    compatibility.runtimeBuildIds[0] !== pinned.compatibility.runtimeBuildIds[0]
  ) throw new CandidateUnavailable("package-unavailable");
}

// A read fault cannot establish that the data is absent, or that an
// alternative package can read it. Stop recovery on infrastructure failure.
async function checkFindbarData(
  read: NonNullable<M3cSignedTestHooks["readFindbarDataForTests"]>,
  digest: string,
): Promise<void> {
  let bytes: Uint8Array | null;
  try {
    bytes = await readBeforeDeadline(read, 1500, now);
  } catch {
    throw new M0ProviderInfrastructureFailure("unexpected");
  }
  if (bytes === null) return;
  const record = decodeFindbarTrialData(bytes, digest);
  if (record.status === "error") {
    throw new CandidateUnavailable(
      record.code === "INCOMPATIBLE_SCHEMA"
        ? "incompatible-data"
        : "corrupt-data",
    );
  }
}

class M3cSignedPackageProvider implements M0PackageProvider {
  readonly checkCurrentData?: (version: string) => Promise<void>;
  readonly #cache: FeaturePackageCache;
  readonly #policy: FeaturePackagePolicy;
  readonly #catalog: M3cIdentityCatalog;
  readonly #featureId: string;

  constructor(
    cache: FeaturePackageCache,
    policy: FeaturePackagePolicy,
    catalog: M3cIdentityCatalog,
    featureId: string,
    readonly isolated: boolean,
    readFindbarData: M3cSignedTestHooks["readFindbarDataForTests"],
  ) {
    this.#cache = cache;
    this.#policy = policy;
    this.#catalog = catalog;
    this.#featureId = featureId;
    if (readFindbarData) {
      this.checkCurrentData = (version) => {
        const metadata = this.#catalog.get(version);
        if (!metadata || metadata.packageSha256 !== version) {
          throw new CandidateUnavailable("package-unavailable");
        }
        return checkFindbarData(readFindbarData, metadata.sourceSha256);
      };
    }
  }

  async ensure(version: string, beforeRead?: () => void) {
    return await this.#load(version, version, beforeRead);
  }

  async load(digest: string, version: string, beforeRead?: () => void) {
    return await this.#load(digest, version, beforeRead);
  }

  async #load(digest: string, version: string, beforeRead?: () => void) {
    const metadata = this.#catalog.get(version);
    if (
      !metadata || digest !== version ||
      digest !== metadata.packageSha256
    ) throw new CandidateUnavailable("package-unavailable");
    // Keep the engine's refusal local. The cache only sees permission to
    // continue and sanitizes storage failures independently of that refusal.
    let stopped: { error: unknown } | undefined;
    const isCurrent = () => {
      try {
        beforeRead?.();
        return true;
      } catch (error) {
        stopped = { error };
        return false;
      }
    };
    let verified: VerifiedFeaturePackage;
    try {
      verified = await this.#cache.read(digest, this.#policy, isCurrent);
    } catch (error) {
      if (stopped) throw stopped.error;
      throw providerFailure(error);
    }
    if (
      verified.packageSha256 !== metadata.packageSha256 ||
      verified.manifest.featureId !== this.#featureId ||
      verified.manifest.sourceSha256 !== metadata.sourceSha256 ||
      verified.manifest.version !== metadata.version ||
      verified.manifest.releaseSequence !== metadata.releaseSequence ||
      !m0SignedCapabilitiesAllowedForTests(
        this.#featureId,
        verified.manifest.compatibility.capabilities,
      )
    ) throw new CandidateUnavailable("package-unavailable");
    if (this.isolated) requireIsolatedPin(verified);
    if (this.checkCurrentData) {
      beforeRead?.();
      await this.checkCurrentData(version);
    }
    return Object.freeze({
      version: metadata.packageSha256,
      digest: metadata.packageSha256,
      source: verified.source,
      compatibility: Object.freeze({
        hostSchema: verified.manifest.compatibility.hostSchema,
        hostBuildId: verified.manifest.compatibility.hostBuildId,
        runtimeBuildIds: verified.manifest.compatibility.runtimeBuildIds,
        capabilities: verified.manifest.compatibility.capabilities,
      }),
    });
  }
}

function safeError(error: unknown): M3cSignedFacadeError {
  if (isRecoveryDeadline(error)) {
    return new M3cSignedFacadeError("recovery-deadline");
  }
  try {
    if (error instanceof M0RecoveryPermissionLost) {
      return new M3cSignedFacadeError("dev-test-only");
    }
    if (error instanceof M3cSignedFacadeError) {
      const code = error.code;
      return new M3cSignedFacadeError(
        typeof code === "string" && safeFacadeCodes.has(code)
          ? code
          : "operation-failed",
      );
    }
    if (error instanceof M3cJournalError) {
      const code = error.code;
      return new M3cSignedFacadeError(
        typeof code === "string" && safeFacadeCodes.has(code)
          ? code
          : "operation-failed",
      );
    }
    if (error instanceof FeaturePackageCacheError) {
      const classified = classifyM3cProviderFailure(error.code);
      return new M3cSignedFacadeError(
        classified.kind === "candidate-unavailable"
          ? "package-unavailable"
          : "provider-" + classified.reason,
      );
    }
    if (error instanceof FeaturePackageError) {
      const classified = classifyM3cProviderFailure(error.code);
      return new M3cSignedFacadeError(
        classified.kind === "candidate-unavailable"
          ? "package-unavailable"
          : "provider-" + classified.reason,
      );
    }
    if (error instanceof M0ProviderInfrastructureFailure) {
      const reason = error.reason;
      return new M3cSignedFacadeError(
        typeof reason === "string" && providerReasons.has(reason)
          ? "provider-" + reason
          : "operation-failed",
      );
    }
    if (typeof error === "object" && error !== null && "message" in error) {
      const message = (error as { message?: unknown }).message;
      if (typeof message === "string" && safeEngineErrors.has(message)) {
        return new M3cSignedFacadeError(message);
      }
    }
  } catch {
    return new M3cSignedFacadeError("operation-failed");
  }
  return new M3cSignedFacadeError("operation-failed");
}

function assertString(value: unknown, code: string): string {
  if (typeof value !== "string") throw new M3cSignedFacadeError(code);
  return value;
}

function assertRevision(value: unknown): number {
  if (
    typeof value !== "number" || !Number.isSafeInteger(value) || value < 0
  ) throw new M3cSignedFacadeError("invalid-expected-revision");
  return value;
}

function detached<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

const MODE_PREF = "nora.startup.mode";

function trialMode(): boolean {
  try {
    const mode = Services.prefs.getStringPref(MODE_PREF, "");
    return mode === "dev" || mode === "test";
  } catch {
    return false;
  }
}

// The serialized Core owner may submit a *new* operation after the trial
// resumes. Already admitted work, including an activation or cache write,
// keeps its original signal, even if the pref is restored in the same turn.
class SignedRuntime {
  refreshPresentation?: () => void;
  onActiveQuarantine = () => this.refreshPresentation?.();
  #grant = new AbortController();
  #running = this.#grant.signal;
  #changed = () => {
    if (!trialMode()) this.#grant.abort();
  };

  constructor() {
    Services.prefs.addObserver(MODE_PREF, this.#changed);
  }

  admit() {
    if (!FEATURE_HOST_TEST_BUILD || !trialMode()) {
      throw new M3cSignedFacadeError("invalid-policy");
    }
    if (this.#grant.signal.aborted) this.#grant = new AbortController();
    return this.#grant.signal;
  }

  begin(signal: AbortSignal) {
    if (signal.aborted || !trialMode()) {
      throw new M3cSignedFacadeError("invalid-policy");
    }
    this.#running = signal;
  }

  // Initially bound to open/recovery, then to each serialized command.
  allowed = () => !this.#running.aborted && trialMode();

  dispose() {
    this.refreshPresentation = undefined;
    Services.prefs.removeObserver(MODE_PREF, this.#changed);
  }
}

// Keep the public error taxonomy unchanged. Never forward an exception,
// URL, package identity or download response to the recovery UI.
function preparationFailure(error: unknown, cause: unknown) {
  try {
    if (error instanceof M3cSignedFacadeError) {
      if (error.code === "catalog-full") return "capacity";
      if (error.code === "provider-cache-io") return "cacheIO";
      // Only the underlying cache can identify the entry limit. Other
      // contract failures do not imply any particular storage condition.
      if (
        error.code === "provider-cache-contract" &&
        cause instanceof FeaturePackageCacheError &&
        cause.code === "cache-capacity"
      ) return "cacheLimit";
      if (error.code === "package-unavailable") return "rejected";
    }
    if (error instanceof FeaturePackageDownloadError) {
      switch (error.code) {
        case "manifest-rejected":
        case "package-rejected":
        case "expected-package-mismatch":
        case "size-limit":
          return "rejected";
        case "network-failure":
        case "timeout":
        case "unacceptable-response":
          return "unavailable";
      }
    }
  } catch {
    // Reporting is optional and never changes the operation's failure.
  }
  return "failed";
}

function createFacade(
  featureId: string,
  ownerKey: string,
  ownerToken: symbol,
  policy: FeaturePackagePolicy,
  engine: M0FeatureHost,
  cache: FeaturePackageCache,
  catalog: M3cIdentityCatalog,
  isolated: boolean,
  runtime: SignedRuntime,
): M3cSignedFeatureHost {
  const queue = new M3cSerialQueue(16);
  const presentation = createSignedTestPresentation(featureId, ownerToken);
  const acquisitions = new AbortController();
  let cancelCloseDeadline: (() => void) | undefined;
  let candidateFailure: "rejected" | "unavailable" | null = null;

  function syncPresentation(): void {
    if (!presentation) return;
    const state = engine.signedStateForTests();
    const { lastOutcome, recentOutcomes, pending } = engine.diagnostics;
    // A successful inactive update or rollback replaces lastOutcome without
    // changing the user's stop. Allow the first-install fallback only while
    // the bounded journal still proves that no stop superseded the install.
    const intent = [...recentOutcomes, lastOutcome].findLast((outcome) =>
      outcome?.request.op === "disable" ||
      (outcome?.request.op === "install" && outcome.status === "succeeded")
    );
    const keepStopped = !state.desiredEnabled &&
      state.selectedVersion !== null &&
      (pending?.op === "disable" || intent?.request.op !== "install");
    presentation.sync({
      healthy: state.desiredEnabled && state.selectedHealth === "verified" &&
        !state.blocked,
      keepStopped,
      recoveryUnavailable: state.blocked || (!state.desiredEnabled &&
        lastOutcome?.request.op === "enable" &&
        lastOutcome.status === "failed_restored"),
      candidateFailure,
    });
    candidateFailure = null;
  }
  if (presentation) {
    runtime.refreshPresentation = () => {
      if (!acquisitions.signal.aborted && owners.get(ownerKey) === ownerToken) {
        syncPresentation();
      }
    };
    syncPresentation();
  }
  const metadataFor = (token: string | null): M3cPackageMetadata | null =>
    token ? catalog.get(token) : null;
  type PreparationMark = NonNullable<
    ReturnType<typeof featureRecovery.beginSignedPreparation>
  >["mark"];
  function schedule<T>(
    prepare: (
      permission: AbortSignal,
      mark?: PreparationMark,
    ) => () => Promise<T>,
    kind: Exclude<M3cQueueKind, "package"> | "stage" | "acquire" =
      "transaction",
  ): Promise<T> {
    let finish: ReturnType<typeof featureRecovery.beginSignedPreparation>;
    const queued = queue.schedule(() => {
      // Core disable and cleanup must remain available without a trial grant.
      const grant = kind === "disable" ? undefined : runtime.admit();
      // Measure admission through settlement, including the synchronous
      // byte snapshot and any wait for the preceding transaction.
      if (grant && (kind === "stage" || kind === "acquire")) {
        finish = featureRecovery.beginSignedPreparation(
          featureId,
          kind,
          grant,
          acquisitions.signal,
        );
      }
      const operation = prepare(grant ?? acquisitions.signal, finish?.mark);
      return async () => {
        if (grant) runtime.begin(grant);
        try {
          return await operation();
        } finally {
          syncPresentation();
        }
      };
    }, kind === "stage" || kind === "acquire" ? "package" : kind);
    return queued.then((result) => {
      finish?.("prepared");
      return result;
    }, (error: unknown) => {
      const failure = error instanceof FeaturePackageDownloadError
        ? error
        : safeError(error);
      finish?.(preparationFailure(failure, error));
      throw failure;
    });
  }

  async function stageVerifiedCandidate(
    bytes: Uint8Array,
    signal: AbortSignal,
    mark?: PreparationMark,
  ): Promise<M3cPackageMetadata> {
    let verified: VerifiedFeaturePackage;
    try {
      const retained = catalog.values().map(({ packageSha256 }) =>
        packageSha256
      );
      // A missing file can leave free space even when every identity
      // is retained. Never change the cache for an inadmissible identity.
      // The cache still verifies its own copy, including on restage.
      const full = retained.length >= M3C_SIGNED_PACKAGE_LIMIT;
      if (isolated || full) {
        mark?.("verify");
        const candidate = await verifySignedFeaturePackage(bytes, policy);
        if (isolated) requireIsolatedPin(candidate);
        if (full && !catalog.hasDigest(candidate.packageSha256)) {
          throw new M3cJournalError("catalog-full");
        }
      }
      mark?.("cache");
      verified = await cache.put(bytes, policy, retained, signal);
    } catch (error) {
      if (
        error instanceof FeaturePackageCacheError &&
        error.code === "cache-aborted"
      ) {
        throw new FeaturePackageDownloadError("aborted");
      }
      if (
        presentation &&
        (error instanceof FeaturePackageError ||
          error instanceof CandidateUnavailable)
      ) {
        candidateFailure = "rejected";
      }
      // schedule() classifies the cause locally and exposes only safeError.
      throw error;
    } finally {
      mark?.();
    }
    if (signal.aborted) throw new FeaturePackageDownloadError("aborted");
    const metadata = metadataFromVerified(verified);
    catalog.add(metadata);
    return detached(metadata);
  }

  const facade: M3cSignedFeatureHost = {
    featureId,
    stage(bytes) {
      return schedule((permission, mark) => {
        const snapshot = snapshotFeaturePackageBytes(bytes);
        return () => stageVerifiedCandidate(snapshot, permission, mark);
      }, "stage");
    },
    acquireFromTestDistribution(origin, distributionPublicKey) {
      return schedule((permission, mark) => async () => {
        const signal = AbortSignal.any([permission, acquisitions.signal]);
        let bytes: Uint8Array;
        try {
          bytes = await downloadTestDistributedPackage({
            origin,
            distributionPublicKey,
            policy,
            signal,
          }, mark);
        } catch (error) {
          if (presentation && error instanceof FeaturePackageDownloadError) {
            if (
              error.code === "manifest-rejected" ||
              error.code === "package-rejected" ||
              error.code === "expected-package-mismatch" ||
              error.code === "size-limit"
            ) {
              candidateFailure = "rejected";
            } else if (
              error.code === "network-failure" || error.code === "timeout" ||
              error.code === "unacceptable-response"
            ) {
              candidateFailure = "unavailable";
            }
          }
          throw error;
        }
        return await stageVerifiedCandidate(bytes, signal, mark);
      }, "acquire");
    },
    install(txId, expectedRevision, packageSha256) {
      return schedule(() => {
        const id = assertString(txId, "invalid-transaction-id");
        const revision = assertRevision(expectedRevision);
        const hash = assertString(packageSha256, "invalid-package-hash");
        if (!hashPattern.test(hash)) {
          throw new M3cSignedFacadeError("invalid-package-hash");
        }
        return async () =>
          detached(
            await engine.install(id, revision, hash),
          );
      });
    },
    update(txId, expectedRevision, packageSha256) {
      return schedule(() => {
        const id = assertString(txId, "invalid-transaction-id");
        const revision = assertRevision(expectedRevision);
        const hash = assertString(packageSha256, "invalid-package-hash");
        if (!hashPattern.test(hash)) {
          throw new M3cSignedFacadeError("invalid-package-hash");
        }
        return async () =>
          detached(
            await engine.update(id, revision, hash),
          );
      });
    },
    enable(txId, expectedRevision) {
      return schedule(() => {
        const id = assertString(txId, "invalid-transaction-id");
        const revision = assertRevision(expectedRevision);
        return async () => {
          try {
            return detached(await engine.enable(id, revision));
          } catch (error) {
            if (presentation && error instanceof CandidateUnavailable) {
              candidateFailure = "rejected";
            }
            throw error;
          }
        };
      });
    },
    async disable(txId, expectedRevision) {
      const work = schedule(() => {
        const id = assertString(txId, "invalid-transaction-id");
        const revision = assertRevision(expectedRevision);
        return async () => detached(await engine.disable(id, revision));
      }, "disable");
      // Include time behind an earlier update. An expired request may
      // still fail revision checks, so do not close a newer owner here.
      const outcome = await waitForCommand(work, DISABLE_WAIT_MS);
      if (!outcome) throw new M3cSignedFacadeError("disable-unconfirmed");
      return outcome;
    },
    rollback(txId, expectedRevision) {
      return schedule(() => {
        const id = assertString(txId, "invalid-transaction-id");
        const revision = assertRevision(expectedRevision);
        return async () => detached(await engine.rollback(id, revision));
      });
    },
    queryOutcome(txId) {
      const id = assertString(txId, "invalid-transaction-id");
      try {
        return detached(engine.queryOutcome(id));
      } catch (error) {
        throw safeError(error);
      }
    },
    metadata() {
      return detached(catalog.values());
    },
    diagnostics() {
      const state = engine.signedStateForTests();
      return detached({
        featureId,
        revision: state.revision,
        desiredEnabled: state.desiredEnabled,
        selected: metadataFor(state.selectedVersion),
        selectedPackageSha256: state.selectedDigest,
        selectedHealth: state.selectedHealth,
        rollback: metadataFor(state.rollbackVersion),
        blocked: state.blocked,
        blockCategory: state.providerBlockReason ??
          (state.blocked ? "lifecycle-blocked" : null),
      });
    },
    cleanupDiagnosticsForTests() {
      const result = engine.quiescenceForSignedTests();
      return Object.freeze({
        proven: result.proven,
        evidence: Object.freeze([...result.evidence]),
      });
    },
    windowIdsForTests() {
      const windowIds = engine.windowIdsForTests;
      if (windowIds.length > 64) {
        throw new M3cSignedFacadeError("window-observation-limit");
      }
      return Object.freeze([...windowIds]);
    },
    setNextWriteFaultForTests(mode, skip = 0) {
      return schedule(() => {
        if (mode !== "before_replace" && mode !== "after_replace") {
          throw new M3cSignedFacadeError("invalid-fault-mode");
        }
        if (!Number.isInteger(skip) || skip < 0 || skip > 32) {
          throw new M3cSignedFacadeError("invalid-fault-offset");
        }
        return () =>
          Promise.resolve().then(() => {
            engine.setNextWriteFaultForTests(mode, skip);
          });
      });
    },
    registerWindowCleanupForTests(windowId, cleanup) {
      return schedule(() => {
        const id = assertString(windowId, "invalid-window-id");
        if (typeof cleanup !== "function") {
          throw new M3cSignedFacadeError("invalid-cleanup");
        }
        return () =>
          Promise.resolve().then(() =>
            engine.registerWindowCleanupForTests(id, cleanup)
          );
      });
    },
    close() {
      const closing = queue.close(async () => {
        cancelCloseDeadline?.();
        cancelCloseDeadline = undefined;
        try {
          const report = await engine.shutdown();
          let cacheCloseError: unknown = null;
          try {
            await cache.close();
          } catch (error) {
            cacheCloseError = error;
          }
          if (
            report.errors.length !== 0 || report.timedOut ||
            !engine.quiescenceForSignedTests().proven ||
            cacheCloseError !== null
          ) throw new M3cSignedFacadeError("cleanup-unproven");
          if (!retireM0FeatureHostOwnerAfterSignedTests(engine)) {
            throw new M3cSignedFacadeError("cleanup-unproven");
          }
          if (owners.get(ownerKey) !== ownerToken) {
            throw new M3cSignedFacadeError("stale-owner");
          }
          owners.delete(ownerKey);
        } catch (error) {
          throw safeError(error);
        } finally {
          runtime.dispose();
          presentation?.close();
        }
      });
      // Close admission before aborting downloads (which can reenter close).
      // Let accepted work drain normally, but a hung writer must not own a
      // live child indefinitely. shutdown() shares its original result with
      // the drain above. Cache and owner release still require both drains.
      if (!acquisitions.signal.aborted) {
        acquisitions.abort();
        if (queue.pendingCount) {
          cancelCloseDeadline = armRecoveryDeadline(CLOSE_GRACE_MS, () => {
            void engine.shutdown().catch(() => {
              // The shared shutdown rejection is reported by close.
            });
          });
        }
      }
      return closing;
    },
  };
  return Object.freeze(facade);
}

function openSigned(
  mode: "create" | "reopen",
  testIdInput: unknown,
  featureIdInput: unknown,
  experimentalOptIn: unknown,
  authorization: unknown,
  hooksInput?: M3cSignedTestHooks,
): Promise<M3cSignedFeatureHost> {
  if (!trialMode() || (mode === "reopen" && !FEATURE_HOST_TEST_BUILD)) {
    throw new M3cSignedFacadeError("dev-test-only");
  }
  if (
    typeof testIdInput !== "string" || !testIdPattern.test(testIdInput)
  ) throw new M3cSignedFacadeError("invalid-test-id");
  if (
    typeof featureIdInput !== "string" ||
    !isHubIdentifier(featureIdInput) ||
    !isValidFeaturePackageId(featureIdInput)
  ) throw new M3cSignedFacadeError("invalid-feature-id");
  if (experimentalOptIn !== true) {
    throw new M3cSignedFacadeError("experimental-opt-in-required");
  }
  const testId = testIdInput;
  const featureId = featureIdInput;
  const rootPath = PathUtils.join(
    PathUtils.profileDir,
    "floorp-hotfix-signed-tests-v1",
    testId,
    featureId,
  );
  const ownerKey = rootPath;
  if (owners.has(ownerKey)) throw new M3cSignedFacadeError("owner-active");
  const ownerToken = Symbol("m3c-signed-owner");
  const recoveryDeadline = now() + RECOVERY_BUDGET_MS;
  owners.set(ownerKey, ownerToken);
  return (async () => {
    let cache: FeaturePackageCache | null = null;
    let engine: M0FeatureHost | null = null;
    let openingDrain: Promise<void> | undefined;
    let store: M3cSignedJournalStore | null = null;
    let initialized = false;
    let clean = true;
    const createdCacheDirectories: nsIFile[] = [];
    let runtime: SignedRuntime | undefined;
    try {
      runtime = new SignedRuntime();
      const policy = snapshotPolicy(authorization, featureId);
      const hooks = snapshotTestHooks(hooksInput);
      if (
        (hooks.isolated && !m0IsolatedPolicyForTests(featureId)) ||
        (hooks.readFindbarData && featureId !== FINDBAR_PLACEMENT_FEATURE_ID)
      ) {
        throw new M3cSignedFacadeError("invalid-test-hook");
      }
      const catalog = new M3cIdentityCatalog(featureId);
      const journal = new M3cSignedJournalStore(testId, featureId, catalog);
      store = journal;
      if (mode === "create") {
        if (store.rootExists()) throw new M3cSignedFacadeError("root-exists");
        assertCacheRootAbsent(testId, featureId);
      } else if (!store.rootExists()) {
        throw new M3cSignedFacadeError("journal-missing");
      }
      let testOptions: M0FeatureHostTestOptions | undefined;
      if (hooks.afterWrite !== undefined || hooks.excludeWindows) {
        testOptions = {};
      }
      if (hooks.excludeWindows) {
        testOptions = { ...testOptions, excludeWindowsForTests: true };
      }
      if (hooks.afterWrite !== undefined) {
        testOptions = {
          ...testOptions,
          afterDurableWriteForTests: async (snapshot) => {
            await hooks.afterWrite?.(snapshot);
          },
        };
      }
      cache = await openTestProfileFeaturePackageCache(
        featureId,
        testId,
        (directory) => createdCacheDirectories.push(directory),
      );
      const packageProvider = new M3cSignedPackageProvider(
        cache,
        policy,
        catalog,
        featureId,
        hooks.isolated,
        hooks.readFindbarData,
      );
      const options: M0SignedHostOpenOptions = {
        recoveryDeadline,
        testId,
        isolatedWindowPolicyForTests: hooks.isolated,
        definitionFingerprint: policyFingerprint(policy),
        activationAllowed: runtime.allowed,
        onActiveQuarantine: runtime.onActiveQuarantine,
        identityCatalog: catalog,
        packageProvider,
        recordStore: store,
        initializeJournal: mode === "create"
          ? async (check) => {
            await journal.createEmpty(
              createM0EmptyRecordForSignedTests(featureId),
              hooks.failInitialJournal,
              check,
            );
            initialized = true;
          }
          : undefined,
        testOptions,
        onEngineCreated: (created) => engine = created,
        onOpeningDrain: (pending) => openingDrain = pending,
        failAfterRecoveryForTests: hooks.failAfterRecovery,
      };
      if (!runtime.allowed()) throw new M3cSignedFacadeError("dev-test-only");
      engine = await M0FeatureHost.openSignedForTests(
        rootPath,
        true,
        options,
      );
      if (!runtime.allowed()) throw new M3cSignedFacadeError("dev-test-only");
      return createFacade(
        featureId,
        ownerKey,
        ownerToken,
        policy,
        engine,
        cache,
        catalog,
        hooks.isolated,
        runtime,
      );
    } catch (error) {
      runtime?.dispose();
      let engineClean = false;
      let cacheClosed = true;
      if (engine) {
        try {
          const report = await engine.shutdown();
          engineClean = report.errors.length === 0 && !report.timedOut &&
            engine.quiescenceForSignedTests().proven;
          clean = engineClean;
        } catch {
          clean = false;
        }
      }
      let cacheDrain: Promise<void> | undefined;
      if (cache) {
        try {
          // close queues behind any in-flight verification. Stop admissions
          // immediately but never make a deadline reply wait on that queue.
          const closing = cache.close();
          if (openingDrain) {
            cacheDrain = closing.catch(() => {
              clean = false;
            });
          } else await closing;
        } catch {
          cacheClosed = false;
          clean = false;
        }
      }
      let innerOwnerRetired = engine === null;
      if (engine && engineClean) {
        innerOwnerRetired = retireM0FeatureHostOwnerAfterSignedTests(engine);
        clean &&= innerOwnerRetired;
      }
      // Do not inspect a partial creation until any submitted move has
      // settled. A late success permits only a fresh reopen of that journal.
      const release = async () => {
        if (mode === "create" && !initialized && cacheClosed && clean) {
          try {
            if (store && !await store.cleanupPartialCreate()) return;
            clean = await removeCreatedDirectories(
              createdCacheDirectories,
              new Set([cacheRootPath(testId, featureId)]),
            );
          } catch {
            return;
          }
        }
        if (clean && innerOwnerRetired && owners.get(ownerKey) === ownerToken) {
          owners.delete(ownerKey);
        }
      };
      if (openingDrain) {
        void Promise.all([openingDrain, cacheDrain]).then(release);
      } else if (mode === "create" && !initialized && cacheClosed && clean) {
        // The first write may fail promptly but leave a stalled removal.
        // Only release() can retire this owner, even after a timeout. The
        // caller cannot start a second writer over these directories.
        const cleanup = release().then(() => true);
        const remaining = recoveryDeadline - now();
        if (
          !(remaining > 0) ||
          !await waitForCommand(cleanup, Math.ceil(remaining)) ||
          !(now() < recoveryDeadline)
        ) {
          throw new M3cSignedFacadeError("recovery-deadline");
        }
      } else await release();
      throw safeError(error);
    }
  })();
}

export function createSignedFeatureHostForTests(
  testId: string,
  featureId: string,
  experimentalOptIn: boolean,
  authorization: M3cSignedAuthorization,
  hooks?: M3cSignedTestHooks,
): Promise<M3cSignedFeatureHost> {
  return openSigned(
    "create",
    testId,
    featureId,
    experimentalOptIn,
    authorization,
    hooks,
  );
}

export function reopenSignedFeatureHostForTests(
  testId: string,
  featureId: string,
  experimentalOptIn: boolean,
  authorization: M3cSignedAuthorization,
  hooks?: M3cSignedTestHooks,
): Promise<M3cSignedFeatureHost> {
  return openSigned(
    "reopen",
    testId,
    featureId,
    experimentalOptIn,
    authorization,
    hooks,
  );
}
