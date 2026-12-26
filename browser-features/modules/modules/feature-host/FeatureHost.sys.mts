// SPDX-License-Identifier: MPL-2.0

import {
  type ActivationFailure,
  featureRecovery,
} from "../FeatureRecovery.sys.mts";
import { isRecoveryDeadline, RECOVERY_BUDGET_MS } from "../RecoveryDeadline.ts";
import { decodeBrokerRequest } from "./BrokerRequest.ts";
import { FindbarCommandGrant } from "./FindbarCommandGrant.ts";
import { M0_FIXTURES } from "./M0Fixtures.sys.mts";
import { HUB_FIXTURES } from "./HubFixtures.sys.mts";
import { HUB_PANEL_MENU_DEFINITION as hubPanelMenuDefinition } from "../../../packages/hub-panel-menu/catalog.ts";
import { FINDBAR_PLACEMENT_DEFINITION as findbarPlacementDefinition } from "../../../packages/findbar-placement/catalog.ts";
import { FINDBAR_PLACEMENT_FEATURE_ID } from "../../../packages/findbar-placement/identity.ts";
import { MULTIROW_NEWTAB_DEFINITION as multirowNewtabDefinition } from "../../../packages/multirow-newtab-placement/catalog.ts";
import { MULTIROW_NEWTAB_FEATURE_ID } from "../../../packages/multirow-newtab-placement/identity.ts";
import { FORWARD_BUTTON_VISIBILITY_DEFINITION as forwardButtonDefinition } from "../../../packages/forward-button-visibility/catalog.ts";
import { FORWARD_BUTTON_VISIBILITY_FEATURE_ID } from "../../../packages/forward-button-visibility/identity.ts";
import { BACK_BUTTON_VISIBILITY_DEFINITION as backButtonDefinition } from "../../../packages/back-button-visibility/catalog.ts";
import { BACK_BUTTON_VISIBILITY_FEATURE_ID } from "../../../packages/back-button-visibility/identity.ts";
import { TAB_STRIP_WHEEL_GUARD_DEFINITION as tabStripWheelGuardDefinition } from "../../../packages/tab-strip-wheel-guard/catalog.ts";
import { TAB_STRIP_WHEEL_GUARD_FEATURE_ID } from "../../../packages/tab-strip-wheel-guard/identity.ts";
import {
  findbarPlacementExperimentEnabled,
  isFindbarPlacement,
  publishFindbarPlacement,
} from "./FindbarPlacement.sys.mts";
import {
  isMultirowNewtabPlacement,
  multirowNewtabPlacementExperimentEnabled,
  publishMultirowNewtabPlacement,
} from "./MultirowNewtabPlacement.sys.mts";
import {
  forwardButtonVisibilityExperimentEnabled,
  isForwardButtonVisibility,
  publishForwardButtonVisibility,
} from "./ForwardButtonVisibility.sys.mts";
import {
  backButtonVisibilityExperimentEnabled,
  isBackButtonVisibility,
  publishBackButtonVisibility,
} from "./BackButtonVisibility.sys.mts";
import {
  isTabStripWheelGuardPolicy,
  publishTabStripWheelGuard,
  tabStripWheelGuardExperimentEnabled,
} from "./TabStripWheelGuard.sys.mts";
import {
  type AppMenuFailureKind,
  type AppMenuGenerationLease,
  type AppMenuHostClaim,
  type AppMenuRegistry,
  type AppMenuRemovalReason,
  createHubPanelMenuSignedFallback,
  getSharedAppMenuRegistry,
  HUB_PANEL_MENU_FEATURE_ID,
} from "./AppMenuRegistry.sys.mts";
export { HUB_PANEL_MENU_FEATURE_ID } from "./AppMenuRegistry.sys.mts";
import { getSharedHubRegistry, type HubRegistry } from "./HubRegistry.sys.mts";
import { isHubIdentifier } from "./HubPageDescriptorValidation.ts";
import { isValidFeaturePackageId } from "./package/FeaturePackageVerifier.ts";
import {
  getFeatureWindowIdentity,
  isCandidateFeatureWindow,
  isEligibleFeatureWindow,
} from "./WindowIdentity.sys.mts";
export { isEligibleM0MainWindowForTests } from "./WindowIdentity.sys.mts";
import type {
  HubGenerationLease,
  HubHostClaim,
  HubLiveDocument,
} from "./HubRegistryTypes.ts";
import type {
  FeatureDefinition,
  FixtureVersion,
  PinnedFixture,
} from "./FeatureHostTypes.ts";
import { M0RecordCommitFailure } from "./M0FeatureHostAdapters.ts";
import { createM0EmptySignedRecord } from "./M0SignedRecord.ts";
import { featurePackagePolicyFingerprint } from "./FeaturePackagePolicyFingerprint.ts";
import { evaluateStarlightHubPanelMenuRuntimeGate } from "./FeatureHostRuntimeGate.sys.mts";
import { SignedFeaturePackageProvider } from "./SignedFeaturePackageProvider.ts";
import { starlightHubPanelMenuCapabilitiesAllowed } from "./StarlightHubPanelMenuCapabilities.ts";
import type { FeaturePackageCache } from "./package/types.ts";
import { M3cIdentityCatalog } from "./M3cSignedJournal.ts";
import {
  type M0ProviderBlockReason,
  M0ProviderInfrastructureFailure,
} from "./M0ProviderFailure.ts";
export { M0ProviderInfrastructureFailure } from "./M0ProviderFailure.ts";
export type { M0ProviderBlockReason } from "./M0ProviderFailure.ts";
import type {
  M0IdentityCatalog,
  M0PackageProvider,
  M0PreparedRecordWrite,
  M0RecordStoreAdapter,
} from "./M0FeatureHostAdapters.types.ts";
import { recordM3cCleanupEvidence } from "./M3cCleanupEvidence.ts";
import {
  type Cleanup,
  type DisposeReport,
  isLifecycleDeadline,
  isResourceLimit,
  type M0Lifecycle,
  M0ModuleHost,
  M0RecoveryDeadline,
  withM0Deadline,
} from "./M0ModuleHost.sys.mts";

import { HOST_BUILD_ID, HOST_SCHEMA } from "./FeatureHostBuild.ts";
import type { WindowPolicyLease } from "./WindowPlacementRegistry.types.ts";

const M0_FEATURE_ID = "experimental-local-sample";

function windowPlacementCapability<P extends string>(
  name: string,
  isPlacement: (value: unknown) => value is P,
  publish: (
    window: Window,
    placement: P,
    onFailedUndo: () => void,
    current: () => boolean,
  ) => WindowPolicyLease,
  field: "placement" | "visibility" | "mode" = "placement",
) {
  return {
    label: `${name} ${field}`,
    field,
    publisher(value: unknown) {
      if (!isPlacement(value)) {
        throw new Error(`invalid ${name} ${field} registration`);
      }
      return (
        window: Window,
        onFailedUndo: () => void,
        current: () => boolean,
      ) => publish(window, value, onFailedUndo, current);
    },
  };
}

// Each feature can register only its own enum on its own window registry.
const PLACEMENT_CAPABILITIES = new Map<
  string,
  ReturnType<typeof windowPlacementCapability>
>([
  [
    FINDBAR_PLACEMENT_FEATURE_ID,
    windowPlacementCapability(
      "findbar",
      isFindbarPlacement,
      publishFindbarPlacement,
    ),
  ],
  [
    MULTIROW_NEWTAB_FEATURE_ID,
    windowPlacementCapability(
      "multirow newtab",
      isMultirowNewtabPlacement,
      publishMultirowNewtabPlacement,
    ),
  ],
  [
    FORWARD_BUTTON_VISIBILITY_FEATURE_ID,
    windowPlacementCapability(
      "forward button",
      isForwardButtonVisibility,
      publishForwardButtonVisibility,
      "visibility",
    ),
  ],
  [
    BACK_BUTTON_VISIBILITY_FEATURE_ID,
    windowPlacementCapability(
      "back button",
      isBackButtonVisibility,
      publishBackButtonVisibility,
      "visibility",
    ),
  ],
  [
    TAB_STRIP_WHEEL_GUARD_FEATURE_ID,
    windowPlacementCapability(
      "tab strip wheel guard",
      isTabStripWheelGuardPolicy,
      publishTabStripWheelGuard,
      "mode",
    ),
  ],
]);
// Colocated tests can be served by Vite in development mode. Check the
// compiled host's build mode even when the caller is served separately.
export const FEATURE_HOST_TEST_BUILD = import.meta.env.MODE === "dev" ||
  import.meta.env.MODE === "test";
const FEATURE_HOST_STARLIGHT_BUILD =
  import.meta.env.NORA_FEATURE_HOST_STARLIGHT === "true";

// The recovery clock can be injected to test deadlines. Sampling it for
// diagnostics would change the behavior being measured.
function activationClock(): number | undefined {
  if (!FEATURE_HOST_TEST_BUILD) return;
  try {
    const mode = Services.prefs.getStringPref("nora.startup.mode", "");
    if (mode !== "test" && mode !== "dev") return;
    const now = (ChromeUtils as typeof ChromeUtils & { now(): number }).now();
    if (Number.isFinite(now) && now >= 0) return now;
  } catch {
    // No diagnostic clock is required for activation.
  }
}

const HOST_CAPABILITIES = new Set([
  "window-marker",
  "hub-pages",
  "app-menu",
  ...PLACEMENT_CAPABILITIES.keys(),
]);
const ROOT = PathUtils.join(PathUtils.profileDir, "floorp-hotfix-m0");
const HUB_PANEL_MENU_ROOT = PathUtils.join(
  PathUtils.profileDir,
  "floorp-feature-hub-panel-menu",
);
export const STARLIGHT_SIGNED_HUB_PANEL_MENU_ROOT = PathUtils.join(
  PathUtils.profileDir,
  "floorp-starlight-feature-host-v1",
  HUB_PANEL_MENU_FEATURE_ID,
);
const TEST_ROOT = PathUtils.join(
  PathUtils.profileDir,
  "floorp-hotfix-m0-tests",
);
const SIGNED_TEST_ROOT = PathUtils.join(
  PathUtils.profileDir,
  "floorp-hotfix-signed-tests-v1",
);
const SIGNED_TEST_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Operation = "install" | "enable" | "disable" | "update" | "rollback";
type RequestOperation = Operation | "startup_recovery";
type PendingPhase = "PREPARED" | "OLD_STOPPED" | "CANDIDATE_READY";
type OutcomeStatus =
  | "pending"
  | "committed_pending_publish"
  | "succeeded"
  | "failed_restored"
  | "failed_quarantined"
  | "storage_failed";

interface Descriptor {
  featureId: string;
  op: RequestOperation;
  expectedRevision: number | null;
  target: string | null;
  recoveryEpoch: string | null;
  normalizedInput: string;
}

type RetryRequest = Readonly<
  Pick<Descriptor, "featureId" | "op" | "expectedRevision" | "target">
>;

// For management requests isDescriptor derives normalizedInput from the
// operation and target and requires a null recovery epoch. Startup recovery
// belongs to Core and cannot be retried as a management operation.
function matchesRetry(stored: Descriptor, expected: RetryRequest): boolean {
  return stored.op !== "startup_recovery" &&
    stored.featureId === expected.featureId && stored.op === expected.op &&
    stored.expectedRevision === expected.expectedRevision &&
    stored.target === expected.target;
}

// Counts include the active operation. Reserve room for a stop and a retry,
// and keep Core's own quarantine write independent of both request budgets.
const QUEUE_LIMITS = { normal: 16, disable: 2, quarantine: 1 } as const;
// Trial bounds for post-publication attachments. A retired generation can
// still have replies in flight. Count those until they drain, but leave
// one full set of slots available for the new owner. Never allocate another
// set on every replacement if multiple old generations are still draining.
// Initial windows remain subject to the transaction's own readiness rules.
const LATE_WINDOW_LIMIT = 4;
const LATE_WINDOW_HOST_LIMIT = 2 * LATE_WINDOW_LIMIT;

// No activation or retry is admitted during this final cleanup window.
// Only an already exhausted recovery can persist its quarantine receipt.
const RECOVERY_QUARANTINE_WRITE_MS = 2_000;

type QueueCommand =
  | { kind: "normal" | "disable"; txId: string; request: Descriptor }
  | { kind: "quarantine" };

interface Outcome {
  txId: string;
  request: Descriptor;
  status: OutcomeStatus;
  selectedVersion: string | null;
}

interface M0Record {
  schemaVersion: 2;
  featureId: string;
  desiredEnabled: boolean;
  selectedVersion: string | null;
  selectedDigest: string | null;
  selectedHealth: "verified" | "unverified";
  selectedHealthBuild: { hostBuildId: string; runtimeBuildId: string } | null;
  rollbackVersion: string | null;
  rollbackDigest: string | null;
  rollbackHealthBuild: { hostBuildId: string; runtimeBuildId: string } | null;
  stateRevision: number;
  pending: PendingTransaction | null;
  attempt: AttemptEpisode | null;
  blockedReason: string | null;
  recentOutcomes: Outcome[];
  lastOutcome: Outcome | null;
}

interface RecordSnapshot {
  selectedVersion: string | null;
  selectedDigest: string | null;
  selectedHealth: "verified" | "unverified";
  selectedHealthBuild: M0Record["selectedHealthBuild"];
  rollbackVersion: string | null;
  rollbackDigest: string | null;
  rollbackHealthBuild: M0Record["rollbackHealthBuild"];
  desiredEnabled: boolean;
}

interface PendingTransaction {
  op: RequestOperation;
  txId: string;
  request: Descriptor;
  before: RecordSnapshot;
  targetVersion: string | null;
  targetDigest: string | null;
  phase: PendingPhase;
}

interface AttemptEpisode {
  recoveryEpoch: string;
  originTxId: string;
  request: Descriptor;
  targetDigest: string;
  attemptedDigests: string[];
  rejectedDigests: string[];
}

// Gecko or an in-flight delivery can keep an observer after removal.
// Make each subscription single-use and disconnect it before any native
// call, without leaving a reference from the old observer to the host.
function windowSubscription() {
  let receive:
    | ((subject: nsISupports | null, topic: string) => void)
    | undefined;
  const observer: nsIObserver = {
    observe: (subject: nsISupports | null, topic: string) =>
      receive?.(subject, topic),
  };
  return {
    observer,
    topics: new Set<string>(),
    setReceiver(callback: typeof receive) {
      receive = callback;
    },
  };
}

interface WindowEntry {
  readonly id: string;
  readonly window: Window;
  readonly document: Document;
  readonly onPageHide: EventListener;
  closedByGecko?: true;
}

interface WindowAttachGate {
  windowId: string;
  entered(): void;
  promise: Promise<void>;
}

interface WriteFaultPlan {
  mode: "before_replace" | "after_replace";
  skip: number;
}

export type M0DurableWriteObserverForTests = (
  snapshot: Readonly<Record<string, unknown>>,
) => Promise<void>;

export interface M0FeatureHostTestOptions {
  afterDurableWriteForTests?: M0DurableWriteObserverForTests;
  recoveryNowForTests?: () => number;
  excludeWindowsForTests?: boolean;
  onlyWindowsForTests?: readonly Window[];
  hubRegistryForTests?: HubRegistry;
  appMenuRegistryForTests?: AppMenuRegistry;
  hubPublicationTimeoutMsForTests?: number;
  appMenuPublicationTimeoutMsForTests?: number;
}

interface M0SignedExecutionOpenOptions {
  readonly recoveryDeadline?: number;
  readonly activationAllowed?: () => boolean;
  readonly onActiveQuarantine?: () => void;
  readonly isolatedWindowPolicyForTests?: boolean;
  readonly testId?: string;
  readonly definitionFingerprint: string;
  readonly identityCatalog: M0IdentityCatalog;
  readonly packageProvider: M0PackageProvider;
  readonly recordStore: M0RecordStoreAdapter;
  readonly initializeJournal?: (check: () => void) => Promise<void>;
  readonly testOptions?: M0FeatureHostTestOptions;
  readonly onEngineCreated?: (host: M0FeatureHost) => void;
  readonly onOpeningDrain?: (drain: Promise<void>) => void;
  readonly failAfterRecoveryForTests?: boolean;
}

export interface M0SignedHostOpenOptions extends M0SignedExecutionOpenOptions {
  readonly testId: string;
}

// Production signed opening deliberately has no test hooks, no caller policy
// and no caller source. Core derives the verifying provider from the embedded
// gate policy itself; M0 still performs its own root, feature, compile-time
// product, startup activation and journal validation.
export interface M0ProductionSignedHostOpenOptions {
  readonly activationAllowed: () => boolean;
  readonly onActiveQuarantine?: () => void;
  readonly rootPath: string;
  readonly definitionFingerprint: string;
  readonly identityCatalog: M3cIdentityCatalog;
  readonly packageCache: FeaturePackageCache;
  readonly recordStore: M0RecordStoreAdapter;
  readonly initializeJournal?: (check: () => void) => Promise<void>;
}

export interface M0QuiescenceResult {
  readonly proven: boolean;
  readonly evidence: readonly string[];
}

const owners = new Map<string, M0FeatureHost>();
const openingHosts = new Map<string, Promise<M0FeatureHost>>();
const openingDefinitions = new Map<string, string>();
let m0PayloadEvaluations = 0;

export function m0PayloadEvaluationsForTests(): number {
  return m0PayloadEvaluations;
}

export function hasUnfinishedM0FinalizationForTests(
  pendingTxId: string | null,
  terminalTxId: string | null,
  terminalStatus: string | null,
  txId: string,
): boolean {
  if (terminalTxId === txId) {
    return terminalStatus === "pending" ||
      terminalStatus === "committed_pending_publish";
  }
  return pendingTxId === txId;
}

function detachedOutcome(outcome: Outcome): Outcome {
  return JSON.parse(JSON.stringify(outcome)) as Outcome;
}

function isM0WindowCandidate(window: Window): boolean {
  return isCandidateFeatureWindow(window);
}

function isEligibleM0Window(window: Window): boolean {
  return isEligibleFeatureWindow(window);
}

function isM0DelayedStartupFinished(window: Window): boolean {
  return (window as Window & {
    gBrowserInit?: { delayedStartupFinished?: boolean };
  }).gBrowserInit?.delayedStartupFinished === true;
}

class StorageFailure extends Error {
  constructor(readonly uncertain = true) {
    super("storage_failed");
    this.name = "StorageFailure";
  }
}

// Losing the trial grant during recovery says nothing about the eligibility
// of the selected package or its fallback. Leave the reservation resumable.
export class M0RecoveryPermissionLost extends Error {}

function pinnedIdentityCatalog(
  definition: FeatureDefinition,
): M0IdentityCatalog {
  return {
    featureId: definition.featureId,
    hasVersion: (version) => Object.hasOwn(definition.fixtures, version),
    digestForVersion: (version) => definition.fixtures[version]?.digest ?? null,
    hasDigest: (digestValue) =>
      Object.values(definition.fixtures).some((fixture) =>
        fixture.digest === digestValue
      ),
    compatibilityForVersion: (version) =>
      definition.fixtures[version]?.compatibility ?? null,
  };
}

function defaultRecord(definition: FeatureDefinition): M0Record {
  return {
    schemaVersion: 2,
    featureId: definition.featureId,
    desiredEnabled: false,
    selectedVersion: null,
    selectedDigest: null,
    selectedHealth: "unverified",
    selectedHealthBuild: null,
    rollbackVersion: null,
    rollbackDigest: null,
    rollbackHealthBuild: null,
    stateRevision: 0,
    pending: null,
    attempt: null,
    blockedReason: null,
    recentOutcomes: [],
    lastOutcome: null,
  };
}

function snapshotRecord(record: M0Record): RecordSnapshot {
  return {
    selectedVersion: record.selectedVersion,
    selectedDigest: record.selectedDigest,
    selectedHealth: record.selectedHealth,
    selectedHealthBuild: record.selectedHealthBuild,
    rollbackVersion: record.rollbackVersion,
    rollbackDigest: record.rollbackDigest,
    rollbackHealthBuild: record.rollbackHealthBuild,
    desiredEnabled: record.desiredEnabled,
  };
}

function withSnapshot(
  record: M0Record,
  snapshot: RecordSnapshot,
): M0Record {
  return { ...record, ...snapshot };
}

function isVersion(
  value: unknown,
  catalog: M0IdentityCatalog,
): value is string {
  return typeof value === "string" &&
    catalog.hasVersion(value);
}

function isTxId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 &&
    /^[A-Za-z0-9._:-]+$/.test(value);
}

function isKnownDigest(
  value: unknown,
  catalog: M0IdentityCatalog,
): value is string {
  return typeof value === "string" && catalog.hasDigest(value);
}

function isOperation(value: unknown): value is RequestOperation {
  return value === "install" || value === "enable" || value === "disable" ||
    value === "update" || value === "rollback" ||
    value === "startup_recovery";
}

function hasExactKeys(value: object, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length &&
    actual.every((key) => keys.includes(key));
}

function isDescriptor(
  value: unknown,
  catalog: M0IdentityCatalog,
): value is Descriptor {
  if (
    typeof value !== "object" || value === null ||
    !hasExactKeys(value, [
      "featureId",
      "op",
      "expectedRevision",
      "target",
      "recoveryEpoch",
      "normalizedInput",
    ])
  ) return false;
  const descriptor = value as Partial<Descriptor>;
  if (
    descriptor.featureId !== catalog.featureId ||
    !isOperation(descriptor.op) ||
    !(descriptor.expectedRevision === null ||
      (typeof descriptor.expectedRevision === "number" &&
        Number.isSafeInteger(descriptor.expectedRevision) &&
        descriptor.expectedRevision >= 0)) ||
    !(descriptor.target === null || isVersion(descriptor.target, catalog)) ||
    !(descriptor.recoveryEpoch === null || isTxId(descriptor.recoveryEpoch)) ||
    typeof descriptor.normalizedInput !== "string" ||
    descriptor.normalizedInput.length > 256
  ) return false;
  if (descriptor.op === "startup_recovery") {
    return descriptor.expectedRevision === null && descriptor.target === null &&
      descriptor.recoveryEpoch !== null &&
      descriptor.normalizedInput ===
        `startup_recovery:${descriptor.recoveryEpoch}`;
  }
  return descriptor.expectedRevision !== null &&
    descriptor.recoveryEpoch === null &&
    (descriptor.op === "install" || descriptor.op === "update"
      ? descriptor.target !== null
      : descriptor.target === null) &&
    descriptor.normalizedInput ===
      `${descriptor.op}:${descriptor.target ?? "none"}`;
}

function isOutcome(
  value: unknown,
  catalog: M0IdentityCatalog,
): value is Outcome {
  if (
    typeof value !== "object" || value === null ||
    !hasExactKeys(value, ["txId", "request", "status", "selectedVersion"])
  ) return false;
  const outcome = value as Partial<Outcome>;
  return isTxId(outcome.txId) &&
    isDescriptor(outcome.request, catalog) &&
    (outcome.status === "pending" ||
      outcome.status === "committed_pending_publish" ||
      outcome.status === "succeeded" ||
      outcome.status === "failed_restored" ||
      outcome.status === "failed_quarantined" ||
      outcome.status === "storage_failed") &&
    (outcome.selectedVersion === null ||
      isVersion(outcome.selectedVersion, catalog));
}

function isHealthBuild(
  value: unknown,
): value is M0Record["selectedHealthBuild"] {
  if (value === null) return true;
  if (
    typeof value !== "object" || value === null ||
    !hasExactKeys(value, ["hostBuildId", "runtimeBuildId"])
  ) return false;
  const build = value as { hostBuildId?: unknown; runtimeBuildId?: unknown };
  return typeof build.hostBuildId === "string" &&
    build.hostBuildId.length > 0 && build.hostBuildId.length <= 128 &&
    typeof build.runtimeBuildId === "string" &&
    build.runtimeBuildId.length > 0 && build.runtimeBuildId.length <= 128;
}

function sameHealthBuild(
  a: M0Record["selectedHealthBuild"],
  b: M0Record["selectedHealthBuild"],
): boolean {
  return a === b || (a !== null && b !== null &&
    a.hostBuildId === b.hostBuildId && a.runtimeBuildId === b.runtimeBuildId);
}

function isSnapshot(
  value: unknown,
  catalog: M0IdentityCatalog,
): value is RecordSnapshot {
  if (
    typeof value !== "object" || value === null ||
    !hasExactKeys(value, [
      "selectedVersion",
      "selectedDigest",
      "selectedHealth",
      "selectedHealthBuild",
      "rollbackVersion",
      "rollbackDigest",
      "rollbackHealthBuild",
      "desiredEnabled",
    ])
  ) return false;
  const snapshot = value as Partial<RecordSnapshot>;
  return typeof snapshot.desiredEnabled === "boolean" &&
    (snapshot.selectedVersion === null ||
      isVersion(snapshot.selectedVersion, catalog)) &&
    (snapshot.rollbackVersion === null ||
      isVersion(snapshot.rollbackVersion, catalog)) &&
    (snapshot.selectedDigest === null ||
      isKnownDigest(snapshot.selectedDigest, catalog)) &&
    (snapshot.rollbackDigest === null ||
      isKnownDigest(snapshot.rollbackDigest, catalog)) &&
    (snapshot.selectedHealth === "verified" ||
      snapshot.selectedHealth === "unverified") &&
    isHealthBuild(snapshot.selectedHealthBuild) &&
    isHealthBuild(snapshot.rollbackHealthBuild) &&
    ((snapshot.selectedVersion === null) ===
      (snapshot.selectedDigest === null)) &&
    ((snapshot.rollbackVersion === null) ===
      (snapshot.rollbackDigest === null)) &&
    (snapshot.selectedVersion !== null ||
      (snapshot.selectedHealth === "unverified" &&
        snapshot.selectedHealthBuild === null)) &&
    ((snapshot.selectedHealth === "verified") ===
      (snapshot.selectedHealthBuild !== null)) &&
    ((snapshot.rollbackVersion === null) ===
      (snapshot.rollbackHealthBuild === null)) &&
    (snapshot.selectedVersion === null ||
      snapshot.selectedDigest ===
        catalog.digestForVersion(snapshot.selectedVersion)) &&
    (snapshot.rollbackVersion === null ||
      snapshot.rollbackDigest ===
        catalog.digestForVersion(snapshot.rollbackVersion));
}

