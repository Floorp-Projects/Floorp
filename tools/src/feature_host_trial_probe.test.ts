// SPDX-License-Identifier: MPL-2.0

import { assertRejects } from "@std/assert";
import { runTrialProbe } from "./feature_host_trial_probe.js";
import type { TrialPlatform } from "./feature_host_trial_probe.types.ts";

const expected = {
  boot: "exercise",
  pid: 501,
  profile: "/owned",
  buildID2: "floorp-build",
  buildID: "20261112140843",
  version: "160.0.1",
  floorpVersion: "12.21.2",
};

function environment(mode = "test", http = false, level = 6, isolated = true) {
  return {
    ChromeUtils: {
      importESModule(uri: string) {
        if (!uri.endsWith("/NoranekoConstants.sys.mjs")) {
          throw new Error("premature host access");
        }
        return {
          NoranekoConstants: {
            version2: expected.floorpVersion,
            buildID2: expected.buildID2,
          },
        };
      },
    },
    Components: { utils: { isESModuleLoaded: () => true } },
    PathUtils: { profileDir: expected.profile },
    Services: {
      appinfo: {
        version: expected.version,
        processID: expected.pid,
        appBuildID: expected.buildID,
        platformBuildID: expected.buildID,
      },
      prefs: {
        prefHasUserValue: () => false,
        getStringPref: () => mode,
        getBoolPref: (name: string) =>
          name.endsWith("allow_http_loader")
            ? http
            : name.endsWith("_process")
            ? isolated
            : name.endsWith("_feature"),
        getIntPref: () => level,
        getDefaultBranch: () => ({ getStringPref: () => "default" }),
      },
    },
  } as unknown as TrialPlatform;
}

Deno.test("trial refuses a different native owner or version before accessing FeatureHost", async () => {
  for (const key of Object.keys(expected)) {
    await assertRejects(
      () => runTrialProbe(environment(), { ...expected, [key]: "other" }),
      Error,
      "trial identity",
    );
  }
});

Deno.test("trial ID evidence requires an explicit user value on both starts", async () => {
  for (const boot of ["exercise", "restart"]) {
    for (const [explicit, value] of [[false, true], [true, false]]) {
      const trial = environment();
      const prefs = trial.Services.prefs;
      const get = prefs.getBoolPref;
      prefs.prefHasUserValue = () => explicit;
      prefs.getBoolPref = (key) =>
        key === "nora.dev.tab_session_identity" ? value : get(key);
      await assertRejects(
        () => runTrialProbe(trial, { ...expected, boot, tabIdentity: true }),
        Error,
        "trial configuration",
      );
    }
  }
});

Deno.test("workspace moves require explicit admission on both starts independent of tab IDs", async () => {
  for (const boot of ["exercise", "restart"]) {
    for (const [explicit, value] of [[false, true], [true, false]]) {
      const trial = environment();
      const prefs = trial.Services.prefs;
      const get = prefs.getBoolPref;
      prefs.prefHasUserValue = () => explicit;
      prefs.getBoolPref = (key) =>
        key === "nora.dev.workspace_tab_session" ? value : get(key);
      await assertRejects(
        () => runTrialProbe(trial, { ...expected, boot, workspaceMoves: true }),
        Error,
        "trial configuration",
      );
    }
  }
});

Deno.test("native trial requires a test build, local startup and isolated processes", async () => {
  for (
    const candidate of [
      environment("dev"),
      environment("production"),
      environment("test", true),
      environment("test", false, 0),
      environment("test", false, 6, false),
    ]
  ) {
    await assertRejects(
      () => runTrialProbe(candidate, expected),
      Error,
      "trial configuration",
    );
  }
});
