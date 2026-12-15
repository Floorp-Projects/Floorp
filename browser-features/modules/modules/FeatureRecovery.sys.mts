// SPDX-License-Identifier: MPL-2.0

import {
  DISABLE_WAIT_MS,
  isRecoveryDeadline,
  RECOVERY_BUDGET_MS,
  waitForCommand,
} from "./RecoveryDeadline.ts";

// Core owns this switch. Never import a package, its catalog, or its journal
// here. A broken host must not take down the next-start control.
const BLOCK_PREF = "nora.featureHost.disableOnStartup";

function readBlocked(): boolean {
  try {
    return Services.prefs.getBoolPref(BLOCK_PREF, false);
  } catch {
    return true;
  }
}

const STATUSES = [
  "active",
  "disabled",
  "starting",
  "failed",
  "quarantined",
  "stopping",
  "stopped",
  "manual",
] as const;
type Status = typeof STATUSES[number];

interface RecordedOutcome {
  readonly status: string;
  readonly request?: { readonly op: string };
  readonly selectedVersion?: string | null;
}

interface ManagedHost {
  readonly recoveryStatus: Status;
  readonly recoveryGeneration?: number;
  readonly localExecution?: {
    epoch: string;
    generation: number;
    digest: string;
    version: string;
  };
  readonly recoveryStorageFailure?: boolean;
  readonly recoveryQuarantineReason?: string | null;
  readonly diagnostics: {
    readonly stateRevision: number;
    readonly selectedVersion?: string | null;
    readonly selectedHealth?: string;
    readonly pending?: { readonly phase: string; readonly op?: string } | null;
    readonly attempt?: {
      readonly attemptedDigests: readonly string[];
      readonly rejectedDigests: readonly string[];
    } | null;
    readonly recentOutcomes?: readonly RecordedOutcome[];
    readonly lastOutcome?: RecordedOutcome | null;
    readonly blockedReason?: string | null;
  };
  readonly runningScopeDiagnosticsForTests?: {
    readonly resources: number;
    readonly childScopes?: number;
    readonly pendingTasks?: number;
  };
  readonly lastActivationFailureForTests?: string | null;
  readonly lastActivationDeadlineStepForTests?: string | null;
  readonly activationDurationForTests?: {
    readonly start: number;
    readonly windows: number;
  } | null;
  readonly brokerRefusalsForTests?: {
    readonly rateLimited: number;
    readonly quotaExceeded: number;
  } | null;
  windowPolicyTrial?(window: Window): {
    readonly version: string;
    readonly signal: AbortSignal;
    current(): boolean;
    include(enabled: boolean): void;
  } | undefined;
  windowPolicyRollback?(window: Window): SelectionOffer | undefined;
  windowPolicyUpdate?(window: Window): SelectionOffer | undefined;
  windowPolicyEnable?(window: Window): SelectionOffer | undefined;
  rollback?(
    txId: string,
    revision: number,
    current: () => boolean,
  ): Promise<RecordedOutcome>;
  update?(
    txId: string,
    revision: number,
    version: "v2",
    current: () => boolean,
  ): Promise<RecordedOutcome>;
  enable?(
    txId: string,
    revision: number,
    current: () => boolean,
  ): Promise<RecordedOutcome>;
  disable(txId: string, revision: number): Promise<RecordedOutcome>;
  shutdown(): Promise<{ errors: readonly string[]; timedOut: boolean }>;
}

interface SelectionOffer {
  readonly revision: number;
  current(): boolean;
}
type Selection = "rollback" | "update" | "enable";
type CoreOperation = "opening" | Selection | "disable" | "shutdown";

interface Entry {
  status: Status;
  openingSince?: number;
  openingDeadline?: boolean;
  host?: ManagedHost;
  selection?: symbol;
  lastSkip?: symbol;
  unconfirmed?: Selection;
  disableFailure?: {
    phase: "storage_failed" | "failed_quarantined";
    version: string | null;
    reason?: ReturnType<typeof disableCategory>;
  };
  durationMs?: Partial<Record<CoreOperation, number>>;
}

const entries = new Map<string, Entry>();
const blocked = Services.appinfo.inSafeMode || readBlocked();

// Trial bounds for Core recovery commands. A deadline does not cancel a
// journal write or attest to cleanup. Only a new host can reconcile it.
const SELECTION_WAIT_MS = 30_000;
const SHUTDOWN_WAIT_MS = 3_000;