function isPending(
  value: unknown,
  catalog: M0IdentityCatalog,
): value is PendingTransaction {
  if (
    typeof value !== "object" || value === null ||
    !hasExactKeys(value, [
      "op",
      "txId",
      "request",
      "before",
      "targetVersion",
      "targetDigest",
      "phase",
    ])
  ) return false;
  const pending = value as Partial<PendingTransaction>;
  return isOperation(pending.op) && isTxId(pending.txId) &&
    isDescriptor(pending.request, catalog) &&
    pending.request.op === pending.op &&
    isSnapshot(pending.before, catalog) &&
    (pending.targetVersion === null ||
      isVersion(pending.targetVersion, catalog)) &&
    (pending.targetDigest === null ||
      isKnownDigest(pending.targetDigest, catalog)) &&
    pending.targetVersion !== null && pending.targetDigest !== null &&
    (pending.targetVersion === null ||
      pending.targetDigest ===
        catalog.digestForVersion(pending.targetVersion)) &&
    (pending.phase === "PREPARED" || pending.phase === "OLD_STOPPED" ||
      pending.phase === "CANDIDATE_READY");
}

function isAttemptEpisode(
  value: unknown,
  catalog: M0IdentityCatalog,
): value is AttemptEpisode {
  if (
    typeof value !== "object" || value === null ||
    !hasExactKeys(value, [
      "recoveryEpoch",
      "originTxId",
      "request",
      "targetDigest",
      "attemptedDigests",
      "rejectedDigests",
    ])
  ) return false;
  const episode = value as Partial<AttemptEpisode>;
  if (
    !isTxId(episode.recoveryEpoch) || !isTxId(episode.originTxId) ||
    !isDescriptor(episode.request, catalog) ||
    !isKnownDigest(episode.targetDigest, catalog) ||
    !Array.isArray(episode.attemptedDigests) ||
    !Array.isArray(episode.rejectedDigests) ||
    episode.attemptedDigests.length > 2 || episode.rejectedDigests.length > 2 ||
    !episode.attemptedDigests.every((entry) => isKnownDigest(entry, catalog)) ||
    !episode.rejectedDigests.every((entry) => isKnownDigest(entry, catalog))
  ) return false;
  const attempted = episode.attemptedDigests;
  const rejected = episode.rejectedDigests;
  return new Set(attempted).size === attempted.length &&
    new Set(rejected).size === rejected.length &&
    attempted.length + rejected.length <= 2 &&
    !attempted.some((digestValue) => rejected.includes(digestValue)) &&
    (episode.request.op !== "startup_recovery" ||
      episode.request.recoveryEpoch === episode.recoveryEpoch);
}

function validateRecord(
  value: unknown,
  catalog: M0IdentityCatalog,
): M0Record {
  if (typeof value !== "object" || value === null) {
    throw new Error("invalid M0 state record");
  }
  const record = value as Partial<M0Record>;
  const revision = record.stateRevision ?? -1;
  // Admission requires the current revision. Even PREPARED advances it
  // once, and later recovery or health invalidation can advance it again.
  // Internal startup recovery is the only request without a revision.
  const invalidRevision = ({ expectedRevision }: Descriptor) =>
    expectedRevision !== null && expectedRevision >= revision;
  const keys = [
    "schemaVersion",
    "featureId",
    "desiredEnabled",
    "selectedVersion",
    "selectedDigest",
    "selectedHealth",
    "selectedHealthBuild",
    "rollbackVersion",
    "rollbackDigest",
    "rollbackHealthBuild",
    "stateRevision",
    "pending",
    "attempt",
    "blockedReason",
    "recentOutcomes",
    "lastOutcome",
  ];
  if (
    Object.keys(value).some((key) => !keys.includes(key)) ||
    record.schemaVersion !== 2 ||
    record.featureId !== catalog.featureId ||
    typeof record.desiredEnabled !== "boolean" ||
    !Number.isSafeInteger(revision) || revision < 0 ||
    !(record.selectedVersion === null ||
      isVersion(record.selectedVersion, catalog)) ||
    !(record.rollbackVersion === null ||
      isVersion(record.rollbackVersion, catalog)) ||
    !(record.selectedDigest === null ||
      typeof record.selectedDigest === "string") ||
    !(record.rollbackDigest === null ||
      typeof record.rollbackDigest === "string") ||
    (record.selectedHealth !== "verified" &&
      record.selectedHealth !== "unverified") ||
    !isHealthBuild(record.selectedHealthBuild) ||
    !isHealthBuild(record.rollbackHealthBuild) ||
    (record.selectedHealth === "verified") !==
      (record.selectedHealthBuild !== null) ||
    (record.rollbackVersion === null) !==
      (record.rollbackHealthBuild === null) ||
    !Array.isArray(record.recentOutcomes) ||
    record.recentOutcomes.length > 32 ||
    !record.recentOutcomes.every((entry) => isOutcome(entry, catalog)) ||
    record.recentOutcomes.some((outcome) =>
      invalidRevision(outcome.request) || outcome.status === "pending" ||
      outcome.status === "committed_pending_publish" ||
      outcome.status === "storage_failed"
    ) ||
    !(record.lastOutcome === null ||
      isOutcome(record.lastOutcome, catalog)) ||
    (record.lastOutcome !== null &&
      (invalidRevision(record.lastOutcome.request) ||
        record.lastOutcome.status === "pending" ||
        record.lastOutcome.status === "storage_failed")) ||
    !(record.pending === null || isPending(record.pending, catalog)) ||
    !(record.attempt === null ||
      isAttemptEpisode(record.attempt, catalog)) ||
    !(record.blockedReason === null ||
      typeof record.blockedReason === "string" &&
        record.blockedReason.length > 0 &&
        record.blockedReason.length <= 128) ||
    (record.selectedVersion === null) !== (record.selectedDigest === null) ||
    (record.selectedVersion === null &&
      (record.selectedHealth !== "unverified" ||
        record.selectedHealthBuild !== null)) ||
    (record.rollbackVersion === null) !== (record.rollbackDigest === null) ||
    (record.selectedVersion !== null &&
      record.selectedDigest !==
        catalog.digestForVersion(record.selectedVersion)) ||
    (record.rollbackVersion !== null &&
      record.rollbackDigest !==
        catalog.digestForVersion(record.rollbackVersion)) ||
    (record.desiredEnabled && record.selectedVersion === null) ||
    // Disable saves false atomically with PREPARED. An enabled bit here
    // would turn a stop into a recovery activation.
    (record.desiredEnabled && record.pending?.op === "disable") ||
    // Stopping preserves the selection. Only compare the terminal stop:
    // an inactive update may later archive it and select a different build.
    (record.pending === null &&
      record.lastOutcome?.request.op === "disable" &&
      record.lastOutcome.status === "succeeded" &&
      (record.desiredEnabled || record.selectedVersion === null ||
        record.lastOutcome.selectedVersion !== record.selectedVersion)) ||
    (record.pending !== null &&
      (invalidRevision(record.pending.request) ||
        record.pending.txId === "" ||
        record.pending.request.op === "startup_recovery" &&
          record.pending.request.recoveryEpoch !== record.pending.txId)) ||
    // OLD_STOPPED reserves an episode. CANDIDATE_READY is written only
    // after the target has consumed its attempt, even on republication.
    (record.pending && record.pending.phase !== "PREPARED" &&
      record.attempt === null) ||
    (record.pending?.phase === "CANDIDATE_READY" &&
      !record.attempt?.attemptedDigests.includes(
        record.attempt.targetDigest,
      )) ||
    (record.pending !== null && record.attempt !== null &&
      (record.attempt.originTxId !== record.pending.txId ||
        record.attempt.targetDigest !== record.pending.targetDigest ||
        JSON.stringify(record.attempt.request) !==
          JSON.stringify(record.pending.request))) ||
    (record.pending === null && record.attempt !== null &&
      (record.lastOutcome?.txId !== record.attempt.originTxId ||
        JSON.stringify(record.lastOutcome.request) !==
          JSON.stringify(record.attempt.request) ||
        record.lastOutcome.status !== "committed_pending_publish" &&
          record.lastOutcome.status !== "failed_quarantined")) ||
    (record.lastOutcome?.status === "committed_pending_publish" &&
      (record.attempt === null ||
        record.attempt.originTxId !== record.lastOutcome.txId ||
        JSON.stringify(record.attempt.request) !==
          JSON.stringify(record.lastOutcome.request) ||
        record.lastOutcome.selectedVersion === null ||
        record.lastOutcome.selectedVersion !== record.selectedVersion ||
        (!record.pending &&
          record.attempt.targetDigest !== record.selectedDigest) ||
        !record.attempt.attemptedDigests.includes(
          catalog.digestForVersion(record.lastOutcome.selectedVersion) ?? "",
        ))) ||
    (record.lastOutcome?.status === "failed_quarantined" &&
      record.blockedReason === null)
  ) throw new Error("invalid M0 state record");
  // Selecting another version while stopped archives the disable receipt
  // without changing intent. Only use retained evidence. A later enable
  // has its own receipt and may itself have recovered to another version.
  if (record.desiredEnabled && record.lastOutcome) {
    const intent = [...record.recentOutcomes, record.lastOutcome].findLast(
      ({ request }) => request.op !== "update" && request.op !== "rollback",
    );
    if (intent?.request.op === "disable" && intent.status === "succeeded") {
      throw new Error("invalid M0 state record");
    }
  }
  const pending = record.pending;
  if (pending?.op === "disable") {
    // A disable persists the existing selection and its fallback unchanged.
    // Unlike an activation, it never reserves an attempt or advances phases.
    const { before, request } = pending;
    // Older hosts could stop after downgrading the root health on a new
    // build, one revision after PREPARED. Only the root proof is retained.
    const interruptedDowngrade = request.expectedRevision !== null &&
      record.stateRevision === request.expectedRevision + 2 &&
      before.selectedHealth === "verified" &&
      record.selectedHealth === "unverified";
    if (
      !before.desiredEnabled || pending.phase !== "PREPARED" ||
      record.attempt !== null ||
      pending.targetVersion !== record.selectedVersion ||
      pending.targetDigest !== record.selectedDigest ||
      before.selectedVersion !== record.selectedVersion ||
      before.selectedDigest !== record.selectedDigest ||
      before.rollbackVersion !== record.rollbackVersion ||
      before.rollbackDigest !== record.rollbackDigest ||
      !sameHealthBuild(
        before.rollbackHealthBuild,
        record.rollbackHealthBuild,
      ) ||
      (!interruptedDowngrade &&
        (before.selectedHealth !== record.selectedHealth ||
          !sameHealthBuild(
            before.selectedHealthBuild,
            record.selectedHealthBuild,
          )))
    ) throw new Error("invalid M0 state record");
  }
  // Replay must resolve to one transaction, independent of lookup order.
  // Recovery can retain committed_pending_publish alongside the same
  // pending request. The attempt and both requests were matched above.
  const ids = record.recentOutcomes.map((outcome) => outcome.txId);
  if (record.lastOutcome) ids.push(record.lastOutcome.txId);
  if (
    record.pending && record.lastOutcome?.status !== "committed_pending_publish"
  ) {
    ids.push(record.pending.txId);
  }
  if (new Set(ids).size !== ids.length) {
    throw new Error("invalid M0 state record");
  }
  return record as M0Record;
}

