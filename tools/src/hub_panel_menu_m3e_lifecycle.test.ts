// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { HUB_PANEL_MENU_M3E_LIFECYCLE_SCRIPT } from "./hub_panel_menu_m3e_lifecycle_script.ts";
import {
  assertHubPanelMenuM3eLateDelivery,
  assertHubPanelMenuM3eReplacement,
  assertHubPanelMenuM3eSignedState,
  HubPanelMenuM3eLifecycleFailure,
  runHubPanelMenuM3eSignedLifecycle,
} from "./hub_panel_menu_m3e_lifecycle.ts";
import { bindHubPanelMenuM3eBrowserSandbox } from "./hub_panel_menu_m3e_observations.ts";
import { createHubPanelMenuM3eFixtureBundle } from "./hub_panel_menu_m3e_fixture.ts";
import type { MarionetteClient } from "./browser_connector.ts";
import type { M3dPackageHttpsFixture } from "./m3d_package_https_fixture.types.ts";
import { HUB_PANEL_MENU_FIXTURES } from "../../browser-features/modules/modules/feature-host/HubPanelMenuFixtures.sys.mts";

Deno.test("real command probe counts the HUB document load once across the default same-document route", async () => {
  const run = new Function(
    "getTaskState",
    "Services",
    "ChromeUtils",
    "Components",
    "waitFor",
    "delay",
    `const input = { kind: "lifecycle", action: "command" };
    const REGISTRY_URI = "registry"; const FEATURE_HOST_URI = "host";
    return (async () => { ${HUB_PANEL_MENU_M3E_LIFECYCLE_SCRIPT} })();`,
  );
  const home = "about:hub#/overview/home";
  for (
    const [mode, expected] of [
      ["default-route", true],
      ["no-fragment", true],
      ["wrong-route", false],
      ["error-document", false],
      ["unregistered-document", false],
      ["wrong-request", false],
      ["wrong-browser", false],
      ["same-document-only", false],
      ["duplicate-load", false],
      ["disabled-button", false],
      ["no-command", false],
      ["private-url", false],
      ["cleanup-failed", false],
    ] as const
  ) {
    const finalURI = mode === "no-fragment"
      ? "about:hub"
      : mode === "wrong-route"
      ? "about:hub#/other"
      : home;
    const tab = {
      linkedBrowser: {
        currentURI: { spec: finalURI },
        browsingContext: {
          currentWindowGlobal: {
            documentURI: {
              spec:
                mode === "error-document" || mode === "unregistered-document"
                  ? "about:neterror?e=malformedURI&u=private-marker"
                  : finalURI,
            },
          },
        },
        webProgress: { isLoadingDocument: false },
      },
    };
    let opened: (event: { target: typeof tab }) => void;
    let location: (
      target: object,
      progress: { isTopLevel: boolean },
      request: null,
      uri: { spec: string },
      flags: number,
    ) => void;
    const browser = {
      tabs: [tab],
      selectedTab: tab,
      tabContainer: {
        addEventListener(_type: string, callback: typeof opened) {
          opened = callback;
        },
        removeEventListener() {},
      },
      addTabsProgressListener(listener: { onLocationChange: typeof location }) {
        location = listener.onLocationChange;
      },
      removeTabsProgressListener() {
        if (mode === "cleanup-failed") throw new Error("private marker");
      },
      addTab(_url: string) {
        opened({ target: tab });
        const report = (url: string, flags: number, topLevel = true) =>
          location(
            mode === "wrong-browser" ? {} : tab.linkedBrowser,
            { isTopLevel: topLevel },
            null,
            { spec: url },
            flags,
          );
        report("about:hub", 0, false);
        if (mode !== "same-document-only") report("about:hub", 0);
        if (mode === "duplicate-load") report("about:hub", 0);
        if (mode !== "no-fragment") report(finalURI, 1);
        return tab;
      },
    };
    const focus = { activeWindow: null as object | null };
    const win = {
      gBrowser: browser,
      focus() {
        focus.activeWindow = win;
      },
      document: {
        getElementById(id: string) {
          if (id === "appMenu-floorp-hub-button") {
            return Object.assign(new EventTarget(), {
              disabled: mode === "disabled-button",
              click() {
                if (mode === "no-command") return;
                this.dispatchEvent(new Event("command"));
                browser.addTab(
                  mode === "private-url"
                    ? "https://private.invalid/path"
                    : mode === "wrong-request"
                    ? home
                    : "about:hub",
                );
              },
            } as { disabled: boolean; click(this: EventTarget): void });
          }
          return { state: "open" };
        },
      },
    };
    const execute = () =>
      run(
        () => ({ windows: { initial: win }, hosts: {}, closedHosts: {} }),
        {
          focus,
          io: { newURI: (spec: string) => ({ spec }) },
          wm: {
            getEnumerator() {
              let pending = true;
              return {
                hasMoreElements: () => pending,
                getNext() {
                  pending = false;
                  return win;
                },
              };
            },
          },
        },
        { importESModule: () => ({ getSharedAppMenuRegistry: () => ({}) }) },
        {
          classes: mode === "unregistered-document" ? {} : {
            "@mozilla.org/network/protocol/about;1?what=hub": {
              getService: () => ({
                getChromeURI: () => ({
                  scheme: "http",
                  host: "localhost",
                  port: 5183,
                }),
              }),
            },
          },
          interfaces: {
            nsIWebProgressListener: { LOCATION_CHANGE_SAME_DOCUMENT: 1 },
          },
        },
        (condition: () => boolean) => {
          if (!condition()) throw new Error("load missing");
        },
        () => {},
      );
    if (expected) {
      assertEquals(await execute(), {
        passed: true,
        tabOpens: 1,
        hubLoads: 1,
        addTabCalls: 1,
        selected: true,
        requestedURI: "about:hub",
        loadURI: "about:hub",
        currentURI: finalURI,
        documentURI: finalURI,
      });
    } else {
      const observed = await execute();
      assertEquals(observed.passed, false);
      const checkpoints = {
        "wrong-route": "wait-for-hub-load",
        "error-document": "wait-for-hub-load",
        "unregistered-document": "wait-for-hub-load",
        "same-document-only": "wait-for-hub-load",
        "wrong-request": "requested-tab",
        "wrong-browser": "top-level-load",
        "duplicate-load": "top-level-load",
        "disabled-button": "button-ready",
        "no-command": "wait-for-hub-load",
        "private-url": "requested-tab",
        "cleanup-failed": "probe-cleanup",
      };
      assertEquals(observed.checkpoint, checkpoints[mode]);
      if (mode === "cleanup-failed") {
        assertEquals(observed.cleanupFailed, true);
      } else {
        assertEquals(
          observed.commandEvents,
          mode === "disabled-button" || mode === "no-command" ? 0 : 1,
        );
        assertEquals(observed.commandRole, "initial");
      }
      if (mode === "private-url") {
        assertEquals(observed.requestedURI, "other");
        assertEquals(
          JSON.stringify(observed).includes("private.invalid"),
          false,
        );
      }
      if (mode === "error-document" || mode === "unregistered-document") {
        assertEquals(observed.documentURI, "about:neterror");
        assertEquals(observed.netErrorCode, "malformedURI");
        assertEquals(observed.aboutModule, {
          registered: mode === "error-document",
          destination: mode === "error-document"
            ? { scheme: "http", host: "localhost", port: 5183 }
            : null,
        });
        assertEquals(
          JSON.stringify(observed).includes("private-marker"),
          false,
        );
      }
    }
  }
});

