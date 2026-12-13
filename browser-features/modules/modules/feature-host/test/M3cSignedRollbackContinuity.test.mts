// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { runTests } from "../../../../chrome/test/utils/test_harness.ts";
import {
  assert,
  assertEquals,
  assertFacadeRejects,
  bytesEqual,
  createSigningAuthority,
  hostModule,
  journalFile,
  readJournal,
  removeTestRoots,
  signedModule,
  signedPackage,
  testId,
} from "./M3cSignedExecutionAcceptance.test.mts";
import type { Host } from "./M3cSignedExecutionAcceptance.types.ts";
import { openTestWindow } from "./WindowPolicyTestUtils.ts";

const { SessionStore } = ChromeUtils.importESModule(
  "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
);
const { getFeatureWindowIdentity } = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/WindowIdentity.sys.mjs",
) as typeof import("../WindowIdentity.sys.mts");

async function testSignedRollbackContinuity(): Promise<void> {
  const id = testId();
  const featureId = "m3c-rollback-continuity";
  const oldKey = { ...await createSigningAuthority(), keyId: "retired-key" };
  const currentKey = await createSigningAuthority();
  const old = await signedPackage({ featureId, authority: oldKey });
  const current = await signedPackage({
    featureId,
    authority: currentKey,
    releaseSequence: 2,
  });
  const policy = current.authorization.policy;
  const win = await openTestWindow(false);
  const browser = win.gBrowser;
  const original = browser.selectedTab;
  const key = "floorp-test-rollback-" + id;
  let host: Host | undefined;
  try {
    host = await signedModule.createSignedFeatureHostForTests(
      id,
      featureId,
      true,
      {
        ...current.authorization,
        policy: {
          ...policy,
          trustedKeys: [
            ...old.authorization.policy.trustedKeys,
            ...policy.trustedKeys,
          ],
        },
      },
    );
    const revision = () => {
      const value = host?.diagnostics().revision;
      assert(typeof value === "number", "numeric host revision");
      return value;
    };
    const first = await host.stage(old.bytes);
    assertEquals(
      (await host.install("install-first", 0, first.packageSha256)).status,
      "succeeded",
      "install first package",
    );
    assertEquals(
      (await host.enable("enable-first", revision())).status,
      "succeeded",
      "first package earns health proof",
    );
    SessionStore.setCustomTabValue(original, key, "before-update");
    const second = await host.stage(current.bytes);
    assertEquals(
      (await host.update("update-second", revision(), second.packageSha256))
        .status,
      "succeeded",
      "update to the current signer",
    );

    // These opaque Core values exercise SessionStore serialization independently
    // of the package journal. Feature data schema migration is out of scope.
    const created = browser.addTab("about:blank", {
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    });
    browser.selectedTab = created;
    SessionStore.setCustomTabValue(original, key, "after-update");
    SessionStore.setCustomTabValue(created, key, "new-tab");
    const savedValue = (tab: XULElement) => {
      const state = JSON.parse(SessionStore.getTabState(tab)) as {
        extData?: Record<string, string>;
      };
      return state.extData?.[key];
    };
    const assertSession = () => {
      assert(browser.tabs.includes(original), "retain original tab");
      assert(browser.tabs.includes(created), "retain new tab");
      assert(browser.selectedTab === created, "retain post-update selection");
      assertEquals(
        savedValue(original),
        "after-update",
        "retain latest edit on the original tab",
      );
      assertEquals(
        savedValue(created),
        "new-tab",
        "retain post-update tab data",
      );
      assert(
        host?.windowIdsForTests().includes(getFeatureWindowIdentity(win)),
        "the tested window is attached to the running generation",
      );
    };
    assertSession();
    const beforeRollback = hostModule.m0PayloadEvaluationsForTests();
    await assertFacadeRejects(
      host.update("lower-as-update", revision(), first.packageSha256),
      "sequence-too-low",
    );
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      beforeRollback,
      "even the exact LKG cannot be newly admitted as a downgrade",
    );
    assertEquals(
      (await host.rollback("rollback-trusted", revision())).status,
      "succeeded",
      "exact verified rollback is eligible below the floor",
    );
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      beforeRollback + 1,
      "the eligible rollback evaluates exactly once",
    );
    assertSession();
    const rolledBack = await readJournal(id, featureId);
    assertEquals(
      rolledBack.lifecycle.selectedDigest,
      first.packageSha256,
      "exact LKG",
    );
    assertEquals(rolledBack.highWater?.releaseSequence, 2, "unchanged floor");
    assertEquals(
      rolledBack.highWater?.packageSha256,
      second.packageSha256,
      "unchanged identity",
    );
    assertEquals(
      (await host.update("retry-second", revision(), second.packageSha256))
        .status,
      "succeeded",
      "exact current package may be readmitted",
    );
    await host.close();
    host = undefined;

    // The very same rollback digest now has a retired signer. Reopen with
    // only the current key, while leaving both cached packages intact.
    const evaluations = hostModule.m0PayloadEvaluationsForTests();
    host = await signedModule.reopenSignedFeatureHostForTests(
      id,
      featureId,
      true,
      current.authorization,
    );
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      evaluations + 1,
      "reopening evaluates the current package once",
    );
    const reopened = await readJournal(id, featureId);
    assertEquals(
      reopened.lifecycle.selectedDigest,
      second.packageSha256,
      "current active",
    );
    assertEquals(
      reopened.lifecycle.rollbackDigest,
      first.packageSha256,
      "same LKG reference",
    );
    assertEquals(reopened.highWater?.releaseSequence, 2, "reopened floor");
    assertEquals(
      reopened.highWater?.packageSha256,
      second.packageSha256,
      "reopened identity",
    );
    assertSession();
    const path = journalFile(id, featureId).path;
    const before = await IOUtils.read(path);
    await assertFacadeRejects(
      host.rollback("rollback-retired", revision()),
      "package-unavailable",
    );
    assert(
      bytesEqual(before, await IOUtils.read(path)),
      "rejected rollback made no write",
    );
    assertSession();
    const lower = await signedPackage({ featureId, authority: currentKey });
    const staged = await host.stage(lower.bytes);
    await assertFacadeRejects(
      host.update("lower-new-admission", revision(), staged.packageSha256),
      "sequence-too-low",
    );
    assert(
      bytesEqual(before, await IOUtils.read(path)),
      "rejected admission made no write",
    );
    assertEquals(
      hostModule.m0PayloadEvaluationsForTests(),
      evaluations + 1,
      "neither rejected candidate is evaluated",
    );
    assertSession();
  } finally {
    try {
      await host?.close();
      await removeTestRoots(id);
    } finally {
      try {
        for (const tab of browser.tabs) {
          SessionStore.deleteCustomTabValue(tab, key);
        }
      } finally {
        win.close();
      }
    }
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("M3cSignedRollbackContinuity.test.mts", [{
    name:
      "signed rollback preserves post-update tabs and rechecks trust without lowering the floor",
    fn: testSignedRollbackContinuity,
  }]);
}
