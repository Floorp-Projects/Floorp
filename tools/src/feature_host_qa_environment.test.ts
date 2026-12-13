// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertThrows } from "@std/assert";
import {
  appendLaunchEnvironment,
  environmentScript,
} from "./feature_host_qa_environment.ts";

const id = "20261112140843";

function snapshot() {
  // Run the same fixed script as Marionette. Do not enumerate the pref tree.
  return new Function("Services", environmentScript)({
    appinfo: { appBuildID: id, version: "160.0.1" },
    prefs: {
      getDefaultBranch: () => ({ getStringPref: () => "default" }),
      getStringPref: (name: string) =>
        name === "nora.startup.mode" ? "test" : "sensitive",
      getBoolPref: (name: string) =>
        ["nora.dev.allow_http_loader", "nora.dev.findbar_placement_process"]
          .includes(name),
    },
  });
}

Deno.test("each launch captures a separate local environment and the actual gate values", () => {
  const trace: Parameters<typeof appendLaunchEnvironment>[0] = {
    runtimeBuildId: null,
  };
  const input = snapshot();
  const a = appendLaunchEnvironment(trace, 1, id, input);
  input.gates.allow_http_loader = false;
  const b = appendLaunchEnvironment(trace, 2, id, input);
  assertEquals(a.gates.allow_http_loader, true);
  assertEquals(b.gates.allow_http_loader, false);
  assertEquals(a.gates.findbar_placement_process, true);
  assertEquals(b.gates.hub_menu_manual_host, false);
  assertEquals(Object.keys(a.gates).length, 15);
  assertEquals(a.defaultChannel, "default");
  assertEquals(a.startupMode, "test");
  assertEquals(a.runtimeVersion, "160.0.1");
  assertEquals(a.os, Deno.build.os);
  assertEquals(a.arch, Deno.build.arch);
  assertEquals(b.launchId, 2);
  assertEquals(trace, { runtimeBuildId: id, runtimeLaunches: [a, b] });
});

Deno.test("launch record drops private values, extra prefs and unknown channel names", () => {
  const input = snapshot();
  input.defaultChannel =
    input.startupMode =
    input.url =
    input.gates.history =
      "sensitive";
  const trace = { runtimeBuildId: null };
  const info = appendLaunchEnvironment(trace, 1, id, input);
  assertEquals(info.defaultChannel, "unknown");
  assertEquals(info.startupMode, "unknown");
  assertEquals(JSON.stringify(trace).includes("sensitive"), false);
});

Deno.test("unverified identity and missing or malformed gates produce no evidence", () => {
  for (
    const input of [
      null,
      { ...snapshot(), buildId: "20261112140842" },
      { ...snapshot(), runtimeVersion: "sensitive" },
      { ...snapshot(), gates: {} },
      { ...snapshot(), gates: { ...snapshot().gates, hub_menu_feature: 1 } },
    ]
  ) {
    const trace = { runtimeBuildId: null };
    assertThrows(
      () => appendLaunchEnvironment(trace, 1, id, input),
      Error,
      "launch environment",
    );
    assertEquals(trace, { runtimeBuildId: null });
  }
});
