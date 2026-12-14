// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals } from "@std/assert";
import { FeaturePackageDownloader } from "../../browser-features/modules/modules/feature-host/package/FeaturePackageDownloader.ts";

import { runFinalProbe } from "./feature_host_final_probe.js";
import { checkBuiltinGates } from "./feature_host_window_policy_gates.js";

Deno.test("shipped and development probes execute the same built-in gate script", () => {
  const gate = checkBuiltinGates.toString();
  const body = runFinalProbe.toString();
  assert(gate.includes("M0FeatureHost") && body.includes("verifyAcquisition"));
  new Function("return (" + body + ")(platform,origin," + gate + ");");
  new Function("return (" + gate + ")(context);");
});

async function exercise(fault = "") {
  const probe =
    `(${runFinalProbe.toString()})({ChromeUtils,Services,Components},origin,
    async ({checkAcquisition}) => {
      for (const value of ["production","dev","test"]) {
        Services.prefs.setStringPref("nora.startup.mode",value);
        await checkAcquisition(value,{evaluations:0,launches:0,publications:0});
      }
    }).then(doneCallback,()=>doneCallback({status:"failed"}));`;
  let startupMode = fault === "startup" ? "dev" : "production";
  const calls: string[] = [];
  let request: unknown;
  const chrome = {
    importESModule(url: string) {
      if (url.endsWith("NoranekoConstants.sys.mjs")) {
        return {
          NoranekoConstants: { version2: "12.1.0", buildID2: "20261213000000" },
        };
      }
      if (url.endsWith("/FeatureHost.sys.mjs")) {
        return {
          m0SignedPolicyBindingForTests: () => ({
            hostSchema: 2,
            hostBuildId: "20261213000000",
            runtimeBuildId: "20261112140843",
          }),
          m0PayloadEvaluationsForTests: () =>
            fault === "evaluation" && calls.length ? 1 : 0,
          M0FeatureHost: {},
        };
      }
      if (url.endsWith("/FeaturePackageDownloader.sys.mjs")) {
        return {
          downloadTestDistributedPackage(input: unknown) {
            calls.push(startupMode);
            request = input;
            if (fault === "success") return Promise.resolve(new Uint8Array());
            if (fault === "read") Reflect.get(input as object, "origin");
            return Promise.reject({
              code: fault === "other" ? "invalid-endpoint" : "invalid-policy",
            });
          },
        };
      }
      throw new Error("unexpected module " + url);
    },
    getAllDOMProcesses: () => [],
  };
  const services = {
    wm: {
      getMostRecentWindow: () => ({
        gBrowserInit: { delayedStartupFinished: true },
        gBrowser: {},
        setTimeout,
      }),
    },
    appinfo: {
      version: "160.0.1",
      appBuildID: "20261112140843",
      platformBuildID: "20261112140843",
    },
    prefs: {
      getStringPref: () => startupMode,
      getBoolPref: () => fault === "http",
      setStringPref: (_key: string, value: string) => startupMode = value,
      getIntPref: () => 6,
      getDefaultBranch: () => ({ getStringPref: () => "default" }),
    },
  };
  const run = new Function(
    "ChromeUtils",
    "Services",
    "Components",
    "origin",
    "doneCallback",
    "return (function(){" + probe + "})(origin,doneCallback);",
  );
  const response = await new Promise<Record<string, unknown>>((resolve) => {
    run(
      chrome,
      services,
      { utils: { isESModuleLoaded: () => true } },
      "https://127.0.0.1:34421",
      resolve,
    );
  });
  return { response, calls, startupMode, request };
}

Deno.test("final probe checks three denials using an admissible loopback request", async () => {
  const { response, calls, startupMode, request } = await exercise();
  assertEquals(response.status, "passed");
  assertEquals(calls, ["production", "dev", "test"]);
  assertEquals(response.modes, calls);
  assertEquals(response.acquisitionDenials, 3);
  assertEquals(startupMode, "production");
  const urls: string[] = [];
  const downloader = new FeaturePackageDownloader({
    fetch(url) {
      urls.push(url);
      return Promise.reject(new Error("fixture"));
    },
    now: () => performance.now(),
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  await downloader.downloadTestDistributedPackage(
    request as Parameters<typeof downloader.downloadTestDistributedPackage>[0],
  ).catch(() => {});
  assertEquals(urls, [
    "https://127.0.0.1:34421/floorp-feature-packages/v1/hub-panel-menu/manifest.json",
  ]);
});

Deno.test("a missing build gate cannot pass on endpoint rejection or changed state", async () => {
  for (
    const fault of ["startup", "http", "read", "success", "other", "evaluation"]
  ) {
    const { response, calls, startupMode } = await exercise(fault);
    assertEquals(response.status, "failed", fault);
    assertEquals(startupMode, fault === "startup" ? "dev" : "production");
    if (["startup", "http"].includes(fault)) assertEquals(calls, []);
    assert(!JSON.stringify(response).includes("127.0.0.1"));
  }
});
