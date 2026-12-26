// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals } from "@std/assert";
import {
  evaluateFeatureHostRuntimeGate,
  FEATURE_HOST_STARLIGHT_UPDATE_CHANNEL,
} from "../../browser-features/modules/modules/feature-host/FeatureHostRuntimeGate.ts";
import {
  HOST_BUILD_ID,
  HOST_SCHEMA,
} from "../../browser-features/modules/modules/feature-host/FeatureHostBuild.ts";
import type { FeaturePackagePolicy } from "../../browser-features/modules/modules/feature-host/package/types.ts";

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(
    /=+$/,
    "",
  );
}

async function realPolicy(
  overrides: Partial<FeaturePackagePolicy> = {},
): Promise<FeaturePackagePolicy> {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ]) as CryptoKeyPair;
  const publicKey = encodeBase64Url(
    new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
  );
  return {
    featureId: "hub-panel-menu",
    hostSchema: HOST_SCHEMA,
    hostBuildId: HOST_BUILD_ID,
    runtimeBuildId: "runtime-build",
    allowedCapabilities: ["app-menu", "hub-pages"],
    minimumReleaseSequence: 0,
    trustedKeys: [{ keyId: "runtime-gate-test-key", publicKey }],
    ...overrides,
  };
}

function input(
  overrides: Record<string, unknown> = {},
): Parameters<typeof evaluateFeatureHostRuntimeGate>[0] {
  return {
    buildMode: "production",
    startupMode: "production",
    featureEnabled: true,
    manualHostEnabled: true,
    recoveryBlocked: false,
    compiledStarlight: true,
    updateChannel: FEATURE_HOST_STARLIGHT_UPDATE_CHANNEL,
    defaultUpdateChannel: FEATURE_HOST_STARLIGHT_UPDATE_CHANNEL,
    runtimeBuildId: "runtime-build",
    hostSchema: HOST_SCHEMA,
    hostBuildId: HOST_BUILD_ID,
    featureId: "hub-panel-menu",
    starlightDisabled: false,
    trustedPolicies: [],
    ...overrides,
  } as Parameters<typeof evaluateFeatureHostRuntimeGate>[0];
}

Deno.test("dev/test pinned, manual and legacy startup rows keep their existing truth table", () => {
  for (const buildMode of ["dev", "test"] as const) {
    for (const startupMode of ["dev", "test", "production", ""] as const) {
      for (const featureEnabled of [false, true]) {
        for (const manualHostEnabled of [false, true]) {
          const decision = evaluateFeatureHostRuntimeGate(input({
            buildMode,
            startupMode,
            featureEnabled,
            manualHostEnabled,
          }));
          const expected = (startupMode === "dev" || startupMode === "test") &&
              featureEnabled
            ? manualHostEnabled ? "manual" : "pinned"
            : "legacy";
          assertEquals(decision.developmentSelection, expected);
          assertEquals(decision.startupSelection, expected);
        }
      }
    }
  }
});

Deno.test("complete Starlight trust inputs admit the signed bundle without creating a startup route", async () => {
  const policy = await realPolicy();
  const decision = evaluateFeatureHostRuntimeGate(input({
    trustedPolicies: [policy],
  }));
  assertEquals(decision.signedBundle.eligible, true);
  assertEquals(decision.signedBundle.reason, null);
  assertEquals(decision.startupSelection, "legacy");
  assert(decision.signedBundle.policy !== policy);
  assertEquals(decision.signedBundle.policy?.featureId, "hub-panel-menu");
});