function statusOf(entry: Entry): Status | "unavailable" {
  try {
    const value = entry.host ? entry.host.recoveryStatus : entry.status;
    return STATUSES.find((status) => status === value) ?? "unavailable";
  } catch {
    return "unavailable";
  }
}

// Only these Core-managed, pinned features are included in the local report.
// Never serialize a host record, error, arbitrary ID or free-form reason.
const trialPreferences = new Map([
  ["hub-panel-menu", "nora.dev.hub_menu_feature"],
  ["findbar-placement", "nora.dev.findbar_placement_feature"],
  ["multirow-newtab-placement", "nora.dev.multirow_newtab_feature"],
  ["forward-button-visibility", "nora.dev.forward_button_visibility_feature"],
  ["back-button-visibility", "nora.dev.back_button_visibility_feature"],
  ["tab-strip-wheel-guard", "nora.dev.tab_strip_wheel_guard_feature"],
]);
const REPORT_IDS = [...trialPreferences.keys()];
// Signed trials do not own the built-in control entries. Track only the
// affected generation lifetimes, never a request, window or package.
const deferredUpdates = new Map(
  REPORT_IDS.map((id) =>
    [id, {
      update: new Set<AbortSignal>(),
      rollback: new Set<AbortSignal>(),
    }] as const
  ),
);
// Only the last completed preparation for each known trial feature.
// A signed host and the built-in controls have independent lifetimes.
const PREPARATION_RESULTS = [
  "prepared",
  "capacity",
  "cacheLimit",
  "cacheIO",
  "rejected",
  "unavailable",
  "failed",
] as const;
type PreparationResult = typeof PREPARATION_RESULTS[number];
type PreparationOperation = "stage" | "acquire";
type PreparationPhase = "fetch" | "verify" | "cache";
type PreparationDurations = Partial<Record<PreparationPhase, number>>;
const preparations = new Map<string, {
  grant: WeakRef<AbortSignal>;
  lifetime: WeakRef<AbortSignal>;
  operation: PreparationOperation;
  result: PreparationResult;
  elapsedMs: number | null;
  phaseMs?: PreparationDurations;
}>();
const PHASES = ["PREPARED", "OLD_STOPPED", "CANDIDATE_READY"];
const ACTIVATION_STEPS = [
  "process-allocation",
  "process-identity",
  "process-reply",
  "registration",
  "window-attachment",
] as const;
const ACTIVATION_FAILURES = [
  "lifecycle-deadline",
  "process-limit",
  "resource-limit",
  ...ACTIVATION_STEPS,
  "cleanup",
  "other",
] as const;
export type ActivationFailure = typeof ACTIVATION_FAILURES[number];
const OPERATIONS = [
  "install",
  "enable",
  "disable",
  "update",
  "rollback",
  "startup_recovery",
] as const;
const OUTCOMES = [
  "pending",
  "committed_pending_publish",
  "succeeded",
  "failed_restored",
  "failed_quarantined",
  "storage_failed",
];

function trialRuntime() {
  if (import.meta.env.MODE !== "dev" && import.meta.env.MODE !== "test") {
    return false;
  }
  const mode = Services.prefs.getStringPref("nora.startup.mode", "");
  return mode === "dev" || mode === "test";
}

function trialTime(id: string) {
  try {
    if (!REPORT_IDS.includes(id) || !trialRuntime()) return;
    const now = (ChromeUtils as typeof ChromeUtils & { now(): number }).now();
    if (Number.isFinite(now) && now >= 0) return now;
  } catch {
    // Core must remain usable without a diagnostic clock.
  }
}

// Measure only work observed by Core, never infer journal phase durations
// from snapshots. Keep one rounded duration per operation in this process.
function measure(id: string, entry: Entry, operation: CoreOperation) {
  const start = trialTime(id);
  if (start === undefined) return;
  if (operation === "opening") entry.openingSince = start;
  return () => {
    if (operation === "opening") delete entry.openingSince;
    const end = trialTime(id);
    if (end === undefined || end < start) return;
    const elapsed = Math.round(end - start);
    if (Number.isSafeInteger(elapsed)) {
      (entry.durationMs ??= {})[operation] = elapsed;
    }
  };
}

// A provider may still be draining failed startup work. The elapsed budget
// permits a next-start choice, never a second open or a claim of cleanup.
function openingOverdue(id: string, entry: Entry) {
  if (
    entry.host || entry.status !== "starting" ||
    entry.openingSince === undefined
  ) {
    return false;
  }
  const now = trialTime(id);
  return now !== undefined && now - entry.openingSince >= RECOVERY_BUDGET_MS;
}

