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
  for (
    const flags of [
      [],
      ["--host-group"],
      ["--host-group-loss"],
      ["--live-update"],
      ["--process-loss"],
      ["--browser-loss"],
    ]
  ) {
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
      if (!flags.includes("--browser-loss")) {
        assertEquals(
          workspacePrivatePlan("same", selected.args),
          workspacePrivatePlan("same", flags),
        );
        continue;
      }
      const plan = (args: string[]) =>
        workspacePrivatePlan("same", args).map(
          ({ seedProfile, ...stage }) => ({
            ...stage,
            seed: typeof seedProfile,
          }),
        );
      assertEquals(plan(selected.args), plan(flags));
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

Deno.test("browser loss requires a confirmed disable and an unmodified second boot of the crash profile", async () => {
  const [first, second, ...rest] = workspacePrivatePlan("unique", [
    "--browser-loss",
  ]);
  assertEquals(rest, []);
  assertEquals([first.boot, second.boot], [
    "managed-crash-live",
    "managed-crash-reopen",
  ]);
  assertEquals([first.crashAfter, second.crashAfter], [
    "disabled-with-private-windows",
    undefined,
  ]);
  assertEquals([first.restartPrevious, second.restartPrevious], [false, true]);
  assertEquals(first.prefs, second.prefs);
  assert("browser.sessionstore.resume_from_crash" in first.prefs);
  assertEquals(first.prefs["browser.sessionstore.resume_from_crash"], true);
  assert(first.prefs[feature] && first.prefs[process]);
  assert(!Object.hasOwn(first.prefs, "floorp.workspaces.v4.store"));
  assertEquals(first.params, {
    managed: true,
    restart: false,
    liveUpdate: true,
    browserLoss: true,
  });
  assertEquals(second.params, { ...first.params, restart: true });
  assertEquals(second.seedProfile, undefined);
  const dir = await Deno.makeTempDir();
  try {
    assert(first.seedProfile);
    await first.seedProfile(dir);
    const baseline = workspacePrivatePlan("unique", [])[0].prefs;
    assert("floorp.workspaces.v4.store" in baseline);
    assertEquals(
      await Deno.readTextFile(dir + "/prefs.js"),
      'user_pref("floorp.workspaces.v4.store", ' +
        JSON.stringify(
          baseline["floorp.workspaces.v4.store"],
        ) + ");\n",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a typo or repeated flag cannot silently substitute a different Private test matrix", () => {
  for (
    const args of [
      ["--update"],
      ["--live-update", "--live-update"],
      ["--process-loss", "--process-loss"],
      ["--browser-loss", "--browser-loss"],
      ["--process-loss", "--browser-loss"],
      ["--live-update", "--browser-loss"],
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

Deno.test("all six trial hosts share the Private matrix only by explicit selection", () => {
  const stages = workspacePrivatePlan("test", ["--host-group"]);
  assertEquals(stages.map((s) => s.boot), [
    "managed-group-live",
    "managed-group-reopen",
  ]);
  const single = workspacePrivatePlan("test", ["--live-update"])[0];
  for (const [i, s] of stages.entries()) {
    assertEquals(s.restartPrevious, i === 1);
    assertEquals(s.params, {
      managed: true,
      restart: i === 1,
      liveUpdate: true,
      hostGroup: true,
    });
    const prefs: Record<string, unknown> = s.prefs;
    for (
      const name of [
        "findbar_placement",
        "forward_button_visibility",
        "back_button_visibility",
        "tab_strip_wheel_guard",
        "multirow_newtab",
        "hub_menu",
      ]
    ) {
      assertEquals(prefs["nora.dev." + name + "_feature"], true);
      const process = "nora.dev." +
        (name === "hub_menu" ? "hub_panel_menu" : name) + "_process";
      assertEquals(prefs[process], true);
      if (name !== "findbar_placement") assert(!(process in single.prefs));
    }
    assertEquals(prefs["nora.dev.tab_session_identity"], true);
    assertEquals(prefs["nora.dev.workspace_tab_session"], true);
    assertEquals(JSON.parse(s.prefs["noraneko.features.enabled"]), {
      common: [
        "workspaces",
        "split-view",
        "ui-custom",
        "tab-strip-wheel-guard",
        "hub-panel-menu",
      ].map((name) => "./" + name + "/index.ts"),
      static: [],
    });
    assertEquals(s.prefs, stages[0].prefs);
  }
  for (
    const other of [
      "--live-update",
      "--process-loss",
      "--browser-loss",
      "--host-group",
    ]
  ) {
    assertThrows(() => workspacePrivatePlan("test", ["--host-group", other]));
  }
});

Deno.test("group loss repeats the six-host update with only its Findbar child interrupted", () => {
  const live = workspacePrivatePlan("test", ["--host-group"]);
  const stopped = workspacePrivatePlan("test", ["--host-group-loss"]);
  assertEquals(stopped.map((stage) => stage.boot), [
    "managed-group-loss-live",
    "managed-group-loss-reopen",
  ]);
  assertEquals(stopped.length, live.length);
  for (const [i, stage] of stopped.entries()) {
    assertEquals(stage.prefs, live[i].prefs);
    assertEquals(stage.restartPrevious, i === 1);
    assertEquals(stage.params, { ...live[i].params, processLoss: true });
  }
  for (
    const flag of [
      "--host-group-loss",
      "--host-group",
      "--live-update",
      "--browser-loss",
      "--process-loss",
    ]
  ) {
    assertThrows(() =>
      workspacePrivatePlan("test", [flag, "--host-group-loss"])
    );
  }
});
