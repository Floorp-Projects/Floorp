// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../../chrome/test/utils/test_harness.ts";
import {
  findbarChildren,
  liveFindbarChild,
  openTestWindow,
  waitForFindbarExit,
} from "./WindowPolicyTestUtils.ts";
import { openFindbarDataExperiment } from "./FindbarDataExperiment.ts";

const { m0PayloadEvaluationsForTests } = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/FeatureHost.sys.mjs",
) as typeof import("../FeatureHost.sys.mts");

const { observeFindbarPlacement } = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/FindbarPlacement.sys.mjs",
) as typeof import("../FindbarPlacement.sys.mts");

async function rejected(operation: Promise<unknown>, expected: string) {
  try {
    await operation;
  } catch (error) {
    assertEquals((error as Error).message, expected, "exact refusal");
    return;
  }
  throw new Error("expected refusal: " + expected);
}

// UV-12. The data belongs to a synthetic Core reader contract, not to the
// real searchBarTop preference. Package selection uses the actual pinned host.
export async function testFindbarDataCompatibility(): Promise<void> {
  const win = await openTestWindow(false);
  let trial: Awaited<ReturnType<typeof openFindbarDataExperiment>> | undefined;
  try {
    trial = await openFindbarDataExperiment(win, true);
    const { connect, changeCode, diagnostics, dataPathForTests } = trial;
    const old = connect();
    assertEquals(
      Object.keys(old).sort().join(","),
      "compareAndSet,read",
      "only one bound key",
    );
    assertEquals((await old.read()).status, "missing", "fresh namespace");
    const created = old.compareAndSet(null, 1, null);
    const duplicate = old.compareAndSet(null, 1, false);
    await rejected(duplicate, "VERSION_CONFLICT");
    const first = await created;
    const initial = await old.read();
    assert(
      initial.status === "present" && initial.value === null,
      "null is present",
    );
    await rejected(old.compareAndSet(first, 2, "top"), "INCOMPATIBLE_SCHEMA");
    const upgraded = changeCode("update", "uv12-update");
    const late = old.compareAndSet(first, 1, false);
    assertEquals((await upgraded).status, "succeeded", "compatible upgrade");
    await rejected(late, "FEATURE_RETIRED");
    await rejected(old.read(), "FEATURE_RETIRED");
    const browser = win.gBrowser;
    const original = browser.selectedTab;
    const added = browser.addTab("about:blank", {
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    });
    browser.selectedTab = added;
    const checkTabs = () => {
      assert(browser.tabs.includes(original), "original tab retained");
      assert(browser.tabs.includes(added), "post-update tab retained");
      assert(browser.selectedTab === added, "post-update selection retained");
    };
    const current = connect();
    const second = await current.compareAndSet(first, 1, true);
    await rejected(current.compareAndSet(first, 1, false), "VERSION_CONFLICT");
    const edited = await IOUtils.readUTF8(dataPathForTests);
    const before = m0PayloadEvaluationsForTests();
    assertEquals(
      (await changeCode("rollback", "uv12-compatible")).status,
      "succeeded",
      "reader accepts current data",
    );
    assertEquals(
      m0PayloadEvaluationsForTests(),
      before + 1,
      "old package evaluated once",
    );
    assertEquals(diagnostics().selectedVersion, "v1", "code rolled back");
    assertEquals(
      await IOUtils.readUTF8(dataPathForTests),
      edited,
      "no data rollback",
    );
    const kept = await connect().read();
    assert(
      kept.status === "present" && kept.value === true,
      "compatible edit survived",
    );
    checkTabs();

    assertEquals(
      (await changeCode("update", "uv12-upgrade-again")).status,
      "succeeded",
      "second upgrade",
    );
    const latest = connect();
    const selection = JSON.stringify(diagnostics());
    const count = m0PayloadEvaluationsForTests();
    // Both requests enter before either resolves. Preflight must see this edit.
    const edit = latest.compareAndSet(second, 2, "browser-default");
    const rollback = changeCode("rollback", "uv12-incompatible");
    const third = await edit;
    await rejected(rollback, "INCOMPATIBLE_SCHEMA");
    assertEquals(
      m0PayloadEvaluationsForTests(),
      count,
      "no incompatible evaluation",
    );
    assertEquals(
      JSON.stringify(diagnostics()),
      selection,
      "no host write or switch",
    );
    const saved = await latest.read();
    assert(
      saved.status === "present" && saved.schemaVersion === 2 &&
        saved.value === "browser-default" && saved.revision === third,
      "latest edit retained",
    );
    await rejected(
      latest.compareAndSet(third, 1, false),
      "INCOMPATIBLE_SCHEMA",
    );
    checkTabs();
  } finally {
    try {
      await trial?.close();
    } finally {
      win.close();
    }
  }
}

