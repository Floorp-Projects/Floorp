// SPDX-License-Identifier: MPL-2.0

import { runTestBootstrapWithFailureReporting } from "./test_bootstrap_failure.ts";
import { claimTestRunOwnership } from "./test_run_owner.ts";
import { deferAdditionalChrome } from "./additional_chrome.ts";
import { launchDevPorts } from "./dev_port_offset.ts";

/** Launch-local dev port resolver (FDH Gate 2 task 2-B): the loader URL
 * of this launch resolves to the port actually served. */
const launchDevPort = launchDevPorts();

const HTTP_LOADER_PREF = "nora.dev.allow_http_loader";

async function importWithRetry(
  url: string,
  timeoutMs = 120_000,
  intervalMs = 500,
) {
  const target = document;
  const startedAt = Date.now();
  let lastError: unknown;

  while (Date.now() - startedAt < timeoutMs) {
    if (globalThis.closed || globalThis.document !== target) {
      throw new Error("Chrome window retired");
    }
    assertHttpLoaderAllowed();
    try {
      return await import(`${url}?t=${Date.now()}`);
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  throw lastError ?? new Error(`Failed to import module: ${url}`);
}

function setStartupMarker(key: string, value: string) {
  try {
    Services.prefs.setStringPref(key, value);
  } catch {
    // Diagnostics should never block startup flow.
  }
}

function assertHttpLoaderAllowed(): void {
  try {
    const allowed = Services.prefs.getBoolPref(HTTP_LOADER_PREF, false);
    if (allowed) {
      return;
    }
  } catch {
    // fall through to throw below
  }

  throw new Error(
    `Refusing to load privileged startup modules over HTTP without ${HTTP_LOADER_PREF}=true`,
  );
}

const isTestMode = import.meta.env.MODE === "test" ||
  import.meta.env.MODE === "test-packaged";
// Build the trial explicitly. Neither a profile pref nor a packaged test
// suite can opt into a different loader at runtime.
const bundledTrial = import.meta.env.MODE === "test" &&
  import.meta.env.FLOORP_BUNDLED_TRIAL === "enabled";
const isTestOwner = isTestMode &&
  claimTestRunOwnership(Services.ppmm.sharedData);
if (!isTestMode || isTestOwner) {
  // Stage is a local dev launch with packaged assets. Its runtime profile
  // token service recognizes the same dev marker as the HTTP-loader launch.
  const startupMode = import.meta.env.MODE === "stage"
    ? "dev"
    : import.meta.env.MODE;
  setStartupMarker("nora.startup.mode", startupMode);
  setStartupMarker("nora.startup.loader", "");
  setStartupMarker("nora.startup.test", "");
  setStartupMarker("nora.startup.error", "");
}
// Install packaged Core actors and recovery controls even if the optional
// development loader is unavailable. The loader imports this same ESM.
if (import.meta.env.MODE === "dev" || import.meta.env.MODE === "test") {
  ChromeUtils.importESModule("resource://noraneko/modules/BrowserGlue.sys.mjs");
}
if (bundledTrial) {
  const target = document;
  const current = () => !globalThis.closed && globalThis.document === target;
  try {
    // @ts-expect-error Packaged chrome resource, resolved by Gecko.
    const loader = await import("chrome://noraneko/content/core.js");
    if (current()) {
      await loader.default({ limitLegacyWaits: true });
      if (current()) {
        // Only the owner writes shared prefs. Each test window also needs
        // a fresh, document-local signal, including Private windows.
        globalThis.performance.mark("floorp-test-bundled-chrome-ready");
        if (isTestOwner) setStartupMarker("nora.startup.loader", "bundled");
      }
    }
  } catch (error) {
    if (isTestOwner && current()) {
      setStartupMarker("nora.startup.error", "bundled-loader-failed");
    }
    throw error;
  }
} else if (
  import.meta.env.MODE === "dev" ||
  (import.meta.env.MODE === "test" && !isTestOwner)
) {
  // A test-created window loads exactly the same features but cannot consume
  // the test run or change its owner's diagnostics.
  assertHttpLoaderAllowed();
  const target = document;
  const current = () => !globalThis.closed && globalThis.document === target;
  const load = async () => {
    try {
      const loaderModule = await importWithRetry(
        launchDevPort.httpOrigin("loader", "/loader/index.ts"),
      );
      if (!current()) return;
      assertHttpLoaderAllowed();
      await loaderModule.default({ limitLegacyWaits: true });
      if (import.meta.env.MODE === "dev" && current()) {
        setStartupMarker("nora.startup.loader", "loaded");
      }
    } catch (error) {
      if (!current()) return;
      if (import.meta.env.MODE === "dev") {
        // The marker persists in the profile. Never copy loader text or
        // invoke a failed loader's coercion hooks while reporting its failure.
        setStartupMarker("nora.startup.error", "dev-loader-failed");
      }
      throw error;
    }
  };
  const deferred = deferAdditionalChrome(
    globalThis,
    () =>
      Services.wm.getEnumerator("navigator:browser") as unknown as Iterable<
        Window
      >,
    () =>
      void load().catch(() => console.error("Additional window loader failed")),
  );
  if (!deferred) await load();
} else if (import.meta.env.MODE === "test" && isTestOwner) {
  await runTestBootstrapWithFailureReporting(
    {
      getStringPref: (name, fallback) =>
        Services.prefs.getStringPref(name, fallback),
      setStringPref: (name, value) => Services.prefs.setStringPref(name, value),
      // Gecko accepts null to flush the default prefs.js, but the generated
      // nsIPrefService type still declares this parameter as nsIFile only.
      savePrefFile: (prefFile) =>
        Services.prefs.savePrefFile(prefFile as unknown as nsIFile),
    },
    async () => {
      assertHttpLoaderAllowed();

      const loaderModule = await importWithRetry(
        launchDevPort.httpOrigin("loader", "/loader/index.ts"),
      );
      await loaderModule.default({ limitLegacyWaits: true });
      setStartupMarker("nora.startup.loader", "loaded");

      const testModule = await importWithRetry(
        launchDevPort.httpOrigin("loader", "/loader/test/index.ts"),
      );
      await testModule.default();
      setStartupMarker("nora.startup.test", "loaded");

      // Keep the browser alive after test completion so the host-side
      // test runner has time to collect results from prefs.js.
      // Without this the browser may shut down before the runner reads
      // the final state. Use setInterval (not an unresolved Promise) to
      // avoid blocking the event loop.
      // The interval is cleared after 10 minutes as a safety net.
      const keepaliveId = setInterval(() => {}, 60_000);
      setTimeout(() => clearInterval(keepaliveId), 600_000);
    },
    (error) => setStartupMarker("nora.startup.error", error),
  );
} else {
  //@ts-expect-error TS cannot find the module from chrome that is inner in Firefox
  await (await import("chrome://noraneko/content/core.js")).default();
  // Explicit QA-only startup. Production builds never load the test entry.
  if (import.meta.env.MODE === "test-packaged" && isTestOwner) {
    //@ts-expect-error Packaged chrome resource, resolved by Gecko.
    await (await import("chrome://noraneko/content/qa/packaged-tests.js"))
      .default();
  }
}
