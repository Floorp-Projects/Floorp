// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { runTests } from "../../../../chrome/test/utils/test_harness.ts";
import { signFeaturePackage } from "../package/FeaturePackageVerifier.ts";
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
import {
  currentNormalWindow,
  openTestWindow,
} from "./WindowPolicyTestUtils.ts";

const { FINDBAR_PLACEMENT_DEFINITION, observeFindbarPlacement } = ChromeUtils
  .importESModule(
    "resource://noraneko/modules/feature-host/FindbarPlacement.sys.mjs",
  ) as typeof import("../FindbarPlacement.sys.mts");
const { getFeatureWindowIdentity } = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/WindowIdentity.sys.mjs",
) as typeof import("../WindowIdentity.sys.mts");
const { setTimeout } = ChromeUtils.importESModule(
  "resource://gre/modules/Timer.sys.mjs",
);

async function until(condition: () => boolean, label: string) {
  const deadline = Date.now() + 8000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error("timeout: " + label);
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
}

async function child(version: string) {
  const live = ChromeUtils.getAllDOMProcesses().filter((proc) =>
    proc.canSend &&
    /^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/.test(proc.remoteType)
  );
  assertEquals(live.length, 1, "exactly one Findbar child");
  const [proc] = live;
  const { osPid: pid, childID } = proc;
  assert(
    pid > 0 && pid !== Services.appinfo.processID && childID > 0,
    "dedicated child",
  );
  assertEquals(
    await proc.getActor("NRWindowPolicyProcess").sendQuery("Health"),
    version,
    "healthy " + version,
  );
  return { proc, pid, childID };
}

export async function testSignedDeferred(): Promise<void> {
  await exerciseDeferred("update");
}

export async function testDeferredProviderFault(): Promise<void> {
  await exerciseDeferred("provider-fault");
}

export async function testDeferredRollback(): Promise<void> {
  await exerciseDeferred("rollback");
}

