// SPDX-License-Identifier: MPL-2.0

import { assertEquals } from "@std/assert";
import { join } from "@std/path";

const REPOSITORY_ROOT = new URL("../../", import.meta.url).pathname;
const MODULES_SOURCE = join(
  REPOSITORY_ROOT,
  "browser-features/modules/modules",
);
const PACKAGE_SOURCE = join(
  REPOSITORY_ROOT,
  "browser-features/packages/hub-panel-menu",
);

async function copyTree(from: string, to: string): Promise<void> {
  await Deno.mkdir(to, { recursive: true });
  for await (const entry of Deno.readDir(from)) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isDirectory) await copyTree(source, target);
    else if (entry.isFile) await Deno.copyFile(source, target);
  }
}

interface BootOptions {
  readonly buildMode: string;
  readonly compileTarget: "true" | "false";
  readonly updateChannel: string;
  readonly prefs?: Record<string, unknown>;
  readonly safeMode?: boolean;
  readonly privateWindow?: boolean;
  readonly omitAppConstants?: boolean;
}

interface BootContext {
  readonly module: {
    hubPanelMenuStartupSelectionForTests(): string;
    initializeHubPanelMenuFeature(): unknown;
    usesExperimentalHubPanelMenu(window: Window): boolean;
  };
  readonly events: string[];
  readonly prefs: Record<string, unknown>;
  readonly restore: () => void;
  readonly setPrivateWindow: (value: boolean) => void;
}

