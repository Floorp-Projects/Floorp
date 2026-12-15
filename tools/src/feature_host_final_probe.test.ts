// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertRejects } from "@std/assert";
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

// Exercise the shared Marionette function, including its real denial loop.
// Simulate a write that only becomes visible after TabOpen and the flush.
async function identityGate(fault = "") {
  const modes: string[] = [], opened: string[] = [], checks: string[] = [];
  let mode = "production", ready = false, flushed = false;
  const key = "floorp-core-tab-id";
  const document = { querySelector: () => null };
  const tabContainer = new EventTarget();
  const makeTab = (spec: string) => ({
    isConnected: true,
    ownerDocument: document,
    userContextId: 0,
    hasAttribute: () => false,
    linkedBrowser: {
      currentURI: { spec },
      frameLoader: {},
      webProgress: { isLoadingDocument: false },
      hasAttribute: () => false,
    },
  });
  const tabs = [makeTab("about:blank")];
  const win = {
    document,
    delayedStartupPromise: Promise.resolve(),
    AbortController,
    gBrowser: {
      tabs,
      tabContainer,
      addTrustedTab(spec: string) {
        flushed = false;
        const tab = makeTab(spec);
        tabs.push(tab);
        opened.push(mode);
        const event = new Event("TabOpen");
        Object.defineProperty(event, "target", { value: tab });
        if (fault !== "event") tabContainer.dispatchEvent(event);
        return tab;
      },
      removeTab(tab: typeof tabs[number]) {
        assertEquals(tabs.pop(), tab);
      },
    },
    SessionStore: {
      promiseInitialized: Promise.resolve(),
      promiseAllWindowsRestored: Promise.resolve(),
      getInternalObjectState: () =>
        fault === "empty" ? { [key]: "" } : undefined,
      getCustomTabValue: () =>
        fault === "live" && flushed && mode === "dev" ? "unexpected" : "",
      getTabState: (tab: typeof tabs[number]) =>
        JSON.stringify({
          entries: [{ url: tab.linkedBrowser.currentURI.spec }],
          index: 1,
          extData: fault === "serialized" && flushed && mode === "test"
            ? { [key]: "" }
            : {},
        }),
    },
  };
  const ids = ["hub-panel-menu"];
  const deny = (message: string) => () => {
    throw new Error(message);
  };
  const host: Record<string, unknown> = {
    openHubPanelMenu: deny("M0 host is dev/test opt-in only"),
  };
  const modules: Record<string, unknown> = {
    FeatureHost: { M0FeatureHost: host, m0IsolatedPolicyForTests: () => null },
    BrowserGlue: {
      featureRecovery: {
        blocked: false,
        snapshot: () => ids.map((id) => ({ id, status: "disabled" })),
      },
    },
    HubPanelMenuFixtures: {
      HUB_PANEL_MENU_DEFINITION: {
        featureId: ids[0],
        fixtures: { "hub-menu-v1": { digest: "test" } },
      },
    },
    HubPanelMenuBootstrap: { usesExperimentalHubPanelMenu: () => false },
    AppMenuRegistry: {
      getSharedAppMenuRegistry: () => ({ diagnosticsForTests: {} }),
    },
    WindowPolicyProcess: {
      WindowPolicyProcess: class {
        activate = deny("Window policy process unavailable in this build");
        deactivate() {}
      },
    },
    WorkspaceTabSession: {
      admitWorkspaceTabs: deny("Workspaces tab session unavailable"),
    },
    TabSession: {
      configureTabVisibilityForTests: deny("UNAVAILABLE"),
      trackTabRestore: () => {
        ready = fault !== "restore";
      },
      isTabRestoreReady: () => ready,
    },
    WindowIdentity: { isEligibleFeatureWindow: () => true },
    TabSessionIdentity: {
      installTabSessionIdentityTrial() {
        assert(ready);
        modes.push(mode);
      },
    },
    TabStateFlusher: {
      TabStateFlusher: {
        flush: () => {
          flushed = true;
        },
      },
    },
  };
  for (
    const [name, id] of [
      ["FindbarPlacement", "findbar-placement"],
      ["BackButtonVisibility", "back-button-visibility"],
      ["ForwardButtonVisibility", "forward-button-visibility"],
      ["MultirowNewtabPlacement", "multirow-newtab-placement"],
      ["TabStripWheelGuard", "tab-strip-wheel-guard"],
    ]
  ) {
    ids.push(id);
    host["open" + name] = deny(
      id.replaceAll("-", " ") + " requires dev/test opt-in",
    );
    const prefix = id.replace("-placement", "").replaceAll("-", "_")
      .toUpperCase();
    modules[name] = {
      [
        (name === "FindbarPlacement" ? "FINDBAR_PLACEMENT" : prefix) +
        "_DEFINITION"
      ]: { featureId: id, fixtures: { v1: { digest: "test" } } },
      ["observe" + name]: (_win: unknown, callback: (v: null) => void) => {
        callback(null);
        return () => {};
      },
      ["usesHosted" + name]: () => false,
    };
  }
  const run = new Function(
    "context",
    "return (" + checkBuiltinGates.toString() + ")(context);",
  );
  try {
    await run({
      production: true,
      win,
      root: "resource://noraneko/modules/feature-host/",
      ChromeUtils: {
        getAllDOMProcesses: () => [],
        importESModule: (url: string) =>
          modules[url.split("/").at(-1)!.split(".")[0]],
      },
      Components: {
        utils: {
          isESModuleLoaded: (url: string) =>
            fault === "startup" && url.endsWith("TabSessionIdentity.sys.mjs"),
        },
      },
      Services: {
        prefs: {
          getStringPref: () => mode,
          setStringPref: (_: string, v: string) => {
            mode = v;
          },
          getBoolPref: (name: string) =>
            name !== "nora.dev.tab_session_identity" || fault !== "off",
          prefHasUserValue: (name: string) =>
            name === "nora.dev.tab_session_identity" && fault !== "default",
        },
        obs: { addObserver() {}, removeObserver() {} },
        tm: { dispatchToMainThread: queueMicrotask },
        wm: {
          getEnumerator: () => {
            const pending = [win];
            return {
              hasMoreElements: () => !!pending.length,
              getNext: () => pending.shift(),
            };
          },
        },
      },
      IOUtils: { exists: () => false },
      PathUtils: { join: () => "" },
      m0PayloadEvaluationsForTests: () => 0,
      check(value: unknown, label: string) {
        assert(value, label);
        checks.push(label);
      },
      wait(label: string, ready: () => unknown) {
        assert(ready(), label);
      },
    });
    return { modes, opened, checks };
  } finally {
    assertEquals(tabs.length, 1);
    assertEquals(mode, "production");
  }
}

