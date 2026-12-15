// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertRejects } from "@std/assert";

// Core's opening budget, including journal reads and fallback.
const RECOVERY_BUDGET_MS = 30_000;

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
      createXULElement() {
        return Object.assign(new Item(), { ownerDocument: this });
      },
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

async function setup(
  mode = "test",
  runtime = mode,
  opening?: { clock(): number; pending: Promise<unknown> },
) {
  const previous = ["Services", "ChromeUtils"].map((key) =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const
  );
  const first = browser(), second = browser(), pb = browser(true);
  const windows = [first, second, pb];
  const prefs = new Map<string, boolean>();
  const writes: [string, boolean][] = [];
  const state = {
    runtime,
    saveError: false,
    saves: 0,
    clock: opening?.clock ?? (() => performance.now()),
    revision: 37,
    generation: 2,
    version: "v2",
    status: "active",
    unavailable: false,
    selection: undefined as (() => boolean) | undefined,
    result: () => Promise.resolve({ status: "succeeded" }),
    disable: () => Promise.resolve({ status: "succeeded" }),
    shutdown: () =>
      Promise.resolve({ errors: [] as string[], timedOut: false }),
  };
  const calls: { id: string; txId: string; revision: number }[] = [];
  const changes: { id: string; revision: number; target?: string }[] = [];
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
          prefIsLocked: () => false,
          prefHasUserValue: (name: string) => prefs.has(name),
          getBoolPref: (name: string) => prefs.get(name) ?? false,
          setBoolPref(name: string, value: boolean) {
            writes.push([name, value]);
            prefs.set(name, value);
          },
          savePrefFile() {
            state.saves++;
            if (state.saveError) throw new Error("private-save-detail");
          },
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
      if (id === findbar && opening) {
        recovery.start(id, () => opening.pending);
        continue;
      }
      const { signal } = new AbortController();
      const offer = (win: typeof first, status: string) => {
        if (state.unavailable) throw new Error("unreadable host");
        if (state.status !== status || win.isPrivate) return;
        const { revision, generation } = state;
        return {
          revision,
          // Generation and revision are independent fences. The menu
          // must also recheck the journal before invoking the host.
          current: () =>
            !win.closed && state.status === status &&
            state.generation === generation,
        };
      };
      const read = (field: string) => {
        if (id === findbar && trial.fault === field) {
          throw new Error("private-fault-detail");
        }
      };
      recovery.start(id, () =>
        Promise.resolve({
          get recoveryGeneration() {
            read("recoveryGeneration");
            return state.generation;
          },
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
          windowPolicyRollback: (win: typeof first) =>
            state.version === "v2" ? offer(win, "active") : undefined,
          rollback(txId: string, revision: number, current: () => boolean) {
            state.selection = current;
            calls.push({ id, txId, revision });
            return state.result();
          },
          windowPolicyUpdate: (win: typeof first) =>
            state.version === "v1" ? offer(win, "active") : undefined,
          windowPolicyEnable: (win: typeof first) => offer(win, "disabled"),
          update(
            _txId: string,
            revision: number,
            target: string,
            current: () => boolean,
          ) {
            state.selection = current;
            changes.push({ id, revision, target });
            return state.result();
          },
          enable(_txId: string, revision: number, current: () => boolean) {
            state.selection = current;
            changes.push({ id, revision });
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
      prefs,
      writes,
      recovery,
      calls,
      changes,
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

const skipFindbar = "skip-" + findbar;
const findbarPref = "nora.dev.findbar_placement_feature";
const backPref = "nora.dev.back_button_visibility_feature";

Deno.test("only an opted-in failed trial gets a separate startup control in a normal window", async () => {
  for (const mode of ["dev", "test"]) {
    using env = await setup(mode);
    const { first, pb, prefs, state, writes } = env;
    assertEquals(pb.tools.children.length, 0);
    state.status = "failed";
    first.render();
    assert(!first.get(skipFindbar));
    prefs.set(findbarPref, true);
    for (const status of ["failed", "quarantined", "stopped"]) {
      state.status = status;
      first.render();
      assert(first.get(findbar)?.hasAttribute("disabled"));
      assert(!first.get("skip-" + policies[1]));
      assertEquals(
        first.enabled(skipFindbar).attrs.get("label"),
        findbar + " — " +
          (mode === "dev"
            ? "次回からこの試験を起動しない"
            : "Skip this trial on future startups"),
      );
    }
    for (
      const status of ["active", "starting", "disabled", "manual", "stopping"]
    ) {
      state.status = status;
      first.render();
      assert(!first.get(skipFindbar), status);
    }
    state.status = "failed";
    state.runtime = "production";
    first.render();
    first.enabled("startup");
    assert(!first.get(skipFindbar));
    assertEquals(writes, []);
  }
});

Deno.test("a pending opening offers a future skip only after its budget, without claiming shutdown", async () => {
  let now = 37;
  const task = Promise.withResolvers<unknown>();
  using env = await setup("test", "test", {
    clock: () => now,
    pending: task.promise,
  });
  const { first, second, pb, prefs, recovery, writes, stopped, state } = env;
  const row = () =>
    recovery.diagnostics().features.find(
      (entry: { id: string }) => entry.id === findbar,
    );
  prefs.set(findbarPref, true);
  prefs.set(backPref, true);
  for (const time of [37 + RECOVERY_BUDGET_MS - 1, 36, NaN, Infinity]) {
    now = time;
    first.render();
    assert(!first.get(skipFindbar));
    assertEquals(row().reason, null);
    assertEquals(recovery.skipStartupAction(findbar), undefined);
  }
  now = 37 + RECOVERY_BUDGET_MS;
  assertEquals(row(), {
    id: findbar,
    status: "starting",
    version: null,
    phase: null,
    reason: "startup_deadline",
  });
  first.render();
  second.render();
  assertEquals(pb.tools.children.length, 0);
  assert(first.get(findbar)?.hasAttribute("disabled"));
  assert(!first.get("skip-" + policies[1]));
  const peer = second.enabled(skipFindbar);
  assertEquals(writes, []);
  first.enabled(skipFindbar).command();
  assertEquals(writes, [[findbarPref, false]]);
  assertEquals(state.saves, 1);
  assertEquals(stopped, []);
  assertEquals(recovery.blockedOnStartup, false);
  assertEquals(row().status, "starting");
  prefs.set(findbarPref, true);
  peer.command();
  assertEquals(prefs.get(findbarPref), true);
  assertEquals(writes.length, 1);
  task.reject(new Error("late startup failure"));
  await Promise.resolve();
  assertEquals(row().status, "failed");
  assertEquals(row().reason, "startup_failed");
});

Deno.test("a delayed opening that settles invalidates an unsubmitted skip even if the host is still starting", async () => {
  let now = 0;
  const task = Promise.withResolvers<unknown>();
  using env = await setup("dev", "dev", {
    clock: () => now,
    pending: task.promise,
  });
  const { first, prefs, recovery, writes, state } = env;
  now = RECOVERY_BUDGET_MS + 1;
  first.render();
  assert(!first.get(skipFindbar));
  prefs.set(findbarPref, true);
  first.render();
  const stale = first.enabled(skipFindbar);
  state.status = "starting";
  task.resolve({
    get recoveryStatus() {
      return state.status;
    },
    diagnostics: {},
  });
  await Promise.resolve();
  assertEquals(recovery.skipStartupAction(findbar), undefined);
  stale.command();
  assertEquals(writes, []);
  state.status = "active";
  first.render();
  first.enabled(findbar);
  assert(!first.get(skipFindbar));
  assertEquals(
    recovery.diagnostics().features.find((entry: { id: string }) =>
      entry.id === findbar
    ).reason,
    null,
  );
});

Deno.test("skipping a broken trial retires stale menu items without stopping its peers", async () => {
  using env = await setup();
  const { first, second, prefs, state, writes, alerts, stopped, recovery } =
    env;
  state.status = "quarantined";
  prefs.set(findbarPref, true);
  prefs.set(backPref, true);
  first.render();
  const old = first.enabled(skipFindbar);
  first.render();
  old.command();
  second.render();
  const peer = second.enabled(skipFindbar);
  const item = first.enabled(skipFindbar);
  first.isPrivate = true;
  item.command();
  first.isPrivate = false;
  first.closed = true;
  item.command();
  first.closed = false;
  assertEquals(writes, []);
  item.command();
  item.command();
  peer.command();
  assert(item.hasAttribute("disabled"));
  assertEquals(writes, [[findbarPref, false]]);
  assertEquals(state.saves, 1);
  assertEquals([stopped, alerts], [[], []]);
  assertEquals(recovery.blockedOnStartup, false);
  for (const win of [first, second]) {
    win.render();
    assert(!win.get(skipFindbar));
    win.enabled("skip-" + policies[1]);
    win.enabled("startup");
    win.enabled("diagnostics");
  }
});

Deno.test("failed startup preference save keeps other controls and allows a fresh retry", async () => {
  for (const mode of ["dev", "test"]) {
    using env = await setup(mode);
    const { first, prefs, state, alerts } = env;
    state.status = "failed";
    state.saveError = true;
    prefs.set(findbarPref, true);
    prefs.set(backPref, true);
    first.render();
    const action = first.enabled(skipFindbar);
    action.command();
    action.command();
    assertEquals(state.saves, 1);
    assertEquals(prefs.get(findbarPref), true);
    assertEquals(alerts.length, 1);
    assert(!alerts[0].includes("private-save-detail"));
    assert(
      alerts[0].includes(
        mode === "dev"
          ? "この試験の起動設定を確認できませんでした"
          : "could not confirm the startup setting for this trial",
      ),
    );
    first.enabled("startup");
    first.enabled("diagnostics");
    first.enabled("skip-" + policies[1]);
    state.saveError = false;
    first.render();
    first.enabled(skipFindbar).command();
    assertEquals(prefs.get(findbarPref), false);
    assertEquals(prefs.get(backPref), true);
    assertEquals(state.saves, 2);
  }
});

for (const operation of ["update", "enable", "rollback"] as const) {
  Deno.test(
    operation + " keeps the original menu authority through preflight only",
    async () => {
      for (const interrupted of ["none", "document", "generation", "stop"]) {
        if (operation === "enable" && interrupted === "stop") continue;
        using env = await setup("test");
        const { state, recovery, first } = env;
        state.status = operation === "enable" ? "disabled" : "active";
        state.version = operation === "update" ? "v1" : "v2";
        const gate = Promise.withResolvers<{ status: string }>();
        state.result = () => gate.promise;
        const pending = recovery[operation + "Action"](first, findbar)();
        const valid = state.selection;
        try {
          assert(valid?.());
          if (interrupted === "document") first.closed = true;
          if (interrupted === "generation") state.generation++;
          if (interrupted === "stop") {
            const stop = recovery.disable(findbar);
            assert(!valid?.());
            await stop;
          }
          assertEquals(valid?.(), interrupted === "none");
        } finally {
          gate.resolve({ status: "succeeded" });
          await pending;
        }
        assertEquals(valid?.(), false);
      }
    },
  );
}

for (const operation of ["update", "enable"] as const) {
  const updating = operation === "update";
  const key = operation + "-" + findbar;
  Deno.test(`menu offers ${operation} only for the isolated Findbar trial and only once`, async () => {
    for (const mode of ["dev", "test"]) {
      using env = await setup(mode);
      const { first, pb, changes, state, alerts, trial } = env;
      const ja = mode === "dev";
      assertEquals(pb.tools.children.length, 0);
      first.render();
      assert(!first.get(key));
      state.status = updating ? "active" : "disabled";
      state.version = updating ? "v1" : "v2";
      state.unavailable = true;
      first.render();
      first.enabled("startup");
      assert(!first.get(key));
      state.unavailable = false;
      trial.included.set(findbar, true);
      trial.included.set(policies[1], true);
      first.render();
      for (const id of [...policies.slice(1), "hub-panel-menu", "other"]) {
        assert(!first.get(operation + "-" + id));
      }
      const stale = first.enabled(key);
      if (updating) first.enabled("trial-start").command();
      first.render();
      stale.command();
      const current = first.enabled(key);
      assertEquals(
        current.attrs.get("label"),
        findbar + " — " +
          (updating
            ? ja
              ? "機能のコードを v1 から v2 に更新する"
              : "Update feature code from v1 to v2"
            : ja
            ? "選択中のバージョンを再度有効にする"
            : "Re-enable the selected version"),
      );
      first.isPrivate = true;
      current.command();
      first.isPrivate = false;
      if (updating) {
        first.enabled("trial-" + policies[1]).command();
        assertEquals([...trial.included.values()], [true, false]);
      }
      assertEquals(changes, []);
      current.command();
      current.command();
      assert(current.hasAttribute("disabled"));
      assertEquals([...trial.included.values()], [true, true]);
      assertEquals(changes, [
        { id: findbar, revision: 37, ...(updating ? { target: "v2" } : {}) },
      ]);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      assertEquals(alerts, []);
      first.render();
      assert(!first.get("trial-end"));
    }
  });

  Deno.test(`failed ${operation} reports localized status only in the current menu`, async () => {
    for (const mode of ["dev", "test"]) {
      using env = await setup(mode);
      const { first, changes, state, alerts } = env;
      state.status = updating ? "active" : "disabled";
      state.version = "v1";
      state.result = () => Promise.reject(new Error("private-fault-detail"));
      for (const redraw of [true, false]) {
        first.render();
        first.enabled(key).command();
        if (redraw) first.render();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        assertEquals(alerts.length, redraw ? 0 : 1);
      }
      assertEquals(changes.length, 2);
      assert(!alerts[0].includes("private-fault-detail"));
      assert(
        alerts[0].includes(
          mode === "dev"
            ? updating ? "v2 への更新" : "再有効化"
            : updating
            ? "update to v2"
            : "re-enabled",
        ),
      );
    }
  });
}

Deno.test("restoring a comparison cannot submit a stop from a retired menu", async () => {
  for (const retire of ["redraw", "close"]) {
    using env = await setup();
    const { first, second, trial, stopped, alerts } = env;
    trial.included.set(findbar, true);
    trial.included.set(policies[1], true);
    first.render();
    first.enabled("trial-start").command();
    first.render();
    first.enabled("trial-" + findbar).command();
    const stop = first.enabled(findbar);
    trial.included.set = (id, on) => {
      Map.prototype.set.call(trial.included, id, on);
      if (id === findbar && on) {
        if (retire === "redraw") first.render();
        else first.closed = true;
      }
      return trial.included;
    };
    stop.command();
    assert(retire === "redraw" ? !stop.isConnected : first.closed);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    assertEquals(stopped, []);
    second.render();
    second.enabled(findbar).command();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    assertEquals(stopped, [findbar]);
    assertEquals(alerts, []);
  }
});

Deno.test("restoring a comparison can retire the update item before command admission", async () => {
  using env = await setup();
  const { first, changes, state, trial } = env;
  state.version = "v1";
  trial.included.set(findbar, true);
  trial.included.set(policies[1], true);
  first.render();
  first.enabled("trial-start").command();
  first.render();
  first.enabled("trial-" + findbar).command();
  const update = first.enabled("update-" + findbar);
  trial.included.set = (id, on) => {
    Map.prototype.set.call(trial.included, id, on);
    if (id === findbar && on) first.render();
    return trial.included;
  };
  update.command();
  assert(!update.isConnected);
  assertEquals([...trial.included.values()], [true, true]);
  assertEquals(changes, []);
  first.enabled("update-" + findbar).command();
  assertEquals(changes.length, 1);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
});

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
    const { first, recovery, state } = env;
    assertEquals(recovery.rollbackAction(first, findbar), undefined);
    if (mode === "production" || mode === "stage") {
      assertEquals(first.tools.children.length, 0);
    } else {
      first.render();
      assert(!first.get(row));
      first.enabled(findbar);
      state.version = "v1";
      first.render();
      assert(!first.get("update-" + findbar));
      state.status = "disabled";
      first.render();
      assert(!first.get("enable-" + findbar));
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

Deno.test("a still attached stop from a previous publication cannot retire the replacement", async () => {
  for (const mode of ["test", "dev"] as const) {
    using env = await setup(mode);
    const { first, second, state, stopped, alerts } = env;
    first.render();
    second.render();
    const stale = second.enabled(findbar);
    // The revision and even the public version may be unchanged after a
    // restart of the same code. Ownership, not the item ID, must change.
    state.generation++;
    stale.command();
    await Promise.resolve();
    assertEquals(stopped, []);
    assertEquals(alerts, []);
    assert(stale.hasAttribute("disabled"));
    assert(
      stale.attrs.get("label")?.includes(
        mode === "test" ? "not stopped" : "停止していません",
      ),
    );
    second.render();
    assert(second.get("stop-expired")?.hasAttribute("disabled"));
    second.enabled("startup");
    second.enabled("diagnostics");
    second.enabled(findbar).command();
    await Promise.resolve();
    assertEquals(stopped, [findbar]);
    second.render();
    assert(!second.get("stop-expired"));
  }
});

Deno.test("the stop for a current publication survives a pending change to the journal", async () => {
  using env = await setup();
  const { first, state, stopped } = env;
  first.render();
  const stop = first.enabled(findbar);
  state.revision++;
  state.unavailable = true;
  stop.command();
  await Promise.resolve();
  assertEquals(stopped, [findbar]);
});

Deno.test("a lost stop target cannot remove the recovery controls for a peer", async () => {
  for (const when of ["render", "command"]) {
    using env = await setup();
    const { first, trial, stopped, alerts } = env;
    if (when === "render") trial.fault = "recoveryGeneration";
    first.render();
    if (when === "command") {
      trial.fault = "recoveryGeneration";
      first.enabled(findbar).command();
    }
    assert(first.get(findbar)?.hasAttribute("disabled"));
    assertEquals(
      first.get(findbar)?.attrs.get("label"),
      findbar + " — Status unavailable",
    );
    first.enabled("startup");
    first.enabled("diagnostics");
    first.enabled(policies[1]).command();
    await Promise.resolve();
    assertEquals(stopped, [policies[1]]);
    assertEquals(alerts, []);
  }
});

Deno.test("a replacement during comparison cleanup retires the original stop", async () => {
  using env = await setup();
  const { first, state, trial, stopped } = env;
  trial.included.set(findbar, true);
  trial.included.set(policies[1], true);
  first.render();
  first.enabled("trial-start").command();
  first.render();
  first.enabled("trial-" + findbar).command();
  const stop = first.enabled(findbar);
  trial.included.set = (id, on) => {
    Map.prototype.set.call(trial.included, id, on);
    if (id === findbar && on) state.generation++;
    return trial.included;
  };
  stop.command();
  assert(stop.isConnected);
  assertEquals(state.generation, 3);
  assertEquals(stopped, []);
  first.render();
  assert(first.get("stop-expired")?.hasAttribute("disabled"));
  first.enabled(findbar).command();
  assertEquals(stopped, [findbar]);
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

Deno.test("a missing rollback timer quarantines the submitted command before another window can retry", async () => {
  for (const response of ["late", "rejected", "ready"]) {
    using env = await setup();
    const { first, second, calls, recovery, state } = env;
    const rollback = Promise.withResolvers<{ status: string }>();
    if (response === "ready") rollback.resolve({ status: "succeeded" });
    state.result = () => rollback.promise;
    let shutdowns = 0;
    state.shutdown = () => {
      shutdowns++;
      return Promise.resolve({ errors: [], timedOut: false });
    };
    const action = recovery.rollbackAction(first, findbar);
    const stale = recovery.rollbackAction(second, findbar);
    assert(action && stale);
    const original = setTimeout;
    try {
      Object.assign(globalThis, {
        setTimeout(callback: () => void, ms: number) {
          if (ms === 30_000) throw new Error("private timer detail");
          return original(callback, ms);
        },
      });
      const error = await assertRejects(action, Error);
      assertEquals(shutdowns, 1);
      assertEquals(error.message, "Rollback not confirmed");
      assertEquals(recovery.rollbackAction(second, findbar), undefined);
      await assertRejects(stale);
    } finally {
      Object.assign(globalThis, { setTimeout: original });
      if (response === "rejected") rollback.reject(new Error("late failure"));
      else rollback.resolve({ status: "succeeded" });
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    second.render();
    second.enabled("startup");
    second.enabled("rollback-" + policies[1]);
    assert(!second.get(row));
    assertEquals(
      recovery.diagnostics().features.find(
        (item: { id: string }) => item.id === findbar,
      ),
      {
        id: findbar,
        status: "quarantined",
        reason: "rollback_unconfirmed",
        version: null,
        phase: null,
      },
    );
    assertEquals(calls.length, 1);
    assertEquals(shutdowns, 1);
  }
});

Deno.test("a command timer cancellation fault cannot replace a rejection or a confirmed rollback or disable", async () => {
  using env = await setup();
  const { first, calls, stopped, recovery, state } = env;
  let shutdowns = 0;
  state.shutdown = () => {
    shutdowns++;
    return Promise.resolve({ errors: [], timedOut: false });
  };
  const original = clearTimeout;
  let cancellations = 0;
  try {
    Object.assign(globalThis, {
      clearTimeout(timer: number) {
        original(timer);
        cancellations++;
        throw new Error("private timer detail");
      },
    });
    const conflict = new Error("revision conflict");
    state.result = () => Promise.reject(conflict);
    assert(
      await assertRejects(recovery.rollbackAction(first, findbar)) === conflict,
    );
    state.result = () => Promise.resolve({ status: "succeeded" });
    await recovery.rollbackAction(first, findbar)();
    await recovery.disable(findbar);
  } finally {
    Object.assign(globalThis, { clearTimeout: original });
  }
  assertEquals(cancellations, 3);
  assertEquals(calls.length, 2);
  assertEquals(stopped, [findbar]);
  assertEquals(shutdowns, 0);
  assertEquals(
    recovery.snapshot().find(
      (item: { id: string }) => item.id === findbar,
    )?.status,
    "disabled",
  );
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

for (const mode of ["test", "dev"]) {
  Deno.test(
    mode +
      " deferred signed rollback is distinct from update and clears with its owner",
    async () => {
      using env = await setup(mode);
      const { first, second, recovery, calls } = env;
      const old = new AbortController(), peer = new AbortController();
      const update = "update-deferred-" + findbar;
      const rollback = "rollback-deferred-" + findbar;
      recovery.noteWindowCleanupDeferral(findbar, old.signal, "rollback");
      for (const win of [first, second]) {
        win.render();
        assert(!win.get(update));
        const notice = win.get(rollback);
        assert(notice && notice.hasAttribute("disabled"));
        assertEquals(
          notice.attrs.get("label"),
          findbar + " — " +
            (mode === "dev"
              ? "閉じたウィンドウの処理中だったため、以前の版への復帰を見送りました。自動では再試行しません。"
              : "The rollback was deferred while closing a window. It won’t retry automatically."),
        );
      }
      recovery.noteWindowCleanupDeferral(findbar, old.signal, "rollback");
      recovery.noteWindowCleanupDeferral(findbar, peer.signal, "update");
      first.render();
      assert(first.get(rollback) && first.get(update));
      old.abort();
      second.render();
      assert(!second.get(rollback) && second.get(update));
      peer.abort();
      first.render();
      assert(!first.get(rollback) && !first.get(update));
      assertEquals(calls, []);
    },
  );
}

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