async function digest(source: string): Promise<string> {
  const bytes = new TextEncoder().encode(source);
  const data = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(data).set(bytes);
  const result = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(result)].map((byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

function snapshotFeatureDefinition(input: unknown): FeatureDefinition {
  if (
    typeof input !== "object" || input === null ||
    (!hasExactKeys(input, ["featureId", "fixtures"]) &&
      !hasExactKeys(input, ["featureId", "fixtures", "initialState"]))
  ) throw new Error("invalid feature definition");
  const value = input as Partial<FeatureDefinition>;
  const featureId = value.featureId;
  if (
    typeof featureId !== "string" ||
    !isHubIdentifier(featureId) ||
    typeof value.fixtures !== "object" || value.fixtures === null ||
    Array.isArray(value.fixtures)
  ) throw new Error("invalid feature definition");
  const fixtures: Record<string, PinnedFixture<string>> = Object.create(null);
  const entries = Object.entries(value.fixtures);
  if (entries.length === 0 || entries.length > 32) {
    throw new Error("invalid feature catalog");
  }
  for (const [version, candidate] of entries) {
    if (
      !/^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$/.test(version) ||
      typeof candidate !== "object" || candidate === null ||
      !hasExactKeys(candidate, ["version", "digest", "source", "compatibility"])
    ) throw new Error("invalid feature package definition");
    const fixture = candidate as Partial<PinnedFixture<string>>;
    const compatibility = fixture.compatibility;
    if (
      fixture.version !== version ||
      typeof fixture.digest !== "string" ||
      !/^[0-9a-f]{64}$/.test(fixture.digest) ||
      typeof fixture.source !== "string" || fixture.source.length === 0 ||
      fixture.source.length > 131_072 ||
      typeof compatibility !== "object" || compatibility === null ||
      !hasExactKeys(compatibility, [
        "hostSchema",
        "hostBuildId",
        "runtimeBuildIds",
        "capabilities",
      ])
    ) throw new Error("invalid feature package definition");
    const runtimeBuildIds = compatibility.runtimeBuildIds;
    const capabilities = compatibility.capabilities;
    if (
      compatibility.hostSchema !== HOST_SCHEMA ||
      compatibility.hostBuildId !== HOST_BUILD_ID ||
      !Array.isArray(runtimeBuildIds) || runtimeBuildIds.length === 0 ||
      runtimeBuildIds.length > 16 ||
      !runtimeBuildIds.every((buildId) =>
        typeof buildId === "string" && buildId.length > 0 &&
        buildId.length <= 128
      ) || new Set(runtimeBuildIds).size !== runtimeBuildIds.length ||
      !Array.isArray(capabilities) ||
      capabilities.length > HOST_CAPABILITIES.size ||
      !capabilities.every((capability) =>
        typeof capability === "string" &&
        isFeatureCapabilityAllowed(featureId, capability)
      ) || new Set(capabilities).size !== capabilities.length
    ) throw new Error("invalid feature compatibility metadata");
    const immutableCompatibility = Object.freeze({
      hostSchema: compatibility.hostSchema,
      hostBuildId: compatibility.hostBuildId,
      runtimeBuildIds: Object.freeze([...runtimeBuildIds]),
      capabilities: Object.freeze([...capabilities]),
    });
    fixtures[version] = Object.freeze({
      version: fixture.version,
      digest: fixture.digest,
      source: fixture.source,
      compatibility: immutableCompatibility,
    });
  }
  let initialState: FeatureDefinition["initialState"];
  if ("initialState" in value) {
    const candidate = value.initialState;
    if (
      typeof candidate !== "object" || candidate === null ||
      !hasExactKeys(candidate, ["version", "enabled"]) ||
      typeof candidate.version !== "string" ||
      !Object.hasOwn(fixtures, candidate.version) ||
      typeof candidate.enabled !== "boolean"
    ) throw new Error("invalid feature initial state");
    initialState = Object.freeze({
      version: candidate.version,
      enabled: candidate.enabled,
    });
  }
  return Object.freeze({
    featureId,
    fixtures: Object.freeze(fixtures),
    ...(initialState ? { initialState } : {}),
  });
}

function featureDefinitionFingerprint(definition: FeatureDefinition): string {
  return JSON.stringify({
    featureId: definition.featureId,
    initialState: definition.initialState
      ? [definition.initialState.version, definition.initialState.enabled]
      : null,
    fixtures: Object.keys(definition.fixtures).sort().map((version) => {
      const fixture = definition.fixtures[version];
      return [
        version,
        fixture.version,
        fixture.digest,
        fixture.source,
        fixture.compatibility.hostSchema,
        fixture.compatibility.hostBuildId,
        fixture.compatibility.runtimeBuildIds,
        fixture.compatibility.capabilities,
      ];
    }),
  });
}

const M0_FEATURE_DEFINITION = snapshotFeatureDefinition({
  featureId: M0_FEATURE_ID,
  fixtures: { ...M0_FIXTURES, ...HUB_FIXTURES },
});
const M0_DEFINITION_FINGERPRINT = featureDefinitionFingerprint(
  M0_FEATURE_DEFINITION,
);
const HUB_PANEL_MENU_DEFINITION = snapshotFeatureDefinition(
  hubPanelMenuDefinition,
);
const HUB_PANEL_MENU_DEFINITION_FINGERPRINT = featureDefinitionFingerprint(
  HUB_PANEL_MENU_DEFINITION,
);
function builtInWindowPolicy<D extends FeatureDefinition>(
  authored: D,
  experimentEnabled: () => boolean,
  processPref: string,
) {
  const definition = snapshotFeatureDefinition(authored);
  return {
    authored,
    processPref,
    definition,
    root: PathUtils.join(
      PathUtils.profileDir,
      `floorp-feature-${definition.featureId}`,
    ),
    fingerprint: featureDefinitionFingerprint(definition),
    experimentEnabled,
  };
}
const FINDBAR_POLICY = builtInWindowPolicy(
  findbarPlacementDefinition,
  findbarPlacementExperimentEnabled,
  "nora.dev.findbar_placement_process",
);
const MULTIROW_POLICY = builtInWindowPolicy(
  multirowNewtabDefinition,
  multirowNewtabPlacementExperimentEnabled,
  "nora.dev.multirow_newtab_process",
);
const FORWARD_POLICY = builtInWindowPolicy(
  forwardButtonDefinition,
  forwardButtonVisibilityExperimentEnabled,
  "nora.dev.forward_button_visibility_process",
);
const BACK_POLICY = builtInWindowPolicy(
  backButtonDefinition,
  backButtonVisibilityExperimentEnabled,
  "nora.dev.back_button_visibility_process",
);
const WHEEL_POLICY = builtInWindowPolicy(
  tabStripWheelGuardDefinition,
  tabStripWheelGuardExperimentEnabled,
  "nora.dev.tab_strip_wheel_guard_process",
);
const BUILT_IN_WINDOW_POLICIES = [
  FINDBAR_POLICY,
  MULTIROW_POLICY,
  FORWARD_POLICY,
  BACK_POLICY,
  WHEEL_POLICY,
];

// Signed QA can only select installed sources. AppMenu also requires its
// explicit process switch and must never accept the fault-injection script.
const SIGNED_MENU_POLICY = Object.freeze({
  featureId: HUB_PANEL_MENU_FEATURE_ID,
  fixtures: Object.freeze({
    "hub-menu-v1": hubPanelMenuDefinition.fixtures["hub-menu-v1"],
    "hub-menu-v2": hubPanelMenuDefinition.fixtures["hub-menu-v2"],
  }),
});

export function m0IsolatedPolicyForTests(featureId: string) {
  if (!FEATURE_HOST_TEST_BUILD) return null;
  if (featureId === HUB_PANEL_MENU_FEATURE_ID) {
    return Services.prefs.getBoolPref("nora.dev.hub_panel_menu_process", false)
      ? SIGNED_MENU_POLICY
      : null;
  }
  return BUILT_IN_WINDOW_POLICIES.find((policy) =>
    policy.definition.featureId === featureId
  )?.authored ?? null;
}

function isFixtureCompatible(
  catalog: M0IdentityCatalog,
  version: string,
  hostBuildId: string,
  runtimeBuildId: string,
  availableCapabilities: readonly string[],
): boolean {
  const compatibility = catalog.compatibilityForVersion(version);
  if (!compatibility) return false;
  return compatibility.hostSchema === HOST_SCHEMA &&
    compatibility.hostBuildId === HOST_BUILD_ID &&
    hostBuildId === HOST_BUILD_ID &&
    compatibility.runtimeBuildIds.includes(runtimeBuildId) &&
    compatibility.capabilities.every((capability) =>
      HOST_CAPABILITIES.has(capability) &&
      availableCapabilities.includes(capability)
    );
}

export function isM0FixtureCompatibleForTests(
  version: FixtureVersion,
  hostBuildId: string,
  runtimeBuildId: string,
  availableCapabilities: readonly string[],
): boolean {
  return isFixtureCompatible(
    pinnedIdentityCatalog(M0_FEATURE_DEFINITION),
    version,
    hostBuildId,
    runtimeBuildId,
    availableCapabilities,
  );
}

class PackageStore implements M0PackageProvider {
  readonly #directory: string;
  readonly #definition: FeatureDefinition;
  readonly #identityCatalog: M0IdentityCatalog;

  constructor(root: string, definition: FeatureDefinition) {
    this.#directory = PathUtils.join(root, "packages");
    this.#definition = definition;
    this.#identityCatalog = pinnedIdentityCatalog(definition);
  }

  async #matchesCache(
    path: string,
    fixture: M0FixtureValue,
    phase: "preflight" | "load",
  ): Promise<boolean> {
    // One byte beyond the exact UTF-8 length distinguishes a valid file
    // from a valid prefix of a much larger file.
    const size = new TextEncoder().encode(fixture.source).byteLength;
    let bytes: Uint8Array;
    try {
      bytes = await IOUtils.read(path, { maxBytes: size + 1 });
    } catch {
      throw new StorageFailure(phase === "load");
    }
    if (bytes.byteLength !== size) return false;
    let source: string;
    try {
      source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
        .decode(bytes);
    } catch {
      return false;
    }
    return source === fixture.source && await digest(source) === fixture.digest;
  }

  async ensure(
    version: string,
    assertOpening?: () => void,
  ): Promise<M0FixtureValue> {
    const fixture = this.#definition.fixtures[version];
    if (!fixture) throw new Error("unknown package version");
    if (
      !isFixtureCompatible(
        this.#identityCatalog,
        version,
        HOST_BUILD_ID,
        Services.appinfo.appBuildID,
        [...HOST_CAPABILITIES],
      )
    ) throw new Error("fixture is incompatible with this host/runtime");
    if (await digest(fixture.source) !== fixture.digest) {
      throw new Error("pinned fixture digest mismatch");
    }
    // ensure() never submits a journal write. A cache I/O error here
    // cannot make the selection uncertain or strand the running owner
    // in quarantine. Loading an already reserved version is separate.
    assertOpening?.();
    try {
      await IOUtils.makeDirectory(this.#directory, {
        createAncestors: true,
        ignoreExisting: true,
        permissions: 0o700,
      });
    } catch {
      throw new StorageFailure(false);
    }
    assertOpening?.();
    const path = PathUtils.join(this.#directory, `${fixture.digest}.js`);
    let exists: boolean;
    try {
      exists = await IOUtils.exists(path);
    } catch {
      throw new StorageFailure(false);
    }
    // A delayed cache miss cannot authorize a write after open expired.
    assertOpening?.();
    if (exists) {
      if (!await this.#matchesCache(path, fixture, "preflight")) {
        throw new Error("content-addressed fixture cache is corrupt");
      }
    } else {
      let written: number;
      try {
        written = await IOUtils.writeUTF8(path, fixture.source, {
          tmpPath: `${path}.tmp`,
          flush: true,
        });
      } catch {
        throw new StorageFailure(false);
      }
      // A cached candidate must survive reopening before PREPARED may
      // displace the live generation. No journal write has started yet.
      assertOpening?.();
      if (written !== new TextEncoder().encode(fixture.source).byteLength) {
        throw new StorageFailure(false);
      }
      const matches = await this.#matchesCache(path, fixture, "preflight")
        .catch(() => false);
      assertOpening?.();
      if (!matches) throw new StorageFailure(false);
    }
    return { ...fixture };
  }

  async load(
    digestValue: string,
    version: string,
    assertOpening?: () => void,
  ): Promise<M0FixtureValue> {
    const fixture = this.#definition.fixtures[version];
    if (!fixture) throw new Error("unknown package version");
    if (
      !isFixtureCompatible(
        this.#identityCatalog,
        version,
        HOST_BUILD_ID,
        Services.appinfo.appBuildID,
        [...HOST_CAPABILITIES],
      )
    ) throw new Error("fixture is incompatible with this host/runtime");
    if (digestValue !== fixture.digest) {
      throw new Error("untrusted fixture digest");
    }
    const path = PathUtils.join(this.#directory, `${digestValue}.js`);
    let exists: boolean;
    try {
      exists = await IOUtils.exists(path);
    } catch {
      throw new StorageFailure();
    }
    // The lookup can finish after the shared recovery budget expired.
    // Keep the original PREPARED bytes for the next owner in that case.
    assertOpening?.();
    if (!exists) throw new Error("cached fixture is missing");
    if (!await this.#matchesCache(path, fixture, "load")) {
      throw new Error("cached fixture verification failed");
    }
    return { ...fixture };
  }
}

type M0FixtureValue = PinnedFixture<string>;

// Schema 2 retains at most 32 bounded receipts plus the current operation.
// Keep even a damaged file within the same read budget as the signed journal.
const M0_RECORD_MAX_BYTES = 256 * 1024;

class FileM0RecordStore implements M0RecordStoreAdapter {
  readonly #recordPath: string;

  constructor(
    recordPath: string,
    private readonly submit: <T>(
      start: () => Promise<T>,
      quarantine?: boolean,
    ) => Promise<T>,
  ) {
    this.#recordPath = recordPath;
  }

  async read(): Promise<unknown | null> {
    if (!await IOUtils.exists(this.#recordPath)) return null;
    const bytes = await IOUtils.read(this.#recordPath, {
      maxBytes: M0_RECORD_MAX_BYTES + 1,
    });
    if (bytes.byteLength > M0_RECORD_MAX_BYTES) {
      throw new Error("invalid M0 state record");
    }
    let record: unknown;
    try {
      record = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      );
    } catch {
      throw new Error("invalid M0 state record");
    }
    // Only an absent file may enter first-run initialization.
    if (record === null) throw new Error("invalid M0 state record");
    return record;
  }

  prepare(next: M0Record, previous: M0Record): M0PreparedRecordWrite {
    const bytes = new TextEncoder().encode(JSON.stringify(next));
    if (bytes.length > M0_RECORD_MAX_BYTES) throw new StorageFailure(false);
    return {
      commit: async () => {
        // Replacing a live selection requires its existing journal. Reject
        // an absent or non-file target before starting any write. Once the
        // write begins, an error can still mean the move already happened.
        if (
          previous.desiredEnabled && !previous.pending &&
          next.pending?.phase === "PREPARED"
        ) {
          const file = await this.submit(() =>
            IOUtils.stat(this.#recordPath).catch(() => null)
          );
          if (file?.type !== "regular") throw new M0RecordCommitFailure(false);
        }
        // A late stat must not start a write. Once submitted, only a
        // fresh read after the write settles can resolve an unknown result.
        const written = await this.submit(
          () =>
            IOUtils.write(this.#recordPath, bytes, {
              tmpPath: this.#recordPath + ".tmp",
              flush: true,
            }),
          next.blockedReason === "recovery-deadline" &&
            next.lastOutcome?.status === "failed_quarantined",
        );
        // IOUtils owns the final move. A short completion proves neither
        // that the old record survived nor that the new intent is durable.
        if (written !== bytes.byteLength) throw new M0RecordCommitFailure(true);
      },
    };
  }
}

export class M0FeatureHost {
  readonly #definition: FeatureDefinition;
  readonly #definitionFingerprint: string;
  readonly #identityCatalog: M0IdentityCatalog;
  readonly #store: M0PackageProvider;
  readonly #recordStore: M0RecordStoreAdapter;
  readonly #recordPath: string;
  // An attaching window can stage its own resources and must detach on
  // close, but cannot be reported as attached before Core accepts it.
  readonly #attaching = new Map<
    string,
    { runtime: M0ModuleHost; window: Window }
  >();
  readonly #windows = new Map<string, Window>();
  readonly #windowEntries = new Map<Window, WindowEntry>();
  // addEventListener can reenter, or throw after installing. A pending
  // document cannot be used for attachment or exposed as a ready window.
  readonly #registeringDocuments = new Map<Window, WindowEntry>();
  readonly #pendingStartupWindows = new Set<Window>();
  readonly #loadListeners = new Map<Window, EventListener>();
  readonly #readyWindows = new WeakSet<Window>();
  readonly #closeWaiters = new Map<Window, Set<() => void>>();
  readonly #windowAdmissionTasks = new Map<string, Promise<void>>();
  #rescanAdmissions = false;
  readonly #windowDetachments = new Map<string, Set<Promise<DisposeReport>>>();
  readonly #signedWindowCleanupTasks = new Set<Promise<DisposeReport>>();
  readonly #windowCleanupFailures = new Map<string, string[]>();
  #windowSubscription?: ReturnType<typeof windowSubscription>;

  #onWindowNotification(subject: nsISupports | null, topic: string) {
    if (topic === "quit-application-granted") {
      // Gecko closes content processes during an orderly quit. Revoke
      // this generation before its child exits, so normal shutdown
      // cannot persist a process fault against a healthy selection.
      void this.shutdown().catch(() => {
        this.#markCleanupUnproven("application-shutdown");
      });
      return;
    }
    if (!subject) return;
    const window = subject as unknown as Window;
    if (topic === "domwindowopened") this.#onWindowOpened(window);
    else if (topic === "browser-delayed-startup-finished") {
      this.#onWindowReady(window);
    } else if (topic === "domwindowclosed") this.#onWindowClosed(window);
  }
  #record: M0Record;
  #running: M0ModuleHost | null = null;
  #stoppedRefusals: M0ModuleHost["scope"]["brokerRefusalsForTests"] = null;
  #activationMs: { start: number; windows: number } | null = null;
  #epoch = Services.uuid.generateUUID().toString();
  #generation = 0;
  #lastActivationFailure: ActivationFailure | null = null;
  #lastActivationDeadlineStep: ActivationFailure | null = null;
  readonly #now: () => number;
  #recoveryDeadline: number | null = null;
  #openingIO: Promise<unknown> | undefined;
  #revocationEpoch = 0;
  #findbarCommands?: FindbarCommandGrant;
  #activeToken: string | null = null;
  #queue: Promise<void> = Promise.resolve();
  readonly #queued: { command: QueueCommand; run(): Promise<void> }[] = [];
  #closed = false;
  #volatileBlocked = false;
  #activeQuarantineReason: string | null = null;
  #storageQuarantine = false;
  #providerBlockReason: M0ProviderBlockReason | null = null;
  #shutdownPromise: Promise<DisposeReport> | null = null;
  #shutdownCompleted = false;
  #nextWriteFault: WriteFaultPlan | null = null;
  #committedPendingPublishForTests: M0Record | null = null;
  readonly #afterDurableWriteForTests: M0DurableWriteObserverForTests | null;
  readonly #hubRegistry: HubRegistry;
  readonly #hubPublicationTimeoutMs: number;
  readonly #appMenuRegistry: AppMenuRegistry;
  readonly #pinnedMenuFallback?: symbol;
  readonly #appMenuPublicationTimeoutMs: number;
  #appMenuClaim: AppMenuHostClaim | null = null;
  readonly #appMenuGenerationLeases = new WeakMap<
    M0ModuleHost,
    AppMenuGenerationLease
  >();
  readonly #appMenuRemovalReasons = new WeakMap<
    M0ModuleHost,
    AppMenuRemovalReason
  >();
  readonly #hubGenerationLeases = new WeakMap<
    M0ModuleHost,
    HubGenerationLease
  >();
  #evaluations = 0;
  #hubClaim: HubHostClaim | null = null;
  readonly #hubWaitControllers = new Set<AbortController>();
  readonly #markers = new Map<string, () => void>();
  readonly #windowPlacements = new WeakMap<M0ModuleHost, {
    publish: (
      window: Window,
      onFailedUndo: () => void,
      current: () => boolean,
    ) => WindowPolicyLease;
    published: WeakMap<
      Window,
      { lease: WindowPolicyLease; signal: AbortSignal }
    >;
  }>();
  readonly #testWritesEnabled: boolean;
  get #windowObserverInstalled() {
    return !!this.#windowSubscription;
  }
  #admissionsOpen = false;
  #publishedToken: string | null = null;
  #nextWindowAttachGate: WindowAttachGate | null = null;
  #nextWindowAttachCompletionGate: WindowAttachGate | null = null;
  #testAttachFailureWindowId: string | null = null;
  #testExcludeWindows = false;
  #testOnlyWindows: WeakSet<Window> | null = null;
  #testOnlyWindowForTests: Window | null = null;
  #cleanupUnproven = false;
  readonly #signedExecution: boolean;
  #productionSignedStarlightHub = false;
  readonly #activationAllowed?: () => boolean;
  readonly #onActiveQuarantine?: () => void;
  readonly #isolatedPolicy?:
    | typeof BUILT_IN_WINDOW_POLICIES[number]["authored"]["featureId"]
    | typeof HUB_PANEL_MENU_FEATURE_ID;
  readonly #cleanupEvidence: string[] = [];

  private constructor(
    readonly root: string,
    testWritesEnabled: boolean,
    definition: FeatureDefinition,
    definitionFingerprint: string,
    testOptions?: M0FeatureHostTestOptions,
    adapters?: Pick<
      M0SignedHostOpenOptions,
      | "identityCatalog"
      | "activationAllowed"
      | "onActiveQuarantine"
      | "packageProvider"
      | "recordStore"
      | "isolatedWindowPolicyForTests"
    >,
  ) {
    this.#definition = definition;
    this.#definitionFingerprint = definitionFingerprint;
    this.#signedExecution = adapters !== undefined;
    this.#activationAllowed = adapters?.activationAllowed;
    this.#onActiveQuarantine = adapters?.onActiveQuarantine;
    // Pin the choice for the host lifetime, including update and rollback.
    // The test facade may exercise only the same exact built-in catalogs.
    if (adapters?.isolatedWindowPolicyForTests) {
      const catalog = m0IsolatedPolicyForTests(definition.featureId);
      if (!catalog) throw new Error("unsupported isolated policy");
      this.#isolatedPolicy = catalog.featureId;
    } else if (!this.#signedExecution && FEATURE_HOST_TEST_BUILD) {
      const policy = BUILT_IN_WINDOW_POLICIES.find((item) =>
        (root === item.root || testWritesEnabled) &&
        definitionFingerprint === item.fingerprint
      );
      if (policy && Services.prefs.getBoolPref(policy.processPref, false)) {
        this.#isolatedPolicy = policy.authored.featureId;
      } else if (
        root === HUB_PANEL_MENU_ROOT &&
        definitionFingerprint === HUB_PANEL_MENU_DEFINITION_FINGERPRINT &&
        Services.prefs.getBoolPref("nora.dev.hub_panel_menu_process", false)
      ) {
        // Menu staging, acknowledgement and publication stay in Core.
        // This does not grant the single-retry window policy contract.
        this.#isolatedPolicy = HUB_PANEL_MENU_FEATURE_ID;
        this.#pinnedMenuFallback = Symbol("pinned-hub-menu");
      }
    }
    this.#identityCatalog = adapters?.identityCatalog ??
      pinnedIdentityCatalog(definition);
    this.#record = defaultRecord(definition);
    this.#testWritesEnabled = testWritesEnabled;
    this.#now = testOptions?.recoveryNowForTests ??
      (() => (ChromeUtils as typeof ChromeUtils & { now(): number }).now());
    this.#afterDurableWriteForTests = testOptions?.afterDurableWriteForTests ??
      null;
    this.#testExcludeWindows = testOptions?.excludeWindowsForTests ?? false;
    this.#testOnlyWindows = testOptions?.onlyWindowsForTests !== undefined
      ? new WeakSet(testOptions.onlyWindowsForTests)
      : null;
    this.#hubRegistry = testOptions?.hubRegistryForTests ??
      getSharedHubRegistry();
    this.#hubPublicationTimeoutMs =
      testOptions?.hubPublicationTimeoutMsForTests ??
        2_000;
    this.#appMenuRegistry = testOptions?.appMenuRegistryForTests ??
      getSharedAppMenuRegistry();
    this.#appMenuPublicationTimeoutMs =
      testOptions?.appMenuPublicationTimeoutMsForTests ??
        this.#hubPublicationTimeoutMs;
    this.#recordPath = PathUtils.join(root, "state.json");
    this.#store = adapters?.packageProvider ??
      new PackageStore(root, definition);
    this.#recordStore = adapters?.recordStore ??
      new FileM0RecordStore(
        this.#recordPath,
        (start, quarantine) => this.#duringOpen(start, quarantine),
      );
  }

  static async open(
    root: string,
    experimentalOptIn: boolean,
    testRoot = false,
    reopenTestRoot = false,
    initialWriteFaultForTests?: WriteFaultPlan,
    testOptions?: M0FeatureHostTestOptions,
  ): Promise<M0FeatureHost> {
    return await this.#openWithDefinition(
      root,
      experimentalOptIn,
      testRoot,
      reopenTestRoot,
      initialWriteFaultForTests,
      testOptions,
      M0_FEATURE_DEFINITION,
      "m0",
    );
  }

  static async openHubPanelMenu(
    experimentalOptIn: boolean,
  ): Promise<M0FeatureHost> {
    return await this.#openWithDefinition(
      HUB_PANEL_MENU_ROOT,
      experimentalOptIn,
      false,
      false,
      undefined,
      undefined,
      HUB_PANEL_MENU_DEFINITION,
      "m0",
    );
  }

  static async openFindbarPlacement(): Promise<M0FeatureHost> {
    return await this.#openWindowPolicy(FINDBAR_POLICY);
  }

  static async openMultirowNewtabPlacement(): Promise<M0FeatureHost> {
    return await this.#openWindowPolicy(MULTIROW_POLICY);
  }

  static async openForwardButtonVisibility(): Promise<M0FeatureHost> {
    return await this.#openWindowPolicy(FORWARD_POLICY);
  }

  static async openBackButtonVisibility(): Promise<M0FeatureHost> {
    return await this.#openWindowPolicy(BACK_POLICY);
  }

  static async openTabStripWheelGuard(): Promise<M0FeatureHost> {
    return await this.#openWindowPolicy(WHEEL_POLICY);
  }

  static async #openWindowPolicy(
    policy: ReturnType<typeof builtInWindowPolicy>,
  ): Promise<M0FeatureHost> {
    if (!policy.experimentEnabled()) {
      throw new Error(
        `${
          policy.definition.featureId.replaceAll("-", " ")
        } requires dev/test opt-in`,
      );
    }
    return await this.#openWithDefinition(
      policy.root,
      true,
      false,
      false,
      undefined,
      undefined,
      policy.definition,
      "feature",
    );
  }

  static async openHubPanelMenuForTests(
    root: string,
    reopenTestRoot: boolean,
    initialWriteFaultForTests?: WriteFaultPlan,
    testOptions?: M0FeatureHostTestOptions,
  ): Promise<M0FeatureHost> {
    return await this.#openWithDefinition(
      root,
      true,
      true,
      reopenTestRoot,
      initialWriteFaultForTests,
      testOptions,
      HUB_PANEL_MENU_DEFINITION,
      "feature",
    );
  }

  static async openForTests(
    root: string,
    experimentalOptIn: boolean,
    reopenTestRoot: boolean,
    initialWriteFaultForTests: WriteFaultPlan | undefined,
    testOptions: M0FeatureHostTestOptions | undefined,
    definitionInput: FeatureDefinition,
  ): Promise<M0FeatureHost> {
    return await this.#openWithDefinition(
      root,
      experimentalOptIn,
      true,
      reopenTestRoot,
      initialWriteFaultForTests,
      testOptions,
      snapshotFeatureDefinition(definitionInput),
      "feature",
    );
  }

  static async openSignedForTests(
    root: string,
    experimentalOptIn: boolean,
    options: M0SignedHostOpenOptions,
  ): Promise<M0FeatureHost> {
    if (
      experimentalOptIn !== true || typeof root !== "string" ||
      typeof options !== "object" || options === null ||
      typeof options.testId !== "string" ||
      !SIGNED_TEST_ID_PATTERN.test(options.testId)
    ) throw new Error("invalid signed test identity");
    const featureId = options.identityCatalog?.featureId;
    if (
      typeof featureId !== "string" || !isHubIdentifier(featureId) ||
      !isValidFeaturePackageId(featureId) ||
      root !== PathUtils.join(SIGNED_TEST_ROOT, options.testId, featureId)
    ) throw new Error("invalid signed test identity");
    const definition = Object.freeze({
      featureId,
      fixtures: Object.freeze(Object.create(null)) as FeatureDefinition[
        "fixtures"
      ],
    });
    return await this.#openWithDefinition(
      root,
      experimentalOptIn,
      true,
      true,
      undefined,
      options.testOptions,
      definition,
      "signed",
      options,
    );
  }

  static async openStarlightSignedHubPanelMenu(
    input: M0ProductionSignedHostOpenOptions,
  ): Promise<M0FeatureHost> {
    if (!FEATURE_HOST_STARLIGHT_BUILD) throw new Error("not starlight build");
    if (
      typeof input !== "object" || input === null ||
      input.identityCatalog?.featureId !== HUB_PANEL_MENU_FEATURE_ID ||
      typeof input.activationAllowed !== "function" ||
      input.rootPath !== STARLIGHT_SIGNED_HUB_PANEL_MENU_ROOT ||
      typeof input.definitionFingerprint !== "string" ||
      !(input.identityCatalog instanceof M3cIdentityCatalog) ||
      typeof input.packageCache !== "object" ||
      input.packageCache === null ||
      typeof input.packageCache.put !== "function" ||
      typeof input.packageCache.read !== "function" ||
      typeof input.packageCache.close !== "function" ||
      typeof input.recordStore !== "object" || input.recordStore === null ||
      typeof input.recordStore.read !== "function" ||
      typeof input.recordStore.prepare !== "function"
    ) throw new Error("invalid signed production host input");
    const currentGate = evaluateStarlightHubPanelMenuRuntimeGate(
      featureRecovery.blocked,
    );
    const policy = currentGate.signedBundle.policy;
    if (
      currentGate.signedBundle.eligible !== true || policy === null ||
      featurePackagePolicyFingerprint(policy) !== input.definitionFingerprint
    ) throw new Error("invalid-policy");
    const activationAllowed = () => {
      const gate = evaluateStarlightHubPanelMenuRuntimeGate(
        featureRecovery.blocked,
      );
      const currentPolicy = gate.signedBundle.policy;
      return gate.signedBundle.eligible === true && currentPolicy !== null &&
        featurePackagePolicyFingerprint(currentPolicy) ===
          input.definitionFingerprint &&
        input.activationAllowed();
    };
    if (!activationAllowed()) throw new Error("invalid-policy");
    const packageProvider = new SignedFeaturePackageProvider(
      input.packageCache,
      policy,
      input.identityCatalog,
      HUB_PANEL_MENU_FEATURE_ID,
      { capabilitiesAllowed: starlightHubPanelMenuCapabilitiesAllowed },
    );
    const signedOptions: M0SignedExecutionOpenOptions = Object.freeze({
      activationAllowed,
      onActiveQuarantine: input.onActiveQuarantine,
      definitionFingerprint: input.definitionFingerprint,
      identityCatalog: input.identityCatalog,
      packageProvider,
      recordStore: input.recordStore,
      initializeJournal: input.initializeJournal,
    });
    const definition = Object.freeze({
      featureId: HUB_PANEL_MENU_FEATURE_ID,
      fixtures: Object.freeze(Object.create(null)) as FeatureDefinition[
        "fixtures"
      ],
    });
    return await this.#openWithDefinition(
      STARLIGHT_SIGNED_HUB_PANEL_MENU_ROOT,
      true,
      false,
      false,
      undefined,
      undefined,
      definition,
      "production-signed",
      signedOptions,
    );
  }

  static async #openWithDefinition(
    root: string,
    experimentalOptIn: boolean,
    testRoot: boolean,
    reopenTestRoot: boolean,
    initialWriteFaultForTests: WriteFaultPlan | undefined,
    testOptions: M0FeatureHostTestOptions | undefined,
    definition: FeatureDefinition,
    testRootPrefix: "m0" | "feature" | "signed" | "production-signed",
    signedOptions?: M0SignedExecutionOpenOptions,
  ): Promise<M0FeatureHost> {
    if (featureRecovery.blocked) {
      throw new Error("FeatureHost disabled at startup");
    }
    const failAfterRecoveryForTests =
      signedOptions?.failAfterRecoveryForTests === true;
    if (testOptions && !testRoot) {
      throw new Error("M0 test write observers require a test root");
    }
    const definitionFingerprint = signedOptions?.definitionFingerprint ??
      featureDefinitionFingerprint(definition);
    const testRootPattern = testRootPrefix === "m0"
      ? /^m0-[0-9a-f-]+$/
      : /^feature-[0-9a-f-]+$/;
    const mode = Services.prefs.getStringPref("nora.startup.mode", "");
    const approvedBuiltIn =
      (root === ROOT && definitionFingerprint === M0_DEFINITION_FINGERPRINT) ||
      (root === HUB_PANEL_MENU_ROOT &&
        definitionFingerprint === HUB_PANEL_MENU_DEFINITION_FINGERPRINT) ||
      BUILT_IN_WINDOW_POLICIES.some((policy) =>
        root === policy.root && definitionFingerprint === policy.fingerprint
      );
    const signedTestId = signedOptions?.testId;
    const validTestRoot = testRootPrefix === "signed"
      ? signedOptions !== undefined && typeof signedTestId === "string" &&
        root === PathUtils.join(
            SIGNED_TEST_ROOT,
            signedTestId,
            definition.featureId,
          )
      : PathUtils.parent(root) === TEST_ROOT &&
        testRootPattern.test(PathUtils.filename(root));
    const productionSigned = testRootPrefix === "production-signed";
    const validProductionSignedRoot = productionSigned &&
      root === STARLIGHT_SIGNED_HUB_PANEL_MENU_ROOT &&
      definition.featureId === HUB_PANEL_MENU_FEATURE_ID;
    if (
      // The signed QA host verifies production acquisition denial in an
      // isolated test root. A runtime pref cannot opt a built-in host in.
      (!productionSigned && testRootPrefix !== "signed" &&
        !FEATURE_HOST_TEST_BUILD) ||
      (!productionSigned && mode !== "dev" && mode !== "test") ||
      !experimentalOptIn ||
      (testRoot
        ? !validTestRoot
        : productionSigned
        ? !validProductionSignedRoot
        : !approvedBuiltIn)
    ) throw new Error("M0 host is dev/test opt-in only");
    const opening = openingHosts.get(root);
    if (opening) {
      if (testRootPrefix === "signed") {
        throw new Error("signed owner already active");
      }
      if (openingDefinitions.get(root) !== definitionFingerprint) {
        throw new Error("feature definition conflicts with existing root");
      }
      if (
        testOptions?.afterDurableWriteForTests ||
        testOptions?.recoveryNowForTests ||
        testOptions?.hubRegistryForTests ||
        testOptions?.appMenuRegistryForTests ||
        testOptions?.onlyWindowsForTests !== undefined
      ) {
        throw new Error("M0 test observer must be installed before open");
      }
      return opening;
    }
    const existing = owners.get(root);
    if (existing) {
      if (testRootPrefix === "signed") {
        throw new Error("signed owner already active");
      }
      if (existing.#definitionFingerprint !== definitionFingerprint) {
        throw new Error("feature definition conflicts with existing root");
      }
      if (
        testOptions?.afterDurableWriteForTests ||
        testOptions?.recoveryNowForTests ||
        testOptions?.hubRegistryForTests ||
        testOptions?.appMenuRegistryForTests ||
        testOptions?.onlyWindowsForTests !== undefined
      ) {
        throw new Error("M0 test observer must be installed before open");
      }
      return existing;
    }
    const host = new M0FeatureHost(
      root,
      testRoot,
      definition,
      definitionFingerprint,
      testOptions,
      signedOptions,
    );
    if (productionSigned) host.#productionSignedStarlightHub = true;
    if (initialWriteFaultForTests) {
      if (!testRoot) throw new Error("test write fault disabled");
      host.setNextWriteFaultForTests(
        initialWriteFaultForTests.mode,
        initialWriteFaultForTests.skip,
      );
    }
    owners.set(root, host);
    signedOptions?.onEngineCreated?.(host);
    const openingPromise = (async () => {
      try {
        // The journal and initial package are part of opening, too. A
        // slow read or write must not grant another full recovery budget.
        host.#recoveryDeadline = Math.min(
          host.#now() + RECOVERY_BUDGET_MS,
          signedOptions?.recoveryDeadline ?? Infinity,
        );
        // A new signed journal creates its own root. Reserve it under
        // the same budget as the subsequent read and activation.
        if (signedOptions?.initializeJournal) {
          await host.#duringOpen(signedOptions.initializeJournal);
        }
        if (
          testRoot && !reopenTestRoot &&
          await host.#duringOpen(() => IOUtils.exists(root))
        ) {
          throw new Error("test root must be newly created");
        }
        await host.#duringOpen(() =>
          IOUtils.makeDirectory(root, {
            createAncestors: true,
            ignoreExisting: true,
            permissions: 0o700,
          })
        );
        host.#installWindowObservers();
        const storedRecord = await host.#duringOpen(() =>
          host.#recordStore.read()
        );
        if (storedRecord !== null) {
          host.#record = validateRecord(
            storedRecord,
            host.#identityCatalog,
          );
          // A release build can open an inert, empty QA probe for testing
          // acquisition denial. No persisted selection may enter recovery.
          if (
            !FEATURE_HOST_TEST_BUILD && signedOptions &&
            testRootPrefix === "signed"
          ) {
            if (
              host.#record.stateRevision !== 0 ||
              host.#record.selectedVersion ||
              host.#record.pending || host.#record.desiredEnabled
            ) {
              throw new Error("invalid-policy");
            }
            return host;
          }
          if (
            !host.#record.blockedReason &&
            host.#record.lastOutcome?.status !== "failed_quarantined" &&
            host.#record.selectedHealth === "verified" &&
            !host.#selectedEligible(host.#record)
          ) {
            const pending = host.#record.pending;
            const unverified = {
              selectedHealth: "unverified",
              selectedHealthBuild: null,
            } as const;
            await host.#write({
              ...host.#record,
              ...unverified,
              pending: pending?.op === "disable"
                ? { ...pending, before: { ...pending.before, ...unverified } }
                : pending,
            });
          }
        } else if (definition.initialState) {
          const { version } = definition.initialState;
          const store = host.#store;
          const initialFixture = store instanceof PackageStore
            ? await host.#duringOpen((check) => store.ensure(version, check))
            : await store.ensure(version);
          await host.#write({
            ...host.#record,
            desiredEnabled: definition.initialState.enabled,
            selectedVersion: initialFixture.version,
            selectedDigest: initialFixture.digest,
            selectedHealth: "unverified",
            selectedHealthBuild: null,
          });
        } else if (signedOptions) {
          throw new Error("signed journal is missing");
        }
        await host.#recover();
        host.#releaseIdlePolicyWindows();
        if (host.recoveryStatus === "quarantined") {
          host.#restorePinnedMenu();
        }
        if (failAfterRecoveryForTests) {
          throw new Error("signed-test-recovery-completed");
        }
        return host;
      } catch (error) {
        await host.shutdown();
        if (host.quiescenceForSignedTests().proven) {
          if (owners.get(root) === host) owners.delete(root);
        }
        throw error;
      } finally {
        host.#recoveryDeadline = null;
      }
    })();
    openingDefinitions.set(root, definitionFingerprint);
    openingHosts.set(root, openingPromise);
    try {
      return await openingPromise;
    } finally {
      const forget = () => {
        if (openingHosts.get(root) === openingPromise) {
          openingHosts.delete(root);
          openingDefinitions.delete(root);
        }
      };
      // IOUtils cannot cancel submitted I/O. Keep its failed opening
      // shared until it settles so repeated opens cannot pile up more I/O.
      const pending = host.#openingIO;
      host.#openingIO = undefined;
      if (pending) {
        const drain = pending.then(forget, forget);
        signedOptions?.onOpeningDrain?.(drain);
      } else forget();
    }
  }

  // Only this caller may advance recovery. If a submitted operation
  // outlives the deadline, retain it until the root can be opened again.
  // In particular, never race a late write with a reconciliation read.
  async #duringOpen<T>(
    start: (check: () => void) => Promise<T>,
    quarantine = false,
  ): Promise<T> {
    if (this.#recoveryDeadline === null) return start(() => {});
    if (this.#openingIO) throw new StorageFailure(false);
    const deadline = this.#recoveryDeadline +
      (quarantine ? RECOVERY_QUARANTINE_WRITE_MS : 0);
    const remaining = deadline - this.#now();
    if (!(remaining > 0)) throw new M0RecoveryDeadline();
    // Submitted I/O may resolve after open clears #recoveryDeadline.
    // Keep this attempt's own limit for every subsequent submission.
    const operation = start(() => {
      if (this.#closed || !(this.#now() < deadline)) {
        throw new M0RecoveryDeadline();
      }
    });
    this.#openingIO = operation;
    try {
      const result = await withM0Deadline(
        operation,
        Math.ceil(remaining),
        "recovery",
      );
      this.#openingIO = undefined;
      if (!(this.#now() < deadline)) throw new M0RecoveryDeadline();
      return result;
    } catch (error) {
      if (!isRecoveryDeadline(error)) this.#openingIO = undefined;
      throw error;
    }
  }

  #loadPackage(digest: string, version: string) {
    return this.#duringOpen((check) => {
      const beforeRead = () => {
        check();
        if (this.#activationAllowed && !this.#activationAllowed()) {
          throw new M0RecoveryPermissionLost();
        }
      };
      beforeRead();
      return this.#store.load(digest, version, beforeRead);
    });
  }

  #recoveryExpired(): boolean {
    return this.#recoveryDeadline !== null &&
      !(this.#now() < this.#recoveryDeadline);
  }

  #blockOnRecoveryReadFailure(error: unknown): boolean {
    if (error instanceof M0RecoveryPermissionLost) throw error;
    if (isRecoveryDeadline(error)) throw error;
    if (error instanceof M0ProviderInfrastructureFailure) {
      this.#blockOnProviderFailure(error);
      throw error;
    }
    if (!(error instanceof StorageFailure)) return false;
    // Only the pinned menu has a Core command independent of its child.
    // Its enabled intent was validated before reading the package. Leave
    // the pending operation and attempt budget intact for a later reopen.
    if (!this.#pinnedMenuFallback || !this.#record.desiredEnabled) throw error;
    this.#blockOnStorageFailure();
    return true;
  }

  async #recover(): Promise<void> {
    let record = this.#record;
    if (
      record.blockedReason ||
      record.lastOutcome?.status === "failed_quarantined"
    ) {
      this.#volatileBlocked = true;
      return;
    }
    if (!record.desiredEnabled) {
      if (!record.pending) return;
      const pending = record.pending;
      // While disabled, no pending operation has replaced the selection.
      // Its snapshot may still carry a proof invalidated on a later open.
      const status = pending.op === "disable" ? "succeeded" : "failed_restored";
      await this.#terminal(pending.txId, pending.request, status, {
        ...record,
        desiredEnabled: false,
        pending: null,
        attempt: null,
      });
      return;
    }

    const pending = record.pending;
    const committed =
      record.lastOutcome?.status === "committed_pending_publish";
    const committedRecovery = committed && pending !== null;
    if (committed && pending?.targetDigest === record.selectedDigest) {
      // A retry was fenced before evaluation. It may already have published
      // effects when the process stopped. Never grant a second retry.
      await this.#quarantine(
        pending.txId,
        pending.request,
        "publication-retry-interrupted",
      );
      return;
    }
    // After a committed enable, Core can reserve the verified fallback
    // under the original request. Resume that reservation with the same
    // attempt budget. An uncommitted enable never authorizes activation.
    if (
      pending && (pending.op === "install" ||
        (pending.op === "enable" && !committedRecovery) ||
        !pending.before.desiredEnabled)
    ) {
      await this.#terminal(pending.txId, pending.request, "failed_restored", {
        ...withSnapshot(record, pending.before),
        desiredEnabled: false,
        pending: null,
        attempt: null,
      });
      return;
    }

    const txId = committed ? record.attempt!.originTxId : pending?.txId;
    const request = committed ? record.attempt!.request : pending?.request;
    if (committed || pending) {
      if (!txId || !request) throw new Error("invalid recovery origin");
      if (this.#recoveryExpired()) {
        await this.#quarantine(txId, request, "recovery-deadline");
        return;
      }
      if (committed && !pending) {
        const policy = await this.#committedWindowPolicy(record);
        if (policy) {
          await this.#activate(txId, request, record, policy, "republish");
          return;
        }
        if (this.#recoveryExpired()) {
          await this.#quarantine(txId, request, "recovery-deadline");
          return;
        }
      }
      let base = pending ? withSnapshot(record, pending.before) : record;
      let targetVersion: string | null = null;
      const episode = record.attempt;
      const tried = new Set([
        ...(episode?.attemptedDigests ?? []),
        ...(episode?.rejectedDigests ?? []),
      ]);
      if (
        pending && (committedRecovery || pending.op === "startup_recovery") &&
        pending.targetVersion && pending.targetDigest &&
        !tried.has(pending.targetDigest)
      ) {
        // A reservation can outlive the build that verified the rollback.
        // Ordinary startup still rechecks the selected package itself.
        if (
          pending.targetDigest !== record.selectedDigest &&
          (pending.targetDigest !== record.rollbackDigest ||
            !this.#rollbackEligible(record))
        ) {
          await this.#quarantine(txId, request, "recovery-fallback-rejected");
          return;
        }
        targetVersion = pending.targetVersion;
      } else if (
        !committed && pending && pending.op !== "startup_recovery" &&
        this.#selectedEligible(base) && base.selectedDigest &&
        !tried.has(base.selectedDigest)
      ) {
        targetVersion = base.selectedVersion;
      } else if (
        (!pending || pending.op === "startup_recovery") &&
        this.#rollbackEligible(record) && record.rollbackVersion &&
        record.rollbackDigest && !tried.has(record.rollbackDigest)
      ) {
        targetVersion = record.rollbackVersion;
        base = {
          ...record,
          rollbackVersion: null,
          rollbackDigest: null,
          rollbackHealthBuild: null,
        };
      }
      if (!targetVersion) {
        await this.#quarantine(txId, request, "recovery-attempt-exhausted");
        return;
      }
      const targetDigest = this.#identityCatalog.digestForVersion(
        targetVersion,
      )!;
      const recoveryPending: PendingTransaction = pending ?? {
        op: request.op,
        txId,
        request,
        before: snapshotRecord(record),
        targetVersion,
        targetDigest,
        phase: "OLD_STOPPED",
      };
      const attempt = episode ?? this.#newAttempt(txId, request, targetDigest);
      await this.#write({
        ...record,
        ...(!committed ? {} : { lastOutcome: record.lastOutcome }),
        pending: {
          ...recoveryPending,
          targetVersion,
          targetDigest,
          phase: "OLD_STOPPED",
        },
        attempt: { ...attempt, targetDigest },
      });
      if (this.#recoveryExpired()) {
        await this.#quarantine(txId, request, "recovery-deadline");
        return;
      }
      let fixture: M0FixtureValue;
      try {
        fixture = await this.#loadPackage(targetDigest, targetVersion);
      } catch (error) {
        if (this.#blockOnRecoveryReadFailure(error)) return;
        await this.#rejectRecoveryCandidate(
          txId,
          request,
          this.#record.pending!,
          targetVersion,
          base,
        );
        return;
      }
      await this.#activate(
        txId,
        request,
        base,
        fixture,
        request.op === "startup_recovery" ? "succeeded" : "failed_restored",
      );
      return;
    }

    if (!record.selectedVersion || !record.selectedDigest) {
      this.#volatileBlocked = true;
      throw new Error("enabled record has no selected fixture");
    }
    // Do not compete with Core's initial window restoration for a content
    // process. Only fresh startup of a dedicated built-in policy waits.
    // Interrupted transactions above, disabled intent and explicit commands
    // remain independent. No durable attempt is spent on this wait.
    if (
      this.#isolatedPolicy && !this.#testWritesEnabled && !this.#signedExecution
    ) {
      const policy = BUILT_IN_WINDOW_POLICIES.find((item) =>
        item.authored.featureId === this.#isolatedPolicy
      );
      if (policy) {
        const remaining = (this.#recoveryDeadline ?? 0) - this.#now();
        if (!(remaining > 0)) throw new M0RecoveryDeadline();
        await withM0Deadline(
          () => {
            const { SessionStore } = ChromeUtils.importESModule(
              "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
            );
            return SessionStore.promiseAllWindowsRestored;
          },
          Math.ceil(remaining),
          "recovery",
        );
        if (this.#recoveryExpired()) throw new M0RecoveryDeadline();
        if (
          this.#closed || Services.startup.shuttingDown ||
          !policy.experimentEnabled() ||
          !Services.prefs.getBoolPref(policy.processPref, false)
        ) throw new M0RecoveryPermissionLost();
      }
    }
    const startupVersion = record.selectedVersion;
    const startupDigest = record.selectedDigest;
    const recoveryEpoch = Services.uuid.generateUUID().toString()
      .replace(/[{}]/g, "").toLowerCase();
    const startupRequest: Descriptor = {
      featureId: this.#definition.featureId,
      op: "startup_recovery",
      expectedRevision: null,
      target: null,
      recoveryEpoch,
      normalizedInput: `startup_recovery:${recoveryEpoch}`,
    };
    const startupTxId = recoveryEpoch;
    if (this.#recoveryExpired()) {
      await this.#quarantine(startupTxId, startupRequest, "recovery-deadline");
      return;
    }
    const pendingRecovery: PendingTransaction = {
      op: "startup_recovery",
      txId: startupTxId,
      request: startupRequest,
      before: snapshotRecord(record),
      targetVersion: startupVersion,
      targetDigest: startupDigest,
      phase: "PREPARED",
    };
    const attempt = this.#newAttempt(
      startupTxId,
      startupRequest,
      startupDigest,
    );
    record = await this.#write({
      ...record,
      pending: pendingRecovery,
      attempt,
    });
    if (this.#recoveryExpired()) {
      await this.#quarantine(startupTxId, startupRequest, "recovery-deadline");
      return;
    }
    let fixture: M0FixtureValue;
    try {
      fixture = await this.#loadPackage(
        startupDigest,
        startupVersion,
      );
    } catch (error) {
      if (this.#blockOnRecoveryReadFailure(error)) return;
      await this.#rejectRecoveryCandidate(
        startupTxId,
        startupRequest,
        this.#record.pending!,
        startupVersion,
        record,
      );
      return;
    }
    await this.#activate(
      startupTxId,
      startupRequest,
      record,
      fixture,
      "succeeded",
    );
  }

  // A menu needs the manual Core adapter and acknowledged publication,
  // not just an isolated process. Reconcile only a committed update to a
  // pinned descriptor. Never replay the user's command or a first install.
  #canReconcileSignedMenu(record: M0Record) {
    if (
      !FEATURE_HOST_TEST_BUILD || !this.#signedExecution ||
      this.#isolatedPolicy !== HUB_PANEL_MENU_FEATURE_ID ||
      record.attempt?.request.op !== "update" ||
      this.#appMenuRegistry !== getSharedAppMenuRegistry() ||
      !m0IsolatedPolicyForTests(HUB_PANEL_MENU_FEATURE_ID)
    ) return false;
    const { hubPanelMenuStartupSelectionForTests } = ChromeUtils.importESModule(
      "resource://noraneko/modules/feature-host/HubPanelMenuBootstrap.sys.mjs",
    ) as typeof import("./HubPanelMenuBootstrap.sys.mts");
    return hubPanelMenuStartupSelectionForTests() === "manual";
  }

  // A feature ID alone is not proof that a signed, custom or stateful
  // implementation can repeat activation safely.
  async #committedWindowPolicy(
    record: M0Record,
  ): Promise<M0FixtureValue | null> {
    const { attempt, selectedVersion, selectedDigest } = record;
    // Signed recovery is restricted to the dedicated catalog-only path.
    // Its provider rechecks the exact envelope, current policy and child pin
    // on each load, including the load before fencing this single retry.
    const replayable = this.#signedExecution
      ? this.#canReconcileSignedMenu(record) ||
        BUILT_IN_WINDOW_POLICIES.some((policy) =>
          policy.authored.featureId === this.#isolatedPolicy
        )
      : BUILT_IN_WINDOW_POLICIES.some((policy) =>
        policy.fingerprint === this.#definitionFingerprint
      );
    if (
      !replayable || !attempt || !selectedVersion || !selectedDigest ||
      !this.#selectedEligible(record) ||
      attempt.attemptedDigests.length !== 1 ||
      attempt.rejectedDigests.length !== 0
    ) return null;
    // A previous fallback may itself be committed under the original tx.
    // Only reconcile an unambiguous selection, never credit an abandoned update.
    const { op, target } = attempt.request;
    if (
      op !== "startup_recovery" && op !== "enable" &&
      !(op === "update" && target === selectedVersion)
    ) return null;
    try {
      return await this.#loadPackage(selectedDigest, selectedVersion);
    } catch (error) {
      if (error instanceof M0RecoveryPermissionLost) throw error;
      if (isRecoveryDeadline(error)) throw error;
      if (error instanceof M0ProviderInfrastructureFailure) {
        this.#blockOnProviderFailure(error);
        throw error;
      }
      if (error instanceof StorageFailure) throw error;
      // Missing or invalid bytes remain ineligible. Use normal LKG recovery.
      return null;
    }
  }

  #newAttempt(
    txId: string,
    request: Descriptor,
    targetDigest: string,
  ): AttemptEpisode {
    return {
      recoveryEpoch: request.recoveryEpoch ??
        Services.uuid.generateUUID().toString().replace(/[{}]/g, "")
          .toLowerCase(),
      originTxId: txId,
      request,
      targetDigest,
      attemptedDigests: [],
      rejectedDigests: [],
    };
  }

  async #rejectRecoveryCandidate(
    txId: string,
    request: Descriptor,
    pending: PendingTransaction,
    targetVersion: string,
    base: M0Record,
  ): Promise<void> {
    const targetDigest = this.#identityCatalog.digestForVersion(
      targetVersion,
    )!;
    const episode = this.#record.attempt ??
      this.#newAttempt(txId, request, targetDigest);
    if (
      episode.attemptedDigests.includes(targetDigest) ||
      episode.rejectedDigests.includes(targetDigest) ||
      episode.attemptedDigests.length + episode.rejectedDigests.length >= 2
    ) {
      await this.#quarantine(txId, request, "recovery-attempt-exhausted");
      return;
    }
    let record = await this.#write({
      ...this.#record,
      pending,
      attempt: {
        ...episode,
        targetDigest,
        rejectedDigests: [...episode.rejectedDigests, targetDigest],
      },
    });
    // A resumed fallback may itself be the digest just rejected. Decide
    // from the durable set and the time left after that write.
    if (this.#recoveryExpired()) {
      await this.#quarantine(txId, request, "recovery-deadline");
      return;
    }
    const current = record.attempt!;
    const mayFallback = request.op === "startup_recovery" ||
      record.lastOutcome?.txId === txId &&
        record.lastOutcome.status === "committed_pending_publish";
    if (
      !mayFallback || !this.#rollbackEligible(record) ||
      !record.rollbackVersion || !record.rollbackDigest ||
      current.attemptedDigests.includes(record.rollbackDigest) ||
      current.rejectedDigests.includes(record.rollbackDigest) ||
      current.attemptedDigests.length + current.rejectedDigests.length >= 2
    ) {
      await this.#quarantine(
        txId,
        request,
        targetDigest === record.rollbackDigest
          ? "recovery-fallback-rejected"
          : "recovery-preflight-rejected",
      );
      return;
    }
    const fallbackVersion = record.rollbackVersion;
    const fallbackDigest = record.rollbackDigest;
    const fallbackPending = {
      ...pending,
      targetVersion: fallbackVersion,
      targetDigest: fallbackDigest,
      phase: "OLD_STOPPED" as const,
    };
    const nextAttempt = { ...current, targetDigest: fallbackDigest };
    record = await this.#write({
      ...record,
      pending: fallbackPending,
      attempt: nextAttempt,
    });
    if (this.#recoveryExpired()) {
      await this.#quarantine(txId, request, "recovery-deadline");
      return;
    }
    let fixture: M0FixtureValue;
    try {
      fixture = await this.#loadPackage(fallbackDigest, fallbackVersion);
    } catch (error) {
      if (this.#blockOnRecoveryReadFailure(error)) return;
      const attempt = record.attempt!;
      if (
        attempt.attemptedDigests.length + attempt.rejectedDigests.length < 2
      ) {
        await this.#write({
          ...record,
          attempt: {
            ...attempt,
            rejectedDigests: [...attempt.rejectedDigests, fallbackDigest],
          },
        });
      }
      await this.#quarantine(txId, request, "recovery-fallback-rejected");
      return;
    }
    await this.#activate(
      txId,
      request,
      {
        ...base,
        rollbackVersion: null,
        rollbackDigest: null,
        rollbackHealthBuild: null,
      },
      fixture,
      request.op === "startup_recovery" ? "succeeded" : "failed_restored",
    );
  }

  // The stop row follows one publication, not the journal revision. A
  // PREPARED record must not invalidate the stop for the still-live owner.
  get recoveryGeneration() {
    return this.recoveryStatus === "active"
      ? this.#running?.generation
      : undefined;
  }

  // A prepared or newly committed selection is not evidence of publication.
  get localExecution() {
    const running = this.#running;
    if (!running || this.recoveryStatus !== "active") return undefined;
    const digest = running.executionDigest;
    const version = this.#record.selectedVersion;
    if (!digest || !version || this.#record.selectedDigest !== digest) {
      return undefined;
    }
    return {
      epoch: running.epoch,
      generation: running.generation,
      digest,
      version,
    };
  }

  get recoveryStatus() {
    if (this.#volatileBlocked || this.#record.blockedReason) {
      return "quarantined";
    }
    if (this.#closed) return "stopped";
    if (!this.#record.desiredEnabled) return "disabled";
    if (this.#running?.scope.revoked) return "stopping";
    return this.#running && this.#publishedToken &&
        this.#activeToken === this.#publishedToken
      ? "active"
      : "starting";
  }

  // Never alter the durable record or insert a receipt for an uncertain
  // operation just to explain this process's quarantine.
  get recoveryStorageFailure(): boolean {
    return this.#storageQuarantine;
  }

  get recoveryQuarantineReason(): string | null {
    return this.#activeQuarantineReason;
  }

  // A Core-only, transient comparison of window effects. Never hand out a
  // journal operation, access to a replacement generation, or an activation
  // path for an inactive, signed or stateful feature.
  windowPolicyTrial(window: Window) {
    const runtime = this.#running;
    const token = this.#publishedToken;
    const version = this.#record.selectedVersion;
    if (
      !runtime || !token || !version || this.#signedExecution ||
      !BUILT_IN_WINDOW_POLICIES.some((policy) =>
        policy.fingerprint === this.#definitionFingerprint
      )
    ) return;
    const placements = this.#windowPlacements.get(runtime)?.published;
    const owner = placements?.get(window);
    const entry = this.#windowEntries.get(window);
    if (!owner || !entry) return;
    const current = () =>
      this.#publishedToken === token && !owner.signal.aborted &&
      this.#isCurrentGeneration(runtime, token) &&
      placements?.get(window) === owner && this.recoveryStatus === "active" &&
      this.#isCurrentWindowEntry(entry);
    if (!current()) return;
    return {
      version,
      signal: owner.signal,
      current,
      include: (enabled: boolean) => {
        if (!current()) throw new Error("window policy changed");
        owner.lease.include(enabled);
      },
    };
  }

  // Process placement stays pinned at startup. A menu command that would
  // launch a new Findbar child needs both opt-ins in the original document
  // from presentation through submission, including a verified rollback.
  #findbarCommandPermission(window: Window, enabling = false) {
    const entry = this.#windowEntries.get(window);
    // While disabled there is deliberately no window table. Do not
    // recreate it for menu rendering or accept a detached document.
    const ready = () => {
      if (Services.startup.shuttingDown || this.#closed) return false;
      if (!enabling) {
        return !!entry && this.#readyWindows.has(window) &&
          this.#isCurrentWindowEntry(entry);
      }
      if (this.#windowObserverInstalled || this.#cleanupUnproven) return false;
      const windows = Services.wm.getEnumerator("navigator:browser");
      while (windows.hasMoreElements()) {
        if ((windows.getNext() as unknown as Window) === window) {
          return isEligibleM0Window(window) &&
            isM0DelayedStartupFinished(window);
        }
      }
      return false;
    };
    if (!ready()) return () => false;
    const document = window.document;
    this.#findbarCommands ??= new FindbarCommandGrant(
      Services.prefs,
      FINDBAR_POLICY.processPref,
    );
    const granted = this.#findbarCommands.capture();
    return () =>
      !!granted && ready() && window.document === document && granted();
  }

  // A Core menu item is a proposal for this exact publication. The regular
  // transaction still verifies the pinned bytes and the expected revision.
  // Never offer it for signed, stateful or inactive packages.
  windowPolicyRollback(window: Window) {
    if (!FEATURE_HOST_TEST_BUILD || this.#record.selectedVersion !== "v2") {
      return;
    }
    const policy = this.windowPolicyTrial(window);
    if (!policy) return;
    const permitted = this.#isolatedPolicy === FINDBAR_PLACEMENT_FEATURE_ID
      ? this.#findbarCommandPermission(window)
      : undefined;
    const revision = this.#record.stateRevision;
    const current = () =>
      this.#admissionsOpen && this.#record.stateRevision === revision &&
      !this.#record.pending && !this.#record.attempt &&
      this.#record.selectedVersion === "v2" &&
      this.#record.rollbackVersion === "v1" &&
      this.#rollbackEligible(this.#record) && (!permitted || permitted()) &&
      policy.current();
    if (current()) return { revision, current };
  }

  // Trial only. Bind enable to the original ready document and durable choice.
  // Update additionally requires the live v1 publication in this window.
  #findbarSelection(window: Window, operation: "enable" | "update") {
    if (
      !FEATURE_HOST_TEST_BUILD || this.#testWritesEnabled ||
      this.#signedExecution ||
      this.#isolatedPolicy !== FINDBAR_PLACEMENT_FEATURE_ID ||
      this.#definitionFingerprint !== FINDBAR_POLICY.fingerprint ||
      !FINDBAR_POLICY.experimentEnabled()
    ) return;
    const permitted = this.#findbarCommandPermission(
      window,
      operation === "enable",
    );
    const revision = this.#record.stateRevision;
    const policy = operation === "update"
      ? this.windowPolicyTrial(window)
      : undefined;
    const current = () =>
      this.#record.stateRevision === revision && !this.#record.pending &&
      !this.#record.attempt && this.#selectedEligible(this.#record) &&
      permitted() &&
      (operation === "update"
        ? this.#admissionsOpen && policy?.version === "v1" && policy.current()
        : this.recoveryStatus === "disabled" && !this.#running &&
          !this.#publishedToken);
    if (current()) return { revision, current };
  }

  windowPolicyUpdate(window: Window) {
    return this.#findbarSelection(window, "update");
  }

  windowPolicyEnable(window: Window) {
    return this.#findbarSelection(window, "enable");
  }

  get diagnostics(): Readonly<M0Record> {
    return JSON.parse(JSON.stringify(this.#record)) as M0Record;
  }

  get generationForTests(): number {
    if (!this.#testWritesEnabled) throw new Error("test diagnostics disabled");
    return this.#generation;
  }

  get lastActivationFailureForTests(): ActivationFailure | null {
    return FEATURE_HOST_TEST_BUILD && !this.#closed
      ? this.#lastActivationFailure
      : null;
  }

  get lastActivationDeadlineStepForTests(): ActivationFailure | null {
    return FEATURE_HOST_TEST_BUILD && !this.#closed
      ? this.#lastActivationDeadlineStep
      : null;
  }

  get brokerRefusalsForTests() {
    if (!FEATURE_HOST_TEST_BUILD || this.#closed) return null;
    if (this.#running) return this.#running.scope.brokerRefusalsForTests;
    return this.#stoppedRefusals && { ...this.#stoppedRefusals };
  }

  get activationDurationForTests() {
    if (
      !FEATURE_HOST_TEST_BUILD || !this.#activationMs ||
      this.recoveryStatus !== "active" || !this.#running ||
      this.#running.scope.revoked || this.#activeToken !== this.#publishedToken
    ) return null;
    return { ...this.#activationMs };
  }

  get runningLifecycleForTests(): M0Lifecycle | null {
    return this.#running?.lifecycleForTests ?? null;
  }

  get runningScopeDiagnosticsForTests(): {
    resources: number;
    childScopes: number;
    tasks: number;
    pendingTasks: number;
    observedTaskRejections: number;
    taskFailures: number;
  } {
    return this.#running?.scopeDiagnosticsForTests ??
      {
        resources: 0,
        childScopes: 0,
        tasks: 0,
        pendingTasks: 0,
        observedTaskRejections: 0,
        taskFailures: 0,
      };
  }

  get windowIdsForTests(): string[] {
    return [...this.#windows.keys()];
  }

  get windowLifecycleDiagnosticsForTests(): {
    observers: boolean;
    tracked: number;
    pendingStartup: number;
    readyWaiters: number;
    admissionTasks: number;
    pendingDetaches: number;
    cleanupFailures: number;
  } {
    return {
      observers: this.#windowObserverInstalled,
      tracked: this.#windowEntries.size,
      pendingStartup: this.#pendingStartupWindows.size,
      // Created windows wait on the observer, not a timer. The only
      // per-attachment waiters are the close-aware test readiness gates.
      readyWaiters: this.#pendingStartupWindows.size +
        [...this.#closeWaiters.values()].reduce(
          (count, waiters) => count + waiters.size,
          0,
        ),
      admissionTasks: this.#windowAdmissionTasks.size,
      pendingDetaches: [...this.#windowDetachments.values()].reduce(
        (count, pending) => count + pending.size,
        0,
      ),
      cleanupFailures: [...this.#windowCleanupFailures.values()].reduce(
        (count, failures) => count + failures.length,
        0,
      ),
    };
  }

  windowIdForTests(window: Window): string | null {
    return this.#windowEntries.get(window)?.id ?? null;
  }

  deferWindowAttachForTests(windowId: string): {
    entered: Promise<void>;
    release(): void;
  } {
    if (!this.#testWritesEnabled || this.#nextWindowAttachGate) {
      throw new Error("window attach gate unavailable");
    }
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => enter = resolve);
    const promise = new Promise<void>((resolve) => release = resolve);
    this.#nextWindowAttachGate = { windowId, entered: enter, promise };
    return { entered, release };
  }

  deferWindowAttachCompletionForTests(windowId = "*"): {
    entered: Promise<void>;
    release(): void;
  } {
    if (
      !this.#testWritesEnabled || this.#nextWindowAttachCompletionGate
    ) throw new Error("window attach completion gate unavailable");
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => enter = resolve);
    const promise = new Promise<void>((resolve) => release = resolve);
    this.#nextWindowAttachCompletionGate = {
      windowId,
      entered: enter,
      promise,
    };
    return { entered, release };
  }

  registerWindowCleanupForTests(windowId: string, cleanup: Cleanup): void {
    if (!this.#testWritesEnabled || !this.#running) {
      throw new Error("window cleanup registration unavailable");
    }
    this.#running.scope.child(windowId).register(cleanup);
  }

  failWindowAttachForTests(windowId = "*"): void {
    if (!this.#testWritesEnabled) {
      throw new Error("test attach failure disabled");
    }
    this.#testAttachFailureWindowId = windowId;
  }

  excludeWindowsForTests(): void {
    if (!this.#testWritesEnabled || this.#running) {
      throw new Error("window exclusion is unavailable");
    }
    this.#testExcludeWindows = true;
    for (const window of this.#windowEntries.keys()) this.#forgetWindow(window);
  }

  useOnlyWindowForTests(window: Window): void {
    if (!this.#testWritesEnabled || this.#running || window.closed) {
      throw new Error("window filter is unavailable");
    }
    this.#testExcludeWindows = false;
    this.#testOnlyWindows = new WeakSet([window]);
    this.#testOnlyWindowForTests = window;
    for (const current of this.#windowEntries.keys()) {
      if (current !== window) this.#forgetWindow(current);
    }
    this.#onWindowOpened(window);
  }

  get evaluationCountForTests(): number {
    return this.#evaluations;
  }

  committedPendingPublishRecordForTests(): Record<string, unknown> | null {
    if (!this.#testWritesEnabled) {
      throw new Error("test record capture disabled");
    }
    return this.#committedPendingPublishForTests
      ? JSON.parse(
        JSON.stringify(this.#committedPendingPublishForTests),
      ) as Record<string, unknown>
      : null;
  }

  setNextWriteFaultForTests(
    mode: "before_replace" | "after_replace",
    skip = 0,
  ): void {
    if (!this.#testWritesEnabled) throw new Error("test write fault disabled");
    if (!Number.isInteger(skip) || skip < 0 || skip > 32) {
      throw new Error("invalid write fault offset");
    }
    this.#nextWriteFault = { mode, skip };
  }

  install(txId: string, expectedRevision: number, version: string) {
    return this.#execute(txId, expectedRevision, "install", version);
  }

  enable(txId: string, expectedRevision: number, stillOffered?: () => boolean) {
    return this.#execute(txId, expectedRevision, "enable", null, stillOffered);
  }

  disable(txId: string, expectedRevision: number) {
    return this.#execute(txId, expectedRevision, "disable", null);
  }

  update(
    txId: string,
    expectedRevision: number,
    version: string,
    stillOffered?: () => boolean,
  ) {
    return this.#execute(
      txId,
      expectedRevision,
      "update",
      version,
      stillOffered,
    );
  }

  rollback(
    txId: string,
    expectedRevision: number,
    stillOffered?: () => boolean,
  ) {
    return this.#execute(
      txId,
      expectedRevision,
      "rollback",
      null,
      stillOffered,
    );
  }

  queryOutcome(txId: string): Outcome | "outcome_unknown_or_expired" {
    const found = this.#findOutcome(txId);
    return found === "outcome_unknown_or_expired"
      ? found
      : detachedOutcome(found);
  }

  signedStateForTests(): Readonly<{
    featureId: string;
    revision: number;
    desiredEnabled: boolean;
    selectedVersion: string | null;
    selectedDigest: string | null;
    selectedHealth: string;
    rollbackVersion: string | null;
    rollbackDigest: string | null;
    blocked: boolean;
    providerBlockReason: M0ProviderBlockReason | null;
  }> {
    return Object.freeze({
      featureId: this.#identityCatalog.featureId,
      revision: this.#record.stateRevision,
      desiredEnabled: this.#record.desiredEnabled,
      selectedVersion: this.#record.selectedVersion,
      selectedDigest: this.#record.selectedDigest,
      selectedHealth: this.#record.selectedHealth,
      rollbackVersion: this.#record.rollbackVersion,
      rollbackDigest: this.#record.rollbackDigest,
      blocked: this.#volatileBlocked || this.#record.blockedReason !== null,
      providerBlockReason: this.#providerBlockReason,
    });
  }

  #findOutcome(txId: string): Outcome | "outcome_unknown_or_expired" {
    if (this.#record.pending?.txId === txId) {
      return {
        txId,
        request: this.#record.pending.request,
        status: "pending",
        selectedVersion: this.#record.selectedVersion,
      };
    }
    if (this.#record.lastOutcome?.txId === txId) {
      return this.#record.lastOutcome;
    }
    return this.#record.recentOutcomes.find((entry) => entry.txId === txId) ??
      "outcome_unknown_or_expired";
  }

  // A lost response only authorizes a lookup. After eviction the caller
  // must reconcile current state before deciding on a separate operation.
  retryExisting(
    txId: string,
    expected?: RetryRequest,
  ): Outcome | "outcome_unknown_or_expired" {
    const outcome = this.queryOutcome(txId);
    if (
      outcome !== "outcome_unknown_or_expired" && expected !== undefined &&
      !matchesRetry(outcome.request, expected)
    ) throw new Error("transaction ID payload conflict");
    return outcome;
  }

  shutdown(): Promise<DisposeReport> {
    if (this.#shutdownPromise) return this.#shutdownPromise;
    this.#closed = true;
    this.#revocationEpoch += 1;
    this.#admissionsOpen = false;
    const retiring = this.#queued.length ? this.#running : null;
    this.#publishedToken = null;
    this.#shutdownPromise = Promise.resolve().then(async () => {
      // A writer may still own the journal indefinitely. Even before
      // publication a candidate can own a process and window scopes.
      // Stop it independently, keeping the root until the writer drains.
      const retired = retiring
        ? await this.#stopRuntime(retiring, "host-shutdown")
        : null;
      await this.#queue;
      const admissions = await Promise.allSettled([
        ...this.#windowAdmissionTasks.values(),
      ]);
      if (admissions.some((entry) => entry.status === "rejected")) {
        this.#markCleanupUnproven("window-admission-rejected");
      }
      this.#activeToken = null;
      this.#publishedToken = null;
      const result = this.#running && this.#running !== retiring
        ? await this.#stopRuntime(this.#running, "host-shutdown")
        : retired ?? { errors: [], timedOut: false };
      this.#running = null;
      if (this.#signedExecution) await this.#awaitAllWindowDetachments();
      try {
        this.#hubClaim?.release();
      } catch {
        this.#markCleanupUnproven("hub-host-release");
      }
      this.#hubClaim = null;
      try {
        this.#appMenuClaim?.release();
      } catch {
        this.#markCleanupUnproven("app-menu-host-release");
      }
      this.#appMenuClaim = null;
      if (this.#pinnedMenuFallback) {
        try {
          this.#appMenuRegistry.setFallback(this.#pinnedMenuFallback, null);
        } catch {
          this.#markCleanupUnproven("app-menu-fallback-release");
        }
      }
      this.#windows.clear();
      this.#markers.clear();
      this.#windowEntries.clear();
      if (
        result.errors.length === 0 && !result.timedOut &&
        !this.#cleanupUnproven &&
        !this.#record.blockedReason &&
        !this.#volatileBlocked
      ) owners.delete(this.root);
      else this.#volatileBlocked = true;
      this.#shutdownCompleted = true;
      // A clean runtime stop cannot attest to the host's own resources.
      // Signed callers also check the separate quiescence evidence.
      if (
        !this.#signedExecution && this.#cleanupUnproven && !result.errors.length
      ) {
        return { ...result, errors: ["host cleanup unconfirmed"] };
      }
      return result;
    });
    // Revoke before calling listeners. A second shutdown during cleanup
    // must join the original one, even when a registration has been lost.
    if (this.#findbarCommands && !this.#findbarCommands.close()) {
      this.#markCleanupUnproven("findbar-command-observers");
    }
    this.#abortHubWaits(new Error("host shutdown"));
    this.#removeWindowObservers();
    this.#attaching.clear();
    this.#windows.clear();
    this.#markers.clear();
    return this.#shutdownPromise;
  }

  #markCleanupUnproven(evidence: string): void {
    this.#cleanupUnproven = true;
    recordM3cCleanupEvidence(this.#cleanupEvidence, evidence);
  }

  #recordDisposeReport(report: DisposeReport, path: string): void {
    if (
      report.errors.length || report.timedOut ||
      (report.pendingTasks ?? 0) > 0 || (report.pendingResources ?? 0) > 0
    ) this.#markCleanupUnproven(path);
  }

  #blockOnProviderFailure(error: M0ProviderInfrastructureFailure): void {
    this.#providerBlockReason = error.reason;
    this.#volatileBlocked = true;
    if (error.reason === "cache-io") this.#storageQuarantine = true;
  }

  #blockOnStorageFailure(): void {
    this.#volatileBlocked = true;
    this.#storageQuarantine = true;
  }

  providerBlockReasonForSignedTests(): M0ProviderBlockReason | null {
    return this.#providerBlockReason;
  }

  async #stopRuntime(
    runtime: M0ModuleHost,
    reason: string,
  ): Promise<DisposeReport> {
    try {
      const report = await runtime.stop(reason);
      this.#recordDisposeReport(report, "runtime-stop:" + reason);
      return report;
    } catch (error) {
      this.#markCleanupUnproven("runtime-stop-rejected:" + reason);
      if (!this.#signedExecution && reason !== "host-shutdown") throw error;
      return { errors: ["runtime stop rejected"], timedOut: false };
    } finally {
      // Keep only the latest generation's two counts for local recovery
      // after a failed activation. Never hold the scope alive for a report.
      if (
        FEATURE_HOST_TEST_BUILD && !this.#closed &&
        this.#generation === runtime.generation
      ) {
        this.#stoppedRefusals = runtime.scope.brokerRefusalsForTests;
      }
    }
  }

  async #awaitAllWindowDetachments(): Promise<void> {
    while (
      this.#windowDetachments.size || this.#signedWindowCleanupTasks.size
    ) {
      const pending = [
        ...[...this.#windowDetachments.values()].flatMap((set) => [...set]),
        ...this.#signedWindowCleanupTasks,
      ];
      if (!pending.length) {
        this.#windowDetachments.clear();
        break;
      }
      const settled = await Promise.allSettled(pending);
      if (settled.some((entry) => entry.status === "rejected")) {
        this.#markCleanupUnproven("window-detach-rejected");
      }
      for (const entry of settled) {
        if (
          entry.status === "fulfilled" &&
          (entry.value.errors.length > 0 || entry.value.timedOut ||
            (entry.value.pendingTasks ?? 0) > 0 ||
            (entry.value.pendingResources ?? 0) > 0)
        ) this.#markCleanupUnproven("window-detach-incomplete");
      }
    }
  }

  quiescenceForSignedTests(): M0QuiescenceResult {
    const evidence = [...this.#cleanupEvidence];
    if (!this.#closed) evidence.push("host-not-closed");
    if (!this.#shutdownCompleted) evidence.push("shutdown-incomplete");
    if (this.#running) evidence.push("runtime-still-owned");
    if (this.#queued.length) evidence.push("engine-queue-pending");
    if (this.#windowObserverInstalled) {
      evidence.push("window-observer-installed");
    }
    if (this.#windowAdmissionTasks.size) {
      evidence.push("window-admission-pending");
    }
    if (this.#windowDetachments.size) evidence.push("window-detach-pending");
    if (this.#signedWindowCleanupTasks.size) {
      evidence.push("signed-window-cleanup-pending");
    }
    if (this.#windowCleanupFailures.size) {
      evidence.push("window-cleanup-failed");
    }
    if (this.#hubClaim || this.#appMenuClaim) {
      evidence.push("registry-host-claim-retained");
    }
    const bounded = evidence.slice(0, 16).map((entry) => entry.slice(0, 96));
    return {
      proven: bounded.length === 0 && !this.#cleanupUnproven,
      evidence: Object.freeze(bounded),
    };
  }

  #enqueue<T>(command: QueueCommand, operation: () => Promise<T>): Promise<T> {
    if (this.#closed) return Promise.reject(new Error("M0 host closed"));
    let count = 0;
    for (const { command: prior } of this.#queued) {
      // A priority stop must never take an admitted request's ID before
      // the original descriptor has reached the journal.
      if (
        command.kind !== "quarantine" && prior.kind !== "quarantine" &&
        command.txId === prior.txId &&
        !matchesRetry(prior.request, command.request)
      ) return Promise.reject(new Error("transaction ID payload conflict"));
      if (command.kind === prior.kind) count++;
    }
    if (count >= QUEUE_LIMITS[command.kind]) {
      return Promise.reject(new Error("busy"));
    }
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const entry = {
      command,
      run: async () => {
        try {
          resolve(await operation());
        } catch (error) {
          reject(error);
        } finally {
          this.#queued.splice(this.#queued.indexOf(entry), 1);
          // A stale stop or a known pre-write failure leaves the original
          // owner live. Revisit only windows that still exist and are ready.
          if (
            command.kind === "disable" && this.#rescanAdmissions &&
            this.#admissionsOpen && !this.#closed && !this.#volatileBlocked
          ) this.#scheduleWindowAdmissions();
        }
      },
    };
    this.#queued.push(entry);
    // Pick at dispatch time, FIFO within each class. The active writer
    // always finishes before a stop can recheck its revision and write.
    this.#queue = this.#queue.then(() => {
      const next = this.#queued.find((item) =>
        item.command.kind === "quarantine"
      ) ??
        this.#queued.find((item) => item.command.kind === "disable") ??
        this.#queued[0];
      return next.run();
    });
    return promise;
  }

  #assertOperationCurrent(operationEpoch: number): void {
    if (this.#closed) throw new Error("host shutdown");
    if (
      this.#volatileBlocked || this.#record.blockedReason ||
      this.#revocationEpoch !== operationEpoch
    ) throw new Error("quarantined");
  }

  #isCurrentGeneration(runtime: M0ModuleHost, token: string): boolean {
    return !this.#closed && !this.#volatileBlocked &&
      !this.#record.blockedReason && this.#running === runtime &&
      this.#activeToken === token;
  }

  #assertGenerationCurrent(
    operationEpoch: number,
    runtime: M0ModuleHost,
    token: string,
  ): void {
    this.#assertOperationCurrent(operationEpoch);
    if (!this.#isCurrentGeneration(runtime, token)) {
      throw new Error("generation revoked");
    }
  }

  async #write(
    next: Omit<M0Record, "stateRevision"> & { stateRevision?: number },
  ): Promise<M0Record> {
    const nextRevision = this.#record.stateRevision + 1;
    if (!Number.isSafeInteger(nextRevision)) {
      throw new Error("state revision exhausted");
    }
    const committed = {
      ...next,
      stateRevision: nextRevision,
    } as M0Record;
    validateRecord(committed, this.#identityCatalog);
    const prepared = this.#recordStore.prepare(committed, this.#record);
    // Validate the descriptor and signed high-water rules first. If the
    // active owner is still releasing a closed window, defer either live
    // switch before PREPARED. An explicit retry must revalidate.
    // A failure after PREPARED still follows normal recovery/quarantine.
    if (
      this.#signedExecution && this.#publishedToken &&
      this.#record.desiredEnabled && !this.#record.pending &&
      (committed.pending?.op === "update" ||
        committed.pending?.op === "rollback") &&
      committed.pending.phase === "PREPARED" &&
      this.#windowDetachments.get(this.#publishedToken)?.size
    ) {
      if (this.#isolatedPolicy && this.#running) {
        featureRecovery.noteWindowCleanupDeferral(
          this.#isolatedPolicy,
          this.#running.scope.signal,
          committed.pending.op,
        );
      }
      throw new Error("update-deferred-window-cleanup");
    }
    const plan = this.#nextWriteFault;
    const fault = plan?.skip === 0 ? plan.mode : null;
    if (plan) {
      if (plan.skip === 0) this.#nextWriteFault = null;
      else this.#nextWriteFault = { ...plan, skip: plan.skip - 1 };
    }
    if (fault === "before_replace") throw new StorageFailure(false);
    try {
      if (this.#signedExecution && this.#recoveryDeadline !== null) {
        // Signed journal replacement has multiple submissions. Track
        // the whole attempt and check again before each irreversible step.
        await this.#duringOpen(
          (check) => prepared.commit(check),
          committed.blockedReason === "recovery-deadline" &&
            committed.lastOutcome?.status === "failed_quarantined",
        );
      } else await prepared.commit();
    } catch (error) {
      if (isRecoveryDeadline(error)) throw error;
      if (error instanceof M0RecordCommitFailure) {
        throw new StorageFailure(error.uncertain);
      }
      throw new StorageFailure();
    }
    if (
      this.#testWritesEnabled &&
      committed.lastOutcome?.status === "committed_pending_publish"
    ) this.#committedPendingPublishForTests = committed;
    if (fault !== "after_replace" || this.#signedExecution) {
      this.#record = committed;
    }
    if (fault === "after_replace") throw new StorageFailure();
    if (this.#afterDurableWriteForTests) {
      const snapshot = JSON.parse(JSON.stringify(committed)) as Record<
        string,
        unknown
      >;
      await this.#afterDurableWriteForTests(snapshot);
    }
    return committed;
  }

  #execute(
    txId: string,
    expectedRevision: number,
    op: Operation,
    target: string | null,
    stillOffered?: () => boolean,
  ): Promise<Outcome> {
    if (!FEATURE_HOST_TEST_BUILD && !this.#productionSignedStarlightHub) {
      return Promise.reject(new Error("invalid-policy"));
    }
    if (!isTxId(txId)) {
      return Promise.reject(new Error("invalid transaction ID"));
    }
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      return Promise.reject(new Error("invalid expected revision"));
    }
    const request: Descriptor = {
      featureId: this.#definition.featureId,
      op,
      expectedRevision,
      target,
      recoveryEpoch: null,
      normalizedInput: `${op}:${target ?? "none"}`,
    };
    if (!isDescriptor(request, this.#identityCatalog)) {
      return Promise.reject(new Error("invalid transaction descriptor"));
    }
    const known = this.#findOutcome(txId);
    if (known !== "outcome_unknown_or_expired") {
      if (!matchesRetry(known.request, request)) {
        return Promise.reject(new Error("transaction ID payload conflict"));
      }
      return Promise.resolve(detachedOutcome(known));
    }
    if (expectedRevision !== this.#record.stateRevision) {
      return Promise.reject(new Error("stale_revision"));
    }
    const kind = op === "disable" ? "disable" : "normal";
    return this.#enqueue({ kind, txId, request }, async () => {
      if (this.#closed) throw new Error("M0 host closed");
      const queuedKnown = this.#findOutcome(txId);
      if (queuedKnown !== "outcome_unknown_or_expired") {
        if (!matchesRetry(queuedKnown.request, request)) {
          throw new Error("transaction ID payload conflict");
        }
        return detachedOutcome(queuedKnown);
      }
      if (expectedRevision !== this.#record.stateRevision) {
        throw new Error("stale_revision");
      }
      try {
        return detachedOutcome(
          await this.#perform(txId, request, stillOffered),
        );
      } catch (error) {
        if (error instanceof M0ProviderInfrastructureFailure) {
          this.#blockOnProviderFailure(error);
          if (this.#signedExecution) {
            // ensure() may fail before PREPARED, while the old publication
            // still owns its child and window effects. A blocked host cannot
            // accept a later disable. Revoke without rewriting the journal.
            if (this.#running) {
              await this.#retireBlockedRuntime(
                this.#running,
                "provider-failure",
              );
            }
            throw error;
          }
          return {
            txId,
            request,
            status: "storage_failed",
            selectedVersion: this.#record.selectedVersion,
          };
        }
        if (!(error instanceof StorageFailure)) throw error;
        if (error.uncertain || this.#record.pending?.txId === txId) {
          this.#blockOnStorageFailure();
        }
        return {
          txId,
          request,
          status: "storage_failed",
          selectedVersion: this.#record.selectedVersion,
        };
      } finally {
        // Keep window identities through any permitted fallback, but never
        // beyond the command if the policy has no generation left.
        this.#releaseIdlePolicyWindows();
      }
    });
  }

  async #perform(
    txId: string,
    request: Descriptor,
    stillOffered?: () => boolean,
  ): Promise<Outcome> {
    const operationEpoch = this.#revocationEpoch;
    this.#assertOperationCurrent(operationEpoch);
    const before = this.#record;
    if (this.#volatileBlocked || this.#record.blockedReason) {
      throw new Error("quarantined");
    }
    if (
      this.#record.pending ||
      this.#record.lastOutcome?.status === "committed_pending_publish"
    ) throw new Error("recovery required before new transaction");
    // Cache verification and the data reader are separate async boundaries.
    // A restored preference cannot renew the grant of an interrupted command.
    const checkSelection = () => {
      this.#assertOperationCurrent(operationEpoch);
      this.#requireSelectionPermission();
      // A menu's document and generation authorize preflight only. Once
      // prepared, recovery follows the journal even if that window closes.
      if (stillOffered && !stillOffered()) {
        throw new Error("Selection no longer available");
      }
    };
    if (request.op === "install") {
      if (before.selectedVersion !== null || !request.target) {
        throw new Error("invalid install");
      }
      checkSelection();
      this.#recordStore.checkNewAdmission?.(request.target);
      const fixture = await this.#store.ensure(request.target, checkSelection);
      checkSelection();
      await this.#write({
        ...before,
        pending: {
          op: request.op,
          txId,
          request,
          before: snapshotRecord(before),
          targetVersion: fixture.version,
          targetDigest: fixture.digest,
          phase: "PREPARED",
        },
      });
      return await this.#finishInactiveSelection(
        txId,
        request,
        operationEpoch,
        {
          ...this.#record,
          selectedVersion: fixture.version,
          selectedDigest: fixture.digest,
          desiredEnabled: false,
          selectedHealth: "unverified",
          selectedHealthBuild: null,
        },
      );
    }
    if (!before.selectedVersion || !before.selectedDigest) {
      throw new Error("not installed");
    }
    if (request.op === "disable") {
      if (!before.desiredEnabled) throw new Error("already disabled");
      const previousAdmission = this.#admissionsOpen;
      const pending: PendingTransaction = {
        op: request.op,
        txId,
        request,
        before: snapshotRecord(before),
        targetVersion: before.selectedVersion,
        targetDigest: before.selectedDigest,
        phase: "PREPARED",
      };
      try {
        await this.#write({
          ...before,
          desiredEnabled: false,
          pending,
          attempt: null,
        });
      } catch (error) {
        if (!(error instanceof StorageFailure) || !error.uncertain) {
          if (!this.#closed && this.#revocationEpoch === operationEpoch) {
            this.#admissionsOpen = previousAdmission;
            if (previousAdmission) this.#scheduleWindowAdmissions();
          }
        } else if (this.#running) {
          // The disable intent may already be durable. Stop this session
          // without writing over it or claiming success. Reopen reconciles
          // the actual record, including an interrupted PREPARED disable.
          await this.#retireAfterStorageFailure(this.#running, "disable");
        }
        throw error;
      }
      this.#assertOperationCurrent(operationEpoch);
      this.#abortHubWaits(new Error("feature disabled"));
      this.#admissionsOpen = false;
      const oldRuntime = this.#running;
      const hadHubPages = oldRuntime !== null &&
        this.#hubGenerationLeases.has(oldRuntime);
      let hubW0: readonly HubLiveDocument[] = [];
      let hubDiscoveryFailed = false;
      if (hadHubPages) {
        try {
          hubW0 = this.#hubRegistry.captureW0(
            this.#captureWindows().map((entry) => entry.id),
          );
        } catch {
          hubDiscoveryFailed = true;
        }
      }
      const stopped = oldRuntime
        ? await this.#stopRuntime(oldRuntime, "disable")
        : { errors: [], timedOut: false };
      this.#assertOperationCurrent(operationEpoch);
      this.#running = null;
      this.#activeToken = null;
      this.#publishedToken = null;
      this.#windows.clear();
      this.#markers.clear();
      if (stopped.errors.length || stopped.timedOut) {
        return await this.#quarantine(txId, request, "disable-cleanup-failure");
      }
      if (hadHubPages) {
        if (hubDiscoveryFailed || !this.#hubClaim) {
          return await this.#quarantine(
            txId,
            request,
            "disable-hub-discovery-failure",
          );
        }
        try {
          await this.#withHubPublication((signal) =>
            this.#hubRegistry.publishRemoval(
              this.#hubClaim!,
              hubW0,
              signal,
              this.#hubPublicationTimeoutMs,
            )
          );
        } catch {
          return await this.#quarantine(
            txId,
            request,
            "disable-hub-publication-failure",
          );
        }
      }
      if (!this.#releaseIdlePolicyWindows()) {
        return await this.#quarantine(txId, request, "disable-cleanup-failure");
      }
      const outcome = await this.#terminal(txId, request, "succeeded", {
        ...this.#record,
        desiredEnabled: false,
        pending: null,
        attempt: null,
      });
      this.#admissionsOpen = true;
      return outcome;
    }
    if (request.op === "enable" && before.desiredEnabled) {
      throw new Error("already enabled");
    }
    const targetVersion = request.op === "enable"
      ? before.selectedVersion
      : request.op === "rollback"
      ? before.rollbackVersion
      : request.target;
    if (!targetVersion) throw new Error("missing target version");
    if (
      request.op === "rollback" &&
      before.rollbackDigest === before.selectedDigest
    ) {
      throw new Error("rollback target is already selected");
    }
    if (request.op === "rollback" && !this.#rollbackEligible(before)) {
      throw new Error("rollback target lacks current-build health proof");
    }
    // The facade checked its grant before entering the engine queue.
    // Recheck across preflight, before any command can reach PREPARED.
    checkSelection();
    if (request.op === "update") {
      this.#recordStore.checkNewAdmission?.(targetVersion);
    }
    const fixture = await this.#store.ensure(targetVersion, checkSelection);
    checkSelection();
    if (request.op === "enable" || before.desiredEnabled) {
      if (request.op === "enable") this.#installWindowObservers();
      return await this.#activate(
        txId,
        request,
        before,
        fixture,
        "succeeded",
        undefined,
        operationEpoch,
      );
    }
    if (request.op === "update" || request.op === "rollback") {
      const rollbackTarget = this.#healthyRollbackTarget(
        before,
        fixture.digest,
      );
      await this.#write({
        ...before,
        pending: {
          op: request.op,
          txId,
          request,
          before: snapshotRecord(before),
          targetVersion: fixture.version,
          targetDigest: fixture.digest,
          phase: "PREPARED",
        },
      });
      return await this.#finishInactiveSelection(
        txId,
        request,
        operationEpoch,
        {
          ...this.#record,
          selectedVersion: fixture.version,
          selectedDigest: fixture.digest,
          selectedHealth: request.op === "rollback" ? "verified" : "unverified",
          selectedHealthBuild: request.op === "rollback"
            ? before.rollbackHealthBuild
            : null,
          rollbackVersion: rollbackTarget?.version ?? null,
          rollbackDigest: rollbackTarget?.digest ?? null,
          rollbackHealthBuild: rollbackTarget?.healthBuild ?? null,
          pending: null,
          attempt: null,
        },
      );
    }
    throw new Error("unsupported operation");
  }

  #requireSelectionPermission(): void {
    if (this.#activationAllowed && !this.#activationAllowed()) {
      throw new Error("invalid-policy");
    }
  }

  async #finishInactiveSelection(
    txId: string,
    request: Descriptor,
    operationEpoch: number,
    next: M0Record & { selectedVersion: string },
  ): Promise<Outcome> {
    this.#assertOperationCurrent(operationEpoch);
    // No activation follows an inactive selection. PREPARED may have
    // yielded to a data edit since ensure() checked the proposed reader.
    // The original trial grant must still be live before another read
    // and before selection, even if the mode was restored in between.
    try {
      this.#requireSelectionPermission();
      if (this.#store.checkCurrentData) {
        await this.#store.checkCurrentData(next.selectedVersion);
        this.#requireSelectionPermission();
      }
    } catch (error) {
      if (error instanceof M0ProviderInfrastructureFailure) throw error;
      this.#assertOperationCurrent(operationEpoch);
      // Keep the selection and stop intent in PREPARED. The journal
      // already advanced the release floor on admission.
      return await this.#terminal(
        txId,
        request,
        "failed_restored",
        this.#record,
      );
    }
    this.#assertOperationCurrent(operationEpoch);
    return await this.#terminal(txId, request, "succeeded", next);
  }

  #selectedEligible(record: M0Record): boolean {
    return record.selectedVersion !== null &&
      record.selectedDigest ===
        this.#identityCatalog.digestForVersion(record.selectedVersion) &&
      record.selectedHealth === "verified" &&
      record.selectedHealthBuild?.hostBuildId === HOST_BUILD_ID &&
      record.selectedHealthBuild.runtimeBuildId === Services.appinfo.appBuildID;
  }

  #rollbackEligible(record: M0Record): boolean {
    return record.rollbackVersion !== null &&
      record.rollbackDigest !== record.selectedDigest &&
      record.rollbackDigest ===
        this.#identityCatalog.digestForVersion(record.rollbackVersion) &&
      record.rollbackHealthBuild?.hostBuildId === HOST_BUILD_ID &&
      record.rollbackHealthBuild.runtimeBuildId === Services.appinfo.appBuildID;
  }

  #healthyRollbackTarget(
    record: M0Record,
    selectedDigest: string,
  ): {
    version: string;
    digest: string;
    healthBuild: M0Record["rollbackHealthBuild"];
  } | null {
    if (
      record.selectedVersion && record.selectedDigest &&
      record.selectedDigest !== selectedDigest &&
      this.#selectedEligible(record)
    ) {
      return {
        version: record.selectedVersion,
        digest: record.selectedDigest,
        healthBuild: record.selectedHealthBuild,
      };
    }
    if (
      record.rollbackVersion && record.rollbackDigest &&
      record.rollbackDigest !== selectedDigest &&
      this.#rollbackEligible(record)
    ) {
      return {
        version: record.rollbackVersion,
        digest: record.rollbackDigest,
        healthBuild: record.rollbackHealthBuild,
      };
    }
    return null;
  }

  async #activate(
    txId: string,
    request: Descriptor,
    before: M0Record,
    fixture: M0FixtureValue,
    mode: "succeeded" | "failed_restored" | "republish" = "succeeded",
    windowSnapshot?: readonly WindowEntry[],
    operationEpoch = this.#revocationEpoch,
  ): Promise<Outcome> {
    this.#assertOperationCurrent(operationEpoch);
    if (this.#recoveryExpired()) {
      return await this.#quarantine(txId, request, "recovery-deadline");
    }
    const republishing = mode === "republish";
    let committedInThisActivation = republishing;
    let terminalOutcome: Outcome | null = null;
    let activationCompleted = false;
    let activationFailure: Error | null = null;
    const assertNoActivationFailure = (): void => {
      if (activationFailure) throw activationFailure;
      if (this.#activationAllowed && !this.#activationAllowed()) {
        throw new Error("invalid-policy");
      }
      if (!terminalOutcome && this.#recoveryExpired()) {
        throw new Error("recovery-deadline");
      }
    };
    const committedOutcome = this.#record.lastOutcome;
    const recoveryPending = this.#record.pending;
    const committedFallbackRecovery =
      committedOutcome?.status === "committed_pending_publish" &&
      committedOutcome.txId === txId && recoveryPending?.txId === txId &&
      recoveryPending.targetDigest === fixture.digest &&
      recoveryPending.before.selectedDigest !== fixture.digest;
    const verifiedFixture = fixture;
    const previousAdmission = this.#admissionsOpen;
    const previousPublishedToken = this.#publishedToken;
    const windows = windowSnapshot
      ? [...windowSnapshot]
      : this.#captureWindows();
    let pending = this.#record.pending?.txId === txId ? this.#record.pending : {
      op: request.op,
      txId,
      request,
      before: snapshotRecord(before),
      targetVersion: fixture.version,
      targetDigest: fixture.digest,
      phase: "PREPARED" as const,
    };
    if (!republishing && this.#record.pending?.txId !== txId) {
      try {
        await this.#write({ ...before, pending, attempt: null });
        this.#assertOperationCurrent(operationEpoch);
      } catch (error) {
        if (isRecoveryDeadline(error)) throw error;
        if (
          (!(error instanceof StorageFailure) || !error.uncertain) &&
          !this.#closed && this.#revocationEpoch === operationEpoch &&
          this.#record.pending?.txId !== txId
        ) {
          this.#admissionsOpen = previousAdmission;
          this.#publishedToken = previousPublishedToken;
          if (previousAdmission && previousPublishedToken) {
            for (const [id, window] of this.#windows) {
              const entry = this.#windowEntries.get(window);
              if (entry?.id === id) {
                this.#publishWindowEffects(entry, previousPublishedToken);
              }
            }
            this.#scheduleWindowAdmissions();
          }
        } else if (
          error instanceof StorageFailure && error.uncertain && this.#running
        ) {
          // The replacement intent may be on disk. Retire the old owner
          // without overwriting PREPARED or starting a second generation.
          await this.#retireAfterStorageFailure(this.#running, "replacement");
          this.#restorePinnedMenu();
        }
        throw error;
      }
    }
    this.#abortHubWaits(new Error("feature generation replaced"));
    this.#admissionsOpen = false;
    this.#publishedToken = null;
    if (this.#closed) throw new Error("host shutdown");
    const old = this.#running;
    const previousHadHubPages = old !== null &&
      this.#hubGenerationLeases.has(old);
    if (old) {
      this.#activeToken = null;
      let stopped: DisposeReport;
      this.#appMenuRemovalReasons.set(old, "replacement");
      try {
        stopped = await this.#stopRuntime(old, "replacement");
      } finally {
        this.#appMenuRemovalReasons.delete(old);
      }
      this.#assertOperationCurrent(operationEpoch);
      if (stopped.errors.length || stopped.timedOut) {
        if (this.#running === old) this.#running = null;
        return await this.#quarantine(txId, request, "old-cleanup-failure");
      }
      if (this.#running === old) this.#running = null;
    }
    this.#assertOperationCurrent(operationEpoch);
    this.#windows.clear();
    this.#markers.clear();
    this.#publishedToken = null;
    pending = {
      ...pending,
      targetVersion: fixture.version,
      targetDigest: fixture.digest,
      phase: "OLD_STOPPED",
    };
    const episode = this.#record.attempt ??
      this.#newAttempt(txId, request, fixture.digest);
    // For republication, pending targeting the committed digest consumes
    // the sole retry. Keep that marker until the terminal write below.
    await this.#write({
      ...this.#record,
      pending,
      attempt: { ...episode, targetDigest: fixture.digest },
    });
    this.#assertOperationCurrent(operationEpoch);
    if (this.#recoveryExpired()) {
      return await this.#quarantine(txId, request, "recovery-deadline");
    }
    if (!republishing) {
      if (
        episode.attemptedDigests.includes(fixture.digest) ||
        episode.rejectedDigests.includes(fixture.digest) ||
        episode.attemptedDigests.length + episode.rejectedDigests.length >= 2
      ) {
        return await this.#quarantine(
          txId,
          request,
          "recovery-attempt-exhausted",
        );
      }
      await this.#write({
        ...this.#record,
        pending,
        attempt: {
          ...episode,
          targetDigest: fixture.digest,
          attemptedDigests: [...episode.attemptedDigests, fixture.digest],
        },
      });
      this.#assertOperationCurrent(operationEpoch);
    }
    this.#windows.clear();
    this.#attaching.clear();
    const generation = ++this.#generation;
    const token = `${this.#epoch}:${generation}`;
    const runtime = new M0ModuleHost(
      this.#epoch,
      generation,
      verifiedFixture.digest,
      verifiedFixture.source,
      (epoch, gen, json, sourceWindowId) =>
        this.#broker(
          epoch,
          gen,
          json,
          sourceWindowId,
          token,
          verifiedFixture.compatibility.capabilities,
        ),
      FEATURE_HOST_TEST_BUILD ? this.#now : undefined,
    );
    this.#activeToken = token;
    this.#running = runtime;
    this.#stoppedRefusals = null;
    this.#activationMs = null;
    const failActivation = (error: Error) => {
      activationFailure ??= error;
      if (this.#publishedToken !== token) return;
      // Publication precedes the terminal write. Retire the owner even if
      // that write never returns. The activation remains the sole writer
      // and joins the same stop when it reconciles the receipt below.
      this.#volatileBlocked = true;
      this.#activeQuarantineReason = "post-terminal-failure";
      void this.#retireBlockedRuntime(runtime, "candidate-failed").catch(() => {
        this.#markCleanupUnproven("failed-publication-stop");
      });
      this.#notifyQuarantine();
    };
    let isolated:
      | import("./WindowPolicyProcess.sys.mts").WindowPolicyProcess
      | undefined;
    let activationStep: ActivationFailure = "other";
    let dataRejected = false;
    try {
      this.#assertGenerationCurrent(operationEpoch, runtime, token);
      const featureId = this.#definition.featureId;
      const placementCapability = PLACEMENT_CAPABILITIES.get(featureId);
      if (
        placementCapability &&
        !verifiedFixture.compatibility.capabilities.includes(featureId)
      ) {
        throw new Error(
          `${placementCapability.label} package lacks its capability`,
        );
      }
      if (this.#definition.featureId === HUB_PANEL_MENU_FEATURE_ID) {
        if (!verifiedFixture.compatibility.capabilities.includes("app-menu")) {
          throw new Error("HUB menu fixture lacks app-menu capability");
        }
        if (!this.#appMenuClaim) {
          this.#appMenuClaim = this.#appMenuRegistry.claimHost(
            this.#definition.featureId,
            this.#epoch,
            (window) => {
              const entry = this.#windowEntries.get(window);
              if (entry) this.#scheduleWindowAdmission(entry);
            },
          );
        }
        const onMenuFailure = (
          _owner: { featureId: string; hostEpoch: string; generation: number },
          _connectionId: string,
          error: Error,
          kind: AppMenuFailureKind,
        ): void => {
          if (this.#running !== runtime || this.#activeToken !== token) return;
          if (!activationCompleted) {
            failActivation(error);
            return;
          }
          if (this.#publishedToken === token) {
            void this.#quarantineActiveGeneration(
              runtime,
              token,
              kind === "readiness-timeout"
                ? "app-menu adapter readiness timed out"
                : "app-menu-render-failure",
            );
          }
        };
        const isMenuOwnerCurrent = (): boolean =>
          this.#isCurrentGeneration(runtime, token) &&
          !runtime.scope.revoked && this.#publishedToken === token;
        // Reserve cleanup before staging a generation. At the Core limit
        // there would be no disposer to release the slot for recovery.
        runtime.scope.register(() => {
          const menuLease = this.#appMenuGenerationLeases.get(runtime);
          if (!menuLease) return;
          const reason = this.#appMenuRemovalReasons.get(runtime) ?? "remove";
          const errors = this.#appMenuRegistry.revoke(menuLease, reason);
          if (errors.length) {
            throw new AggregateError(
              errors,
              "app-menu generation cleanup failed",
            );
          }
        });
        const menuLease = this.#appMenuRegistry.beginGeneration(
          {
            featureId: this.#definition.featureId,
            hostEpoch: this.#epoch,
            generation,
          },
          onMenuFailure,
          isMenuOwnerCurrent,
        );
        this.#appMenuGenerationLeases.set(runtime, menuLease);
      }
      let hubW0: readonly HubLiveDocument[] = [];
      if (
        verifiedFixture.compatibility.capabilities.includes("hub-pages") ||
        previousHadHubPages
      ) {
        hubW0 = this.#hubRegistry.captureW0(windows.map((entry) => entry.id));
      }
      // Preflight protects the running owner. Revalidate the reader after
      // OLD_STOPPED and the durable attempt, before creating any child.
      const readCurrent = this.#store.checkCurrentData?.bind(
        this.#store,
        verifiedFixture.version,
      );
      const recheckData = readCurrent
        ? async () => {
          this.#assertGenerationCurrent(operationEpoch, runtime, token);
          assertNoActivationFailure();
          try {
            await this.#duringOpen(readCurrent);
          } catch (error) {
            dataRejected = true;
            throw error;
          }
        }
        : undefined;
      if (recheckData) {
        await recheckData();
        this.#assertGenerationCurrent(operationEpoch, runtime, token);
        assertNoActivationFailure();
      }
      if (this.#isolatedPolicy) {
        const failure = this.#isolatedPolicy === FINDBAR_PLACEMENT_FEATURE_ID
          ? "findbar-process-unavailable"
          : this.#isolatedPolicy === BACK_BUTTON_VISIBILITY_FEATURE_ID
          ? "back-process-unavailable"
          : "window-policy-process-unavailable";
        const { WindowPolicyProcess } = ChromeUtils.importESModule(
          "resource://noraneko/modules/feature-host/WindowPolicyProcess.sys.mjs",
        ) as typeof import("./WindowPolicyProcess.sys.mts");
        // The signed journal and the lifecycle retain the envelope hash.
        // The actor only understands the existing source pin, never the
        // envelope or any code supplied by the distribution.
        const pin = this.#signedExecution
          ? Object.values(
            m0IsolatedPolicyForTests(this.#isolatedPolicy)?.fixtures ?? {},
          ).find((item) => item.source === verifiedFixture.source)
          : verifiedFixture;
        if (!pin) throw new Error("unrecognized isolated policy");
        isolated = new WindowPolicyProcess(
          this.#isolatedPolicy,
          pin.version,
          pin.digest,
          () => {
            if (!this.#isCurrentGeneration(runtime, token)) return;
            // No further requests are admitted, even if durable cleanup has
            // to wait for an in-flight update or a blocked actor.
            if (!activationCompleted) {
              failActivation(new Error(failure));
              runtime.scope.revoke();
              return;
            }
            runtime.scope.revoke();
            void this.#quarantineActiveGeneration(
              runtime,
              token,
              failure,
            );
          },
        );
      }
      assertNoActivationFailure();
      this.#evaluations += 1;
      m0PayloadEvaluations += 1;
      const start = activationClock();
      await runtime.start([], isolated);
      const activated = activationClock();
      assertNoActivationFailure();
      if (
        placementCapability && !this.#windowPlacements.has(runtime)
      ) {
        activationStep = "registration";
        throw new Error(
          `${placementCapability.label} was not registered during activation`,
        );
      }
      const candidateHubLease = this.#hubGenerationLeases.get(runtime);
      if (candidateHubLease) {
        this.#hubRegistry.sealGeneration(candidateHubLease);
      }
      this.#assertGenerationCurrent(operationEpoch, runtime, token);
      assertNoActivationFailure();
      activationStep = "window-attachment";
      const attaching = activationClock();
      for (const entry of windows) {
        assertNoActivationFailure();
        const attached = await this.#attachWindowEntry(
          entry,
          runtime,
          token,
          true,
        );
        this.#assertGenerationCurrent(operationEpoch, runtime, token);
        if (!attached && this.#isCurrentWindowEntry(entry)) {
          throw new Error("core window attach failed");
        }
      }
      activationStep = "other";
      const attached = activationClock();
      if (
        start !== undefined && activated !== undefined &&
        attaching !== undefined && attached !== undefined &&
        start <= activated && activated <= attaching && attaching <= attached &&
        this.#running === runtime
      ) {
        this.#activationMs = {
          start: Math.round(activated - start),
          windows: Math.round(attached - attaching),
        };
      }
      await this.#awaitWindowCleanups(runtime, token);
      this.#assertGenerationCurrent(operationEpoch, runtime, token);
      assertNoActivationFailure();
      const appMenuLease = this.#appMenuGenerationLeases.get(runtime);
      if (appMenuLease) {
        await this.#withHubPublication((signal) =>
          this.#appMenuRegistry.stageAndWait(
            appMenuLease,
            windows.filter((entry) => this.#isCurrentWindowEntry(entry))
              .map((entry) => entry.window),
            signal,
            this.#appMenuPublicationTimeoutMs,
          )
        );
        this.#assertGenerationCurrent(operationEpoch, runtime, token);
        assertNoActivationFailure();
      }
      pending = { ...pending, phase: "CANDIDATE_READY" };
      await this.#write({ ...this.#record, pending });
      this.#assertGenerationCurrent(operationEpoch, runtime, token);
      // The reader may no longer handle the current data after launch and
      // window staging. Refuse selection while the old digest can recover.
      await this.#awaitWindowCleanups(
        runtime,
        token,
        republishing ? undefined : recheckData,
      );
      this.#assertGenerationCurrent(operationEpoch, runtime, token);
      assertNoActivationFailure();
      const build = {
        hostBuildId: HOST_BUILD_ID,
        runtimeBuildId: Services.appinfo.appBuildID,
      };
      this.#running = runtime;
      const startupFallback = request.op === "startup_recovery" &&
        before.selectedDigest !== fixture.digest;
      const rollbackTarget = startupFallback || committedFallbackRecovery
        ? null
        : this.#healthyRollbackTarget(before, fixture.digest);
      let committed: M0Record;
      try {
        this.#assertGenerationCurrent(operationEpoch, runtime, token);
        committed = republishing ? this.#record : await this.#write({
          ...this.#archiveTerminalBeforeReplacement(before, txId),
          selectedVersion: fixture.version,
          selectedDigest: fixture.digest,
          desiredEnabled: true,
          selectedHealth: "verified",
          selectedHealthBuild: build,
          rollbackVersion: rollbackTarget?.version ?? null,
          rollbackDigest: rollbackTarget?.digest ?? null,
          rollbackHealthBuild: rollbackTarget?.healthBuild ?? null,
          pending: null,
          attempt: this.#record.attempt,
          lastOutcome: {
            txId,
            request,
            status: "committed_pending_publish",
            selectedVersion: fixture.version,
          },
        });
      } catch (error) {
        if (isRecoveryDeadline(error)) throw error;
        return await this.#finalizationStorageFailure(
          txId,
          request,
          runtime,
          "commit-storage-failure",
        );
      }
      committedInThisActivation = true;
      this.#assertGenerationCurrent(operationEpoch, runtime, token);
      assertNoActivationFailure();
      // The commit itself yielded. A now-incompatible selection must remain
      // durable but unpublished, including on the one republication attempt.
      await this.#awaitWindowCleanups(runtime, token, recheckData);
      this.#assertGenerationCurrent(operationEpoch, runtime, token);
      assertNoActivationFailure();
      const hubLease = this.#hubGenerationLeases.get(runtime);
      if (hubLease) {
        await this.#withHubPublication((signal) =>
          this.#hubRegistry.publishGeneration(
            hubLease,
            hubW0,
            signal,
            this.#hubPublicationTimeoutMs,
          )
        );
      } else if (previousHadHubPages) {
        if (!this.#hubClaim) {
          throw new Error("HUB host claim missing for removal");
        }
        await this.#withHubPublication((signal) =>
          this.#hubRegistry.publishRemoval(
            this.#hubClaim!,
            hubW0,
            signal,
            this.#hubPublicationTimeoutMs,
          )
        );
      }
      this.#assertGenerationCurrent(operationEpoch, runtime, token);
      assertNoActivationFailure();
      if (appMenuLease) {
        await this.#withHubPublication((signal) =>
          this.#appMenuRegistry.publishAndWait(
            appMenuLease,
            windows.filter((entry) => this.#isCurrentWindowEntry(entry))
              .map((entry) => entry.window),
            signal,
            this.#appMenuPublicationTimeoutMs,
          )
        );
        this.#assertGenerationCurrent(operationEpoch, runtime, token);
        assertNoActivationFailure();
        this.#appMenuRegistry.prepareEnable(appMenuLease, () => {
          this.#assertGenerationCurrent(operationEpoch, runtime, token);
          assertNoActivationFailure();
        });
      }
      let outcome: Outcome;
      this.#publishedToken = token;
      // Publication synchronously notifies chrome. A previous window may
      // have exhausted the recovery budget or revoked this generation.
      for (const entry of windows) {
        this.#assertGenerationCurrent(operationEpoch, runtime, token);
        assertNoActivationFailure();
        this.#publishWindowEffects(entry, token);
      }
      if (appMenuLease) {
        this.#assertGenerationCurrent(operationEpoch, runtime, token);
        assertNoActivationFailure();
        this.#appMenuRegistry.enable(appMenuLease);
      }
      // The final window or menu can revoke synchronously, too. Check
      // before saving a successful receipt, even if no more work remains.
      this.#assertGenerationCurrent(operationEpoch, runtime, token);
      assertNoActivationFailure();
      try {
        outcome = await this.#terminal(
          txId,
          request,
          mode === "failed_restored" ? mode : "succeeded",
          committed,
        );
        terminalOutcome = outcome;
        assertNoActivationFailure();
      } catch (error) {
        if (terminalOutcome || isRecoveryDeadline(error)) throw error;
        return await this.#finalizationStorageFailure(
          txId,
          request,
          runtime,
          "finalization-storage-failure",
        );
      }
      await this.#awaitWindowCleanups(runtime, token);
      this.#assertGenerationCurrent(operationEpoch, runtime, token);
      assertNoActivationFailure();
      this.#openWindowAdmissions(runtime, token);
      activationCompleted = true;
      return outcome;
    } catch (error) {
      const ownedGeneration = this.#running === runtime &&
        this.#generation === generation;
      if (ownedGeneration && this.#activeToken === token) {
        this.#activeToken = null;
      }
      // Withdraw the failed publication before stop can call back into Core.
      // Keep the runtime itself until its cleanup report is collected.
      if (ownedGeneration && this.#publishedToken === token) {
        this.#publishedToken = null;
      }
      // A reply can arrive during cleanup. Snapshot the failed step before
      // waiting for the child, and retain only a fixed local category.
      let step: ActivationFailure = activationStep;
      if (
        FEATURE_HOST_TEST_BUILD && ownedGeneration && !this.#closed && isolated
      ) {
        try {
          step = isolated.activationStepForTests ?? activationStep;
        } catch {
          // A missing diagnostic must never interrupt cleanup or fallback.
        }
      }
      const stopped = await this.#stopRuntime(runtime, "candidate-failed");
      // Keep one local category across a successful fallback. No rejection
      // object, request, source or process identity enters this diagnostic.
      if (
        FEATURE_HOST_TEST_BUILD && ownedGeneration &&
        this.#generation === generation && !this.#closed
      ) {
        this.#lastActivationFailure =
          stopped.errors.length || stopped.timedOut ||
            this.#windowCleanupFailures.get(token)?.length
            ? "cleanup"
            : isLifecycleDeadline(error)
            ? "lifecycle-deadline"
            : isResourceLimit(error)
            ? "resource-limit"
            : step;
        this.#lastActivationDeadlineStep =
          this.#lastActivationFailure === "lifecycle-deadline" ? step : null;
      }
      if (this.#running === runtime && this.#generation === generation) {
        this.#running = null;
        this.#windows.clear();
        this.#markers.clear();
      }
      if (isRecoveryDeadline(error)) throw error;
      if (terminalOutcome) {
        // A child can lose authority while the successful receipt is being
        // flushed. Restore Core access without changing that receipt.
        this.#restorePinnedMenu();
        try {
          await this.#write({
            ...this.#record,
            // Adapter failures can contain private data. Persist only the
            // phase, keeping the already durable transaction replayable.
            blockedReason: "post-terminal-failure",
          });
        } catch (error) {
          if (isRecoveryDeadline(error)) throw error;
          if (error instanceof StorageFailure) this.#storageQuarantine = true;
          this.#volatileBlocked = true;
        }
        return terminalOutcome;
      }
      if (error instanceof StorageFailure) {
        this.#blockOnStorageFailure();
        this.#revocationEpoch += 1;
        return {
          txId,
          request,
          status: "storage_failed",
          selectedVersion: this.#record.selectedVersion,
        };
      }
      if (
        !this.#closed && !stopped.errors.length && !stopped.timedOut &&
        !this.#windowCleanupFailures.get(token)?.length &&
        this.#recoveryExpired()
      ) {
        return await this.#quarantine(txId, request, "recovery-deadline");
      }
      if (error instanceof M0ProviderInfrastructureFailure) {
        // No reader (including a fallback) can be proven compatible.
        // Preserve the last durable phase and the attempt bound.
        this.#blockOnProviderFailure(error);
        throw error;
      }
      if (committedInThisActivation) {
        return await this.#quarantine(
          txId,
          request,
          stopped.errors.length || stopped.timedOut
            ? "post-commit-hub-publication-cleanup-failure"
            : dataRejected
            ? "post-commit-data-rejected"
            : "post-commit-hub-publication-failure",
        );
      }
      if (
        !this.#closed && this.#windowCleanupFailures.get(token)?.length
      ) {
        return await this.#quarantine(
          txId,
          request,
          "candidate-window-cleanup-failure",
        );
      }
      if (stopped.errors.length || stopped.timedOut) {
        return await this.#quarantine(
          txId,
          request,
          "candidate-cleanup-failure",
        );
      }
      if (this.#closed) throw error;
      if (
        this.#revocationEpoch !== operationEpoch || this.#volatileBlocked ||
        this.#record.blockedReason
      ) {
        return {
          txId,
          request,
          status: "failed_quarantined",
          selectedVersion: this.#record.selectedVersion,
        };
      }
      const episode = this.#record.attempt;
      const alreadyTried = new Set([
        ...(episode?.attemptedDigests ?? []),
        ...(episode?.rejectedDigests ?? []),
      ]);
      let fallbackVersion: string | null = null;
      if (
        before.desiredEnabled && before.selectedVersion &&
        before.selectedDigest &&
        this.#selectedEligible(before) &&
        !alreadyTried.has(before.selectedDigest)
      ) fallbackVersion = before.selectedVersion;
      else if (
        request.op === "startup_recovery" && this.#rollbackEligible(before) &&
        before.rollbackVersion && before.rollbackDigest &&
        !alreadyTried.has(before.rollbackDigest)
      ) fallbackVersion = before.rollbackVersion;
      if (fallbackVersion) {
        const fallbackDigest = this.#identityCatalog.digestForVersion(
          fallbackVersion,
        )!;
        let fallback: M0FixtureValue;
        try {
          fallback = await this.#loadPackage(fallbackDigest, fallbackVersion);
        } catch (fallbackError) {
          if (fallbackError instanceof M0RecoveryPermissionLost) {
            if (this.#recoveryDeadline !== null) throw fallbackError;
            // The old generation has already stopped. Do not publish under
            // an expired grant or mark a healthy fallback as rejected.
            return await this.#quarantine(
              txId,
              request,
              "fallback-permission-lost",
            );
          }
          if (isRecoveryDeadline(fallbackError)) throw fallbackError;
          if (fallbackError instanceof M0ProviderInfrastructureFailure) {
            this.#blockOnProviderFailure(fallbackError);
            if (this.#signedExecution) throw fallbackError;
            return {
              txId,
              request,
              status: "storage_failed",
              selectedVersion: this.#record.selectedVersion,
            };
          }
          if (fallbackError instanceof StorageFailure) {
            this.#blockOnStorageFailure();
            return {
              txId,
              request,
              status: "storage_failed",
              selectedVersion: this.#record.selectedVersion,
            };
          }
          const episode = this.#record.attempt;
          const currentPending = this.#record.pending;
          if (
            episode && currentPending?.txId === txId &&
            !episode.attemptedDigests.includes(fallbackDigest) &&
            !episode.rejectedDigests.includes(fallbackDigest) &&
            episode.attemptedDigests.length + episode.rejectedDigests.length < 2
          ) {
            await this.#write({
              ...this.#record,
              pending: {
                ...currentPending,
                targetVersion: fallbackVersion,
                targetDigest: fallbackDigest,
                phase: "OLD_STOPPED",
              },
              attempt: {
                ...episode,
                targetDigest: fallbackDigest,
                rejectedDigests: [...episode.rejectedDigests, fallbackDigest],
              },
            });
          }
          return await this.#quarantine(
            txId,
            request,
            "recovery-fallback-preflight-rejected",
          );
        }
        return await this.#activate(
          txId,
          request,
          before,
          fallback,
          request.op === "startup_recovery" ? "succeeded" : "failed_restored",
          windows,
        );
      }
      if (before.desiredEnabled) {
        return await this.#quarantine(
          txId,
          request,
          "recovery-attempt-exhausted",
        );
      }
      this.#windows.clear();
      this.#markers.clear();
      const outcome = await this.#terminal(txId, request, "failed_restored", {
        ...before,
        desiredEnabled: false,
        pending: null,
        attempt: null,
      });
      this.#admissionsOpen = true;
      return outcome;
    }
  }

  #archiveTerminalBeforeReplacement(record: M0Record, txId: string): M0Record {
    const previous = record.lastOutcome;
    if (
      !previous || previous.txId === txId || previous.status === "pending" ||
      previous.status === "committed_pending_publish"
    ) {
      return record;
    }
    return {
      ...record,
      recentOutcomes: [...record.recentOutcomes, previous].slice(-32),
    };
  }

  async #retireAfterStorageFailure(
    runtime: M0ModuleHost,
    reason: string,
  ): Promise<void> {
    this.#blockOnStorageFailure();
    await this.#retireBlockedRuntime(runtime, reason);
  }

  async #retireBlockedRuntime(
    runtime: M0ModuleHost,
    reason: string,
  ): Promise<void> {
    const generation = this.#generation;
    this.#revocationEpoch += 1;
    if (this.#running === runtime) {
      this.#activeToken = null;
      this.#admissionsOpen = false;
      this.#publishedToken = null;
      this.#abortHubWaits(new Error("feature host blocked"));
    }
    await this.#stopRuntime(runtime, reason);
    if (this.#running === runtime && this.#generation === generation) {
      this.#running = null;
      this.#windows.clear();
      this.#markers.clear();
      this.#releaseIdlePolicyWindows();
    }
  }

  async #finalizationStorageFailure(
    txId: string,
    request: Descriptor,
    runtime: M0ModuleHost,
    reason: string,
  ): Promise<Outcome> {
    await this.#retireAfterStorageFailure(runtime, reason);
    let selectedVersion = this.#record.selectedVersion;
    try {
      const durable = validateRecord(
        await this.#duringOpen(() => this.#recordStore.read()),
        this.#identityCatalog,
      );
      this.#record = durable;
      selectedVersion = durable.selectedVersion;
      const terminal = durable.lastOutcome;
      const unfinished = hasUnfinishedM0FinalizationForTests(
        durable.pending?.txId ?? null,
        terminal?.txId ?? null,
        terminal?.status ?? null,
        txId,
      );
      if (unfinished) {
        await this.#terminal(txId, request, "failed_quarantined", {
          ...durable,
          blockedReason: "finalization_storage_failure",
        });
      }
    } catch (error) {
      if (isRecoveryDeadline(error)) throw error;
      return { txId, request, status: "storage_failed", selectedVersion };
    }
    return { txId, request, status: "storage_failed", selectedVersion };
  }

  #releaseIdlePolicyWindows(): boolean {
    // A pinned menu still needs the Core fallback. Signed engines and
    // test roots have separate lifetime and window selection contracts.
    if (
      this.#running || !this.#isolatedPolicy || this.#signedExecution ||
      this.#testWritesEnabled ||
      this.#isolatedPolicy === HUB_PANEL_MENU_FEATURE_ID
    ) return true;
    if (this.#windowObserverInstalled) this.#removeWindowObservers();
    if (this.#cleanupUnproven) this.#volatileBlocked = true;
    return !this.#cleanupUnproven;
  }

  #installWindowObservers(): void {
    if (this.#windowObserverInstalled) return;
    const topics = [
      "domwindowopened",
      "browser-delayed-startup-finished",
      "domwindowclosed",
    ];
    if (this.#isolatedPolicy) {
      if (Services.startup.shuttingDown) throw new Error("host shutdown");
      topics.push("quit-application-granted");
    }
    const subscription = windowSubscription();
    try {
      for (const topic of topics) {
        subscription.topics.add(topic);
        Services.obs.addObserver(subscription.observer, topic);
        if (this.#closed) throw new Error("host shutdown");
      }
      this.#windowSubscription = subscription;
      subscription.setReceiver(this.#onWindowNotification.bind(this));
    } catch (error) {
      this.#withdrawWindowTopics(subscription);
      throw error;
    }
    const windows = Services.wm.getEnumerator("navigator:browser");
    while (windows.hasMoreElements()) {
      this.#onWindowOpened(windows.getNext() as unknown as Window);
    }
  }

  #withdrawWindowTopics(subscription: ReturnType<typeof windowSubscription>) {
    subscription.setReceiver(undefined);
    for (const topic of subscription.topics) {
      try {
        Services.obs.removeObserver(subscription.observer, topic);
      } catch {
        this.#markCleanupUnproven("window-observer-remove");
      }
    }
  }

  #removeWindowObservers(): void {
    const subscription = this.#windowSubscription;
    this.#windowSubscription = undefined;
    this.#registeringDocuments.clear();
    if (subscription) this.#withdrawWindowTopics(subscription);
    for (const [window, listener] of this.#loadListeners) {
      this.#loadListeners.delete(window);
      this.#removeLoadListener(window, listener);
    }
    this.#pendingStartupWindows.clear();
    for (const window of this.#closeWaiters.keys()) {
      this.#signalWindowClosed(window);
    }
    for (const entry of this.#windowEntries.values()) {
      this.#removeDocumentListener(entry);
      this.#readyWindows.delete(entry.window);
    }
    this.#windowEntries.clear();
    this.#testOnlyWindows = null;
    this.#testOnlyWindowForTests = null;
  }

  #removeLoadListener(window: Window, listener: EventListener): void {
    try {
      window.removeEventListener("load", listener);
    } catch {
      this.#markCleanupUnproven("window-load-listener-remove");
    }
  }

  #onWindowOpened(window: Window): void {
    if (
      this.#closed || this.#testExcludeWindows || window.closed ||
      (this.#testOnlyWindows && !this.#testOnlyWindows.has(window)) ||
      this.#pendingStartupWindows.has(window)
    ) {
      return;
    }
    if (isM0DelayedStartupFinished(window)) {
      this.#onWindowReady(window);
      return;
    }
    this.#pendingStartupWindows.add(window);
    const loaded = () => window.document?.readyState === "complete";
    if (loaded()) {
      this.#considerLoadedWindow(window);
      return;
    }
    const listener: EventListener = () => {
      if (this.#loadListeners.get(window) === listener) {
        this.#considerLoadedWindow(window);
      }
    };
    this.#loadListeners.set(window, listener);
    try {
      window.addEventListener("load", listener, { once: true });
    } catch (error) {
      if (this.#loadListeners.get(window) === listener) {
        this.#loadListeners.delete(window);
        this.#pendingStartupWindows.delete(window);
      }
      this.#removeLoadListener(window, listener);
      throw error;
    }
    // Shutdown or load can run before the native registration returns.
    // Withdraw only our own callback, even if another document took over.
    if (this.#loadListeners.get(window) !== listener) {
      this.#removeLoadListener(window, listener);
    } else if (
      window.closed || isM0DelayedStartupFinished(window) || loaded()
    ) {
      this.#considerLoadedWindow(window);
    }
  }

  #considerLoadedWindow(window: Window): void {
    const listener = this.#loadListeners.get(window);
    if (listener) {
      this.#loadListeners.delete(window);
      this.#removeLoadListener(window, listener);
    }
    if (
      this.#closed || window.closed ||
      (this.#testOnlyWindows && !this.#testOnlyWindows.has(window))
    ) {
      this.#forgetWindow(window);
      return;
    }
    if (!isM0WindowCandidate(window)) {
      this.#pendingStartupWindows.delete(window);
      return;
    }
    this.#ensureWindowEntry(window);
    if (isM0DelayedStartupFinished(window)) this.#onWindowReady(window);
  }

  #onWindowReady(window: Window): void {
    if (
      this.#closed || this.#testExcludeWindows || window.closed ||
      (this.#testOnlyWindows && !this.#testOnlyWindows.has(window))
    ) {
      this.#forgetWindow(window);
      return;
    }
    // Gecko marks the document ready before notifying observers. The
    // WindowProxy can outlive the document that caused a notification.
    // Leave its successor's load listener and startup wait intact.
    if (!isM0DelayedStartupFinished(window)) return;
    const listener = this.#loadListeners.get(window);
    if (listener) {
      this.#loadListeners.delete(window);
      this.#removeLoadListener(window, listener);
    }
    this.#pendingStartupWindows.delete(window);
    if (!isEligibleM0Window(window)) {
      this.#retireWindow(window);
      return;
    }
    const entry = this.#ensureWindowEntry(window);
    if (!entry) {
      return;
    }
    this.#readyWindows.add(window);
    if (this.#admissionsOpen) this.#scheduleWindowAdmission(entry);
  }

  #ensureWindowEntry(window: Window): WindowEntry | null {
    if (
      this.#closed || !this.#windowObserverInstalled ||
      this.#registeringDocuments.has(window) || window.closed ||
      !isM0WindowCandidate(window)
    ) return null;
    const existing = this.#windowEntries.get(window);
    if (existing) {
      if (existing.document === window.document) return existing;
      // A replacement may already be ready when the old document's
      // pagehide was missed. Never revive its attached scope or ID.
      this.#retireWindow(window);
      if (this.#closed || !isM0WindowCandidate(window)) return null;
      const replacement = this.#windowEntries.get(window);
      if (replacement) return replacement;
    }
    const entry: WindowEntry = {
      id: getFeatureWindowIdentity(window),
      window,
      document: window.document,
      onPageHide: (event) => {
        if (!event.isTrusted || event.target !== entry.document) return;
        if (this.#registeringDocuments.get(window) === entry) {
          this.#registeringDocuments.delete(window);
        } else if (this.#windowEntries.get(window) === entry) {
          this.#retireWindow(window);
        }
      },
    };
    this.#registeringDocuments.set(window, entry);
    try {
      window.addEventListener("pagehide", entry.onPageHide, true);
      if (
        window.closed || window.document !== entry.document ||
        this.#closed || !this.#windowObserverInstalled ||
        this.#registeringDocuments.get(window) !== entry
      ) return null;
      this.#windowEntries.set(window, entry);
      return entry;
    } finally {
      if (this.#registeringDocuments.get(window) === entry) {
        this.#registeringDocuments.delete(window);
      }
      if (this.#windowEntries.get(window) !== entry) {
        this.#removeDocumentListener(entry);
      }
    }
  }

  #removeDocumentListener(entry: WindowEntry): void {
    try {
      entry.window.removeEventListener("pagehide", entry.onPageHide, true);
    } catch {
      this.#markCleanupUnproven("window-pagehide-listener-remove");
    }
  }

  async #readyForAttach(entry: WindowEntry): Promise<boolean> {
    if (
      !this.#readyWindows.has(entry.window) ||
      !this.#isCurrentWindowEntry(entry)
    ) {
      return false;
    }
    const gate = this.#nextWindowAttachGate;
    if (gate?.windowId !== entry.id) return true;
    this.#nextWindowAttachGate = null;
    gate.entered();
    if (await this.#waitForCloseOr(gate.promise, entry.window)) return false;
    return this.#isCurrentWindowEntry(entry);
  }

  #signalWindowClosed(window: Window): void {
    const waiters = this.#closeWaiters.get(window);
    if (!waiters) return;
    this.#closeWaiters.delete(window);
    for (const resolve of waiters) resolve();
  }

  #onWindowClosed(window: Window): void {
    if (this.#testOnlyWindows && !this.#testOnlyWindows.has(window)) return;
    // Gecko sets closed before domwindowclosed, often before pagehide.
    // Only leases owned by this exact entry can withdraw at that point.
    const entry = this.#windowEntries.get(window);
    if (entry) entry.closedByGecko = true;
    if (this.#testOnlyWindowForTests === window) {
      this.#testOnlyWindowForTests = null;
      this.#testOnlyWindows = null;
    }
    this.#retireWindow(window);
  }

  #retireWindow(window: Window): void {
    const entry = this.#windowEntries.get(window) ?? null;
    const pending = entry && this.#attaching.get(entry.id);
    const wasAttached = entry !== null &&
      (this.#windows.get(entry.id) === window ||
        (pending?.runtime === this.#running && pending.window === window));
    const runtimeForMenu = this.#running;
    const menuLease = runtimeForMenu
      ? this.#appMenuGenerationLeases.get(runtimeForMenu) ?? null
      : null;
    if (this.#definition.featureId === HUB_PANEL_MENU_FEATURE_ID) {
      try {
        this.#appMenuRegistry.closeWindow(menuLease, window);
      } catch {
        this.#markCleanupUnproven("app-menu-window-close");
        console.error("[FeatureHost] App menu window cleanup failed");
      }
    }
    this.#forgetWindow(window);
    if (!entry || !wasAttached) return;
    const runtime = this.#running;
    const token = this.#activeToken;
    const generation = this.#generation;
    if (!runtime) return;
    void this.#detachClosedWindow(entry.id, runtime, token, generation);
  }

  #detachClosedWindow(
    windowId: string,
    runtime: M0ModuleHost,
    token: string | null,
    generation: number,
  ): Promise<DisposeReport> {
    const detached: Promise<DisposeReport> = runtime.detachWindow(windowId)
      .then(
        (report): DisposeReport => report,
        (): DisposeReport => ({
          errors: ["window detach rejected"],
          timedOut: false,
          pendingTasks: 0,
          pendingResources: 0,
        }),
      );
    let pending: Set<Promise<DisposeReport>> | null = null;
    if (token) {
      pending = this.#windowDetachments.get(token) ?? new Set();
      this.#windowDetachments.set(token, pending);
    }
    const tracked = detached.then((report) => {
      const incomplete = report.errors.length > 0 || report.timedOut ||
        (report.pendingTasks ?? 0) > 0 ||
        (report.pendingResources ?? 0) > 0;
      if (incomplete) this.#markCleanupUnproven("window-detach-report");
      if (report.errors.length || report.timedOut) {
        if (!token) return report;
        const failures = this.#windowCleanupFailures.get(token) ?? [];
        if (failures.length < 8) {
          failures.push(
            [
              ...report.errors,
              ...(report.timedOut ? ["cleanup timed out"] : []),
            ]
              .join("; ").slice(0, 256),
          );
          this.#windowCleanupFailures.set(token, failures);
        }
        if (
          token &&
          this.#running === runtime && this.#generation === generation &&
          this.#publishedToken === token
        ) {
          void this.#quarantineActiveGeneration(
            runtime,
            token,
            "window-cleanup-failure",
          );
        }
      }
      return report;
    });
    const removeTracked = () => {
      this.#signedWindowCleanupTasks.delete(tracked);
      if (token && pending) {
        pending.delete(tracked);
        if (pending.size === 0) this.#windowDetachments.delete(token);
      }
    };
    if (this.#signedExecution) this.#signedWindowCleanupTasks.add(tracked);
    if (pending) pending.add(tracked);
    void tracked.then(removeTracked, removeTracked);
    return tracked;
  }

  async #awaitWindowCleanups(
    runtime: M0ModuleHost,
    token: string,
    recheckData?: () => Promise<void>,
  ): Promise<void> {
    while (this.#running === runtime && this.#activeToken === token) {
      const pending = [...(this.#windowDetachments.get(token) ?? [])];
      if (pending.length) {
        await Promise.all(pending);
        continue;
      }
      if (!recheckData || this.#windowCleanupFailures.get(token)?.length) break;
      // Initial attachment is complete and later admissions are still
      // closed. The attached set can only shrink during this read.
      const attached = this.#windows.size;
      await recheckData();
      // Even a detach that finished and left the pending set before the
      // reader returned can invalidate its snapshot.
      if (
        this.#windows.size === attached &&
        !this.#windowDetachments.get(token)?.size
      ) break;
    }
    if (this.#windowCleanupFailures.get(token)?.length) {
      this.#markCleanupUnproven("window-cleanup-failed");
      throw new Error("window cleanup failed before activation finalized");
    }
  }

  #forgetWindow(window: Window): void {
    this.#registeringDocuments.delete(window);
    this.#pendingStartupWindows.delete(window);
    const listener = this.#loadListeners.get(window);
    if (listener) {
      this.#loadListeners.delete(window);
      this.#removeLoadListener(window, listener);
    }
    this.#readyWindows.delete(window);
    this.#signalWindowClosed(window);
    const entry = this.#windowEntries.get(window);
    if (!entry) return;
    const runtime = this.#running;
    const menuLease = runtime
      ? this.#appMenuGenerationLeases.get(runtime)
      : null;
    if (menuLease) {
      try {
        this.#appMenuRegistry.forgetWindow(menuLease, window);
      } catch (error) {
        this.#markCleanupUnproven("app-menu-window-forget");
        if (!this.#signedExecution) throw error;
      }
    }
    this.#windowEntries.delete(window);
    this.#removeDocumentListener(entry);
    this.#attaching.delete(entry.id);
    this.#windows.delete(entry.id);
    for (const key of this.#markers.keys()) {
      if (key.endsWith(`:${entry.id}`)) this.#markers.delete(key);
    }
  }

  #captureWindows(): WindowEntry[] {
    if (this.#testExcludeWindows) return [];
    const entries: WindowEntry[] = [];
    const enumerator = Services.wm.getEnumerator("navigator:browser");
    while (enumerator.hasMoreElements()) {
      const window = enumerator.getNext() as unknown as Window;
      if (this.#testOnlyWindows && !this.#testOnlyWindows.has(window)) continue;
      if (!isEligibleM0Window(window)) continue;
      const entry = this.#ensureWindowEntry(window);
      if (!entry) continue;
      // A created window is not part of the transaction's UI snapshot.
      // Track it across generations and attach on delayed startup, exactly
      // as for a window opened after this snapshot.
      if (!this.#readyWindows.has(window)) {
        if (isM0DelayedStartupFinished(window)) {
          this.#pendingStartupWindows.delete(window);
          this.#readyWindows.add(window);
        } else {
          this.#onWindowOpened(window);
          continue;
        }
      }
      entries.push(entry);
    }
    return entries;
  }

  #isCurrentWindowEntry(entry: WindowEntry): boolean {
    return !this.#closed && !this.#testExcludeWindows && !entry.window.closed &&
      (!this.#testOnlyWindows || this.#testOnlyWindows.has(entry.window)) &&
      isEligibleM0Window(entry.window) &&
      entry.window.document === entry.document &&
      this.#windowEntries.get(entry.window) === entry;
  }

  #isCurrentWindowAttachment(
    entry: WindowEntry,
    runtime: M0ModuleHost,
    token: string,
    initial: boolean,
  ): boolean {
    return this.#isCurrentGeneration(runtime, token) &&
      (initial || this.#admissionsOpen) && this.#isCurrentWindowEntry(entry);
  }

  async #attachWindowEntry(
    entry: WindowEntry,
    runtime: M0ModuleHost,
    token: string,
    initial = false,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (
      !await this.#readyForAttach(entry) ||
      !this.#isCurrentWindowAttachment(entry, runtime, token, initial)
    ) return false;
    if (
      this.#testAttachFailureWindowId === entry.id ||
      this.#testAttachFailureWindowId === "*"
    ) {
      this.#testAttachFailureWindowId = null;
      throw new Error("injected browser window attach failure");
    }
    const pending = { runtime, window: entry.window };
    this.#attaching.set(entry.id, pending);
    try {
      const attached = await runtime.attachWindow(entry.id);
      const gate = this.#nextWindowAttachCompletionGate &&
          (this.#nextWindowAttachCompletionGate.windowId === "*" ||
            this.#nextWindowAttachCompletionGate.windowId === entry.id)
        ? this.#nextWindowAttachCompletionGate
        : null;
      if (gate) {
        this.#nextWindowAttachCompletionGate = null;
        gate.entered();
        await gate.promise;
      }
      if (!this.#isCurrentWindowAttachment(entry, runtime, token, initial)) {
        return false;
      }
      if (!attached) throw new Error("core window attach failed");
      if (signal?.aborted) {
        throw signal.reason ?? new Error("window admission aborted");
      }
      this.#windows.set(entry.id, entry.window);
      const lease = !initial ? this.#hubGenerationLeases.get(runtime) : null;
      if (lease && signal) {
        const documents = this.#hubRegistry.captureW0([entry.id]);
        await this.#hubRegistry.waitForCurrentSnapshot(
          lease.owner,
          documents,
          signal,
          this.#hubPublicationTimeoutMs,
        );
        if (
          signal.aborted ||
          !this.#isCurrentWindowAttachment(entry, runtime, token, initial)
        ) return false;
      }
      const menuLease = this.#appMenuGenerationLeases.get(runtime);
      if (menuLease && this.#publishedToken === token && signal) {
        await this.#appMenuRegistry.admitWindow(
          menuLease,
          entry.window,
          signal,
          this.#appMenuPublicationTimeoutMs,
        );
        if (
          signal.aborted ||
          !this.#isCurrentWindowAttachment(entry, runtime, token, initial)
        ) return false;
      }
      if (this.#publishedToken === token) {
        this.#publishWindowEffects(entry, token);
      }
      return true;
    } catch (error) {
      if (!this.#isCurrentWindowAttachment(entry, runtime, token, initial)) {
        return false;
      }
      if (this.#windows.get(entry.id) === entry.window) {
        this.#windows.delete(entry.id);
      }
      throw error;
    } finally {
      if (this.#attaching.get(entry.id) === pending) {
        this.#attaching.delete(entry.id);
      }
    }
  }

  #waitForCloseOr(promise: Promise<void>, window: Window): Promise<boolean> {
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => resolveClosed = resolve);
    const waiters = this.#closeWaiters.get(window) ?? new Set();
    waiters.add(resolveClosed);
    this.#closeWaiters.set(window, waiters);
    return Promise.race([promise.then(() => false), closed.then(() => true)])
      .finally(() => {
        const current = this.#closeWaiters.get(window);
        current?.delete(resolveClosed);
        if (current?.size === 0) this.#closeWaiters.delete(window);
      });
  }

  // A subscriber or a browser property read may retire the window or
  // consume the opening budget. Recheck ownership after such calls.
  #canPublishWindow(
    entry: WindowEntry,
    runtime: M0ModuleHost,
    token: string,
  ): boolean {
    return (this.#record.lastOutcome?.status !== "committed_pending_publish" ||
      !this.#recoveryExpired()) &&
      !runtime.scope.revoked && this.#isCurrentGeneration(runtime, token) &&
      this.#publishedToken === token &&
      this.#windows.get(entry.id) === entry.window &&
      this.#windowEntries.get(entry.window) === entry;
  }

  #publishWindowEffects(entry: WindowEntry, token: string): void {
    const runtime = this.#running;
    if (
      !runtime || !this.#isCurrentGeneration(runtime, token) ||
      this.#publishedToken !== token ||
      this.#windows.get(entry.id) !== entry.window ||
      !this.#isCurrentWindowEntry(entry)
    ) {
      return;
    }
    const placement = this.#windowPlacements.get(runtime);
    if (placement) {
      if (placement.published.has(entry.window)) return;
      const scope = runtime.scope.child(entry.id);
      if (scope.revoked || !isEligibleFeatureWindow(entry.window)) return;
      // Publication synchronously notifies chrome. Acquire cleanup capacity
      // first so a rejected owner is never observable, even transiently.
      let release: WindowPolicyLease | undefined;
      let undoFailed = false;
      const cleanup = () => {
        if (undoFailed) throw new Error("window policy cleanup unconfirmed");
        if (!release) return;
        const lease = release;
        release = undefined;
        if (placement.published.get(entry.window)?.lease === lease) {
          placement.published.delete(entry.window);
        }
        lease(entry.closedByGecko ? entry.document : undefined);
      };
      scope.register(cleanup);
      const current = () =>
        this.#canPublishWindow(entry, runtime, token) && !scope.revoked;
      release = placement.publish(entry.window, () => {
        // The scope can be revoked inside a publication callback. Preserve
        // the host evidence even if its registered cleanup has already run.
        undoFailed = true;
        this.#markCleanupUnproven("window-policy-undo");
      }, current);
      // An observer can close the window or retire this generation.
      if (
        !this.#isCurrentWindowEntry(entry) || !current()
      ) {
        cleanup();
        return;
      }
      placement.published.set(entry.window, {
        lease: release,
        signal: scope.signal,
      });
      return;
    }
    if (this.#definition.featureId !== M0_FEATURE_ID) return;
    this.#markers.get(`${token}:${entry.id}`)?.();
  }

  #scheduleWindowAdmissions(): void {
    this.#rescanAdmissions = false;
    for (const entry of this.#windowEntries.values()) {
      this.#scheduleWindowAdmission(entry);
      if (this.#rescanAdmissions) break;
    }
  }

  #scheduleWindowAdmission(entry: WindowEntry): void {
    const runtime = this.#running;
    const token = this.#activeToken;
    if (
      !this.#admissionsOpen || this.#closed || !runtime || !token ||
      this.#publishedToken !== token || this.#windows.has(entry.id) ||
      !this.#readyWindows.has(entry.window)
    ) return;
    // A window opened after W0 can have a previous attachment still
    // draining. Track it for shutdown without blocking the new owner.
    const key = `${token}:${entry.id}`;
    if (this.#windowAdmissionTasks.has(key)) return;
    // Stop granting new windows as soon as a validated stop is queued,
    // even behind another writer. Already admitted readiness checks keep
    // their identity and deadline until the transaction actually revokes.
    if (this.#queued.some(({ command }) => command.kind === "disable")) {
      this.#rescanAdmissions = true;
      return;
    }
    // Later windows need both native startup and their chrome adapter.
    // Whichever arrives last schedules the attachment. No generation,
    // timer or child request is held while optional chrome imports run.
    // The transaction's initial windows still require bounded acknowledgements.
    if (
      this.#appMenuGenerationLeases.has(runtime) &&
      !this.#appMenuRegistry.hasAdapter(entry.window)
    ) return;
    // Reuse the live window table as the backlog. Never retain a second
    // queue of windows, callbacks or promises while the slots are full.
    let current = 0;
    for (const pending of this.#windowAdmissionTasks.keys()) {
      if (pending.startsWith(`${token}:`)) current++;
    }
    if (
      current >= LATE_WINDOW_LIMIT ||
      this.#windowAdmissionTasks.size >= LATE_WINDOW_HOST_LIMIT
    ) {
      this.#rescanAdmissions = true;
      return;
    }
    if (!this.#isCurrentWindowEntry(entry) || runtime.scope.revoked) return;
    const controller = new AbortController();
    this.#hubWaitControllers.add(controller);
    const task = this.#attachWindowEntry(
      entry,
      runtime,
      token,
      false,
      controller.signal,
    ).then(() => {})
      .catch(
        () => {
          if (
            this.#admissionsOpen && this.#running === runtime &&
            this.#activeToken === token && this.#publishedToken === token
          ) {
            return this.#quarantineActiveGeneration(
              runtime,
              token,
              "postcommit-window-attach-failure",
            );
          }
        },
      ).finally(() => {
        this.#hubWaitControllers.delete(controller);
        if (this.#windowAdmissionTasks.get(key) === task) {
          this.#windowAdmissionTasks.delete(key);
          if (this.#rescanAdmissions && this.#admissionsOpen && !this.#closed) {
            // A window may have closed or a new generation may own it.
            this.#scheduleWindowAdmissions();
          }
        }
      });
    this.#windowAdmissionTasks.set(key, task);
  }

  #openWindowAdmissions(runtime: M0ModuleHost, token: string): void {
    if (
      this.#closed || this.#volatileBlocked || this.#running !== runtime ||
      this.#activeToken !== token || this.#publishedToken !== token
    ) return;
    this.#admissionsOpen = true;
    this.#scheduleWindowAdmissions();
  }

  #restorePinnedMenu(): void {
    // A failed child may have disappeared with the menu already open.
    // The replacement is Core-owned and must never undo a durable stop.
    if (
      this.#pinnedMenuFallback && !this.#closed && this.#record.desiredEnabled
    ) {
      this.#appMenuRegistry.setFallback(
        this.#pinnedMenuFallback,
        "recovery-unavailable",
      );
    }
  }

  #notifyQuarantine(): void {
    // A lost child has no pending facade command to refresh Core's menu.
    try {
      this.#restorePinnedMenu();
      this.#onActiveQuarantine?.();
    } catch {
      // Presentation must not interrupt retiring the failed generation.
    }
  }

  async #quarantineActiveGeneration(
    runtime: M0ModuleHost,
    token: string,
    reason: string,
  ): Promise<void> {
    if (
      this.#running !== runtime || this.#activeToken !== token ||
      this.#publishedToken !== token
    ) return;
    const generation = this.#generation;
    this.#revocationEpoch += 1;
    this.#abortHubWaits(new Error("active generation quarantined"));
    const menuLease = this.#appMenuGenerationLeases.get(runtime);
    let menuCleanupFailed = false;
    try {
      if (menuLease) {
        menuCleanupFailed = this.#appMenuRegistry.revoke(menuLease).length > 0;
      }
    } catch (error) {
      menuCleanupFailed = true;
      this.#markCleanupUnproven("app-menu-generation-revoke");
      if (!this.#signedExecution) throw error;
    }
    if (menuCleanupFailed) {
      this.#markCleanupUnproven("app-menu-generation-revoke");
    }
    this.#admissionsOpen = false;
    this.#activeToken = null;
    this.#publishedToken = null;
    this.#volatileBlocked = true;
    // Keep the fixed Core reason visible even during a stalled stop or
    // journal write. A successful earlier transaction remains history.
    this.#activeQuarantineReason = reason;
    this.#notifyQuarantine();
    const stopped = await this.#stopRuntime(runtime, reason);
    if (this.#running !== runtime || this.#generation !== generation) return;
    this.#running = null;
    this.#windows.clear();
    this.#markers.clear();
    // The journal write can stall. Do not retain windows on its behalf.
    const released = this.#releaseIdlePolicyWindows();
    const durableReason = stopped.errors.length || stopped.timedOut ||
        menuCleanupFailed || !released
      ? `${reason}:cleanup-failure`
      : reason;
    this.#activeQuarantineReason = durableReason;
    try {
      await this.#enqueue({ kind: "quarantine" }, async () => {
        const record = this.#record;
        const pending = record.pending;
        const outcome = record.lastOutcome;
        if (pending) {
          await this.#terminal(
            pending.txId,
            pending.request,
            "failed_quarantined",
            { ...record, blockedReason: durableReason },
          );
        } else if (outcome?.status === "committed_pending_publish") {
          await this.#terminal(
            outcome.txId,
            outcome.request,
            "failed_quarantined",
            { ...record, blockedReason: durableReason },
          );
        } else if (!record.blockedReason) {
          await this.#write({ ...record, blockedReason: durableReason });
        }
      });
    } catch (error) {
      if (error instanceof StorageFailure) this.#storageQuarantine = true;
      this.#volatileBlocked = true;
    }
  }

  async #withHubPublication<T>(
    publish: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    this.#hubWaitControllers.add(controller);
    try {
      return await publish(controller.signal);
    } finally {
      this.#hubWaitControllers.delete(controller);
    }
  }

  #abortHubWaits(reason: Error): void {
    for (const controller of this.#hubWaitControllers) {
      controller.abort(reason);
    }
  }

  #broker(
    epoch: string,
    generation: number,
    json: string,
    sourceWindowId: string | null,
    token: string,
    candidateCapabilities: readonly string[],
  ): string {
    const runtime = this.#running;
    if (
      this.#closed || this.#activeToken !== token || epoch !== this.#epoch ||
      generation !== this.#generation || !runtime ||
      runtime.epoch !== epoch || runtime.generation !== generation ||
      runtime.scope.revoked
    ) {
      throw new Error("stale generation");
    }
    const request = decodeBrokerRequest(json, sourceWindowId);
    const featureId = this.#definition.featureId;
    const placementCapability = PLACEMENT_CAPABILITIES.get(featureId);
    if (placementCapability && request.type === `${featureId}.register`) {
      if (
        !candidateCapabilities.includes(featureId) ||
        !hasExactKeys(request, ["type", placementCapability.field]) ||
        this.#windowPlacements.has(runtime)
      ) {
        throw new Error(
          `invalid ${placementCapability.label} registration`,
        );
      }
      this.#windowPlacements.set(runtime, {
        publish: placementCapability.publisher(
          request[placementCapability.field],
        ),
        published: new WeakMap(),
      });
      return JSON.stringify({ ok: true });
    }
    if (request.type === "app-menu.register") {
      if (
        this.#definition.featureId !== HUB_PANEL_MENU_FEATURE_ID ||
        !candidateCapabilities.includes("app-menu") ||
        Object.keys(request).length !== 2 ||
        !Object.hasOwn(request, "descriptor")
      ) throw new Error("app-menu capability denied");
      const lease = this.#appMenuGenerationLeases.get(runtime);
      if (!lease) throw new Error("app-menu generation missing");
      this.#appMenuRegistry.stageDescriptor(lease, request.descriptor);
      return JSON.stringify({ ok: true });
    }
    if (request.type === "hub.register") {
      if (
        !candidateCapabilities.includes("hub-pages") ||
        !HOST_CAPABILITIES.has("hub-pages") ||
        Object.keys(request).length !== 2 ||
        !Object.hasOwn(request, "descriptor")
      ) throw new Error("HUB capability denied");
      let descriptorJson: string;
      try {
        descriptorJson = JSON.stringify(request.descriptor) ?? "";
      } catch {
        throw new Error("invalid HUB descriptor");
      }
      if (!this.#hubClaim) {
        this.#hubClaim = this.#hubRegistry.claimHost(
          this.#definition.featureId,
          this.#epoch,
        );
      }
      let lease = this.#hubGenerationLeases.get(runtime);
      if (!lease) {
        lease = this.#hubRegistry.beginGeneration({
          featureId: this.#definition.featureId,
          hostEpoch: this.#epoch,
          generation,
        });
        this.#hubGenerationLeases.set(runtime, lease);
        try {
          runtime.scope.register(() => lease!.dispose());
        } catch (error) {
          lease.dispose();
          this.#hubGenerationLeases.delete(runtime);
          throw error;
        }
      }
      lease.registerDescriptor(descriptorJson);
      return JSON.stringify({ ok: true });
    }
    if (
      request.type !== "marker" ||
      this.#definition.featureId !== M0_FEATURE_ID ||
      !candidateCapabilities.includes("window-marker") ||
      Object.keys(request).length !== 2 ||
      typeof request.windowId !== "string"
    ) {
      throw new Error("unsupported broker request");
    }
    const pending = this.#attaching.get(request.windowId);
    const window = this.#windows.get(request.windowId) ??
      (pending?.runtime === runtime ? pending.window : undefined);
    const entry = window && this.#windowEntries.get(window);
    if (
      !window || !entry || entry.id !== request.windowId ||
      !this.#isCurrentWindowEntry(entry)
    ) {
      throw new Error("ineligible window");
    }
    const scope = runtime.scope.child(request.windowId);
    if (scope.revoked) throw new Error("window scope revoked");
    const markerKey = `${token}:${request.windowId}`;
    if (this.#markers.has(markerKey)) return JSON.stringify({ ok: true });
    const root = entry.document.documentElement;
    const attribute = "data-floorp-hotfix-m0";
    // A candidate owns a cleanup slot only. Even a temporary attribute is
    // observable by chrome. Capture the value to restore at publication time.
    let previous: string | null = null;
    let published = false;
    const publish = () => {
      if (
        published || scope.revoked || !this.#isCurrentWindowEntry(entry) ||
        root !== window.document.documentElement
      ) return;
      const original = root.getAttribute(attribute);
      if (
        !this.#isCurrentWindowEntry(entry) ||
        root !== window.document.documentElement ||
        !this.#canPublishWindow(entry, runtime, token) ||
        scope.revoked || published || this.#markers.get(markerKey) !== publish
      ) return;
      previous = original;
      published = true;
      root.setAttribute(attribute, token);
    };
    scope.register(() => {
      if (this.#markers.get(markerKey) === publish) {
        this.#markers.delete(markerKey);
      }
      if (
        !published || window.closed || root.getAttribute(attribute) !== token
      ) return;
      if (previous === null) root.removeAttribute(attribute);
      else root.setAttribute(attribute, previous);
    });
    this.#markers.set(markerKey, publish);
    return JSON.stringify({ ok: true });
  }

  async #terminal(
    txId: string,
    request: Descriptor,
    status: OutcomeStatus,
    base: M0Record,
  ): Promise<Outcome> {
    const entry: Outcome = {
      txId,
      request,
      status,
      selectedVersion: base.selectedVersion,
    };
    const recent = base.lastOutcome && base.lastOutcome.txId !== txId &&
        base.lastOutcome.status !== "pending" &&
        base.lastOutcome.status !== "committed_pending_publish"
      ? [...base.recentOutcomes, base.lastOutcome].slice(-32)
      : base.recentOutcomes;
    const next = await this.#write({
      ...base,
      pending: null,
      attempt: status === "succeeded" || status === "failed_restored"
        ? null
        : base.attempt,
      recentOutcomes: recent,
      lastOutcome: entry,
    });
    return detachedOutcome(next.lastOutcome as Outcome);
  }

  async #quarantine(
    txId: string,
    request: Descriptor,
    reason: string,
  ): Promise<Outcome> {
    this.#revocationEpoch += 1;
    this.#activeToken = null;
    this.#admissionsOpen = false;
    this.#publishedToken = null;
    this.#volatileBlocked = true;
    // These fixed Core reasons also describe an unconfirmed quarantine.
    // Keep the cause available while its journal write is pending or fails.
    this.#activeQuarantineReason = reason;
    this.#windows.clear();
    this.#markers.clear();
    this.#restorePinnedMenu();
    this.#releaseIdlePolicyWindows();
    const entry: Outcome = {
      txId,
      request,
      status: "failed_quarantined",
      selectedVersion: this.#record.selectedVersion,
    };
    try {
      const base = this.#record;
      return await this.#terminal(txId, request, "failed_quarantined", {
        ...base,
        blockedReason: reason,
      });
    } catch (error) {
      if (isRecoveryDeadline(error)) throw error;
      if (error instanceof StorageFailure) this.#storageQuarantine = true;
      return { ...entry, status: "storage_failed" };
    }
  }
}

