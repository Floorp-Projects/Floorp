// SPDX-License-Identifier: MPL-2.0

import {
  assert,
  assertEquals,
  assertStrictEquals,
  assertStringIncludes,
} from "@std/assert";
import { writePrivateProfile } from "./hotfix_process_recovery.ts";

// Run chrome_root with the packaged bridge helpers. Only the window, Gecko
// services and the HTTP import are substituted. Scope the doubles to one
// bootstrap invocation rather than installing them on the Deno global.
async function boot(
  initialize: () => void,
  options: {
    failWrite?: boolean;
    testChild?: boolean;
    testOwner?: boolean;
    bundle?: boolean;
    closeOnLoad?: boolean;
    replaceOnLoad?: boolean;
  } = {},
) {
  const entry = new URL(
    "../../bridge/startup/src/chrome_root.ts",
    import.meta.url,
  );
  const original = await Deno.readTextFile(entry);
  const httpImport = "import(`${url}?t=${Date.now()}`)";
  // Fail immediately if the bridge changes. Never try a real HTTP import.
  assertStringIncludes(original, httpImport);
  const bundled = !!(options.testChild || options.testOwner) &&
    options.bundle === true;
  const source = original
    .replaceAll('from "./', 'from "' + new URL(".", entry).href)
    .replaceAll(
      "import.meta.env.MODE",
      options.testChild || options.testOwner ? '"test"' : '"dev"',
    )
    .replaceAll(
      "import.meta.env.FLOORP_BUNDLED_TRIAL",
      options.bundle ? '"enabled"' : "undefined",
    )
    .replaceAll('import("chrome://noraneko/content/core.js")', "packaged")
    .replace(httpImport, "loader")
    .replace(
      "const launchDevPort =",
      `export async function start({
      globalThis, document, ChromeUtils, Services, loader, packaged
    }) {
      const launchDevPort =`,
    ) + "\n}";
  const { start } = await import(
    "data:application/typescript," + encodeURIComponent(source)
  );
  const events: string[] = [];
  const optionsSeen: unknown[] = [];
  const markers = new Map<string, string>();
  const doc = { readyState: "complete" };
  const marks: string[] = [];
  const env = {
    globalThis: {
      closed: false,
      document: doc,
      performance: { mark: (name: string) => marks.push(name) },
    },
    document: doc,
    ChromeUtils: {
      importESModule(uri: string) {
        events.push(uri);
      },
    },
    Services: {
      ppmm: { sharedData: { has: () => !options.testOwner, set: () => {} } },
      prefs: {
        getBoolPref: (name: string) =>
          !bundled && name === "nora.dev.allow_http_loader",
        setStringPref(name: string, value: string) {
          if (options.failWrite && name === "nora.startup.error" && value) {
            throw new Error("write failed");
          }
          markers.set(name, value);
        },
      },
    },
    loader: {
      default(arg?: unknown) {
        optionsSeen.push(arg);
        events.push("loader");
        initialize();
      },
    },
    packaged: {
      default(arg?: unknown) {
        optionsSeen.push(arg);
        events.push("packaged");
        initialize();
        if (options.closeOnLoad) env.globalThis.closed = true;
        if (options.replaceOnLoad) env.globalThis.document = { ...doc };
      },
    },
  };
  const error = await start(env).then(
    () => undefined,
    (reason: unknown) => reason,
  );
  assertEquals(events, [
    "resource://noraneko/modules/BrowserGlue.sys.mjs",
    bundled ? "packaged" : "loader",
  ]);
  assertEquals(optionsSeen, [{ limitLegacyWaits: true }]);
  return { markers, error, marks };
}

Deno.test("each live bundled window reports its own completion even if the owner's prefs exist", async () => {
  for (const owner of [true, false]) {
    const options = { bundle: true, testOwner: owner, testChild: !owner };
    for (const abandon of [{ closeOnLoad: true }, { replaceOnLoad: true }]) {
      const result = await boot(() => {}, { ...options, ...abandon });
      assertEquals(result.marks, []);
      assertEquals(
        result.markers.get("nora.startup.loader"),
        owner ? "" : undefined,
      );
    }
    const failed = await boot(() => {
      throw new Error("failed");
    }, options);
    assertEquals(failed.marks, []);
    const result = await boot(() => {}, options);
    assertEquals(result.marks, ["floorp-test-bundled-chrome-ready"]);
  }
  const dev = await boot(() => {});
  assertEquals(dev.marks, []);
});

Deno.test("the explicit test bundle uses packaged chrome in every window without the HTTP loader", async () => {
  const result = await boot(() => {}, { bundle: true, testOwner: true });
  assertEquals(result.error, undefined);
  assertEquals(result.markers.get("nora.startup.mode"), "test");
  assertEquals(result.markers.get("nora.startup.loader"), "bundled");
  const peer = await boot(() => {}, { bundle: true, testChild: true });
  assertEquals(peer.error, undefined);
  assertEquals(peer.markers.size, 0);
  const dev = await boot(() => {}, { bundle: true });
  assertEquals(dev.error, undefined);
  assertEquals(dev.markers.get("nora.startup.mode"), "dev");
  assertEquals(dev.markers.get("nora.startup.loader"), "loaded");
});

Deno.test("a failing local bundle keeps the preloaded Core and reports only a category", async () => {
  let reads = 0;
  const failure = {
    toString() {
      reads++;
      throw new Error("private details");
    },
  };
  const { error, markers } = await boot(() => {
    throw failure;
  }, { bundle: true, testOwner: true });
  assertStrictEquals(error, failure);
  assertEquals(reads, 0);
  assertEquals(markers.get("nora.startup.loader"), "");
  assertEquals(markers.get("nora.startup.error"), "bundled-loader-failed");
});

Deno.test("the bundled QA profile cannot predeclare startup or enable privileged HTTP loading", async () => {
  const folder = await Deno.makeTempDir();
  try {
    await writePrivateProfile(folder, 12345, 23456, "bundled-test");
    const prefs = await Deno.readTextFile(folder + "/user.js");
    assertStringIncludes(
      prefs,
      'user_pref("nora.dev.allow_http_loader", false);',
    );
    assert(!prefs.includes("nora.startup.") && !prefs.includes("security."));
    assertStringIncludes(prefs, 'user_pref("marionette.port", 12345);');
  } finally {
    await Deno.remove(folder, { recursive: true });
  }
});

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
