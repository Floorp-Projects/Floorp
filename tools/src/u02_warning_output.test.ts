// SPDX-License-Identifier: MPL-2.0

import {
  assertEquals,
  assertStrictEquals,
  assertStringIncludes,
} from "@std/assert";
import { join, toFileUrl } from "@std/path";
import { runSingleTest } from "../../bridge/loader-features/loader/test/index.ts";

// Vite discovery is never invoked by runSingleTest.
declare global {
  interface ImportMeta {
    glob(
      pattern: string,
      options: { eager: true },
    ): Record<string, Record<string, unknown>>;
    glob(pattern: string): Record<string, () => Promise<unknown>>;
  }
}

// Keep the real profile, collector, result loop and log writes in a temporary
// project. Expose private main and fix only its CLI and run ID for canned prefs.
async function runner(root: string) {
  const src = join(root, "tools", "src");
  await Deno.mkdir(src, { recursive: true });
  for (
    const name of [
      "defines",
      "async_utils",
      "browser_test_collector",
      "colocated_test_utils",
      "page_test_servers",
    ]
  ) {
    await Deno.copyFile(
      new URL(`./${name}.ts`, import.meta.url),
      join(src, name + ".ts"),
    );
  }
  const code = await Deno.readTextFile(
    new URL("./colocated_test_runner.ts", import.meta.url),
  );
  const path = join(src, "runner.ts");
  const fixture = code
    .replace(
      "parseOptions(Deno.args)",
      'parseOptions(["--no-autostart", "--timeout-ms", "1500"])',
    )
    .replace("runId = createRunId()", 'runId = "fixture"');
  assertStringIncludes(fixture, 'parseOptions(["--no-autostart"');
  assertStringIncludes(fixture, 'runId = "fixture"');
  await Deno.writeTextFile(path, fixture + "\nexport { main };\n");
  return await import(toFileUrl(path).href);
}

for (const scenario of ["pass", "fail", "silent"]) {
  Deno.test("U-02 runner warning output: " + scenario, async () => {
    const root = await Deno.makeTempDir({ dir: Deno.cwd() });
    const previous = globalThis.__NORA_TEST_WARNINGS__;
    const outer: string[] = [];
    const { log, error } = console;
    try {
      const { main, replaceStringPref } = await runner(root);
      const file = "browser-features/chrome/test/u02.test.ts";
      const message = "U-02 1999.999 ms 100%\r\nnext";
      const ok = scenario !== "fail";
      const warn = scenario !== "silent";
      globalThis.__NORA_TEST_WARNINGS__ = outer;
      const result = await runSingleTest(file, () =>
        Promise.resolve({
          runAllTests() {
            if (warn) globalThis.__NORA_TEST_WARNINGS__!.push(message);
            return ok;
          },
        }));
      assertEquals(result.ok, ok);
      if (!ok) {
        assertStringIncludes(result.error ?? "", "runAllTests returned false");
      }
      assertEquals(result.warnings, warn ? [message] : undefined);
      assertStrictEquals(globalThis.__NORA_TEST_WARNINGS__, outer);
      assertEquals(outer, []);
      const next = await runSingleTest(
        "next.test.ts",
        () => Promise.resolve({}),
      );
      assertEquals(next.ok, true);
      assertEquals(next.warnings, undefined);

      const profile = join(root, "_dist", "profile", "test");
      await Deno.mkdir(profile, { recursive: true });
      const state = {
        status: "done",
        runId: "fixture",
        results: [result],
        discoveredFiles: [file],
      };
      await Deno.writeTextFile(
        join(profile, "prefs.js"),
        replaceStringPref("", "nora.tests.state", JSON.stringify(state)),
      );
      const lines: string[] = [];
      console.log = (...args) => lines.push(args.join(" "));
      console.error = (...args) => lines.push("stderr " + args.join(" "));
      assertEquals(
        await main([join(root, file)]),
        ok ? 0 : 1,
        lines.join("\n"),
      );
      assertEquals(
        lines.filter((line) => line.includes("::warning::")),
        warn ? ["::warning::U-02 1999.999 ms 100%25%0D%0Anext"] : [],
      );
    } finally {
      console.log = log;
      console.error = error;
      globalThis.__NORA_TEST_WARNINGS__ = previous;
      await Deno.remove(root, { recursive: true });
    }
  });
}
