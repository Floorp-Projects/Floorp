// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals } from "@std/assert";
import {
  signFeaturePackage,
} from "../../browser-features/modules/modules/feature-host/package/FeaturePackageVerifier.ts";
import {
  evaluateOfflineDropsContract,
  loadOfflineDropsContractFixture,
} from "./drops_store_contract.ts";
import type {
  DropsStoreApprovalDecision,
  DropsStoreCatalogEntry,
  DropsStoreChannel,
  OfflineDropsContractFixture,
  OfflineDropsContractResult,
} from "./drops_store_contract.types.ts";

const fixtureRoot = new URL(
  "../fixtures/drops-store-contract/",
  import.meta.url,
);
const validDropId = "test-only-drop-hub-panel-menu-valid";
const revokedDropId = "test-only-drop-hub-panel-menu-revoked";
const validNow = "2026-06-01T00:00:00.000Z";
const validChannel: DropsStoreChannel = "starlight";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function loadFixture(): Promise<OfflineDropsContractFixture> {
  return await loadOfflineDropsContractFixture(fixtureRoot);
}

function cloneFixture(
  fixture: OfflineDropsContractFixture,
): OfflineDropsContractFixture {
  return structuredClone(fixture) as OfflineDropsContractFixture;
}

function entryFor(
  fixture: OfflineDropsContractFixture,
  dropId = validDropId,
): DropsStoreCatalogEntry {
  const entry = fixture.catalog.entries.find((candidate) =>
    candidate.dropId === dropId
  );
  assert(entry, "fixture contains the requested Drop");
  return entry;
}

async function evaluateFixture(
  fixture: OfflineDropsContractFixture,
  approval: DropsStoreApprovalDecision = "pending",
  overrides: {
    readonly now?: string;
    readonly targetChannel?: DropsStoreChannel;
  } = {},
): Promise<OfflineDropsContractResult> {
  return await evaluateOfflineDropsContract(fixture, {
    approval,
    now: overrides.now ?? validNow,
    targetChannel: overrides.targetChannel ?? validChannel,
  });
}

function assertNeverInstalledOrExecuted(
  result: OfflineDropsContractResult,
): void {
  assertEquals(result.installHandoffOccurred, false);
  assertEquals(result.installOccurred, false);
  assertEquals(result.executionOccurred, false);
  assertEquals(
    (globalThis as Record<string, unknown>).__floorpDropsContractExecuted,
    undefined,
  );
}

function assertRejection(
  result: OfflineDropsContractResult,
  code: string,
  stage: "pre-handoff" | "core-verification",
  coreVerificationInvoked: boolean,
): void {
  assertEquals(result.state, "rejected");
  assertEquals(result.rejectionStage, stage);
  assertEquals(result.rejectionCode, code);
  assertEquals(result.coreVerificationInvoked, coreVerificationInvoked);
  assertNeverInstalledOrExecuted(result);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", buffer)),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function replaceArtifactAndDigest(
  fixture: OfflineDropsContractFixture,
  entry: DropsStoreCatalogEntry,
  bytes: Uint8Array,
): Promise<void> {
  fixture.artifacts[entry.artifactFile] = bytes;
  const digest = await sha256Hex(bytes);
  entry.artifactSha256 = digest;
  if (fixture.installRequest.dropId === entry.dropId) {
    fixture.installRequest.artifactSha256 = digest;
  }
}

function invalidSignatureBytes(bytes: Uint8Array): Uint8Array {
  const text = decoder.decode(bytes);
  const signatureLabel = '"signature":"';
  const signatureStart = text.lastIndexOf(signatureLabel) +
    signatureLabel.length;
  assert(signatureStart >= signatureLabel.length, "signature field exists");
  const replacement = text[signatureStart] === "A" ? "B" : "A";
  return encoder.encode(
    text.slice(0, signatureStart) + replacement +
      text.slice(signatureStart + 1),
  );
}

