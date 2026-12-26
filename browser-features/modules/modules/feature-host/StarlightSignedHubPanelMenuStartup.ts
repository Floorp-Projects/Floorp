// SPDX-License-Identifier: MPL-2.0

import { HUB_PANEL_MENU_FEATURE_ID } from "../../../packages/hub-panel-menu/identity.ts";
import type { FeatureHostRuntimeGateDecision } from "./FeatureHostRuntimeGate.types.ts";
import type { M0RecordStoreAdapter } from "./M0FeatureHostAdapters.types.ts";
import { createM0EmptySignedRecord } from "./M0SignedRecord.ts";
import { M3cIdentityCatalog } from "./M3cSignedJournal.ts";
import type { M3cPackageMetadata } from "./M3cSignedJournal.types.ts";
import {
  snapshotFeaturePackageBytes,
  snapshotFeaturePackagePolicy,
  verifySignedFeaturePackage,
} from "./package/FeaturePackageVerifier.ts";
import type {
  FeaturePackageCache,
  FeaturePackagePolicy,
  VerifiedFeaturePackage,
} from "./package/types.ts";
import { starlightHubPanelMenuCapabilitiesAllowed } from "./StarlightHubPanelMenuCapabilities.ts";
import { featurePackagePolicyFingerprint } from "./FeaturePackagePolicyFingerprint.ts";

export interface StarlightSignedJournalStoreLike extends M0RecordStoreAdapter {
  readonly rootPath: string;
  rootExists(): boolean;
  createEmpty(
    lifecycle: unknown,
    failAfterRootCreation: boolean,
    beforeSubmit: () => void,
  ): Promise<void>;
}

export interface StarlightSignedHostDiagnostics {
  readonly desiredEnabled: boolean;
  readonly selectedVersion: string | null;
  readonly selectedDigest: string | null;
  readonly selectedHealth: string;
  readonly stateRevision: number;
  readonly pending: unknown;
  readonly attempt: unknown;
  readonly blockedReason: string | null;
  readonly lastOutcome: {
    readonly request?: { readonly op?: unknown; readonly target?: unknown };
    readonly status?: unknown;
    readonly selectedVersion?: unknown;
  } | null;
}

export type StarlightSignedFallbackReason =
  | "verification-failed"
  | "recovery-unavailable"
  | "repair-required";

export interface StarlightSignedDisposeReport {
  readonly errors: readonly string[];
  readonly timedOut: boolean;
}

export interface StarlightSignedHost {
  readonly diagnostics: StarlightSignedHostDiagnostics;
  readonly recoveryStatus?: string;
  readonly recoveryGeneration?: number;
  readonly localExecution?: {
    readonly generation?: unknown;
    readonly digest?: unknown;
    readonly version?: unknown;
  };
  shutdown(): Promise<StarlightSignedDisposeReport>;
  quiescenceForSignedTests?(): {
    readonly proven: boolean;
    readonly evidence?: readonly string[];
  };
  install(
    txId: string,
    expectedRevision: number,
    target: string,
  ): Promise<{ readonly status: string }>;
  enable(
    txId: string,
    expectedRevision: number,
    stillOffered?: () => boolean,
  ): Promise<{ readonly status: string }>;
  update(
    txId: string,
    expectedRevision: number,
    target: string,
  ): Promise<{ readonly status: string }>;
}

export interface StarlightSignedHostOpenInput {
  readonly featureId: string;
  readonly rootPath: string;
  readonly definitionFingerprint: string;
  readonly identityCatalog: M3cIdentityCatalog;
  readonly packageCache: FeaturePackageCache;
  readonly recordStore: StarlightSignedJournalStoreLike;
  readonly initializeJournal?: (check: () => void) => Promise<void>;
  readonly activationAllowed: () => boolean;
  readonly onActiveQuarantine?: () => void;
}

export interface StarlightSignedStartupDependencies<
  Host extends StarlightSignedHost = StarlightSignedHost,
> {
  openCache(featureId: string): Promise<FeaturePackageCache>;
  createJournalStore(
    catalog: M3cIdentityCatalog,
  ): StarlightSignedJournalStoreLike;
  openHost(input: StarlightSignedHostOpenInput): Promise<Host>;
  activationAllowed(): boolean;
  fallback(reason: StarlightSignedFallbackReason): void;
  onShutdown?(shutdown: Promise<unknown>): void;
}