Deno.test("each denied mode exercises identity installation and an ordinary tab", async () => {
  const { modes, opened, checks } = await identityGate();
  assertEquals(modes, ["production", "dev", "test"]);
  assertEquals(opened, modes);
  for (const mode of modes) {
    assert(
      checks.includes(
        "no Core tab identity after TabOpen and flush for " + mode,
      ),
    );
  }
});

Deno.test("missing prerequisites or a Core tab key cannot satisfy identity denial", async () => {
  for (
    const fault of [
      "startup",
      "default",
      "off",
      "restore",
      "event",
      "empty",
      "live",
      "serialized",
    ]
  ) {
    await assertRejects(() => identityGate(fault), Error, "identity");
  }
});

Deno.test("development probe preserves failed automatic startup before a direct open", async () => {
  const invoke = new Function(
    "context",
    "return (" + checkBuiltinGates.toString() + ")(context)",
  );
  const ids = ["findbar-placement", "back-button-visibility"];
  let opens = 0, releases = 0;
  const open = () => {
    opens++;
    throw new Error("unexpected retry");
  };
  const observe = () => () => releases++;
  const definition = { fixtures: { v1: { digest: "fixture" } } };
  const api = {
    M0FeatureHost: {
      openFindbarPlacement: open,
      openBackButtonVisibility: open,
    },
    featureRecovery: {
      snapshot: () => ids.map((id) => ({ id, status: "failed" })),
      diagnostics: () => ({
        features: ids.map((id) => ({ id, reason: "startup_deadline" })),
      }),
    },
    FINDBAR_PLACEMENT_DEFINITION: definition,
    BACK_BUTTON_VISIBILITY_DEFINITION: definition,
    observeFindbarPlacement: observe,
    observeBackButtonVisibility: observe,
  };
  await assertRejects(
    () =>
      invoke({
        production: false,
        root: "fixture/",
        check: assert,
        wait: (_label: string, ready: () => boolean) => assert(ready()),
        ChromeUtils: { importESModule: () => api },
        Services: {
          prefs: {
            getBoolPref: () => true,
            getStringPref: () => "dev",
            setStringPref() {},
          },
          obs: { addObserver() {}, removeObserver() {} },
        },
      }),
    Error,
    "status failed (startup_deadline)",
  );
  assertEquals(opens, 0);
  assertEquals(releases, 2);
});