async function unofficiallySignedBytes(
  fixture: OfflineDropsContractFixture,
): Promise<Uint8Array> {
  const entry = entryFor(fixture);
  const envelope = JSON.parse(decoder.decode(
    fixture.artifacts[entry.artifactFile],
  )) as {
    manifest: {
      featureId: string;
      version: string;
      releaseSequence: number;
      compatibility: {
        hostSchema: number;
        hostBuildId: string;
        runtimeBuildIds: string[];
        capabilities: string[];
      };
    };
    source: string;
  };
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, false, [
    "sign",
    "verify",
  ]) as CryptoKeyPair;
  return await signFeaturePackage(
    {
      featureId: envelope.manifest.featureId,
      version: envelope.manifest.version,
      releaseSequence: envelope.manifest.releaseSequence,
      compatibility: envelope.manifest.compatibility,
    },
    envelope.source,
    "test-only-unofficial-signer",
    pair.privateKey,
  );
}

Deno.test("valid signed Drop reaches manual approval pending without install execution or Core handoff", async () => {
  const result = await evaluateFixture(await loadFixture(), "pending");
  assertEquals(result.state, "manual-approval-pending");
  assertEquals(result.approvalStatus, "pending");
  assertEquals(result.rejectionCode, null);
  assertEquals(result.coreVerificationInvoked, false);
  assertEquals(result.coreVerificationHandoffOccurred, false);
  assertNeverInstalledOrExecuted(result);
  assertEquals(result.trustBasis.storeIsOfficialConsulted, false);
  assertEquals(result.browseMetadata?.dropId, validDropId);
  assertEquals(result.browseMetadata?.title, "Test Only Hub Panel Menu Drop");
  assertEquals(result.browseMetadata?.channel, "starlight");
  assertEquals(result.installRequest?.manualApprovalRequired, true);
  assertEquals(result.trace, [
    "fixture-input-validated",
    "catalog-entry-selected",
    "browse-metadata-projected",
    "install-request-created",
    "pre-handoff-gate-passed",
    "manual-approval-pending",
  ]);
});

Deno.test("the self-declared isOfficial catalog value is display metadata rather than a trust input", async () => {
  const fixture = cloneFixture(await loadFixture());
  entryFor(fixture).isOfficial = false;
  const result = await evaluateFixture(fixture, "approve");
  assertEquals(result.state, "verified-not-installed");
  assertEquals(result.browseMetadata?.isOfficial, false);
  assertEquals(result.trustBasis.storeIsOfficialConsulted, false);
  assertEquals(result.trustBasis.signer, "core-policy-and-core-verifier");
  assertEquals(result.coreVerificationInvoked, true);
  assertNeverInstalledOrExecuted(result);
});

Deno.test("user cancel means no Core verification, execution, or install handoff", async () => {
  const result = await evaluateFixture(await loadFixture(), "cancel");
  assertEquals(result.state, "cancelled");
  assertEquals(result.approvalStatus, "cancelled");
  assertEquals(result.coreVerificationInvoked, false);
  assertEquals(result.coreVerificationHandoffOccurred, false);
  assertNeverInstalledOrExecuted(result);
  assertEquals(result.trace.at(-1), "manual-approval-cancelled");
});

Deno.test("approved valid signed Drop is verified by Core but remains uninstalled and unexecuted", async () => {
  const result = await evaluateFixture(await loadFixture(), "approve");
  assertEquals(result.state, "verified-not-installed");
  assertEquals(result.approvalStatus, "approved");
  assertEquals(result.rejectionCode, null);
  assertEquals(result.coreVerificationInvoked, true);
  assertEquals(result.coreVerificationHandoffOccurred, true);
  assertEquals(result.verification?.featureId, "hub-panel-menu");
  assertEquals(result.verification?.keyId, "test-only-official-signer");
  assertNeverInstalledOrExecuted(result);
});

Deno.test("revoked Drop is rejected before Core verification or execution", async () => {
  const fixture = cloneFixture(await loadFixture());
  const revoked = entryFor(fixture, revokedDropId);
  fixture.installRequest = {
    ...fixture.installRequest,
    dropId: revoked.dropId,
    artifactSha256: revoked.artifactSha256,
  };
  const result = await evaluateFixture(fixture, "approve");
  assertRejection(result, "drop-revoked", "pre-handoff", false);
});

Deno.test("expired Drop is rejected before Core verification or execution", async () => {
  const result = await evaluateFixture(await loadFixture(), "approve", {
    now: "2027-01-01T00:00:00.000Z",
  });
  assertRejection(result, "drop-expired", "pre-handoff", false);
});