function disableCategory(reason: unknown) {
  switch (reason) {
    case "disable-cleanup-failure":
      return "cleanup";
    // Failed discovery also prevents Core from publishing the HUB removal.
    case "disable-hub-discovery-failure":
    case "disable-hub-publication-failure":
      return "publication";
    default:
      return null;
  }
}

function reasonCategory(reason: unknown) {
  switch (reason) {
    case "recovery-deadline":
    case "recovery-attempt-exhausted":
      return "exhausted";
    case "recovery-preflight-rejected":
    case "recovery-fallback-preflight-rejected":
    case "recovery-fallback-rejected":
    case "post-commit-data-rejected":
      return "ineligible";
    case "window-policy-process-unavailable":
    case "back-process-unavailable":
    case "findbar-process-unavailable":
      return "process";
    case "window-policy-process-unavailable:cleanup-failure":
    case "back-process-unavailable:cleanup-failure":
    case "findbar-process-unavailable:cleanup-failure":
    case "app-menu-render-failure:cleanup-failure":
    case "app-menu adapter readiness timed out:cleanup-failure":
    case "window-cleanup-failure":
    case "window-cleanup-failure:cleanup-failure":
    case "postcommit-window-attach-failure:cleanup-failure":
    case "old-cleanup-failure":
    case "candidate-window-cleanup-failure":
    case "candidate-cleanup-failure":
    case "post-commit-hub-publication-cleanup-failure":
      return "cleanup";
    case "app-menu-render-failure":
    case "app-menu adapter readiness timed out":
    case "post-terminal-failure":
    case "post-commit-hub-publication-failure":
    case "publication-retry-interrupted":
      return "publication";
    case "postcommit-window-attach-failure":
      return "window";
    case "finalization_storage_failure":
      return "storage";
    default:
      return disableCategory(reason);
  }
}

function reportVersion(id: string, selected: unknown) {
  const versions = id === "hub-panel-menu"
    ? ["hub-menu-v1", "hub-menu-v2", "hub-menu-broken"]
    : ["v1", "v2"];
  return versions.find((value) => value === selected) ?? null;
}

// Derived on request from the bounded journal. No timestamps, request
// arguments, transaction IDs or extra storage. Keep this out of exports.
function localResult(id: string, outcome?: RecordedOutcome | null) {
  if (!outcome) return;
  const op = outcome.request?.op;
  const code = outcome.status;
  const operation = OPERATIONS.find((value) => value === op);
  const status = [
    "succeeded",
    "failed_restored",
    "failed_quarantined",
    "storage_failed",
  ]
    .find((value) => value === code);
  if (!operation || !status) return;
  return {
    operation,
    version: reportVersion(id, outcome.selectedVersion),
    status,
  };
}

function boundedCount(value: unknown, max: number) {
  return typeof value === "number" && Number.isInteger(value) &&
      value >= 0 && value <= max
    ? value
    : null;
}

