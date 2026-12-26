// SPDX-License-Identifier: MPL-2.0

import { M0ProviderInfrastructureFailure } from "./M0ProviderFailure.ts";
import type { M0PackageProvider } from "./M0FeatureHostAdapters.types.ts";
import type { M3cIdentityCatalog } from "./M3cSignedJournal.ts";
import { classifyM3cProviderFailure } from "./M3cProviderTaxonomy.ts";
import { FeaturePackageError } from "./package/FeaturePackageVerifier.ts";
import { FeaturePackageCacheError } from "./package/FeaturePackageCache.ts";
import type {
  FeaturePackageCache,
  FeaturePackagePolicy,
  VerifiedFeaturePackage,
} from "./package/types.ts";

export class SignedFeaturePackageCandidateUnavailable extends Error {
  constructor(code = "package-unavailable") {
    super(code);
    this.name = "SignedFeaturePackageCandidateUnavailable";
  }
}

export interface SignedFeaturePackageProviderHooks {
  readonly capabilitiesAllowed: (
    featureId: string,
    capabilities: readonly string[],
  ) => boolean;
  readonly validateVerified?: (verified: VerifiedFeaturePackage) => void;
  readonly checkVersionData?: (
    version: string,
    sourceSha256: string,
  ) => Promise<void>;
}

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
    ? new SignedFeaturePackageCandidateUnavailable("package-unavailable")
    : new M0ProviderInfrastructureFailure(result.reason);
}

// Shared signed-package read core. The provider never trusts a digest or
// catalog row by itself: every load re-reads cache bytes and verifies the
// complete signed envelope against the Core-owned policy before returning
// only the verified source and compatibility tuple to M0.
export class SignedFeaturePackageProvider implements M0PackageProvider {
  readonly checkCurrentData?: (version: string) => Promise<void>;
  readonly #cache: FeaturePackageCache;
  readonly #policy: FeaturePackagePolicy;
  readonly #catalog: M3cIdentityCatalog;
  readonly #featureId: string;
  readonly #capabilitiesAllowed: (
    featureId: string,
    capabilities: readonly string[],
  ) => boolean;
  readonly #validateVerified?: (verified: VerifiedFeaturePackage) => void;

  constructor(
    cache: FeaturePackageCache,
    policy: FeaturePackagePolicy,
    catalog: M3cIdentityCatalog,
    featureId: string,
    hooks: SignedFeaturePackageProviderHooks,
  ) {
    this.#cache = cache;
    this.#policy = policy;
    this.#catalog = catalog;
    this.#featureId = featureId;
    this.#capabilitiesAllowed = hooks.capabilitiesAllowed;
    this.#validateVerified = hooks.validateVerified;
    if (hooks.checkVersionData) {
      const checkVersionData = hooks.checkVersionData;
      this.checkCurrentData = (version) => {
        const metadata = this.#catalog.get(version);
        if (!metadata || metadata.packageSha256 !== version) {
          throw new SignedFeaturePackageCandidateUnavailable(
            "package-unavailable",
          );
        }
        return checkVersionData(version, metadata.sourceSha256);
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
    ) throw new SignedFeaturePackageCandidateUnavailable("package-unavailable");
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
      !this.#capabilitiesAllowed(
        this.#featureId,
        verified.manifest.compatibility.capabilities,
      )
    ) throw new SignedFeaturePackageCandidateUnavailable("package-unavailable");
    this.#validateVerified?.(verified);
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
