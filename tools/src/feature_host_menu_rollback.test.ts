// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertRejects } from "@std/assert";

const policies = [
  "findbar-placement",
  "back-button-visibility",
  "forward-button-visibility",
  "tab-strip-wheel-guard",
  "multirow-newtab-placement",
];
const findbar = policies[0];
const prefix = "floorp-feature-recovery-";

class Item extends EventTarget {
  id = "";
  isConnected = true;
  children: Item[] = [];
  parentNode: Item | null = null;
  attrs = new Map<string, string>();
  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
  }
  hasAttribute(name: string) {
    return this.attrs.has(name);
  }
  appendChild(child: Item) {
    child.parentNode = this;
    this.children.push(child);
  }
  replaceChildren() {
    for (const child of this.children) {
      child.isConnected = false;
      child.parentNode = null;
    }
    this.children = [];
  }
  command() {
    this.dispatchEvent(new Event("command"));
  }
}

function browser(isPrivate = false) {
  const tools = new Item();
  const popup = () => tools.children[0].children[0];
  return Object.assign(new EventTarget(), {
    isPrivate,
    closed: false,
    tools,
    toolbar: { visible: true },
    location: { href: "chrome://browser/content/browser.xhtml" },
    gBrowserInit: { delayedStartupFinished: true },
    document: {
      documentElement: { getAttribute: () => "navigator:browser" },
      getElementById: (id: string) => id === "menu_ToolsPopup" ? tools : null,
      createXULElement: () => new Item(),
    },
    render: () => popup().dispatchEvent(new Event("popupshowing")),
    get: (key: string) =>
      popup().children.find((item) => item.id === prefix + key),
    enabled(key: string) {
      const item = this.get(key);
      assert(item && !item.hasAttribute("disabled"), key);
      return item;
    },
  });
}

async function setup(mode = "test", runtime = mode) {
  const previous = ["Services", "ChromeUtils"].map((key) =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const
  );
  const first = browser(), second = browser(), pb = browser(true);
  const windows = [first, second, pb];
  const state = {
    runtime,
    clock: () => performance.now(),
    revision: 37,
    generation: 2,
    version: "v2",
    status: "active",
    unavailable: false,
    result: () => Promise.resolve({ status: "succeeded" }),
    disable: () => Promise.resolve({ status: "succeeded" }),
    shutdown: () =>
      Promise.resolve({ errors: [] as string[], timedOut: false }),
  };
  const calls: { id: string; txId: string; revision: number }[] = [];
  const stopped: string[] = [];
  const alerts: string[] = [];
  const trial = { fault: "", included: new Map<string, boolean>() };
  const restore = () => {
    for (const [key, property] of previous) {
      if (property) Object.defineProperty(globalThis, key, property);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
  try {
    Object.defineProperty(globalThis, "Services", {
      configurable: true,
      value: {
        appinfo: {},
        prefs: {
          getBoolPref: () => false,
          getStringPref: (name: string) =>
            name === "nora.startup.mode" ? state.runtime : "",
        },
        uuid: { generateUUID: () => "{" + crypto.randomUUID() + "}" },
        locale: { appLocaleAsBCP47: mode === "dev" ? "ja-JP" : "en-US" },
        obs: { addObserver() {} },
        prompt: {
          alert: (_: unknown, _title: string, msg: string) => alerts.push(msg),
        },
        wm: {
          getEnumerator: () => ({
            hasMoreElements: () => windows.length > 0,
            getNext: () => windows.shift(),
          }),
        },
      },
    });
    Object.defineProperty(globalThis, "ChromeUtils", {
      configurable: true,
      value: {
        now: () => state.clock(),
        importESModule: () => ({
          PrivateBrowsingUtils: {
            isWindowPrivate: (win: typeof pb) => win.isPrivate,
          },
        }),
      },
    });
    const file = new URL(
      "../../browser-features/modules/modules/FeatureRecoveryMenu.sys.mts",
      import.meta.url,
    );
    const moduleURL = (source: string) =>
      "data:application/typescript," + encodeURIComponent(
        source.replaceAll("import.meta.env.MODE", JSON.stringify(mode)),
      );
    // Both modules must see the same build and the same isolated host map.
    const coreURL = moduleURL(
      (await Deno.readTextFile(new URL("./FeatureRecovery.sys.mts", file)))
        .replace(
          "./RecoveryDeadline.ts",
          new URL("./RecoveryDeadline.ts", file).href,
        ),
    ) + "#" + crypto.randomUUID();
    const { featureRecovery: recovery } = await import(coreURL);
    const menu = await import(moduleURL(
      (await Deno.readTextFile(file))
        .replace("./FeatureRecovery.sys.mts", coreURL)
        .replace(
          /from "(\.\.?\/[^"]+)"/g,
          (_, path) => "from " + JSON.stringify(new URL(path, file).href),
        ),
    ));
    // Even unrelated hosts offer the same mock lease. Core must restrict IDs.
    for (const id of [...policies, "hub-panel-menu", "other"]) {
      const { signal } = new AbortController();
      const read = (field: string) => {
        if (id === findbar && trial.fault === field) {
          throw new Error("private-fault-detail");
        }
      };
      recovery.start(id, () =>
        Promise.resolve({
          get recoveryStatus() {
            read("recoveryStatus");
            return state.status;
          },
          windowPolicyTrial(win: typeof first) {
            if (!trial.included.has(id) || win.isPrivate) return;
            read("windowPolicyTrial");
            return {
              signal,
              get version() {
                read("version");
                return state.version;
              },
              current: () => !win.closed && !signal.aborted,
              include: (on: boolean) => trial.included.set(id, on),
            };
          },
          get diagnostics() {
            return {
              stateRevision: state.revision,
              selectedVersion: state.version,
            };
          },
          windowPolicyRollback(win: typeof first) {
            if (state.unavailable) throw new Error("unreadable host");
            if (state.version !== "v2" || win.isPrivate) return;
            const { revision, generation } = state;
            return {
              revision,
              // Model generation and revision as independent fences. The
              // menu must also recheck the journal before invoking rollback.
              current: () =>
                !win.closed && state.status === "active" &&
                state.generation === generation,
            };
          },
          rollback(txId: string, revision: number) {
            calls.push({ id, txId, revision });
            return state.result();
          },
          shutdown: () => state.shutdown(),
          async disable() {
            stopped.push(id);
            const outcome = await state.disable();
            state.status = "disabled";
            return outcome;
          },
        }));
    }
    await Promise.resolve();
    menu.installFeatureRecoveryMenu();
    return {
      first,
      second,
      pb,
      recovery,
      calls,
      stopped,
      alerts,
      trial,
      state,
      [Symbol.dispose]: restore,
    };
  } catch (error) {
    restore();
    throw error;
  }
}

