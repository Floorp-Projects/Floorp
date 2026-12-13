// SPDX-License-Identifier: MPL-2.0

import { killBrowser, launchBrowser } from "./hotfix_process_recovery.ts";

const gates = [
  "allow_http_loader",
  "workspace_tab_session",
  "hub_menu_feature",
  "hub_menu_manual_host",
  "hub_panel_menu_process",
  ...[
    "findbar_placement",
    "back_button_visibility",
    "forward_button_visibility",
    "multirow_newtab",
    "tab_strip_wheel_guard",
  ].flatMap((name) => [name + "_feature", name + "_process"]),
];

// Sample runtime preferences at the first owned chrome connection. They are
// inputs, never evidence of the build gate, admission or successful activation.
export const environmentScript = `
const prefs = Services.prefs;
return {
  buildId: Services.appinfo.appBuildID,
  runtimeVersion: Services.appinfo.version,
  startupMode: prefs.getStringPref("nora.startup.mode",""),
  defaultChannel: prefs.getDefaultBranch("").getStringPref("app.update.channel",""),
  gates: Object.fromEntries(${
  JSON.stringify(gates)
}.map(name => [name, prefs.getBoolPref("nora.dev." + name, false)])),
};`;

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function selected(value: unknown, allowed: string[]) {
  return typeof value === "string" && allowed.includes(value)
    ? value
    : "unknown";
}

function environment(launchId: number, buildId: string, input: unknown) {
  if (
    !record(input) || input.buildId !== buildId || !/^\d{14}$/.test(buildId) ||
    typeof input.runtimeVersion !== "string" ||
    !/^\d{1,4}(?:\.\d{1,4}){1,3}(?:[ab]\d{1,3}|esr)?$/.test(
      input.runtimeVersion,
    ) || !record(input.gates)
  ) {
    throw new Error("Invalid FeatureHost launch environment");
  }
  const values: Record<string, boolean> = {};
  for (const name of gates) {
    const value = input.gates[name];
    if (typeof value !== "boolean") {
      throw new Error("Incomplete FeatureHost launch environment");
    }
    values[name] = value;
  }
  return {
    launchId,
    buildId,
    runtimeVersion: input.runtimeVersion,
    os: Deno.build.os,
    arch: Deno.build.arch,
    defaultChannel: selected(input.defaultChannel, [
      "default",
      "nightly",
      "beta",
      "release",
      "esr",
      "starlight",
      "daylight",
      "stable",
    ]),
    startupMode: selected(input.startupMode, ["test", "dev", "production"]),
    gates: values,
  };
}

interface LaunchTrace {
  runtimeBuildId: string | null;
  runtimeLaunches?: ReturnType<typeof environment>[];
}

export function appendLaunchEnvironment(
  trace: LaunchTrace,
  launchId: number,
  buildId: string,
  input: unknown,
) {
  const verified = environment(launchId, buildId, input);
  (trace.runtimeLaunches ??= []).push(verified);
  trace.runtimeBuildId = buildId;
  return verified;
}

export async function launchFeatureBrowser(
  trace: LaunchTrace,
  ...args: Parameters<typeof launchBrowser>
) {
  const launch = await launchBrowser(...args);
  try {
    const snapshot: unknown = await launch.client.executeScript(
      environmentScript,
    );
    appendLaunchEnvironment(trace, args[2], launch.buildId, snapshot);
    return launch;
  } catch (error) {
    await killBrowser(launch);
    throw error;
  }
}
