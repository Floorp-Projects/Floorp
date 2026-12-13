// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertThrows } from "@std/assert";
import { hubLifecycleScript } from "./feature_host_hub_lifecycle_acceptance.ts";

function exercise(index: number, fault = "") {
  const result = Promise.withResolvers<{
    error?: string;
    cases: number;
    suite: string;
  }>();
  const win = {
    gBrowserInit: { delayedStartupFinished: true },
    SessionStore: {},
  };
  const services = {
    appinfo: { processID: 42, version: "test" },
    dirsvc: { get: () => ({ path: "synthetic" }) },
    prefs: {
      getStringPref: () => fault === "mode" ? "test-packaged" : "test",
      getBoolPref: () => fault === "http",
    },
    wm: { getMostRecentWindow: () => win },
    io: { newURI: (uri: string) => uri },
  };
  const about = {
    getChromeURI: () => ({
      spec: fault === "unmounted"
        ? "http://localhost/"
        : "chrome://noraneko-settings/content/index.html",
    }),
  };
  const progress: Record<string, unknown> = {};
  const components = {
    interfaces: {},
    classes: {
      "@mozilla.org/network/protocol/about;1?what=hub": {
        getService: () => about,
      },
    },
    utils: {
      isESModuleLoaded: () => fault !== "late",
      getGlobalForObject: () => progress,
    },
  };
  const registry = {
    captureW0: () => fault === "dirty" ? [{}] : [],
    diagnosticsForTests: {
      clients: 0,
      claims: 0,
      leases: 0,
      publishedEntries: 0,
      stagedEntries: 0,
      pendingAcknowledgements: 0,
      pendingTimers: 0,
    },
  };
  const calls: string[] = [];
  const chromeUtils = {
    importESModule(uri: string) {
      if (uri.endsWith(".test.mjs")) {
        calls.push(uri);
        return {
          runAllTests() {
            const total = fault === "empty" ? 0 : index === 0 ? 18 : 1;
            progress.__NORA_TEST_PROGRESS__ = {
              moduleName: uri.split("/").at(-1)?.replace(".mjs", ".mts"),
              status: "done",
              index: total,
              total,
            };
            if (fault === "throw") throw new Error("fixture assertion");
            if (fault === "leak") registry.diagnosticsForTests.clients++;
            return Promise.resolve(fault === "false" ? false : undefined);
          },
        };
      }
      return {
        NoranekoConstants: { buildID2: fault === "build" ? "stale" : "now" },
        featureRecovery: {
          blocked: fault === "blocked",
          snapshot: () => Array(6).fill({ status: "disabled" }),
        },
        FEATURE_HOST_TEST_BUILD: fault !== "production",
        isEligibleFeatureWindow: () => fault !== "private",
        getFeatureWindowIdentity: () => "window",
        HubPageDiscoveryService: {
          sharedRegistryForTests: () => registry,
          usesConfiguredDiscoveryForTests: () => true,
        },
      };
    },
  };
  const driver = new Function(
    "Services",
    "Components",
    "ChromeUtils",
    "return function() {" + hubLifecycleScript(index) + "}",
  )(services, components, chromeUtils);
  driver({ pid: 42, profile: "synthetic", buildID2: "now" }, result.resolve);
  return { calls, observed: result.promise };
}

Deno.test("HUB driver executes only the two complete colocated suites", async () => {
  for (
    const [index, name] of [
      "M0HubLifecycle",
      "test/M1HubWindowAdmissionAcceptance",
    ].entries()
  ) {
    const { calls, observed } = exercise(index);
    const result = await observed;
    assert(!result.error, result.error);
    assertEquals(result.cases, index === 0 ? 18 : 1);
    assertEquals(result.suite, name);
    assertEquals(calls, [
      "resource://noraneko/modules/feature-host/" + name + ".test.mjs",
    ]);
  }
  for (const index of [2, -1, 0.5, NaN]) {
    assertThrows(() => hubLifecycleScript(index));
  }
});

Deno.test("wrong build, profile mode, loader, initial window or HUB baseline reject before suite import", async () => {
  for (
    const fault of [
      "mode",
      "production",
      "http",
      "late",
      "build",
      "private",
      "blocked",
      "unmounted",
      "dirty",
    ]
  ) {
    const { calls, observed } = exercise(1, fault);
    assert((await observed).error, fault);
    assertEquals(calls, [], fault);
  }
});

Deno.test("the harness done marker cannot hide a failure, empty run or resource leak", async () => {
  for (const fault of ["throw", "false", "empty", "leak"]) {
    const result = await exercise(0, fault).observed;
    assert(result.error, fault);
    if (fault === "throw") assert(result.error.includes("fixture assertion"));
  }
});
