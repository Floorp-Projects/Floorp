// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { HUB_PANEL_MENU_DEFINITION as menu } from "../../browser-features/packages/hub-panel-menu/catalog.ts";

async function fixture(
  mode = "test",
  policy = "findbar-placement",
  menuOptIn = false,
) {
  const globals = ["Services", "ChromeUtils", "Components"].map((name) =>
    [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  const events: string[] = [];
  const isMenu = policy === menu.featureId;
  const version = isMenu ? "hub-menu-v1" : "v1";
  const digest = isMenu ? menu.fixtures["hub-menu-v1"].digest : "a".repeat(64);
  let shared = false;
  let invalid = false;
  let exposed = false;
  let stopFails = false;
  let brokenObserver = false;
  let brokenRelease = false;
  let failCancellation: "heartbeat" | "Stop" | null = null;
  let allocation: Promise<void> | undefined;
  let runtime = "test";
  const watchers = new Map<string, () => void>();
  let onStart: (() => void) | undefined;
  let onAttach: (() => Promise<boolean>) | undefined;
  let onHealth: (() => Promise<string>) | undefined;
  let now = 0;
  let heartbeat: (() => Promise<void>) | undefined;
  let monitoring = false, denyTimer = false, armed = false;
  const actor = {
    sendQuery(op: string) {
      events.push(op);
      if (op === "Start") {
        onStart?.();
        return Promise.resolve({
          pid: invalid ? 11 : process.osPid,
          remoteType: process.remoteType,
          health: version,
          digest,
          request: isMenu
            ? '{"type":"app-menu.register","descriptor":{"command":"open-hub"}}'
            : '{"type":"findbar-placement.register","placement":"top"}',
        });
      }
      if (op === "Health") return onHealth?.() ?? Promise.resolve(version);
      if (op === "Attach" && onAttach) return onAttach();
      if (op === "Stop" && stopFails) {
        return Promise.reject(new Error("unavailable"));
      }
      return Promise.resolve(true);
    },
  };
  let process = {
    childID: 2,
    osPid: 22,
    canSend: true,
    remoteType: "",
    getActor: () => actor,
  };
  let before: typeof process | undefined;
  const mock = (name: string, value: unknown) =>
    Object.defineProperty(globalThis, name, { configurable: true, value });
  const observers = new Set<unknown>();
  mock("Services", {
    appinfo: { processID: 11 },
    prefs: {
      getStringPref: () => runtime,
      addObserver: (name: string, callback: () => void) =>
        watchers.set(name, callback),
      removeObserver: (name: string, callback: () => void) => {
        if (watchers.get(name) === callback) watchers.delete(name);
      },
      getBoolPref: (key: string) =>
        key === "nora.dev.hub_panel_menu_process" ? menuOptIn : true,
    },
    uuid: { generateUUID: () => "{" + crypto.randomUUID() + "}" },
    obs: {
      addObserver: (o: unknown) => observers.add(o),
      removeObserver: (o: unknown) => {
        if (brokenObserver) throw new Error("observer removal failed");
        return observers.delete(o);
      },
    },
  });
  mock("Components", {
    classes: {
      "@mozilla.org/processtools-service;1": {
        getService: () => ({
          kill: (pid: number) => events.push("kill-" + pid),
        }),
      },
    },
    interfaces: {},
  });
  mock("ChromeUtils", {
    now: () => now,
    importESModule: () => ({
      setTimeout(run: () => Promise<void>, ms: number) {
        if (monitoring && ms === 1000) {
          heartbeat = run;
          return -1;
        }
        if (monitoring && ms === 1500) {
          if (denyTimer) throw new Error("no timer");
          armed = true;
        }
        return setTimeout(run, ms);
      },
      clearTimeout(id: number) {
        if (id === -1) {
          heartbeat = undefined;
          return;
        }
        armed = false;
        clearTimeout(id);
        const phase = events.at(-1) === "Stop" ? "Stop" : "heartbeat";
        if (failCancellation === phase) {
          failCancellation = null;
          throw new Error(phase + " cancellation failed");
        }
      },
      PrivateBrowsingUtils: {
        isWindowPrivate: (win: { isPrivate?: boolean }) =>
          "isPrivate" in win ? win.isPrivate : false,
      },
    }),
    registerProcessActor: () => {},
    unregisterProcessActor: () => {},
    getAllDOMProcesses: () =>
      exposed || shared ? [process] : before ? [before] : [],
    requestProcInfo: () =>
      Promise.resolve({
        children: [{
          pid: process.osPid,
          childID: process.childID,
          type: "webIsolated",
          origin: process.remoteType.split("=")[1],
          windows: shared ? [{}] : [],
        }],
      }),
    ensureHeadlessContentProcess: (remoteType: string) => {
      events.push("allocate");
      process.remoteType = remoteType;
      exposed = true;
      return Promise.resolve(allocation).then(() => ({
        domProcess: process,
        invalidateKeepAlive: () => {
          events.push("release");
          if (brokenRelease) throw new Error("release failed");
        },
      }));
    },
  });
  // Emulate the module build substitution, keeping the startup prefs on.
  const url = new URL(
    "../../browser-features/modules/modules/feature-host/WindowPolicyProcess.sys.mts",
    import.meta.url,
  );
  const source = (await Deno.readTextFile(url)).replace(
    "./BrokerRequest.ts",
    new URL("./BrokerRequest.ts", url).href,
  );
  const { WindowPolicyProcess } = await import(
    "data:application/typescript," + encodeURIComponent(
      source.replaceAll("import.meta.env.MODE", JSON.stringify(mode)),
    ) + "#" + crypto.randomUUID()
  );
  const lifecycle = new WindowPolicyProcess(
    policy,
    version,
    digest,
    () => events.push("unavailable"),
  );
  return {
    events,
    watchers,
    setRuntime(value: string) {
      runtime = value;
      watchers.get("nora.startup.mode")?.();
    },
    menuEnabled(value: boolean) {
      menuOptIn = value;
      watchers.get("nora.dev.hub_panel_menu_process")?.();
    },
    onStart(callback: () => void) {
      onStart = callback;
    },
    onAttach(callback: () => Promise<boolean>) {
      onAttach = callback;
    },
    monitor(callback: () => Promise<string>, deny = false) {
      monitoring = true;
      denyTimer = deny;
      onHealth = callback;
    },
    timerArmed: () => armed,
    scheduled: () => !!heartbeat,
    elapse(value: number) {
      now += value;
    },
    pulse() {
      if (!heartbeat) throw new Error("heartbeat not scheduled");
      const run = heartbeat;
      heartbeat = undefined;
      return run();
    },
    nextProcess() {
      exposed = false;
      process = {
        ...process,
        childID: process.childID + 1,
        osPid: process.osPid + 1,
      };
    },
    disconnect() {
      process.canSend = false;
    },
    shutdown(childID: number) {
      for (const observer of [...observers]) {
        if (typeof observer === "function") {
          observer({
            QueryInterface: () => ({
              get: (key: string) => key === "childID" ? childID : null,
            }),
          });
        }
      }
    },
    remoteType: () => process.remoteType,
    observers,
    lifecycle,
    activate: () =>
      lifecycle.activate("{}", () => {
        events.push("publish");
        return "{}";
      }),
    peer: () =>
      new WindowPolicyProcess(
        "back-button-visibility",
        version,
        digest,
        () => events.push("peer unavailable"),
      ),
    gate: (promise?: Promise<void>) => {
      allocation = promise;
    },
    failCleanup: (kind: "observer" | "keep") => {
      brokenObserver = kind === "observer";
      brokenRelease = kind === "keep";
    },
    failNextCancellation(phase: "heartbeat" | "Stop" = "heartbeat") {
      failCancellation = phase;
    },
    existing: (type: string, differentActor = false) => {
      process.remoteType = type;
      before = differentActor ? { ...process } : process;
    },
    wrongPid: () => {
      invalid = true;
    },
    shared: () => {
      shared = true;
    },
    failStop: () => {
      stopFails = true;
    },
    close: () => {
      for (const [name, desc] of globals) {
        if (desc) {
          Object.defineProperty(globalThis, name, desc);
        } else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

const windowContext = (id: number) =>
  JSON.stringify({ epoch: "qa", generation: 1, windowId: "w" + id });

async function expectPolicyRefusal(
  submit: () => Promise<unknown>,
  message: string,
  code: string,
) {
  const error = await assertRejects(submit, Error, message);
  assertEquals({ ...error }, { code, retryable: false });
  assertEquals("retryAfterMs" in error, false);
}

function browserDocument() {
  return { documentElement: { getAttribute: () => "navigator:browser" } };
}

async function placementFixture(cleanup: DisposableStack) {
  const t = await fixture();
  cleanup.defer(t.close);
  const path = new URL(
    "../../browser-features/modules/modules/feature-host/FindbarPlacement.sys.mts",
    import.meta.url,
  );
  const { publishFindbarPlacement: publish, observeFindbarPlacement: observe } =
    await import(path.href);
  const win = {
    closed: false,
    toolbar: { visible: true },
    location: { href: "chrome://browser/content/browser.xhtml" },
    isPrivate: false,
    document: browserDocument(),
  };
  return { win, publish, observe };
}

for (const phase of ["publication", "mute", "resume", "subscription"]) {
  Deno.test(
    "generation retirement interrupts policy delivery during " + phase,
    async () => {
      using cleanup = new DisposableStack();
      const { win, publish, observe } = await placementFixture(cleanup);
      let live = true;
      const later: (string | null)[] = [];
      const initial: (string | null)[] = [];
      let armed = false;
      cleanup.defer(observe(win, () => {
        if (!armed) return;
        armed = false;
        live = false;
        observe(win, (value: string | null) => initial.push(value))();
      }));
      cleanup.defer(observe(win, (value: string | null) => later.push(value)));
      armed = phase === "publication";
      const release = publish(win, "top", undefined, () => live);
      cleanup.defer(release);
      if (phase === "resume") release.include(false);
      if (phase === "mute" || phase === "resume") {
        armed = true;
        release.include(phase === "resume");
      }
      if (phase === "subscription") {
        live = false;
        observe(win, (value: string | null) => initial.push(value))();
      }
      assertEquals(
        initial,
        [null],
        "an initial snapshot must follow immediate revocation",
      );
      const expected = phase === "publication"
        ? [null]
        : phase === "resume"
        ? [null, "top", null]
        : [null, "top"];
      assertEquals(
        later,
        expected,
        "the rest of an interrupted delivery must wait for release",
      );
      assertThrows(() => release.include(true), Error, "stale window policy");
      assertThrows(
        () => publish(win, "browser-default"),
        Error,
        "already owned",
      );
      release();
      assertEquals(
        later,
        [...expected, null],
        "the cleanup still reaches every subscriber",
      );
      const fresh = publish(win, "browser-default");
      cleanup.defer(fresh);
      release();
      assertEquals(
        later.at(-1),
        "browser-default",
        "late cleanup cannot remove a replacement",
      );
    },
  );
}

Deno.test("failed owner validation cannot leave a reserved window policy", async () => {
  using cleanup = new DisposableStack();
  const { win, publish, observe } = await placementFixture(cleanup);
  const seen: (string | null)[] = [];
  cleanup.defer(observe(win, (value: string | null) => seen.push(value)));
  assertThrows(
    () =>
      publish(win, "top", undefined, () => {
        throw new Error("unreadable owner");
      }),
    AggregateError,
    "publication failed",
  );
  assertEquals(
    seen,
    [null, null],
    "an unreadable owner produces only a withdrawal",
  );
  const next = publish(win, "browser-default");
  cleanup.defer(next);
  assertEquals(seen.at(-1), "browser-default");
});

Deno.test("window policies do not follow an outer window to its next document", async () => {
  using cleanup = new DisposableStack();
  const { win, publish, observe } = await placementFixture(cleanup);
  const old = publish(win, "top");
  cleanup.defer(old);
  const calls: (string | null)[] = [];
  const listener = (value: string | null) => calls.push(value);
  const unsubscribe = observe(win, listener);
  cleanup.defer(unsubscribe);
  win.document = browserDocument();
  cleanup.defer(observe(win, listener));
  assertEquals(calls, ["top", null]);
  const fresh = publish(win, "browser-default");
  cleanup.defer(fresh);
  assertThrows(() => old.include(false), Error, "stale window policy");
  unsubscribe();
  old();
  fresh.include(false);
  fresh.include(true);
  fresh();
  assertEquals(calls, [
    "top",
    null,
    "browser-default",
    null,
    "browser-default",
    null,
  ]);
});

for (const fail of [false, true]) {
  Deno.test(
    "window policy stops delivery across replacement during " +
      (fail ? "failed publication" : "publication"),
    async () => {
      using cleanup = new DisposableStack();
      const { win, publish, observe } = await placementFixture(cleanup);
      const calls: (string | null)[] = [];
      cleanup.defer(observe(win, (value: string | null) => {
        if (value !== "top") return;
        win.document = browserDocument();
        if (fail) throw new Error("interrupted");
      }));
      cleanup.defer(observe(win, (value: string | null) => calls.push(value)));
      if (fail) {
        assertThrows(
          () => publish(win, "top"),
          AggregateError,
          "publication failed",
        );
      } else {
        const old = publish(win, "top");
        cleanup.defer(old);
        assertThrows(() => old.include(false), Error, "stale window policy");
        old();
      }
      assertEquals(calls, [null]);
      cleanup.defer(observe(win, (value: string | null) => calls.push(value)));
      cleanup.defer(publish(win, "browser-default"));
      assertEquals(calls, [null, null, "browser-default"]);
    },
  );
}

for (const phase of ["publication", "undo", "stop", "preview", "observe"]) {
  Deno.test(
    "window policy never treats asynchronous " + phase + " as proven removal",
    async () => {
      using cleanup = new DisposableStack();
      const { win, publish, observe } = await placementFixture(cleanup);
      const calls: (string | null)[] = [];
      cleanup.defer(observe(win, (value: string | null) => calls.push(value)));
      const gate = Promise.withResolvers<void>();
      let armed = false, reports = 0, asyncCalls = 0;
      const listen = (value: string | null) => {
        if (!armed) return;
        if (value === "top" && phase === "undo") throw new Error("refused");
        if (
          asyncCalls || (value === "top") !==
            (phase === "publication" || phase === "observe")
        ) return;
        asyncCalls++;
        return gate.promise;
      };
      if (phase !== "observe") cleanup.defer(observe(win, listen));
      armed = true;
      if (phase === "publication" || phase === "undo") {
        assertThrows(
          () => publish(win, "top", () => reports++),
          AggregateError,
          "publication failed",
        );
        assertEquals(reports, 1);
      } else {
        const old = publish(win, "top");
        if (phase === "preview") {
          assertThrows(
            () => old.include(false),
            AggregateError,
            "preview failed",
          );
        }
        if (phase === "observe") {
          assertThrows(() => observe(win, listen), Error, "synchronous");
        }
        assertThrows(() => old(), AggregateError, "removal failed");
        old();
      }
      assertEquals(asyncCalls, 1);
      assertEquals(
        calls,
        phase === "preview" ? [null, "top", null, null] : [null, "top", null],
      );
      assertThrows(() => publish(win, "top"), Error, "cleanup unconfirmed");
      gate.reject(new Error("late listener detail"));
      await Promise.resolve();
      assertThrows(
        () => publish(win, "browser-default"),
        Error,
        "cleanup unconfirmed",
      );
      const fresh = { ...win, document: browserDocument() };
      publish(fresh, "browser-default")();
    },
  );
}

Deno.test("window policy refuses a thenable initial notification without installing the observer", async () => {
  using cleanup = new DisposableStack();
  const { win, publish, observe } = await placementFixture(cleanup);
  let calls = 0;
  assertThrows(
    () =>
      observe(win, () => {
        calls++;
        return {
          then() {
            throw new Error("late thenable");
          },
        };
      }),
    Error,
    "synchronous",
  );
  assertEquals(calls, 1);
  assertThrows(() => publish(win, "top"), Error, "cleanup unconfirmed");
  win.document = browserDocument();
  publish(win, "browser-default")();
  assertEquals(calls, 1);
});

for (const stage of ["stop", "undo", "recovered"]) {
  Deno.test(
    "window policy cleanup must be proven before another publication: " + stage,
    async () => {
      using cleanup = new DisposableStack();
      const { win, publish, observe } = await placementFixture(cleanup);
      const calls: (string | null)[] = [];
      let armed = false;
      const detach = observe(win, (value: string | null) => {
        if (!armed) return;
        if (value === "top" && stage !== "stop") throw new Error("refused");
        if (value === null && stage !== "recovered") {
          throw new Error("cannot prove cleanup");
        }
      });
      cleanup.defer(detach);
      cleanup.defer(observe(win, (value: string | null) => calls.push(value)));
      armed = true;
      const reports: unknown[][] = [];
      const report = (...args: unknown[]) => {
        reports.push(args);
      };
      if (stage === "stop") {
        const old = publish(win, "top", report);
        assertThrows(() => old(), AggregateError, "removal failed");
        old();
        assertThrows(() => old.include(true), Error, "stale window policy");
      } else {
        assertThrows(
          () => publish(win, "top", report),
          AggregateError,
          "publication failed",
        );
      }
      // When publish throws there is no lease to report cleanup through.
      // Never forward listener errors or payloads to the host.
      assertEquals(reports, stage === "undo" ? [[]] : []);
      detach();
      assertEquals(calls, [null, "top", null]);
      if (stage === "recovered") {
        const next = publish(win, "browser-default");
        next();
        assertEquals(calls, [null, "top", null, "browser-default", null]);
      } else {
        for (let i = 0; i < 2; i++) {
          assertThrows(
            () => publish(win, "browser-default"),
            Error,
            "cleanup unconfirmed",
          );
          assertEquals(calls, [null, "top", null]);
        }
        const other = { ...win, document: browserDocument() };
        const peer = publish(other, "top");
        peer();
        const back = await import(
          new URL(
            "../../browser-features/modules/modules/feature-host/BackButtonVisibility.sys.mts",
            import.meta.url,
          ).href
        );
        const healthy = back.publishBackButtonVisibility(win, "user-setting");
        healthy();
        win.document = browserDocument();
        const replacement = publish(win, "browser-default");
        replacement();
        assertEquals(calls, [null, "top", null]);
      }
    },
  );
}

Deno.test("a skipped withdrawal does not permit reuse of its original document", async () => {
  using cleanup = new DisposableStack();
  const { win, publish, observe } = await placementFixture(cleanup);
  const original = win.document;
  const calls: (string | null)[] = [];
  cleanup.defer(observe(win, (value: string | null) => calls.push(value)));
  const release = publish(win, "top");
  win.isPrivate = true;
  release();
  win.isPrivate = false;
  assertEquals(calls, [null, "top"]);
  assertThrows(
    () => publish(win, "browser-default"),
    Error,
    "cleanup unconfirmed",
  );
  win.document = browserDocument();
  const next = publish(win, "browser-default");
  next();
  win.document = original;
  assertThrows(() => publish(win, "top"), Error, "cleanup unconfirmed");
  assertEquals(calls, [null, "top"]);
});

Deno.test("a failed preview can be withdrawn synchronously before a replacement", async () => {
  using cleanup = new DisposableStack();
  const { win, publish, observe } = await placementFixture(cleanup);
  const old = publish(win, "top");
  let fail = true;
  const seen: (string | null)[] = [];
  cleanup.defer(observe(win, (value: string | null) => {
    seen.push(value);
    if (value === null && fail) throw new Error("cannot preview");
  }));
  assertThrows(() => old.include(false), AggregateError, "preview failed");
  fail = false;
  old();
  const next = publish(win, "browser-default");
  next();
  assertEquals(seen, ["top", null, null, "browser-default", null]);
});

Deno.test("same-document withdrawal survives a hidden toolbar", async () => {
  using cleanup = new DisposableStack();
  const { win, publish, observe } = await placementFixture(cleanup);
  const lease = publish(win, "top");
  cleanup.defer(lease);
  const calls: (string | null)[] = [];
  cleanup.defer(observe(win, (value: string | null) => calls.push(value)));
  win.toolbar.visible = false;
  assertThrows(() => lease.include(false), Error, "stale window policy");
  lease();
  assertEquals(calls, ["top", null]);
});

Deno.test("eligibility checks cannot release and then mute a replacement owner", async () => {
  using cleanup = new DisposableStack();
  const { win, publish, observe } = await placementFixture(cleanup);
  const old = publish(win, "top");
  cleanup.defer(old);
  const calls: (string | null)[] = [];
  cleanup.defer(observe(win, (value: string | null) => calls.push(value)));
  let replace = true;
  Object.defineProperty(win.toolbar, "visible", {
    get() {
      if (replace) {
        replace = false;
        old();
        cleanup.defer(publish(win, "browser-default"));
      }
      return true;
    },
  });
  assertThrows(() => old.include(false), Error, "stale window policy");
  assertEquals(calls, ["top", null, "browser-default"]);
});

Deno.test("Gecko window close withdraws from its exact original document once", async () => {
  using cleanup = new DisposableStack();
  const { win, publish, observe } = await placementFixture(cleanup);
  const lease = publish(win, "top");
  cleanup.defer(lease);
  const calls: (string | null)[] = [];
  cleanup.defer(observe(win, (value: string | null) => calls.push(value)));
  const original = win.document;
  win.closed = true;
  assertThrows(() => lease.include(false), Error, "stale window policy");
  lease(original);
  lease(original);
  assertEquals(calls, ["top", null]);
  assertThrows(() => publish(win, "top"), Error, "ineligible");
});

for (
  const reason of [
    "private",
    "replacement",
    "other",
    "web-panel",
    "discarded",
  ] as const
) {
  Deno.test("Gecko close cannot notify a " + reason + " document", async () => {
    using cleanup = new DisposableStack();
    const { win, publish, observe } = await placementFixture(cleanup);
    const lease = publish(win, "top");
    cleanup.defer(lease);
    const calls: (string | null)[] = [];
    cleanup.defer(observe(win, (value: string | null) => calls.push(value)));
    const original = win.document;
    win.closed = true;
    if (reason === "private") win.isPrivate = true;
    if (reason === "replacement") win.document = browserDocument();
    if (reason === "web-panel") win.location.href += "?floorpWebPanelId=1";
    if (reason === "discarded") {
      Object.defineProperty(win, "document", {
        get() {
          throw new Error("discarded");
        },
      });
    }
    lease(reason === "other" ? browserDocument() : original);
    assertEquals(calls, ["top"]);
  });
}

Deno.test("a terminal withdrawal rechecks the document before each callback", async () => {
  using cleanup = new DisposableStack();
  const { win, publish, observe } = await placementFixture(cleanup);
  const lease = publish(win, "top");
  cleanup.defer(lease);
  const first: (string | null)[] = [], second: (string | null)[] = [];
  cleanup.defer(observe(win, (value: string | null) => {
    first.push(value);
    if (value === null) win.document = browserDocument();
  }));
  cleanup.defer(observe(win, (value: string | null) => second.push(value)));
  win.closed = true;
  lease(win.document);
  assertEquals(first, ["top", null]);
  assertEquals(second, ["top"]);
});

for (const reason of ["private", "closed", "discarded"] as const) {
  Deno.test(
    "window policy cleanup does not retarget a " + reason + " window",
    async () => {
      using cleanup = new DisposableStack();
      const { win, publish, observe } = await placementFixture(cleanup);
      const old = publish(win, "top");
      cleanup.defer(old);
      const calls: (string | null)[] = [];
      cleanup.defer(observe(win, (value: string | null) => calls.push(value)));
      if (reason === "private") win.isPrivate = true;
      if (reason === "closed") win.closed = true;
      if (reason === "discarded") {
        Object.defineProperty(win, "document", {
          get() {
            throw new Error("discarded");
          },
        });
      }
      old();
      assertEquals(calls, ["top"]);
    },
  );
}

Deno.test("window policy listener slots are per window and policy, including duplicate callbacks", async () => {
  using cleanup = new DisposableStack();
  const t = await fixture();
  cleanup.defer(t.close);
  const base = new URL(
    "../../browser-features/modules/modules/feature-host/",
    import.meta.url,
  );
  const { publishFindbarPlacement, observeFindbarPlacement: observe } =
    await import(new URL("FindbarPlacement.sys.mts", base).href);
  const { observeBackButtonVisibility } = await import(
    new URL("BackButtonVisibility.sys.mts", base).href
  );
  const win = {
    closed: false,
    toolbar: { visible: true },
    location: { href: "chrome://browser/content/browser.xhtml" },
    document: { documentElement: { getAttribute: () => "navigator:browser" } },
  };
  const release = publishFindbarPlacement(win, "top");
  cleanup.defer(release);
  const values: (string | null)[] = [];
  const listener = (value: string | null) => values.push(value);
  const subscribe = () => {
    const off = observe(win, listener);
    cleanup.defer(off);
    return off;
  };
  const full = () => {
    const count = values.length;
    assertEquals(
      assertThrows(subscribe, Error).message,
      "window policy listener limit",
    );
    assertEquals(values.length, count);
  };
  const first = subscribe();
  for (let i = 1; i < 128; i++) subscribe();
  assertEquals(values, Array(128).fill("top"));
  full();
  const other: (string | null)[] = [];
  const independent = (value: string | null) => other.push(value);
  cleanup.defer(observe({ ...win }, independent));
  cleanup.defer(observeBackButtonVisibility(win, independent));
  assertEquals(other, [null, null]);
  first();
  first();
  let failedCalls = 0;
  assertThrows(
    () =>
      observe(win, () => {
        failedCalls++;
        throw new Error("initial notification failed");
      }),
    Error,
    "initial notification failed",
  );
  subscribe();
  full();
  assertEquals(values, Array(129).fill("top"));
  values.length = 0;
  release();
  release();
  assertEquals(values, Array(128).fill(null));
  assertEquals(other, [null, null]);
  assertEquals(failedCalls, 1);
});

for (const resume of [false, true]) {
  Deno.test(
    "a placement retired during " + (resume ? "resume" : "mute") +
      " fences later listeners and replacement",
    async () => {
      using cleanup = new DisposableStack();
      const t = await fixture();
      cleanup.defer(t.close);
      const path = new URL(
        "../../browser-features/modules/modules/feature-host/FindbarPlacement.sys.mts",
        import.meta.url,
      );
      const {
        publishFindbarPlacement: publish,
        observeFindbarPlacement: observe,
      } = await import(path.href);
      const win = {
        closed: false,
        toolbar: { visible: true },
        location: { href: "chrome://browser/content/browser.xhtml" },
        document: {
          documentElement: { getAttribute: () => "navigator:browser" },
        },
      };
      const old = publish(win, "top");
      cleanup.defer(old);
      if (resume) old.include(false);
      let armed = false;
      let refusal: string | undefined;
      const replace = () => publish(win, "browser-default");
      cleanup.defer(observe(win, () => {
        if (!armed) return;
        armed = false;
        old();
        try {
          cleanup.defer(replace());
        } catch (error) {
          refusal = (error as Error).message;
        }
      }));
      const peer: (string | null)[] = [];
      cleanup.defer(observe(win, (value: string | null) => peer.push(value)));
      const before = resume ? null : "top";
      assertEquals(peer, [before]);
      armed = true;
      old.include(resume);
      assertEquals(refusal, "findbar placement already owned");
      assertEquals(
        peer,
        [before, null],
        "only the nested removal reaches the peer",
      );
      const fresh = replace();
      cleanup.defer(fresh);
      old();
      assertThrows(() => old.include(!resume), Error, "stale window policy");
      assertEquals(peer, [before, null, "browser-default"]);
      fresh();
      assertEquals(peer, [before, null, "browser-default", null]);
    },
  );
}

for (const phase of ["Start", "registration"] as const) {
  Deno.test(`isolated policy is not ready during ${phase}`, async () => {
    const t = await fixture();
    const probes: Promise<PromiseSettledResult<unknown>[]>[] = [];
    const probe = () => {
      probes.push(Promise.allSettled([
        t.lifecycle.attachWindow(windowContext(1)),
        Promise.try(() => t.lifecycle.health()),
      ]));
    };
    try {
      if (phase === "Start") t.onStart(probe);
      await t.lifecycle.activate("{}", () => {
        if (phase === "registration") probe();
        return "{}";
      });
      assertEquals(probes.length, 1);
      assertEquals(
        (await probes[0]).map((result) => result.status),
        ["rejected", "rejected"],
      );
      assertEquals(t.events, ["allocate", "Start"]);
      assertEquals(t.lifecycle.health(), "v1");
      await t.lifecycle.attachWindow(windowContext(1));
      assertEquals(t.events, ["allocate", "Start", "Attach"]);
    } finally {
      await t.lifecycle.deactivate();
      t.close();
    }
  });
}

Deno.test("isolated registration cannot acknowledge a generation revoked during the broker call", async () => {
  const t = await fixture();
  try {
    await assertRejects(() =>
      t.lifecycle.activate("{}", () => {
        t.setRuntime("production");
        t.setRuntime("test");
        return "{}";
      })
    );
    assertEquals(t.lifecycle.activationStepForTests, "registration");
    assertThrows(() => t.lifecycle.health(), Error, "unavailable");
    await assertRejects(() => t.lifecycle.attachWindow(windowContext(1)));
    await t.lifecycle.deactivate();
    assertEquals(t.events, [
      "allocate",
      "Start",
      "unavailable",
      "Stop",
      "release",
    ]);
  } finally {
    await t.lifecycle.deactivate();
    t.close();
  }
});

Deno.test("an Attach reply cannot revive a disconnected actor before the shutdown notification", async () => {
  const t = await fixture();
  const reply = Promise.withResolvers<boolean>();
  t.onAttach(() => reply.promise);
  try {
    await t.activate();
    const attaching = t.lifecycle.attachWindow(windowContext(1));
    t.disconnect();
    reply.resolve(true);
    await assertRejects(() => attaching, Error, "attachment rejected");
    assertThrows(() => t.lifecycle.health(), Error, "unavailable");
    await assertRejects(() => t.lifecycle.attachWindow(windowContext(2)));
    assertEquals(t.events, ["allocate", "Start", "publish", "Attach"]);
    t.shutdown(2);
    await t.lifecycle.deactivate();
    assertEquals(t.events.slice(-2), ["unavailable", "release"]);
  } finally {
    reply.resolve(true);
    await t.lifecycle.deactivate();
    t.close();
  }
});

Deno.test("isolated policy limits the opening envelope before allocating or registering a child", async () => {
  const t = await fixture();
  const context = JSON.stringify({ epoch: "qa", generation: 1 });
  try {
    for (const value of [context.padEnd(513), null, ["wrong shape"]]) {
      await expectPolicyRefusal(
        () => t.lifecycle.activate(value, () => "{}"),
        "policy message limit",
        typeof value === "string" ? "QUOTA_EXCEEDED" : "INVALID_ARGUMENT",
      );
    }
    for (const key of ["version", "digest"]) {
      const peer = t.peer();
      peer[key] = "a".repeat(65);
      await expectPolicyRefusal(
        () => peer.activate(context, () => "{}"),
        "policy message limit",
        "QUOTA_EXCEEDED",
      );
    }
    assertEquals(t.events, []);
    assertEquals(t.watchers.size, 0);
    assertEquals(t.observers.size, 0);
    await t.lifecycle.activate(context.padEnd(512), () => "{}");
    assertEquals(t.lifecycle.health(), "v1");
    assertEquals(t.events, ["allocate", "Start"]);
  } finally {
    await t.lifecycle.deactivate();
    t.close();
  }
});

Deno.test("an oversized Attach never reaches sendQuery or a pending attachment slot", async () => {
  const t = await fixture();
  try {
    await t.activate();
    const before = [...t.events];
    for (
      const value of [windowContext(1).padEnd(513), null, {
        windowId: "window",
      }]
    ) {
      await expectPolicyRefusal(
        () => t.lifecycle.attachWindow(value),
        "policy message limit",
        typeof value === "string" ? "QUOTA_EXCEEDED" : "INVALID_ARGUMENT",
      );
    }
    assertEquals(t.events, before);
    await t.lifecycle.attachWindow(windowContext(1).padEnd(512));
    assertEquals(t.events, [...before, "Attach"]);
    assertEquals(t.lifecycle.health(), "v1");
  } finally {
    await t.lifecycle.deactivate();
    t.close();
  }
});

Deno.test("isolated Attach bounds outstanding sends before reentry and never blocks Stop", async () => {
  const t = await fixture();
  const gates: PromiseWithResolvers<boolean>[] = [];
  const sends: Promise<void>[] = [];
  const send = () => t.lifecycle.attachWindow(windowContext(gates.length));
  let excess: Promise<void> | undefined;
  let throwOnce = false;
  t.onAttach(() => {
    if (throwOnce) {
      throwOnce = false;
      throw new Error("send failed");
    }
    const gate = Promise.withResolvers<boolean>();
    gates.push(gate);
    if (gates.length === 128) excess = send();
    return gate.promise;
  });
  try {
    await t.activate();
    for (let i = 0; i < 128; i++) sends.push(send());
    assertEquals(gates.length, 128);
    await expectPolicyRefusal(
      () => excess!,
      "attachment limit",
      "RATE_LIMITED",
    );
    assertEquals(t.lifecycle.health(), "v1");
    gates[0].resolve(true);
    await sends[0];
    throwOnce = true;
    await assertRejects(send, Error, "send failed");
    sends.push(send());
    assertEquals(gates.length, 129);
    await assertRejects(send, Error, "attachment limit");
    gates[1].reject(new Error("child rejected"));
    await assertRejects(() => sends[1], Error, "child rejected");
    sends.push(send());
    assertEquals(gates.length, 130);
    await assertRejects(send, Error, "attachment limit");
    await t.lifecycle.deactivate();
    assertEquals(t.events.slice(-2), ["Stop", "release"]);
    for (const gate of gates) gate.resolve(true);
    for (const pending of sends.slice(2)) {
      await assertRejects(() => pending, Error, "attachment rejected");
    }
    assertEquals(t.observers.size, 0);
  } finally {
    for (const gate of gates) gate.resolve(true);
    await Promise.allSettled([...sends, excess]);
    await t.lifecycle.deactivate();
    t.close();
  }
});

Deno.test("outstanding Attach survives retirement until reply or matching child exit, never both", async () => {
  const t = await fixture();
  const gates: PromiseWithResolvers<boolean>[] = [];
  const batches: Promise<PromiseSettledResult<void>[]>[] = [];
  let count = 0;
  const fill = async () => {
    const peer = t.peer();
    const gate = Promise.withResolvers<boolean>();
    gates.push(gate);
    t.onAttach(() => {
      count++;
      return gate.promise;
    });
    try {
      await peer.activate("{}", () => "{}");
      const pending = Array.from(
        { length: 128 },
        (_, i) => peer.attachWindow(windowContext(i)),
      );
      batches.push(Promise.allSettled<void>(pending));
    } finally {
      await peer.deactivate();
      t.nextProcess();
    }
  };
  const expectFull = async () => {
    const peer = t.peer();
    t.onAttach(() => {
      count++;
      return Promise.resolve(true);
    });
    try {
      await peer.activate("{}", () => "{}");
      await expectPolicyRefusal(
        () => peer.attachWindow(windowContext(1)),
        "Core attachment limit",
        "RATE_LIMITED",
      );
    } finally {
      await peer.deactivate();
      t.nextProcess();
    }
  };
  try {
    for (let i = 0; i < 12; i++) await fill();
    assertEquals(count, 1536);
    t.shutdown(999);
    await expectFull();
    assertEquals(count, 1536);
    // A JS actor may never settle a query after its process has gone.
    t.shutdown(2);
    await fill();
    assertEquals(count, 1664);
    gates[0].resolve(true);
    const late = await batches[0];
    assertEquals(late.filter((r) => r.status === "rejected").length, 128);
    await expectFull();
    assertEquals(count, 1664);
    t.shutdown(3);
    for (const gate of gates.slice(2)) gate.resolve(true);
    await Promise.all(batches.slice(2));
    assertEquals(t.observers.size, 0);
  } finally {
    for (const gate of gates) gate.resolve(true);
    await Promise.all(batches);
    t.close();
  }
});

Deno.test("losing the trial runtime while allocating a process permanently fences its generation", async () => {
  const t = await fixture();
  const allocation = Promise.withResolvers<void>();
  try {
    t.gate(allocation.promise);
    const activating = t.activate();
    assertEquals(t.events, ["allocate"]);
    t.setRuntime("production");
    t.setRuntime("test");
    allocation.resolve();
    await assertRejects(() => activating);
    await t.lifecycle.deactivate();
    assertEquals(t.events, ["allocate", "unavailable", "release"]);
    assertEquals(t.watchers.size, 0);
    assertEquals(t.observers.size, 0);
  } finally {
    await t.lifecycle.deactivate();
    t.close();
  }
});

Deno.test("removing the AppMenu opt-in during Start drops the reply before publication", async () => {
  const t = await fixture("dev", menu.featureId, true);
  try {
    t.onStart(() => t.menuEnabled(false));
    await assertRejects(t.activate);
    await t.lifecycle.deactivate();
    assertEquals(t.events, [
      "allocate",
      "Start",
      "unavailable",
      "Stop",
      "release",
    ]);
    assertEquals(t.watchers.size, 0);
    assertEquals(t.observers.size, 0);
  } finally {
    await t.lifecycle.deactivate();
    t.close();
  }
});

Deno.test("revocation retires a live policy once without allowing a later attachment", async () => {
  const t = await fixture();
  try {
    await t.activate();
    t.setRuntime("dev");
    assertEquals(t.lifecycle.health(), "v1");
    t.setRuntime("production");
    t.setRuntime("test");
    assertThrows(() => t.lifecycle.health());
    await assertRejects(() => t.lifecycle.attachWindow("{}"));
    await t.lifecycle.deactivate();
    assertEquals(t.events, [
      "allocate",
      "Start",
      "publish",
      "unavailable",
      "Stop",
      "release",
    ]);
    assertEquals(t.watchers.size, 0);
    assertEquals(t.observers.size, 0);
  } finally {
    await t.lifecycle.deactivate();
    t.close();
  }
});

Deno.test("isolated Findbar requires an exact child identity and a dedicated process", async () => {
  for (const failure of ["wrongPid", "shared"] as const) {
    const t = await fixture();
    try {
      t[failure]();
      await assertRejects(t.activate);
      assertEquals(
        t.lifecycle.activationStepForTests,
        failure === "shared" ? "process-identity" : "process-reply",
      );
      assertThrows(() => t.lifecycle.health(), Error, "unavailable");
      await assertRejects(() => t.lifecycle.attachWindow(windowContext(1)));
      assertEquals(t.events.includes("Attach"), false);
      await t.lifecycle.deactivate();
      assertEquals(t.events.includes("publish"), false);
      assertEquals(t.events.includes("release"), true);
      assertEquals(t.observers.size, 0);
    } finally {
      t.close();
    }
  }
});

Deno.test("child allocation and broker registration are distinguished without inspecting the error", async () => {
  for (const step of ["process-allocation", "registration"]) {
    const t = await fixture();
    const error = new Error("lifecycle deadline");
    try {
      if (step === "process-allocation") t.gate(Promise.reject(error));
      await assertRejects(() =>
        t.lifecycle.activate("{}", () => {
          throw error;
        })
      );
      assertEquals(t.lifecycle.activationStepForTests, step);
      assertThrows(() => t.lifecycle.health(), Error, "unavailable");
      await assertRejects(() => t.lifecycle.attachWindow(windowContext(1)));
      assertEquals(t.events.includes("Attach"), false);
    } finally {
      await t.lifecycle.deactivate();
      t.close();
    }
  }
});
Deno.test("when ownership changes during shutdown, never terminate the shared process", async () => {
  const t = await fixture();
  try {
    await t.activate();
    assertEquals(t.events.includes("publish"), true);
    t.shared();
    t.failStop();
    await assertRejects(() => t.lifecycle.deactivate());
    assertEquals(t.events.some((event) => event.startsWith("kill-")), false);
    assertEquals(t.events.at(-1), "release");
    assertEquals(t.observers.size, 0);
  } finally {
    t.close();
  }
});

Deno.test("production and stage deny isolated startup before process allocation", async () => {
  for (const mode of ["production", "stage", "test-packaged"]) {
    const t = await fixture(mode);
    try {
      await assertRejects(t.activate);
      assertEquals(t.events, []);
      assertEquals(t.observers.size, 0);
    } finally {
      await t.lifecycle.deactivate();
      t.close();
    }
  }
});

Deno.test("only the very same unused Gecko preallocation can become the new child", async () => {
  for (
    const [type, replaced] of [["web", false], ["webIsolated", false], [
      "prealloc",
      true,
    ], ["prealloc", false]] as const
  ) {
    const t = await fixture();
    try {
      t.existing(type, replaced);
      if (type === "prealloc" && !replaced) {
        await t.activate();
        assertEquals(t.events, ["allocate", "Start", "publish"]);
      } else {
        await assertRejects(t.activate);
        assertEquals(t.events, ["allocate"]);
      }
    } finally {
      await t.lifecycle.deactivate();
      t.close();
    }
    assertEquals(t.events.at(-1), "release");
    assertEquals(t.observers.size, 0);
  }
});

Deno.test("Back uses a separate origin and is denied before allocation outside test builds", async () => {
  for (const mode of ["production", "stage", "test-packaged", "dev", "test"]) {
    const t = await fixture(mode, "back-button-visibility");
    try {
      if (mode === "test" || mode === "dev") {
        await t.activate();
        assertEquals(
          /^webIsolated=https:\/\/fh-back-[a-f0-9-]{36}\.invalid$/.test(
            t.remoteType(),
          ),
          true,
        );
      } else {
        await assertRejects(t.activate);
        assertEquals(t.events, []);
      }
    } finally {
      await t.lifecycle.deactivate();
      t.close();
    }
  }
});

Deno.test("Wheel, Forward and Multirow use distinct assigned origins in test builds only", async () => {
  for (
    const [id, prefix] of [
      ["tab-strip-wheel-guard", "fh-wheel-"],
      ["forward-button-visibility", "fh-forward-"],
      ["multirow-newtab-placement", "fh-multirow-"],
    ]
  ) {
    for (
      const mode of ["production", "stage", "test-packaged", "dev", "test"]
    ) {
      const t = await fixture(mode, id);
      try {
        if (mode === "test" || mode === "dev") {
          await t.activate();
          assertEquals(
            t.remoteType().startsWith("webIsolated=https://" + prefix),
            true,
          );
          assertEquals(t.events, ["allocate", "Start", "publish"]);
        } else {
          await assertRejects(t.activate);
          assertEquals(t.events, []);
        }
      } finally {
        await t.lifecycle.deactivate();
        t.close();
      }
    }
  }
});

Deno.test("AppMenu needs its own explicit dev/test opt-in before process allocation", async () => {
  for (const mode of ["production", "stage", "test-packaged", "dev", "test"]) {
    for (const enabled of [false, true]) {
      const t = await fixture(mode, menu.featureId, enabled);
      try {
        if (enabled && (mode === "test" || mode === "dev")) {
          await t.activate();
          assertEquals(
            /^webIsolated=https:\/\/fh-menu-[a-f0-9-]{36}\.invalid$/.test(
              t.remoteType(),
            ),
            true,
          );
          assertEquals(t.events, ["allocate", "Start", "publish"]);
          assertEquals(t.lifecycle.health(), "hub-menu-v1");
        } else {
          await assertRejects(t.activate);
          assertEquals(t.events, []);
        }
      } finally {
        await t.lifecycle.deactivate();
        t.close();
      }
      assertEquals(t.observers.size, 0);
    }
  }
});

Deno.test("the AppMenu child verifies its own version, digest and capability before sandbox creation", async () => {
  const url = new URL(
    "../../browser-features/modules/actors/NRWindowPolicyProcessChild.sys.mts",
    import.meta.url,
  );
  const source = (await Deno.readTextFile(url))
    .replaceAll("import.meta.env.MODE", '"test"')
    .replaceAll(
      'from "../../packages/',
      'from "' + new URL("../../packages/", url).href,
    );
  // Stop at the first Gecko-only operation. No sandbox or native process
  // is simulated here. The real child code performs the catalog and SHA checks.
  const prelude = `
    class JSProcessActorChild {}
    const Services = {
      appinfo: { remoteType: "webIsolated=https://fh-menu-${crypto.randomUUID()}.invalid",
        appBuildID: "${
    menu.fixtures["hub-menu-v1"].compatibility.runtimeBuildIds[0]
  }" },
      scriptSecurityManager: { createNullPrincipal() { throw new Error("verified menu pin"); } }
    };
  `;
  const { NRWindowPolicyProcessChild } = await import(
    "data:application/typescript," + encodeURIComponent(prelude + source)
  );
  const start = (version: string, digest: string) =>
    new NRWindowPolicyProcessChild().receiveMessage({
      name: "Start",
      data: { version, digest, context: '{"epoch":"qa","generation":1}' },
    });
  for (const { version, digest } of Object.values(menu.fixtures)) {
    await assertRejects(
      () => start(version, digest),
      Error,
      "verified menu pin",
    );
  }
  await assertRejects(
    () => start("v1", menu.fixtures["hub-menu-v1"].digest),
    Error,
    "invalid policy start",
  );
  await assertRejects(
    () => start("hub-menu-v2", menu.fixtures["hub-menu-v1"].digest),
    Error,
    "incompatible policy fixture",
  );
});

Deno.test("pending Gecko allocations count across policies until late keep-alives are released", async () => {
  const t = await fixture();
  const gate = Promise.withResolvers<void>();
  try {
    await t.activate();
    t.gate(gate.promise);
    const peers = Array.from({ length: 11 }, t.peer);
    const starts = peers.map((p) => p.activate("{}", () => "{}"));
    void Promise.allSettled(starts);
    t.gate();
    const excess = t.peer();
    const attempt = () => excess.activate("{}", () => "{}");
    await expectPolicyRefusal(attempt, "process limit", "QUOTA_EXCEEDED");
    assertEquals(excess.activationStepForTests, "process-limit");
    await assertRejects(
      () => peers[0].activate("{}", () => "{}"),
      Error,
      "invalid window policy generation",
    );
    assertEquals(t.events.filter((e) => e === "allocate").length, 12);
    // Stopping cannot wait behind allocation, nor return outstanding slots early.
    for (const p of peers) await p.deactivate();
    await assertRejects(attempt, Error, "process limit");
    await t.lifecycle.deactivate();
    assertEquals(t.events.slice(-2), ["Stop", "release"]);
    t.gate(gate.promise);
    const last = attempt();
    await excess.deactivate();
    gate.resolve();
    for (const promise of [...starts, last]) {
      await assertRejects(
        () => promise,
        Error,
        "retired window policy generation",
      );
    }
    assertEquals(t.events.filter((e) => e === "release").length, 13);
    assertEquals(t.events.filter((e) => e === "Start").length, 1);
    assertEquals(t.observers.size, 0);
    for (let i = 0; i < 14; i++) {
      t.gate(Promise.reject(new Error("native allocation failed")));
      const retry = t.peer();
      await assertRejects(
        () => retry.activate("{}", () => "{}"),
        Error,
        "native allocation failed",
      );
      await retry.deactivate();
    }
  } finally {
    gate.resolve();
    await t.lifecycle.deactivate();
    t.close();
  }
});

for (
  const [scenario, dispatch, delivery] of [
    ["before", 0, 1499],
    ["at deadline", 0, 1500],
    ["after deadline", 0, 1501],
    ["dispatch", 1500, 0],
    ["no timer", 0, 0],
  ] as const
) {
  Deno.test(`isolated policy heartbeat enforces its response budget before timer delivery: ${scenario}`, async () => {
    const t = await fixture();
    let protectedSend = false;
    try {
      t.monitor(() => {
        protectedSend = t.timerArmed();
        t.elapse(dispatch);
        return Promise.resolve().then(() => {
          t.elapse(delivery);
          return "v1";
        });
      }, scenario === "no timer");
      await t.activate();
      await t.pulse();
      const valid = scenario === "before";
      assertEquals(
        t.events.filter((e) => e === "unavailable").length,
        valid ? 0 : 1,
      );
      assertEquals(
        t.events.filter((e) => e === "Health").length,
        scenario === "no timer" ? 0 : 1,
      );
      assertEquals(protectedSend, scenario !== "no timer");
      assertEquals(t.timerArmed(), false);
      assertEquals(t.scheduled(), valid);
      if (valid) assertEquals(t.lifecycle.health(), "v1");
      else {
        assertThrows(() => t.lifecycle.health(), Error, "unavailable");
        await assertRejects(
          () => t.lifecycle.attachWindow(windowContext(1)),
          Error,
          "rejected",
        );
        assertEquals(t.events.includes("Attach"), false);
      }
    } finally {
      await t.lifecycle.deactivate();
      t.close();
    }
    assertEquals(t.events.slice(-2), ["Stop", "release"]);
    assertEquals(t.observers.size, 0);
    assertEquals(t.watchers.size, 0);
  });
}

Deno.test("heartbeat cancellation failure still stops the actor and releases its owners once", async () => {
  const t = await fixture();
  try {
    await t.activate();
    t.failNextCancellation();
    await assertRejects(
      () => t.lifecycle.deactivate(),
      Error,
      "heartbeat cancellation failed",
    );
    await t.lifecycle.deactivate();
    assertEquals(t.events.slice(-2), ["Stop", "release"]);
    assertEquals(t.events.filter((event) => event === "release").length, 1);
    assertEquals(t.watchers.size, 0);
    assertEquals(t.observers.size, 0);
  } finally {
    t.close();
  }
});

Deno.test("heartbeat cancellation failure cannot hide an unconfirmed keep-alive release", async () => {
  const t = await fixture();
  try {
    await t.activate();
    t.failNextCancellation();
    t.failCleanup("keep");
    const error = await assertRejects(
      () => t.lifecycle.deactivate(),
      AggregateError,
    );
    assertEquals(error.errors.map((e) => e.message), [
      "heartbeat cancellation failed",
      "release failed",
    ]);
    assertEquals(t.events.slice(-2), ["Stop", "release"]);
    assertEquals(t.watchers.size, 0);
    assertEquals(t.observers.size, 0);
  } finally {
    t.close();
  }
});

Deno.test("an acknowledged Stop is never retried as a forced exit after timer cleanup fails", async () => {
  const t = await fixture();
  try {
    await t.activate();
    // The first cancellation is the heartbeat, the second guards Stop.
    t.failNextCancellation("Stop");
    const error = await assertRejects(() => t.lifecycle.deactivate(), Error);
    await t.lifecycle.deactivate();
    assertEquals(t.events.filter((e) => e.startsWith("kill-")), []);
    assertEquals(t.events.slice(-2), ["Stop", "release"]);
    assertEquals(t.events.filter((e) => e === "release").length, 1);
    assertEquals(t.observers.size, 0);
    assertEquals(t.watchers.size, 0);
    assertEquals(error.message, "Stop cancellation failed");
  } finally {
    t.close();
  }
});

Deno.test("Stop timer cleanup cannot mask unproven process ownership", async () => {
  const t = await fixture();
  try {
    await t.activate();
    t.shared();
    t.failStop();
    t.failNextCancellation("Stop");
    const error = await assertRejects(
      () => t.lifecycle.deactivate(),
      AggregateError,
    );
    assertEquals(error.errors.map((e) => e.message), [
      "Stop cancellation failed",
      "Window policy process ownership unproven",
    ]);
    assertEquals(t.events.filter((e) => e.startsWith("kill-")), []);
    assertEquals(t.events.slice(-2), ["Stop", "release"]);
    assertEquals(t.observers.size, 0);
    assertEquals(t.watchers.size, 0);
  } finally {
    t.close();
  }
});

Deno.test("observer cleanup failure still releases the keep-alive and reports failure", async () => {
  const t = await fixture();
  try {
    await t.activate();
    t.failCleanup("observer");
    await assertRejects(
      () => t.lifecycle.deactivate(),
      Error,
      "observer removal failed",
    );
    await t.lifecycle.deactivate();
    assertEquals(t.events.slice(-2), ["Stop", "release"]);
  } finally {
    t.close();
  }
});

Deno.test("an unproven keep-alive release cannot refund its process slot", async () => {
  const t = await fixture();
  const gate = Promise.withResolvers<void>();
  try {
    await t.activate();
    t.failCleanup("keep");
    await assertRejects(
      () => t.lifecycle.deactivate(),
      Error,
      "release failed",
    );
    t.failCleanup("observer");
    t.gate(gate.promise);
    const peers = Array.from({ length: 11 }, t.peer);
    const starts = peers.map((p) => p.activate("{}", () => "{}"));
    void Promise.allSettled(starts);
    t.gate();
    await assertRejects(
      () => t.peer().activate("{}", () => "{}"),
      Error,
      "process limit",
    );
    for (const p of peers) await p.deactivate();
    gate.resolve();
    for (const promise of starts) {
      await assertRejects(
        () => promise,
        Error,
        "retired window policy generation",
      );
    }
    assertEquals(t.events.filter((e) => e === "allocate").length, 12);
  } finally {
    gate.resolve();
    t.close();
  }
});
