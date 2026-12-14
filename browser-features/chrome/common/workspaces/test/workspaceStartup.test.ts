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

function startup(failActivation = false, trial = true) {
  const chrome = Promise.withResolvers<void>();
  const session = Promise.withResolvers<void>();
  const restored = Promise.withResolvers<void>();
  const migration = Promise.withResolvers<void>();
  const migrating = Promise.withResolvers<void>();
  const selectedTab = {} as XULElement;
  const listeners = new Map<string, Set<() => void>>();
  let now = 0;
  let timeout: (() => void) | undefined;
  let delay: number | undefined;
  let released = 0;
  const win = {
    closed: false,
    delayedStartupPromise: chrome.promise,
    SessionStore: {
      promiseInitialized: session.promise,
      promiseAllWindowsRestored: restored.promise,
    },
    gBrowser: { tabs: [selectedTab], selectedTab },
    addEventListener(name: string, callback: () => void) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name)!.add(callback);
    },
    removeEventListener(name: string, callback: () => void) {
      listeners.get(name)?.delete(callback);
    },
    performance: { now: () => now },
    setTimeout(callback: () => void, ms: number) {
      assert(!timeout, "one startup deadline per window");
      timeout = callback;
      delay = ms;
      return 0;
    },
    clearTimeout(id: number) {
      assertEquals(id, 0, "clear this window's deadline");
      timeout = undefined;
    },
  };
  const state = {
    readable: true,
    calls: [] as string[],
    interrupt: undefined as (() => void) | undefined,
    canStart: () => false,
  };
  const { done, dispose } = createRoot((dispose) => ({
    dispose,
    done: startWorkspacesAfterRestore(
      win,
      () => state.readable,
      async (canStart, signal) => {
        signal?.addEventListener("abort", () => released++, { once: true });
        state.canStart = canStart;
        state.calls.push("migrate");
        migrating.resolve();
        await migration.promise;
        if (canStart()) state.calls.push("commit");
      },
      () => {
        state.calls.push("start");
        onCleanup(() => state.calls.push("cleanup"));
        if (state.interrupt) {
          state.interrupt();
          onCleanup(() => state.calls.push("late cleanup"));
        }
        if (failActivation) throw new Error("activation interrupted");
      },
      trial,
    ),
  }));
  return {
    win,
    state,
    done,
    dispose,
    get released() {
      return released;
    },
    chrome,
    session,
    restored,
    migration,
    migrating,
    ready() {
      chrome.resolve();
      session.resolve();
      restored.resolve();
    },
    fire(name: string) {
      for (const callback of listeners.get(name) ?? []) callback();
    },
    expire(deliver: boolean) {
      assertEquals(delay, 15000, "trial deadline");
      now = 15000;
      if (deliver) timeout?.();
    },
    advanceOutsideTrial() {
      assertEquals(delay, undefined, "legacy startup has no trial budget");
      now += 60000;
    },
    assertDetached() {
      assert(!timeout, "deadline released");
      for (const [name, callbacks] of listeners) {
        assertEquals(callbacks.size, 0, "detached " + name);
      }
    },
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
    s.assertDetached();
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
    s.assertDetached();
    s.dispose();
    assertEquals(s.state.calls.length, 0, "no empty-state recovery");
  }
  const s = startup(true);
  s.chrome.resolve();
  s.session.resolve();
  s.restored.resolve();
  s.migration.resolve();
  const failure = await s.done.catch((reason: unknown) => reason);
  s.assertDetached();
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
  canceled.assertDetached();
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
      s.assertDetached();
      s.dispose();
      assertEquals(
        s.state.calls.join(),
        when === "restore" ? "" : "migrate",
        cause + " during " + when,
      );
    }
  }
}

async function admissionLifetime() {
  for (const cause of ["replacement", "unreadable", "activation", "owner"]) {
    const s = startup(cause === "activation");
    s.ready();
    await s.migrating.promise;
    if (cause === "replacement") s.fire("SSWindowRestoring");
    if (cause === "unreadable") s.state.readable = false;
    if (cause !== "replacement") s.migration.resolve();
    const error = await s.done.then(() => null, (error) => error);
    assertEquals(
      error instanceof Error,
      cause === "activation",
      "original outcome",
    );
    assertEquals(
      s.released,
      cause === "owner" ? 0 : 1,
      cause + " controls the admitted session",
    );
    s.migration.resolve();
    s.dispose();
    assertEquals(s.released, 1, "admission is released exactly once");
    s.assertDetached();
  }
}

