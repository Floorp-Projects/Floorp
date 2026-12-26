// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  featurePackagePolicyFingerprint,
  replaceOnce,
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
