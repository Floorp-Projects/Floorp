// SPDX-License-Identifier: MPL-2.0
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  requireLegacySplit,
  splitCompatPlan,
  splitCompatScript,
} from "./feature_host_split_compat_acceptance.ts";

Deno.test("only the pinned Split View tree may provide the prior entry", async () => {
  await assertRejects(
    () => requireLegacySplit([["index.ts", "aa"]]),
    Error,
    "prior Split View",
  );
  const [seed] = splitCompatPlan("abc");
  assertEquals(
    seed.params.previous,
    "7e44eb3d9effafce8b535952a8d3b497bd713da8",
  );
  assertEquals(
    seed.params.treeSha256,
    "cb3525002573d05bb78db4084ce6f1044816fe34f8b76d621e4f3227a514e9d0",
  );
});

Deno.test("Split View uses the last shutdown, alternating pane selections and retaining all navigation", () => {
  const stages = splitCompatPlan("abc");
  assertEquals(stages.map((s) => s.boot), [
    "old-seed",
    "upgrade",
    "downgrade",
    "upgrade-again",
  ]);
  for (const [i, stage] of stages.entries()) {
    const { params, prefs } = stage;
    const entry = i % 2
      ? "./split-view/index.ts"
      : "./split-view-7e44eb3/index.ts";
    assertEquals(JSON.parse(prefs["noraneko.features.enabled"]), {
      common: [entry],
      static: [],
    });
    assertEquals(params.entry, entry);
    assertEquals(prefs["browser.tabs.splitView.enabled"], true);
    assertEquals(stage.copySessionFromPrevious, i > 0);
    assertEquals("floorp.splitView.config" in prefs, i === 0);
    assertEquals("floorp.splitView.paneSizes" in prefs, i === 0);
    assert(!("floorp.splitView.sessionState" in prefs));
    const { before, after } = params;
    if (i) assertEquals(before, stages[i - 1].params.after);
    assertEquals(before.selected, i % 2);
    assertEquals(after.selected, 1 - before.selected);
    assertEquals(before.entries.length, 2 + i);
    assertEquals(after.entries.length, 3 + i);
    for (const [t, history] of before.entries.entries()) {
      const next = after.entries[t];
      assertEquals(next.slice(0, history.length), history);
      assertEquals(next.length, history.length + Number(t === before.selected));
    }
    const entries = after.entries.flat();
    assertEquals(new Set(entries).size, entries.length);
    assert(entries.every((url) => url.startsWith("about:robots#")));
  }
  assert(new Function("return async function(){" + splitCompatScript + "}")());
});

Deno.test("the activation log must match the requested Split View implementation", () => {
  const [seed, upgrade] = splitCompatPlan("abc");
  const prior =
    "[session-restore:markers] source=TabSplitViewActivate groupId=test, tabs=2, layout=vertical";
  const current =
    "[session-restore:markers] source=TabSplitViewActivate, tabs=2, layout=vertical\n[refreshIndicator] splitTabs=2";
  assert(seed.verifyLog(prior));
  assert(upgrade.verifyLog(current));
  for (const stage of [seed, upgrade]) {
    assertThrows(() => stage.verifyLog(""));
    assertThrows(() => stage.verifyLog(prior + "\n" + current));
  }
  assertThrows(() => seed.verifyLog(current));
  assertThrows(() => upgrade.verifyLog(prior));
});
