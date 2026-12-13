// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { createRoot, onCleanup } from "solid-js";
import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";
import {
  canCreateInitialWorkspace,
  startWorkspacesAfterRestore,
} from "../utils/workspace-startup.ts";

function startup(failActivation = false) {
  const chrome = Promise.withResolvers<void>();
  const session = Promise.withResolvers<void>();
  const restored = Promise.withResolvers<void>();
  const migration = Promise.withResolvers<void>();
  const migrating = Promise.withResolvers<void>();
  const selectedTab = {} as XULElement;
  const win = {
    closed: false,
    delayedStartupPromise: chrome.promise,
    SessionStore: {
      promiseInitialized: session.promise,
      promiseAllWindowsRestored: restored.promise,
    },
    gBrowser: { tabs: [selectedTab], selectedTab },
  };
  const state = { readable: true, calls: [] as string[] };
  const { done, dispose } = createRoot((dispose) => ({
    dispose,
    done: startWorkspacesAfterRestore(
      win,
      () => state.readable,
      async (canStart) => {
        state.calls.push("migrate");
        migrating.resolve();
        await migration.promise;
        if (canStart()) state.calls.push("commit");
      },
      () => {
        state.calls.push("start");
        onCleanup(() => state.calls.push("cleanup"));
        if (failActivation) throw new Error("activation interrupted");
      },
    ),
  }));
  return {
    win,
    state,
    done,
    dispose,
    chrome,
    session,
    restored,
    migration,
    migrating,
  };
}

async function delayedStartup() {
  for (const last of ["chrome", "session", "restored"] as const) {
    const s = startup();
    for (const key of ["chrome", "session", "restored"] as const) {
      if (key !== last) s[key].resolve();
    }
    // Drain promise reactions without assuming a specific chain length.
    await new Promise<void>((resolve) =>
      Services.tm.dispatchToMainThread(resolve)
    );
    assertEquals(s.state.calls.length, 0, "no migration before " + last);
    s[last].resolve();
    await s.migrating.promise;
    assertEquals(
      s.state.calls.join(),
      "migrate",
      "no startup during migration",
    );
    s.migration.resolve();
    await s.done;
    assertEquals(s.state.calls.join(), "migrate,commit,start", "one startup");
    s.dispose();
    assertEquals(s.state.calls.at(-1), "cleanup", "owner controls activation");
  }
}

async function failedRestoration() {
  for (const key of ["chrome", "session", "restored"] as const) {
    const s = startup();
    const error = new Error("restore failed");
    s[key].reject(error);
    const reason = await s.done.catch((reason: unknown) => reason);
    assertEquals(reason, error, "failure reaches the component error handler");
    s.dispose();
    assertEquals(s.state.calls.length, 0, "no empty-state recovery");
  }
  const s = startup(true);
  s.chrome.resolve();
  s.session.resolve();
  s.restored.resolve();
  s.migration.resolve();
  const failure = await s.done.catch((reason: unknown) => reason);
  assert(failure instanceof Error, "activation failure is reported");
  assertEquals(
    s.state.calls.join(),
    "migrate,commit,start,cleanup",
    "no retry",
  );
  s.dispose();
  assertEquals(s.state.calls.length, 4, "cleanup runs once");
}

async function lostWindow() {
  const canceled = startup();
  canceled.dispose();
  await canceled.done;
  canceled.chrome.resolve();
  canceled.session.resolve();
  canceled.restored.resolve();
  await new Promise<void>((resolve) =>
    Services.tm.dispatchToMainThread(resolve)
  );
  assertEquals(canceled.state.calls.length, 0, "disposed owner cannot restart");

  for (const when of ["restore", "migration"]) {
    for (const cause of ["closed", "unreadable", "detached", "disposed"]) {
      const s = startup();
      s.chrome.resolve();
      s.session.resolve();
      s.restored.resolve();
      if (when === "migration") await s.migrating.promise;
      if (cause === "closed") s.win.closed = true;
      if (cause === "unreadable") s.state.readable = false;
      if (cause === "detached") s.win.gBrowser.tabs = [];
      if (cause === "disposed") s.dispose();
      s.migration.resolve();
      await s.done;
      s.dispose();
      assertEquals(
        s.state.calls.join(),
        when === "restore" ? "" : "migrate",
        cause + " during " + when,
      );
    }
  }
}

function distinguishFirstRun() {
  const empty = "00000000-0000-0000-0000-000000000000";
  const real = "00000000-0000-0000-0000-000000000001";
  const attrs = (id: string | null) => ({ getAttribute: () => id });
  const tabs = [attrs(null), attrs(empty)];
  assert(
    canCreateInitialWorkspace(empty, [], tabs),
    "missing and placeholder membership allow first run",
  );
  assert(
    !canCreateInitialWorkspace(real, [], tabs),
    "preserve existing default",
  );
  assert(
    !canCreateInitialWorkspace(empty, [real], tabs),
    "preserve existing order",
  );
  for (const id of [real, "unrecognized"]) {
    assert(
      !canCreateInitialWorkspace(empty, [], [...tabs, attrs(id)]),
      "existing restored membership prevents empty initialization",
    );
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("workspaceStartup.test.ts", [
    {
      name: "distinguish initial placeholder from lost records",
      fn: distinguishFirstRun,
    },
    { name: "wait for window, session and migration", fn: delayedStartup },
    { name: "no startup fallback on rejection", fn: failedRestoration },
    { name: "cancel pending or stale activation", fn: lostWindow },
  ]);
}
