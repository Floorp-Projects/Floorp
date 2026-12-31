// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals } from "@std/assert";
import { signFeaturePackage } from "../../browser-features/modules/modules/feature-host/package/FeaturePackageVerifier.ts";
import {
  createOfflineDropsManualApproval,
  createOfflineDropsMeasurementRecorder,
  loadOfflineDropsContractFixture,
  prepareOfflineDropsApprovalOffer,
  resolveOfflineDropsApprovalOffer,
  validateOfflineDropsFixtureConsistency,
} from "./drops_store_contract.ts";
import type {
  DropsStoreApprovalDecision,
  DropsStoreCatalogEntry,
  DropsStoreChannel,
  DropsStoreManualApproval,
  DropsStoreRequestAction,
  OfflineDropsContractFixture,
  OfflineDropsContractResult,
  OfflineDropsLifecycleState,
  OfflineDropsMeasurementRecorder,
} from "./drops_store_contract.types.ts";

const fixtureRoot = new URL(
  "../fixtures/drops-store-contract/",
  import.meta.url,
);
const validDropId = "test-only-drop-hub-panel-menu";
const revokedDropId = "test-only-drop-hub-panel-menu-drop-revoked";
const validNow = "2026-06-01T00:00:00.000Z";
const validChannel: DropsStoreChannel = "starlight";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface PreparedCase {
  readonly result: OfflineDropsContractResult;
  readonly recorder: OfflineDropsMeasurementRecorder;
  readonly lifecycleState: { state: OfflineDropsLifecycleState };
}

async function loadFixture(): Promise<OfflineDropsContractFixture> {
  return await loadOfflineDropsContractFixture(fixtureRoot);
}

function cloneFixture(
  fixture: OfflineDropsContractFixture,
): OfflineDropsContractFixture {
  return structuredClone(fixture) as OfflineDropsContractFixture;
}

function entryByVersion(
  fixture: OfflineDropsContractFixture,
  version: string,
  dropId = validDropId,
): DropsStoreCatalogEntry {
  const entry = fixture.catalog.entries.find((candidate) =>
    candidate.dropId === dropId && candidate.version === version
  );
  assert(entry, `fixture contains ${dropId} version ${version}`);
  return entry;
}

function setPackageRequest(
  fixture: OfflineDropsContractFixture,
  entry: DropsStoreCatalogEntry,
  action: "install" | "update" = "install",
): void {
  fixture.installRequest = {
    ...fixture.installRequest,
    action,
    dropId: entry.dropId,
    artifactSha256: entry.artifactSha256,
  };
}

function setLifecycleRequest(
  fixture: OfflineDropsContractFixture,
  action: DropsStoreRequestAction,
): void {
  fixture.installRequest = {
    ...fixture.installRequest,
    action,
    artifactSha256: null,
  };
}

async function prepareCase(
  fixture: OfflineDropsContractFixture,
  options: {
    readonly now?: string;
    readonly targetChannel?: DropsStoreChannel;
    readonly lifecycleState?: OfflineDropsLifecycleState;
  } = {},
): Promise<PreparedCase> {
  const recorder = createOfflineDropsMeasurementRecorder();
  const lifecycleState = {
    state: options.lifecycleState ??
      "not-installed" as OfflineDropsLifecycleState,
  };
  const result = await prepareOfflineDropsApprovalOffer(fixture, {
    now: options.now ?? validNow,
    targetChannel: options.targetChannel ?? validChannel,
    lifecycleState,
    recorder,
    hooks: recorder.hooks,
  });
  return { result, recorder, lifecycleState };
}

