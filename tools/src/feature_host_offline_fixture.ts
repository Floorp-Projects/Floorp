// SPDX-License-Identifier: MPL-2.0

import { encodeBase64Url, encodeHex } from "@std/encoding";
import { join } from "@std/path";
import { signFeaturePackage } from "../../browser-features/modules/modules/feature-host/package/FeaturePackageVerifier.ts";
import { TAB_STRIP_WHEEL_GUARD_DEFINITION } from "../../browser-features/packages/tab-strip-wheel-guard/catalog.ts";

// Only public material leaves this function. Sign the local authored bytes
// for this run, without adding a trust root to the product.
export async function offlinePackages({ catalogLimit = false } = {}) {
  const { featureId, fixtures: { v1, v2 } } = TAB_STRIP_WHEEL_GUARD_DEFINITION;
  const generate = () =>
    crypto.subtle.generateKey(
      "Ed25519",
      false,
      ["sign", "verify"],
    ) as Promise<CryptoKeyPair>;
  const [current, old, distribution, replacement] = await Promise.all([
    generate(),
    generate(),
    generate(),
    generate(),
  ]);
  const publicKey = async (key: CryptoKeyPair) =>
    encodeBase64Url(await crypto.subtle.exportKey("raw", key.publicKey));
  const policy = {
    featureId,
    hostSchema: v1.compatibility.hostSchema,
    hostBuildId: v1.compatibility.hostBuildId,
    runtimeBuildId: v1.compatibility.runtimeBuildIds[0],
    allowedCapabilities: v1.compatibility.capabilities,
    minimumReleaseSequence: 2,
    trustedKeys: [{ keyId: "current", publicKey: await publicKey(current) }],
  };
  const sign = async (
    fixture: typeof v1 | typeof v2,
    releaseSequence: number,
    retired = false,
  ) => {
    const bytes = await signFeaturePackage(
      {
        featureId,
        version: fixture.version,
        compatibility: fixture.compatibility,
        releaseSequence,
      },
      fixture.source,
      retired ? "retired" : "current",
      (retired ? old : current).privateKey,
    );
    const hash = encodeHex(
      await crypto.subtle.digest("SHA-256", bytes.slice()),
    );
    return { bytes, hash, sourceHash: fixture.digest };
  };
  const baseline = await sign(v1, 2);
  const update = await sign(v2, 3);
  // Keep the versions and sources pinned. Only the monotonic release
  // number and corresponding signatures distinguish later selections.
  const catalog = catalogLimit ? [baseline, update] : undefined;
  if (catalog) {
    for (let release = 4; release <= 34; release++) {
      catalog.push(await sign(v2, release));
    }
  }
  const encoder = new TextEncoder();
  const broken = JSON.parse(new TextDecoder().decode(baseline.bytes));
  broken.signature = (broken.signature.startsWith("A") ? "B" : "A") +
    broken.signature.slice(1);
  const selection = { featureId, packageSha256: update.hash };
  const signature = encodeBase64Url(
    await crypto.subtle.sign(
      "Ed25519",
      distribution.privateKey,
      encoder.encode(
        "floorp-feature-distribution:v1\n" + JSON.stringify(selection),
      ),
    ),
  );
  return {
    baseline,
    update,
    catalog,
    policy,
    rejected: {
      "invalid-signature": encoder.encode(JSON.stringify(broken)),
      "untrusted-key": (await sign(v1, 2, true)).bytes,
      "sequence-too-low": (await sign(v1, 1)).bytes,
    },
    withdrawn: {
      ...policy,
      trustedKeys: [{ keyId: "next", publicKey: await publicKey(replacement) }],
    },
    manifest: encoder.encode(JSON.stringify({ ...selection, signature })),
    distributionPublicKey: await publicKey(distribution),
  };
}

// Test assemblies expose this directory as resource://noraneko/modules/feature-host/test/.
// Only data files are added, with per-run names and no changes to manifests,
// process permissions or the browser's trust policy.
export async function installOfflineTrialBundle(
  directory: string,
  nonce: string,
  fixture: Awaited<ReturnType<typeof offlinePackages>>,
) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(nonce)) {
    throw new Error("invalid trial id");
  }
  const marker = join(directory, "M3cSignedExecutionAcceptance.test.mjs");
  if (!(await Deno.lstat(marker)).isFile) {
    throw new Error("missing test module");
  }
  const name = "offline-" + nonce;
  const root = join(directory, name);
  await Deno.mkdir(root, { mode: 0o700 });
  const dispose = () => Deno.remove(root, { recursive: true });
  try {
    const files = {
      baseline: fixture.baseline.bytes,
      "invalid-signature": fixture.rejected["invalid-signature"],
      "untrusted-key": fixture.rejected["untrusted-key"],
      "sequence-too-low": fixture.rejected["sequence-too-low"],
      ...Object.fromEntries(
        (fixture.catalog ?? []).map((
          { bytes },
          i,
        ) => ["selection-" + i, bytes]),
      ),
    };
    for (const [label, bytes] of Object.entries(files)) {
      await Deno.writeFile(join(root, label + ".json"), bytes, {
        createNew: true,
        mode: 0o600,
      });
    }
    return { name, [Symbol.asyncDispose]: dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
