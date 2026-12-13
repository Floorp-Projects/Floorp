// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { runTests } from "../../../../chrome/test/utils/test_harness.ts";
import type { AppMenuOwner } from "../AppMenuRegistry.sys.mts";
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
import type { Hooks } from "./M3cSignedExecutionAcceptance.types.ts";
import { currentNormalWindow } from "./WindowPolicyTestUtils.ts";

const { HUB_PANEL_MENU_DEFINITION } = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/HubPanelMenuFixtures.sys.mjs",
) as typeof import("../HubPanelMenuFixtures.sys.mts");
const { getSharedAppMenuRegistry, HUB_PANEL_MENU_TRIGGER_ID } = ChromeUtils
  .importESModule(
    "resource://noraneko/modules/feature-host/AppMenuRegistry.sys.mjs",
  ) as typeof import("../AppMenuRegistry.sys.mts");
const { setTimeout } = ChromeUtils.importESModule(
  "resource://gre/modules/Timer.sys.mjs",
);

function menuChildren() {
  return ChromeUtils.getAllDOMProcesses().filter((proc) =>
    proc.canSend &&
    /^webIsolated=https:\/\/fh-menu-[a-f0-9-]{36}\.invalid$/.test(
      proc.remoteType,
    )
  );
}

async function liveMenu(version: string) {
  const children = menuChildren();
  assertEquals(children.length, 1, "exactly one HUB menu child");
  const [proc] = children;
  const { osPid: pid, childID } = proc;
  const row = (await ChromeUtils.requestProcInfo()).children?.find((p) =>
    p.pid === pid
  );
  assert(
    pid > 0 && pid !== Services.appinfo.processID && childID > 0 &&
      row?.childID === childID && row.type === "webIsolated" &&
      "webIsolated=" + row.origin === proc.remoteType &&
      row.windows?.length === 0,
    "dedicated signed HUB menu process has no tab windows",
  );
  assertEquals(
    await proc.getActor("NRWindowPolicyProcess").sendQuery("Health"),
    version,
    "health reports the pinned menu version",
  );
  return { proc, pid, childID };
}

