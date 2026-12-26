// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertThrows } from "@std/assert";
import { buildPlan, packageVersion } from "./builder.ts";
import { basename } from "@std/path";

Deno.test("packaged QA and bundled trial plans cannot be combined", () => {
  const qa = {
    executable: "explicit-deno",
    packagedQaFlag: "1",
    qaModules: JSON.stringify(["./fixture.test.ts"]),
  };
  assertThrows(
    () => buildPlan("test", "local", { ...qa, bundledTrial: true }),
    Error,
    "Packaged QA requires",
  );
  assertThrows(
    () => buildPlan("production", "local", { ...qa, bundledTrial: true }),
    Error,
    "requires test mode",
  );
  const plan = buildPlan("production", "local", qa);
  assert(plan.packagedQa);
  assert(plan.commands.every(([args]) => args[0] === qa.executable));
  assertEquals(
    plan.commands.find(([, dir]) => basename(dir) === "startup")?.[0],
    [
      qa.executable,
      "task",
      "build",
      "--env.MODE=test-packaged",
    ],
  );
});

Deno.test("only an explicit test assembly enables the bundled startup loader", () => {
  for (const mode of ["production", "stage", "dev", "test-packaged"]) {
    assertThrows(() => buildPlan(mode, "local", { bundledTrial: true }));
  }
  for (const mode of ["production", "stage", "dev", "test"]) {
    const { commands } = buildPlan(mode, "original");
    assertEquals(commands.length, mode === "dev" || mode === "test" ? 3 : 10);
    for (const [args] of commands) {
      assert(!args.some((arg) => arg.includes("FLOORP_BUNDLED_TRIAL")));
      assert(!args.includes("--mode"));
    }
  }
});

Deno.test("the Starlight FeatureHost compile target is explicit, validated and false by default", () => {
  for (const mode of ["production", "dev", "test"] as const) {
    const { commands } = buildPlan(mode, "fixed");
    const modules = commands.find(([, dir]) =>
      basename(dir) === "loader-modules"
    );
    assert(modules, "loader-modules build exists");
    assert(
      modules[0].includes("--env.NORA_FEATURE_HOST_STARLIGHT=false"),
      `default false in ${mode}: ${modules[0].join(" ")}`,
    );
  }

  const enabled = buildPlan("production", "fixed", {
    featureHostStarlight: "true",
  }).commands.find(([, dir]) => basename(dir) === "loader-modules");
  assert(enabled);
  assert(enabled[0].includes("--env.NORA_FEATURE_HOST_STARLIGHT=true"));

  for (const invalid of ["1", "TRUE", "yes", ""]) {
    assertThrows(
      () => buildPlan("production", "fixed", { featureHostStarlight: invalid }),
      Error,
      "NORA_FEATURE_HOST_STARLIGHT",
    );
  }
});

Deno.test("trial build includes the local pages, browser chrome and Core in one test tree", () => {
  const { commands, usePackagedAssets, packagedQa } = buildPlan(
    "test",
    "fixed",
    { bundledTrial: true },
  );
  assertEquals(usePackagedAssets, false);
  assertEquals(packagedQa, false);
  const builds = new Map(
    commands.map(([args, dir]) => [basename(dir), args.slice(1)]),
  );
  assertEquals(builds.size, 10);
  assertEquals(builds.get("startup"), [
    "task",
    "build",
    "--env.MODE=test",
    "--env.FLOORP_BUNDLED_TRIAL=enabled",
  ]);
  assertEquals(builds.get("loader-modules"), [
    "task",
    "build",
    "--env.MODE=test",
    "--env.__BUILDID2__=fixed",
    "--env.__VERSION2__=" + packageVersion(),
    "--env.NORA_FEATURE_HOST_STARLIGHT=false",
  ]);
  const chrome = builds.get("loader-features");
  assert(chrome && chrome[2].endsWith("vite-build.ts"));
  assertEquals(chrome.slice(3), [
    "--base",
    "chrome://noraneko/content",
    "--mode",
    "test",
  ]);
  const pages = (mode: string) =>
    buildPlan(mode, "fixed").commands.filter(
      ([, dir]) => basename(dir).startsWith("pages-"),
    );
  assertEquals(
    commands.filter(([, dir]) => basename(dir).startsWith("pages-")),
    pages("stage"),
  );
});

Deno.test("packageVersion returns a non-empty semver-like string", () => {
  const version = packageVersion();
  assert(typeof version === "string", "version should be a string");
  assert(version.length > 0, "version should not be empty");
  // Should look like a version (contains at least one dot)
  assert(version.includes("."), "version should contain a dot separator");
});

Deno.test("packageVersion returns consistent results on repeated calls", () => {
  const v1 = packageVersion();
  const v2 = packageVersion();
  assertEquals(v1, v2);
});

for (const command of ["feature-host-test", "feature-host-production"]) {
  Deno.test(`${command} is build-only and rejects launch options`, async () => {
    const invoke = async (...args: string[]) => {
      const result = await new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "-A",
          "--cached-only",
          "tools/feles-build.ts",
          command,
          ...args,
        ],
        stdout: "piped",
        stderr: "piped",
      }).output();
      return {
        code: result.code,
        out: new TextDecoder().decode(result.stdout),
        err: new TextDecoder().decode(result.stderr),
      };
    };
    const help = await invoke("--help");
    assertEquals(help.code, 0, help.err);
    assert(help.out.includes(command));
    assert(help.out.includes("build only"));
    const invalid = await invoke("--port-offset", "1");
    assertEquals(invalid.code, 1);
    assert((invalid.out + invalid.err).includes("takes no options"));
  });
}