export async function testFindbarDataLimits(): Promise<void> {
  const win = await openTestWindow(false);
  let trial: Awaited<ReturnType<typeof openFindbarDataExperiment>> | undefined;
  try {
    const count = m0PayloadEvaluationsForTests();
    await rejected(openFindbarDataExperiment(win, false), "SCOPE_DENIED");
    const privateWin = await openTestWindow(true);
    try {
      await rejected(
        openFindbarDataExperiment(privateWin, true),
        "SCOPE_DENIED",
      );
    } finally {
      privateWin.close();
    }
    assertEquals(
      m0PayloadEvaluationsForTests(),
      count,
      "refused before evaluation",
    );
    trial = await openFindbarDataExperiment(win, true);
    const { read, compareAndSet } = trial.connect();
    const path = trial.dataPathForTests;
    const pending = Array.from({ length: 4 }, () => read());
    await rejected(read(), "busy");
    for (const record of await Promise.all(pending)) {
      assertEquals(record.status, "missing", "admitted reads complete");
    }
    await rejected(
      compareAndSet("x".repeat(513), 1, false),
      "INVALID_ARGUMENT",
    );
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    for (const value of [NaN, undefined, cyclic, {}, "x".repeat(513)]) {
      await rejected(compareAndSet(null, 1, value), "INVALID_ARGUMENT");
    }
    assertEquals(
      (await read()).status,
      "missing",
      "invalid data never created a record",
    );
    let revision = await compareAndSet(null, 1, true);
    const bytes = await IOUtils.readUTF8(path);
    const future = JSON.stringify({ ...JSON.parse(bytes), schemaVersion: 42 });
    for (const raw of [future, '{"bad":', "x".repeat(513)]) {
      await IOUtils.writeUTF8(path, raw);
      const reason = raw === future ? "INCOMPATIBLE_SCHEMA" : "CORRUPT_DATA";
      const record = await read();
      assert(
        record.status === "error" && record.code === reason,
        "invalid record classified",
      );
      if (raw === future) {
        assertEquals(record.schemaVersion, 42, "known schema reported");
      }
      await rejected(compareAndSet(null, 1, false), reason);
      await rejected(trial.changeCode("update", "uv12-invalid"), reason);
      assertEquals(
        await IOUtils.readUTF8(path),
        raw,
        "original bytes unchanged",
      );
    }
    await IOUtils.remove(path);
    await rejected(compareAndSet(revision, 1, false), "VERSION_CONFLICT");
    await IOUtils.writeUTF8(path, bytes);
    for (let index = 1; index < 8; index++) {
      revision = await compareAndSet(revision, 1, false);
    }
    const atLimit = await IOUtils.readUTF8(path);
    await rejected(compareAndSet(revision, 1, true), "RATE_LIMITED");
    assertEquals(await IOUtils.readUTF8(path), atLimit, "bounded write budget");
  } finally {
    try {
      await trial?.close();
    } finally {
      win.close();
    }
  }
}

