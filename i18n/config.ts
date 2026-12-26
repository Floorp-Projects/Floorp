// SPDX-License-Identifier: MPL-2.0

import { parse } from "@std/toml";
import { createRootHMR } from "@nora/solid-xul";
import i18next from "i18next";
import { createEffect, createSignal, onCleanup } from "solid-js";
import type { Resources } from "./default.d.ts";

const { I18nUtils } = ChromeUtils.importESModule(
  "resource://noraneko/modules/i18n/I18n-Utils.sys.mjs",
);

export let resources: Resources;

const _modules = import.meta.glob("./*/*.json", { eager: true });

const modules: Record<string, Record<string, object>> = {};
for (const [idx, m] of Object.entries(_modules)) {
  const [lng, ns] = idx.replaceAll("./", "").replaceAll(".json", "").split("/");
  if (!Object.hasOwn(modules, lng)) {
    modules[lng] = {};
  }
  // deno-lint-ignore no-explicit-any
  modules[lng][ns] = (m as any).default as object;
}

const _meta = import.meta.glob("./*/_meta.toml", {
  eager: true,
  query: "?raw",
});
const fallbackLng: Record<string, string> = {};
for (const path in _meta) {
  fallbackLng[path.replaceAll("./", "").replaceAll("/_meta.toml", "")] = parse(
    (_meta[path] as { default: string }).default,
  )["fallback-language"] as string;
}

const lifetime = new AbortController();
let initialized: Promise<unknown> | null = null;
let pendingLocale: string | null = null;
let localeRequest = 0;
let unregisterProvider: (() => void) | undefined;

export function initI18N(namespace: string[], defaultNamespace: string) {
  if (lifetime.signal.aborted) return;
  const init = i18next.init({
    lng: I18nUtils.getPrimaryBrowserLocaleMapped(),
    debug: false,
    resources: modules,
    defaultNS: defaultNamespace,
    ns: namespace,
    fallbackLng: fallbackLng as unknown as import("i18next").FallbackLng,
    interpolation: {
      escapeValue: false,
      defaultVariables: {
        productName: "Floorp",
      },
    },
  });
  initialized = init;
  init.then(() => {
    if (lifetime.signal.aborted || initialized !== init) return;
    try {
      unregisterProvider?.();
      unregisterProvider = I18nUtils.registerTranslationProvider?.({
        t: i18next.t.bind(i18next),
        isInitializedPromise: init,
        changeLanguage: (lng: string) => {
          try {
            return i18next.changeLanguage(lng);
          } catch (error) {
            console.error("[i18n] Failed to change language", error);
            throw error;
          }
        },
        getI18next: () => i18next,
      }, lifetime.signal);
    } catch (error) {
      console.error(
        "[i18n] Failed to register the translation provider",
        error,
      );
    }
  }).catch((error: unknown) => {
    if (!lifetime.signal.aborted && initialized === init) {
      console.error(
        "[i18n] Failed to initialize the translation provider",
        error,
      );
    }
  });
  if (pendingLocale) {
    const locale = pendingLocale;
    pendingLocale = null;
    onLocale(locale);
  }
}

// The singleton delivers the first locale synchronously, before initI18N.
// Both initialization and an in-flight language change can outlive this root.
function onLocale(locale: string) {
  if (lifetime.signal.aborted) return;
  const init = initialized;
  if (!init) {
    pendingLocale = locale;
    return;
  }
  const request = ++localeRequest;
  const current = () =>
    !lifetime.signal.aborted && initialized === init &&
    localeRequest === request;
  init.then(async () => {
    if (!current()) return;
    const supported = isSupportedLocale(locale);
    await i18next.changeLanguage(
      supported ? locale : fallbackLng["default"] || "en-US",
    );
    if (current()) setLang(supported ? locale : i18next.language);
  }).catch((error: unknown) => {
    if (current()) console.error("[i18n] Failed to apply locale", error);
  });
}

const [lang, setLang] = createRootHMR(
  () => {
    onCleanup(() => {
      lifetime.abort();
      unregisterProvider?.();
      unregisterProvider = undefined;
      pendingLocale = null;
      initialized = null;
      I18nUtils.removeLocaleChangeListener(onLocale);
    });
    I18nUtils.addLocaleChangeListener(onLocale);
    return createSignal("ja-JP");
  },
  import.meta.hot,
);

/**
 * @param observer
 * @description For HMR, please run this function in `createRootHMR`
 * @example
 * ```ts
 * import { createRootHMR } from "@nora/solid-xul";
 *
 * createRootHMR(
 *   () => {
 *     addI18nObserver(observer);
 *   },
 *   import.meta.hot
 * );
 * ```
 */
export function addI18nObserver(observer: (locale: string) => void) {
  createEffect(() => {
    observer(lang());
  });
}

export function setLanguage(lang: string) {
  setLang(lang);
}

export function isSupportedLocale(locale: string) {
  return Object.keys(modules).includes(locale);
}