const row = "rollback-" + findbar;

Deno.test("only the five active window policies can roll back on an explicit command", async () => {
  for (const mode of ["test", "dev"]) {
    using env = await setup(mode);
    const { first, pb, calls, alerts, state, recovery } = env;
    assertEquals(pb.tools.children.length, 0);
    first.render();
    for (const id of policies) {
      assert(first.enabled("rollback-" + id).attrs.get("label")?.includes(id));
    }
    for (const id of ["hub-panel-menu", "other"]) {
      assertEquals(recovery.rollbackAction(first, id), undefined);
      assert(!first.get("rollback-" + id));
    }
    assertEquals(calls.length, 0);
    first.enabled(row).command();
    await Promise.resolve();
    assertEquals(calls.length, 1);
    assertEquals(calls[0].id, findbar);
    assertEquals(calls[0].revision, 37);
    assert(calls[0].txId);
    assertEquals(alerts, []);
    state.version = "v1";
    first.render();
    assert(!first.get(row));
    first.enabled(findbar);
  }
});

Deno.test("both build and runtime must permit rollback, including at command time", async () => {
  const blocked = [
    ["production", "test"],
    ["stage", "dev"],
    ["test", "production"],
    ["dev", "stage"],
  ];
  for (const [mode, runtime] of blocked) {
    using env = await setup(mode, runtime);
    const { first, recovery } = env;
    assertEquals(recovery.rollbackAction(first, findbar), undefined);
    if (mode === "production" || mode === "stage") {
      assertEquals(first.tools.children.length, 0);
    } else {
      first.render();
      assert(!first.get(row));
      first.enabled(findbar);
    }
  }
  using env = await setup();
  env.first.render();
  env.state.runtime = "production";
  env.first.enabled(row).command();
  await Promise.resolve();
  assertEquals(env.calls, []);
});