export function createSignedTestPresentation(featureId: string, owner: symbol) {
  return featureId === HUB_PANEL_MENU_FEATURE_ID
    ? createHubPanelMenuSignedFallback(owner)
    : null;
}

export function createM0EmptyRecordForSignedTests(featureId: string): unknown {
  return createM0EmptySignedRecord(featureId);
}

export function m0SignedPolicyBindingForTests(): Readonly<{
  hostSchema: typeof HOST_SCHEMA;
  hostBuildId: string;
  runtimeBuildId: string;
  capabilities: readonly string[];
}> {
  return Object.freeze({
    hostSchema: HOST_SCHEMA,
    hostBuildId: HOST_BUILD_ID,
    runtimeBuildId: Services.appinfo.appBuildID,
    capabilities: Object.freeze([...HOST_CAPABILITIES]),
  });
}

function isFeatureCapabilityAllowed(
  featureId: string,
  capability: string,
): boolean {
  if (PLACEMENT_CAPABILITIES.has(featureId)) {
    return capability === featureId;
  }
  if (capability === "app-menu") return featureId === HUB_PANEL_MENU_FEATURE_ID;
  if (capability === "window-marker") return featureId === M0_FEATURE_ID;
  return capability === "hub-pages";
}

export function m0SignedCapabilitiesAllowedForTests(
  featureId: string,
  capabilities: readonly string[],
): boolean {
  return capabilities.every((capability) =>
    isFeatureCapabilityAllowed(featureId, capability)
  );
}

