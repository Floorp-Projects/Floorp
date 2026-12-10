// SPDX-License-Identifier: MPL-2.0

// Shared type for modules loaded by the loader.
// Used as the common contract between loadEnabledModules and initializeModules.
interface LoaderModule {
  name: string;
  init?: () => Promise<void>;
  initBeforeSessionStoreInit?: () => Promise<void>;
  default?: new () => unknown;
}

import { initI18NForBrowserChrome } from "#i18n/config-browser-chrome.ts";
import { isWebPanelChildWindow } from "#features-chrome/common/panel-sidebar/utils/web-panel-context.ts";

import { MODULES, MODULES_KEYS } from "./modules.ts";
import {
  _registerModuleLoadState,
  _rejectOtherLoadStates,
} from "./modules-hooks.ts";

console.log("[noraneko] Initializing scripts...");

export default async function initScripts() {
  console.log("[noraneko] initScripts called");
  try {
    Services.prefs.setStringPref("nora.loader.initialized", String(Date.now()));
  } catch (e) {
    console.error("[noraneko] Failed to set loader initialized marker:", e);
  }

  // Import required modules and initialize i18n
  ChromeUtils.importESModule("resource://noraneko/modules/BrowserGlue.sys.mjs");
  const { NoranekoConstants } = ChromeUtils.importESModule(
    "resource://noraneko/modules/NoranekoConstants.sys.mjs",
  );
  initI18NForBrowserChrome();
  console.debug(
    `[noraneko-buildid2]\nuuid: ${NoranekoConstants.buildID2}\ndate: ${
      new Date(
        Number.parseInt(
          NoranekoConstants.buildID2.slice(0, 13).replace("-", ""),
          16,
        ),
      ).toISOString()
    }`,
  );

  setPrefFeatures(MODULES_KEYS);

  // Get enabled features from preferences
  const enabled_features = JSON.parse(
    Services.prefs.getStringPref("noraneko.features.enabled", "{}"),
  ) as typeof MODULES_KEYS;

  // Load enabled modules
  const modules = await loadEnabledModules(enabled_features);

  // The window can close while module imports and SessionStore startup are
  // still pending. Initializing chrome features after that point keeps the
  // closing window alive without producing any visible UI.
  if (isWindowClosed()) return;

  // Initialize modules after session is ready
  await initializeModules(modules);
}

function setPrefFeatures(all_features_keys: typeof MODULES_KEYS) {
  // Set up preferences for features
  const prefs = Services.prefs.getDefaultBranch(null as unknown as string);
  prefs.setStringPref(
    "noraneko.features.all",
    JSON.stringify(all_features_keys),
  );
  Services.prefs.lockPref("noraneko.features.all");

  prefs.setStringPref(
    "noraneko.features.enabled",
    JSON.stringify(all_features_keys),
  );
}

function isOwnWindowUnloadEvent(event: Event): boolean {
  const target = event.target as unknown;
  return target === globalThis || target === document;
}

let windowUnloadStarted = false;
globalThis.addEventListener(
  "unload",
  (event) => {
    if (isOwnWindowUnloadEvent(event)) {
      windowUnloadStarted = true;
    }
  },
  { capture: true },
);

function isWindowClosed(): boolean {
  return windowUnloadStarted ||
    (globalThis as { closed?: boolean }).closed === true;
}

function normalizeModuleName(moduleName: string): string {
  return moduleName.replace(/^\.\//, "").replace(/\/index\.ts$/, "");
}

function isPanelSidebarModule(moduleName: string): boolean {
  return normalizeModuleName(moduleName) === "panel-sidebar";
}

async function loadEnabledModules(
  enabled_features: typeof MODULES_KEYS,
): Promise<LoaderModule[]> {
  const isWebPanelChild = isWebPanelChildWindow();

  const promises = Object.entries(MODULES).flatMap(
    ([categoryKey, categoryValue]) =>
      Object.keys(categoryValue)
        .filter((moduleName) => {
          if (
            !(categoryKey in enabled_features) ||
            !enabled_features[
              categoryKey as keyof typeof enabled_features
            ].includes(moduleName)
          ) {
            return false;
          }

          if (isWebPanelChild) {
            return categoryKey === "common" && isPanelSidebarModule(moduleName);
          }

          return true;
        })
        .map(async (moduleName): Promise<LoaderModule | null> => {
          try {
            const module = await categoryValue[moduleName]();
            return {
              name: moduleName,
              ...(module as Omit<LoaderModule, "name">),
            };
          } catch (e) {
            if (!isWindowClosed()) {
              console.error(
                `[noraneko] Failed to load module ${moduleName}:`,
                e,
              );
            }
            return null;
          }
        }),
  );

  const results = await Promise.all(promises);
  return results.filter((m): m is LoaderModule => m !== null);
}

async function initializeModules(modules: LoaderModule[]) {
  const isWebPanelChild = isWebPanelChildWindow();

  for (const module of modules) {
    if (isWindowClosed()) return;
    try {
      await module?.initBeforeSessionStoreInit?.();
    } catch (e) {
      console.error(
        `[noraneko] Failed to initBeforeSessionStoreInit module ${module.name}:`,
        e,
      );
    }
  }

  if (!isWebPanelChild) {
    // @ts-expect-error SessionStore type not defined
    await SessionStore.promiseInitialized;
  }

  for (const module of modules) {
    if (isWindowClosed()) return;
    try {
      if (module?.init) {
        await module.init();
      }
      if (module?.default) {
        new module.default();
      }
      _registerModuleLoadState(module.name, true);
    } catch (e) {
      console.error(`[noraneko] Failed to init module ${module.name}:`, e);
      _registerModuleLoadState(module.name, false);
    }
  }
  if (isWindowClosed()) return;
  _registerModuleLoadState("__init_all__", true);
  await _rejectOtherLoadStates();
}
