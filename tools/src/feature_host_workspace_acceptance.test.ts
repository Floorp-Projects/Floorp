// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  workspacePlan,
  workspaceScript,
} from "./feature_host_workspace_acceptance.ts";

Deno.test("default workspace matrix keeps all graceful session copies", () => {
  const [seed, ...runs] = workspacePlan("nonce", []);
  assertEquals(seed.boot, "seed");
  assert(!seed.crashAfter);
  assertEquals(runs.map((r) => r.boot), [
    "managed-lost",
    "managed",
    "managed-corrupt",
    "managed-stop",
    "managed-dialog",
    "managed-link",
    "managed-archive",
    "managed-collision",
    "managed-write",
    "managed-capacity",
    "managed-replaced",
    "managed-duplicate",
    "managed-takeover",
    "managed-epoch",
    "live",
    "disabled",
    "corrupt",
    "incompatible",
    "orphan",
    "absent",
  ]);
  for (const r of runs) {
    assert(r.copySessionFromFirst && !r.restartPrevious && !r.crashAfter);
  }
  assert(new Function("return async function(){" + workspaceScript + "}")());
});

Deno.test("the separate editor process probe is explicit and cannot replace the local stop test", () => {
  const [seed, editor] = workspacePlan("nonce", ["managed-dialog-process"]);
  assertEquals(seed.boot, "seed");
  assertEquals(editor.boot, "managed-dialog-process");
  assert(
    editor.copySessionFromFirst &&
      editor.prefs["nora.dev.workspace_tab_session"],
  );
  assertEquals(editor.prefs["nora.dev.tab_session_identity"], undefined);
  assertThrows(() =>
    workspacePlan("nonce", ["--interrupted", "managed-dialog-process"])
  );
});

Deno.test("archived tab identity checks use only an explicitly managed test window", () => {
  const [seed, restored] = workspacePlan("nonce", ["managed-archive"]);
  assertEquals(seed.prefs["nora.dev.tab_session_identity"], undefined);
  assertEquals(restored.prefs["nora.dev.tab_session_identity"], true);
  assertEquals(restored.prefs["nora.dev.workspace_tab_session"], true);
  assert(restored.copySessionFromFirst && !restored.crashAfter);
  assertThrows(() =>
    workspacePlan("nonce", ["--interrupted", "managed-archive"])
  );
});

Deno.test("workspace ID collisions use a separate managed archive", () => {
  const [seed, restore] = workspacePlan("nonce", ["managed-collision"]);
  assertEquals(seed.boot, "seed");
  assertEquals(restore.boot, "managed-collision");
  assert(restore.copySessionFromFirst && restore.params?.archive);
  assertEquals(restore.prefs["nora.dev.tab_session_identity"], true);
  assertEquals(restore.prefs["nora.dev.workspace_tab_session"], true);
  assertThrows(() =>
    workspacePlan("nonce", ["--interrupted", "managed-collision"])
  );
});

Deno.test("forced archive exits have separate source copies and a same-profile Core recovery", () => {
  const [seed, ...pairs] = workspacePlan("nonce", ["--archive-interrupted"]);
  assertEquals(seed.boot, "seed");
  assertEquals(pairs.length, 8);
  for (
    const [i, point] of [
      "archive-stored",
      "session-saved",
      "restore-returned",
      "restore-blocked",
    ]
      .entries()
  ) {
    const [cut, restored] = pairs.slice(i * 2, i * 2 + 2);
    assert(cut.copySessionFromFirst && !cut.restartPrevious && cut.afterCrash);
    assertEquals(cut.crashAfter, point);
    assertEquals(cut.prefs["browser.sessionstore.resume_from_crash"], true);
    assertEquals(cut.prefs["browser.sessionstore.max_tabs_undo"], 0);
    assertEquals(restored.prefs, cut.prefs);
    assertEquals(restored.boot, "absent");
    assert(
      restored.restartPrevious && !restored.copySessionFromFirst &&
        !restored.crashAfter,
    );
  }
  assertThrows(() =>
    workspacePlan("nonce", ["--archive-interrupted", "unknown"])
  );
});

