// SPDX-License-Identifier: MPL-2.0
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  combinedCompatPlan,
  combinedCompatScript,
  historicalControl,
} from "./feature_host_combined_compat_acceptance.ts";

const oldLog =
  "[session-restore:markers] source=TabSplitViewActivate groupId=test, tabs=2, layout=vertical";
const currentLog =
  "[session-restore:markers] source=TabSplitViewActivate, tabs=2, layout=vertical\n[refreshIndicator] splitTabs=2";

Deno.test("the independent downgrade control uses only the pinned pair and the original seed", () => {
  const [seed, next] = historicalControl("abc");
  assertEquals(next.params.before, seed.params.after);
  assertEquals(next.params.entries, seed.params.entries);
  assertEquals(
    next.prefs["noraneko.features.enabled"],
    seed.prefs["noraneko.features.enabled"],
  );
  assertEquals(next.params.managed, false);
  assert(!next.prefs["nora.dev.workspace_tab_session"]);
  assert(next.copySessionFromPrevious);
  assert(!("floorp.workspaces.v4.store" in next.prefs));
  assert(!("floorp.splitView.paneSizes" in next.prefs));
  assertThrows(() =>
    next.verifyLog(
      "[session-restore:markers] source=TabSplitViewActivate, tabs=2, layout=vertical",
    )
  );
});

Deno.test("both pinned features use the last shutdown and only seed their settings once", () => {
  const stages = combinedCompatPlan("abc");
  assertEquals(stages.map((s) => s.boot), [
    "old-seed",
    "upgrade",
    "downgrade",
    "upgrade-again",
  ]);
  for (
    const [i, { params, prefs, copySessionFromPrevious, verifyLog }] of stages
      .entries()
  ) {
    const managed = i % 2 === 1;
    const suffix = managed ? "" : "-7e44eb3";
    const common = ["workspaces", "split-view"].map((name) =>
      "./" + name + suffix + "/index.ts"
    );
    assertEquals(JSON.parse(prefs["noraneko.features.enabled"]), {
      common,
      static: [],
    });
    assertEquals(params.entries, common);
    assertEquals(params.previous, "7e44eb3d9effafce8b535952a8d3b497bd713da8");
    assertEquals(params.digests, [
      "fdea2263407050ada0c1a5c440276b2ccc7da3e8262af793f9cf56ecfe8af7a3",
      "cb3525002573d05bb78db4084ce6f1044816fe34f8b76d621e4f3227a514e9d0",
    ]);
    assertEquals(copySessionFromPrevious, i > 0);
    assertEquals(params.managed, managed);
    assertEquals(params.fromManaged, i === 2);
    assertEquals(prefs["nora.dev.workspace_tab_session"], managed);
    assert(
      prefs["floorp.workspaces.enabled"] &&
        prefs["browser.tabs.splitView.enabled"],
    );
    for (
      const key of [
        "floorp.workspaces.v4.store",
        "floorp.splitView.config",
        "floorp.splitView.paneSizes",
      ]
    ) {
      assertEquals(key in prefs, i === 0);
    }
    assert(!("floorp.splitView.sessionState" in prefs));
    assert(verifyLog(managed ? currentLog : oldLog));
    assertThrows(() => verifyLog(managed ? oldLog : currentLog));
    assertThrows(() => verifyLog(oldLog + "\n" + currentLog));
  }
  assert(
    new Function("return async function(){" + combinedCompatScript + "}")(),
  );
});

Deno.test("each combined boot navigates one A pane and adds exactly one selected B tab", () => {
  const stages = combinedCompatPlan("abc");
  for (const [i, { params }] of stages.entries()) {
    const { before, after, pane } = params;
    assertEquals(pane, i % 2);
    assertEquals(before.length, 2 + i);
    if (i) assertEquals(before, stages[i - 1].params.after);
    assertEquals(after.length, before.length + 1);
    for (const [j, history] of before.entries()) {
      assertEquals(after[j].slice(0, history.length), history);
      assertEquals(after[j].length, history.length + Number(j === pane));
    }
    assertEquals(after.at(-1)?.length, 1);
    assertEquals(new Set(after.flat()).size, after.flat().length);
    assert(after.flat().every((url) => url.startsWith("about:robots#")));
  }
});

Deno.test("forward upgrade keeps both managed readers while replaying every user operation", () => {
  const original = combinedCompatPlan("abc");
  const stages = combinedCompatPlan("abc", "forward");
  assertEquals(stages.map((s) => s.boot), [
    "old-seed",
    "upgrade",
    "managed-restart-1",
    "managed-restart-2",
  ]);
  for (const [i, stage] of stages.entries()) {
    const reader = original[i ? 1 : 0];
    const { params, verifyLog } = stage;
    assertEquals(stage.prefs, reader.prefs);
    assertEquals(params.entries, reader.params.entries);
    assertEquals(params.managed, i > 0);
    assertEquals(params.fromManaged, i > 1);
    assertEquals(stage.copySessionFromPrevious, i > 0);
    assertEquals(params.index, i);
    assertEquals(params.pane, i % 2);
    assertEquals(params.before, original[i].params.before);
    assertEquals(params.after, original[i].params.after);
    if (i) assertEquals(params.before, stages[i - 1].params.after);
    assert(verifyLog(i ? currentLog : oldLog));
    assertThrows(() => verifyLog(i ? oldLog : currentLog));
  }
});

Deno.test("identity roundtrip opts in only with both current readers and opts out on downgrade", () => {
  const pref = "nora.dev.tab_session_identity";
  const ordinary = combinedCompatPlan("abc");
  const stages = combinedCompatPlan("abc", "identity");
  assertEquals(stages.map((s) => s.boot), ordinary.map((s) => s.boot));
  for (const [index, stage] of stages.entries()) {
    const { params, prefs, copySessionFromPrevious } = ordinary[index];
    assertEquals(stage.copySessionFromPrevious, copySessionFromPrevious);
    assertEquals(stage.params, { ...params, identity: true });
    assertEquals(
      stage.prefs,
      index === 0 ? prefs : { ...prefs, [pref]: index % 2 === 1 },
    );
    const log = params.managed ? currentLog : oldLog;
    assert(stage.verifyLog(log));
    assertThrows(() => stage.verifyLog(params.managed ? oldLog : currentLog));
    assertThrows(
      () => stage.verifyLog(log + "\nv1:" + crypto.randomUUID()),
      Error,
      "tab identity",
    );
  }
  for (
    const stage of [
      ...ordinary,
      ...historicalControl("abc"),
      ...combinedCompatPlan("abc", "forward"),
    ]
  ) {
    assert(!(pref in stage.prefs));
    assert(!("identity" in stage.params));
  }
});