async function exited(old: Awaited<ReturnType<typeof liveMenu>>) {
  const deadline = Date.now() + 8000;
  while (
    old.proc.canSend || (await ChromeUtils.requestProcInfo()).children?.some(
      (row) => row.pid === old.pid || row.childID === old.childID,
    )
  ) {
    if (Date.now() >= deadline) {
      throw new Error("retired HUB menu child did not exit");
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}

export async function testSignedIsolatedMenu(): Promise<void> {
  const win = currentNormalWindow();
  await win.delayedStartupPromise;
  assert(
    win.document.getElementById(HUB_PANEL_MENU_TRIGGER_ID),
    "Core menu trigger ready",
  );
  const registry = getSharedAppMenuRegistry();
  assertEquals(
    registry.diagnosticsForTests.connections,
    0,
    "no automatic HUB adapter",
  );
  assertEquals(menuChildren().length, 0, "no pre-existing HUB menu process");

  const { featureId, fixtures } = HUB_PANEL_MENU_DEFINITION;
  const first = fixtures["hub-menu-v1"];
  const second = fixtures["hub-menu-v2"];
  const broken = fixtures["hub-menu-broken"];
  const authority = await createSigningAuthority();
  const auth = authorizationFor(authority, featureId);
  const { hostSchema, hostBuildId, runtimeBuildId } = hostModule
    .m0SignedPolicyBindingForTests();
  // The general verifier permits both capabilities for this test authority.
  // The isolated route must still reject anything except exactly app-menu.
  const policy = {
    ...auth.policy,
    hostSchema,
    hostBuildId,
    runtimeBuildId,
    allowedCapabilities: ["app-menu", "hub-pages"],
  };
  const authorization = { ...auth, policy };
  const sign = (
    fixture: typeof first,
    source = fixture.source,
    capabilities = fixture.compatibility.capabilities,
  ) =>
    signFeaturePackage(
      {
        featureId,
        version: fixture.version,
        releaseSequence: fixture === first ? 1 : 2,
        compatibility: { ...fixture.compatibility, capabilities },
      },
      source,
      authority.keyId,
      authority.keyPair.privateKey,
    );

  const id = testId();
  const path = journalFile(id, featureId).path;
  const committed: Uint8Array[] = [];
  const hooks: Hooks = {
    isolatedWindowPolicyForTests: true,
    async afterDurableWriteForTests(snapshot) {
      const outcome = snapshot.lastOutcome;
      if (
        snapshot.pending === null && outcome && typeof outcome === "object" &&
        "txId" in outcome && outcome.txId === "update" &&
        "status" in outcome && outcome.status === "committed_pending_publish"
      ) {
        committed.push(await IOUtils.read(path));
      }
    },
  };
  const open = () =>
    signedModule.createSignedFeatureHostForTests(
      id,
      featureId,
      true,
      authorization,
      hooks,
    );
  const count = hostModule.m0PayloadEvaluationsForTests;
  const start = count();
  const pref = "nora.dev.hub_panel_menu_process";
  const prefs = Services.prefs;
  const saved = prefs.prefHasUserValue(pref)
    ? prefs.getBoolPref(pref)
    : undefined;
  const enabled: string[] = [], removed: string[] = [];
  const fallbacks: (string | null)[] = [];
  const key = (owner: AppMenuOwner) => owner.hostEpoch + ":" + owner.generation;
  const connection = registry.registerAdapter(win, {
    render(request) {
      assertEquals(
        request.owner.featureId,
        featureId,
        "HUB owns the menu slot",
      );
      assertEquals(
        request.descriptor.command,
        "open-hub",
        "only the built-in HUB command",
      );
      assertEquals(request.url, "about:hub", "Core owns the destination");
      return "rendered";
    },
    setEnabled(owner, value) {
      if (value) enabled.push(key(owner));
    },
    remove(request) {
      removed.push(key(request.owner));
    },
    setFallback(reason) {
      fallbacks.push(reason);
    },
  });
  try {
    prefs.clearUserPref(pref);
    assert(!prefs.getBoolPref(pref, false), "no implicit process opt-in");
    await assertFacadeRejects(
      open().then((host) => host.close()),
      "invalid-test-hook",
    );
    assert(!await IOUtils.exists(path), "denied hook creates no journal");
    prefs.setBoolPref(pref, true);
    let host = await open();
    const revision = () => Number(host.diagnostics().revision);
    const stage = async (fixture: typeof first) => {
      const bytes = await sign(fixture);
      const verified = await verifySignedFeaturePackage(bytes, policy);
      const entry = await host.stage(bytes);
      assertEquals(
        entry.packageSha256,
        verified.packageSha256,
        "exact signed envelope",
      );
      assertEquals(entry.sourceSha256, fixture.digest, "exact menu source");
      assertEquals(entry.version, fixture.version, "exact menu version");
      return entry.packageSha256;
    };
    const seen = new Set<number>();
    const active = async (version: string, digest: string, n: number) => {
      const child = await liveMenu(version);
      assert(!seen.has(child.pid), "new PID for each menu activation");
      seen.add(child.pid);
      assertEquals(count(), start + n, "only the admitted menu evaluated");
      assertEquals(
        host.diagnostics().selectedPackageSha256,
        digest,
        "active envelope",
      );
      assertEquals(
        host.diagnostics().selectedHealth,
        "verified",
        "verified menu",
      );
      assertEquals(
        (await readJournal(id, featureId)).lifecycle.selectedDigest,
        digest,
        "durable menu selection",
      );
      const state = registry.diagnosticsForTests;
      assert(
        state.published && state.enabled && !state.pendingAcknowledgements,
        "one acknowledged Core menu",
      );
      assertEquals(enabled.length, n, "one enable per generation");
      assertEquals(new Set(enabled).size, n, "fresh owner per generation");
      assertEquals(
        removed.join(","),
        enabled.slice(0, -1).join(","),
        "only previous menu generations removed",
      );
      return child;
    };
    try {
      // The signature and manifest are valid, but the source differs from
      // the only menu implementation admitted by the isolated child.
      const unpinned = await sign(second, second.source + " ");
      const verified = await verifySignedFeaturePackage(unpinned, policy);
      const rejectInactive = async () => {
        const journal = await IOUtils.read(path);
        const evaluations = count();
        await assertFacadeRejects(host.stage(unpinned), "package-unavailable");
        assert(
          !host.metadata().some((entry) =>
            entry.packageSha256 === verified.packageSha256
          ),
          "unpinned package not admitted",
        );
        assert(
          bytesEqual(journal, await IOUtils.read(path)),
          "unpinned package leaves persisted intent untouched",
        );
        assertEquals(count(), evaluations, "no evaluation on pin mismatch");
        assertEquals(menuChildren().length, 0, "no child on pin mismatch");
      };
      await rejectInactive();
      assertEquals(
        fallbacks.at(-1),
        "verification-failed",
        "first pin mismatch leaves a Core HUB command",
      );
      const v1 = await stage(first);
      assertEquals(
        (await host.install("install", revision(), v1)).status,
        "succeeded",
        "install v1",
      );
      assertEquals(count(), start, "gate, stage and install inert");
      assertEquals(menuChildren().length, 0, "no process until enable");
      assertEquals(
        (await host.enable("enable", revision())).status,
        "succeeded",
        "enable v1",
      );
      const initial = await active(first.version, v1, 1);
      assertEquals(fallbacks.at(-1), null, "enabled menu replaces fallback");
      const before = await IOUtils.read(path);
      for (
        const bytes of [
          await sign(second, first.source),
          unpinned,
          await sign(broken),
          await sign(second, second.source, []),
          await sign(second, second.source, ["hub-pages"]),
          await sign(second, second.source, ["app-menu", "hub-pages"]),
        ]
      ) {
        const valid = await verifySignedFeaturePackage(bytes, policy);
        await assertFacadeRejects(host.stage(bytes), "package-unavailable");
        assert(
          !host.metadata().some((entry) =>
            entry.packageSha256 === valid.packageSha256
          ),
          "unrecognized menu not admitted",
        );
        assert(
          bytesEqual(before, await IOUtils.read(path)),
          "rejection leaves journal untouched",
        );
        assertEquals(count(), start + 1, "rejected menu never evaluated");
        assertEquals(fallbacks.at(-1), null, "healthy menu keeps ownership");
        assert(
          (await liveMenu(first.version)).proc === initial.proc &&
            registry.diagnosticsForTests.enabled && !removed.length &&
            enabled.length === 1,
          "original child and command survive rejection",
        );
      }
      const v2 = await stage(second);
      assertEquals(count(), start + 1, "v2 staging inert");
      assertEquals(
        (await host.update("update", revision(), v2)).status,
        "succeeded",
        "update v2",
      );
      await exited(initial);
      const updated = await active(second.version, v2, 2);
      assertEquals(
        (await host.rollback("rollback", revision())).status,
        "succeeded",
        "rollback v1",
      );
      await exited(updated);
      const restored = await active(first.version, v1, 3);
      await host.close();
      await exited(restored);

      // Replay the exact bytes captured in this synthetic test root. The
      // window-policy publication retry must not expand to a signed menu.
      assertEquals(committed.length, 1, "one v2 commit before publication");
      await IOUtils.write(path, committed[0]);
      host = await signedModule.reopenSignedFeatureHostForTests(
        id,
        featureId,
        true,
        authorization,
        { isolatedWindowPolicyForTests: true },
      );
      const fallback = await active(first.version, v1, 4);
      assertEquals(
        (await readJournal(id, featureId)).highWater?.packageSha256,
        v2,
        "fallback preserves v2 release floor",
      );
      assertEquals(
        (await host.disable("disable", revision())).status,
        "succeeded",
        "disable menu",
      );
      await exited(fallback);
      assertEquals(menuChildren().length, 0, "no remaining menu process");
      assertEquals(count(), start + 4, "disable does not evaluate");
      assertEquals(
        (await readJournal(id, featureId)).lifecycle.desiredEnabled,
        false,
        "durable disable",
      );
      assertEquals(
        removed.join(","),
        enabled.join(","),
        "all menu owners released exactly once",
      );
      const state = registry.diagnosticsForTests;
      assert(
        !state.staged && !state.published && !state.enabled &&
          !state.pendingAcknowledgements,
        "Core menu lease released",
      );
      assertEquals(fallbacks.at(-1), null, "an explicit stop leaves no button");
      await rejectInactive();
      assertEquals(fallbacks.at(-1), null, "pin mismatch preserves user stop");

      assertEquals(
        (await host.enable("before-child-loss", revision())).status,
        "succeeded",
        "reactivate the signed menu",
      );
      const lost = await active(first.version, v1, 5);
      const actor = lost.proc.getExistingActor("NRWindowPolicyProcess");
      assert(
        actor && lost.proc.canSend && menuChildren()[0] === lost.proc &&
          lost.proc.osPid === lost.pid && lost.proc.childID === lost.childID,
        "still the dedicated menu child verified above",
      );
      const offset = fallbacks.length;
      // Retire only this test actor without a host transaction. Core must
      // observe the failed heartbeat and restore access on its own.
      assertEquals(await actor.sendQuery("Stop"), true, "child retired");
      await exited(lost);
      const deadline = Date.now() + 8000;
      while (!(await readJournal(id, featureId)).lifecycle.blockedReason) {
        if (Date.now() >= deadline) {
          throw new Error("signed menu quarantine was not recorded");
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
      assertEquals(
        removed.join(","),
        enabled.join(","),
        "failed menu owner released exactly once",
      );
      assertEquals(
        fallbacks.slice(offset).join(","),
        "recovery-unavailable",
        "Core restores the built-in command without another facade call",
      );
      assertEquals(host.diagnostics().blocked, true, "lost child quarantined");
      assertEquals(menuChildren().length, 0, "no replacement child");
      assertEquals(count(), start + 5, "no automatic menu re-evaluation");
    } finally {
      await host.close();
    }
    assertEquals(fallbacks.at(-1), null, "close releases the fallback");
  } finally {
    if (saved === undefined) prefs.clearUserPref(pref);
    else prefs.setBoolPref(pref, saved);
    connection.dispose();
    await removeTestRoots(id);
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("M3cSignedIsolatedMenu.test.mts", [{
    name:
      "isolated signed HUB menu admits exact opted-in pins and retains Core ownership",
    fn: testSignedIsolatedMenu,
  }]);
}