export function retireM0FeatureHostOwnerAfterSignedTests(
  host: M0FeatureHost,
): boolean {
  if (!host.quiescenceForSignedTests().proven) return false;
  const current = owners.get(host.root);
  if (!current) return true;
  if (current !== host) return false;
  owners.delete(host.root);
  return true;
}

export interface M0TestHostHandle {
  readonly root: string;
  readonly host: M0FeatureHost;
  shutdown(): Promise<DisposeReport>;
  shutdownForRestartForTests(): Promise<DisposeReport>;
  committedPendingPublishRecordForTests(): Record<string, unknown> | null;
  failNextWriteForTests(
    mode: "before_replace" | "after_replace",
    skip?: number,
  ): void;
  deferWindowAttachForTests(windowId: string): {
    entered: Promise<void>;
    release(): void;
  };
  deferWindowAttachCompletionForTests(windowId?: string): {
    entered: Promise<void>;
    release(): void;
  };
  registerWindowCleanupForTests(windowId: string, cleanup: Cleanup): void;
  failWindowAttachForTests(windowId: string): void;
  excludeWindowsForTests(): void;
  useOnlyWindowForTests(window: Window): void;
  cleanup(): Promise<DisposeReport>;
}

export type FeatureHostTestHandle = M0TestHostHandle;