// UV-05/15. Interrupt only the disposable stage, after a real flush.
async function testIncompleteStage() {
  const win = await openTestWindow(false);
  let trial: Awaited<ReturnType<typeof openFindbarDataExperiment>> | undefined;
  try {
    let fault: "short" | "other" | null = null;
    let touched = 0;
    trial = await openFindbarDataExperiment(win, true, async () => {
      if (!fault) return;
      const [stage] = await pending();
      const data = await IOUtils.readUTF8(stage);
      const changed = fault === "short"
        ? data.slice(0, -1)
        : data.replace('"value":true', '"value":null');
      assert(
        changed !== data &&
          (fault !== "other" || changed.length === data.length),
        "distinct staged bytes",
      );
      await IOUtils.writeUTF8(stage, changed, { flush: true });
      touched++;
    });
    const { dataPathForTests: path, connect, diagnostics } = trial;
    const directory = PathUtils.parent(path);
    if (!directory) throw new Error("missing trial directory");
    const pending = async () =>
      (await IOUtils.getChildren(directory))
        .filter((name) => name.startsWith(path + ".") && name.endsWith(".tmp"));
    const data = connect();
    const selected = win.gBrowser.selectedTab;
    const state = JSON.stringify(diagnostics());
    let revision: string | null = null;
    for (const exists of [false, true]) {
      if (exists) revision = await data.compareAndSet(null, 1, false);
      const before = exists ? await IOUtils.readUTF8(path) : null;
      for (const issue of ["short", "other"] as const) {
        fault = issue;
        await rejected(data.compareAndSet(revision, 1, true), "UNAVAILABLE");
        fault = null;
        assertEquals(
          await IOUtils.exists(path),
          exists,
          "the incomplete file was never published",
        );
        if (exists) {
          assertEquals(
            await IOUtils.readUTF8(path),
            before,
            "previous record unchanged",
          );
        }
        assertEquals((await pending()).length, 0, "no staged bytes retained");
        assertEquals(
          JSON.stringify(diagnostics()),
          state,
          "same active registration",
        );
        assert(win.gBrowser.selectedTab === selected, "selection unchanged");
      }
    }
    assertEquals(touched, 4, "creation and update were both interrupted");
    const next = await data.compareAndSet(revision, 1, true);
    const result = await data.read();
    assert(
      result.status === "present" && result.revision === next &&
        result.value === true,
      "same connection can still write after storage recovers",
    );
  } finally {
    try {
      await trial?.close();
    } finally {
      win.close();
    }
  }
}

async function testConcurrentSaves() {
  const win = await openTestWindow(false);
  let trial: Awaited<ReturnType<typeof openFindbarDataExperiment>> | undefined;
  try {
    let interfere: (() => Promise<void>) | null = null;
    trial = await openFindbarDataExperiment(win, true, async () => {
      const action = interfere;
      interfere = null;
      if (action) await action();
    });
    const { connect, dataPathForTests: path, diagnostics } = trial;
    const connection = connect();
    const state = JSON.stringify(diagnostics());
    const tab = win.gBrowser.selectedTab;
    const revision = Services.uuid.generateUUID().toString().slice(1, -1)
      .toLowerCase();
    const initial = JSON.stringify({ schemaVersion: 1, revision, value: true });
    for (
      const [expected, replacement, reason] of [
        [null, initial, "VERSION_CONFLICT"],
        [revision, null, "VERSION_CONFLICT"],
        [revision, initial.replace("true", "null"), "VERSION_CONFLICT"],
        [revision, "{", "CORRUPT_DATA"],
        [revision, '{"schemaVersion":3}', "INCOMPATIBLE_SCHEMA"],
      ] as const
    ) {
      if (expected !== null) await IOUtils.writeUTF8(path, initial);
      interfere = async () => {
        if (replacement === null) await IOUtils.remove(path);
        else await IOUtils.writeUTF8(path, replacement);
      };
      await rejected(connection.compareAndSet(expected, 1, false), reason);
      assert(!interfere, "another writer reached the comparison boundary");
      const current = await IOUtils.exists(path)
        ? await IOUtils.readUTF8(path)
        : null;
      assertEquals(current, replacement, "competing result preserved");
      assertEquals(JSON.stringify(diagnostics()), state, "same selection");
      assert(
        win.gBrowser.selectedTab === tab,
        "original tab is still selected",
      );
    }
    await IOUtils.remove(path);
    const created = await connection.compareAndSet(null, 1, null);
    const updated = await connection.compareAndSet(created, 1, true);
    const value = await connection.read();
    assert(
      value.status === "present" && value.value === true &&
        value.revision === updated && created !== updated,
      "fresh create and update still succeed",
    );
  } finally {
    try {
      await trial?.close();
    } finally {
      win.close();
    }
  }
}

