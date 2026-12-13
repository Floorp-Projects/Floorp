// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { runTests } from "../../../../chrome/test/utils/test_harness.ts";
import type { FeatureDefinition } from "../FeatureHostTypes.ts";
import {
  signFeaturePackage,
  verifySignedFeaturePackage,
} from "../package/FeaturePackageVerifier.ts";
import {
  assert,
  assertEquals,
  assertFacadeRejects,
  authorizationFor,
  bytesEqual,
  createSigningAuthority,
  hostModule,
  journalFile,
  readJournal,
  removeTestRoots,
  signedModule,
  testId,
} from "./M3cSignedExecutionAcceptance.test.mts";
import type { Host } from "./M3cSignedExecutionAcceptance.types.ts";
import {
  currentNormalWindow,
  openTestWindow,
} from "./WindowPolicyTestUtils.ts";

const {
  FORWARD_BUTTON_VISIBILITY_DEFINITION: forward,
  observeForwardButtonVisibility,
} = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/ForwardButtonVisibility.sys.mjs",
) as typeof import("../ForwardButtonVisibility.sys.mts");
const { MULTIROW_NEWTAB_DEFINITION: multirow, observeMultirowNewtabPlacement } =
  ChromeUtils.importESModule(
    "resource://noraneko/modules/feature-host/MultirowNewtabPlacement.sys.mjs",
  ) as typeof import("../MultirowNewtabPlacement.sys.mts");
const { getFeatureWindowIdentity } = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/WindowIdentity.sys.mjs",
) as typeof import("../WindowIdentity.sys.mts");
const { setTimeout } = ChromeUtils.importESModule(
  "resource://gre/modules/Timer.sys.mjs",
);

function live(pattern: RegExp) {
  return ChromeUtils.getAllDOMProcesses().filter((proc) =>
    proc.canSend && pattern.test(proc.remoteType)
  );
}

async function settleAll(operations: Promise<void>[]) {
  for (const result of await Promise.allSettled(operations)) {
    if (result.status === "rejected") throw result.reason;
  }
}

async function child(pattern: RegExp, version: string) {
  const processes = live(pattern);
  assertEquals(processes.length, 1, "one child for " + pattern);
  const [proc] = processes;
  const { osPid: pid, childID } = proc;
  const row = (await ChromeUtils.requestProcInfo()).children?.find((p) =>
    p.pid === pid
  );
  assert(
    pid > 0 && pid !== Services.appinfo.processID && childID > 0 &&
      row?.childID === childID && row.type === "webIsolated" &&
      proc.remoteType === "webIsolated=" + row.origin &&
      row.windows?.length === 0,
    "dedicated policy process has no browser windows",
  );
  assertEquals(
    await proc.getActor("NRWindowPolicyProcess").sendQuery("Health"),
    version,
    "child reports the selected generation",
  );
  return { proc, pid, childID };
}

