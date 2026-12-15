// SPDX-License-Identifier: MPL-2.0
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
} from "@std/assert";
import {
  claimedSplitPlan,
  compatPlan,
  compatScript,
  digestEntries,
  hiddenCorePlan,
  hiddenCoreScript,
  hiddenSplitPlan,
  hiddenSplitScript,
  interruptedClosePlan,
  interruptedRestartPlan,
  migratedCompatPlan,
  requireLegacyWorkspace,
  restoringSplitPlan,
  revokedSplitPlan,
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

Deno.test("a migrated archive is reread by the pinned code without resetting the destination or the session", () => {
  const stages = migratedCompatPlan("trial");
  assertEquals(stages.map((s) => s.boot), [
    "prepare-pf11",
    "migrate",
    "downgrade",
    "upgrade-again",
    "downgrade-again",
  ]);
  const [seed, migration] = stages;
  assertEquals(seed.prefs, migration.prefs);
  assertEquals(stages.map((s) => s.restartPrevious), [
    false,
    true,
    false,
    false,
    false,
  ]);
  assertEquals(stages.map((s) => s.copySessionFromPrevious), [
    false,
    false,
    true,
    true,
    true,
  ]);
  assertEquals(stages.map((s) => s.params.index), [-1, 0, 1, 2, 3]);
  for (const [i, stage] of stages.entries()) {
    assert(stage.params.migrated);
    const current = i === 0 || i % 2 === 1;
    assertEquals(stage.prefs["nora.dev.workspace_tab_session"], current);
    assertEquals(stage.params.managed, current);
    assertEquals(JSON.parse(stage.prefs["noraneko.features.enabled"]).common, [
      current ? "./workspaces/index.ts" : "./workspaces-7e44eb3/index.ts",
    ]);
    assertEquals("floorp.workspaces.v4.store" in stage.prefs, i < 2);
    if (i < 2) {
      assertEquals(
        JSON.parse(stage.prefs["floorp.workspaces.v4.store"]!).data,
        [],
      );
    }
    assert(!("nora.dev.tab_session_identity" in stage.prefs));
  }
});

Deno.test("hidden native panes use independent old and current readers of one seed", () => {
  const stages = hiddenSplitPlan("abc");
  assertEquals(stages.map((s) => s.boot), [
    "old-hidden-seed",
    "old-control",
    "upgrade",
    "interrupt",
  ]);
  for (const [i, s] of stages.entries()) {
    assertEquals(s.copySessionFromFirst, i > 0);
    assert(!("copySessionFromPrevious" in s));
    assertEquals("floorp.workspaces.v4.store" in s.prefs, i === 0);
    assertEquals(s.params.restoreB, i > 0);
    assertEquals(s.params.managed, i >= 2);
    assertEquals(s.prefs["nora.dev.workspace_tab_session"], i >= 2);
    assert(s.prefs["browser.tabs.splitView.enabled"]);
    assertEquals(JSON.parse(s.prefs["noraneko.features.enabled"]).common, [
      i >= 2 ? "./workspaces/index.ts" : "./workspaces-7e44eb3/index.ts",
    ]);
  }
  assert(new Function("return async function(){" + hiddenSplitScript + "}")());
});

Deno.test("only managed readers opt in to identity on the legacy split seed", () => {
  const standard = hiddenSplitPlan("abc");
  const stages = hiddenSplitPlan("abc", true);
  assertEquals(stages.length, 4);
  assertEquals(stages.slice(0, 2), standard.slice(0, 2));
  for (const [i, stage] of stages.entries()) {
    const ordinary = standard[i];
    assert(!("nora.dev.tab_session_identity" in ordinary.prefs));
    if (i < 2) continue;
    assertEquals(stage, {
      ...ordinary,
      params: { ...ordinary.params, identity: true },
      prefs: { ...ordinary.prefs, "nora.dev.tab_session_identity": true },
    });
  }
});

Deno.test("Core recovery gets the original shutdown without loading a replacement policy", () => {
  const stages = hiddenCorePlan("abc");
  assertEquals(stages[0], hiddenSplitPlan("abc")[0]);
  assertEquals(stages.map((s) => s.boot), [
    "old-hidden-seed",
    "absent",
    "disabled",
  ]);
  for (const item of stages.slice(1)) {
    assert(item.copySessionFromFirst);
    assert(!("copySessionFromPrevious" in item));
    assert(!("floorp.workspaces.v4.store" in item.prefs));
    assert(!item.prefs["nora.dev.workspace_tab_session"]);
    assertEquals(
      item.prefs["floorp.workspaces.enabled"],
      item.boot === "absent",
    );
    assertEquals(
      JSON.parse(item.prefs["noraneko.features.enabled"]).common,
      item.boot === "absent" ? [] : ["./workspaces/index.ts"],
    );
  }
  assert(new Function("return async function(){" + hiddenCoreScript + "}")());
});

Deno.test("recovery before, during and across Ready uses the same original unowned split", () => {
  const [seed, absent] = hiddenCorePlan("abc");
  assertEquals(restoringSplitPlan("abc"), [
    seed,
    ...["restore-busy", "restore-ready", "restore-second", "restore-wrapper"]
      .map((boot) => ({
        ...absent,
        boot,
        copySessionFromFirst: true,
      })),
  ]);
});

Deno.test("each split retirement starts from the same hidden legacy pair", () => {
  const [seed, absent] = hiddenCorePlan("abc");
  assertEquals(revokedSplitPlan("abc"), [
    seed,
    ...["revoke-first", "revoke-second", "revoke-wrapper"].map((boot) => ({
      ...absent,
      boot,
      copySessionFromFirst: true,
    })),
  ]);
});

Deno.test("split ownership changes only enable ID comparison in the three restored test profiles", () => {
  const [seed, absent] = hiddenCorePlan("abc");
  assertEquals(claimedSplitPlan("abc"), [
    seed,
    ...["claim-first", "claim-second", "claim-wrapper"].map((boot) => ({
      ...absent,
      boot,
      copySessionFromFirst: true,
      prefs: { ...absent.prefs, "nora.dev.tab_session_identity": true },
    })),
  ]);
});

Deno.test("the native split owner check can run without the optional ID trial", () => {
  const [seed, absent] = hiddenCorePlan("abc");
  assertEquals(claimedSplitPlan("abc", false), [
    seed,
    ...["claim-first", "claim-second", "claim-wrapper"].map((boot) => ({
      ...absent,
      boot,
      params: { nativeClaim: true },
      copySessionFromFirst: true,
    })),
  ]);
});

Deno.test("an interrupted split is reopened from that very profile without replaying its seed", () => {
  const [seed, interrupted, restart, last, reopened] = interruptedRestartPlan(
    "abc",
  );
  const [source, absent] = hiddenCorePlan("abc");
  assertEquals(seed, source);
  assertEquals(interrupted.boot, "interrupted");
  assert(
    "copySessionFromFirst" in interrupted && interrupted.copySessionFromFirst,
  );
  assertEquals(interrupted.prefs, absent.prefs);
  assertEquals(restart.boot, "reopened");
  assert("restartPrevious" in restart && restart.restartPrevious);
  assert(!("copySessionFromFirst" in restart));
  assert(!("copySessionFromPrevious" in restart));
  assertEquals(restart.prefs, absent.prefs);
  assertEquals(last, { ...absent, boot: "last-show" });
  assertEquals(reopened, { ...restart, boot: "last-reopened" });
});

Deno.test("closing the last ordinary tab starts with the original pair and no replacement policy", () => {
  const [seed, absent] = hiddenCorePlan("abc");
  const prefs = { ...absent.prefs, "browser.ctrlTab.sortByRecentlyUsed": true };
  assertEquals(interruptedClosePlan("abc"), [
    seed,
    { ...absent, prefs, boot: "close-ordinary" },
    { ...absent, prefs, boot: "close-others" },
  ]);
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
