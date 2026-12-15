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

Deno.test("Findbar geometry requires the bundled adapter and an explicit user setting", async () => {
  for (const boot of ["exercise", "restart"]) {
    for (const bundledTest of [false, true]) {
      await assertRejects(
        () =>
          runTrialProbe(environment(), {
            ...expected,
            boot,
            bundledTest,
            findbarLayout: true,
          }),
        Error,
        "trial configuration",
      );
    }
  }
});

Deno.test("trial refuses a different native owner or version before accessing FeatureHost", async () => {
  for (const key of Object.keys(expected)) {
    await assertRejects(
      () => runTrialProbe(environment(), { ...expected, [key]: "other" }),
      Error,
      "trial identity",
    );
  }
});

Deno.test("bundled trial requires an error-free loader and exactly one mark on this document", async () => {
  for (const boot of ["exercise", "restart"]) {
    for (
      const [loader, error, marks] of [
        ["loaded", "", 1],
        ["bundled", "bundled-loader-failed", 1],
        ["bundled", "", 0],
        ["bundled", "", 2],
      ] as const
    ) {
      const platform = environment();
      const prefs = platform.Services.prefs;
      prefs.getStringPref = (key) =>
        key === "nora.startup.mode"
          ? "test"
          : key === "nora.startup.loader"
          ? loader
          : error;
      const load = platform.ChromeUtils.importESModule;
      Object.assign(platform.ChromeUtils, {
        importESModule: (uri: string) =>
          uri.endsWith("NoranekoConstants.sys.mjs") ? load(uri) : {
            FEATURE_HOST_TEST_BUILD: true,
            featureRecovery: {
              snapshot: () => {
                throw Error("premature snapshot");
              },
            },
          },
      });
      Object.assign(platform.Services, {
        wm: {
          getMostRecentWindow: () => ({
            gBrowserInit: { delayedStartupFinished: true },
            performance: {
              getEntriesByName: (name: string, kind: string) =>
                name === "floorp-test-bundled-chrome-ready" && kind === "mark"
                  ? new Array(marks)
                  : [],
            },
          }),
        },
      });
      await assertRejects(
        () => runTrialProbe(platform, { ...expected, boot, bundledTest: true }),
        Error,
        "bundled chrome in original window",
      );
    }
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

Deno.test("live Workspaces requires bundled mode, one controller and explicit tab session opt-in", async () => {
  for (const boot of ["exercise", "restart"]) {
    for (
      const [bundledTest, workspaceMoves, explicit, enabled] of [
        [false, false, true, true],
        [true, true, true, true],
        [true, false, false, true],
        [true, false, true, false],
      ]
    ) {
      const trial = environment();
      const prefs = trial.Services.prefs;
      const get = prefs.getBoolPref;
      prefs.prefHasUserValue = () => explicit;
      prefs.getBoolPref = (key) =>
        key === "nora.dev.workspace_tab_session"
          ? enabled
          : key === "floorp.workspaces.enabled" || get(key);
      await assertRejects(
        () =>
          runTrialProbe(trial, {
            ...expected,
            boot,
            liveWorkspaces: true,
            bundledTest,
            workspaceMoves,
          }),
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

Deno.test("additional update boots require an explicit layout trial", async () => {
  for (const boot of ["carry", "updated", "settled"]) {
    await assertRejects(
      () => runTrialProbe(environment(), { ...expected, boot }),
      Error,
      "trial identity",
    );
    await assertRejects(
      () =>
        runTrialProbe(environment(), {
          ...expected,
          boot,
          restartUpdate: true,
        }),
      Error,
      "trial configuration",
    );
  }
});

Deno.test("a stall needs a separate bundled test profile, explicit opt-in and an isolated test build", async () => {
  for (const boot of ["stall", "quarantine", "stall-active", "peer-restart"]) {
    await assertRejects(
      () =>
        runTrialProbe(environment(), { ...expected, boot, bundledTest: true }),
      Error,
      "trial identity",
    );
    for (
      const options of [
        { bundledTest: false },
        { liveWorkspaces: true },
        { tabIdentity: true },
        { workspaceMoves: true },
        { findbarLayout: true },
        { restartUpdate: true },
      ]
    ) {
      await assertRejects(
        () =>
          runTrialProbe(environment(), {
            ...expected,
            boot,
            bundledTest: true,
            stallFindbar: true,
            ...options,
          }),
        Error,
        "trial configuration",
      );
    }
  }
});