function createTestHostHandle(
  root: string,
  createdRoot: boolean,
  host: M0FeatureHost,
): M0TestHostHandle {
  let cleanupPromise: Promise<DisposeReport> | null = null;
  return {
    root,
    host,
    shutdown: () => host.shutdown(),
    shutdownForRestartForTests: async () => {
      const report = await host.shutdown();
      if (
        report.errors.length === 0 && !report.timedOut &&
        owners.get(root) === host
      ) owners.delete(root);
      return report;
    },
    committedPendingPublishRecordForTests: () =>
      host.committedPendingPublishRecordForTests(),
    failNextWriteForTests: (mode, skip) =>
      host.setNextWriteFaultForTests(mode, skip),
    deferWindowAttachForTests: (windowId) =>
      host.deferWindowAttachForTests(windowId),
    deferWindowAttachCompletionForTests: (windowId) =>
      host.deferWindowAttachCompletionForTests(windowId),
    registerWindowCleanupForTests: (windowId, cleanup) =>
      host.registerWindowCleanupForTests(windowId, cleanup),
    failWindowAttachForTests: (windowId) =>
      host.failWindowAttachForTests(windowId),
    excludeWindowsForTests: () => host.excludeWindowsForTests(),
    useOnlyWindowForTests: (window) => host.useOnlyWindowForTests(window),
    cleanup: () => {
      if (cleanupPromise) return cleanupPromise;
      cleanupPromise = (async () => {
        const report = await host.shutdown();
        if (
          createdRoot && report.errors.length === 0 && !report.timedOut &&
          !owners.has(root) && !openingHosts.has(root)
        ) {
          await IOUtils.remove(root, { recursive: true, ignoreAbsent: true });
        }
        return report;
      })();
      return cleanupPromise;
    },
  };
}

