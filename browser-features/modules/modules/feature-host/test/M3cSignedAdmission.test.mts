// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { runTests } from "../../../../chrome/test/utils/test_harness.ts";
import {
  FeaturePackageError,
  signFeaturePackage,
  verifySignedFeaturePackage,
} from "../package/FeaturePackageVerifier.ts";
import type {
  FeaturePackageCompatibility,
  SignedFeaturePackageEnvelope,
} from "../package/types.ts";
import {
  assert,
  assertEquals,
  assertFacadeRejects,
  authorizationFor,
  bytesEqual,
  createSigningAuthority,
  encoder,
  featureRoot,
  hostModule,
  journalFile,
  removeTestRoots,
  signedModule,
  testId,
} from "./M3cSignedExecutionAcceptance.test.mts";
import { currentNormalWindow } from "./WindowPolicyTestUtils.ts";

const { FINDBAR_PLACEMENT_DEFINITION, observeFindbarPlacement } = ChromeUtils
  .importESModule(
    "resource://noraneko/modules/feature-host/FindbarPlacement.sys.mjs",
  ) as typeof import("../FindbarPlacement.sys.mts");

export async function testSignedAdmission(): Promise<void> {
  const win = currentNormalWindow();
  const { featureId, fixtures: { v1, v2 } } = FINDBAR_PLACEMENT_DEFINITION;
  const authority = await createSigningAuthority();
  const auth = authorizationFor(authority, featureId);
  const { hostBuildId, hostSchema, runtimeBuildId } = hostModule
    .m0SignedPolicyBindingForTests();
  const policy = {
    ...auth.policy,
    hostBuildId,
    hostSchema,
    runtimeBuildId,
    allowedCapabilities: [featureId],
  };
  const sign = (
    fixture: typeof v1 | typeof v2,
    releaseSequence: number,
    changes: Partial<FeaturePackageCompatibility> = {},
  ) =>
    signFeaturePackage(
      {
        featureId,
        version: fixture.version,
        releaseSequence,
        compatibility: { ...fixture.compatibility, ...changes },
      },
      fixture.source,
      authority.keyId,
      authority.keyPair.privateKey,
    );

  const bytes = await sign(v2, 2);
  const envelope = JSON.parse(
    new TextDecoder().decode(bytes),
  ) as SignedFeaturePackageEnvelope;
  const signature = envelope.signature;
  const rejected = [
    [
      "invalid-signature",
      encoder.encode(JSON.stringify({
        ...envelope,
        signature: (signature[0] === "A" ? "B" : "A") + signature.slice(1),
      })),
    ],
    [
      "source-digest-mismatch",
      encoder.encode(JSON.stringify({
        ...envelope,
        source: envelope.source.replace("browser-default", "browser-Default"),
      })),
    ],
    ["host-incompatible", await sign(v2, 2, { hostSchema: hostSchema + 1 })],
    ["host-incompatible", await sign(v2, 2, { hostBuildId: "other-core" })],
    [
      "runtime-incompatible",
      await sign(v2, 2, { runtimeBuildIds: ["other-runtime"] }),
    ],
    [
      "capability-denied",
      await sign(v2, 2, { capabilities: [featureId, "hub-pages"] }),
    ],
  ] as const;

  const id = testId();
  const journal = journalFile(id, featureId).path;
  const cache = featureRoot("floorp-signed-package-cache-v1", id, featureId);
  let writes = 0;
  const hooks = {
    afterDurableWriteForTests: () => {
      writes++;
    },
  };
  const count = hostModule.m0PayloadEvaluationsForTests;
  const start = count();
  const values: (string | null)[] = [];
  let host = await signedModule.createSignedFeatureHostForTests(
    id,
    featureId,
    true,
    { ...auth, policy },
    hooks,
  );
  const revision = () => Number(host.diagnostics().revision);
  const stop = observeFindbarPlacement(win, (value) => values.push(value));
  try {
    const original = await sign(v1, 1);
    const first = await host.stage(original);
    assertEquals(
      (await host.install("install", revision(), first.packageSha256)).status,
      "succeeded",
      "v1 installed",
    );
    assertEquals(
      (await host.enable("enable", revision())).status,
      "succeeded",
      "v1 enabled",
    );
    const second = await host.stage(bytes);
    assertEquals(second.sourceSha256, v2.digest, "valid staged v2 source");
    assertEquals(count(), start + 1, "only v1 evaluated");
    assertEquals(JSON.stringify(values), '[null,"top"]', "v1 published");
    const path = PathUtils.join(cache.path, second.packageSha256);
    const active = PathUtils.join(cache.path, first.packageSha256);
    const diagnostics = JSON.stringify(host.diagnostics());
    const saved = await IOUtils.read(journal);
    const entries = async () =>
      (await IOUtils.getChildren(cache.path)).sort().join();
    const files = await entries();
    const metadata = JSON.stringify(host.metadata());
    const before = writes;
    const expectedRevision = revision();
    const txId = "update-v2";
    const update = () =>
      host.update(txId, expectedRevision, second.packageSha256);
    const unchanged = async (label: string, staged: Uint8Array) => {
      assertEquals(count(), start + 1, label + " no evaluation");
      assertEquals(writes, before, label + " no durable write");
      assert(
        bytesEqual(await IOUtils.read(journal), saved),
        label + " unchanged journal",
      );
      assertEquals(await entries(), files, label + " unchanged cache entries");
      assert(
        bytesEqual(await IOUtils.read(active), original),
        label + " unchanged v1",
      );
      assert(
        bytesEqual(await IOUtils.read(path), staged),
        label + " no candidate rewrite",
      );
      assertEquals(
        JSON.stringify(host.diagnostics()),
        diagnostics,
        label + " v1 still active",
      );
      assertEquals(
        JSON.stringify(host.metadata()),
        metadata,
        label + " unchanged catalog",
      );
      assertEquals(
        host.queryOutcome(txId),
        "outcome_unknown_or_expired",
        label + " no transaction",
      );
      assertEquals(
        JSON.stringify(values),
        '[null,"top"]',
        label + " v1 undisturbed",
      );
    };
    // All facade rejections have one public code. Prove each input fails
    // for its intended reason and test the exact same bytes at both gates.
    for (const [code, candidate] of rejected) {
      const reason = await verifySignedFeaturePackage(candidate, policy).then(
        () => null,
        (error: unknown) => error,
      );
      assert(
        reason instanceof FeaturePackageError,
        code + " verifier rejection",
      );
      assertEquals(reason.code, code, "specific verifier control");
      await assertFacadeRejects(host.stage(candidate), "package-unavailable");
      await unchanged("stage " + code, bytes);
      // Only replace this test's staged candidate, never the active v1.
      await IOUtils.write(path, candidate);
      await assertFacadeRejects(update(), "package-unavailable");
      await unchanged("update " + code, candidate);
      await IOUtils.write(path, bytes);
    }
    // A fully compatible, correctly signed envelope with the same source
    // and version still cannot stand in for the exact staged package.
    const other = await sign(v2, 3);
    const valid = await verifySignedFeaturePackage(other, policy);
    assert(
      valid.packageSha256 !== second.packageSha256,
      "distinct package identity",
    );
    assertEquals(
      valid.manifest.sourceSha256,
      second.sourceSha256,
      "same source",
    );
    await IOUtils.write(path, other);
    await assertFacadeRejects(update(), "package-unavailable");
    await unchanged("different valid package", other);
    await IOUtils.write(path, bytes);
    assertEquals(
      (await update()).status,
      "succeeded",
      "exact v2 admitted on retry",
    );
    assertEquals(count(), start + 2, "one v2 evaluation");
    assertEquals(
      JSON.stringify(values),
      '[null,"top",null,"browser-default"]',
      "single v2 publication",
    );

    // Recheck a changed capability grant at enable with identical bytes,
    // digest and key. A cache identity check alone cannot reject this case.
    assertEquals(
      (await host.disable("disable", revision())).status,
      "succeeded",
      "disabled",
    );
    await host.close();
    const disabled = await IOUtils.read(journal);
    const prior = writes;
    host = await signedModule.reopenSignedFeatureHostForTests(
      id,
      featureId,
      true,
      { ...auth, policy: { ...policy, allowedCapabilities: [] } },
      hooks,
    );
    await assertFacadeRejects(
      host.enable("removed-grant", revision()),
      "package-unavailable",
    );
    assertEquals(count(), start + 2, "no evaluation after grant removal");
    assertEquals(writes, prior, "rejection precedes PREPARED");
    assert(bytesEqual(await IOUtils.read(path), bytes), "unchanged v2 bytes");
    assert(bytesEqual(await IOUtils.read(journal), disabled), "still disabled");
    assertEquals(values.at(-1), null, "no stale grant publication");
  } finally {
    stop();
    await host.close();
    await removeTestRoots(id);
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("M3cSignedAdmission.test.mts", [{
    name:
      "UV-21 signed stage, update and enable recheck the candidate before evaluation",
    fn: testSignedAdmission,
  }]);
}