async function testFindbarDataRevocation() {
  const win = await openTestWindow(false);
  const values: (string | null)[] = [];
  const off = observeFindbarPlacement(win, (value) => values.push(value));
  let trial: Awaited<ReturnType<typeof openFindbarDataExperiment>> | undefined;
  try {
    trial = await openFindbarDataExperiment(win, true);
    const { connect, diagnostics, changeCode, dataPathForTests } = trial;
    const connection = connect();
    const revision = await connection.compareAndSet(null, 1, true);
    const bytes = await IOUtils.readUTF8(dataPathForTests);
    assertEquals((await connection.read()).status, "present", "live read");
    assertEquals(values.join(), ",top", "only v1 published");
    const count = m0PayloadEvaluationsForTests();
    const snapshot = JSON.stringify(diagnostics());
    const { gBrowser } = win;
    const tabs = Array.from(gBrowser.tabs);
    const selected = gBrowser.selectedTab;
    const key = "nora.startup.mode";
    const previous = Services.prefs.getStringPref(key);
    const had = Services.prefs.prefHasUserValue(key);

    // Both transitions occur before the queue runs even its first operation.
    const queued = Promise.allSettled([
      connection.compareAndSet(revision, 1, false),
      connection.read(),
      changeCode("update", "uv05-retired-data"),
    ]);
    try {
      Services.prefs.setStringPref(key, "release");
    } finally {
      if (had) Services.prefs.setStringPref(key, previous);
      else Services.prefs.clearUserPref(key);
    }
    for (const result of await queued) {
      assert(
        result.status === "rejected" &&
          result.reason.message === "SCOPE_DENIED",
        "an admitted operation cannot outlive a permission interruption",
      );
    }
    await rejected(connection.read(), "SCOPE_DENIED");
    await rejected(
      connection.compareAndSet(revision, 1, false),
      "SCOPE_DENIED",
    );
    await rejected(changeCode("update", "uv05-after-denial"), "SCOPE_DENIED");
    await rejected(changeCode("rollback", "uv05-no-reader"), "SCOPE_DENIED");
    await rejected(Promise.resolve().then(connect), "SCOPE_DENIED");
    assertEquals(await IOUtils.readUTF8(dataPathForTests), bytes, "no edit");
    assertEquals(
      JSON.stringify(diagnostics()),
      snapshot,
      "selection preserved",
    );
    assertEquals(m0PayloadEvaluationsForTests(), count, "no new evaluation");
    assertEquals(values.join(), ",top", "no registry change");
    assert(
      tabs.length === gBrowser.tabs.length &&
        tabs.every((tab, i) => gBrowser.tabs[i] === tab) &&
        gBrowser.selectedTab === selected,
      "tabs, order and selection unchanged",
    );
    await trial.close();
    assertEquals(values.join(), ",top,", "cleanup still releases v1 once");
    assert(!await IOUtils.exists(dataPathForTests), "disposable data removed");
  } finally {
    try {
      await trial?.close();
    } finally {
      off();
      win.close();
    }
  }
}

// UV-05 / UV-18. Retired calls must not occupy a single one of the
// four slots available to the newly published owner.
async function testRetiredDataPressure(isolated: boolean) {
  const pref = "nora.dev.findbar_placement_process";
  const previous = Services.prefs.prefHasUserValue(pref)
    ? Services.prefs.getBoolPref(pref)
    : undefined;
  assertEquals(findbarChildren().length, 0, "no existing Findbar child");
  try {
    Services.prefs.setBoolPref(pref, isolated);
    await exerciseRetiredDataPressure(isolated);
  } finally {
    if (previous === undefined) Services.prefs.clearUserPref(pref);
    else Services.prefs.setBoolPref(pref, previous);
  }
}

