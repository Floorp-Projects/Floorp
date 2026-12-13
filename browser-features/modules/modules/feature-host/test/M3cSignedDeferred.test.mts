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
  const { featureId, fixtures } = FINDBAR_PLACEMENT_DEFINITION;
  const main = currentNormalWindow();
  const message = Services.locale.appLocaleAsBCP47.startsWith("ja")
    ? "閉じたウィンドウの処理中だったため、更新を見送りました。自動では再試行しません。"
    : "The update was deferred while closing a window. It won’t retry automatically.";
  function checkNotice(expected: boolean, phase: string) {
    const popup = main.document.querySelector(
      "#floorp-feature-recovery > menupopup",
    );
    const view = main.document.defaultView;
    assert(popup && view, phase + ": Core recovery menu");
    popup.dispatchEvent(new view.Event("popupshowing", { bubbles: true }));
    const prefix = "floorp-feature-recovery-update-deferred-";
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
  let writes = 0;
  const host = await signedModule.createSignedFeatureHostForTests(
    id,
    featureId,
    true,
    { ...auth, policy: { ...auth.policy, allowedCapabilities: [featureId] } },
    {
      isolatedWindowPolicyForTests: true,
      afterDurableWriteForTests: () => {
        writes++;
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
  const release = Promise.withResolvers<void>();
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
    const original = await child("v1");
    const second = await stage("v2", 2);
    const expected = revision();
    const txId = "deferred-update";
    const update = () => host.update(txId, expected, second);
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
      await assertFacadeRejects(update(), "update-deferred-window-cleanup");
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
        first,
        "v1 still selected",
      );
      const retained = await child("v1");
      assert(
        retained.proc === original.proc && retained.pid === original.pid &&
          retained.childID === original.childID,
        "same healthy v1 owner",
      );
      assert(
        host.windowIdsForTests().includes(mainId) &&
          !host.windowIdsForTests().includes(closingId),
        "only closed window detached",
      );
      assert(detaching(), "deferral returned before cleanup or timeout");
    } finally {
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
      '[null,"top"]',
      "no transient release or replacement",
    );
    assertEquals(
      (await update()).status,
      "succeeded",
      "explicit retry accepted",
    );
    checkNotice(false, "successful retry clears the notice");
    await until(() => !original.proc.canSend, "v1 process released");
    const current = await child("v2");
    assert(current.childID !== original.childID, "fresh generation");
    assertEquals((await update()).status, "succeeded", "terminal replay");
    checkNotice(false, "terminal replay leaves the notice cleared");
    assertEquals(count(), evaluations + 1, "one v2 evaluation");
    assertEquals(
      (await readJournal(id, featureId)).highWater?.packageSha256,
      second,
      "new release floor",
    );
    assertEquals(
      JSON.stringify(values),
      '[null,"top",null,"browser-default"]',
      "one v2 publication",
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
  }]);
}
