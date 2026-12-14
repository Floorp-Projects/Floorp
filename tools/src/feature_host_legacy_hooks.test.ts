// SPDX-License-Identifier: MPL-2.0
import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert";

type Hooks =
  typeof import("../../bridge/loader-features/loader/modules-hooks.ts");

function hooks(): Promise<Hooks> {
  const url = new URL(
    "../../bridge/loader-features/loader/modules-hooks.ts",
    import.meta.url,
  );
  url.searchParams.set("window", crypto.randomUUID());
  return import(url.href);
}

async function missing(h: Hooks, name: string) {
  // A completed batch must already have settled this request. Don't hang
  // the test (or rely on a wall-clock delay) if the promise got stranded.
  const state = h.onModuleLoaded(name);
  await assertRejects(
    () => Promise.race([state, Promise.resolve()]),
    Error,
    "Module Not Found",
  );
}

Deno.test("a failed legacy module does not strand unrelated or future waiters", async () => {
  const h = await hooks();
  const failed = h.onModuleLoaded("broken");
  const muted = failed.catch(() => {});
  const absent = h.onModuleLoaded("absent");
  const absentResult = absent.catch(() => {});
  const healthy = h.onModuleLoaded("healthy");
  h._registerModuleLoadState("broken", false);
  h._registerModuleLoadState("healthy", true);
  h._registerModuleLoadState("__init_all__", true);
  await h._rejectOtherLoadStates();
  await Promise.all([
    muted,
    absentResult,
    healthy,
    h.onModuleLoaded("__init_all__"),
  ]);
  assertStrictEquals(h.onModuleLoaded("healthy"), healthy);
  assertStrictEquals(h.onModuleLoaded("broken"), failed);
  await assertRejects(() => failed, Error, "Failed to load module : broken");
  await missing(h, "absent");
  await missing(h, "later");
});

Deno.test("failure before subscription is local and remains observable after closing twice", async () => {
  const h = await hooks();
  h._registerModuleLoadState("early", false);
  await h._rejectOtherLoadStates();
  await h._rejectOtherLoadStates();
  await assertRejects(
    () => h.onModuleLoaded("early"),
    Error,
    "Failed to load module : early",
  );
  await missing(h, "missing");
});

Deno.test("late completions cannot publish modules after the batch closes", async () => {
  const h = await hooks();
  h._registerModuleLoadState("live", true);
  const waiting = h.onModuleLoaded("waiting").catch((e) => e.message);
  const closing = h._rejectOtherLoadStates();
  h._registerModuleLoadState("waiting", true);
  h._registerModuleLoadState("never-requested", true);
  await closing;
  assertEquals(await waiting, "Module Not Found");
  await missing(h, "never-requested");
  await h.onModuleLoaded("live");
});

Deno.test("module outcomes do not cross window loader instances", async () => {
  const a = await hooks(), b = await hooks();
  const first = a.onModuleLoaded("a").catch((e) => e.message);
  const second = b.onModuleLoaded("a");
  await a._rejectOtherLoadStates();
  b._registerModuleLoadState("a", true);
  await b._rejectOtherLoadStates();
  assertEquals(await first, "Module Not Found");
  await second;
});