async function exerciseRetiredDataPressure(isolated: boolean) {
  const win = await openTestWindow(false);
  const values: unknown[] = [];
  const off = observeFindbarPlacement(win, (value) => values.push(value));
  let trial: Awaited<ReturnType<typeof openFindbarDataExperiment>> | undefined;
  try {
    let inspect: (() => Promise<void>) | undefined;
    trial = await openFindbarDataExperiment(win, true, undefined, async () => {
      await inspect?.();
    });
    const { connect, diagnostics, dataPathForTests, changeCode } = trial;
    if (!isolated) {
      assertEquals(
        findbarChildren().length,
        0,
        "in-process control has no dedicated child",
      );
    }
    let owner = isolated ? await liveFindbarChild("v1") : undefined;
    const first = connect();
    const revision = await first.compareAndSet(null, 1, true);
    const { gBrowser } = win;
    const original = gBrowser.selectedTab;
    const selected = gBrowser.addTab("about:blank", {
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    });
    gBrowser.selectedTab = selected;
    assert(
      original !== selected && gBrowser.selectedTab === selected,
      "two distinct live tabs before update",
    );
    const tabs = [original, selected];
    assert(
      gBrowser.tabs.length === 2 &&
        tabs.every((tab, i) => gBrowser.tabs[i] === tab && tab.linkedBrowser),
      "both tabs connected in order",
    );
    const tabStates = tabs.map((tab) => ({
      linkedBrowser: tab.linkedBrowser,
      hidden: tab.hidden,
      pinned: tab.pinned,
    }));
    const tabStateIntact = () =>
      tabs.every((tab, i) =>
        tab.linkedBrowser === tabStates[i].linkedBrowser &&
        tab.hidden === tabStates[i].hidden && tab.pinned === tabStates[i].pinned
      );
    assertEquals(values.join(), ",top", "only v1 published before pressure");
    const dir = PathUtils.parent(dataPathForTests);
    if (!dir) throw new Error("missing test directory");
    const file = PathUtils.join(dir, "state.json");
    const bytes = await IOUtils.readUTF8(dataPathForTests);
    const retired = [first];
    for (const op of ["update", "rollback"] as const) {
      const phases: string[] = [];
      let stagedID: number | undefined;
      // Pause the real transaction after its journal writes, without
      // advancing the queue holding this very update.
      inspect = async () => {
        const before = diagnostics();
        const phase = before.pending?.phase ?? before.lastOutcome?.status;
        if (
          phase !== "OLD_STOPPED" && phase !== "CANDIDATE_READY" &&
          phase !== "committed_pending_publish"
        ) return;
        if (owner) {
          if (phase === "OLD_STOPPED") {
            await waitForFindbarExit(owner);
            assertEquals(
              findbarChildren().length,
              0,
              "no policy child before launch",
            );
          } else {
            const child = await liveFindbarChild(op === "update" ? "v2" : "v1");
            assert(
              !owner.proc.canSend && child.childID !== owner.childID &&
                child.pid !== owner.pid,
              phase + " new, unpublished child separate from the retired child",
            );
            if (phase === "CANDIDATE_READY") stagedID = child.childID;
            else {assertEquals(
                child.childID,
                stagedID,
                "same candidate through commit",
              );}
          }
          assertEquals(values.at(-1), null, phase + " no active placement");
        }
        const journal = await IOUtils.readUTF8(file);
        const placements = values.slice();
        const stale = retired[retired.length - 1];
        const requests = Promise.all([
          rejected(Promise.resolve().then(connect), "FEATURE_RETIRED"),
          rejected(stale.read(), "FEATURE_RETIRED"),
          rejected(stale.compareAndSet(revision, 1, false), "FEATURE_RETIRED"),
        ]);
        const ready = await Promise.race([
          requests.then(() => true),
          new Promise<false>((resolve) =>
            Services.tm.dispatchToMainThread(() => resolve(false))
          ),
        ]);
        assert(
          ready,
          phase + " refuses without waiting for the update to finish",
        );
        assertEquals(
          JSON.stringify(diagnostics()),
          JSON.stringify(before),
          phase + " selection intact",
        );
        assertEquals(
          await IOUtils.readUTF8(file),
          journal,
          phase + " journal byte-identical",
        );
        assertEquals(
          await IOUtils.readUTF8(dataPathForTests),
          bytes,
          phase + " keeps the last user edit",
        );
        assertEquals(
          values.join(),
          placements.join(),
          phase + " registration unchanged",
        );
        assert(
          gBrowser.selectedTab === selected &&
            tabStateIntact() && tabs.length === gBrowser.tabs.length &&
            tabs.every((tab, i) => gBrowser.tabs[i] === tab),
          phase + " tabs unchanged",
        );
        // The first stop record precedes the write reserving an attempt.
        // Both must reject all three requests, including after reservation.
        const attempt = before.attempt;
        if (!attempt) throw new Error("missing activation attempt at " + phase);
        const attempted = attempt.attemptedDigests;
        const target = before.pending?.targetDigest ?? before.selectedDigest;
        assertEquals(
          attempt.targetDigest,
          target,
          phase + " tracks this exact candidate",
        );
        assertEquals(
          attempt.rejectedDigests.length,
          0,
          phase + " no rejection in the success control",
        );
        if (attempted.length) {
          assertEquals(attempted[0], target, phase + " reservation matches");
        }
        phases.push(phase + "-" + attempted.length);
      };
      assertEquals(
        (await changeCode(op, "uv05-pressure-" + op)).status,
        "succeeded",
        op + " published",
      );
      inspect = undefined;
      assertEquals(
        phases.join(),
        "OLD_STOPPED-0,OLD_STOPPED-1,CANDIDATE_READY-1,committed_pending_publish-1",
        op + " all unpublished boundaries",
      );
      if (owner) {
        await waitForFindbarExit(owner);
        const nextOwner = await liveFindbarChild(op === "update" ? "v2" : "v1");
        assert(
          nextOwner.childID !== owner.childID && nextOwner.pid !== owner.pid &&
            nextOwner.childID === stagedID,
          op + " publishes only the verified candidate",
        );
        owner = nextOwner;
      }
      assertEquals(
        values.join(),
        op === "update"
          ? ",top,,browser-default"
          : ",top,,browser-default,,top",
        op + " publishes exactly one placement after retiring its predecessor",
      );
      const current = connect();
      const state = JSON.stringify(diagnostics());
      const journal = await IOUtils.readUTF8(file);
      const placements = values.slice();
      const requests = Array.from({ length: 16 }, (_, index) => {
        const stale = retired[index % retired.length];
        return Math.floor(index / retired.length) % 2 === 0
          ? stale.read()
          : stale.compareAndSet(revision, 1, false);
      });
      const reads = Array.from({ length: 4 }, () => current.read());
      const [denials, successes] = await Promise.all([
        Promise.allSettled(requests),
        Promise.allSettled(reads),
        rejected(current.read(), "busy"),
      ]);
      assertEquals(
        successes.filter((r) =>
          r.status === "fulfilled" && r.value.status === "present" &&
          r.value.revision === revision && r.value.value === true
        ).length,
        4,
        op + " preserves the full active quota",
      );
      assertEquals(
        denials.filter((r) =>
          r.status === "rejected" && r.reason.message === "FEATURE_RETIRED"
        ).length,
        16,
        op + " rejects every stale generation before queueing",
      );
      assertEquals(
        JSON.stringify(diagnostics()),
        state,
        op + " keeps the selected generation",
      );
      assertEquals(
        await IOUtils.readUTF8(dataPathForTests),
        bytes,
        op + " data unchanged",
      );
      assertEquals(
        await IOUtils.readUTF8(file),
        journal,
        op + " journal unchanged",
      );
      assertEquals(
        values.join(),
        placements.join(),
        op + " no placement notification",
      );
      assert(
        gBrowser.selectedTab === selected &&
          tabStateIntact() && tabs.length === gBrowser.tabs.length &&
          tabs.every((tab, i) => gBrowser.tabs[i] === tab),
        op + " no tab mutation",
      );
      if (owner) {
        const after = await liveFindbarChild(op === "update" ? "v2" : "v1");
        assert(
          after.proc === owner.proc && after.childID === owner.childID &&
            after.pid === owner.pid,
          op + " stale pressure preserves the published owner",
        );
      }
      retired.push(current);
    }
    const live = connect();
    const next = await live.compareAndSet(revision, 1, false);
    const read = await live.read();
    assert(
      next !== revision && read.status === "present" &&
        read.revision === next && read.value === false,
      "current writer still commits",
    );
    if (owner) {
      await trial.close();
      assertEquals(
        values.join(),
        ",top,,browser-default,,top,",
        "final registration withdrawn exactly once",
      );
      await waitForFindbarExit(owner);
      assertEquals(
        findbarChildren().length,
        0,
        "final child released after real active edit",
      );
    }
  } finally {
    off();
    try {
      await trial?.close();
    } finally {
      win.close();
    }
  }
}