async function exerciseDeferred(
  scenario: "update" | "provider-fault" | "rollback",
): Promise<void> {
  const providerFault = scenario === "provider-fault";
  const rollback = scenario === "rollback";
  const { featureId, fixtures } = FINDBAR_PLACEMENT_DEFINITION;
  const main = currentNormalWindow();
  const ja = Services.locale.appLocaleAsBCP47.startsWith("ja");
  const message = rollback
    ? ja
      ? "閉じたウィンドウの処理中だったため、以前の版への復帰を見送りました。自動では再試行しません。"
      : "The rollback was deferred while closing a window. It won’t retry automatically."
    : ja
    ? "閉じたウィンドウの処理中だったため、更新を見送りました。自動では再試行しません。"
    : "The update was deferred while closing a window. It won’t retry automatically.";
  function checkNotice(expected: boolean, phase: string, win = main) {
    const popup = win.document.querySelector(
      "#floorp-feature-recovery > menupopup",
    );
    const view = win.document.defaultView;
    assert(popup && view, phase + ": Core recovery menu");
    popup.dispatchEvent(new view.Event("popupshowing", { bubbles: true }));
    const operation = rollback ? "rollback" : "update";
    const prefix = "floorp-feature-recovery-" + operation + "-deferred-";
    const other = rollback ? "update" : "rollback";
    assert(
      !popup.querySelector(
        '[id^="floorp-feature-recovery-' + other + '-deferred-"]',
      ),
      phase + ": no deferral for the other operation",
    );
    const notices = popup.querySelectorAll(`[id^="${prefix}"]`);
    assertEquals(notices.length, expected ? 1 : 0, phase);
    if (!expected) return;
    const item = notices[0];
    assertEquals(item.id, prefix + featureId, phase + ": Findbar notice");
    assertEquals(item.localName, "menuitem", phase + ": menu item");
    assertEquals(item.getAttribute("disabled"), "true", phase + ": read only");
    assertEquals(
      item.getAttribute("label"),
      featureId + " — " + message,
      phase + ": fixed update notice",
    );
  }
  const authority = await createSigningAuthority();
  const auth = authorizationFor(authority, featureId);
  const id = testId();
  const release = Promise.withResolvers<void>();
  let expectDeferral = false;
  let writes = 0;
  let failRead = false;
  const host = await signedModule.createSignedFeatureHostForTests(
    id,
    featureId,
    true,
    { ...auth, policy: { ...auth.policy, allowedCapabilities: [featureId] } },
    {
      isolatedWindowPolicyForTests: true,
      readFindbarDataForTests: providerFault
        ? () =>
          failRead
            ? Promise.reject(new Error("synthetic read failure"))
            : Promise.resolve(null)
        : undefined,
      afterDurableWriteForTests: () => {
        writes++;
        // If PREPARED unexpectedly reaches disk, let the disposal finish
        // so that the test reports the premature write, not a stop timeout.
        if (expectDeferral) release.resolve();
      },
    },
  );
  const stage = async (version: "v1" | "v2", releaseSequence: number) => {
    const { source, compatibility } = fixtures[version];
    const bytes = await signFeaturePackage(
      { featureId, version, releaseSequence, compatibility },
      source,
      authority.keyId,
      authority.keyPair.privateKey,
    );
    return (await host.stage(bytes)).packageSha256;
  };
  const revision = () => Number(host.diagnostics().revision);
  const detaching = () =>
    host.cleanupDiagnosticsForTests().evidence.includes(
      "window-detach-pending",
    );
  const values: (string | null)[] = [];
  const stop = observeFindbarPlacement(main, (value) => values.push(value));
  let closing: Window | undefined;
  try {
    closing = await openTestWindow(false);
    const closingId = getFeatureWindowIdentity(closing);
    const mainId = getFeatureWindowIdentity(main);
    const first = await stage("v1", 1);
    assertEquals(
      (await host.install("install", revision(), first)).status,
      "succeeded",
      "install v1",
    );
    const enableRevision = revision();
    assertEquals(
      (await host.enable("enable", enableRevision)).status,
      "succeeded",
      "enable v1",
    );
    await until(
      () => host.windowIdsForTests().includes(closingId),
      "second window admitted",
    );
    assert(
      host.windowIdsForTests().includes(mainId),
      "surviving window admitted",
    );
    const initial = await child("v1");
    const second = await stage("v2", 2);
    if (rollback) {
      assertEquals(
        (await host.update("advance", revision(), second)).status,
        "succeeded",
        "advance to v2",
      );
      await until(() => !initial.proc.canSend, "first owner retired");
      assertEquals(
        (await readJournal(id, featureId)).lifecycle.rollbackDigest,
        first,
        "verified v1 rollback remains eligible",
      );
    }
    const original = rollback ? await child("v2") : initial;
    const expected = revision();
    const txId = rollback ? "deferred-rollback" : "deferred-update";
    const request = () =>
      rollback
        ? host.rollback(txId, expected)
        : host.update(txId, expected, second);
    const journal = journalFile(id, featureId).path;
    const saved = await IOUtils.read(journal);
    const before = writes;
    const count = hostModule.m0PayloadEvaluationsForTests;
    const evaluations = count();
    let disposing = false;
    await host.registerWindowCleanupForTests(closingId, () => {
      disposing = true;
      return release.promise;
    });
    closing.close();
    await until(() => disposing && detaching(), "real window disposer entered");
    try {
      checkNotice(false, "cleanup alone does not defer an update");
      expectDeferral = true;
      const deferred = request();
      await deferred.catch(() => {});
      assertEquals(writes, before, "no PREPARED during window cleanup");
      await assertFacadeRejects(deferred, "update-deferred-window-cleanup");
      checkNotice(true, "rejected update");
      checkNotice(true, "reopening the menu does not duplicate the notice");
      await assertFacadeRejects(
        host.update("stale", enableRevision, second),
        "stale_revision",
      );
      checkNotice(true, "stale revision preserves the notice");
      assertEquals(
        (await host.enable("enable", enableRevision)).status,
        "succeeded",
        "exact replay still wins",
      );
      checkNotice(true, "enable replay preserves the notice");
      assertEquals(
        host.queryOutcome(txId),
        "outcome_unknown_or_expired",
        "no recorded transaction",
      );
      assertEquals(revision(), expected, "unchanged revision");
      assertEquals(
        host.diagnostics().selectedPackageSha256,
        rollback ? second : first,
        "existing version still selected",
      );
      const retained = await child(rollback ? "v2" : "v1");
      assert(
        retained.proc === original.proc && retained.pid === original.pid &&
          retained.childID === original.childID,
        "same healthy owner",
      );
      assert(
        host.windowIdsForTests().includes(mainId) &&
          !host.windowIdsForTests().includes(closingId),
        "only closed window detached",
      );
      assert(detaching(), "deferral returned before cleanup or timeout");
    } finally {
      expectDeferral = false;
      release.resolve();
    }
    await until(() => !detaching(), "closed window cleanup completed");
    checkNotice(true, "completed cleanup still requires explicit retry");
    assertEquals(count(), evaluations, "no speculative evaluation");
    assertEquals(writes, before, "no automatic update or PREPARED write");
    assert(
      bytesEqual(saved, await IOUtils.read(journal)),
      "unchanged journal and release floor",
    );
    assertEquals(
      JSON.stringify(values),
      rollback ? '[null,"top",null,"browser-default"]' : '[null,"top"]',
      "no transient release or replacement",
    );
    if (providerFault) {
      // Admit another normal window after the deferral. A provider fault
      // on the explicit retry must retire the owner in both windows even
      // though the deferred request never reached PREPARED.
      const peer = await openTestWindow(false);
      let unsubscribe: (() => void) | undefined;
      try {
        await peer.delayedStartupPromise;
        const peerId = getFeatureWindowIdentity(peer);
        const peerValues: (string | null)[] = [];
        unsubscribe = observeFindbarPlacement(peer, (v) => peerValues.push(v));
        await until(
          () =>
            host.windowIdsForTests().includes(peerId) &&
            peerValues.at(-1) === "top",
          "late window admitted under v1",
        );
        checkNotice(true, "late window sees the deferral", peer);
        const released: string[] = [];
        for (const windowId of [mainId, peerId]) {
          await host.registerWindowCleanupForTests(windowId, () => {
            released.push(windowId);
          });
        }
        failRead = true;
        await assertFacadeRejects(request(), "provider-unexpected");
        const state = host.diagnostics();
        assert(
          state.blocked && state.blockCategory === "unexpected" &&
            state.desiredEnabled && state.selectedPackageSha256 === first,
          "provider block preserves the enabled selection",
        );
        assertEquals(revision(), expected, "retry does not change revision");
        assertEquals(writes, before, "no writes on provider failure");
        assertEquals(count(), evaluations, "no fallback or v2 evaluation");
        assertEquals(
          host.queryOutcome(txId),
          "outcome_unknown_or_expired",
          "no receipt for an unprepared retry",
        );
        assert(
          bytesEqual(saved, await IOUtils.read(journal)),
          "failed retry leaves the journal and release floor unchanged",
        );
        checkNotice(false, "provider block clears the original notice");
        checkNotice(false, "provider block clears the late notice", peer);
        assertEquals(values.at(-1), null, "main placement released");
        assertEquals(peerValues.at(-1), null, "late placement released");
        assert(
          released.length === 2 && released.includes(mainId) &&
            released.includes(peerId),
          "each window cleanup ran exactly once before close",
        );
        assertEquals(host.windowIdsForTests().length, 0, "no windows retained");
        await until(() => !original.proc.canSend, "blocked child retired");
      } finally {
        unsubscribe?.();
        peer.close();
      }
      return;
    }
    assertEquals(
      (await request()).status,
      "succeeded",
      "explicit retry accepted",
    );
    checkNotice(false, "successful retry clears the notice");
    await until(() => !original.proc.canSend, "previous process released");
    const current = await child(rollback ? "v1" : "v2");
    assert(current.childID !== original.childID, "fresh generation");
    assertEquals((await request()).status, "succeeded", "terminal replay");
    checkNotice(false, "terminal replay leaves the notice cleared");
    assertEquals(count(), evaluations + 1, "one target evaluation");
    assertEquals(
      host.diagnostics().selectedPackageSha256,
      rollback ? first : second,
      "retry selects only the intended version",
    );
    assertEquals(
      (await readJournal(id, featureId)).highWater?.packageSha256,
      second,
      "v2 release floor even on rollback",
    );
    assertEquals(
      JSON.stringify(values),
      rollback
        ? '[null,"top",null,"browser-default",null,"top"]'
        : '[null,"top",null,"browser-default"]',
      "one target publication",
    );
  } finally {
    release.resolve();
    stop();
    if (closing && !closing.closed) closing.close();
    await host.close();
    await removeTestRoots(id);
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("M3cSignedDeferred.test.mts", [{
    name: "FH-R07 live update waits for explicit retry after window cleanup",
    fn: testSignedDeferred,
  }, {
    name:
      "FH-R07 signed live rollback also waits for explicit retry after window cleanup",
    fn: testDeferredRollback,
  }, {
    name:
      "FH-R06/07 a failed provider retry retires both windows and clears the deferral",
    fn: testDeferredProviderFault,
  }]);
}
