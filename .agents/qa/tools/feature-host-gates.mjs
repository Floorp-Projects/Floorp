// SPDX-License-Identifier: MPL-2.0
// Exercise the built module entries with fresh system globals per startup.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const modes = ["dev", "test", "stage", "production"];
const startups = ["dev", "test", "production"];
const gates = [
  { entry: "FindbarPlacement.sys.mjs", pref: "nora.dev.findbar_placement_feature", check: "findbarPlacementExperimentEnabled" },
  { entry: "MultirowNewtabPlacement.sys.mjs", pref: "nora.dev.multirow_newtab_feature", check: "multirowNewtabPlacementExperimentEnabled" },
  { entry: "ForwardButtonVisibility.sys.mjs", pref: "nora.dev.forward_button_visibility_feature", check: "forwardButtonVisibilityExperimentEnabled" },
  { entry: "BackButtonVisibility.sys.mjs", pref: "nora.dev.back_button_visibility_feature", check: "backButtonVisibilityExperimentEnabled" },
  { entry: "TabStripWheelGuard.sys.mjs", pref: "nora.dev.tab_strip_wheel_guard_feature", check: "tabStripWheelGuardExperimentEnabled" },
];
const prefNames = gates.map((gate) => gate.pref);

function inputsForMask(mask) {
  return gates.map((_, i) => Boolean(mask & (1 << i)));
}

function* startupCases() {
  const all = 2 ** gates.length - 1;
  for (let mask = 0; mask <= all; mask++) yield [mask, "normal"];
  // Each Core switch must suppress all opt-ins on its own.
  yield [all, "safe-mode"];
  yield [all, "disable-on-startup"];
}

function expectedFor(buildMode, startup, inputs, guard) {
  const enabled = guard === "normal" && ["dev", "test"].includes(buildMode) && ["dev", "test"].includes(startup);
  return inputs.map((optIn) => enabled && optIn);
}

function verify(report) {
  assert.equal(report.passed, true);
  assert.deepEqual(report.features, prefNames);
  assert.deepEqual(report.builds.map((build) => build.buildMode).sort(), [...modes].sort());
  for (const { entrySha256 } of report.builds) {
    for (const { entry } of gates) assert.match(entrySha256[entry], /^[0-9a-f]{64}$/);
  }
  const pending = new Set();
  for (const build of modes) {
    for (const startup of startups) {
      for (const [mask, guard] of startupCases()) {
        pending.add(JSON.stringify([build, startup, inputsForMask(mask), guard]));
      }
    }
  }
  for (const { buildMode, startup, inputs, guard, expected, before, after, passed } of report.results) {
    assert.ok(pending.delete(JSON.stringify([buildMode, startup, inputs, guard])), "duplicate or unexpected probe");
    const values = expectedFor(buildMode, startup, inputs, guard);
    assert.deepEqual(expected, values);
    assert.deepEqual(before, values);
    assert.deepEqual(after, values);
    assert.equal(passed, true);
  }
  assert.equal(pending.size, 0, "incomplete probe coverage");
}

async function probe(dir, buildMode, startup, mask, guard = "normal") {
  assert.ok(["normal", "safe-mode", "disable-on-startup"].includes(guard));
  const inputs = inputsForMask(mask);
  const prefs = new Map(prefNames.map((name, i) => [name, inputs[i]]));
  prefs.set("nora.featureHost.disableOnStartup", guard === "disable-on-startup");
  let mode = startup;
  globalThis.Services = { appinfo: { inSafeMode: guard === "safe-mode" }, prefs: {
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
  const checks = await Promise.all(gates.map(async ({ entry, check }) => {
    const module = await import(pathToFileURL(join(dir, entry)).href);
    return module[check];
  }));
  const read = () => checks.map((check) => check());
  const before = read();
  const expected = expectedFor(buildMode, startup, inputs, guard);
  for (const [name, value] of prefs) prefs.set(name, !value);
  mode = mode === "production" ? "test" : "production";
  const after = read();
  return { buildMode, startup, inputs, guard, expected, before, after,
    passed: expected.every((value, i) => value === before[i] && value === after[i]) };
}

if (process.argv[2] === "--verify") {
  verify(JSON.parse(readFileSync(process.argv[3], "utf8")));
} else if (process.argv[2] === "--probe") {
  const [, , , dir, buildMode, startup, mask, guard] = process.argv;
  console.log(JSON.stringify(await probe(dir, buildMode, startup, Number(mask), guard)));
} else {
  const dirs = process.argv.slice(2).map((dir) => realpathSync(dir));
  assert.equal(dirs.length, modes.length, "expected dev, test, stage and production module directories");
  assert.equal(new Set(dirs).size, modes.length, "use one saved build per mode");
  const results = [];
  const builds = [];
  for (const [index, buildMode] of modes.entries()) {
    const dir = dirs[index];
    const entrySha256 = Object.fromEntries(gates.map(({ entry }) => [
      entry, createHash("sha256").update(readFileSync(join(dir, entry))).digest("hex"),
    ]));
    builds.push({ buildMode, entrySha256 });
    for (const startup of startups) {
      for (const [mask, guard] of startupCases()) {
        results.push(JSON.parse(execFileSync(process.execPath, [
          fileURLToPath(import.meta.url), "--probe", dir, buildMode, startup, String(mask), guard,
        ], { encoding: "utf8" })));
      }
    }
  }
  const passed = results.every((row) => row.passed);
  const report = { passed, features: prefNames, builds, results };
  console.log(JSON.stringify(report, null, 2));
  verify(report);
}