function assertMeasuredNoForbiddenEffects(
  result: OfflineDropsContractResult,
  recorder: OfflineDropsMeasurementRecorder,
): void {
  assertEquals(result.measurements.executionCanaryObserved, false);
  assertEquals(
    (globalThis as Record<string, unknown>).__floorpDropsContractExecuted,
    undefined,
  );
  for (const [name, count] of Object.entries(recorder.forbiddenHookCalls)) {
    assertEquals(count, 0, `forbidden ${name} hook was called`);
    assertEquals(
      result.measurements.forbiddenHookCalls[
        name as keyof typeof result.measurements.forbiddenHookCalls
      ],
      0,
      `measured ${name} hook count changed`,
    );
  }
}

function assertRejection(
  result: OfflineDropsContractResult,
  code: string,
  stage: OfflineDropsContractResult["rejectionStage"],
): void {
  assertEquals(result.state, "rejected");
  assertEquals(result.rejectionStage, stage);
  assertEquals(result.rejectionCode, code);
}

function exactApproval(
  preparation: OfflineDropsContractResult,
  decision: DropsStoreApprovalDecision,
): DropsStoreManualApproval {
  assert(preparation.approvalOffer, "preparation contains a verified offer");
  return createOfflineDropsManualApproval(
    preparation.approvalOffer,
    decision,
  );
}

