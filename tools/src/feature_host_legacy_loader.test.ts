// SPDX-License-Identifier: MPL-2.0

import {
  assert,
  assertEquals,
  assertIsError,
  assertStrictEquals,
} from "@std/assert";

// Exercise the loader and its actual per-window promise registry. Substitute
// only the catalog, Gecko window/services, i18n, and the diagnostic sink.
const entry = new URL(
  "../../bridge/loader-features/loader/index.ts",
  import.meta.url,
);
const code = (await Deno.readTextFile(entry))
  .replace(/^import [^;]+;$/gm, "")
  .replace(
    "export default async function initScripts",
    "async function initScripts",
  );
const { start } = await import(
  "data:application/typescript," + encodeURIComponent(`
export function start({
  globalThis, Services, ChromeUtils, SessionStore, console, MODULES, JSON,
  _registerModuleLoadState, _rejectOtherLoadStates, isWebPanelChildWindow
}) {
  const document = globalThis.document;
  const MODULES_KEYS = {
    common: Object.keys(MODULES.common), static: Object.keys(MODULES.static)
  };
  const initI18NForBrowserChrome = () => {};
  ${code}
  return initScripts();
}
`)
);

const first = "./first/index.ts";
const peer = "./panel-sidebar/index.ts";
const other = "./static/index.ts";
const enabled = "noraneko.features.enabled";
const all = "__init_all__";
const marker = "https://example.invalid/private-page";
const failure = new Error(marker);

async function fixture(panel = false) {
  // Each window gets a separate instance even when the same test runs twice.
  const url = new URL("./modules-hooks.ts", entry);
  url.search = crypto.randomUUID();
  const hooks = await import(
    url.href
  ) as typeof import("../../bridge/loader-features/loader/modules-hooks.ts");
  const win = Object.assign(new EventTarget(), { closed: false, document: {} });
  const events: string[] = [];
  const errors: unknown[][] = [];
  const registrations: [string, boolean][] = [];
  const defaults: Record<string, string> = {};
  const selection = {
    read: () => defaults[enabled],
    parse: (text: string): unknown => JSON.parse(text),
  };
  const staticCatalog: Record<string, () => unknown> = {};
  const catalog: Record<string, () => unknown> = {
    [peer]: () => ({
      initBeforeSessionStoreInit() {
        events.push("peer prepare");
      },
      init() {
        events.push("peer init");
      },
      default: class {
        constructor() {
          events.push("peer construct");
        }
      },
    }),
  };
  const session = { ready: () => Promise.resolve() };
  const logger = {
    log() {},
    debug() {},
    error(...args: unknown[]) {
      errors.push(args);
    },
  };
  const state = (name: string) =>
    hooks.onModuleLoaded(name).then(
      () => "loaded",
      () => "rejected",
    );
  async function run(load: () => unknown, expected?: Error | "unloaded") {
    const common = { [first]: load, ...catalog };
    const pending = [first, peer, all, "./absent/index.ts"].map(state);
    const changes: string[] = [];
    const prefs = {
      getStringPref: (key: string, fallback: string) =>
        key === enabled ? selection.read() ?? fallback : fallback,
      getDefaultBranch: () => ({
        setStringPref(key: string, value: string) {
          defaults[key] = value;
        },
      }),
      lockPref() {},
      setStringPref(key: string) {
        changes.push(key);
      },
    };
    const outcome = await start({
      globalThis: win,
      MODULES: { common, static: staticCatalog },
      JSON: { stringify: JSON.stringify, parse: selection.parse },
      Services: { prefs },
      ChromeUtils: {
        importESModule: () => ({
          NoranekoConstants: { buildID2: "00000000-0000" },
        }),
      },
      SessionStore: {
        get promiseInitialized() {
          events.push("restore");
          return session.ready();
        },
      },
      console: logger,
      isWebPanelChildWindow: () => panel,
      _registerModuleLoadState(name: string, ok: boolean) {
        registrations.push([name, ok]);
        hooks._registerModuleLoadState(name, ok);
      },
      _rejectOtherLoadStates: hooks._rejectOtherLoadStates,
    }).then(() => undefined, (e: unknown) => e);
    if (expected === "unloaded") {
      assertIsError(outcome, Error, "Chrome document retired");
    } else assertStrictEquals(outcome, expected);
    assert(!changes.includes(enabled), "must not rewrite the user's selection");
    // The loader has settled. A remaining waiter is a failure, not an excuse
    // to leave the host test itself pending indefinitely.
    return Promise.all(pending.map((p) => Promise.race([p, "pending"])));
  }
  return {
    win,
    run,
    events,
    errors,
    registrations,
    logger,
    session,
    selection,
    staticCatalog,
  };
}

