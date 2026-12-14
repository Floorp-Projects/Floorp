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
  encoder,
  hostModule,
  interruptAtCacheRead,
  journalFile,
  readJournal,
  removeTestRoots,
  signedModule,
  testId,
} from "./M3cSignedExecutionAcceptance.test.mts";
import type { Hooks } from "./M3cSignedExecutionAcceptance.types.ts";
import { openTestWindow } from "./WindowPolicyTestUtils.ts";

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

function children() {
  return ChromeUtils.getAllDOMProcesses().filter((proc) =>
    proc.canSend &&
    /^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/.test(proc.remoteType)
  );
}

async function waitForChildren(n: number) {
  const deadline = Date.now() + 8000;
  while (children().length !== n) {
    if (Date.now() >= deadline) throw new Error("Findbar child count " + n);
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}

// UV-12 / UV-22. Only this test owns these bytes. The live setting and
// production storage are outside the synthetic reader contract.
export async function testSignedSchema(
  lateEdit?:
    | "upgrade"
    | "unreadable"
    | "revoked-fallback"
    | "revoked-publication"
    | "ready"
    | "committed"
    | "close-ready"
    | "close-committed"
    | "lower"
    | "equivocation"
    | "install"
    | "update"
    | "rollback",
): Promise<void> {
  const { featureId, fixtures } = FINDBAR_PLACEMENT_DEFINITION;
  const firstKey = { ...await createSigningAuthority(), keyId: "schema-first" };
  const currentKey = {
    ...await createSigningAuthority(),
    keyId: "schema-current",
  };
  const old = authorizationFor(firstKey, featureId);
  const current = authorizationFor(currentKey, featureId);
  const firstPolicy = { ...old.policy, allowedCapabilities: [featureId] };
  const authorization = {
    ...old,
    policy: {
      ...firstPolicy,
      trustedKeys: [...firstPolicy.trustedKeys, ...current.policy.trustedKeys],
    },
  };
  const id = testId();
  const path = journalFile(id, featureId).path;
  const setting = (schemaVersion: number, value: boolean | string) =>
    encoder.encode(
      JSON.stringify({ schemaVersion, revision: testId(), value }),
    );
  let data: Uint8Array | null = null;
  let reads = 0;
  let stall = false;
  let failRead = false;
  let duringRead: (() => Promise<void>) | undefined;
  let onWrite: Hooks["afterDurableWriteForTests"];
  const hooks: Hooks = {
    isolatedWindowPolicyForTests: true,
    afterDurableWriteForTests: lateEdit
      ? (snapshot) => onWrite?.(snapshot)
      : undefined,
    readFindbarDataForTests: () => {
      reads++;
      if (failRead) return Promise.reject(new Error("data unavailable"));
      if (stall) return new Promise<never>(() => {});
      if (duringRead) {
        const snapshot = data?.slice() ?? null;
        const close = duringRead;
        duringRead = undefined;
        return close().then(() => snapshot);
      }
      return Promise.resolve(data);
    },
  };
  for (const other of [featureId, "back-button-visibility"]) {
    await assertFacadeRejects(
      signedModule.createSignedFeatureHostForTests(
        id,
        other,
        true,
        {
          ...authorization,
          policy: {
            ...authorization.policy,
            featureId: other,
            allowedCapabilities: [other],
          },
        },
        { ...hooks, isolatedWindowPolicyForTests: other !== featureId },
      ),
      "invalid-test-hook",
    );
    assert(
      !journalFile(id, other).exists(),
      "wrong scope refused before writing",
    );
  }
  assertEquals(reads, 0, "no access outside isolated Findbar");
  let host = await signedModule.createSignedFeatureHostForTests(
    id,
    featureId,
    true,
    authorization,
    hooks,
  );
  const stage = async (version: "v1" | "v2", key: typeof firstKey) => {
    const { source, compatibility } = fixtures[version];
    const bytes = await signFeaturePackage(
      {
        featureId,
        version,
        compatibility,
        releaseSequence: version === "v1" ? 1 : 2,
      },
      source,
      key.keyId,
      key.keyPair.privateKey,
    );
    return (await host.stage(bytes)).packageSha256;
  };
  const revision = () => Number(host.diagnostics().revision);
  const count = hostModule.m0PayloadEvaluationsForTests;
  const values: (string | null)[] = [];
  const rejectInactive = async (
    operation: "install" | "update" | "rollback",
    target: string,
    floor = target,
  ) => {
    // Inactive commands only cross PREPARED. Changing the synthetic
    // record there must not select a reader which can no longer use it.
    const tx = "inactive-edit";
    const rev = revision();
    const previous = (await readJournal(id, featureId)).lifecycle;
    assertEquals(previous.desiredEnabled, false, "starts inactive");
    const evaluations = count();
    const publications = JSON.stringify(values);
    const beforeReads = reads;
    let editedAt = -1;
    data = setting(1, true);
    const edit = setting(operation === "update" ? 3 : 2, "top");
    onWrite = (snapshot) => {
      const pending = snapshot.pending as Record<string, unknown> | null;
      if (pending?.txId !== tx || pending.phase !== "PREPARED") return;
      assertEquals(pending.targetDigest, target, "prepared intended reader");
      editedAt = reads;
      data = edit.slice();
    };
    const submit = () =>
      operation === "rollback"
        ? host.rollback(tx, rev)
        : host[operation](tx, rev, target);
    const result = await submit();
    assert(editedAt > beforeReads, "preflight ran before the edit");
    assertEquals(
      result.status,
      "failed_restored",
      "reject incompatible reader",
    );
    assert(reads > editedAt, "current bytes checked after PREPARED");
    const journal = await readJournal(id, featureId);
    assertEquals(
      journal.highWater?.packageSha256,
      floor,
      "release floor retained",
    );
    for (
      const key of [
        "desiredEnabled",
        "selectedDigest",
        "selectedHealth",
        "rollbackDigest",
        "pending",
        "attempt",
        "blockedReason",
      ]
    ) {
      assertEquals(journal.lifecycle[key], previous[key], "preserve " + key);
    }
    const stored = await IOUtils.read(path);
    const consulted = reads;
    await host.close();
    host = await signedModule.reopenSignedFeatureHostForTests(
      id,
      featureId,
      true,
      authorization,
      hooks,
    );
    assertEquals(
      (await submit()).status,
      "failed_restored",
      "retry after reopen",
    );
    assertEquals(host.diagnostics().desiredEnabled, false, "stays inactive");
    assertEquals(reads, consulted, "no second attempt");
    assert(
      bytesEqual(await IOUtils.read(path), stored),
      "journal not rewritten",
    );
    assert(bytesEqual(data, edit), "preserve edited bytes");
    assertEquals(count(), evaluations, "no evaluation");
    assertEquals(JSON.stringify(values), publications, "no publication");
    await waitForChildren(0);
  };
  const checkProviderStop = async () => {
    assertEquals(
      host.diagnostics().blockCategory,
      "unexpected",
      "provider fault remains distinct from a storage failure",
    );
    assertEquals(values.at(-1), null, "placement released before close");
    assertEquals(host.windowIdsForTests().length, 0, "all windows detached");
    const { evidence } = host.cleanupDiagnosticsForTests();
    assert(
      !evidence.includes("runtime-still-owned") &&
        !evidence.includes("window-admission-pending") &&
        !evidence.includes("window-detach-pending") &&
        !evidence.includes("signed-window-cleanup-pending"),
      "no live generation or pending window work before close",
    );
    await waitForChildren(0);
  };
  let win: Window | undefined;
  let peer: Window | undefined;
  let stop: (() => void) | undefined;
  try {
    win = await openTestWindow(false);
    await win.delayedStartupPromise;
    if (lateEdit === "close-ready" || lateEdit === "close-committed") {
      peer = await openTestWindow(false);
      await peer.delayedStartupPromise;
    }
    const browser = win.gBrowser;
    const original = browser.selectedTab;
    stop = observeFindbarPlacement(win, (value) => values.push(value));
    const first = await stage("v1", firstKey);
    if (lateEdit === "install") {
      await rejectInactive("install", first);
      return;
    }
    assertEquals(
      (await host.install("install", revision(), first)).status,
      "succeeded",
      "v1 installed",
    );
    if (lateEdit === "update") {
      await rejectInactive("update", await stage("v2", currentKey));
      return;
    }
    assertEquals(
      (await host.enable("enable", revision())).status,
      "succeeded",
      "v1 enabled",
    );
    assertEquals(values.at(-1), "top", "v1 active");
    data = setting(1, false);
    const second = await stage("v2", currentKey);
    if (lateEdit === "revoked-publication") {
      const target = win;
      const before = data.slice();
      const tabs = Array.from(browser.tabs);
      const mode = "nora.startup.mode";
      const saved = Services.prefs.prefHasUserValue(mode)
        ? Services.prefs.getStringPref(mode)
        : undefined;
      const peerValues: (string | null)[] = [];
      const snapshots: (string | null)[] = [];
      const off = observeFindbarPlacement(target, (value) => {
        if (value !== "browser-default") return;
        try {
          Services.prefs.setStringPref(mode, "release");
        } finally {
          if (saved === undefined) Services.prefs.clearUserPref(mode);
          else Services.prefs.setStringPref(mode, saved);
        }
        // Restoring the pref does not authorize the interrupted operation.
        observeFindbarPlacement(target, (next) => snapshots.push(next))();
      });
      const offPeer = observeFindbarPlacement(
        target,
        (value) => peerValues.push(value),
      );
      try {
        const result = await host.update(
          "expire-on-publication",
          revision(),
          second,
        );
        assertEquals(
          result.status,
          "failed_quarantined",
          "interrupted signed publication fails",
        );
        await waitForChildren(0);
        assertEquals(
          host.windowIdsForTests().length,
          0,
          "the rejected owner released every window",
        );
        assertEquals(
          JSON.stringify(values.slice(-3)),
          JSON.stringify([null, "browser-default", null]),
          "the first observer interrupted v2 during publication",
        );
        const journal = await readJournal(id, featureId);
        assertEquals(
          journal.highWater?.packageSha256,
          second,
          "the committed release floor is preserved",
        );
        assertEquals(
          journal.lifecycle.selectedDigest,
          second,
          "no unrequested downgrade",
        );
        assert(
          bytesEqual(data, before) && browser.selectedTab === original &&
            browser.tabs.length === tabs.length && tabs.every((tab, index) =>
              browser.tabs[index] === tab
            ),
          "current data and tabs are unchanged",
        );
        assertEquals(
          JSON.stringify(snapshots),
          "[null]",
          "a restored Runtime does not reauthorize a pending signed update",
        );
        assertEquals(
          JSON.stringify(peerValues),
          JSON.stringify(["top", null, null]),
          "the later observer receives only the two withdrawals after v1",
        );
      } finally {
        offPeer();
        off();
      }
      return;
    }
    assertEquals(
      (await host.update("upgrade", revision(), second)).status,
      "succeeded",
      "v2 reads schema 1",
    );
    assertEquals(values.at(-1), "browser-default", "v2 active");
    const added = browser.addTab("about:blank", {
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    });
    browser.selectedTab = added;
    const session = () => {
      assert(browser.tabs.includes(original), "original tab retained");
      assert(browser.tabs.includes(added), "new tab retained");
      assert(browser.selectedTab === added, "post-update selection retained");
    };
    if (lateEdit === "lower" || lateEdit === "equivocation") {
      // Both signers remain trusted. The release floor alone rules out
      // these updates, even if the current record cannot be read.
      const lower = lateEdit === "lower";
      const other = lower
        ? await stage("v1", currentKey)
        : await stage("v2", firstKey);
      assert(other !== first && other !== second, "distinct signed envelope");
      const edit = setting(2, "top");
      data = edit.slice();
      const saved = await IOUtils.read(path);
      const journal = await readJournal(id, featureId);
      assertEquals(journal.highWater?.releaseSequence, 2, "v2 release floor");
      assertEquals(journal.highWater?.packageSha256, second, "floor identity");
      assertEquals(journal.lifecycle.rollbackDigest, first, "exact v1 LKG");
      const rev = revision();
      const consulted = reads;
      const evaluations = count();
      const publications = JSON.stringify(values);
      await waitForChildren(1);
      const [proc] = children();
      const { osPid, childID } = proc;
      const actor = proc.getActor("NRWindowPolicyProcess");
      assertEquals(await actor.sendQuery("Health"), "v2", "v2 serving");
      failRead = true;
      // The exact LKG is eligible only via rollback, never as an update.
      for (const target of lower ? [other, first] : [other]) {
        const tx = target === first ? "lkg-as-update" : "update-" + lateEdit;
        await assertFacadeRejects(
          host.update(tx, rev, target),
          lower ? "sequence-too-low" : "sequence-equivocation",
        );
        assertEquals(reads, consulted, "no access to current data");
        assertEquals(count(), evaluations, "no candidate evaluation");
        assertEquals(revision(), rev, "no revision consumed");
        assertEquals(
          host.queryOutcome(tx),
          "outcome_unknown_or_expired",
          "rejected before PREPARED",
        );
        assert(
          bytesEqual(await IOUtils.read(path), saved),
          "journal unchanged",
        );
        assert(bytesEqual(data, edit), "latest schema 2 edit preserved");
        assertEquals(
          host.diagnostics().blocked,
          false,
          "healthy v2 not blocked",
        );
        assertEquals(
          JSON.stringify(values),
          publications,
          "no publication change",
        );
        assert(
          children().length === 1 && children()[0] === proc &&
            proc.osPid === osPid && proc.childID === childID &&
            await actor.sendQuery("Health") === "v2",
          "same healthy v2 child",
        );
        session();
      }
      return;
    }
    if (lateEdit === "rollback") {
      assertEquals(
        (await host.disable("stop", revision())).status,
        "succeeded",
        "disable v2",
      );
      await waitForChildren(0);
      await rejectInactive("rollback", first, second);
      session();
      return;
    }
    data = setting(1, true);
    const latest = data.slice();
    const before = count();
    const beforeRead = reads;
    if (lateEdit) {
      // Preflight sees schema 1. A close can finish after the reader
      // captures that revision but before it returns the captured bytes.
      await waitForChildren(1);
      const oldChild = children()[0]!.childID;
      const edited = setting(2, "top");
      const marker = values.length;
      let readsAtEdit = -1;
      const ready = lateEdit === "ready" || lateEdit === "close-ready";
      const committed = lateEdit === "committed" ||
        lateEdit === "close-committed";
      const afterEvaluation = ready || committed;
      onWrite = (snapshot) => {
        if (readsAtEdit !== -1) return;
        const pending = snapshot.pending as Record<string, unknown> | null;
        if (committed) {
          const outcome = snapshot.lastOutcome as
            | Record<string, unknown>
            | null;
          if (
            pending !== null || outcome?.txId !== "late-edit" ||
            outcome.status !== "committed_pending_publish"
          ) return;
          assertEquals(snapshot.selectedDigest, first, "v1 already committed");
        } else {
          const phase = ready ? "CANDIDATE_READY" : "OLD_STOPPED";
          if (pending?.txId !== "late-edit" || pending.phase !== phase) return;
          assertEquals(pending.op, "rollback", "rollback in progress");
          assertEquals(pending.targetDigest, first, "v1 is the candidate");
          assertEquals(snapshot.selectedDigest, second, "v2 still selected");
        }
        const attempt = snapshot.attempt as { attemptedDigests: string[] };
        if (afterEvaluation) {
          assertEquals(attempt.attemptedDigests.join(), first, "v1 attempted");
          assertEquals(count(), before + 1, "one staged candidate");
        } else {
          assertEquals(
            attempt.attemptedDigests.length,
            0,
            "no attempted reader",
          );
          assertEquals(count(), before, "no early candidate evaluation");
        }
        assertEquals(values.at(-1), null, "v2 placement released");
        const closing = peer;
        if (closing) {
          const peerId = getFeatureWindowIdentity(closing);
          assert(host.windowIdsForTests().includes(peerId), "peer attached");
          duringRead = async () => {
            closing.close();
            data = edited.slice();
            readsAtEdit = reads;
            const deadline = Date.now() + 1400;
            for (;;) {
              const { evidence } = host.cleanupDiagnosticsForTests();
              if (
                closing.closed && !host.windowIdsForTests().includes(peerId) &&
                !evidence.includes("window-detach-pending") &&
                !evidence.includes("signed-window-cleanup-pending")
              ) break;
              if (Date.now() >= deadline) throw new Error("peer still owned");
              await new Promise<void>((resolve) => setTimeout(resolve, 10));
            }
          };
          return;
        }
        readsAtEdit = reads;
        data = edited.slice();
        stall = lateEdit === "unreadable";
      };
      if (lateEdit === "unreadable") {
        await assertFacadeRejects(
          host.rollback("late-edit", revision()),
          "provider-unexpected",
        );
        stall = false;
        assert(
          readsAtEdit > beforeRead && reads > readsAtEdit,
          "current data read attempted after stopping v2",
        );
        assert(
          host.diagnostics().blocked,
          "unknown data prevents further activation",
        );
        assertEquals(count(), before, "no v1 or fallback evaluation");
        assertEquals(values.at(-1), null, "placement remains released");
        await waitForChildren(0);
        const pending = (await readJournal(id, featureId)).lifecycle.pending;
        assert(
          pending !== null && typeof pending === "object" &&
            "txId" in pending &&
            pending.txId === "late-edit" && "phase" in pending &&
            pending.phase === "OLD_STOPPED",
          "interrupted transition retained for recovery",
        );
        assert(bytesEqual(data, edited), "unreadable data preserved");
        await checkProviderStop();
        session();
        return;
      }
      if (lateEdit === "revoked-fallback") {
        // OLD_STOPPED changes the data to schema 2, ruling out v1. Only
        // the fallback verification now needs to read the v2 envelope.
        let readsAtLoss = -1;
        const outcome = await interruptAtCacheRead(
          id,
          featureId,
          second,
          () => {
            const pref = "nora.startup.mode";
            const had = Services.prefs.prefHasUserValue(pref);
            const mode = Services.prefs.getStringPref(pref, "");
            try {
              Services.prefs.setStringPref(pref, "release");
              readsAtLoss = reads;
            } finally {
              if (had) Services.prefs.setStringPref(pref, mode);
              else Services.prefs.clearUserPref(pref);
            }
          },
          () => host.rollback("late-edit", revision()),
        );
        assert(
          readsAtEdit > beforeRead && readsAtLoss > readsAtEdit,
          "v1 checked the updated record before fallback lost permission",
        );
        assertEquals(reads, readsAtLoss, "revoked fallback cannot read data");
        assertEquals(outcome.status, "failed_quarantined", "no active owner");
        assertEquals(outcome.selectedVersion, second, "v2 remains selected");
        assertEquals(count(), before, "neither reader evaluated");
        assertEquals(
          JSON.stringify(values.slice(marker)),
          "[null]",
          "old placement released without transient publication",
        );
        await waitForChildren(0);
        assertEquals(
          host.windowIdsForTests().length,
          0,
          "all windows detached",
        );
        const { lifecycle, highWater } = await readJournal(id, featureId);
        const attempt = lifecycle.attempt as Record<string, unknown>;
        assertEquals(
          JSON.stringify(attempt.attemptedDigests),
          JSON.stringify([first]),
          "only v1 consumed an attempt",
        );
        assertEquals(
          JSON.stringify(attempt.rejectedDigests),
          "[]",
          "loss of permission does not disqualify v2",
        );
        const receipt = lifecycle.lastOutcome as Record<string, unknown>;
        assert(
          host.diagnostics().blocked && lifecycle.blockedReason &&
            lifecycle.pending === null && lifecycle.selectedDigest === second &&
            receipt.txId === "late-edit" &&
            receipt.status === "failed_quarantined" &&
            highWater?.packageSha256 === second &&
            highWater.releaseSequence === 2,
          "durable quarantine preserves the selection and release floor",
        );
        assert(bytesEqual(data, edited), "schema 2 edit retained");
        session();
        return;
      }
      const outcome = await host.rollback("late-edit", revision());
      assert(readsAtEdit > beforeRead, "schema 1 checked before the edit");
      if (committed) {
        assertEquals(
          outcome.status,
          "failed_quarantined",
          "unsafe publication",
        );
        assert(reads > readsAtEdit, "checked the edit after commit");
        assertEquals(outcome.selectedVersion, first, "commit not rolled back");
        assertEquals(count(), before + 1, "no second activation");
        assertEquals(
          JSON.stringify(values.slice(marker)),
          "[null]",
          "no transient publication after commit",
        );
        await waitForChildren(0);
        assertEquals(host.windowIdsForTests().length, 0, "no attached windows");
        const blocked = await readJournal(id, featureId);
        const receipt = blocked.lifecycle.lastOutcome as Record<
          string,
          unknown
        >;
        assert(
          host.diagnostics().blocked &&
            blocked.lifecycle.blockedReason === "post-commit-data-rejected" &&
            blocked.lifecycle.selectedDigest === first &&
            blocked.lifecycle.pending === null &&
            receipt.txId === "late-edit" &&
            receipt.status === "failed_quarantined" &&
            blocked.highWater?.packageSha256 === second &&
            blocked.highWater.releaseSequence === 2,
          "quarantine retains the committed selection and release floor",
        );
        assert(bytesEqual(data, edited), "post-commit edit preserved");
        session();
        return;
      }
      assertEquals(
        outcome.status,
        "failed_restored",
        "v1 cannot read the late edit",
      );
      assert(reads > readsAtEdit, "data checked again after the edit");
      assertEquals(outcome.selectedVersion, second, "exact v2 restored");
      if (ready) {
        assertEquals(count(), before + 2, "one staged v1 and one restored v2");
      } else {
        assertEquals(count(), before + 1, "only the restored v2 evaluated");
      }
      assertEquals(
        JSON.stringify(values.slice(marker)),
        JSON.stringify([null, "browser-default"]),
        "no transient v1 publication",
      );
      await waitForChildren(1);
      const child = children()[0]!;
      assert(
        child.childID !== oldChild && child.osPid > 0 &&
          child.osPid !== Services.appinfo.processID &&
          await child.getActor("NRWindowPolicyProcess").sendQuery("Health") ===
            "v2",
        "healthy replacement v2 child",
      );
      const restored = await readJournal(id, featureId);
      assert(
        restored.lifecycle.selectedDigest === second &&
          restored.lifecycle.pending === null &&
          restored.lifecycle.attempt === null &&
          restored.highWater?.packageSha256 === second &&
          restored.highWater.releaseSequence === 2 &&
          !host.diagnostics().blocked,
        "terminal v2 selection and release floor retained",
      );
      assert(bytesEqual(data, edited), "late schema 2 edit preserved");
      session();
      return;
    }
    assertEquals(
      (await host.rollback("compatible", revision())).status,
      "succeeded",
      "v1 reads the latest schema 1 edit",
    );
    assert(reads > beforeRead, "compatible rollback checked the latest edit");
    assertEquals(count(), before + 1, "one v1 evaluation");
    assertEquals(values.at(-1), "top", "compatible rollback published");
    const rolled = await readJournal(id, featureId);
    assertEquals(
      rolled.lifecycle.selectedDigest,
      first,
      "exact previous package",
    );
    assertEquals(
      rolled.highWater?.packageSha256,
      second,
      "release floor retained",
    );
    assert(bytesEqual(data, latest), "edit not rolled back with code");
    session();
    const lower = await stage("v1", currentKey);
    assert(lower !== first, "distinct release below the floor");
    const floor = await IOUtils.read(path);
    await assertFacadeRejects(
      host.update("lower", revision(), lower),
      "sequence-too-low",
    );
    assertEquals(count(), before + 1, "no evaluation of new lower release");
    assert(
      bytesEqual(await IOUtils.read(path), floor),
      "release floor unchanged",
    );
    assertEquals(
      (await host.update("upgrade-again", revision(), second)).status,
      "succeeded",
      "exact v2 readmitted",
    );
    assertEquals(count(), before + 2, "one v2 evaluation");
    assertEquals(values.at(-1), "browser-default", "v2 is active again");
    await waitForChildren(1);
    const [proc] = children();
    const { osPid: pid, childID } = proc;
    const actor = proc.getActor("NRWindowPolicyProcess");
    assert(
      pid > 0 && pid !== Services.appinfo.processID && childID > 0,
      "dedicated v2 child",
    );
    assertEquals(await actor.sendQuery("Health"), "v2", "healthy v2");
    const saved = await IOUtils.read(path);
    const publications = JSON.stringify(values);
    const evaluations = count();
    const schema2 = setting(2, "top");
    for (
      const [input, code] of [
        [schema2, "incompatible-data"],
        [encoder.encode("{"), "corrupt-data"],
        [setting(1, "top"), "corrupt-data"],
        [new Uint8Array(513), "corrupt-data"],
      ] as const
    ) {
      data = input.slice();
      const previousReads = reads;
      await assertFacadeRejects(
        host.rollback("rollback-" + code, revision()),
        code,
      );
      assert(reads > previousReads, "rollback consulted current bytes");
      assert(bytesEqual(data, input), "original data preserved");
      assert(bytesEqual(await IOUtils.read(path), saved), "journal unchanged");
      assertEquals(count(), evaluations, "no candidate evaluation");
      assertEquals(
        host.diagnostics().blocked,
        false,
        "reader rejection is local",
      );
      assertEquals(
        JSON.stringify(values),
        publications,
        "no transient publication",
      );
      assertEquals(
        host.diagnostics().selectedPackageSha256,
        second,
        "v2 still selected",
      );
      assert(
        children().length === 1 && children()[0] === proc &&
          proc.osPid === pid &&
          proc.childID === childID && await actor.sendQuery("Health") === "v2",
        "same healthy v2 child",
      );
      session();
    }

    // An inaccessible record is not an empty record. The host must
    // refuse the command and the administrative close must still drain.
    stall = true;
    await assertFacadeRejects(
      host.rollback("unreadable", revision()),
      "provider-unexpected",
    );
    stall = false;
    assertEquals(
      host.diagnostics().blocked,
      true,
      "uncertain data blocks further activation",
    );
    assertEquals(count(), evaluations, "no evaluation on read deadline");
    assert(
      bytesEqual(await IOUtils.read(path), saved),
      "read deadline leaves journal intact",
    );
    assertEquals(
      host.queryOutcome("unreadable"),
      "outcome_unknown_or_expired",
      "no PREPARED transaction for the failed preflight",
    );
    await checkProviderStop();
    session();

    // Positive control: the very same schema 2 bytes are valid for v2.
    data = schema2.slice();
    await host.close();
    await waitForChildren(0);
    const beforeReopen = reads;
    host = await signedModule.reopenSignedFeatureHostForTests(
      id,
      featureId,
      true,
      authorization,
      hooks,
    );
    assert(reads > beforeReopen, "reopen checked current bytes");
    assertEquals(count(), evaluations + 1, "trusted v2 reads schema 2");
    assertEquals(values.at(-1), "browser-default", "trusted v2 published");
    const healthy = await readJournal(id, featureId);
    assertEquals(healthy.lifecycle.selectedDigest, second, "exact v2 selected");
    assertEquals(healthy.lifecycle.rollbackDigest, first, "exact v1 fallback");
    assert(bytesEqual(data, schema2), "schema 2 survives trusted reopen");
    session();

    // Remove only the v2 signer. The v1 rollback bytes and key remain
    // valid but the old reader cannot accept the latest edit.
    await host.close();
    await waitForChildren(0);
    assertEquals(values.at(-1), null, "placement released on close");
    const closed = JSON.stringify(values);
    const previousReads = reads;
    host = await signedModule.reopenSignedFeatureHostForTests(
      id,
      featureId,
      true,
      { ...old, policy: firstPolicy },
      hooks,
    );
    const blocked = await readJournal(id, featureId);
    assert(reads > previousReads, "recovery checked the old data reader");
    assertEquals(host.diagnostics().blocked, true, "no eligible fallback");
    assertEquals(
      blocked.lifecycle.blockedReason,
      "recovery-fallback-rejected",
      "durable quarantine",
    );
    assertEquals(
      blocked.highWater?.packageSha256,
      second,
      "recovery retained release floor",
    );
    assertEquals(blocked.highWater?.releaseSequence, 2, "no sequence rollback");
    const attempt = blocked.lifecycle.attempt as {
      rejectedDigests: string[];
      attemptedDigests: string[];
    };
    assertEquals(
      attempt.rejectedDigests.join(),
      [second, first].join(),
      "both rejected before evaluation",
    );
    assertEquals(
      attempt.attemptedDigests.length,
      0,
      "no attempt consumed by evaluation",
    );
    assertEquals(count(), evaluations + 1, "no evaluation on revoked reopen");
    assertEquals(children().length, 0, "no active policy process");
    assertEquals(JSON.stringify(values), closed, "no publication on reopen");
    assert(bytesEqual(data, schema2), "schema 2 data preserved");
    session();
  } finally {
    stop?.();
    try {
      await host.close();
      await removeTestRoots(id);
    } finally {
      if (peer && !peer.closed) peer.close();
      win?.close();
    }
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("M3cSignedSchema.test.mts", [
    {
      name:
        "UV-12/22 signed rollback and recovery preserve newer Findbar data and tabs",
      fn: testSignedSchema,
    },
    ...(["lower", "equivocation"] as const).map((kind) => ({
      name: `UV-12/22 refuse ${kind} before a failed data read can retire v2`,
      fn: () => testSignedSchema(kind),
    })),
    {
      name: "UV-12/22 signed rollback checks edits made after OLD_STOPPED",
      fn: () => testSignedSchema("upgrade"),
    },
    {
      name: "UV-12/15/22 no fallback on a read fault after OLD_STOPPED",
      fn: () => testSignedSchema("unreadable"),
    },
    {
      name:
        "UV-05/12/22/26 losing the fallback grant after OLD_STOPPED preserves v2",
      fn: () => testSignedSchema("revoked-fallback"),
    },
    {
      name: "UV-05/07/26 interrupt signed delivery on transient Runtime loss",
      fn: () => testSignedSchema("revoked-publication"),
    },
    {
      name: "UV-12/22 restore v2 after a schema edit at CANDIDATE_READY",
      fn: () => testSignedSchema("ready"),
    },
    {
      name: "UV-12/22 withhold v1 after a schema edit before publication",
      fn: () => testSignedSchema("committed"),
    },
    {
      name: "UV-06/12/22 recheck after a peer closes during precommit read",
      fn: () => testSignedSchema("close-ready"),
    },
    {
      name: "UV-06/12/22 recheck after a peer closes during prepublish read",
      fn: () => testSignedSchema("close-committed"),
    },
    ...(["install", "update", "rollback"] as const).map((op) => ({
      name: `UV-12/13/22 inactive ${op} checks schema edits at PREPARED`,
      fn: () => testSignedSchema(op),
    })),
  ]);
}
