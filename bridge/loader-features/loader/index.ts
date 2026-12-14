// SPDX-License-Identifier: MPL-2.0

interface ModuleExports {
  init?: () => Promise<void>;
  initBeforeSessionStoreInit?: () => Promise<void>;
  default?: new () => unknown;
}

// Only the catalog owns the registration key. Feature exports may include
// their own "name" or other fields unrelated to the loader contract.
interface LoaderModule {
  name: string;
  exports: ModuleExports;
}

import { initI18NForBrowserChrome } from "#i18n/config-browser-chrome.ts";
import { isWebPanelChildWindow } from "#features-chrome/common/panel-sidebar/utils/web-panel-context.ts";

import { MODULES, MODULES_KEYS } from "./modules.ts";
import {
  _registerModuleLoadState,
  _rejectOtherLoadStates,
} from "./modules-hooks.ts";

function reportFailure(message: string) {
  // A feature exception can contain browsing data or throw on coercion.
  try {
    console.error(`[noraneko] ${message}`);
  } catch {
    // Diagnostics must not abort the rest of the batch.
  }
}

function failModule(name: string, phase: string) {
  _registerModuleLoadState(name, false);
  reportFailure(`Failed to ${phase} module ${name}`);
}

export default async function initScripts() {
  try {
    const target = document;
    let retired = false;
    const current = () =>
      !retired && !globalThis.closed && globalThis.document === target;
    if (!current()) return;

    // A module or SessionStore can still be pending when the chrome
    // document unloads. Stop waiting even if that operation never settles.
    // Fence its continuations before notifying the startup caller.
    const abandoned = Promise.withResolvers<never>();
    const retire = (event: Event) => {
      if (event.target !== target && event.target !== globalThis) return;
      retired = true;
      abandoned.reject(new Error("Chrome document retired"));
    };
    globalThis.addEventListener("unload", retire, true);
    try {
      await Promise.race([abandoned.promise, loadForDocument(current)]);
    } finally {
      globalThis.removeEventListener("unload", retire, true);
    }
  } finally {
    // Even an abandoned window or failed SessionStore must release waiters.
    await _rejectOtherLoadStates();
  }
}

async function loadForDocument(current: () => boolean) {
  try {
    Services.prefs.setStringPref("nora.loader.initialized", String(Date.now()));
  } catch {
    reportFailure("Failed to set loader initialized marker");
  }

  // Import required modules and initialize i18n
  ChromeUtils.importESModule("resource://noraneko/modules/BrowserGlue.sys.mjs");
  const { NoranekoConstants } = ChromeUtils.importESModule(
    "resource://noraneko/modules/NoranekoConstants.sys.mjs",
  );
  initI18NForBrowserChrome();
  try {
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
  } catch {
    // Build diagnostics are optional.
  }

  setPrefFeatures(MODULES_KEYS);

  // Load enabled modules
  const modules = await loadEnabledModules(current);

  if (current()) await initializeModules(modules, current);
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

function readEnabledFeatures() {
  const enabled = new Map<string, Set<string>>();
  let value: unknown;
  try {
    value = JSON.parse(
      Services.prefs.getStringPref("noraneko.features.enabled", "{}"),
    );
  } catch {
    reportFailure("Failed to read enabled features");
    return enabled;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    reportFailure("Invalid enabled features");
    return enabled;
  }

  // A broken category must not enable a subset or suppress a valid sibling.
  // Keep the user's selection intact, even when this window cannot use it.
  for (const [category, names] of Object.entries(value)) {
    if (!Object.hasOwn(MODULES_KEYS, category)) continue;
    if (
      !Array.isArray(names) || !names.every((name) => typeof name === "string")
    ) {
      reportFailure(`Invalid enabled features for ${category}`);
      continue;
    }
    enabled.set(category, new Set(names));
  }
  return enabled;
}

function normalizeModuleName(moduleName: string): string {
  return moduleName.replace(/^\.\//, "").replace(/\/index\.ts$/, "");
}

function isPanelSidebarModule(moduleName: string): boolean {
  return normalizeModuleName(moduleName) === "panel-sidebar";
}

async function loadEnabledModules(
  current: () => boolean,
): Promise<LoaderModule[]> {
  const enabled = readEnabledFeatures();
  const isWebPanelChild = isWebPanelChildWindow();

  const promises = Object.entries(MODULES).flatMap(
    ([categoryKey, categoryValue]) =>
      Object.keys(categoryValue)
        .filter((moduleName) => {
          if (!enabled.get(categoryKey)?.has(moduleName)) return false;

          if (isWebPanelChild) {
            return categoryKey === "common" && isPanelSidebarModule(moduleName);
          }

          return true;
        })
        .map(async (moduleName): Promise<LoaderModule | null> => {
          if (!current()) return null;
          try {
            const module = await categoryValue[moduleName]() as ModuleExports;
            return { name: moduleName, exports: module };
          } catch {
            if (current()) failModule(moduleName, "load");
            return null;
          }
        }),
  );

  const results = await Promise.all(promises);
  return results.filter((m): m is LoaderModule => m !== null);
}

async function initializeModules(
  modules: LoaderModule[],
  current: () => boolean,
) {
  const isWebPanelChild = isWebPanelChildWindow();

  const prepared: LoaderModule[] = [];
  for (const module of modules) {
    if (!current()) return;
    try {
      await module.exports.initBeforeSessionStoreInit?.();
      prepared.push(module);
    } catch {
      if (current()) failModule(module.name, "prepare");
    }
  }

  if (!current()) return;
  if (!isWebPanelChild) {
    // @ts-expect-error SessionStore type not defined
    await SessionStore.promiseInitialized;
  }

  for (const { name, exports: module } of prepared) {
    if (!current()) return;
    try {
      if (module.init) {
        await module.init();
        if (!current()) return;
      }
      if (module.default) {
        new module.default();
        if (!current()) return;
      }
      _registerModuleLoadState(name, true);
    } catch {
      if (current()) failModule(name, "init");
    }
  }
  if (current()) _registerModuleLoadState("__init_all__", true);
}