export async function getM0FeatureHostExperimental(
  experimentalOptIn: boolean,
): Promise<M0FeatureHost> {
  const mode = Services.prefs.getStringPref("nora.startup.mode", "");
  if (!experimentalOptIn || (mode !== "dev" && mode !== "test")) {
    throw new Error("M0 host is dev/test opt-in only");
  }
  return await M0FeatureHost.open(ROOT, experimentalOptIn);
}

export async function createM0FeatureHostForTests(
  experimentalOptIn: boolean,
  rootOverride?: string,
  reopenExisting = false,
  initialWriteFaultForTests?: {
    mode: "before_replace" | "after_replace";
    skip?: number;
  },
  testOptions?: M0FeatureHostTestOptions,
): Promise<M0TestHostHandle> {
  const suffix = Services.uuid.generateUUID().toString().replace(/[{}]/g, "")
    .toLowerCase();
  const root = rootOverride ?? PathUtils.join(TEST_ROOT, `m0-${suffix}`);
  const createdRoot = !(await IOUtils.exists(root));
  const host = await M0FeatureHost.open(
    root,
    experimentalOptIn,
    true,
    reopenExisting,
    initialWriteFaultForTests
      ? {
        mode: initialWriteFaultForTests.mode,
        skip: initialWriteFaultForTests.skip ?? 0,
      }
      : undefined,
    testOptions,
  );
  return createTestHostHandle(root, createdRoot, host);
}

export async function createFeatureHostForTests(
  definitionInput: FeatureDefinition,
  experimentalOptIn: boolean,
  rootOverride?: string,
  reopenExisting = false,
  testOptions?: M0FeatureHostTestOptions,
): Promise<FeatureHostTestHandle> {
  const mode = Services.prefs.getStringPref("nora.startup.mode", "");
  if (!experimentalOptIn || (mode !== "dev" && mode !== "test")) {
    throw new Error("feature host is dev/test opt-in only");
  }
  const definition = snapshotFeatureDefinition(definitionInput);
  const suffix = Services.uuid.generateUUID().toString().replace(/[{}]/g, "")
    .toLowerCase();
  const root = rootOverride ?? PathUtils.join(TEST_ROOT, `feature-${suffix}`);
  if (
    PathUtils.parent(root) !== TEST_ROOT ||
    !/^feature-[0-9a-f-]+$/.test(PathUtils.filename(root))
  ) throw new Error("feature host test root must be isolated");
  const createdRoot = !(await IOUtils.exists(root));
  const host = await M0FeatureHost.openForTests(
    root,
    experimentalOptIn,
    reopenExisting,
    undefined,
    testOptions,
    definition,
  );
  return createTestHostHandle(root, createdRoot, host);
}