async function boot(options: BootOptions): Promise<BootContext> {
  const temporary = await Deno.makeTempDir();
  const modulesTarget = join(temporary, "browser-features/modules/modules");
  const packageTarget = join(
    temporary,
    "browser-features/packages/hub-panel-menu",
  );
  await copyTree(MODULES_SOURCE, modulesTarget);
  await copyTree(PACKAGE_SOURCE, packageTarget);
  const gatePath = join(
    modulesTarget,
    "feature-host/FeatureHostRuntimeGate.sys.mts",
  );
  let gateSource = await Deno.readTextFile(gatePath);
  gateSource = gateSource.replaceAll(
    "import.meta.env.MODE",
    JSON.stringify(options.buildMode),
  );
  gateSource = gateSource.replaceAll(
    "import.meta.env.NORA_FEATURE_HOST_STARLIGHT",
    JSON.stringify(options.compileTarget),
  );
  await Deno.writeTextFile(gatePath, gateSource);

  const prefs = { ...options.prefs };
  const events: string[] = [];
  let privateWindow = options.privateWindow === true;
  const savedGlobals = ["Services", "ChromeUtils"].map((name) =>
    [
      name,
      Object.getOwnPropertyDescriptor(globalThis, name),
    ] as const
  );
  Object.defineProperty(globalThis, "Services", {
    configurable: true,
    value: {
      appinfo: {
        inSafeMode: options.safeMode === true,
        appBuildID: "runtime-build",
      },
      prefs: {
        getDefaultBranch() {
          return {
            getCharPref(key: string, fallback = "") {
              return key === "app.update.channel"
                ? options.updateChannel
                : fallback;
            },
          };
        },
        getStringPref(key: string, fallback = "") {
          const value = prefs[key];
          return typeof value === "string" ? value : fallback;
        },
        getBoolPref(key: string, fallback = false) {
          const value = prefs[key];
          return typeof value === "boolean" ? value : fallback;
        },
      },
      uuid: { generateUUID: () => ({ toString: () => "{boot-test}" }) },
      scriptSecurityManager: { getSystemPrincipal: () => ({}) },
    },
  });
  Object.defineProperty(globalThis, "ChromeUtils", {
    configurable: true,
    value: {
      importESModule(uri: string) {
        if (
          uri === "resource://gre/modules/AppConstants.sys.mjs" &&
          options.omitAppConstants !== true
        ) {
          return {
            AppConstants: { MOZ_UPDATE_CHANNEL: options.updateChannel },
          };
        }
        if (uri === "resource://gre/modules/Timer.sys.mjs") {
          return { setTimeout, clearTimeout };
        }
        if (uri === "resource://gre/modules/PrivateBrowsingUtils.sys.mjs") {
          return {
            PrivateBrowsingUtils: {
              isWindowPrivate: () => privateWindow,
            },
          };
        }
        if (
          uri === "resource://noraneko/modules/feature-host/FeatureHost.sys.mjs"
        ) {
          return {
            M0FeatureHost: {
              openHubPanelMenu(claim: boolean) {
                events.push(`openHubPanelMenu:${claim}`);
                return Promise.resolve({ host: true });
              },
            },
          };
        }
        throw new Error(`unexpected module ${uri}`);
      },
      now: () => 0,
    },
  });

  const restore = () => {
    for (const [name, descriptor] of savedGlobals) {
      if (descriptor) {
        Object.defineProperty(globalThis, name, descriptor);
      } else {
        Reflect.deleteProperty(globalThis, name);
      }
    }
    try {
      Deno.removeSync(temporary, { recursive: true });
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  };
  try {
    const module = await import(
      new URL(
        `file://${
          join(
            modulesTarget,
            "feature-host/HubPanelMenuBootstrap.sys.mts",
          )
        }?boot=${crypto.randomUUID()}`,
      ).href
    ) as BootContext["module"];
    return {
      module,
      events,
      prefs,
      restore,
      setPrivateWindow(value: boolean) {
        privateWindow = value;
      },
    };
  } catch (error) {
    restore();
    throw error;
  }
}

function browserWindow(): Window {
  const document = {
    documentElement: {
      getAttribute: (name: string) =>
        name === "windowtype" ? "navigator:browser" : null,
    },
  };
  return {
    closed: false,
    document,
    location: { href: "https://example.invalid/" },
    toolbar: { visible: true },
  } as unknown as Window;
}

Deno.test("bootstrap keeps the real dev/test pinned and manual startup routes", async () => {
  const pinned = await boot({
    buildMode: "test",
    compileTarget: "false",
    updateChannel: "release",
    omitAppConstants: true,
    prefs: {
      "nora.startup.mode": "test",
      "nora.dev.hub_menu_feature": true,
    },
  });
  try {
    assertEquals(
      pinned.module.hubPanelMenuStartupSelectionForTests(),
      "pinned",
    );
    pinned.module.initializeHubPanelMenuFeature();
    assertEquals(pinned.events, ["openHubPanelMenu:true"]);
  } finally {
    pinned.restore();
  }

  const manual = await boot({
    buildMode: "dev",
    compileTarget: "false",
    updateChannel: "release",
    prefs: {
      "nora.startup.mode": "dev",
      "nora.dev.hub_menu_feature": true,
      "nora.dev.hub_menu_manual_host": true,
    },
  });
  try {
    assertEquals(
      manual.module.hubPanelMenuStartupSelectionForTests(),
      "manual",
    );
    assertEquals(manual.module.initializeHubPanelMenuFeature(), "manual");
    assertEquals(manual.events, []);
  } finally {
    manual.restore();
  }
});

Deno.test("production-shaped Starlight identity with positive prefs remains legacy without embedded trust", async () => {
  const context = await boot({
    buildMode: "production",
    compileTarget: "true",
    updateChannel: "starlight",
    prefs: {
      "nora.startup.mode": "test",
      "nora.dev.hub_menu_feature": true,
      "nora.dev.hub_menu_manual_host": true,
    },
  });
  try {
    assertEquals(
      context.module.hubPanelMenuStartupSelectionForTests(),
      "legacy",
    );
    assertEquals(context.module.initializeHubPanelMenuFeature(), null);
    assertEquals(context.events, []);
  } finally {
    context.restore();
  }
});

Deno.test("missing product identity modules leave bootstrap importable and legacy", async () => {
  const context = await boot({
    buildMode: "production",
    compileTarget: "true",
    updateChannel: "starlight",
    omitAppConstants: true,
    prefs: {
      "nora.startup.mode": "test",
      "nora.dev.hub_menu_feature": true,
    },
  });
  try {
    assertEquals(
      context.module.hubPanelMenuStartupSelectionForTests(),
      "legacy",
    );
    assertEquals(context.module.initializeHubPanelMenuFeature(), null);
    assertEquals(context.events, []);
  } finally {
    context.restore();
  }
});

Deno.test("safe mode, startup disable and post-load positive pref mutation cannot activate the host", async () => {
  for (
    const prefs of [
      { "nora.featureHost.disableOnStartup": true },
      {},
    ] as const
  ) {
    const context = await boot({
      buildMode: "test",
      compileTarget: "true",
      updateChannel: "starlight",
      omitAppConstants: true,
      safeMode: !("nora.featureHost.disableOnStartup" in prefs),
      prefs: {
        ...prefs,
        "nora.startup.mode": "test",
        "nora.dev.hub_menu_feature": true,
      },
    });
    try {
      assertEquals(
        context.module.hubPanelMenuStartupSelectionForTests(),
        "legacy",
      );
      assertEquals(context.module.initializeHubPanelMenuFeature(), null);
      assertEquals(context.events, []);
    } finally {
      context.restore();
    }
  }

  const mutated = await boot({
    buildMode: "test",
    compileTarget: "true",
    updateChannel: "starlight",
    prefs: {
      "nora.startup.mode": "test",
      "nora.dev.hub_menu_feature": false,
    },
  });
  try {
    assertEquals(
      mutated.module.hubPanelMenuStartupSelectionForTests(),
      "legacy",
    );
    mutated.prefs["nora.dev.hub_menu_feature"] = true;
    mutated.prefs["nora.dev.hub_menu_manual_host"] = true;
    assertEquals(
      mutated.module.hubPanelMenuStartupSelectionForTests(),
      "legacy",
    );
    assertEquals(mutated.module.initializeHubPanelMenuFeature(), null);
    assertEquals(mutated.events, []);
  } finally {
    mutated.restore();
  }
});

Deno.test("private windows remain outside the experimental startup path", async () => {
  const context = await boot({
    buildMode: "test",
    compileTarget: "false",
    updateChannel: "release",
    privateWindow: true,
    prefs: {
      "nora.startup.mode": "test",
      "nora.dev.hub_menu_feature": true,
    },
  });
  try {
    const window = browserWindow();
    assertEquals(
      context.module.hubPanelMenuStartupSelectionForTests(),
      "pinned",
    );
    assertEquals(context.module.usesExperimentalHubPanelMenu(window), false);
    context.setPrivateWindow(false);
    assertEquals(context.module.usesExperimentalHubPanelMenu(window), true);
  } finally {
    context.restore();
  }
});