export interface StarlightSignedStartupResult<
  Host extends StarlightSignedHost = StarlightSignedHost,
> {
  readonly packageSha256: string;
  host(): Host;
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

function sameVerifiedPackage(
  left: VerifiedFeaturePackage,
  right: VerifiedFeaturePackage,
): boolean {
  return left.packageSha256 === right.packageSha256 &&
    left.source === right.source &&
    left.manifest.featureId === right.manifest.featureId &&
    left.manifest.version === right.manifest.version &&
    left.manifest.releaseSequence === right.manifest.releaseSequence &&
    left.manifest.sourceSha256 === right.manifest.sourceSha256 &&
    left.manifest.sourceBytes === right.manifest.sourceBytes;
}

function operationSucceeded(
  host: StarlightSignedHost,
  op: "install" | "enable",
  target: string | null,
): boolean {
  const outcome = host.diagnostics.lastOutcome;
  return outcome?.request?.op === op && outcome.request.target === target &&
    outcome.status === "succeeded";
}

type BaselineReconciliation = "active" | "inactive" | "failed";

function healthySelection(host: StarlightSignedHost): boolean {
  const state = host.diagnostics;
  return state.selectedVersion !== null &&
    state.selectedVersion === state.selectedDigest &&
    state.desiredEnabled && state.selectedHealth === "verified" &&
    state.blockedReason === null;
}

function provenRestoredSelection(
  host: StarlightSignedHost,
  version: string,
): boolean {
  const state = host.diagnostics;
  const execution = host.localExecution;
  return state.selectedVersion === version &&
    state.selectedDigest === version && state.desiredEnabled &&
    state.selectedHealth === "verified" && state.pending === null &&
    state.attempt === null && state.blockedReason === null &&
    host.recoveryStatus === "active" &&
    typeof host.recoveryGeneration === "number" &&
    execution?.version === version && execution.digest === version &&
    execution.generation === host.recoveryGeneration;
}

async function reconcileBaseline(
  host: StarlightSignedHost,
  packageSha256: string,
  catalog: M3cIdentityCatalog,
  activationAllowed: () => boolean,
): Promise<BaselineReconciliation> {
  const state = host.diagnostics;
  if (state.blockedReason !== null) return "failed";
  const terminalStatus = state.lastOutcome?.status;
  if (
    state.selectedVersion === packageSha256 &&
    state.desiredEnabled === false &&
    (terminalStatus === "failed_restored" ||
      terminalStatus === "failed_quarantined" ||
      terminalStatus === "storage_failed")
  ) return "failed";
  if (state.pending !== null || state.attempt !== null) {
    // An unfinished transaction is evidence owned by M0 recovery. Startup
    // never overwrites it outside the journal's committed recovery path.
    return healthySelection(host) ? "active" : "inactive";
  }

  if (
    state.selectedVersion !== null && state.selectedVersion !== packageSha256
  ) {
    const selected = catalog.get(state.selectedVersion);
    const bundled = catalog.get(packageSha256);
    if (
      selected && bundled &&
      bundled.releaseSequence > selected.releaseSequence &&
      activationAllowed()
    ) {
      const restoredVersion = state.selectedVersion;
      const update = await host.update(
        `starlight-update:${packageSha256}`,
        state.stateRevision,
        packageSha256,
      );
      if (
        update.status !== "succeeded" &&
        !(
          update.status === "failed_restored" &&
          provenRestoredSelection(host, restoredVersion)
        )
      ) return "failed";
    }
    // Lower or equal-sequence bytes are never installed over the journal's
    // admitted generation. That preserves the high-water rollback rule even
    // when a later browser installation is downgraded.
    return healthySelection(host) ? "active" : "inactive";
  }

  if (state.selectedVersion === null) {
    if (!activationAllowed()) return "inactive";
    const installTxId = `starlight-install:${packageSha256}`;
    const install = await host.install(
      installTxId,
      state.stateRevision,
      packageSha256,
    );
    if (install.status !== "succeeded") return "failed";
  }

  const afterInstall = host.diagnostics;
  if (
    afterInstall.selectedVersion === packageSha256 &&
    afterInstall.selectedDigest === packageSha256 &&
    afterInstall.desiredEnabled === false &&
    afterInstall.pending === null &&
    operationSucceeded(host, "install", packageSha256) &&
    activationAllowed()
  ) {
    const enable = await host.enable(
      `starlight-enable:${packageSha256}`,
      afterInstall.stateRevision,
      activationAllowed,
    );
    if (enable.status !== "succeeded") return "failed";
  }
  return healthySelection(host) ? "active" : "inactive";
}

// This is the production-shaped startup state machine. Its inputs are already
// bounded by the caller: the policy comes only from the embedded gate and the
// bytes only from the fixed embedded bundle. The exact bytes are verified in
// preflight, written through the verifying cache, read back and verified again,
// reconciled with the journal catalog, and only then exposed to M0 through the
// signed package provider's verified.source return value.
export async function launchStarlightSignedHubPanelMenu<
  Host extends StarlightSignedHost,
>(input: {
  readonly decision: FeatureHostRuntimeGateDecision;
  readonly bundleBytes: Uint8Array;
  readonly dependencies: StarlightSignedStartupDependencies<Host>;
}): Promise<StarlightSignedStartupResult<Host> | null> {
  const { decision, bundleBytes, dependencies } = input;
  if (
    decision.signedBundle.eligible !== true ||
    decision.signedBundle.policy === null
  ) return null;

  let policy: FeaturePackagePolicy;
  let bytes: Uint8Array;
  let preflight: VerifiedFeaturePackage;
  try {
    policy = snapshotFeaturePackagePolicy(decision.signedBundle.policy);
    if (policy.featureId !== HUB_PANEL_MENU_FEATURE_ID) {
      throw new Error("feature-mismatch");
    }
    bytes = snapshotFeaturePackageBytes(bundleBytes);
    if (bytes.byteLength === 0) throw new Error("invalid-envelope");
    preflight = await verifySignedFeaturePackage(bytes, policy);
  } catch {
    dependencies.fallback("verification-failed");
    return null;
  }

  let cache: FeaturePackageCache | null = null;
  let cacheClosePromise: Promise<void> | null = null;
  const closeCacheOnce = (): Promise<void> => {
    if (cache === null) return Promise.resolve();
    if (cacheClosePromise === null) {
      try {
        cacheClosePromise = Promise.resolve(cache.close());
      } catch (error) {
        cacheClosePromise = Promise.reject(error);
      }
    }
    return cacheClosePromise;
  };

  let host: Host | null = null;
  let managedHost: Host | null = null;
  let ownershipClosePromise:
    | Promise<StarlightSignedDisposeReport | null>
    | null = null;
  let shutdownNotified = false;
  const closeOwnership = (): Promise<StarlightSignedDisposeReport | null> => {
    if (ownershipClosePromise !== null) return ownershipClosePromise;
    ownershipClosePromise = (async () => {
      let report: StarlightSignedDisposeReport | null = null;
      const failures: unknown[] = [];
      if (host !== null) {
        try {
          report = await host.shutdown();
          const quiescence = host.quiescenceForSignedTests?.();
          if (report !== null && quiescence?.proven !== true) {
            const errors = Array.isArray(report.errors)
              ? [...report.errors]
              : [];
            if (!errors.includes("host cleanup unconfirmed")) {
              errors.push("host cleanup unconfirmed");
            }
            report = { ...report, errors };
          }
        } catch (error) {
          failures.push(error);
        }
      }
      try {
        await closeCacheOnce();
      } catch (error) {
        failures.push(error);
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) {
        throw new AggregateError(failures, "signed-startup-cleanup-failed");
      }
      return report;
    })();
    return ownershipClosePromise;
  };

  const notifyShutdown = (closing: Promise<unknown>): void => {
    if (!shutdownNotified) {
      shutdownNotified = true;
      dependencies.onShutdown?.(closing);
    }
  };

  const manageHost = (opened: Host): Host => {
    const shutdown = (): Promise<StarlightSignedDisposeReport> => {
      const closing = closeOwnership();
      notifyShutdown(closing);
      return closing.then((report) => {
        if (report === null) throw new Error("signed host unavailable");
        return report;
      });
    };
    return new Proxy(opened, {
      get(target, property) {
        if (property === "shutdown") return shutdown;
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
      set(target, property, value) {
        return Reflect.set(target, property, value, target);
      },
    }) as Host;
  };

  const assertOwnershipClean = (
    ownedHost: Host,
    report: StarlightSignedDisposeReport,
  ): void => {
    const quiescence = ownedHost.quiescenceForSignedTests?.();
    if (
      !Array.isArray(report.errors) || report.errors.length !== 0 ||
      report.timedOut || quiescence?.proven !== true
    ) throw new Error("signed-cleanup-unproven");
  };

  let retiringFailedHost = false;
  try {
    cache = await dependencies.openCache(HUB_PANEL_MENU_FEATURE_ID);
    const catalog = new M3cIdentityCatalog(HUB_PANEL_MENU_FEATURE_ID);
    const journalStore = dependencies.createJournalStore(catalog);
    const journalExists = journalStore.rootExists();
    if (journalExists) await journalStore.read();
    const retained = new Set(
      catalog.values().map((metadata) => metadata.packageSha256),
    );
    retained.add(preflight.packageSha256);
    const cached = await cache.put(
      bytes,
      policy,
      [...retained].sort(),
      undefined,
    );
    if (!sameVerifiedPackage(preflight, cached)) {
      throw new Error("cached package mismatch");
    }
    catalog.add(metadataFromVerified(cached));

    if (
      !starlightHubPanelMenuCapabilitiesAllowed(
        HUB_PANEL_MENU_FEATURE_ID,
        cached.manifest.compatibility.capabilities,
      )
    ) throw new Error("capability-mismatch");
    host = await dependencies.openHost({
      featureId: HUB_PANEL_MENU_FEATURE_ID,
      rootPath: journalStore.rootPath,
      definitionFingerprint: featurePackagePolicyFingerprint(policy),
      identityCatalog: catalog,
      packageCache: cache,
      recordStore: journalStore,
      initializeJournal: journalExists ? undefined : async (check) => {
        const authorizedCheck = () => {
          check();
          if (!dependencies.activationAllowed()) {
            throw new Error("invalid-policy");
          }
        };
        await journalStore.createEmpty(
          createM0EmptySignedRecord(HUB_PANEL_MENU_FEATURE_ID),
          false,
          authorizedCheck,
        );
      },
      activationAllowed: dependencies.activationAllowed,
      onActiveQuarantine: () => dependencies.fallback("recovery-unavailable"),
    });
    managedHost = manageHost(host);
    const reconciliation = await reconcileBaseline(
      managedHost,
      cached.packageSha256,
      catalog,
      dependencies.activationAllowed,
    );
    const state = managedHost.diagnostics;
    if (
      reconciliation === "failed" || state.blockedReason !== null ||
      state.selectedVersion === cached.packageSha256 &&
        state.desiredEnabled && state.selectedHealth !== "verified"
    ) {
      retiringFailedHost = true;
      const report = await managedHost.shutdown();
      assertOwnershipClean(managedHost, report);
      dependencies.fallback("recovery-unavailable");
      return null;
    }
    return {
      packageSha256: cached.packageSha256,
      host: () => managedHost!,
    };
  } catch (error) {
    if (retiringFailedHost) throw error;
    let cleanupFailure: unknown = null;
    if (managedHost !== null) {
      try {
        const report = await managedHost.shutdown();
        assertOwnershipClean(managedHost, report);
      } catch (cleanupError) {
        cleanupFailure = cleanupError;
      }
    } else if (cache !== null) {
      try {
        const closing = closeCacheOnce().then(() => ({
          errors: [],
          timedOut: false,
        }));
        notifyShutdown(closing);
        await closing;
      } catch (cleanupError) {
        cleanupFailure = cleanupError;
      }
    }
    if (cleanupFailure !== null) {
      throw new AggregateError(
        [error, cleanupFailure],
        "signed-startup-cleanup-failed",
      );
    }
    dependencies.fallback(
      isRepairRequiredJournalError(error)
        ? "repair-required"
        : "recovery-unavailable",
    );
    return null;
  }
}

function isRepairRequiredJournalError(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    (error as { readonly code?: unknown }).code === "repair-required";
}
