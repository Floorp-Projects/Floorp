// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../../chrome/test/utils/test_harness.ts";
import { signFeaturePackage } from "../package/FeaturePackageVerifier.ts";
import {
  assertFacadeRejects,
  authorizationFor,
  createSigningAuthority,
  featureRoot,
  hostModule,
  removeTestRoots,
  signedModule,
  testId,
} from "./M3cSignedExecutionAcceptance.test.mts";
import { currentNormalWindow } from "./WindowPolicyTestUtils.ts";

const { getSharedAppMenuRegistry } = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/AppMenuRegistry.sys.mjs",
) as typeof import("../AppMenuRegistry.sys.mts");

async function testRejectedAndCorruptPackageKeepTheBuiltInCommand() {
  const featureId = "hub-panel-menu";
  const id = testId();
  const authority = await createSigningAuthority();
  const authorization = authorizationFor(authority, featureId);
  const policy = {
    ...authorization,
    policy: { ...authorization.policy, allowedCapabilities: ["app-menu"] },
  };
  const bytes = await signFeaturePackage(
    {
      featureId,
      version: "v1",
      releaseSequence: 1,
      compatibility: {
        hostSchema: 2,
        hostBuildId: "m0-schema-2",
        runtimeBuildIds: [Services.appinfo.appBuildID],
        capabilities: ["app-menu"],
      },
    },
    `globalThis.__floorpM0 = {
    activate(_context, request) {
      request(JSON.stringify({type: "app-menu.register", descriptor: {command: "open-hub"}}));
    },
    attachWindow() {}, health() { return "healthy"; }, deactivate() {},
  };`,
    authority.keyId,
    authority.keyPair.privateKey,
  );
  const fallback: (string | null)[] = [];
  const adapter = {
    render: () => "rendered" as const,
    setEnabled: () => {},
    remove: () => {},
    setFallback: (reason: string | null) => fallback.push(reason),
  };
  const connection = getSharedAppMenuRegistry().registerAdapter(
    currentNormalWindow(),
    adapter,
  );
  const hooks = { excludeWindowsForTests: true };
  let host = await signedModule.createSignedFeatureHostForTests(
    id,
    featureId,
    true,
    policy,
    hooks,
  );
  try {
    const corrupt = bytes.slice();
    corrupt[0] ^= 255;
    const evaluations = hostModule.m0PayloadEvaluationsForTests();
    await assertFacadeRejects(host.stage(corrupt), "package-unavailable");
    assertEquals(
      fallback.at(-1),
      "verification-failed",
      "rejected bytes leave a built-in command",
    );
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      evaluations,
      "corrupt bytes never evaluate",
    );

    const selected = await host.stage(bytes);
    assertEquals(
      (await host.install("fallback-install", 0, selected.packageSha256))
        .status,
      "succeeded",
      "install selected package",
    );
    const revision = host.diagnostics().revision;
    assert(typeof revision === "number", "numeric revision");
    const file = featureRoot("floorp-signed-package-cache-v1", id, featureId);
    file.append(selected.packageSha256);

    // Reopen clears the fallback from the rejected stage. The installed
    // package has yet to be evaluated, so first enable must verify it again.
    await host.close();
    host = await signedModule.reopenSignedFeatureHostForTests(
      id,
      featureId,
      true,
      policy,
      hooks,
    );
    assertEquals(
      fallback.at(-1),
      null,
      "healthy install opens without fallback",
    );
    await IOUtils.write(file.path, corrupt);
    await assertFacadeRejects(
      host.enable("fallback-unavailable-enable", revision),
      "package-unavailable",
    );
    assertEquals(
      fallback.at(-1),
      "verification-failed",
      "failed re-verification leaves a built-in command",
    );
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      evaluations,
      "first enable never evaluates a corrupt envelope",
    );
    await IOUtils.write(file.path, bytes);
    assertEquals(
      (await host.enable("fallback-enable", revision)).status,
      "succeeded",
      "enable verified package",
    );
    assertEquals(fallback.at(-1), null, "enabled package supersedes fallback");
    await host.close();

    await IOUtils.write(file.path, corrupt);
    const beforeReopen = hostModule.m0PayloadEvaluationsForTests();
    host = await signedModule.reopenSignedFeatureHostForTests(
      id,
      featureId,
      true,
      policy,
      hooks,
    );
    assertEquals(
      host.diagnostics().blocked,
      true,
      "corrupt selection is quarantined",
    );
    assertEquals(
      fallback.at(-1),
      "recovery-unavailable",
      "quarantine leaves the built-in command",
    );
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      beforeReopen,
      "corrupt cache never evaluates",
    );
    await host.close();
    assertEquals(fallback.at(-1), null, "closing a host clears its fallback");
  } finally {
    try {
      await host.close();
      await removeTestRoots(id);
    } finally {
      connection.dispose();
    }
  }
}

async function testFailedFirstActivationKeepsTheBuiltInCommand() {
  const featureId = "hub-panel-menu";
  const id = testId();
  const authority = await createSigningAuthority();
  const authorization = authorizationFor(authority, featureId);
  const policy = {
    ...authorization,
    policy: { ...authorization.policy, allowedCapabilities: ["app-menu"] },
  };
  const bytes = await signFeaturePackage(
    {
      featureId,
      version: "broken-first",
      releaseSequence: 1,
      compatibility: {
        hostSchema: 2,
        hostBuildId: "m0-schema-2",
        runtimeBuildIds: [Services.appinfo.appBuildID],
        capabilities: ["app-menu"],
      },
    },
    `globalThis.__floorpM0 = {
      activate(_context, request) {
        request(JSON.stringify({type: "app-menu.register", descriptor: {command: "open-hub"}}));
      },
      attachWindow() {}, health() { throw new Error("broken feature"); }, deactivate() {},
    };`,
    authority.keyId,
    authority.keyPair.privateKey,
  );
  const fallback: (string | null)[] = [];
  const connection = getSharedAppMenuRegistry().registerAdapter(
    currentNormalWindow(),
    {
      render: () => "rendered",
      setEnabled: () => {},
      remove: () => {},
      setFallback: (reason) => fallback.push(reason),
    },
  );
  const hooks = { excludeWindowsForTests: true };
  let host = await signedModule.createSignedFeatureHostForTests(
    id,
    featureId,
    true,
    policy,
    hooks,
  );
  try {
    const staged = await host.stage(bytes);
    assertEquals(
      (await host.install("broken-install", 0, staged.packageSha256)).status,
      "succeeded",
      "signature and installation succeed",
    );
    const revision = host.diagnostics().revision;
    assert(typeof revision === "number", "numeric revision");
    assertEquals(
      (await host.enable("broken-enable", revision)).status,
      "failed_restored",
      "failed first activation restores the inactive state",
    );
    assertEquals(
      fallback.at(-1),
      "recovery-unavailable",
      "built-in menu is available",
    );
    await host.close();
    host = await signedModule.reopenSignedFeatureHostForTests(
      id,
      featureId,
      true,
      policy,
      hooks,
    );
    assertEquals(
      fallback.at(-1),
      "recovery-unavailable",
      "reopen restores the built-in menu",
    );
  } finally {
    try {
      await host.close();
      await removeTestRoots(id);
    } finally {
      connection.dispose();
    }
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("SignedHubFallback.test.mts", [{
    name:
      "a signed HUB owner exposes built-in fallback after rejection or quarantine",
    fn: testRejectedAndCorruptPackageKeepTheBuiltInCommand,
  }, {
    name:
      "a signed HUB package that fails its first activation leaves the built-in menu",
    fn: testFailedFirstActivationKeepsTheBuiltInCommand,
  }]);
}