// Read only on expanding local history. The journal and live scope can
// fail independently. Never retain a digest, an epoch or a request argument.
function hostDetails(id: string, host: ManagedHost) {
  let activationFailure: ActivationFailure | undefined;
  let activationDeadlineStep: typeof ACTIVATION_STEPS[number] | undefined;
  try {
    const category = host.lastActivationFailureForTests;
    activationFailure = ACTIVATION_FAILURES.find((value) => value === category);
    if (activationFailure === "lifecycle-deadline" && trialRuntime()) {
      const step = host.lastActivationDeadlineStepForTests;
      activationDeadlineStep = ACTIVATION_STEPS.find((value) => value === step);
    }
  } catch {
    // The rest of the local report is still useful.
  }
  let scope: ManagedHost["runningScopeDiagnosticsForTests"];
  try {
    scope = host.runningScopeDiagnosticsForTests;
  } catch {
    // Keep the journal details available without a live scope.
  }
  function count(field: "resources" | "childScopes" | "pendingTasks") {
    try {
      // M0ModuleHost's per-generation limits. Cumulative task counts
      // describe earlier work and are not a substitute for pending tasks.
      return boundedCount(scope?.[field], 128);
    } catch {
      return null;
    }
  }
  let activity;
  try {
    if (trialRuntime()) {
      activity = {
        childScopes: count("childScopes"),
        pendingTasks: count("pendingTasks"),
      };
    }
  } catch {
    // The trial gate is unavailable.
  }
  let activationMs: { start: number; windows: number } | undefined;
  try {
    if (activity && host.recoveryStatus === "active") {
      const measured = host.activationDurationForTests;
      if (measured) {
        const { start, windows } = measured;
        if (
          Number.isSafeInteger(start) && start >= 0 &&
          Number.isSafeInteger(windows) && windows >= 0
        ) activationMs = { start, windows };
      }
    }
  } catch {
    // Missing timings must not suppress status or the rest of the history.
  }
  let brokerRefusals: ManagedHost["brokerRefusalsForTests"];
  try {
    // Counts survive a stop until the next generation.
    const counts = activity && host.brokerRefusalsForTests;
    if (counts && typeof counts === "object" && !Array.isArray(counts)) {
      const rateLimited = boundedCount(counts.rateLimited, 2147483647);
      const quotaExceeded = boundedCount(counts.quotaExceeded, 2147483647);
      if (
        rateLimited !== null && quotaExceeded !== null &&
        (rateLimited > 0 || quotaExceeded > 0)
      ) brokerRefusals = { rateLimited, quotaExceeded };
    }
  } catch {
    // Unavailable counters must not suppress other local diagnostics.
  }
  let selectedHealth: "verified" | "unverified" | null = null;
  let operation: typeof OPERATIONS[number] | null = null;
  let attempts: number | null = null;
  let preflightRejections: number | null = null;
  try {
    const record = host.diagnostics;
    const health = record.selectedHealth;
    if (
      reportVersion(id, record.selectedVersion) &&
      (health === "verified" || health === "unverified")
    ) selectedHealth = health;
    const pending = record.pending;
    const latest = pending ? null : record.lastOutcome;
    const op = pending && PHASES.includes(pending.phase)
      ? pending.op
      : latest?.status === "committed_pending_publish"
      ? latest.request?.op
      : null;
    operation = OPERATIONS.find((value) => value === op) ?? null;
    const episode = record.attempt;
    const tried = episode?.attemptedDigests;
    const rejected = episode?.rejectedDigests;
    if (Array.isArray(tried) && Array.isArray(rejected)) {
      const triedCount = boundedCount(tried.length, 2);
      const rejectedCount = boundedCount(rejected.length, 2);
      if (
        triedCount !== null && rejectedCount !== null &&
        triedCount + rejectedCount <= 2
      ) {
        attempts = triedCount;
        preflightRejections = rejectedCount;
      }
    }
  } catch {
    // Missing or unreadable fields stay null, distinct from a measured zero.
  }
  return {
    id,
    selectedHealth,
    operation,
    attempts,
    preflightRejections,
    resources: count("resources"),
    ...activity,
    ...(activationMs && { activationMs }),
    ...(brokerRefusals && { brokerRefusals }),
    ...(activationFailure && { activationFailure }),
    ...(activationDeadlineStep && { activationDeadlineStep }),
  };
}

function diagnostic(id: string, entry: Entry) {
  const status = statusOf(entry);
  const row = { id, status, version: null, phase: null };
  if (status === "unavailable") return { ...row, reason: "unavailable" };
  if (!entry.host) {
    if (blocked) return { ...row, reason: "startup_blocked" };
    if (openingOverdue(id, entry)) {
      return { ...row, reason: "startup_deadline" };
    }
    if (status === "failed") {
      return {
        ...row,
        reason: entry.openingDeadline ? "startup_deadline" : "startup_failed",
      };
    }
    if (status === "quarantined" || status === "stopped") {
      return {
        ...row,
        ...entry.disableFailure,
        reason: entry.unconfirmed
          ? entry.unconfirmed + "_unconfirmed"
          : entry.disableFailure?.reason ?? "disable_unconfirmed",
      };
    }
    return { ...row, reason: null };
  }
  try {
    const record = entry.host.diagnostics;
    const pending = record.pending;
    const storage = status === "quarantined" &&
      entry.host.recoveryStorageFailure === true;
    const reason = reasonCategory(record.blockedReason) ??
      (status === "quarantined"
        ? reasonCategory(entry.host.recoveryQuarantineReason)
        : null);
    const last = pending ? undefined : record.lastOutcome?.status;
    // Keep a known unfinished phase visible. Otherwise the previous
    // success is history, not the outcome of the operation that failed.
    const phase = pending
      ? pending.phase
      : storage && !record.blockedReason && last !== "committed_pending_publish"
      ? "storage_failed"
      : status === "quarantined" && reason && last === "succeeded"
      ? null
      : last;
    return {
      id,
      status,
      version: reportVersion(id, record.selectedVersion),
      phase: (pending ? PHASES : OUTCOMES).find((value) => value === phase) ??
        null,
      reason: reason ?? (storage ? "storage" : null),
    };
  } catch {
    return { ...row, reason: "unavailable" };
  }
}

