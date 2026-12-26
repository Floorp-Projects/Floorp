// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  featurePackagePolicyFingerprint,
  replaceOnce,
  starlightEmbeddedPackageReplacement,
  starlightTrustPoliciesReplacement,
} from "./starlight_production_host_acceptance.ts";

const policy = {
  featureId: "hub-panel-menu",
  hostSchema: 2,
  hostBuildId: "m0-schema-2",
  runtimeBuildId: "20261216170733",
  allowedCapabilities: ["app-menu"],
  minimumReleaseSequence: 1,
  trustedKeys: [{
    keyId: "starlight-production-acceptance",
    publicKey: "cHVibGljLWtleQ",
  }],
};

Deno.test("production fixture patch replaces exactly one embedded trust list", () => {
  const source =
    "before const STARLIGHT_TRUST_POLICIES = Object.freeze([]); after";
  const replacement = starlightTrustPoliciesReplacement(policy);
  const patched = replaceOnce(
    source,
    "const STARLIGHT_TRUST_POLICIES = Object.freeze([]);",
    replacement,
    "trust policies",
  );
  assertEquals(patched, `before ${replacement} after`);
  assert(patched.includes('"featureId":"hub-panel-menu"'));
  assert(patched.includes('"runtimeBuildId":"20261216170733"'));
  assertThrows(
    () => replaceOnce("missing", "needle", "replacement", "needle"),
    Error,
    "missing",
  );
  assertThrows(
    () => replaceOnce("needle needle", "needle", "replacement", "needle"),
    Error,
    "ambiguous",
  );
});

Deno.test("policy fingerprints are canonical for array order", () => {
  const reordered = {
    ...policy,
    allowedCapabilities: [...policy.allowedCapabilities],
    trustedKeys: [...policy.trustedKeys].reverse(),
  };
  assertEquals(
    featurePackagePolicyFingerprint(reordered),
    featurePackagePolicyFingerprint(policy),
  );
  assertEquals(
    JSON.parse(featurePackagePolicyFingerprint(policy)).runtimeBuildId,
    "20261216170733",
  );
});
Deno.test("production fixture patch embeds exactly one signed package", () => {
  const source =
    "before function embeddedPackageBytes() {\n\treturn new Uint8Array(0);\n} after";
  const replacement = starlightEmbeddedPackageReplacement(
    new Uint8Array([1, 2, 3]),
  );
  const patched = replaceOnce(
    source,
    "function embeddedPackageBytes() {\n\treturn new Uint8Array(0);\n}",
    replacement,
    "embedded package bytes",
  );
  assertEquals(patched, `before ${replacement} after`);
  assert(patched.includes('atob("AQID")'));
  assert(patched.includes("bytes[index] = binary.charCodeAt(index)"));
  assertThrows(
    () =>
      replaceOnce(
        "missing",
        "function embeddedPackageBytes() {\n\treturn new Uint8Array(0);\n}",
        replacement,
        "embedded package bytes",
      ),
    Error,
    "missing",
  );
});