const peerEvents = ["peer prepare", "restore", "peer init", "peer construct"];

for (
  const [label, raw] of [
    ["invalid JSON", `{"common":["${first}"],"bad":"${marker}`],
    ["null", "null"],
    ["array", JSON.stringify([{ common: [first] }])],
    ["string", JSON.stringify(first)],
    ["unreadable", undefined],
  ] as const
) {
  Deno.test("legacy selection skips every module on " + label, async () => {
    const { run, selection, events, errors, registrations } = await fixture();
    selection.read = () => {
      if (raw === undefined) throw failure;
      return raw;
    };
    const states = await run(() => events.push("unexpected import"));
    assertEquals(events, ["restore"]);
    assertEquals(registrations, [[all, true]]);
    assertEquals(states, ["rejected", "rejected", "loaded", "rejected"]);
    assert(
      errors.flat().every((item) =>
        typeof item === "string" && !item.includes(marker)
      ),
    );
  });
}

for (
  const [label, common] of [
    ["absent", undefined],
    ["null", null],
    ["substring", `${marker}${first}`],
    ["mixed list", [first, 1]],
    ["object", { includes: [first] }],
  ] as const
) {
  Deno.test(
    "legacy selection preserves static with common " + label,
    async () => {
      const { run, selection, events, errors, registrations, staticCatalog } =
        await fixture();
      staticCatalog[other] = () => ({
        init() {
          events.push("static");
        },
      });
      selection.read = () => JSON.stringify({ common, static: [other] });
      const states = await run(() => events.push("unexpected import"));
      assertEquals(events, ["restore", "static"]);
      assertEquals(registrations, [[other, true], [all, true]]);
      assertEquals(states, ["rejected", "rejected", "loaded", "rejected"]);
      assert(
        errors.flat().every((item) =>
          typeof item === "string" && !item.includes(marker)
        ),
      );
    },
  );
}

Deno.test("legacy selection ignores inherited categories and prototype keys", async () => {
  const { run, selection, events, registrations } = await fixture();
  selection.read = () => `{"__proto__":{"common":["${peer}"]}}`;
  // Simulate inherited data locally, without changing Object.prototype.
  selection.parse = (text) =>
    Object.setPrototypeOf(JSON.parse(text), { common: [first] });
  const states = await run(() => events.push("unexpected import"));
  assertEquals(events, ["restore"]);
  assertEquals(registrations, [[all, true]]);
  assertEquals(states, ["rejected", "rejected", "loaded", "rejected"]);
});

Deno.test("legacy selection loads exact catalog matches once despite invalid static", async () => {
  const { run, selection, events, registrations, staticCatalog } =
    await fixture();
  staticCatalog[other] = () => events.push("unexpected static");
  selection.read = () =>
    JSON.stringify({
      common: [`${first}/suffix`, peer, peer, "constructor", "__proto__"],
      static: [other, { bad: marker }],
    });
  const states = await run(() => events.push("unexpected import"));
  assertEquals(events, peerEvents);
  assertEquals(registrations, [[peer, true], [all, true]]);
  assertEquals(states, ["rejected", "loaded", "loaded", "rejected"]);
});

for (const stage of ["import", "prepare", "init", "constructor"]) {
  Deno.test(
    "legacy failure is confined to its catalog entry at " + stage,
    async () => {
      const { run, events, errors, registrations } = await fixture();
      const states = await run(() => {
        if (stage === "import") throw failure;
        return {
          name: peer,
          initBeforeSessionStoreInit() {
            if (stage === "prepare") throw failure;
          },
          async init() {
            await Promise.resolve();
            if (stage === "prepare") events.push("started without preparation");
            if (stage === "init") throw failure;
          },
          default: class {
            constructor() {
              throw failure;
            }
          },
        };
      });
      assertEquals(events, peerEvents);
      assertEquals(states, ["rejected", "loaded", "loaded", "rejected"]);
      assertEquals(registrations, [[first, false], [peer, true], [all, true]]);
      assertEquals(errors.length, 1);
      assert(
        errors.flat().every((item) =>
          typeof item === "string" && !item.includes(marker)
        ),
      );
    },
  );
}

Deno.test("a failed diagnostic sink cannot stop an independent legacy module", async () => {
  const { run, events, logger } = await fixture();
  logger.log = logger.debug = logger.error = () => {
    throw failure;
  };
  assertEquals(
    await run(() => {
      throw failure;
    }),
    ["rejected", "loaded", "loaded", "rejected"],
  );
  assertEquals(events, peerEvents);
});