function saveStartupChoice(key: string, value: boolean) {
  const prefs = Services.prefs;
  const previous = prefs.prefHasUserValue(key)
    ? prefs.getBoolPref(key)
    : undefined;
  try {
    prefs.setBoolPref(key, value);
    if (prefs.getBoolPref(key) !== value) {
      throw new Error("FeatureHost startup preference unavailable");
    }
    prefs.savePrefFile(null as unknown as nsIFile);
    if (prefs.getBoolPref(key) !== value) {
      throw new Error("FeatureHost startup preference changed during save");
    }
  } catch (error) {
    // The menu reads the live pref. Do not report a failed save
    // as successful or overwrite an intervening change.
    if (prefs.getBoolPref(key) === value) {
      if (previous === undefined) prefs.clearUserPref(key);
      else prefs.setBoolPref(key, previous);
    }
    throw error;
  }
}

// A queued writer can outlive the menu's wait. Drop its reference to the
// original document and proposal even when that writer never returns.
function selectionPreflight(check: (() => boolean) | undefined) {
  return {
    current: () => check?.() === true,
    retire() {
      check = undefined;
    },
  };
}

// Each menu item refers to a single window publication (or an explicit
// disabled selection). Stop remains independent and can retire an in-flight
// request. Never look up a replacement host to complete an old command.
function selectionAction(window: Window, id: string, operation: Selection) {
  try {
    if (blocked || !trialRuntime()) return;
    if (
      operation === "rollback"
        ? !REPORT_IDS.includes(id) || id === "hub-panel-menu"
        : id !== "findbar-placement"
    ) return;
    const entry = entries.get(id);
    const host = entry?.host;
    const required = operation === "enable" ? "disabled" : "active";
    if (
      !entry || !host || entry.selection || !host[operation] ||
      statusOf(entry) !== required
    ) return;
    const offer = operation === "rollback"
      ? host.windowPolicyRollback?.(window)
      : operation === "update"
      ? host.windowPolicyUpdate?.(window)
      : host.windowPolicyEnable?.(window);
    if (
      !offer || !Number.isSafeInteger(offer.revision) ||
      offer.revision < 0 || !offer.current()
    ) return;
    const revision = offer.revision;
    const name = operation === "rollback"
      ? "Rollback"
      : operation === "update"
      ? "Update"
      : "Enable";
    let used = false;
    return async () => {
      if (used) throw new Error(name + " already requested");
      used = true;
      if (
        !trialRuntime() || statusOf(entry) !== required ||
        !offer.current() || host.diagnostics.stateRevision !== revision ||
        !host[operation] || entry.selection || entry.host !== host
      ) {
        throw new Error(name + " no longer available");
      }
      const token = Symbol(operation);
      entry.selection = token;
      const preflight = selectionPreflight(() =>
        entry.selection === token && entry.host === host && trialRuntime() &&
        statusOf(entry) === required && offer.current()
      );
      const finish = measure(id, entry, operation);
      let result: RecordedOutcome | undefined;
      let expired = false;
      try {
        const txId = Services.uuid.generateUUID().toString().slice(1, -1);
        const request = operation === "update"
          ? host.update!(txId, revision, "v2", preflight.current)
          : host[operation]!(txId, revision, preflight.current);
        result = await waitForCommand(request, SELECTION_WAIT_MS);
        expired = !result;
      } finally {
        preflight.retire();
        finish?.();
        if (entry.selection === token) {
          entry.selection = undefined;
          // A timed-out enable can still look disabled before its first
          // write. Only a separate stop can attest that it was withdrawn.
          if (expired && entry.host === host) {
            entry.host = undefined;
            entry.status = "quarantined";
            entry.unconfirmed = operation;
            const finishShutdown = measure(id, entry, "shutdown");
            try {
              await waitForCommand(host.shutdown(), SHUTDOWN_WAIT_MS);
            } catch {
              // Retain the quarantine without exposing a host failure.
            } finally {
              finishShutdown?.();
            }
          }
        }
      }
      if (result?.status !== "succeeded") {
        throw new Error(name + " not confirmed");
      }
    };
  } catch {
    // A failed lookup must not remove the stop or startup controls.
    return;
  }
}

