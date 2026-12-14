// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import { setImmediate } from "node:timers/promises";

// Substitute only Vite's catalog and the browser window/services. Keep the
// actual override loader, including its fire-and-forget import behavior.
const entry = new URL(
  "../../browser-features/chrome/static/overrides/overrides.ts",
  import.meta.url,
);
const code = (await Deno.readTextFile(entry))
  .replace("import.meta.glob", "glob")
  .replace("export class Overrides", "class Overrides");
const { create } = await import(
  "data:application/typescript," + encodeURIComponent(`
export function create({globalThis, Services, console, glob}) {
  const document = globalThis.document;
  ${code}
  return Overrides;
}
`)
);

const first = "./workspaces/index.ts";
const peer = "./designs/index.ts";
const marker = "https://example.invalid/private-page";
const failure = new Error(marker);

function fixture(common: unknown = [first, peer]) {
  const win = { closed: false, document: {} };
  const events: string[] = [];
  const errors: unknown[][] = [];
  const writes: unknown[][] = [];
  const prefs = {
    getStringPref: () => JSON.stringify({ common }),
    setStringPref: (...args: unknown[]) => writes.push(args),
    clearUserPref: (...args: unknown[]) => writes.push(args),
  };
  const logger = { error: (...args: unknown[]) => errors.push(args) };
  const callbacks: Array<() => unknown> = [() => events.push("first")];
  const firstModule = { load: (): unknown => ({ overrides: callbacks }) };
  const Overrides = create({
    globalThis: win,
    console: logger,
    Services: { prefs },
    glob: (pattern: string) => {
      assertEquals(pattern, "./modules/*/index.ts");
      return {
        "./modules/workspaces/index.ts": () => {
          events.push("import first");
          return firstModule.load();
        },
        "./modules/designs/index.ts": () => {
          events.push("import peer");
          return { overrides: [() => events.push("peer")] };
        },
      };
    },
  });
  async function run() {
    // Observe the original unhandled failure without masking unrelated ones.
    const unhandled: unknown[] = [];
    const onFailure = (e: PromiseRejectionEvent) => {
      if (e.reason !== failure) return;
      unhandled.push(e.reason);
      e.preventDefault();
    };
    globalThis.addEventListener("unhandledrejection", onFailure);
    try {
      const instance = Overrides.getInstance();
      assertStrictEquals(Overrides.getInstance(), instance);
      await setImmediate();
      assertEquals(unhandled, []);
      assertEquals(writes, []);
      assert(
        errors.flat().every((v) =>
          typeof v === "string" && !v.includes(marker)
        ),
      );
    } finally {
      globalThis.removeEventListener("unhandledrejection", onFailure);
    }
  }
  return { run, win, events, prefs, logger, errors, callbacks, firstModule };
}

Deno.test("static overrides load each exact common catalog key once", async () => {
  const t = fixture([
    peer,
    "workspaces",
    "./workspaces",
    first,
    first,
    "unknown",
    peer,
  ]);
  await t.run();
  assertEquals(t.events, ["import peer", "import first", "peer", "first"]);
  assertEquals(t.errors, []);
});

for (
  const [label, value] of [
    ["invalid JSON", "{" + marker],
    ["null", "null"],
    ["missing common", "{}"],
    ["string", JSON.stringify({ common: first })],
    ["mixed list", JSON.stringify({ common: [first, null, peer] })],
    ["failed read", undefined],
  ] as const
) {
  Deno.test(
    "static overrides skip invalid common selection on " + label,
    async () => {
      const t = fixture();
      t.prefs.getStringPref = () => {
        if (value === undefined) throw failure;
        return value;
      };
      await t.run();
      assertEquals(t.events, []);
    },
  );
}

for (const phase of ["load", "rejection", "callback", "async callback"]) {
  Deno.test(
    "an independent static override survives a failure in " + phase,
    async () => {
      const t = fixture();
      t.firstModule.load = () => {
        if (phase === "load") throw failure;
        if (phase === "rejection") return Promise.reject(failure);
        return {
          overrides: [() => {
            if (phase === "callback") throw failure;
            return Promise.reject(failure);
          }],
        };
      };
      await t.run();
      assertEquals(t.events, ["import first", "import peer", "peer"]);
      assertEquals(t.errors.length, 1);
    },
  );
}

Deno.test("failed static override diagnostics do not suppress other imports", async () => {
  const t = fixture();
  t.firstModule.load = () => {
    throw failure;
  };
  t.logger.error = () => {
    throw failure;
  };
  await t.run();
  assertEquals(t.events, ["import first", "import peer", "peer"]);
});

Deno.test("no static overrides are imported in a closed window", async () => {
  const t = fixture();
  t.win.closed = true;
  await t.run();
  assertEquals(t.events, []);
});

Deno.test("a replaced document cannot receive a pending static override", async () => {
  const t = fixture();
  t.firstModule.load = () =>
    Promise.resolve().then(() => {
      t.win.document = {};
      return { overrides: t.callbacks };
    });
  await t.run();
  assertEquals(t.events, ["import first", "import peer"]);
});

Deno.test("a synchronous close stops the remaining static overrides", async () => {
  const t = fixture();
  t.callbacks.unshift(() => {
    t.win.closed = true;
  });
  await t.run();
  assertEquals(t.events, ["import first", "import peer"]);
});

Deno.test("a delayed static import never holds a peer or patches after close", async () => {
  const t = fixture();
  const pending = Promise.withResolvers<unknown>();
  t.firstModule.load = () => pending.promise;
  await t.run();
  assertEquals(t.events, ["import first", "import peer", "peer"]);
  t.win.closed = true;
  pending.resolve({ overrides: t.callbacks });
  await setImmediate();
  assertEquals(t.events, ["import first", "import peer", "peer"]);
  assertEquals(t.errors, []);
});
