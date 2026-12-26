// SPDX-License-Identifier: MPL-2.0

import { featureRecovery } from "../FeatureRecovery.sys.mts";
import { featurePackagePolicyFingerprint } from "./FeaturePackagePolicyFingerprint.ts";
import { createHubPanelMenuSignedFallback } from "./AppMenuRegistry.sys.mts";
import type { M0FeatureHost } from "./FeatureHost.sys.mts";
import { evaluateStarlightHubPanelMenuRuntimeGate } from "./FeatureHostRuntimeGate.sys.mts";
import { HUB_PANEL_MENU_FEATURE_ID } from "./HubPanelMenuCommand.ts";
import { M3cSignedJournalStore } from "./M3cSignedJournalStore.sys.mts";
import { openStarlightProfileFeaturePackageCache } from "./package/FeaturePackageCache.sys.mts";
import {
  launchStarlightSignedHubPanelMenu,
  type StarlightSignedFallbackReason,
} from "./StarlightSignedHubPanelMenuStartup.ts";

// The signed product build carries a fixed package envelope here. It is not
// a preference, network response, caller argument, or profile-controlled
// value. The default source tree intentionally carries no production bytes;
// together with the empty trust policy this keeps every Starlight side effect
// disabled until a future release owner explicitly fills both contracts.
const STARLIGHT_HUB_PANEL_MENU_PACKAGE_BASE64 = "";
const MAX_EMBEDDED_PACKAGE_BASE64_LENGTH = 1_400_000;
const base64Pattern = /^[A-Za-z0-9+/]*(?:={0,2})$/;

function embeddedPackageBytes(): Uint8Array {
  const encoded = STARLIGHT_HUB_PANEL_MENU_PACKAGE_BASE64;
  if (encoded.length === 0) return new Uint8Array(0);
  if (
    encoded.length > MAX_EMBEDDED_PACKAGE_BASE64_LENGTH ||
    encoded.length % 4 !== 0 || !base64Pattern.test(encoded)
  ) throw new Error("invalid-envelope");
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

const fallbackOwner = Symbol("starlight-signed-hub-panel-menu");
const fallback = createHubPanelMenuSignedFallback(fallbackOwner);
let startup: Promise<M0FeatureHost> | null = null;
let shutdownDrain: Promise<void> = Promise.resolve();

function syncFailure(reason: StarlightSignedFallbackReason) {
  fallback.sync({
    healthy: false,
    keepStopped: false,
    recoveryUnavailable: reason !== "verification-failed",
    candidateFailure: reason === "verification-failed" ? "rejected" : null,
  });
}

function syncHealthy(): void {
  fallback.sync({
    healthy: true,
    keepStopped: false,
    recoveryUnavailable: false,
    candidateFailure: null,
  });
}

function activationAllowedFor(expectedFingerprint: string): () => boolean {
  return () => {
    const signedBundle = evaluateStarlightHubPanelMenuRuntimeGate(
      featureRecovery.blocked,
    ).signedBundle;
    return signedBundle.eligible === true && signedBundle.policy !== null &&
      featurePackagePolicyFingerprint(signedBundle.policy) ===
        expectedFingerprint;
  };
}

export function startStarlightSignedHubPanelMenu():
  | Promise<M0FeatureHost>
  | null {
  const decision = evaluateStarlightHubPanelMenuRuntimeGate(
    featureRecovery.blocked,
  );
  if (
    decision.signedBundle.eligible !== true ||
    decision.signedBundle.policy === null
  ) return null;
  const activationFingerprint = featurePackagePolicyFingerprint(
    decision.signedBundle.policy,
  );
  const activationAllowed = activationAllowedFor(activationFingerprint);
  if (startup !== null) return startup;
  const previousShutdownDrain = shutdownDrain;
  let openingSettled = false;
  const opening = (async () => {
    let bytes: Uint8Array;
    try {
      bytes = embeddedPackageBytes();
    } catch {
      syncFailure("verification-failed");
      throw new Error("verification-failed");
    }
    await previousShutdownDrain;
    let failureReason: StarlightSignedFallbackReason | null = null;
    const result = await launchStarlightSignedHubPanelMenu({
      decision,
      bundleBytes: bytes,
      dependencies: {
        openCache: () =>
          openStarlightProfileFeaturePackageCache(HUB_PANEL_MENU_FEATURE_ID),
        createJournalStore: (catalog) =>
          new M3cSignedJournalStore(
            "starlight",
            HUB_PANEL_MENU_FEATURE_ID,
            catalog,
            {
              namespaceName: "floorp-starlight-feature-host-v1",
              ownerName: null,
            },
          ),
        openHost: async (input) => {
          const { M0FeatureHost } = ChromeUtils.importESModule(
            "resource://noraneko/modules/feature-host/FeatureHost.sys.mjs",
          ) as typeof import("./FeatureHost.sys.mts");
          return await M0FeatureHost.openStarlightSignedHubPanelMenu({
            activationAllowed: input.activationAllowed,
            onActiveQuarantine: input.onActiveQuarantine,
            rootPath: input.rootPath,
            definitionFingerprint: input.definitionFingerprint,
            identityCatalog: input.identityCatalog,
            packageCache: input.packageCache,
            recordStore: input.recordStore,
            initializeJournal: input.initializeJournal,
          });
        },
        activationAllowed,
        fallback(reason) {
          failureReason = reason;
          syncFailure(reason);
        },
        onShutdown(shutdown) {
          if (startup === opening && openingSettled) startup = null;
          const drain = shutdown.then(
            (report: unknown) => {
              const cleanup = typeof report === "object" && report !== null
                ? report as {
                  readonly errors?: unknown;
                  readonly timedOut?: unknown;
                }
                : null;
              if (
                cleanup === null || !Array.isArray(cleanup.errors) ||
                cleanup.errors.length !== 0 || cleanup.timedOut !== false
              ) throw new Error("signed-cleanup-unproven");
            },
            (error: unknown) => {
              throw error;
            },
          );
          shutdownDrain = drain;
          void drain.catch(() => {});
        },
      },
    });
    if (result === null) {
      throw new Error(failureReason ?? "signed-startup-unavailable");
    }
    const diagnostics = result.host().diagnostics;
    if (
      diagnostics.selectedVersion === result.packageSha256 &&
      diagnostics.desiredEnabled && diagnostics.selectedHealth === "verified"
    ) syncHealthy();
    return result.host();
  })();
  startup = opening;
  void opening.then(
    () => {
      openingSettled = true;
    },
    () => {
      openingSettled = true;
      if (startup === opening) startup = null;
    },
  );
  return opening;
}
