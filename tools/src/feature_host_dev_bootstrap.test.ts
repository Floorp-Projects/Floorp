// SPDX-License-Identifier: MPL-2.0

import {
  assertEquals,
  assertStrictEquals,
  assertStringIncludes,
} from "@std/assert";

// Run chrome_root with the packaged bridge helpers. Only the window, Gecko
// services and the HTTP import are substituted. Scope the doubles to one
// bootstrap invocation rather than installing them on the Deno global.
async function boot(
  initialize: () => void,
  options: { failWrite?: boolean; testChild?: boolean } = {},
) {
  const entry = new URL(
    "../../bridge/startup/src/chrome_root.ts",
    import.meta.url,
  );
  const original = await Deno.readTextFile(entry);
  const httpImport = "import(`${url}?t=${Date.now()}`)";
  // Fail immediately if the bridge changes. Never try a real HTTP import.
  assertStringIncludes(original, httpImport);
  const source = original
    .replaceAll('from "./', 'from "' + new URL(".", entry).href)
    .replaceAll("import.meta.env.MODE", options.testChild ? '"test"' : '"dev"')
    .replace(httpImport, "loader")
    .replace(
      "const launchDevPort =",
      `export async function start({
      globalThis, document, ChromeUtils, Services, loader
    }) {
      const launchDevPort =`,
    ) + "\n}";
  const { start } = await import(
    "data:application/typescript," + encodeURIComponent(source)
  );
  const events: string[] = [];
  const markers = new Map<string, string>();
  const doc = { readyState: "complete" };
  const env = {
    globalThis: { closed: false, document: doc },
    document: doc,
    ChromeUtils: {
      importESModule(uri: string) {
        events.push(uri);
      },
    },
    Services: {
      ppmm: { sharedData: { has: () => true } },
      prefs: {
        getBoolPref: (name: string) => name === "nora.dev.allow_http_loader",
        setStringPref(name: string, value: string) {
          if (options.failWrite && name === "nora.startup.error" && value) {
            throw new Error("write failed");
          }
          markers.set(name, value);
        },
      },
    },
    loader: {
      default() {
        events.push("loader");
        initialize();
      },
    },
  };
  const error = await start(env).then(
    () => undefined,
    (reason: unknown) => reason,
  );
  assertEquals(events, [
    "resource://noraneko/modules/BrowserGlue.sys.mjs",
    "loader",
  ]);
  return { markers, error };
}

Deno.test("dev bootstrap keeps loader text out of the profile", async () => {
  const failure = new Error("tab https://example.invalid/private-path");
  const { markers, error } = await boot(() => {
    throw failure;
  });
  assertStrictEquals(error, failure);
  assertEquals(markers.get("nora.startup.loader"), "");
  assertEquals(markers.get("nora.startup.error"), "dev-loader-failed");
});

Deno.test("dev diagnostics never call a loader's coercion hooks or replace the failure", async () => {
  let calls = 0;
  const failure = {
    toString() {
      calls++;
      throw new Error("broken formatter");
    },
  };
  for (const failWrite of [false, true]) {
    const { markers, error } = await boot(() => {
      throw failure;
    }, { failWrite });
    assertEquals(calls, 0);
    assertStrictEquals(error, failure);
    assertEquals(
      markers.get("nora.startup.error"),
      failWrite ? "" : "dev-loader-failed",
    );
  }
});

Deno.test("success still reports loaded and a test child leaves its owner's markers alone", async () => {
  const { markers, error } = await boot(() => {});
  assertEquals(error, undefined);
  assertEquals(markers.get("nora.startup.loader"), "loaded");
  assertEquals(markers.get("nora.startup.error"), "");
  const failure = new Error("child");
  const child = await boot(() => {
    throw failure;
  }, { testChild: true });
  assertStrictEquals(child.error, failure);
  assertEquals(child.markers.size, 0);
});
