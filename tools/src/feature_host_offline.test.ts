// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertRejects } from "@std/assert";
import { decodeBase64Url } from "@std/encoding";
import {
  FeaturePackageError,
  verifySignedFeaturePackage,
} from "../../browser-features/modules/modules/feature-host/package/FeaturePackageVerifier.ts";
import { offlinePackages } from "./feature_host_offline_fixture.ts";

Deno.test("offline fixtures distinguish corruption, signer removal, minimum release and rollback floor", async () => {
  const { policy, baseline, update, rejected, withdrawn } =
    await offlinePackages();
  const verify = (bytes: Uint8Array) =>
    verifySignedFeaturePackage(bytes, policy);
  const first = await verify(baseline.bytes);
  const next = await verify(update.bytes);
  assertEquals(first.packageSha256, baseline.hash);
  assertEquals(next.packageSha256, update.hash);
  assertEquals(first.manifest.releaseSequence, policy.minimumReleaseSequence);
  assertEquals(
    next.manifest.releaseSequence,
    first.manifest.releaseSequence + 1,
  );
  assertEquals(first.manifest.sourceSha256, baseline.sourceHash);
  assertEquals(next.manifest.sourceSha256, update.sourceHash);
  assert(first.manifest.sourceSha256 !== next.manifest.sourceSha256);
  assertEquals(Object.keys(rejected).sort(), [
    "invalid-signature",
    "sequence-too-low",
    "untrusted-key",
  ]);
  for (const [code, bytes] of Object.entries(rejected)) {
    const error = await assertRejects(() => verify(bytes), FeaturePackageError);
    assertEquals(error.code, code);
  }
  for (const bytes of [baseline.bytes, update.bytes]) {
    const error = await assertRejects(
      () => verifySignedFeaturePackage(bytes, withdrawn),
      FeaturePackageError,
    );
    assertEquals(error.code, "untrusted-key");
  }
});

Deno.test("distribution signature selects only the exact update and uses a separate key", async () => {
  const { policy, update, manifest, distributionPublicKey } =
    await offlinePackages();
  assert(
    !policy.trustedKeys.some((k) => k.publicKey === distributionPublicKey),
  );
  const { signature, ...selection } = JSON.parse(
    new TextDecoder().decode(manifest),
  );
  assertEquals(selection, {
    featureId: policy.featureId,
    packageSha256: update.hash,
  });
  const key = await crypto.subtle.importKey(
    "raw",
    decodeBase64Url(distributionPublicKey).slice(),
    "Ed25519",
    false,
    ["verify"],
  );
  assert(
    await crypto.subtle.verify(
      "Ed25519",
      key,
      decodeBase64Url(signature).slice(),
      new TextEncoder().encode(
        "floorp-feature-distribution:v1\n" + JSON.stringify(selection),
      ),
    ),
  );
});

Deno.test("offline test bundle contains exact envelopes only and is removed before the next run", async () => {
  const { installOfflineTrialBundle } = await import(
    "./feature_host_offline_fixture.ts"
  );
  const fixture = await offlinePackages();
  const dir = await Deno.makeTempDir();
  const nonce = crypto.randomUUID();
  const root = dir + "/offline-" + nonce;
  const test = dir + "/M3cSignedExecutionAcceptance.test.mjs";
  try {
    await assertRejects(() => installOfflineTrialBundle(dir, nonce, fixture));
    await Deno.writeTextFile(test, "test assembly");
    await assertRejects(() =>
      installOfflineTrialBundle(dir, "../other", fixture)
    );
    {
      await using bundle = await installOfflineTrialBundle(dir, nonce, fixture);
      const files = { baseline: fixture.baseline.bytes, ...fixture.rejected };
      assertEquals(bundle.name, "offline-" + nonce);
      assertEquals(
        (await Array.fromAsync(Deno.readDir(root))).map((f) => f.name).sort(),
        Object.keys(files).map((key) => key + ".json").sort(),
      );
      for (const [key, bytes] of Object.entries(files)) {
        assertEquals(await Deno.readFile(root + "/" + key + ".json"), bytes);
      }
      await assertRejects(
        () => installOfflineTrialBundle(dir, nonce, fixture),
        Deno.errors.AlreadyExists,
      );
      assertEquals(
        await Deno.readFile(root + "/baseline.json"),
        fixture.baseline.bytes,
      );
      assertEquals(
        JSON.stringify(bundle),
        JSON.stringify({ name: "offline-" + nonce }),
      );
    }
    await assertRejects(() => Deno.stat(root), Deno.errors.NotFound);
    assertEquals(await Deno.readTextFile(test), "test assembly");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("catalog pressure uses only pinned sources, with 33 distinct signed selections", async () => {
  assertEquals((await offlinePackages()).catalog, undefined);
  const { catalog, policy, baseline, update } = await offlinePackages({
    catalogLimit: true,
  });
  assert(catalog);
  assertEquals(catalog.length, 33);
  assertEquals(catalog[0], baseline);
  assertEquals(catalog[1], update);
  const identities = new Set<string>();
  for (const [index, candidate] of catalog.entries()) {
    const actual = await verifySignedFeaturePackage(candidate.bytes, policy);
    assertEquals(actual.packageSha256, candidate.hash);
    identities.add(actual.packageSha256);
    assertEquals(
      actual.manifest.releaseSequence,
      policy.minimumReleaseSequence + index,
    );
    assertEquals(
      actual.manifest.sourceSha256,
      index === 0 ? baseline.sourceHash : update.sourceHash,
    );
    assertEquals(actual.manifest.version, index === 0 ? "v1" : "v2");
  }
  assertEquals(identities.size, 33);
});

Deno.test("offline catalog packages each occupy their own disposable resource", async () => {
  const { installOfflineTrialBundle } = await import(
    "./feature_host_offline_fixture.ts"
  );
  const fixture = await offlinePackages({ catalogLimit: true });
  const catalog = fixture.catalog;
  assert(catalog);
  const dir = await Deno.makeTempDir(),
    nonce = crypto.randomUUID(),
    root = dir + "/offline-" + nonce;
  try {
    await Deno.writeTextFile(
      dir + "/M3cSignedExecutionAcceptance.test.mjs",
      "test assembly",
    );
    {
      await using bundle = await installOfflineTrialBundle(dir, nonce, fixture);
      assertEquals(bundle.name, "offline-" + nonce);
      assertEquals((await Array.fromAsync(Deno.readDir(root))).length, 37);
      for (const [i, item] of catalog.entries()) {
        assertEquals(
          await Deno.readFile(root + "/selection-" + i + ".json"),
          item.bytes,
        );
      }
    }
    await assertRejects(() => Deno.stat(root), Deno.errors.NotFound);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
