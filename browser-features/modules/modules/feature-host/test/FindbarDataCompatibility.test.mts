// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../../chrome/test/utils/test_harness.ts";
import { openTestWindow } from "./WindowPolicyTestUtils.ts";
import { openFindbarDataExperiment } from "./FindbarDataExperiment.ts";

const { m0PayloadEvaluationsForTests } = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/FeatureHost.sys.mjs",
) as typeof import("../FeatureHost.sys.mts");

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

export async function runAllTests(): Promise<void> {
  await runTests("FindbarDataCompatibility.test.mts", [
    {
      name: "Findbar rollback checks current data and keeps new edits and tabs",
      fn: testFindbarDataCompatibility,
    },
    {
      name:
        "Findbar test storage denies private access and preserves unsupported records",
      fn: testFindbarDataLimits,
    },
  ]);
}
