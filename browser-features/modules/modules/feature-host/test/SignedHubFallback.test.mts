// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  assertThrows,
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

const { AppMenuRegistry, getSharedAppMenuRegistry } = ChromeUtils
  .importESModule(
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
    const enabledRevision = host.diagnostics().revision;
    assert(typeof enabledRevision === "number", "numeric enabled revision");
    assertEquals(
      (await host.disable("explicit-stop", enabledRevision)).status,
      "succeeded",
      "user stopped the menu",
    );
    await host.close();
    host = await signedModule.reopenSignedFeatureHostForTests(
      id,
      featureId,
      true,
      policy,
      hooks,
    );
    const stoppedRevision = host.diagnostics().revision;
    assert(typeof stoppedRevision === "number", "numeric stopped revision");
    const stoppedCount = hostModule.m0PayloadEvaluationsForTests();
    await assertFacadeRejects(host.stage(corrupt), "package-unavailable");
    assertEquals(fallback.at(-1), null, "bad stage cannot undo a durable stop");
    await IOUtils.write(file.path, corrupt);
    await assertFacadeRejects(
      host.enable("rejected-enable", stoppedRevision),
      "package-unavailable",
    );
    assertEquals(fallback.at(-1), null, "bad enable preserves a durable stop");
    assertEquals(
      host.diagnostics().revision,
      stoppedRevision,
      "no selection change",
    );
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      stoppedCount,
      "no evaluation",
    );
    await IOUtils.write(file.path, bytes);
    assertEquals(
      (await host.enable("explicit-restart", stoppedRevision)).status,
      "succeeded",
      "only an accepted enable restores the command",
    );

    const current = () => {
      const value = host.diagnostics().revision;
      assert(typeof value === "number", "numeric revision");
      return value;
    };
    assertEquals(
      (await host.disable("stop-before-update", current())).status,
      "succeeded",
      "stop before update",
    );
    const beforeUpdate = hostModule.m0PayloadEvaluationsForTests();
    const broken = await signFeaturePackage(
      {
        featureId,
        version: "v2",
        releaseSequence: 2,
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
    attachWindow() {}, health() { throw new Error("failed health"); }, deactivate() {},
  };`,
      authority.keyId,
      authority.keyPair.privateKey,
    );
    const staged = await host.stage(broken);
    assertEquals(
      (await host.update("inactive-update", current(), staged.packageSha256))
        .status,
      "succeeded",
      "update inactive HUB",
    );
    await host.close();
    host = await signedModule.reopenSignedFeatureHostForTests(
      id,
      featureId,
      true,
      policy,
      hooks,
    );
    const stoppedAt = fallback.length;
    await assertFacadeRejects(host.stage(corrupt), "package-unavailable");
    assertEquals(
      fallback.at(-1),
      null,
      "bad stage after inactive update preserves stop",
    );
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      beforeUpdate,
      "no evaluation on inactive update or reopen",
    );
    assertEquals(
      (await host.enable("unhealthy-restart", current())).status,
      "failed_restored",
      "failed restart restores previous stop",
    );
    assertEquals(
      fallback.at(-1),
      null,
      "failed restart cannot undo a successful stop",
    );
    assertEquals(
      (await host.rollback("inactive-rollback", current())).status,
      "succeeded",
      "rollback while stopped",
    );
    await host.close();
    host = await signedModule.reopenSignedFeatureHostForTests(
      id,
      featureId,
      true,
      policy,
      hooks,
    );
    await assertFacadeRejects(host.stage(corrupt), "package-unavailable");
    assert(
      fallback.slice(stoppedAt).every((reason) => reason === null),
      "no fallback through inactive rollback and restart",
    );
    assertEquals(
      (await host.enable("resume-after-rollback", current())).status,
      "succeeded",
      "explicit enable restores v1",
    );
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

function testIndependentFallbackOwners() {
  for (const reverse of [false, true]) {
    const registry = new AppMenuRegistry();
    const distribution = Symbol(), verification = Symbol(), recovery = Symbol();
    const reports = [
      [distribution, "distribution-unavailable"],
      [verification, "verification-failed"],
      [recovery, "recovery-unavailable"],
    ] as const;
    const seen: (string | null)[] = [];
    const connection = registry.registerAdapter(currentNormalWindow(), {
      render: () => "rendered",
      setEnabled: () => {},
      remove: () => {},
      setFallback: (reason) => seen.push(reason),
    });
    try {
      for (
        const [owner, reason] of reverse ? [...reports].reverse() : reports
      ) {
        registry.setFallback(owner, reason);
      }
      assertEquals(
        seen.at(-1),
        "recovery-unavailable",
        "recovery takes precedence in either order",
      );
      registry.setFallback(recovery, null);
      assertEquals(
        seen.at(-1),
        "verification-failed",
        "remaining rejection keeps the command",
      );
      registry.setFallback(verification, "distribution-unavailable");
      assertEquals(
        seen.at(-1),
        "distribution-unavailable",
        "only distribution failures remain",
      );
      const notifications = seen.length;
      registry.setFallback(verification, null);
      assertEquals(
        seen.length,
        notifications,
        "one of two identical reports still owns fallback",
      );
      registry.setFallback(distribution, null);
      assertEquals(seen.at(-1), null, "last report removed");
    } finally {
      connection.dispose();
    }
  }
}

async function testFixedAppMenuOwner() {
  for (const unrelatedFirst of [false, true]) {
    const registry = new AppMenuRegistry();
    const deny = () =>
      assertThrows(
        () => registry.claimHost("findbar-placement", "other"),
        "another Feature cannot acquire the HUB slot",
      );
    if (unrelatedFirst) deny();
    const win = currentNormalWindow();
    const claim = registry.claimHost("hub-panel-menu", "hub");
    let enabled: string | null = null;
    const connection = registry.registerAdapter(win, {
      render: () => "rendered",
      setEnabled: (owner, value) => {
        enabled = value ? owner.featureId : null;
      },
      remove: () => {
        enabled = null;
      },
    });
    try {
      if (!unrelatedFirst) deny();
      const lease = registry.beginGeneration(
        {
          featureId: claim.featureId,
          hostEpoch: claim.hostEpoch,
          generation: 1,
        },
        () => {
          throw new Error("unexpected delivery failure");
        },
        () => true,
      );
      registry.stageDescriptor(lease, { command: "open-hub" });
      const { signal } = new AbortController();
      await registry.stageAndWait(lease, [win], signal);
      await registry.publishAndWait(lease, [win], signal);
      registry.prepareEnable(lease);
      registry.enable(lease);
      assertEquals(
        enabled,
        "hub-panel-menu",
        "only the HUB command is enabled",
      );
      assert(
        registry.diagnosticsForTests.enabled,
        "HUB owns the slot in either order",
      );
    } finally {
      claim.release();
      connection.dispose();
    }
    assertEquals(enabled, null, "released command is removed");
    assert(
      !registry.diagnosticsForTests.published,
      "release removes the generation",
    );
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("SignedHubFallback.test.mts", [{
    name: "independent fallback reports compose and release in either order",
    fn: testIndependentFallbackOwners,
  }, {
    name:
      "only the fixed HUB owner can publish the app-menu slot in either order",
    fn: testFixedAppMenuOwner,
  }, {
    name:
      "a signed HUB owner exposes built-in fallback after rejection or quarantine",
    fn: testRejectedAndCorruptPackageKeepTheBuiltInCommand,
  }, {
    name:
      "a signed HUB package that fails its first activation leaves the built-in menu",
    fn: testFailedFirstActivationKeepsTheBuiltInCommand,
  }]);
}
