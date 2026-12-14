// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { runTests } from "../../../../chrome/test/utils/test_harness.ts";
import {
  signFeaturePackage,
  verifySignedFeaturePackage,
} from "../package/FeaturePackageVerifier.ts";
import {
  arrayBuffer,
  assert,
  assertEquals,
  assertFacadeRejects,
  authorizationFor,
  bytesEqual,
  createSigningAuthority,
  hex,
  hostModule,
  journalFile,
  readJournal,
  removeTestRoots,
  signedModule,
  testId,
} from "./M3cSignedExecutionAcceptance.test.mts";
import type { Hooks } from "./M3cSignedExecutionAcceptance.types.ts";
import { currentNormalWindow } from "./WindowPolicyTestUtils.ts";

const { FINDBAR_PLACEMENT_DEFINITION, observeFindbarPlacement } = ChromeUtils
  .importESModule(
    "resource://noraneko/modules/feature-host/FindbarPlacement.sys.mjs",
  ) as typeof import("../FindbarPlacement.sys.mts");
const { setTimeout } = ChromeUtils.importESModule(
  "resource://gre/modules/Timer.sys.mjs",
);

const hooks: Hooks = { isolatedWindowPolicyForTests: true };

function findbarChildren() {
  return ChromeUtils.getAllDOMProcesses().filter((proc) =>
    proc.canSend &&
    /^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/.test(proc.remoteType)
  );
}

async function liveChild(version: string) {
  const children = findbarChildren();
  assertEquals(children.length, 1, "exactly one Findbar child");
  const [proc] = children;
  const { osPid: pid, childID } = proc;
  const row = (await ChromeUtils.requestProcInfo()).children?.find((child) =>
    child.pid === pid
  );
  assert(
    pid > 0 && pid !== Services.appinfo.processID && childID > 0 &&
      row?.type === "webIsolated" && row.childID === childID &&
      proc.remoteType === "webIsolated=" + row.origin &&
      row.windows?.length === 0,
    "dedicated policy process with no tab windows",
  );
  const actor = proc.getActor("NRWindowPolicyProcess");
  assertEquals(
    await actor.sendQuery("Health"),
    version,
    "child reports pinned policy version",
  );
  return { proc, pid, childID };
}