Deno.test("not-yet-valid Drop is rejected before Core verification or execution", async () => {
  const result = await evaluateFixture(await loadFixture(), "approve", {
    now: "2025-12-31T23:59:59.000Z",
  });
  assertRejection(result, "drop-not-yet-valid", "pre-handoff", false);
});

Deno.test("invalid validity range is rejected before Core verification or execution", async () => {
  const fixture = cloneFixture(await loadFixture());
  const entry = entryFor(fixture);
  entry.validUntil = entry.validFrom;
  const result = await evaluateFixture(fixture, "approve");
  assertRejection(result, "invalid-validity", "pre-handoff", false);
});

Deno.test("invalid signature is rejected by Core verification before execution", async () => {
  const fixture = cloneFixture(await loadFixture());
  const entry = entryFor(fixture);
  await replaceArtifactAndDigest(
    fixture,
    entry,
    invalidSignatureBytes(fixture.artifacts[entry.artifactFile]),
  );
  const result = await evaluateFixture(fixture, "approve");
  assertRejection(result, "invalid-signature", "core-verification", true);
});

Deno.test("tampered artifact digest mismatch is rejected before Core verification or execution", async () => {
  const fixture = cloneFixture(await loadFixture());
  const entry = entryFor(fixture);
  const bytes = fixture.artifacts[entry.artifactFile];
  const mutated = bytes.slice();
  mutated[mutated.length - 3] = mutated[mutated.length - 3] === 65 ? 66 : 65;
  fixture.artifacts[entry.artifactFile] = mutated;
  const result = await evaluateFixture(fixture, "approve");
  assertRejection(result, "artifact-digest-mismatch", "pre-handoff", false);
});

Deno.test("incompatible host is rejected by Core verification before execution", async () => {
  const fixture = cloneFixture(await loadFixture());
  fixture.corePolicy = {
    ...fixture.corePolicy,
    hostBuildId: "test-only-other-host",
  };
  const result = await evaluateFixture(fixture, "approve");
  assertRejection(result, "host-incompatible", "core-verification", true);
});

Deno.test("incompatible runtime is rejected by Core verification before execution", async () => {
  const fixture = cloneFixture(await loadFixture());
  fixture.corePolicy = {
    ...fixture.corePolicy,
    runtimeBuildId: "test-only-other-runtime",
  };
  const result = await evaluateFixture(fixture, "approve");
  assertRejection(result, "runtime-incompatible", "core-verification", true);
});

Deno.test("different channel is rejected before Core verification or execution", async () => {
  const result = await evaluateFixture(await loadFixture(), "approve", {
    targetChannel: "daylight",
  });
  assertRejection(result, "channel-mismatch", "pre-handoff", false);
});

Deno.test("unofficial signer is rejected even when Store metadata claims official status", async () => {
  const fixture = cloneFixture(await loadFixture());
  const entry = entryFor(fixture);
  entry.isOfficial = true;
  entry.signerKeyId = "test-only-unofficial-signer";
  await replaceArtifactAndDigest(
    fixture,
    entry,
    await unofficiallySignedBytes(fixture),
  );
  const result = await evaluateFixture(fixture, "approve");
  assertRejection(result, "untrusted-key", "core-verification", true);
  assertEquals(result.trustBasis.storeIsOfficialConsulted, false);
});

Deno.test("capability outside Core policy is rejected before execution", async () => {
  const fixture = cloneFixture(await loadFixture());
  fixture.corePolicy = {
    ...fixture.corePolicy,
    allowedCapabilities: [],
  };
  const result = await evaluateFixture(fixture, "approve");
  assertRejection(result, "capability-denied", "core-verification", true);
});

Deno.test("old-version rollback is rejected by the Core release sequence floor", async () => {
  const fixture = cloneFixture(await loadFixture());
  const entry = entryFor(fixture);
  fixture.corePolicy = {
    ...fixture.corePolicy,
    minimumReleaseSequence: entry.releaseSequence + 1,
  };
  const result = await evaluateFixture(fixture, "approve");
  assertRejection(result, "sequence-too-low", "core-verification", true);
});