Deno.test("compile target, runtime product, allowlist, negative control and recovery all fail closed", async () => {
  const policy = await realPolicy();
  const cases = [
    [{ compiledStarlight: false }, "compile-target-missing"],
    [
      { compiledStarlight: "true" as unknown as boolean },
      "compile-target-missing",
    ],
    [{ updateChannel: "release" }, "product-mismatch"],
    [{ updateChannel: "daylight" }, "product-mismatch"],
    [{ updateChannel: "beta" }, "product-mismatch"],
    [{ updateChannel: "" }, "product-mismatch"],
    [
      { defaultUpdateChannel: "release" },
      "product-mismatch",
    ],
    [{ defaultUpdateChannel: "" }, "product-mismatch"],
    [{ featureId: "findbar-placement" }, "feature-not-allowlisted"],
    [{ starlightDisabled: true }, "user-disabled"],
    [{ recoveryBlocked: true }, "recovery-blocked"],
  ] as const;
  for (const [overrides, reason] of cases) {
    const decision = evaluateFeatureHostRuntimeGate(input({
      ...overrides,
      trustedPolicies: [policy],
    }));
    assertEquals(decision.signedBundle.eligible, false);
    assertEquals(decision.signedBundle.reason, reason);
    assertEquals(decision.startupSelection, "legacy");
  }
});

Deno.test("the Starlight negative control does not alter the existing dev/test opt-in matrix", () => {
  const decision = evaluateFeatureHostRuntimeGate(input({
    buildMode: "test",
    startupMode: "test",
    featureEnabled: true,
    manualHostEnabled: false,
    starlightDisabled: true,
  }));
  assertEquals(decision.developmentSelection, "pinned");
  assertEquals(decision.startupSelection, "pinned");
});

Deno.test("positive prefs and a self-declared verified boolean never create authority", () => {
  const decision = evaluateFeatureHostRuntimeGate(input({
    featureEnabled: true,
    manualHostEnabled: true,
    verified: true,
    verifiedBundle: true,
  }));
  assertEquals(decision.signedBundle.reason, "trust-unconfigured");
  assertEquals(decision.startupSelection, "legacy");
});

Deno.test("missing, malformed, ambiguous, host-mismatched or runtime-mismatched trust is rejected", async () => {
  const valid = await realPolicy();
  const wrongKeyPolicy = await realPolicy();
  const cases: Array<[readonly unknown[], string]> = [
    [[], "trust-unconfigured"],
    [[{ ...valid, trustedKeys: [] }], "trust-invalid"],
    [
      [{ ...valid, trustedKeys: [{ keyId: "", publicKey: "A" }] }],
      "trust-invalid",
    ],
    [[valid, wrongKeyPolicy], "trust-invalid"],
    [[{ ...valid, hostSchema: HOST_SCHEMA + 1 }], "host-mismatch"],
    [[{ ...valid, hostBuildId: "other-host" }], "host-mismatch"],
    [[{ ...valid, runtimeBuildId: "old-runtime" }], "runtime-mismatch"],
  ];
  for (const [trustedPolicies, reason] of cases) {
    const decision = evaluateFeatureHostRuntimeGate(input({
      trustedPolicies,
    }));
    assertEquals(decision.signedBundle.eligible, false);
    assertEquals(decision.signedBundle.reason, reason);
    assertEquals(decision.startupSelection, "legacy");
  }
});

Deno.test("blocked build or product rejection performs no trust evaluation", async () => {
  const policy = await realPolicy();
  let evaluations = 0;
  const instrumented = new Proxy(policy, {
    get(target, property, receiver) {
      evaluations += 1;
      return Reflect.get(target, property, receiver);
    },
  });
  for (
    const overrides of [
      { recoveryBlocked: true },
      { compiledStarlight: false },
      { updateChannel: "release" },
      { defaultUpdateChannel: "release" },
    ]
  ) {
    evaluations = 0;
    const decision = evaluateFeatureHostRuntimeGate(input({
      ...overrides,
      trustedPolicies: [instrumented],
    }));
    assertEquals(decision.startupSelection, "legacy");
    assertEquals(evaluations, 0);
  }
});

Deno.test("dev/test recovery blocking still freezes startup as legacy", () => {
  for (const buildMode of ["dev", "test"] as const) {
    const decision = evaluateFeatureHostRuntimeGate(input({
      buildMode,
      startupMode: buildMode,
      featureEnabled: true,
      manualHostEnabled: false,
      recoveryBlocked: true,
    }));
    assertEquals(decision.developmentSelection, "legacy");
    assertEquals(decision.signedBundle.reason, "recovery-blocked");
    assertEquals(decision.startupSelection, "legacy");
  }
});