// UV-05/11. An interrupted publication must not admit a data client
// while the host is awaiting the failed candidate's stop.
async function testFailedPublicationRetiresData() {
  const win = await openTestWindow(false);
  let trial: Awaited<ReturnType<typeof openFindbarDataExperiment>> | undefined;
  let off: (() => void) | undefined;
  try {
    trial = await openFindbarDataExperiment(win, true);
    const { connect, changeCode, dataPathForTests } = trial;
    const original = connect();
    await original.compareAndSet(null, 1, true);
    const saved = await IOUtils.readUTF8(dataPathForTests);
    const selected = win.gBrowser.selectedTab;
    const notices: (string | null)[] = [];
    let refusal = "not attempted";
    off = observeFindbarPlacement(win, (value) => {
      notices.push(value);
      if (value !== "browser-default") return;
      // The observer unwinds synchronously. Run before the asynchronous
      // deactivate hook can finish, without waiting on the data queue.
      void Promise.resolve().then(() => {
        try {
          connect();
          refusal = "admitted";
        } catch (error) {
          refusal = (error as Error).message;
        }
      });
      throw new Error("interrupt v2 publication");
    });
    const outcome = await changeCode("update", "uv11-data-stop");
    assertEquals(outcome.status, "failed_quarantined", "no fallback");
    assertEquals(refusal, "FEATURE_RETIRED", "no client during stop");
    assertEquals(notices.join(), "top,,browser-default,", "one withdrawal");
    await rejected(original.read(), "FEATURE_RETIRED");
    await rejected(Promise.resolve().then(connect), "FEATURE_RETIRED");
    assertEquals(await IOUtils.readUTF8(dataPathForTests), saved, "same data");
    assert(win.gBrowser.selectedTab === selected, "same selected tab");
  } finally {
    off?.();
    try {
      await trial?.close();
    } finally {
      win.close();
    }
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("FindbarDataCompatibility.test.mts", [
    {
      name: "A failed publication retires data access before cleanup completes",
      fn: testFailedPublicationRetiresData,
    },
    {
      name:
        "Interrupted Findbar writes preserve the current record and permit a fresh retry",
      fn: testIncompleteStage,
    },
    {
      name:
        "Retired data clients cannot crowd out current work across update and rollback",
      fn: () => testRetiredDataPressure(false),
    },
    {
      name:
        "Unpublished Findbar processes and retired clients cannot change tabs, registration or current data",
      fn: () => testRetiredDataPressure(true),
    },
    {
      name: "Findbar rollback checks current data and keeps new edits and tabs",
      fn: testFindbarDataCompatibility,
    },
    {
      name:
        "Findbar test storage denies private access and preserves unsupported records",
      fn: testFindbarDataLimits,
    },
    {
      name:
        "Findbar CAS preserves a competing creation, edit, deletion or unreadable record",
      fn: testConcurrentSaves,
    },
    {
      name: "Findbar data operations cannot reuse a retired runtime grant",
      fn: testFindbarDataRevocation,
    },
  ]);
}