Deno.test("legacy catalog identity survives shadowed names and reports the actual order", async () => {
  const { run, events, registrations } = await fixture();
  const states = await run(() => ({
    name: all,
    initBeforeSessionStoreInit() {
      events.push("prepare");
    },
    init() {
      events.push("init");
    },
    default: class {
      constructor() {
        events.push("construct");
      }
    },
  }));
  assertEquals(states, ["loaded", "loaded", "loaded", "rejected"]);
  assertEquals(registrations, [[first, true], [peer, true], [all, true]]);
  assertEquals(events, [
    "prepare",
    "peer prepare",
    "restore",
    "init",
    "construct",
    "peer init",
    "peer construct",
  ]);
});

Deno.test("a web panel still loads only its sidebar without the browser restore barrier", async () => {
  const { run, events } = await fixture(true);
  const states = await run(() => events.push("unexpected import"));
  assertEquals(states, ["rejected", "loaded", "loaded", "rejected"]);
  assertEquals(events, ["peer prepare", "peer init", "peer construct"]);
});

for (const phase of ["import", "prepare", "restore", "init", "construct"]) {
  Deno.test(
    "retiring the chrome document during legacy " + phase +
      " prevents stale activation",
    async () => {
      const { run, win, events, session, registrations } = await fixture();
      const retire = (at: string) => {
        if (at !== phase) return;
        if (phase === "prepare" || phase === "init") win.closed = true;
        else win.document = {};
        events.push("retired");
      };
      session.ready = () => Promise.resolve().then(() => retire("restore"));
      const states = await run(async () => {
        await Promise.resolve();
        retire("import");
        return {
          initBeforeSessionStoreInit() {
            retire("prepare");
          },
          init() {
            return Promise.resolve().then(() => retire("init"));
          },
          default: class {
            constructor() {
              events.push("construct");
              retire("construct");
            }
          },
        };
      });
      assertEquals(events.at(-1), "retired");
      assertEquals(registrations, []);
      assertEquals(states, ["rejected", "rejected", "rejected", "rejected"]);
    },
  );
}

Deno.test("SessionStore failure seals all legacy waiters without activating a feature", async () => {
  const { run, events, session, registrations } = await fixture();
  session.ready = () => Promise.reject(failure);
  const states = await run(() => ({
    init() {
      events.push("init");
    },
  }), failure);
  assertEquals(events, ["peer prepare", "restore"]);
  assertEquals(registrations, []);
  assertEquals(states, ["rejected", "rejected", "rejected", "rejected"]);
});

Deno.test("unloading while the last module waits retains completed registrations", async () => {
  const { win, run, registrations, staticCatalog, events } = await fixture();
  const entered = Promise.withResolvers<void>();
  const wait = Promise.withResolvers<void>();
  staticCatalog[other] = () => ({
    init() {
      entered.resolve();
      return wait.promise;
    },
    default: class {
      constructor() {
        events.push("stale constructor");
      }
    },
  });
  const result = run(() => ({}), "unloaded");
  await entered.promise;
  win.dispatchEvent(new Event("unload"));
  assertEquals(await result, ["loaded", "loaded", "rejected", "rejected"]);
  wait.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  assertEquals(registrations, [[first, true], [peer, true]]);
  assert(!events.includes("stale constructor"));
});

for (const phase of ["import", "prepare", "restore", "init"]) {
  for (const late of ["resolve", "reject"]) {
    Deno.test(
      "legacy unload retires a pending " + phase + " before late " + late,
      async () => {
        const { win, run, session, events, registrations, errors } =
          await fixture();
        const entered = Promise.withResolvers<void>();
        const wait = Promise.withResolvers<void>();
        const pause = () => {
          entered.resolve();
          return wait.promise;
        };
        if (phase === "restore") session.ready = pause;
        const result = run(async () => {
          if (phase === "import") await pause();
          return {
            initBeforeSessionStoreInit: () =>
              phase === "prepare" ? pause() : undefined,
            init: () => phase === "init" ? pause() : undefined,
            default: class {
              constructor() {
                events.push("stale constructor");
              }
            },
          };
        }, "unloaded");
        await entered.promise;
        const before = events.slice();
        // In Gecko the unloading document can still be current and open.
        win.dispatchEvent(new Event("unload"));
        const endOfTurn = () =>
          new Promise<void>((resolve) => setTimeout(resolve, 0));
        const outcome = await Promise.race([
          result,
          endOfTurn().then(() => "pending"),
        ]);
        if (late === "resolve") wait.resolve();
        else wait.reject(failure);
        await endOfTurn();
        assertEquals(outcome, ["rejected", "rejected", "rejected", "rejected"]);
        assertEquals(registrations, []);
        assertEquals(events, before);
        assertEquals(errors, []);
      },
    );
  }
}
