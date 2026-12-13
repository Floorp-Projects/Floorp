// SPDX-License-Identifier: MPL-2.0
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
} from "@std/assert";
import {
  compatPlan,
  compatScript,
  digestEntries,
  requireLegacyWorkspace,
} from "./feature_host_workspace_compat_acceptance.ts";

Deno.test("a fixed Workspaces downgrade trial always carries the last completed session forward", () => {
  const stages = compatPlan("abc");
  assertEquals(stages.map((s) => s.boot), [
    "old-seed",
    "upgrade",
    "downgrade",
    "upgrade-again",
  ]);
  assertEquals(stages.map((s) => s.copySessionFromPrevious), [
    false,
    true,
    true,
    true,
  ]);
  const entries = stages.map((s) =>
    JSON.parse(s.prefs["noraneko.features.enabled"]).common
  );
  const old = ["./workspaces-7e44eb3/index.ts"];
  const current = ["./workspaces/index.ts"];
  assertEquals(entries, [old, current, old, current]);
  for (const [i, s] of stages.entries()) {
    assertEquals(s.prefs["nora.dev.workspace_tab_session"], i % 2 === 1);
    assertEquals("floorp.workspaces.v4.store" in s.prefs, i === 0);
  }
  assert(new Function("return async function(){" + compatScript + "}")());
});

Deno.test("the previous Workspaces tree pin includes every file, path and byte", async () => {
  const original = await digestEntries([["index.ts", "aa"], [
    "a/file.ts",
    "bb",
  ]]);
  assertEquals(
    original,
    await digestEntries([["a/file.ts", "bb"], ["index.ts", "aa"]]),
  );
  for (
    const files of [
      [["index.ts", "aa"]],
      [["index.ts", "ab"], ["a/file.ts", "bb"]],
      [["index.ts", "aa"], ["b/file.ts", "bb"]],
    ] as [string, string][][]
  ) assertNotEquals(original, await digestEntries(files));
  await assertRejects(
    () => requireLegacyWorkspace([["index.ts", "aa"]]),
    Error,
    "prior Workspaces",
  );
});