Deno.test("stop retires a captured rollback even before the host finishes disabling", async () => {
  using env = await setup();
  const { recovery, first, state, calls, stopped } = env;
  const pending = Promise.withResolvers<{ status: string }>();
  state.disable = () => pending.promise;
  const action = recovery.rollbackAction(first, findbar);
  assert(action);
  const stopping = recovery.disable(findbar);
  assertEquals(stopped, [findbar]);
  assertEquals(state.status, "active");
  assertEquals(recovery.rollbackAction(first, findbar), undefined);
  await Promise.allSettled([action()]);
  pending.resolve({ status: "succeeded" });
  await stopping;
  assertEquals(calls, []);
});

Deno.test("a stale stop in another window distinguishes a confirmed disable from a failure", async () => {
  for (const result of ["succeeded", "failed_quarantined", "storage_failed"]) {
    using env = await setup();
    const { first, second, recovery, state, stopped, alerts } = env;
    state.disable = () => Promise.resolve({ status: result });
    first.render();
    second.render();
    const stale = second.enabled(findbar);
    first.enabled(findbar).command();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const status = recovery.snapshot().find((row: { id: string }) =>
      row.id === findbar
    ).status;
    assertEquals(alerts.length, result === "succeeded" ? 0 : 1);
    stale.command();
    await Promise.resolve();
    assertEquals(stopped, [findbar]);
    assert(stale.hasAttribute("disabled"));
    if (result === "succeeded") {
      assertEquals(status, "disabled");
      assertEquals(alerts, []);
      assertEquals(stale.attrs.get("label"), findbar + " — Disabled");
    } else {
      assertEquals(
        status,
        result === "storage_failed" ? "stopped" : "quarantined",
      );
      assertEquals(alerts.length, 2);
      assert(alerts.every((text) => text.includes("could not confirm")));
    }
  }
});