Deno.test("signed enable retains its failing checkpoint and completed observations in the case error", async () => {
  const bundle = await createHubPanelMenuM3eFixtureBundle({
    hostSchema: 2,
    hostBuildId: "m0-schema-2",
    runtimeBuildId: "20261112140843",
    capabilities: ["app-menu"],
  });
  const testId = crypto.randomUUID();
  for (
    const [checkpoint, responses] of [
      ["before-enable-snapshot", [null]],
      ["enable-operation", [{ diagnostics: { revision: 2 } }, null]],
      ["enable-outcome", [{ diagnostics: { revision: 2 } }, {
        request: {},
        status: "failed",
      }]],
    ] as const
  ) {
    let index = 0;
    const client = {
      sendWithTimeout() {
        return Promise.resolve({ value: responses[index++] });
      },
    } as unknown as MarionetteClient;
    bindHubPanelMenuM3eBrowserSandbox(client, testId, "C");
    const failure = await assertRejects(
      () =>
        runHubPanelMenuM3eSignedLifecycle({
          client,
          testId,
          bundle,
          fixture: {} as M3dPackageHttpsFixture,
          inputDiagnosticsPath: "",
          label: "Floorp Hub",
          v1DownloadedBase64: "",
          async runCase(id, run) {
            if (id === "enabled-command-opens-hub") await run();
          },
        }),
      HubPanelMenuM3eLifecycleFailure,
    );
    assertEquals(failure.evidence.checkpoint, checkpoint);
    if (checkpoint !== "before-enable-snapshot") {
      assertEquals(failure.evidence.expectedRevision, 2);
      assertEquals(JSON.parse(String(failure.evidence.before)), responses[0]);
    }
    if (checkpoint === "enable-outcome") {
      assertEquals(JSON.parse(String(failure.evidence.outcome)), responses[1]);
      assertEquals(
        failure.evidence.assertion,
        "M3e lifecycle terminal outcome differs",
      );
    }
  }
});

