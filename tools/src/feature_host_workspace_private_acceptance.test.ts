// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertThrows } from "@std/assert";
import { nativeQAArguments } from "./feature_host_native_qa.ts";
import {
  workspacePrivatePlan,
  workspacePrivateScript,
} from "./feature_host_workspace_private_acceptance.ts";

const feature = "nora.dev.findbar_placement_feature";
const process = "nora.dev.findbar_placement_process";

Deno.test("bundled and HTTP variants require exactly the same Private scenarios", () => {
  for (const flags of [[], ["--live-update"], ["--process-loss"]]) {
    const dev = nativeQAArguments(flags);
    assertEquals(dev, { args: flags, assembly: undefined });
    for (
      const source of [["--bundled-test", ...flags], [
        ...flags,
        "--bundled-test",
      ]]
    ) {
      const selected = nativeQAArguments(source);
      assertEquals(selected.assembly, "bundled-test");
      assertEquals(
        workspacePrivatePlan("same", selected.args),
        workspacePrivatePlan("same", flags),
      );
    }
  }
  assertThrows(() => nativeQAArguments(["--bundled-test", "--bundled-test"]));
  assertThrows(() =>
    workspacePrivatePlan(
      "same",
      nativeQAArguments(["--bundled-test", "--update"]).args,
    )
  );
});

Deno.test("ordinary Private coverage keeps all eight boots without a Findbar opt-in", () => {
  const stages = workspacePrivatePlan("test", []);
  assertEquals(stages.map((s) => s.boot), [
    "legacy-split-first-live",
    "legacy-split-first-reopen",
    "legacy-workspace-first-live",
    "legacy-workspace-first-reopen",
    "managed-split-first-live",
    "managed-split-first-reopen",
    "managed-workspace-first-live",
    "managed-workspace-first-reopen",
  ]);
  for (const [i, s] of stages.entries()) {
    const managed = i >= 4;
    const restart = i % 2 === 1;
    assertEquals(s.restartPrevious, restart);
    assertEquals(s.params, { managed, restart });
    assertEquals(s.prefs["nora.dev.workspace_tab_session"], managed);
    assert(!(feature in s.prefs) && !(process in s.prefs));
    assert(!("nora.dev.tab_session_identity" in s.prefs));
    const common = ["./workspaces/index.ts", "./split-view/index.ts"];
    assertEquals(JSON.parse(s.prefs["noraneko.features.enabled"]), {
      common: i % 4 < 2 ? common.reverse() : common,
      static: [],
    });
    if (restart) assertEquals(s.prefs, stages[i - 1].prefs);
  }
});

Deno.test("the mixed live update is a separate managed pair reusing the exact profile", () => {
  const stages = workspacePrivatePlan("test", ["--live-update"]);
  assertEquals(stages.map((s) => s.boot), [
    "managed-update-live",
    "managed-update-reopen",
  ]);
  const baseline = workspacePrivatePlan("test", [])[6];
  for (const [i, s] of stages.entries()) {
    assertEquals(s.params, {
      managed: true,
      restart: i === 1,
      liveUpdate: true,
    });
    assertEquals(s.restartPrevious, i === 1);
    assertEquals(s.prefs, {
      ...baseline.prefs,
      "nora.dev.tab_session_identity": true,
      [feature]: true,
      [process]: true,
    });
  }
  assert(
    new Function("return async function(){" + workspacePrivateScript + "}")(),
  );
});

Deno.test("an explicit process loss repeats every update check then reopens the quarantined profile", () => {
  const normal = workspacePrivatePlan("test", ["--live-update"]);
  const loss = workspacePrivatePlan("test", ["--process-loss"]);
  assertEquals(
    loss,
    normal.map((stage) => ({
      ...stage,
      boot: stage.boot.replace("update", "loss"),
      params: { ...stage.params, processLoss: true },
    })),
  );
});

Deno.test("a typo or repeated flag cannot silently substitute a different Private test matrix", () => {
  for (
    const args of [
      ["--update"],
      ["--live-update", "--live-update"],
      ["--process-loss", "--process-loss"],
      ["--live-update", "--process-loss"],
      [
        "--live-update",
        "--all",
      ],
    ]
  ) {
    assertThrows(
      () => workspacePrivatePlan("test", args),
      Error,
      "--live-update",
    );
  }
});
