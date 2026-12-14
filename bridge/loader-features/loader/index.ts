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
    const current = () => !globalThis.closed && globalThis.document === target;
    if (current()) await loadForDocument(current);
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

  // Get enabled features from preferences
  const enabled_features = JSON.parse(
    Services.prefs.getStringPref("noraneko.features.enabled", "{}"),
  ) as typeof MODULES_KEYS;

  // Load enabled modules
  const modules = await loadEnabledModules(enabled_features, current);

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

function normalizeModuleName(moduleName: string): string {
  return moduleName.replace(/^\.\//, "").replace(/\/index\.ts$/, "");
}

function isPanelSidebarModule(moduleName: string): boolean {
  return normalizeModuleName(moduleName) === "panel-sidebar";
}

async function loadEnabledModules(
  enabled_features: typeof MODULES_KEYS,
  current: () => boolean,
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
