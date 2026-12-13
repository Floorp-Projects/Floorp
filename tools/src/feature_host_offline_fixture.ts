// SPDX-License-Identifier: MPL-2.0

import { encodeBase64Url, encodeHex } from "@std/encoding";
import { signFeaturePackage } from "../../browser-features/modules/modules/feature-host/package/FeaturePackageVerifier.ts";
import { TAB_STRIP_WHEEL_GUARD_DEFINITION } from "../../browser-features/packages/tab-strip-wheel-guard/catalog.ts";

// Only public material leaves this function. Sign the local authored bytes
// for this run, without adding a trust root to the product.
export async function offlinePackages() {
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