Deno.test("late-window evidence requires rendered active-v2 delivery and rejects any v1 delivery", () => {
  const owner = {
    featureId: "hub-panel-menu",
    hostEpoch: "epoch",
    generation: 2,
  };
  const entry = { role: "late", owner, acknowledgement: "rendered" };
  const value = { registryOwner: owner, lateDeliveries: [entry] };
  assertHubPanelMenuM3eLateDelivery(value);
  for (
    const lateDeliveries of [[], [{ ...entry, acknowledgement: "deferred" }], [{
      ...entry,
      owner: { ...owner, generation: 1 },
    }], [entry, { ...entry, owner: { ...owner, hostEpoch: "old" } }]]
  ) {
    assertThrows(() =>
      assertHubPanelMenuM3eLateDelivery({ ...value, lateDeliveries })
    );
  }
});

Deno.test("signed lifecycle oracle rejects wrong identity, journal, high-water, UI and private ownership", () => {
  const pkg = {
    version: "hub-menu-v1",
    releaseSequence: 1,
    packageSha256: "a".repeat(64),
    byteLength: 0,
    bytes: new Uint8Array(),
  };
  const metadata = {
    version: pkg.version,
    packageSha256: pkg.packageSha256,
    sourceSha256: HUB_PANEL_MENU_FIXTURES["hub-menu-v1"].digest,
    releaseSequence: 1,
  };
  const state = {
    canonicalRootExists: false,
    registryOwner: {
      featureId: "hub-panel-menu",
      hostEpoch: "host",
      generation: 1,
      leaseId: "lease-1",
    },
    diagnostics: {
      blocked: false,
      blockCategory: null,
      desiredEnabled: true,
      selectedHealth: "verified",
      revision: 6,
      selectedPackageSha256: pkg.packageSha256,
      selected: metadata,
    },
    registry: {
      connections: 2,
      staged: true,
      published: true,
      enabled: true,
      pendingAcknowledgements: 0,
    },
    journal: {
      schemaVersion: 1,
      featureId: "hub-panel-menu",
      packages: [metadata],
      highWater: { releaseSequence: 1, packageSha256: pkg.packageSha256 },
      lifecycle: {
        schemaVersion: 2,
        featureId: "hub-panel-menu",
        blockedReason: null,
        pending: null,
        desiredEnabled: true,
        selectedHealth: "verified",
        stateRevision: 6,
        selectedVersion: pkg.packageSha256,
        selectedDigest: pkg.packageSha256,
        selectedHealthBuild: { hostBuildId: "m0-schema-2" },
      },
    },
    metadata: [metadata],
    ui: [false, false, true].map((privateWindow, index) => ({
      role: String(index),
      private: privateWindow,
      nodeId: index + 1,
      count: 1,
      enabled: true,
      label: "Floorp Hub",
      afterSettings: true,
      privateNodeUnchanged: true,
    })),
  };
  const expected = {
    selected: pkg,
    highWater: pkg,
    enabled: true,
    health: "verified" as const,
    normalWindows: 2,
    label: "Floorp Hub",
  };
  assertHubPanelMenuM3eSignedState(state, expected);
  const absentUi = state.ui.map((item) =>
    item.private ? item : {
      ...item,
      count: 0,
      nodeId: null,
      enabled: null,
      label: null,
      afterSettings: false,
    }
  );
  const inactiveRegistry = {
    ...state.registry,
    staged: false,
    published: false,
    enabled: false,
  };
  const closed = {
    ...state,
    registryOwner: null,
    registry: inactiveRegistry,
    ui: absentUi,
  };
  assertHubPanelMenuM3eSignedState(closed, { ...expected, closed: true });
  const disabled = {
    ...closed,
    diagnostics: { ...state.diagnostics, desiredEnabled: false },
    journal: {
      ...state.journal,
      lifecycle: { ...state.journal.lifecycle, desiredEnabled: false },
    },
  };
  assertHubPanelMenuM3eSignedState(disabled, { ...expected, enabled: false });
  assertThrows(() =>
    assertHubPanelMenuM3eSignedState({ ...disabled, ui: state.ui }, {
      ...expected,
      enabled: false,
    })
  );
  const staged = {
    ...disabled,
    diagnostics: {
      ...disabled.diagnostics,
      selected: null,
      selectedPackageSha256: null,
      selectedHealth: "unverified",
    },
    journal: {
      ...disabled.journal,
      highWater: null,
      packages: [],
      lifecycle: {
        ...disabled.journal.lifecycle,
        selectedVersion: null,
        selectedDigest: null,
        selectedHealth: "unverified",
        selectedHealthBuild: null,
      },
    },
  };
  assertHubPanelMenuM3eSignedState(staged, {
    ...expected,
    selected: null,
    highWater: null,
    health: "unverified",
    enabled: false,
  });
  for (
    const mutate of [
      (value: typeof state) => {
        value.journal.highWater.releaseSequence = 0;
      },
      (value: typeof state) => {
        value.journal.lifecycle.selectedDigest = "b".repeat(64);
      },
      (value: typeof state) => {
        value.diagnostics.revision++;
      },
      (value: typeof state) => {
        value.ui[0].count = 2;
      },
      (value: typeof state) => {
        value.ui[2].privateNodeUnchanged = false;
      },
      (value: typeof state) => {
        value.metadata[0].sourceSha256 = "bad";
      },
    ]
  ) {
    const changed = structuredClone(state);
    mutate(changed);
    assertThrows(() => assertHubPanelMenuM3eSignedState(changed, expected));
  }
  for (
    const malformed of [null, {}, { ...state, ui: [] }, {
      ...state,
      journal: null,
    }]
  ) assertThrows(() => assertHubPanelMenuM3eSignedState(malformed, expected));
  const next = structuredClone(state);
  next.registryOwner.generation++;
  next.registryOwner.leaseId = "lease-2";
  next.ui[0].nodeId += 10;
  next.ui[1].nodeId += 10;
  assertHubPanelMenuM3eReplacement(state, next);
  assertThrows(() => assertHubPanelMenuM3eReplacement(state, state));
  next.ui[2].nodeId++;
  assertThrows(() => assertHubPanelMenuM3eReplacement(state, next));
});