Deno.test("another window sees stop in progress without hiding a later failure", async () => {
  using env = await setup("dev");
  const { first, second, state, stopped, alerts } = env;
  const pending = Promise.withResolvers<{ status: string }>();
  state.disable = () => pending.promise;
  first.render();
  second.render();
  const stale = second.enabled(findbar);
  first.enabled(findbar).command();
  try {
    stale.command();
    await Promise.resolve();
    assertEquals(stopped, [findbar]);
    assertEquals(alerts, [findbar + " — 停止処理中"]);
    assertEquals(stale.attrs.get("label"), alerts[0]);
    assert(stale.hasAttribute("disabled"));
  } finally {
    pending.resolve({ status: "failed_quarantined" });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  assertEquals(alerts.length, 2);
  assert(alerts[1].includes("無効化を確認できませんでした"));
  assertEquals(stopped, [findbar]);
});

Deno.test("redraw, generation replacement, revision changes and shutdown retire menu commands", async () => {
  using env = await setup();
  const { first, calls, state } = env;
  first.render();
  const detached = first.enabled(row);
  first.render();
  detached.command();
  state.generation++;
  first.enabled(row).command();
  first.render();
  state.revision++;
  first.enabled(row).command();
  first.render();
  state.status = "stopped";
  first.enabled(row).command();
  first.render();
  assert(!first.get(row));
  await Promise.resolve();
  assertEquals(calls, []);
});

Deno.test("an outstanding rollback cannot be submitted twice across windows or block stop", async () => {
  using env = await setup();
  const { first, second, calls, stopped, state } = env;
  const pending = Promise.withResolvers<{ status: string }>();
  state.result = () => pending.promise;
  first.render();
  second.render();
  const command = first.enabled(row);
  command.command();
  command.command();
  second.enabled(row).command();
  first.render();
  first.get(row)?.command();
  first.enabled(findbar).command();
  pending.resolve({ status: "succeeded" });
  await pending.promise;
  assertEquals(calls.length, 1);
  assertEquals(stopped, [findbar]);
});

Deno.test("a stalled rollback cannot hold Core or undo a confirmed disable", async () => {
  for (const disabled of [false, true]) {
    using env = await setup();
    const { first, second, calls, recovery, state } = env;
    const rollback = Promise.withResolvers<{ status: string }>();
    const shutdown = Promise.withResolvers<
      { errors: string[]; timedOut: boolean }
    >();
    let shutdowns = 0;
    state.result = () => rollback.promise;
    state.shutdown = () => {
      shutdowns++;
      return shutdown.promise;
    };
    const original = { setTimeout, clearTimeout };
    const timers = new Map<number, () => void>();
    const flush = () =>
      new Promise<void>((resolve) => original.setTimeout(resolve, 0));
    const report = () =>
      recovery.diagnostics().features.find(
        (row: { id: string }) => row.id === findbar,
      );
    try {
      Object.assign(globalThis, {
        setTimeout(callback: () => void, ms: number) {
          assert(!timers.has(ms));
          timers.set(ms, callback);
          return ms;
        },
        clearTimeout(timer: number) {
          timers.delete(timer);
        },
      });
      const action = recovery.rollbackAction(first, findbar);
      assert(action);
      const result = action().then(
        () => "unexpected confirmation",
        (error: Error) => error.message,
      );
      assertEquals([...timers.keys()], [30_000]);
      assertEquals(recovery.rollbackAction(second, findbar), undefined);
      if (disabled) {
        await recovery.disable(findbar);
      } else {
        state.status = "starting";
      }
      timers.get(30_000)!();
      await flush();
      assertEquals(shutdowns, disabled ? 0 : 1);
      if (!disabled) {
        assertEquals([...timers.keys()], [3_000]);
        assertEquals(report(), {
          id: findbar,
          status: "quarantined",
          reason: "rollback_unconfirmed",
          version: null,
          phase: null,
        });
        timers.get(3_000)!();
      }
      assertEquals(await result, "Rollback not confirmed");
      assertEquals(timers.size, 0);
      rollback.resolve({ status: "succeeded" });
      shutdown.resolve({ errors: [], timedOut: false });
      await flush();
      assertEquals(report().status, disabled ? "disabled" : "quarantined");
      assertEquals(report().reason, disabled ? null : "rollback_unconfirmed");
      assertEquals(recovery.rollbackAction(first, findbar), undefined);
      assertEquals(calls.length, 1);
      assertEquals(shutdowns, disabled ? 0 : 1);
      second.render();
      second.enabled("startup");
    } finally {
      Object.assign(globalThis, original);
      rollback.resolve({ status: "storage_failed" });
      shutdown.resolve({ errors: [], timedOut: true });
    }
  }
});

Deno.test("rollback checks terminal success and does not retry a revision conflict", async () => {
  using env = await setup();
  const { first, calls, recovery, state } = env;
  const failures = [
    "pending",
    "committed_pending_publish",
    "failed_restored",
    "failed_quarantined",
    "storage_failed",
    "conflict",
  ];
  for (const status of failures) {
    state.result = () =>
      status === "conflict"
        ? Promise.reject(new Error("revision conflict"))
        : Promise.resolve({ status });
    const action = recovery.rollbackAction(first, findbar);
    assert(action);
    await assertRejects(action);
  }
  state.result = () => Promise.resolve({ status: "succeeded" });
  const action = recovery.rollbackAction(first, findbar);
  assert(action);
  await action();
  await assertRejects(action);
  assertEquals(calls.length, failures.length + 1);
  assertEquals(new Set(calls.map(({ txId }) => txId)).size, calls.length);
});

Deno.test("unreadable rollback eligibility leaves the separate disable command usable", async () => {
  using env = await setup();
  const { first, state, calls, stopped } = env;
  state.unavailable = true;
  first.render();
  assert(!first.get(row));
  first.enabled(findbar).command();
  await Promise.resolve();
  assertEquals(stopped, [findbar]);
  assertEquals(calls, []);
});

for (const field of ["recoveryStatus", "windowPolicyTrial", "version"]) {
  Deno.test(`one unreadable ${field} leaves healthy controls and comparison available`, async () => {
    using env = await setup();
    const { first, trial, recovery, stopped, calls, alerts } = env;
    const [, back, forward] = policies;
    for (const id of [findbar, back, forward]) trial.included.set(id, true);
    const pending = new AbortController();
    recovery.noteWindowCleanupDeferral(forward, pending.signal);

    // The host can become unreadable either before opening or between
    // displaying Start and taking a fresh snapshot at command time.
    if (field !== "version") trial.fault = field;
    first.render();
    first.enabled("startup");
    first.enabled("diagnostics");
    first.enabled("rollback-" + back);
    assert(first.get("update-deferred-" + forward)?.hasAttribute("disabled"));
    trial.fault = field;
    const status = (id: string) =>
      recovery.snapshot().find((item: { id: string }) => item.id === id).status;
    assertEquals(
      status(findbar),
      field === "recoveryStatus" ? "unavailable" : "active",
    );
    assertEquals(status(back), "active");
    const report = recovery.diagnostics();
    assert(
      report.features.some((item: { id: string; version: string }) =>
        item.id === back && item.version === "v2"
      ),
    );
    assert(
      !JSON.stringify([report, recovery.localDetails()]).includes(
        "private-fault-detail",
      ),
    );

    first.enabled("trial-start").command();
    first.render();
    assert(!first.get("trial-" + findbar));
    first.enabled("trial-" + forward);
    first.enabled("trial-" + back).command();
    assertEquals([...trial.included.values()], [true, false, true]);
    first.enabled("trial-end").command();
    assertEquals([...trial.included.values()], [true, true, true]);
    pending.abort();
    first.render();
    assert(!first.get("update-deferred-" + forward));
    first.enabled(back).command();
    await Promise.resolve();
    assertEquals(stopped, [back]);
    assertEquals(calls, []);
    assertEquals(alerts, []);
  });
}

Deno.test("comparison retains the admitted version while the same publication is current", async () => {
  using env = await setup();
  const { first, trial } = env;
  trial.included.set(findbar, true);
  trial.included.set(policies[1], true);
  first.render();
  first.enabled("trial-start").command();
  trial.fault = "version";
  first.render();
  assertEquals(
    first.enabled("trial-" + findbar).attrs.get("label"),
    findbar + " v2",
  );
  first.enabled("trial-yes").command();
  first.render();
  assert(
    first.get("trial-result-0")?.attrs.get("label")?.includes(findbar + " v2"),
  );
  first.enabled("trial-end").command();
  first.render();
  assert(!first.get("trial-start"));
});

for (const action of ["render", "answer", "toggle"]) {
  Deno.test(`a late window policy interrupts the old comparison on ${action}`, async () => {
    using env = await setup();
    const { first, trial, stopped, calls, alerts } = env;
    const [, back, forward] = policies;
    trial.included.set(findbar, true);
    trial.included.set(back, true);
    first.render();
    first.enabled("trial-start").command();
    first.render();
    first.enabled("trial-unknown").command();
    first.enabled("trial-" + findbar).command();
    first.enabled("trial-" + back).command();
    first.render();
    assert(first.get("trial-result-0"));
    assert(!first.get("trial-" + forward));
    const answer = first.enabled("trial-yes");
    const toggle = first.enabled("trial-" + findbar);

    // Forward finishes attaching to this window after the other policies.
    // Both original leases remain current, but "No effects" is now false.
    trial.included.set(forward, true);
    if (action === "render") first.render();
    else if (action === "answer") answer.command();
    else toggle.command();
    assertEquals([...trial.included.values()], [true, true, true]);
    toggle.command();
    answer.command();
    assertEquals([...trial.included.values()], [true, true, true]);
    first.render();
    assert(first.get("trial-interrupted")?.hasAttribute("disabled"));
    assert(!first.get("trial-result-0") && !first.get("trial-end"));

    first.enabled("trial-start").command();
    first.render();
    assert(!first.get("trial-interrupted"));
    first.enabled("trial-" + findbar).command();
    first.enabled("trial-" + back).command();
    first.enabled("trial-yes").command();
    first.render();
    assertEquals(
      first.get("trial-result-0")?.attrs.get("label"),
      "Reproduced — " + forward + " v2",
    );
    first.enabled("trial-end").command();
    assertEquals([...trial.included.values()], [true, true, true]);
    assertEquals([calls, stopped, alerts], [[], [], []]);
  });
}

Deno.test("local rollback time measures only admitted commands, including failed attempts", async () => {
  using env = await setup();
  const { first, recovery, state, calls } = env;
  let now = 10;
  state.clock = () => now;
  const offer = () => {
    const action = recovery.rollbackAction(first, findbar);
    assert(action);
    return action;
  };
  const latest = () =>
    recovery.localDetails().find((item: { id: string }) => item.id === findbar)
      .durationMs.rollback;
  state.result = () => {
    now += 22;
    return Promise.resolve({ status: "succeeded" });
  };
  const before = recovery.diagnostics();
  await offer()();
  assertEquals(latest(), 22);
  assertEquals(recovery.diagnostics(), before);
  const stale = offer();
  state.revision++;
  await assertRejects(stale);
  assertEquals(latest(), 22);
  state.result = () => {
    now += 5;
    return Promise.reject(new Error("host failed"));
  };
  await assertRejects(offer());
  assertEquals(latest(), 5);
  state.clock = () => {
    throw new Error("clock unavailable");
  };
  state.result = () => Promise.resolve({ status: "succeeded" });
  await offer()();
  assertEquals(latest(), 5);
  assertEquals(calls.length, 3);
  assert(!JSON.stringify(recovery.diagnostics()).includes("durationMs"));
});