function resolveCase(
  preparation: OfflineDropsContractResult,
  approval: unknown,
  recorder: OfflineDropsMeasurementRecorder,
  now = validNow,
): OfflineDropsContractResult {
  return resolveOfflineDropsApprovalOffer(preparation, approval, {
    now,
    recorder,
    hooks: recorder.hooks,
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
  entry: DropsStoreCatalogEntry,
): Promise<Uint8Array> {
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

async function assertConsistencyRejects(
  fixture: OfflineDropsContractFixture,
  code: string,
): Promise<void> {
  let caught: unknown;
  try {
    await validateOfflineDropsFixtureConsistency(fixture);
  } catch (error) {
    caught = error;
  }
  assert(caught instanceof Error, "expected consistency validation error");
  assertEquals((caught as { readonly code?: string }).code, code);
}

Deno.test("positive verified approval offer reaches manual approval pending with measured non-execution", async () => {
  const { result, recorder } = await prepareCase(await loadFixture());
  assertEquals(result.state, "manual-approval-pending");
  assertEquals(result.approvalStatus, "pending");
  assertEquals(result.rejectionCode, null);
  assertEquals(result.measurements.coreVerificationInvocations, 1);
  assertEquals(recorder.coreVerificationInvocations, 1);
  assertMeasuredNoForbiddenEffects(result, recorder);
  assertEquals(result.browseMetadata?.version, "v1.1");
  assertEquals(
    result.approvalOffer?.artifactSha256,
    result.installRequest?.artifactSha256,
  );
  assertEquals(result.approvalOffer?.signerKeyId, "test-only-official-signer");
  assertEquals(result.approvalOffer?.channel, "starlight");
  assertEquals(result.approvalOffer?.revocationVerdict, "not-revoked");
  assertEquals(
    result.approvalOffer?.executabilityVerdict,
    "not-assessed-offline-no-execution",
  );
  assert(
    result.trace.indexOf("offline-core-decision-started") <
      result.trace.indexOf("manual-approval-pending"),
    "offline Core decision precedes the approval prompt",
  );
});

Deno.test("approval of the exact verified offer returns verified-not-installed without measured handoff", async () => {
  const prepared = await prepareCase(await loadFixture());
  const resolution = resolveCase(
    prepared.result,
    exactApproval(prepared.result, "approve"),
    prepared.recorder,
  );
  assertEquals(resolution.state, "verified-not-installed");
  assertEquals(resolution.approvalStatus, "approved");
  assertEquals(resolution.rejectionCode, null);
  assertMeasuredNoForbiddenEffects(resolution, prepared.recorder);
});

Deno.test("cancellation of the exact verified offer causes no mutation handoff or execution", async () => {
  const prepared = await prepareCase(await loadFixture());
  const resolution = resolveCase(
    prepared.result,
    exactApproval(prepared.result, "cancel"),
    prepared.recorder,
  );
  assertEquals(resolution.state, "cancelled");
  assertEquals(resolution.approvalStatus, "cancelled");
  assertEquals(prepared.lifecycleState.state, "not-installed");
  assertMeasuredNoForbiddenEffects(resolution, prepared.recorder);
});

Deno.test("isOfficial false does not affect trust when signature and Core policy are valid", async () => {
  const fixture = cloneFixture(await loadFixture());
  entryByVersion(fixture, "v1.1").isOfficial = false;
  const prepared = await prepareCase(fixture);
  assertEquals(prepared.result.state, "manual-approval-pending");
  assertEquals(prepared.result.browseMetadata?.isOfficial, false);
  assertEquals(prepared.result.trustBasis.storeIsOfficialConsulted, false);
  const resolution = resolveCase(
    prepared.result,
    exactApproval(prepared.result, "approve"),
    prepared.recorder,
  );
  assertEquals(resolution.state, "verified-not-installed");
});

Deno.test("effective artifact-scope revocation rejects only the exact older artifact in the offline Core decision", async () => {
  const fixture = cloneFixture(await loadFixture());
  setPackageRequest(fixture, entryByVersion(fixture, "v1.0"));
  const revoked = await prepareCase(fixture);
  assertRejection(revoked.result, "artifact-revoked", "core-verification");
  assertEquals(revoked.result.measurements.coreVerificationInvocations, 1);

  setPackageRequest(fixture, entryByVersion(fixture, "v1.1"));
  const newer = await prepareCase(fixture);
  assertEquals(newer.result.state, "manual-approval-pending");
});

Deno.test("drop-scope revocation rejects every version of the revoked drop in the offline Core decision", async () => {
  for (const version of ["v1.0", "v1.1"]) {
    const fixture = cloneFixture(await loadFixture());
    setPackageRequest(
      fixture,
      entryByVersion(fixture, version, revokedDropId),
    );
    const prepared = await prepareCase(fixture);
    assertRejection(prepared.result, "drop-revoked", "core-verification");
    assertEquals(prepared.result.measurements.coreVerificationInvocations, 1);
  }
});

Deno.test("future-effective revocation does not reject before its effective time but rejects at that time", async () => {
  const before = await prepareCase(await loadFixture(), {
    now: "2026-06-30T23:59:59.999Z",
  });
  assertEquals(before.result.state, "manual-approval-pending");
  const effective = await prepareCase(await loadFixture(), {
    now: "2026-07-01T00:00:00.000Z",
  });
  assertRejection(effective.result, "artifact-revoked", "core-verification");
  assertEquals(effective.result.measurements.coreVerificationInvocations, 1);
});

Deno.test("expired Drop is finally rejected in the offline Core decision", async () => {
  const prepared = await prepareCase(await loadFixture(), {
    now: "2027-01-01T00:00:00.000Z",
  });
  assertRejection(prepared.result, "drop-expired", "core-verification");
  assertEquals(prepared.result.measurements.coreVerificationInvocations, 1);
});

Deno.test("not-yet-valid Drop is finally rejected in the offline Core decision", async () => {
  const prepared = await prepareCase(await loadFixture(), {
    now: "2025-12-31T23:59:59.999Z",
  });
  assertRejection(prepared.result, "drop-not-yet-valid", "core-verification");
  assertEquals(prepared.result.measurements.coreVerificationInvocations, 1);
});

Deno.test("invalid Core validity range is rejected fail-closed", async () => {
  const fixture = cloneFixture(await loadFixture());
  const evidence = fixture.coreDecisionPolicy.artifacts.find((candidate) =>
    candidate.artifactSha256 === entryByVersion(fixture, "v1.1").artifactSha256
  );
  assert(evidence, "fixture contains Core validity evidence");
  evidence.validUntil = evidence.validFrom;
  const prepared = await prepareCase(fixture);
  assertRejection(prepared.result, "invalid-validity", "fixture-validation");
});

Deno.test("invalid signature is rejected by measured Core package verification", async () => {
  const fixture = cloneFixture(await loadFixture());
  const entry = entryByVersion(fixture, "v1.1");
  fixture.artifacts[entry.artifactFile] = invalidSignatureBytes(
    fixture.artifacts[entry.artifactFile],
  );
  const prepared = await prepareCase(fixture);
  assertRejection(prepared.result, "invalid-signature", "core-verification");
  assertEquals(prepared.result.measurements.coreVerificationInvocations, 1);
});

Deno.test("whole-package digest mismatch is rejected by the offline Core install decision", async () => {
  const fixture = cloneFixture(await loadFixture());
  const newer = entryByVersion(fixture, "v1.1");
  const older = entryByVersion(fixture, "v1.0");
  fixture.artifacts[newer.artifactFile] = fixture.artifacts[older.artifactFile];
  const prepared = await prepareCase(fixture);
  assertRejection(
    prepared.result,
    "artifact-digest-mismatch",
    "core-verification",
  );
  assertEquals(prepared.result.measurements.coreVerificationInvocations, 1);
});

Deno.test("incompatible host is rejected by Core package verification", async () => {
  const fixture = cloneFixture(await loadFixture());
  fixture.corePolicy = {
    ...fixture.corePolicy,
    hostBuildId: "test-only-other-host",
  };
  const prepared = await prepareCase(fixture);
  assertRejection(prepared.result, "host-incompatible", "core-verification");
  assertEquals(prepared.result.measurements.coreVerificationInvocations, 1);
});

Deno.test("incompatible runtime is rejected by Core package verification", async () => {
  const fixture = cloneFixture(await loadFixture());
  fixture.corePolicy = {
    ...fixture.corePolicy,
    runtimeBuildId: "test-only-other-runtime",
  };
  const prepared = await prepareCase(fixture);
  assertRejection(prepared.result, "runtime-incompatible", "core-verification");
  assertEquals(prepared.result.measurements.coreVerificationInvocations, 1);
});

Deno.test("wrong channel is finally rejected in the offline Core decision", async () => {
  const prepared = await prepareCase(await loadFixture(), {
    targetChannel: "daylight",
  });
  assertRejection(prepared.result, "channel-mismatch", "core-verification");
  assertEquals(prepared.result.measurements.coreVerificationInvocations, 1);
  assertEquals(
    prepared.result.trustBasis.channel,
    "offline-harness-core-decision-boundary-test-only",
  );
});

Deno.test("unofficial signer is rejected even when Store metadata claims official status", async () => {
  const fixture = cloneFixture(await loadFixture());
  const entry = entryByVersion(fixture, "v1.1");
  entry.isOfficial = true;
  fixture.artifacts[entry.artifactFile] = await unofficiallySignedBytes(
    fixture,
    entry,
  );
  const prepared = await prepareCase(fixture);
  assertRejection(prepared.result, "untrusted-key", "core-verification");
  assertEquals(prepared.result.trustBasis.storeIsOfficialConsulted, false);
});

Deno.test("capability outside Core policy is rejected before execution", async () => {
  const fixture = cloneFixture(await loadFixture());
  fixture.corePolicy = {
    ...fixture.corePolicy,
    allowedCapabilities: [],
  };
  const prepared = await prepareCase(fixture);
  assertRejection(prepared.result, "capability-denied", "core-verification");
});

Deno.test("old-version rollback is rejected by the Core release sequence floor before revocation is reached", async () => {
  const fixture = cloneFixture(await loadFixture());
  setPackageRequest(fixture, entryByVersion(fixture, "v1.0"), "update");
  fixture.corePolicy = {
    ...fixture.corePolicy,
    minimumReleaseSequence: 8,
  };
  const prepared = await prepareCase(fixture, {
    lifecycleState: "installed-enabled",
  });
  assertRejection(prepared.result, "sequence-too-low", "core-verification");
});

Deno.test("catalog display metadata mismatches with the verified signed manifest are rejected", async () => {
  const cases: readonly {
    readonly name: string;
    readonly mutate: (entry: DropsStoreCatalogEntry) => void;
  }[] = [
    {
      name: "featureId",
      mutate: (entry) => {
        entry.featureId = "test-only-other-feature";
      },
    },
    {
      name: "version",
      mutate: (entry) => {
        entry.version = "v9.9";
      },
    },
    {
      name: "releaseSequence",
      mutate: (entry) => {
        entry.releaseSequence = 999;
      },
    },
    {
      name: "capabilities",
      mutate: (entry) => {
        entry.capabilities = ["other-capability"];
      },
    },
    {
      name: "signer",
      mutate: (entry) => {
        entry.signerKeyId = "test-only-other-signer";
      },
    },
  ];
  for (const testCase of cases) {
    const fixture = cloneFixture(await loadFixture());
    testCase.mutate(entryByVersion(fixture, "v1.1"));
    const prepared = await prepareCase(fixture);
    assertRejection(
      prepared.result,
      "catalog-manifest-mismatch",
      "core-verification",
    );
    assertEquals(
      prepared.result.measurements.coreVerificationInvocations,
      1,
      `${testCase.name} mismatch still invoked measured Core verification`,
    );
  }
});

Deno.test("missing approval is rejected fail-closed", async () => {
  const prepared = await prepareCase(await loadFixture());
  const resolution = resolveCase(prepared.result, undefined, prepared.recorder);
  assertRejection(resolution, "approval-missing", "approval-validation");
  assertMeasuredNoForbiddenEffects(resolution, prepared.recorder);
});

Deno.test("unknown approval value is rejected fail-closed", async () => {
  const prepared = await prepareCase(await loadFixture());
  const resolution = resolveCase(prepared.result, "yes", prepared.recorder);
  assertRejection(resolution, "approval-invalid", "approval-validation");
});

Deno.test("wrong-case approval decision is rejected fail-closed", async () => {
  const prepared = await prepareCase(await loadFixture());
  const approval = {
    ...exactApproval(prepared.result, "approve"),
    decision: "Approve",
  };
  const resolution = resolveCase(prepared.result, approval, prepared.recorder);
  assertRejection(
    resolution,
    "approval-invalid-decision",
    "approval-validation",
  );
});

Deno.test("mismatched approval binding fields are rejected fail-closed", async () => {
  const prepared = await prepareCase(await loadFixture());
  const approval = exactApproval(prepared.result, "approve");
  const mismatches = [
    ["requestId", "test-only-other-request"],
    ["artifactSha256", "0".repeat(64)],
    ["manifestFingerprint", "1".repeat(64)],
    ["offerId", "test-only-other-offer"],
    ["expiresAt", "2026-06-01T00:04:00.000Z"],
  ] as const;
  for (const [key, value] of mismatches) {
    const mismatched = {
      ...approval,
      [key]: value,
    } as DropsStoreManualApproval;
    const resolution = resolveCase(
      prepared.result,
      mismatched,
      prepared.recorder,
    );
    assertRejection(
      resolution,
      "approval-binding-mismatch",
      "approval-validation",
    );
  }
});

Deno.test("expired approval is rejected fail-closed", async () => {
  const prepared = await prepareCase(await loadFixture());
  const approval = exactApproval(prepared.result, "approve");
  const resolution = resolveCase(
    prepared.result,
    approval,
    prepared.recorder,
    approval.expiresAt,
  );
  assertRejection(resolution, "approval-expired", "approval-validation");
});

Deno.test("duplicate artifact identity in catalog data is rejected", async () => {
  const fixture = cloneFixture(await loadFixture());
  const newer = entryByVersion(fixture, "v1.1");
  fixture.catalog.entries.push({ ...newer });
  const prepared = await prepareCase(fixture);
  assertRejection(
    prepared.result,
    "duplicate-catalog-artifact",
    "fixture-validation",
  );
});

Deno.test("duplicate artifact file in catalog data is rejected", async () => {
  const fixture = cloneFixture(await loadFixture());
  const newer = entryByVersion(fixture, "v1.1");
  fixture.catalog.entries.push({
    ...newer,
    artifactSha256: "0".repeat(64),
  });
  const prepared = await prepareCase(fixture);
  assertRejection(
    prepared.result,
    "duplicate-catalog-artifact-file",
    "fixture-validation",
  );
});

Deno.test("duplicate drop version and release sequence identity in catalog data is rejected", async () => {
  const fixture = cloneFixture(await loadFixture());
  const newer = entryByVersion(fixture, "v1.1");
  fixture.catalog.entries.push({
    ...newer,
    artifactFile: "duplicate-v1_1-feature-package.json.txt",
    artifactSha256: "0".repeat(64),
  });
  const prepared = await prepareCase(fixture);
  assertRejection(
    prepared.result,
    "duplicate-catalog-version",
    "fixture-validation",
  );
});

Deno.test("same drop multi-version catalog selects the exact newer artifact by drop and artifact hash", async () => {
  const fixture = cloneFixture(await loadFixture());
  setPackageRequest(fixture, entryByVersion(fixture, "v1.1"), "update");
  const prepared = await prepareCase(fixture, {
    lifecycleState: "installed-enabled",
  });
  assertEquals(prepared.result.state, "manual-approval-pending");
  assertEquals(prepared.result.approvalOffer?.version, "v1.1");
  assertEquals(
    prepared.result.approvalOffer?.artifactSha256,
    entryByVersion(fixture, "v1.1").artifactSha256,
  );
  assert(
    prepared.result.approvalOffer?.artifactSha256 !==
      entryByVersion(fixture, "v1.0").artifactSha256,
    "older artifact identity was not selected",
  );
});

Deno.test("approved exact update offer returns verified-not-updated without lifecycle handoff", async () => {
  const fixture = cloneFixture(await loadFixture());
  setPackageRequest(fixture, entryByVersion(fixture, "v1.1"), "update");
  fixture.corePolicy = {
    ...fixture.corePolicy,
    minimumReleaseSequence: 8,
  };
  const prepared = await prepareCase(fixture, {
    lifecycleState: "installed-enabled",
  });
  assertEquals(prepared.result.state, "manual-approval-pending");
  const resolution = resolveCase(
    prepared.result,
    exactApproval(prepared.result, "approve"),
    prepared.recorder,
  );
  assertEquals(resolution.state, "verified-not-updated");
  assertEquals(prepared.lifecycleState.state, "installed-enabled");
  assertMeasuredNoForbiddenEffects(resolution, prepared.recorder);
});

Deno.test("cancelled update causes no lifecycle state mutation handoff or execution", async () => {
  const fixture = cloneFixture(await loadFixture());
  setPackageRequest(fixture, entryByVersion(fixture, "v1.1"), "update");
  fixture.corePolicy = {
    ...fixture.corePolicy,
    minimumReleaseSequence: 8,
  };
  const prepared = await prepareCase(fixture, {
    lifecycleState: "installed-enabled",
  });
  const resolution = resolveCase(
    prepared.result,
    exactApproval(prepared.result, "cancel"),
    prepared.recorder,
  );
  assertEquals(resolution.state, "cancelled");
  assertEquals(prepared.lifecycleState.state, "installed-enabled");
  assertMeasuredNoForbiddenEffects(resolution, prepared.recorder);
});

async function assertLifecycleBoundary(
  action: DropsStoreRequestAction,
  initialState: OfflineDropsLifecycleState,
  expectedNextState: OfflineDropsLifecycleState,
): Promise<void> {
  const fixture = cloneFixture(await loadFixture());
  setLifecycleRequest(fixture, action);
  const prepared = await prepareCase(fixture, { lifecycleState: initialState });
  assertEquals(prepared.result.state, "lifecycle-transition-validated");
  assertEquals(prepared.result.lifecycleTransition?.action, action);
  assertEquals(prepared.result.lifecycleTransition?.fromState, initialState);
  assertEquals(prepared.result.lifecycleTransition?.toState, expectedNextState);
  assertEquals(prepared.result.measurements.coreVerificationInvocations, 0);
  assertEquals(prepared.lifecycleState.state, initialState);
  assertMeasuredNoForbiddenEffects(prepared.result, prepared.recorder);
}

Deno.test("disable boundary validates offline transition without handoff or mutation", async () => {
  await assertLifecycleBoundary(
    "disable",
    "installed-enabled",
    "installed-disabled",
  );
});

Deno.test("delete boundary validates offline transition without handoff or mutation", async () => {
  await assertLifecycleBoundary("delete", "installed-disabled", "deleted");
});

Deno.test("restore boundary validates offline transition without handoff or mutation", async () => {
  await assertLifecycleBoundary("restore", "deleted", "installed-disabled");
});

Deno.test("enable boundary validates offline transition without handoff or mutation", async () => {
  await assertLifecycleBoundary(
    "enable",
    "installed-disabled",
    "installed-enabled",
  );
});

Deno.test("invalid lifecycle transition is rejected without handoff or mutation", async () => {
  const fixture = cloneFixture(await loadFixture());
  setLifecycleRequest(fixture, "disable");
  const prepared = await prepareCase(fixture, { lifecycleState: "deleted" });
  assertRejection(
    prepared.result,
    "invalid-lifecycle-transition",
    "store-request",
  );
  assertEquals(prepared.lifecycleState.state, "deleted");
  assertMeasuredNoForbiddenEffects(prepared.result, prepared.recorder);
});

Deno.test("noncanonical but Date.parse-accepted date input is rejected", async () => {
  for (
    const now of [
      "2026-06-01T00:00:00Z",
      "2026-06-01T02:00:00.000+02:00",
    ]
  ) {
    const prepared = await prepareCase(await loadFixture(), { now });
    assertRejection(prepared.result, "invalid-date", "fixture-validation");
  }
});

Deno.test("fixture manifest artifact names must match catalog artifact files", async () => {
  const fixture = cloneFixture(await loadFixture());
  fixture.manifest.artifacts = [];
  await assertConsistencyRejects(fixture, "inconsistent-fixture");
});

Deno.test("official signer fixture must match the Core trusted test key", async () => {
  const fixture = cloneFixture(await loadFixture());
  fixture.officialSigner = {
    ...fixture.officialSigner,
    publicKey: "A".repeat(43),
  };
  await assertConsistencyRejects(fixture, "inconsistent-fixture");
});

Deno.test("standalone source fixture must match embedded signed source and digest", async () => {
  const fixture = cloneFixture(await loadFixture());
  const entry = entryByVersion(fixture, "v1.1");
  fixture.sources[entry.sourceFile] = encoder.encode(
    "different test-only source\n",
  );
  await assertConsistencyRejects(fixture, "inconsistent-fixture");
});

Deno.test("Core policy fixture file is explicitly test-only around the verifier policy", async () => {
  const raw = JSON.parse(
    await Deno.readTextFile(new URL("core-policy.json", fixtureRoot)),
  ) as {
    readonly testOnly?: boolean;
    readonly policy?: { readonly featureId?: string };
  };
  assertEquals(raw.testOnly, true);
  assertEquals(typeof raw.policy?.featureId, "string");
});

Deno.test("fixture digest helper remains consistent with catalog artifact identity", async () => {
  const fixture = await loadFixture();
  const entry = entryByVersion(fixture, "v1.1");
  assertEquals(
    await sha256Hex(fixture.artifacts[entry.artifactFile]),
    entry.artifactSha256,
  );
});