Deno.test("generated closed-facade rejection preserves finite actual code and fails on success or wrong errors", async () => {
  const run = (host: unknown) =>
    new Function(
      "input",
      "getTaskState",
      "ChromeUtils",
      `const REGISTRY_URI = "registry"; const FEATURE_HOST_URI = "host"; return (async () => { ${HUB_PANEL_MENU_M3E_LIFECYCLE_SCRIPT} })();`,
    )(
      {
        kind: "lifecycle",
        action: "reject-operation",
        operation: "stage",
        packageBase64: "",
        expectedCode: "operation-failed",
      },
      () => ({ hosts: {}, closedHosts: { "hub-panel-menu": host } }),
      { importESModule: () => ({ getSharedAppMenuRegistry: () => ({}) }) },
    );
  const rejected = {
    stage: () =>
      Promise.reject(
        Object.assign(new Error("private marker"), {
          code: "operation-failed",
        }),
      ),
  };
  assertEquals(await run(rejected), {
    rejected: true,
    code: "operation-failed",
  });
  await assertRejects(() => run({ stage: () => Promise.resolve() }));
  await assertRejects(() =>
    run({ stage: () => Promise.reject(new Error("private marker")) })
  );
});

Deno.test("generated generation observer delegates exact arguments/result and restores the registry method", async () => {
  const task: Record<string, unknown> = { hosts: {}, closedHosts: {} };
  const lease = {
    owner: { featureId: "hub-panel-menu", hostEpoch: "host", generation: 1 },
    id: "lease",
  };
  const argumentsSeen: unknown[][] = [];
  const registry = {
    beginGeneration: (...args: unknown[]) => {
      argumentsSeen.push(args);
      return lease;
    },
  };
  const original = registry.beginGeneration;
  const result = await new Function(
    "input",
    "getTaskState",
    "ChromeUtils",
    `const REGISTRY_URI = "registry"; const FEATURE_HOST_URI = "host"; return (async () => { ${HUB_PANEL_MENU_M3E_LIFECYCLE_SCRIPT} })();`,
  )(
    { kind: "lifecycle", action: "observe-generations" },
    () => task,
    { importESModule: () => ({ getSharedAppMenuRegistry: () => registry }) },
  );
  assertEquals(result, { observing: true });
  const callback = () => {};
  assertEquals(registry.beginGeneration(lease.owner, callback) === lease, true);
  assertEquals(argumentsSeen, [[lease.owner, callback]]);
  assertEquals(task.registryOwners, [{ ...lease.owner, leaseId: "lease" }]);
  (task.registryObserver as { restore: () => void }).restore();
  assertEquals(registry.beginGeneration === original, true);
});