export const featureRecovery = Object.freeze({
  // Immutable for this process, including modules loaded by a later window.
  blocked,
  get blockedOnStartup() {
    return readBlocked();
  },
  setBlockedOnStartup(value: boolean) {
    saveStartupChoice(BLOCK_PREF, value);
  },

  // Withdraw only an explicit trial opt-in. This does not confirm a
  // disable transaction, open a broken journal, or change the current host.
  skipStartupAction(id: string) {
    const entry = entries.get(id);
    const key = trialPreferences.get(id);
    if (!entry || !key || blocked) return;
    const pending = !entry.host && entry.status === "starting";
    const current = () => {
      const status = statusOf(entry);
      const prefs = Services.prefs;
      const eligible = pending
        ? openingOverdue(id, entry)
        : status === "failed" || status === "quarantined" ||
          status === "stopped";
      return eligible &&
        trialRuntime() && !prefs.prefIsLocked(key) &&
        prefs.prefHasUserValue(key) && prefs.getBoolPref(key, false) &&
        (id !== "hub-panel-menu" ||
          !prefs.getBoolPref("nora.dev.hub_menu_manual_host", false));
    };
    try {
      if (!current()) return;
    } catch {
      // A preference service failure must leave the other controls usable.
      return;
    }
    const previous = entry.lastSkip;
    return () => {
      // An earlier command in a different window may already have saved
      // the change. Do not undo a subsequent explicit opt-in.
      if (entry.lastSkip !== previous) return;
      if (!current()) throw new Error("Trial startup choice unavailable");
      saveStartupChoice(key, false);
      entry.lastSkip = Symbol();
    };
  },

  start(id: string, open: () => Promise<ManagedHost> | "manual" | null) {
    if (entries.has(id)) return;
    if (blocked) {
      entries.set(id, { status: "stopped" });
      return;
    }
    const entry: Entry = { status: "starting" };
    entries.set(id, entry);
    const finishOpening = measure(id, entry, "opening");
    const failed = (error: unknown) => {
      finishOpening?.();
      entry.openingDeadline = isRecoveryDeadline(error);
      entry.status = "failed";
      try {
        console.error("[FeatureHost] startup failed", id);
      } catch {
        // This also handles asynchronous failures. Do not reject again.
      }
    };
    try {
      const opening = open();
      if (opening === null || opening === "manual") {
        delete entry.openingSince;
        entry.status = opening ?? "disabled";
        return;
      }
      void opening.then((host) => {
        finishOpening?.();
        entry.host = host;
      }, failed);
    } catch (error) {
      failed(error);
    }
  },

  snapshot() {
    return Array.from(entries, ([id, entry]) => ({
      id,
      status: statusOf(entry),
    }));
  },

  noteWindowCleanupDeferral(
    id: string,
    signal: AbortSignal,
    operation: "update" | "rollback" = "update",
  ) {
    try {
      const owners = deferredUpdates.get(id)?.[operation];
      if (
        !owners || blocked || !trialRuntime() || signal.aborted ||
        owners.has(signal)
      ) return;
      signal.addEventListener("abort", () => owners.delete(signal), {
        once: true,
      });
      owners.add(signal);
    } catch {
      // An unavailable notice must not change the original update result.
    }
  },

  deferredWindowUpdates(operation: "update" | "rollback" = "update"): string[] {
    try {
      if (!blocked && trialRuntime()) {
        return REPORT_IDS.filter((id) =>
          deferredUpdates.get(id)?.[operation].size
        );
      }
    } catch {
      // Leave all other recovery controls available.
    }
    return [];
  },

  windowPolicies(window: Window) {
    return REPORT_IDS.flatMap((id) => {
      try {
        const host = entries.get(id)?.host;
        if (!host || host.recoveryStatus !== "active") return [];
        const lease = host.windowPolicyTrial?.(window);
        if (!lease) return [];
        // The label belongs to this publication. Commands still recheck
        // lease.current() before using the policy or recording an outcome.
        const version = lease.version;
        if (version !== "v1" && version !== "v2") return [];
        return [{ id, lease, version, included: true }];
      } catch {
        // One unavailable policy must not hide comparisons of its peers.
        return [];
      }
    });
  },

  diagnostics() {
    let runtimeVersion: string | null = null;
    let runtimeBuildID: string | null = null;
    try {
      const { platformVersion, appBuildID } = Services.appinfo;
      if (
        typeof platformVersion === "string" &&
        /^\d{1,3}(?:\.\d{1,3}){1,3}(?:[ab]\d{1,3})?$/.test(platformVersion)
      ) {
        runtimeVersion = platformVersion;
      }
      if (typeof appBuildID === "string" && /^\d{14}$/.test(appBuildID)) {
        runtimeBuildID = appBuildID;
      }
    } catch {
      // Keep the per-feature report available without Runtime metadata.
    }
    const features = REPORT_IDS.flatMap((id) => {
      const entry = entries.get(id);
      return entry ? [diagnostic(id, entry)] : [];
    });
    return { runtimeVersion, runtimeBuildID, features };
  },

  // Only the explicitly expanded, local view reads these identifiers.
  // Do not retain them in receipts, history or shareable diagnostics.
  localExecutions() {
    return REPORT_IDS.flatMap((id) => {
      try {
        if (!trialRuntime()) return [];
        const host = entries.get(id)?.host;
        if (!host || host.recoveryStatus !== "active") return [];
        const info = host.localExecution;
        if (!info) return [];
        const { epoch, digest, generation, version } = info;
        if (
          typeof epoch !== "string" ||
          !/^\{[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\}$/i.test(epoch) ||
          typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest) ||
          !Number.isSafeInteger(generation) || generation <= 0 ||
          !reportVersion(id, version) ||
          host.recoveryGeneration !== generation ||
          entries.get(id)?.host !== host ||
          host.recoveryStatus !== "active"
        ) return [];
        return [{ id, version, epoch, generation, digest }];
      } catch {
        return [];
      }
    });
  },

  localDetails() {
    return REPORT_IDS.flatMap((id) => {
      const entry = entries.get(id);
      if (!entry?.host && !entry?.durationMs) return [];
      return [{
        ...(entry.host ? hostDetails(id, entry.host) : { id }),
        ...(entry.durationMs && { durationMs: { ...entry.durationMs } }),
      }];
    });
  },

  beginSignedPreparation(
    id: string,
    operation: PreparationOperation,
    grant: AbortSignal,
    lifetime: AbortSignal,
  ) {
    try {
      if (
        blocked || !REPORT_IDS.includes(id) ||
        (operation !== "stage" && operation !== "acquire") ||
        !trialRuntime() || grant.aborted || lifetime.aborted
      ) return;
      const start = trialTime(id);
      let completed = false;
      // The total includes admission and queueing. Accumulate only the
      // observed work between boundaries, including repeated fetches for
      // manifest and package. Never substitute zero for a missing phase.
      const totals: PreparationDurations = {};
      let previous = start;
      let active: PreparationPhase | undefined;
      const boundary = (at: number | undefined, next?: PreparationPhase) => {
        if (
          previous === undefined || at === undefined || at < previous ||
          (next !== undefined && next !== "verify" && next !== "cache" &&
            !(operation === "acquire" && next === "fetch"))
        ) {
          previous = undefined;
          return;
        }
        if (active) totals[active] = (totals[active] ?? 0) + (at - previous);
        previous = at;
        active = next;
      };
      const mark = (next?: PreparationPhase) => {
        if (completed || previous === undefined) return;
        try {
          if (grant.aborted || lifetime.aborted) return;
          boundary(trialTime(id), next);
        } catch {
          previous = undefined;
        }
      };
      const finish = (result: PreparationResult) => {
        if (completed) return;
        completed = true;
        try {
          if (!PREPARATION_RESULTS.includes(result)) return;
          const end = trialTime(id);
          const elapsed =
            start !== undefined && end !== undefined && end >= start
              ? Math.round(end - start)
              : NaN;
          if (!trialRuntime() || grant.aborted || lifetime.aborted) return;
          boundary(end);
          const phaseMs: PreparationDurations = {};
          if (previous !== undefined && Number.isSafeInteger(elapsed)) {
            for (const key of ["fetch", "verify", "cache"] as const) {
              const value = totals[key];
              if (value !== undefined) phaseMs[key] = Math.round(value);
            }
          }
          preparations.set(id, {
            // Diagnostics must not keep a grant, download or host alive.
            grant: new WeakRef(grant),
            lifetime: new WeakRef(lifetime),
            operation,
            result,
            elapsedMs: Number.isSafeInteger(elapsed) ? elapsed : null,
            ...(Object.keys(phaseMs).length && { phaseMs }),
          });
        } catch {
          // An optional local measurement cannot change package admission.
        }
      };
      return Object.assign(finish, { mark });
    } catch {
      return;
    }
  },

  localPreparations(expanded = false) {
    return REPORT_IDS.flatMap((id) => {
      const entry = preparations.get(id);
      if (!entry) return [];
      try {
        if (
          entry.grant.deref()?.aborted !== false ||
          entry.lifetime.deref()?.aborted !== false
        ) {
          preparations.delete(id);
          return [];
        }
        if (!blocked && trialRuntime()) {
          const { operation, result, elapsedMs } = entry;
          return [{
            id,
            operation,
            result,
            elapsedMs,
            ...(expanded === true && entry.phaseMs &&
              { phaseMs: { ...entry.phaseMs } }),
          }];
        }
      } catch {
        // Keep other diagnostics available if the trial is inaccessible.
      }
      return [];
    });
  },

  localHistory() {
    return REPORT_IDS.flatMap((id) => {
      try {
        const record = entries.get(id)?.host?.diagnostics;
        if (!record) return [];
        const recent = record.recentOutcomes ?? [];
        if (!Array.isArray(recent)) return [];
        const length = recent.length;
        if (!Number.isInteger(length) || length < 0 || length > 32) return [];
        const latest = localResult(id, record.lastOutcome);
        const results = latest ? [latest] : [];
        const start = Math.max(0, length - (8 - results.length));
        for (let i = length - 1; i >= start; i--) {
          const result = localResult(id, recent[i]);
          if (result) results.unshift(result);
        }
        return results.length ? [{ id, results }] : [];
      } catch {
        return [];
      }
    });
  },

  rollbackAction(window: Window, id: string) {
    return selectionAction(window, id, "rollback");
  },

  updateAction(window: Window, id: string) {
    return selectionAction(window, id, "update");
  },

  enableAction(window: Window, id: string) {
    return selectionAction(window, id, "enable");
  },

  // A stop offered by another document can remain attached after a new
  // publication, even when version and host are unchanged. Keep the direct
  // Core stop independent of offers, trial grants and optional diagnostics.
  captureStopTarget(id: string) {
    try {
      const host = entries.get(id)?.host;
      if (!host) return;
      const target = new WeakRef(host);
      const generation = host.recoveryGeneration;
      return (): "unchanged" | "replaced" | "unavailable" => {
        try {
          const current = entries.get(id)?.host;
          // A pending, failed or confirmed stop has its own outcome to show.
          if (!current || current.recoveryStatus !== "active") {
            return "unchanged";
          }
          return current === target.deref() &&
              current.recoveryGeneration === generation
            ? "unchanged"
            : "replaced";
        } catch {
          return "unavailable";
        }
      };
    } catch {
      // A fault in one host must leave the remaining rows usable.
      return;
    }
  },

  async disable(id: string) {
    const entry = entries.get(id);
    const host = entry?.host;
    const initialStatus = host?.recoveryStatus;
    if (!entry || !host || initialStatus !== "active") {
      throw new Error("Feature not active");
    }
    entry.host = undefined;
    entry.selection = undefined;
    entry.status = "stopping";
    let quarantined = false;
    const finishDisable = measure(id, entry, "disable");
    try {
      const result = await waitForCommand(
        host.disable(
          Services.uuid.generateUUID().toString().slice(1, -1),
          host.diagnostics.stateRevision,
        ),
        DISABLE_WAIT_MS,
      );
      const phase = result?.status;
      if (phase === "succeeded") {
        entry.host = host;
        return;
      }
      quarantined = !result || phase === "failed_quarantined";
      if (phase === "storage_failed" || phase === "failed_quarantined") {
        // A failed terminal write can leave PREPARED on disk. Preserve only
        // a fixed disable cause, independently of the receipt and version.
        entry.disableFailure = { phase, version: null };
        try {
          entry.disableFailure.reason = disableCategory(
            host.recoveryQuarantineReason,
          );
        } catch {
          // An unavailable cause cannot prevent shutdown.
        }
        entry.disableFailure.version = reportVersion(
          id,
          result?.selectedVersion,
        );
      }
    } catch {
      // A rejected transaction cannot establish durable disable intent.
    } finally {
      finishDisable?.();
    }
    // Even a full queue or an unwritable journal must not leave the live
    // generation authorized. Shutdown revokes before it drains the queue.
    entry.status = "quarantined";
    const finishShutdown = measure(id, entry, "shutdown");
    try {
      const report = await waitForCommand(host.shutdown(), SHUTDOWN_WAIT_MS);
      // Shutdown may have nothing left to dispose after a failed cleanup.
      if (
        report && !quarantined && host.recoveryStatus !== "quarantined" &&
        !report.timedOut && !report.errors.length
      ) entry.status = "stopped";
    } catch {
      // Keep the quarantine and return only the Core failure below.
    } finally {
      finishShutdown?.();
    }
    throw new Error("Feature disable not confirmed");
  },
});