async function canceledStartup(cause: string) {
  const s = startup();
  const other = startup();
  const waiting = cause === "unload" || cause === "restore timeout";
  try {
    if (!waiting) {
      s.ready();
      await s.migrating.promise;
    }
    if (cause === "unload") s.fire("unload");
    if (cause === "replacement") {
      s.fire("SSWindowRestoring");
      const next = {} as XULElement;
      s.win.gBrowser.tabs = [next];
      s.win.gBrowser.selectedTab = next;
    }
    if (cause === "browser") {
      s.win.gBrowser = { ...s.win.gBrowser };
      s.migration.resolve();
    }
    if (cause.endsWith("timeout")) s.expire(true);
    if (cause === "late timer") {
      s.expire(false);
      s.migration.resolve();
    }

    const result = await Promise.race([
      s.done.then(() => "canceled", (error: Error) => error.message),
      new Promise<string>((resolve) =>
        Services.tm.dispatchToMainThread(() => resolve("pending"))
      ),
    ]);
    s.assertDetached();
    s.ready();
    s.migration.resolve();
    other.fire("SSWindowRestoring");
    other.ready();
    await other.migrating.promise;
    other.fire("SSWindowStateBusy");
    other.fire("SSWindowStateReady");
    other.migration.resolve();
    await other.done;
    other.assertDetached();
    assertEquals(
      other.state.calls.join(),
      "migrate,commit,start",
      "independent window",
    );
    assertEquals(
      s.state.calls.join(),
      waiting ? "" : "migrate",
      "no stale commit or activation",
    );
    assertEquals(
      result,
      cause.endsWith("timeout") || cause === "late timer"
        ? "Workspaces startup deadline exceeded"
        : "canceled",
      "stop waiting without owner disposal",
    );
  } finally {
    s.dispose();
    other.dispose();
  }
}

async function interruptedActivation(cause: string) {
  const s = startup();
  s.state.interrupt = () => {
    if (cause === "owner") s.dispose();
    if (cause === "unload") s.fire("unload");
    if (cause === "restore") s.fire("SSWindowRestoring");
    if (cause === "detached") s.win.gBrowser = { ...s.win.gBrowser };
    if (cause === "unavailable") s.state.readable = false;
    if (cause === "expired") s.expire(false);
  };
  try {
    s.ready();
    await s.migrating.promise;
    s.migration.resolve();
    const error = await s.done.then(
      () => null,
      (error: Error) => error.message,
    );
    assertEquals(
      error,
      cause === "expired" ? "Workspaces startup deadline exceeded" : null,
      "activation reports deadline only for expired work",
    );
    s.assertDetached();
    assertEquals(s.released, 1, "release without waiting for owner teardown");
    assertEquals(
      s.state.calls.join(),
      "migrate,commit,start,late cleanup,cleanup",
      "dispose the whole activation including callbacks installed during retirement",
    );
  } finally {
    s.dispose();
  }
  assertEquals(s.released, 1, "no repeated cancellation");
  assertEquals(s.state.calls.length, 5, "no double cleanup");
}

async function interruptedMigration() {
  const s = startup();
  try {
    s.ready();
    await s.migrating.promise;
    s.state.readable = false;
    assert(!s.state.canStart(), "migration observes lost readiness");
    s.state.readable = true;
    s.migration.resolve();
    await s.done;
    assertEquals(
      s.state.calls.join(),
      "migrate",
      "a later Ready cannot revive this migration",
    );
    assertEquals(s.released, 1, "the unfinished admission is withdrawn");
    s.assertDetached();
  } finally {
    s.dispose();
  }
}

async function restoreDuringRead(
  source: "readable" | "selectedTab",
  completed: string,
) {
  const s = startup();
  let interrupted = false;
  const fromBrowser = source === "selectedTab";
  const value = fromBrowser ? s.win.gBrowser.selectedTab : s.state.readable;
  // The preference or native getter still returns a valid value after
  // synchronously announcing a full replacement of the window session.
  Object.defineProperty(fromBrowser ? s.win.gBrowser : s.state, source, {
    get() {
      if (!interrupted && s.state.calls.join() === completed) {
        interrupted = true;
        s.fire("SSWindowRestoring");
      }
      return value;
    },
  });
  try {
    s.ready();
    s.migration.resolve();
    await s.done;
    s.assertDetached();
    assert(interrupted, "replacement occurred inside the readiness check");
    assertEquals(s.state.calls.join(), completed, "no work after cancellation");
    assertEquals(
      s.released,
      completed ? 1 : 0,
      "release only an existing admission",
    );
    assert(!s.state.canStart(), "the previous session cannot resume");
  } finally {
    s.dispose();
  }
}

async function longRestoration() {
  const s = startup(false, false);
  s.advanceOutsideTrial();
  s.fire("SSWindowRestoring");
  s.ready();
  await s.migrating.promise;
  s.advanceOutsideTrial();
  s.migration.resolve();
  await s.done;
  assertEquals(
    s.state.calls.join(),
    "migrate,commit,start",
    "long initial restore",
  );
  s.assertDetached();
  s.dispose();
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
    {
      name: "release admission if startup exits before activation",
      fn: admissionLifetime,
    },
    { name: "no trial deadline on legacy restore", fn: longRestoration },
    {
      name: "no revival after migration loses readiness",
      fn: interruptedMigration,
    },
    ...(["readable", "selectedTab"] as const).flatMap((source) =>
      [
        ["migration", ""],
        ["commit", "migrate"],
        ["activation", "migrate,commit"],
      ].map(([step, completed]) => ({
        name: "restore during " + source + " check before " + step,
        fn: () => restoreDuringRead(source, completed),
      }))
    ),
    ...["unload", "restore", "detached", "unavailable", "expired", "owner"]
      .map((cause) => ({
        name: "retire during synchronous activation on " + cause,
        fn: () => interruptedActivation(cause),
      })),
    ...[
      "unload",
      "replacement",
      "browser",
      "restore timeout",
      "migration timeout",
      "late timer",
    ]
      .map((cause) => ({
        name: "retire pending startup on " + cause,
        fn: () => canceledStartup(cause),
      })),
  ]);
}