async function exited(old: Awaited<ReturnType<typeof liveChild>>) {
  // Gecko releases the keepalive asynchronously. Require the actual process
  // to disappear, not just removal of the placement in the parent.
  const deadline = Date.now() + 8000;
  while (
    old.proc.canSend || (await ChromeUtils.requestProcInfo()).children?.some(
      (child) => child.pid === old.pid || child.childID === old.childID,
    )
  ) {
    if (Date.now() >= deadline) {
      throw new Error("retired Findbar child did not exit");
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}

export async function testSignedIsolated(): Promise<void> {
  const authority = await createSigningAuthority();
  const unsupported = "m3c-unassigned";
  const other = testId();
  try {
    await assertFacadeRejects(
      signedModule.createSignedFeatureHostForTests(
        other,
        unsupported,
        true,
        authorizationFor(authority, unsupported),
        hooks,
      ).then(async (unexpected) => await unexpected.close()),
      "invalid-test-hook",
    );
  } finally {
    await removeTestRoots(other);
  }

  const win = currentNormalWindow();
  const { featureId, fixtures } = FINDBAR_PLACEMENT_DEFINITION;
  const { hostSchema, hostBuildId, runtimeBuildId } = hostModule
    .m0SignedPolicyBindingForTests();
  const auth = authorizationFor(authority, featureId);
  const policy = {
    ...auth.policy,
    hostSchema,
    hostBuildId,
    runtimeBuildId,
    allowedCapabilities: [featureId],
  };
  const authorization = { ...auth, policy };
  const sign = (version: "v1" | "v2", source = fixtures[version].source) =>
    signFeaturePackage(
      {
        featureId,
        version,
        releaseSequence: version === "v1" ? 1 : 2,
        compatibility: fixtures[version].compatibility,
      },
      source,
      authority.keyId,
      authority.keyPair.privateKey,
    );

  const id = testId();
  const count = hostModule.m0PayloadEvaluationsForTests;
  const start = count();
  const values: (string | null)[] = [];
  assertEquals(findbarChildren().length, 0, "no pre-existing Findbar child");
  let host = await signedModule.createSignedFeatureHostForTests(
    id,
    featureId,
    true,
    authorization,
    hooks,
  );
  const stop = observeFindbarPlacement(win, (value) => values.push(value));
  const revision = () => Number(host.diagnostics().revision);
  const stage = async (version: "v1" | "v2") => {
    const bytes = await sign(version);
    const expected = hex(
      new Uint8Array(await crypto.subtle.digest("SHA-256", arrayBuffer(bytes))),
    );
    const metadata = await host.stage(bytes);
    assertEquals(
      metadata.packageSha256,
      expected,
      "exact signed envelope digest",
    );
    assertEquals(
      metadata.sourceSha256,
      fixtures[version].digest,
      "exact pinned source",
    );
    return expected;
  };
  const active = async (
    version: "v1" | "v2",
    digest: string,
    evaluations: number,
  ) => {
    const child = await liveChild(version);
    const state = await readJournal(id, featureId);
    assertEquals(
      state.lifecycle.selectedDigest,
      digest,
      "journal binds the signed package",
    );
    assertEquals(
      host.diagnostics().selectedPackageSha256,
      digest,
      "live selection",
    );
    assertEquals(
      host.diagnostics().selectedHealth,
      "verified",
      "healthy selection",
    );
    assertEquals(
      values.at(-1),
      version === "v1" ? "top" : "browser-default",
      "normal window publication",
    );
    assertEquals(count(), start + evaluations, "one evaluation per generation");
    return child;
  };
  try {
    const first = await stage("v1");
    assertEquals(
      (await host.install("install", revision(), first)).status,
      "succeeded",
      "v1 installed",
    );
    assertEquals(count(), start, "stage and install inert");
    assertEquals(findbarChildren().length, 0, "no child before enable");
    assertEquals(
      (await host.enable("enable", revision())).status,
      "succeeded",
      "v1 enabled",
    );
    const initial = await active("v1", first, 1);
    const journal = journalFile(id, featureId).path;
    const original = await IOUtils.read(journal);
    for (const source of [fixtures.v1.source, fixtures.v2.source + " "]) {
      const signed = await sign("v2", source);
      const valid = await verifySignedFeaturePackage(signed, policy);
      assert(
        valid.manifest.sourceSha256 !== fixtures.v2.digest,
        "valid signature, wrong source for v2",
      );
      await assertFacadeRejects(host.stage(signed), "package-unavailable");
      assert(
        !host.metadata().some((entry) =>
          entry.packageSha256 === valid.packageSha256
        ),
        "rejected package not admitted",
      );
      assert(
        bytesEqual(original, await IOUtils.read(journal)),
        "rejection leaves journal unchanged",
      );
      const retained = await active("v1", first, 1);
      assert(
        retained.pid === initial.pid && retained.childID === initial.childID &&
          retained.proc === initial.proc,
        "rejection preserves the original v1 process",
      );
    }

    const second = await stage("v2");
    assertEquals(count(), start + 1, "staging v2 inert");
    assertEquals(
      (await host.update("update", revision(), second)).status,
      "succeeded",
      "v2 update",
    );
    await exited(initial);
    const current = await active("v2", second, 2);
    await host.close();
    await exited(current);
    assertEquals(findbarChildren().length, 0, "close releases child");
    assertEquals(values.at(-1), null, "close releases placement");
    host = await signedModule.reopenSignedFeatureHostForTests(
      id,
      featureId,
      true,
      authorization,
      hooks,
    );
    const reopened = await active("v2", second, 3);
    assert(
      reopened.childID !== current.childID,
      "reopened policy has a fresh process",
    );
    assertEquals(
      (await host.rollback("rollback", revision())).status,
      "succeeded",
      "rollback",
    );
    await exited(reopened);
    const restored = await active("v1", first, 4);
    assertEquals(
      (await readJournal(id, featureId)).highWater?.packageSha256,
      second,
      "rollback retains v2 release floor",
    );
    assertEquals(
      (await host.disable("disable", revision())).status,
      "succeeded",
      "disable",
    );
    await exited(restored);
    assertEquals(findbarChildren().length, 0, "no surviving policy child");
    assertEquals(count(), start + 4, "disable does not evaluate");
    assertEquals(
      (await readJournal(id, featureId)).lifecycle.desiredEnabled,
      false,
      "durably disabled",
    );
    assertEquals(
      JSON.stringify(values),
      '[null,"top",null,"browser-default",null,"browser-default",null,"top",null]',
      "exactly one publication and removal per generation",
    );
  } finally {
    stop();
    await host.close();
    await removeTestRoots(id);
  }
}

async function testWindowPolicyRegistration() {
  const { WindowPolicyProcess } = ChromeUtils.importESModule(
    "resource://noraneko/modules/feature-host/WindowPolicyProcess.sys.mjs",
  ) as typeof import("../WindowPolicyProcess.sys.mts");
  const { featureId, fixtures: { v1 } } = FINDBAR_PLACEMENT_DEFINITION;
  const context = { epoch: "qa-registration", generation: 1 };
  const window = JSON.stringify({ ...context, windowId: "window-1" });
  let failures = 0;
  const policy = new WindowPolicyProcess(
    featureId,
    v1.version,
    v1.digest,
    () => failures++,
  );
  let child: Awaited<ReturnType<typeof liveChild>> | undefined;
  const probes: Promise<PromiseSettledResult<unknown>[]>[] = [];
  try {
    await policy.activate(JSON.stringify(context), (json) => {
      assertEquals(
        json,
        '{"type":"findbar-placement.register","placement":"top"}',
        "pinned Findbar registration",
      );
      // The real child has replied. Reenter before Core commits registration.
      probes.push(Promise.allSettled([
        policy.attachWindow(window),
        Promise.try(() => policy.health()),
      ]));
      return '{"ok":true}';
    });
    child = await liveChild("v1");
    assertEquals(probes.length, 1, "one registration");
    const [attach, health] = await probes[0];
    assertEquals(attach.status, "rejected", "no premature attachment");
    assertEquals(health.status, "rejected", "not ready during registration");
    await policy.attachWindow(window);
    assertEquals(policy.health(), "v1", "same child ready after registration");
    assertEquals(failures, 0, "early calls do not retire the child");
  } finally {
    await policy.deactivate();
    if (child) await exited(child);
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("M3cSignedIsolated.test.mts", [{
    name:
      "signed Findbar uses one dedicated child per pinned policy generation",
    fn: testSignedIsolated,
  }, {
    name:
      "UV-04/05 Findbar serves windows only after Core accepts registration",
    fn: testWindowPolicyRegistration,
  }]);
}