async function exited(old: Awaited<ReturnType<typeof child>>) {
  const deadline = Date.now() + 8000;
  while (
    old.proc.canSend || (await ChromeUtils.requestProcInfo()).children?.some(
      (p) => p.pid === old.pid || p.childID === old.childID,
    )
  ) {
    if (Date.now() >= deadline) throw new Error("policy child did not exit");
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}

export async function testSignedPolicyPeers(): Promise<void> {
  const main = currentNormalWindow();
  const id = testId();
  const authority = await createSigningAuthority();
  const count = hostModule.m0PayloadEvaluationsForTests;
  const hosts: Host[] = [];
  const releases: (() => void)[] = [];
  const owned: Window[] = [];
  try {
    const second = await openTestWindow(false);
    owned.push(second);
    const privateWin = await openTestWindow(true);
    owned.push(privateWin);
    await Promise.all(owned.map((win) => win.delayedStartupPromise));
    const windows = [main, second, privateWin];
    const [firstId, secondId, privateId] = windows.map(
      getFeatureWindowIdentity,
    );
    const start = count();

    const open = async (
      { featureId, fixtures }: FeatureDefinition,
      observe: (
        win: Window,
        listener: (value: string | null) => void,
      ) => () => void,
      pattern: RegExp,
      replacement: string,
    ) => {
      const auth = authorizationFor(authority, featureId);
      const { hostSchema, hostBuildId, runtimeBuildId } = hostModule
        .m0SignedPolicyBindingForTests();
      const policy = {
        ...auth.policy,
        hostSchema,
        hostBuildId,
        runtimeBuildId,
        allowedCapabilities: [featureId],
      };
      const host = await signedModule.createSignedFeatureHostForTests(
        id,
        featureId,
        true,
        { ...auth, policy },
        { isolatedWindowPolicyForTests: true },
      );
      hosts.push(host);
      const events = windows.map((win) => {
        const values: (string | null)[] = [];
        releases.push(observe(win, (value) => values.push(value)));
        return values;
      });
      const expected: (string | null)[] = [null];
      function registrations(active: boolean) {
        const ids = host.windowIdsForTests();
        assert(
          !ids.includes(privateId),
          featureId + " never attached to the private window",
        );
        assertEquals(
          JSON.stringify(events[2]),
          "[null]",
          "private registry stays empty",
        );
        for (const [index, windowId] of [firstId, secondId].entries()) {
          assertEquals(
            ids.includes(windowId),
            active,
            featureId + " normal window attachment",
          );
          assertEquals(
            JSON.stringify(events[index]),
            JSON.stringify(expected),
            featureId + " exact publication and removal history",
          );
        }
      }
      const revision = () => Number(host.diagnostics().revision);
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
      async function stage(version: "v1" | "v2") {
        const signed = await sign(version);
        const verified = await verifySignedFeaturePackage(signed, policy);
        const entry = await host.stage(signed);
        assertEquals(
          entry.packageSha256,
          verified.packageSha256,
          "signed package digest",
        );
        assertEquals(
          entry.sourceSha256,
          fixtures[version].digest,
          "pinned source digest",
        );
        assertEquals(entry.version, version, "logical version");
        return entry.packageSha256;
      }
      let hash = await stage("v1");
      assertEquals(
        (await host.install("install", revision(), hash)).status,
        "succeeded",
        featureId + " inert installation",
      );
      registrations(false);
      assertEquals(live(pattern).length, 0, "no child before enable");
      let current: Awaited<ReturnType<typeof child>>;
      let version = "v1";
      async function verify() {
        registrations(true);
        const observed = await child(pattern, version);
        assert(
          observed.proc === current.proc && observed.pid === current.pid &&
            observed.childID === current.childID,
          featureId + " retains the same child",
        );
        assertEquals(
          host.diagnostics().selectedHealth,
          "verified",
          "verified selection",
        );
        assertEquals(
          host.diagnostics().selectedPackageSha256,
          hash,
          "live envelope identity",
        );
        assertEquals(
          (await readJournal(id, featureId)).lifecycle.selectedDigest,
          hash,
          "journal and live generation agree",
        );
      }
      return {
        async enable() {
          assertEquals(
            (await host.enable("enable", revision())).status,
            "succeeded",
            featureId + " enabled",
          );
          expected.push("user-setting");
          current = await child(pattern, version);
          registrations(true);
        },
        async rejectCrossedSource(source: string) {
          // Keep the signature, target feature, capability and version valid.
          // Only the bytes come from the other policy's catalog.
          const bytes = await sign("v2", source);
          const valid = await verifySignedFeaturePackage(bytes, policy);
          assert(
            valid.manifest.sourceSha256 !== fixtures.v2.digest,
            "crossed source",
          );
          const file = journalFile(id, featureId).path;
          const before = await IOUtils.read(file);
          await assertFacadeRejects(host.stage(bytes), "package-unavailable");
          assert(
            !host.metadata().some((p) =>
              p.packageSha256 === valid.packageSha256
            ) &&
              bytesEqual(before, await IOUtils.read(file)),
            "wrong catalog cannot alter the signed journal",
          );
        },
        async update() {
          const previous = current;
          hash = await stage("v2");
          assertEquals(
            (await host.update("update", revision(), hash)).status,
            "succeeded",
            featureId + " updated",
          );
          await exited(previous);
          version = "v2";
          expected.push(null, replacement);
          current = await child(pattern, version);
          assert(
            current.pid !== previous.pid &&
              current.childID !== previous.childID,
            "new generation has a fresh process",
          );
        },
        async disable() {
          assertEquals(
            (await host.disable("disable", revision())).status,
            "succeeded",
            featureId + " disabled",
          );
          await exited(current);
          expected.push(null);
          registrations(false);
          assertEquals(live(pattern).length, 0, "no surviving process");
        },
        verify,
        identity: () => current,
      };
    };

    const f = await open(
      forward,
      observeForwardButtonVisibility,
      /^webIsolated=https:\/\/fh-forward-[a-f0-9-]{36}\.invalid$/,
      "browser-default",
    );
    const m = await open(
      multirow,
      observeMultirowNewtabPlacement,
      /^webIsolated=https:\/\/fh-multirow-[a-f0-9-]{36}\.invalid$/,
      "strip-end",
    );
    assertEquals(
      count(),
      start,
      "staging and installation evaluated neither policy",
    );
    await settleAll([f.enable(), m.enable()]);
    const both = async (evaluations: number) => {
      await f.verify();
      await m.verify();
      assert(
        f.identity().pid !== m.identity().pid &&
          f.identity().childID !== m.identity().childID,
        "simultaneous dedicated children",
      );
      assertEquals(
        count(),
        start + evaluations,
        "one evaluation per admitted generation",
      );
    };
    await both(2);
    await f.rejectCrossedSource(multirow.fixtures.v2.source);
    await m.rejectCrossedSource(forward.fixtures.v2.source);
    await both(2);
    await f.update();
    await both(3);
    await m.update();
    await both(4);
    await f.disable();
    await m.verify();
    await m.disable();
    assertEquals(count(), start + 4, "disable does not evaluate code");
  } finally {
    try {
      await settleAll(hosts.map((host) => host.close()));
      assert(
        hosts.every((host) => host.cleanupDiagnosticsForTests().proven),
        "both signed hosts released their scopes",
      );
      await removeTestRoots(id);
    } finally {
      for (const release of releases) release();
      for (const win of owned) if (!win.closed) win.close();
    }
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("M3cSignedPolicyPeers.test.mts", [{
    name:
      "isolated signed Forward and Multirow own separate processes and normal window registrations",
    fn: testSignedPolicyPeers,
  }]);
}
