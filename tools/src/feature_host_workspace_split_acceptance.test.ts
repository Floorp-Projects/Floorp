// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  bundledCaller,
  bundledStartupReads,
  splitExercise,
  splitPlan,
} from "./feature_host_workspace_split_acceptance.ts";

Deno.test("visibility conflict exercises the actual controller with held and live admissions", () => {
  const reads = { workspaces: "ws", split: "sv" };
  const normal = splitPlan("a", "b", reads, false);
  const conflict = splitPlan("a", "b", reads, true);
  assertEquals(normal.map((s) => s.boot), [
    "both-orders",
    "mixed-membership",
    "both-orders-identity",
    "mixed-membership-identity",
  ]);
  assertEquals(conflict.map((s) => s.boot), [
    "live",
    "pending",
    "live-identity",
    "pending-identity",
  ]);
  for (const [i, row] of conflict.entries()) {
    assertEquals(row.prefs, normal[i].prefs);
    assert(row.prefs["nora.dev.workspace_tab_session"]);
    assertEquals("nora.dev.tab_session_identity" in row.prefs, i >= 2);
    assertEquals(JSON.parse(row.prefs["noraneko.features.enabled"]).common, [
      "./workspaces/index.ts",
      "./split-view/index.ts",
    ]);
    assertEquals(row.params, {
      identity: i >= 2,
      mixed: false,
      reads,
      conflict: i % 2 === 0 ? "live" : "pending",
    });
    assertEquals(normal[i].params, {
      identity: i >= 2,
      mixed: i % 2 === 1,
      reads,
    });
  }
  assert(new Function("return async function(){" + splitExercise + "}")());
});

Deno.test("startup snapshots reverse Core and Workspaces without a competing visibility policy", () => {
  const reads = { workspaces: "ws", split: "sv" };
  const normal = splitPlan("a", "b", reads, false);
  const snapshots = splitPlan("a", "b", reads, false, true);
  assertEquals(snapshots.map((s) => s.boot), [
    "startup-snapshot",
    "startup-snapshot-identity",
  ]);
  for (const [i, entry] of snapshots.entries()) {
    assertEquals(entry.params, {
      identity: i === 1,
      mixed: false,
      reads,
      snapshot: true,
    });
    assertEquals(entry.prefs, normal[2 * i].prefs);
  }
  assert(new Function("return async function(){" + splitExercise + "}")());
});

Deno.test("bundled barriers admit Gecko's srcScript attribution only for the exact asset and line", () => {
  const url = "chrome://noraneko/content/assets/js/index42.js";
  const key = url + ":718:";
  assertEquals(bundledCaller(url, 718), key);
  assertEquals(bundledCaller(url + " line 579 > srcScript", 718), key);
  assertEquals(
    bundledCaller(url + " line 579 > srcScript", 717) === key,
    false,
  );
  for (
    const suffix of [
      "?other",
      " line 579 > eval",
      " line 579 > srcScript:718:other",
      " line unknown > srcScript",
      " line 579 > srcScript line 34 > srcScript",
    ]
  ) {
    assertEquals(bundledCaller(url + suffix, 718) === key, false);
  }
});

Deno.test("bundled startup barriers use exact generated locations and reject ambiguity", async () => {
  const dir = await Deno.makeTempDir();
  const add = async (file: string, source: string, line = 1) => {
    const code = "const pending = win.delayedStartupPromise;";
    await Deno.writeTextFile(join(dir, file), "\n".repeat(line - 1) + code);
    await Deno.writeTextFile(
      join(dir, file + ".map"),
      JSON.stringify({
        version: 3,
        file,
        sources: ["../../common/" + source],
        sourcesContent: [code],
        names: [],
        mappings: ";".repeat(line - 1) + "AAAA",
      }),
    );
  };
  try {
    const workspaces = "workspaces/utils/workspace-startup.ts";
    await add("other.js", "another-module.ts");
    await add("index27.js", workspaces, 3);
    await assertRejects(() => bundledStartupReads(dir), Error, "Missing");
    await add("layout.js", "split-view/patches/session-restore.ts", 42);
    assertEquals(await bundledStartupReads(dir), {
      workspaces: "chrome://noraneko/content/assets/js/index27.js:3:",
      split: "chrome://noraneko/content/assets/js/layout.js:42:",
    });
    await add("index27.js", workspaces, 9);
    assertEquals(
      (await bundledStartupReads(dir)).workspaces,
      "chrome://noraneko/content/assets/js/index27.js:9:",
    );
    await add("duplicate.js", workspaces);
    await assertRejects(() => bundledStartupReads(dir), Error, "Ambiguous");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
