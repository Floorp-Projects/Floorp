// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";

let boot = 0;
const identityPref = "nora.dev.tab_session_identity";
const modePref = "nora.startup.mode";
const httpPref = "nora.dev.allow_http_loader";

type ActorTable = Record<string, {
  matches?: string[];
  remoteTypes?: string[];
  safeForUntrustedWebProcess?: boolean;
}>;

// Load the actual Core entry with a fresh module graph per simulated startup.
// Only the Gecko services and hosted modules are substituted.
async function startup(options: {
  blocked?: boolean;
  safe?: boolean;
  missing?: boolean;
  writeFailure?: boolean;
  cleanupFailure?: boolean;
  actorsFail?: boolean;
  menuFail?: boolean;
  httpAllowed?: boolean;
  readFailure?: typeof modePref | typeof httpPref;
  identity?: {
    build?: string;
    mode?: string;
    user: unknown;
    value: unknown;
    fault?: "restore" | "presence" | "value" | "import" | "install";
  };
  disabling?: Promise<{ status: string }>;
  shuttingDown?: Promise<{ errors: string[]; timedOut: boolean }>;
} = {}) {
  const events: string[] = [];
  let registered: ActorTable = {};
  const trial = options.identity;
  let blocked = !!options.blocked;
  let active = true;
  const root = "../../browser-features/modules/modules/";
  const load = (name: string) =>
    import(
      new URL(root + name + ".sys.mts?boot=" + ++boot, import.meta.url).href
    );
  const globals = ["ChromeUtils", "Services"].map((name) =>
    [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  Object.defineProperty(globalThis, "Services", {
    configurable: true,
    value: {
      appinfo: { inSafeMode: !!options.safe },
      prefs: {
        getStringPref(key: string) {
          if (key === options.readFailure) throw new Error("private detail");
          return trial?.mode ?? "test";
        },
        getBoolPref(key: string, fallback?: boolean) {
          if (key === options.readFailure) throw new Error("private detail");
          if (key === httpPref) return options.httpAllowed ?? false;
          if (key === identityPref) {
            events.push(
              fallback === false ? "identity-value" : "unexpected fallback",
            );
            if (trial?.fault === "value") throw new Error("private detail");
            return trial?.value;
          }
          return key === "nora.featureHost.disableOnStartup" && blocked;
        },
        setBoolPref: (key: string, value: boolean) => {
          assertEquals(key, "nora.featureHost.disableOnStartup");
          blocked = value;
        },
        prefHasUserValue(key: string) {
          if (key !== identityPref) return options.blocked !== undefined;
          events.push("identity-presence");
          if (trial?.fault === "presence") throw new Error("private detail");
          return trial?.user;
        },
        clearUserPref: () => {
          blocked = false;
        },
        savePrefFile: () => {
          if (options.writeFailure) throw new Error("disk full");
        },
      },
      uuid: { generateUUID: () => "{123}" },
    },
  });
  try {
    const recovery = await load("FeatureRecovery");
    Object.defineProperty(globalThis, "ChromeUtils", {
      configurable: true,
      value: {
        importESModule(uri: string) {
          if (uri === "resource://gre/modules/ActorManagerParent.sys.mjs") {
            return {
              ActorManagerParent: {
                addJSWindowActors(actors: ActorTable) {
                  assert("NRSettings" in actors);
                  registered = actors;
                  events.push("actors");
                  if (options.actorsFail) throw new Error("Core failure");
                },
              },
            };
          }
          if (uri === "resource://noraneko/modules/FeatureRecovery.sys.mjs") {
            return recovery;
          }
          if (
            uri === "resource://noraneko/modules/FeatureRecoveryMenu.sys.mjs"
          ) {
            if (options.menuFail) throw new Error("unavailable menu");
            return { installFeatureRecoveryMenu: () => events.push("menu") };
          }
          const name = uri.split("/").at(-1)!.split(".")[0];
          events.push(name);
          if (options.missing) throw new Error("missing optional module");
          switch (name) {
            case "TabSession":
              if (!trial) throw new Error("missing tracker");
              return {
                installTabRestoreTracking() {
                  events.push("restore");
                  if (trial.fault === "restore") {
                    throw new Error("private detail");
                  }
                },
              };
            case "TabSessionIdentity":
              if (
                uri !==
                  "resource://noraneko/modules/feature-host/TabSessionIdentity.sys.mjs"
              ) {
                throw new Error("unexpected identity module");
              }
              if (trial?.fault === "import") throw new Error("private detail");
              return {
                installTabSessionIdentityTrial() {
                  events.push("identity-install");
                  if (trial?.fault === "install") {
                    throw new Error("private detail");
                  }
                },
              };
            case "HubPageDiscovery":
              throw new Error("missing discovery");
            case "HubPanelMenuBootstrap":
              return {
                initializeHubPanelMenuFeature() {
                  throw new Error("sync");
                },
              };
            case "FeatureHost":
              return {
                M0FeatureHost: {
                  openFindbarPlacement: () => new Promise(() => {}),
                  openMultirowNewtabPlacement: () =>
                    Promise.reject(new Error("private detail")),
                  openForwardButtonVisibility() {
                    throw new Error("sync");
                  },
                  openBackButtonVisibility: () =>
                    Promise.resolve({
                      get recoveryStatus() {
                        if (!active && options.cleanupFailure) {
                          return "quarantined";
                        }
                        return active ? "active" : "disabled";
                      },
                      get diagnostics() {
                        return { stateRevision: 17 };
                      },
                      disable(_id: string, revision: number) {
                        assertEquals(revision, 17);
                        events.push("disable");
                        if (options.disabling) return options.disabling;
                        if (options.writeFailure) {
                          return Promise.resolve({ status: "storage_failed" });
                        }
                        active = false;
                        if (options.cleanupFailure) {
                          return Promise.resolve({
                            status: "failed_quarantined",
                          });
                        }
                        return Promise.resolve({ status: "succeeded" });
                      },
                      shutdown() {
                        events.push("shutdown");
                        if (options.shuttingDown) return options.shuttingDown;
                        return Promise.resolve({ errors: [], timedOut: false });
                      },
                    }),
                  openTabStripWheelGuard() {
                    throw new Error("disabled feature started");
                  },
                },
              };
            case "FindbarPlacement":
              return { findbarPlacementExperimentEnabled: () => true };
            case "MultirowNewtabPlacement":
              return { multirowNewtabPlacementExperimentEnabled: () => true };
            case "ForwardButtonVisibility":
              return { forwardButtonVisibilityExperimentEnabled: () => true };
            case "BackButtonVisibility":
              return { backButtonVisibilityExperimentEnabled: () => true };
            case "TabStripWheelGuard":
              return { tabStripWheelGuardExperimentEnabled: () => false };
            default:
              throw new Error("unexpected module");
          }
        },
      },
    });
    // Supply the same compile-time build constant as the module bundler.
    const source = await Deno.readTextFile(
      new URL(root + "BrowserGlue.sys.mts", import.meta.url),
    );
    const glue = await import(
      "data:application/typescript," +
        encodeURIComponent(
          source.replaceAll(
            "import.meta.env.MODE",
            JSON.stringify(trial?.build ?? "test"),
          ),
        ) +
        "#boot=" + ++boot
    );
    return { events, registered, recovery: glue.featureRecovery, close };
  } catch (error) {
    close();
    throw error;
  }
  function close() {
    for (const [name, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

function checkDevelopmentActors(actors: ActorTable, allowed: boolean) {
  const settings = actors.NRSettings;
  assertEquals(settings.matches, [
    ...(allowed ? ["*://localhost/*", "*://127.0.0.1/*"] : []),
    "chrome://noraneko-settings/*",
    "about:hub*",
  ]);
  assertEquals(settings.safeForUntrustedWebProcess, allowed ? true : undefined);
  assertEquals(
    settings.remoteTypes,
    allowed
      ? [
        "web",
        "webIsolated",
        "webCOOP+COEP",
        "file",
        "privilegedabout",
        "parent",
      ]
      : undefined,
  );
  if (!allowed) {
    for (const actor of Object.values(actors)) {
      assert(
        !actor.matches?.some((pattern) =>
          pattern.includes("localhost") || pattern.includes("127.0.0.1")
        ),
      );
    }
  }
}

for (const readFailure of [modePref, httpPref] as const) {
  for (const blocked of [false, true]) {
    Deno.test(`Core survives unreadable ${readFailure} (blocked=${blocked})`, async () => {
      const { events, registered, recovery, close } = await startup({
        blocked,
        readFailure,
        httpAllowed: true,
        identity: { user: true, value: true },
      });
      try {
        checkDevelopmentActors(registered, false);
        const trial = readFailure !== modePref;
        const core = trial ? ["actors", "menu"] : ["actors"];
        assertEquals(events.slice(0, core.length), core);
        assertEquals(events.includes("menu"), trial);
        assertEquals(events.includes("restore"), trial && !blocked);
        assertEquals(events.includes("identity-install"), trial && !blocked);
        if (blocked) assertEquals(events, core);
        assertEquals(recovery.snapshot().length, 6);
        assertEquals(recovery.blocked, blocked);
        recovery.setBlockedOnStartup(!blocked);
        assertEquals(recovery.blockedOnStartup, !blocked);
        assertEquals(recovery.blocked, blocked);
      } finally {
        close();
      }
    });
  }
}

Deno.test("development actors still require a known trial mode and explicit HTTP opt-in", async () => {
  for (const mode of ["dev", "test", "production", ""]) {
    for (const httpAllowed of [false, true]) {
      const { registered, close } = await startup({
        blocked: true,
        httpAllowed,
        identity: { mode, user: false, value: false },
      });
      try {
        checkDevelopmentActors(
          registered,
          httpAllowed && (mode === "dev" || mode === "test"),
        );
      } finally {
        close();
      }
    }
  }
});

Deno.test("Core registers actors and recovery before optional imports and never needs a hosted module", async () => {
  const { events, recovery, close } = await startup({ missing: true });
  try {
    assertEquals(events.slice(0, 2), ["actors", "menu"]);
    assert(events.includes("TabSession"));
    assert(events.includes("HubPageDiscovery"));
    assertEquals(
      recovery.snapshot().filter((s: { status: string }) =>
        s.status === "failed"
      ).length,
      6,
    );
  } finally {
    close();
  }
  await assertRejects(
    () => startup({ actorsFail: true }),
    Error,
    "Core failure",
  );
});

Deno.test("sync failure, rejected startup and pending startup do not block peers or Core disable", async () => {
  const { recovery, events, close } = await startup();
  try {
    const states = Object.fromEntries(
      recovery.snapshot().map((
        { id, status }: { id: string; status: string },
      ) => [id, status]),
    );
    assertEquals(states, {
      "hub-panel-menu": "failed",
      "findbar-placement": "starting",
      "multirow-newtab-placement": "failed",
      "forward-button-visibility": "failed",
      "back-button-visibility": "active",
      "tab-strip-wheel-guard": "disabled",
    });
    assert(!JSON.stringify(recovery.snapshot()).includes("private detail"));
    await recovery.disable("back-button-visibility");
    assertEquals(events.filter((e) => e === "disable").length, 1);
    assertEquals(
      recovery.snapshot().find((s: { id: string }) =>
        s.id === "back-button-visibility"
      ).status,
      "disabled",
    );
    await assertRejects(() => recovery.disable("unknown"));
  } finally {
    close();
  }
});

for (const failAt of ["all", "hub-panel-menu", "multirow-newtab-placement"]) {
  Deno.test(`optional startup diagnostics cannot block recovery (${failAt})`, async () => {
    const reports: unknown[][] = [];
    const error = console.error;
    try {
      console.error = (...args: unknown[]) => {
        reports.push(args);
        if (failAt === "all" || args[1] === failAt) {
          throw new Error("console unavailable");
        }
      };
      const { recovery, events, close } = await startup({ menuFail: true });
      try {
        assertEquals(events[0], "actors");
        assertEquals(recovery.snapshot().length, 6);
        for (const name of ["hub-panel-menu", "multirow-newtab-placement"]) {
          assertEquals(
            recovery.snapshot().find((row: { id: string }) => row.id === name)
              .status,
            "failed",
          );
          assert(reports.some((args) => args[1] === name));
        }
        for (
          const item of [
            "recovery menu",
            "tab restore tracking",
            "HUB discovery",
          ]
        ) {
          assert(
            reports.some(([line]) =>
              line === `[FeatureHost] ${item} unavailable`
            ),
          );
        }
        assert(reports.flat().every((value) => typeof value === "string"));
        assert(!JSON.stringify(reports).includes("private detail"));
        const status = () =>
          recovery.snapshot().find((row: { id: string }) =>
            row.id === "back-button-visibility"
          ).status;
        assertEquals(status(), "active");
        await recovery.disable("back-button-visibility");
        assertEquals(status(), "disabled");
        assertEquals(events.filter((e) => e === "disable").length, 1);
      } finally {
        close();
      }
      await assertRejects(
        () => startup({ actorsFail: true }),
        Error,
        "Core failure",
      );
    } finally {
      console.error = error;
    }
  });
}

Deno.test("recovery startup bypasses all optional imports and freezes the boot decision", async () => {
  for (const options of [{ blocked: true }, { safe: true }]) {
    const { events, recovery, close } = await startup(options);
    try {
      assertEquals(events, ["actors", "menu"]);
      assertEquals(recovery.blocked, true);
      recovery.setBlockedOnStartup(false);
      assertEquals(recovery.blocked, true);
      assertEquals(recovery.blockedOnStartup, false);
    } finally {
      close();
    }
  }
});

const optedIn = { user: true, value: true };

Deno.test("explicit identity opt-in starts once after restore tracking in dev and test", async () => {
  for (const build of ["dev", "test"]) {
    for (const mode of ["dev", "test"]) {
      const { events, close } = await startup({
        identity: { ...optedIn, build, mode },
      });
      try {
        assertEquals(events.slice(0, 2), ["actors", "menu"]);
        assertEquals(
          events.filter((event) =>
            event.startsWith("identity-") ||
            ["TabSession", "restore", "TabSessionIdentity"].includes(event)
          ),
          [
            "TabSession",
            "restore",
            "identity-presence",
            "identity-value",
            "TabSessionIdentity",
            "identity-install",
          ],
        );
      } finally {
        close();
      }
    }
  }
});

Deno.test("a default, malformed or disabled identity pref cannot start identity tracking", async () => {
  for (
    const identity of [
      { user: false, value: true },
      { user: true, value: false },
      { user: 1, value: true },
      { user: true, value: "true" },
    ]
  ) {
    const { events, close } = await startup({ identity });
    try {
      assert(events.includes("restore"));
      assert(!events.includes("TabSessionIdentity"));
      assert(!events.includes("identity-install"));
    } finally {
      close();
    }
  }
});

Deno.test("a startup bypass, release build or runtime outside the trial cannot import tab identity", async () => {
  for (
    const options of [
      { identity: optedIn, blocked: true },
      { identity: optedIn, safe: true },
      { identity: { ...optedIn, build: "production" } },
      { identity: { ...optedIn, build: "stage" } },
      { identity: { ...optedIn, mode: "production" } },
      { identity: { ...optedIn, mode: "stage" } },
      { identity: { ...optedIn, mode: "" } },
    ]
  ) {
    const { events, close } = await startup(options);
    try {
      assert(!events.includes("TabSessionIdentity"));
      assert(!events.includes("identity-install"));
    } finally {
      close();
    }
  }
});

for (
  const fault of ["restore", "presence", "value", "import", "install"] as const
) {
  Deno.test(`tab identity ${fault} failure leaves Core recovery and other hosts usable`, async () => {
    const error = console.error;
    const reports: unknown[][] = [];
    try {
      console.error = (...args: unknown[]) => {
        reports.push(args);
        throw new Error("diagnostic unavailable");
      };
      const { events, recovery, close } = await startup({
        identity: { ...optedIn, fault },
      });
      try {
        assert(events.includes("restore"));
        if (fault === "presence" || fault === "value") {
          assert(events.includes("identity-" + fault));
        }
        assertEquals(
          events.includes("TabSessionIdentity"),
          fault === "import" || fault === "install",
        );
        assertEquals(events.includes("identity-install"), fault === "install");
        assert(events.includes("HubPageDiscovery"));
        assertEquals(events.slice(0, 2), ["actors", "menu"]);
        const id = "back-button-visibility";
        const status = () =>
          recovery.snapshot().find((row: { id: string }) => row.id === id)
            .status;
        assertEquals(status(), "active");
        await recovery.disable(id);
        assertEquals(status(), "disabled");
        assert(reports.flat().every((item) => typeof item === "string"));
        assert(!JSON.stringify(reports).includes("private detail"));
      } finally {
        close();
      }
    } finally {
      console.error = error;
    }
  });
}

Deno.test("storage errors are visible and trigger local shutdown, never durable success", async () => {
  const { events, recovery, close } = await startup({ writeFailure: true });
  try {
    assertThrows(() => recovery.setBlockedOnStartup(true));
    assertEquals(recovery.blockedOnStartup, false);
    await assertRejects(() => recovery.disable("back-button-visibility"));
    assertEquals(events.slice(-2), ["disable", "shutdown"]);
    assertEquals(
      recovery.snapshot().find((s: { id: string }) =>
        s.id === "back-button-visibility"
      ).status,
      "stopped",
    );
  } finally {
    close();
  }
});

Deno.test("a stalled durable disable and shutdown cannot hold the recovery command or resurrect a host", async () => {
  const disabling = Promise.withResolvers<{ status: string }>();
  const shuttingDown = Promise.withResolvers<
    { errors: string[]; timedOut: boolean }
  >();
  const { events, recovery, close } = await startup({
    disabling: disabling.promise,
    shuttingDown: shuttingDown.promise,
  });
  const original = { setTimeout, clearTimeout };
  const pending = new Map<number, () => void>();
  const id = "back-button-visibility";
  const status = () =>
    recovery.snapshot().find((row: { id: string }) => row.id === id).status;
  try {
    Object.assign(globalThis, {
      setTimeout(callback: () => void, ms: number) {
        assert(!pending.has(ms));
        pending.set(ms, callback);
        return ms;
      },
      clearTimeout(timer: number) {
        pending.delete(timer);
      },
    });
    const request = recovery.disable(id);
    const result = assertRejects(() => request, Error, "not confirmed");
    try {
      assertEquals(status(), "stopping");
      assertEquals([...pending.keys()], [10000]);
      pending.get(10000)!();
      // Drain promise callbacks without advancing to another deadline.
      await new Promise<void>((resolve) => original.setTimeout(resolve, 0));
      assertEquals(events.slice(-2), ["disable", "shutdown"]);
      assertEquals(status(), "quarantined");
      assertEquals([...pending.keys()], [3000]);
      pending.get(3000)!();
      await result;
      assertEquals(pending.size, 0);
      assertEquals(status(), "quarantined");
      disabling.resolve({ status: "succeeded" });
      shuttingDown.resolve({ errors: [], timedOut: false });
      await new Promise<void>((resolve) => original.setTimeout(resolve, 0));
      assertEquals(status(), "quarantined");
      await assertRejects(() => recovery.disable(id), Error, "not active");
      assertEquals(events.filter((e) => e === "disable" || e === "shutdown"), [
        "disable",
        "shutdown",
      ]);
    } finally {
      disabling.resolve({ status: "storage_failed" });
      shuttingDown.resolve({ errors: [], timedOut: true });
      await result;
    }
  } finally {
    Object.assign(globalThis, original);
    close();
  }
});

Deno.test("clean shutdown cannot clear a failed disable quarantine", async () => {
  const { events, recovery, close } = await startup({ cleanupFailure: true });
  try {
    const id = "back-button-visibility";
    await assertRejects(() => recovery.disable(id), Error, "not confirmed");
    assertEquals(events.slice(-2), ["disable", "shutdown"]);
    assertEquals(
      recovery.snapshot().find((s: { id: string }) => s.id === id).status,
      "quarantined",
    );
    await assertRejects(() => recovery.disable(id), Error, "not active");
  } finally {
    close();
  }
});

Deno.test("failed pref save does not present recovery as cancelled", async () => {
  const { recovery, close } = await startup({
    blocked: true,
    writeFailure: true,
  });
  try {
    assertThrows(() => recovery.setBlockedOnStartup(false));
    assertEquals(recovery.blockedOnStartup, true);
  } finally {
    close();
  }
});