Deno.test("interrupted recovery pairs one fresh managed checkpoint with exactly one restart", async () => {
  const names = ["absent", "disabled", "corrupt", "incompatible", "orphan"];
  const plan = workspacePlan("nonce", ["--interrupted"]);
  assertEquals(plan.length, names.length * 2);
  for (const [i, name] of names.entries()) {
    const [before, after] = plan.slice(2 * i, 2 * i + 2);
    assertEquals([before.boot, after.boot], ["seed", name]);
    assertEquals(before.crashAfter, "saved-workspaces");
    assert(!before.restartPrevious && !before.copySessionFromFirst);
    assert(
      after.restartPrevious && !after.copySessionFromFirst && !after.crashAfter,
    );
    assertEquals(before.prefs, after.prefs);
    for (
      const key of [
        "browser.sessionstore.resume_from_crash",
        "nora.dev.workspace_tab_session",
        "nora.dev.tab_session_identity",
      ]
    ) {
      assertEquals(before.prefs[key], true);
    }
    const dir = await Deno.makeTempDir();
    try {
      assert(before.seedProfile && before.afterCrash);
      await before.seedProfile(dir);
      const seed = await Deno.readTextFile(dir + "/prefs.js");
      const original = "existing fixture\n";
      await Deno.writeTextFile(dir + "/user.js", original);
      await before.afterCrash(dir);
      assertEquals(await Deno.readTextFile(dir + "/prefs.js"), seed);
      const commands = await Deno.readTextFile(dir + "/user.js");
      const baseline = workspacePlan("nonce", [name])[1];
      assertEquals(
        commands,
        original +
          Object.entries(baseline.prefs).filter(([key]) =>
            !key.startsWith("nora.dev.")
          )
            .map(([key, value]) =>
              "user_pref(" + JSON.stringify(key) + ", " +
              JSON.stringify(value) +
              ");\n"
            ).join(""),
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("only requested crash cases run and unsupported combinations fail closed", () => {
  const only = workspacePlan("nonce", ["--interrupted", "absent"]);
  assertEquals(only.map((s) => s.boot), ["seed", "absent"]);
  for (
    const input of [["--interrupt"], ["--interrupted", "live"], [
      "--interrupted",
      "--interrupted",
    ], ["--interrupted", "unknown"]]
  ) {
    assertThrows(() => workspacePlan("nonce", input));
  }
});

Deno.test("two edits use the ordinary managed workspace controller with no identity trial", () => {
  const [seed, edits] = workspacePlan("nonce", ["managed-dialog-conflict"]);
  assertEquals(seed.boot, "seed");
  assertEquals(edits.boot, "managed-dialog-conflict");
  assert(
    edits.copySessionFromFirst && edits.prefs["nora.dev.workspace_tab_session"],
  );
  assertEquals(edits.prefs["nora.dev.tab_session_identity"], undefined);
  assertThrows(() =>
    workspacePlan("nonce", ["--interrupted", "managed-dialog-conflict"])
  );
});

Deno.test("editor replacement opts into exactly two real chrome features and no persistent IDs", () => {
  const [seed, peers, control] = workspacePlan("nonce", [
    "managed-dialog-peers",
    "managed-dialog",
  ]);
  const selected = (stage: typeof peers) =>
    JSON.parse(String(stage.prefs["noraneko.features.enabled"]));
  assertEquals(peers.boot, "managed-dialog-peers");
  assert(
    peers.copySessionFromFirst && peers.prefs["nora.dev.workspace_tab_session"],
  );
  assertEquals(peers.prefs["nora.dev.tab_session_identity"], undefined);
  assertEquals(selected(peers), {
    common: ["./workspaces/index.ts", "./panel-sidebar/index.ts"],
    static: [],
  });
  for (const single of [seed, control]) {
    assertEquals(selected(single), {
      common: ["./workspaces/index.ts"],
      static: [],
    });
  }
  assertThrows(() =>
    workspacePlan("nonce", ["--interrupted", "managed-dialog-peers"])
  );
});

Deno.test("simultaneous editor admission runs in both restored windows with the same owners as sequential handoff", () => {
  const [seed, race, peer] = workspacePlan("nonce", [
    "managed-dialog-race",
    "managed-dialog-peers",
  ]);
  assertEquals(race.boot, "managed-dialog-race");
  assertEquals(race.prefs, peer.prefs);
  assert(race.copySessionFromFirst && !seed.copySessionFromFirst);
  assertThrows(() =>
    workspacePlan("nonce", ["--interrupted", "managed-dialog-race"])
  );
});
