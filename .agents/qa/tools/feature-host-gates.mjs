// SPDX-License-Identifier: MPL-2.0
// Exercise the built module entries with fresh system globals per startup.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const modes = ["dev", "test", "stage", "production"];
const entries = ["FindbarPlacement.sys.mjs", "MultirowNewtabPlacement.sys.mjs"];
const prefNames = ["nora.dev.findbar_placement_feature", "nora.dev.multirow_newtab_feature"];

async function probe(dir, buildMode, startup, mask) {
  const prefs = new Map(prefNames.map((name, i) => [name, Boolean(mask & (1 << i))]));
  const inputs = [...prefs.values()];
  let mode = startup;
  globalThis.Services = { prefs: {
    getStringPref(name) {
      assert.equal(name, "nora.startup.mode");
      return mode;
    },
    getBoolPref(name) {
      assert.ok(prefs.has(name), `unexpected pref: ${name}`);
      return prefs.get(name);
    },
  } };
  globalThis.ChromeUtils = { importESModule(spec) {
    assert.equal(spec, "resource://gre/modules/PrivateBrowsingUtils.sys.mjs");
    return { PrivateBrowsingUtils: {} };
  } };
  const [findbar, multirow] = await Promise.all(entries.map(
    (name) => import(pathToFileURL(join(dir, name)).href),
  ));
  const read = () => [
    findbar.findbarPlacementExperimentEnabled(),
    multirow.multirowNewtabPlacementExperimentEnabled(),
  ];
  const before = read();
  const enabled = ["dev", "test"].includes(buildMode) && ["dev", "test"].includes(startup);
  const expected = inputs.map((optIn) => enabled && optIn);
  for (const [name, value] of prefs) prefs.set(name, !value);
  mode = mode === "production" ? "test" : "production";
  const after = read();
  return { buildMode, startup, inputs, expected, before, after,
    passed: expected.every((value, i) => value === before[i] && value === after[i]) };
}

if (process.argv[2] === "--probe") {
  const [, , , dir, buildMode, startup, mask] = process.argv;
  console.log(JSON.stringify(await probe(dir, buildMode, startup, Number(mask))));
} else {
  const dirs = process.argv.slice(2).map((dir) => realpathSync(dir));
  assert.equal(dirs.length, modes.length, "expected dev, test, stage and production module directories");
  assert.equal(new Set(dirs).size, modes.length, "use one saved build per mode");
  const results = [];
  const builds = [];
  for (const [index, buildMode] of modes.entries()) {
    const dir = dirs[index];
    const entrySha256 = Object.fromEntries(entries.map((name) => [
      name, createHash("sha256").update(readFileSync(join(dir, name))).digest("hex"),
    ]));
    builds.push({ buildMode, entrySha256 });
    for (const startup of ["dev", "test", "production"]) {
      for (let mask = 0; mask < 4; mask++) {
        results.push(JSON.parse(execFileSync(process.execPath, [
          fileURLToPath(import.meta.url), "--probe", dir, buildMode, startup, String(mask),
        ], { encoding: "utf8" })));
      }
    }
  }
  const passed = results.every((row) => row.passed);
  console.log(JSON.stringify({ passed, features: prefNames, builds, results }, null, 2));
  if (!passed) process.exitCode = 1;
}
