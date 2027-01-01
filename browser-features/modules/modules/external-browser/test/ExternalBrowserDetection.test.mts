// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../../chrome/test/utils/test_harness.ts";

const { externalBrowserManager } = ChromeUtils.importESModule(
  "resource://noraneko/modules/external-browser/External-Browser.sys.mjs",
) as unknown as typeof import("../External-Browser.sys.mts");

type DetectionInternals = {
  detectBrowser: (config: unknown) => Promise<unknown>;
  detectInstalledBrowsers: (forceRefresh?: boolean) => Promise<unknown[]>;
  clearCache: () => void;
  _detectionPromise: unknown;
};

const internals = externalBrowserManager as unknown as DetectionInternals;

function stubDelayedDetection(): { restore: () => void; calls: () => number } {
  const original = internals.detectBrowser;
  let count = 0;
  internals.detectBrowser = async () => {
    count++;
    // Hold the scan open so a second caller arrives while it is still running.
    await new Promise((resolve) => setTimeout(resolve, 10));
    return null;
  };
  return {
    restore: () => {
      internals.detectBrowser = original;
    },
    calls: () => count,
  };
}

export async function runAllTests(): Promise<void> {
  await runTests("ExternalBrowserDetection.test.mts", [
    {
      name: "concurrent detection shares one scan",
      async fn() {
        const stub = stubDelayedDetection();
        try {
          internals.clearCache();
          const single = await internals.detectInstalledBrowsers();
          const perScan = stub.calls();
          assert(perScan > 0, "a scan probes at least one browser config");

          internals.clearCache();
          const before = stub.calls();
          const [first, second] = await Promise.all([
            internals.detectInstalledBrowsers(),
            internals.detectInstalledBrowsers(),
          ]);
          assertEquals(
            stub.calls() - before,
            perScan,
            "two overlapping callers share one detection scan",
          );
          // The harness compares by reference, and the two overlapping calls
          // share the one promise, so they must hand back the same array.
          assertEquals(first, second, "both callers get the same result");
          assertEquals(
            first.length,
            single.length,
            "the shared scan detects the same browsers as a solo scan",
          );
          assertEquals(
            internals._detectionPromise,
            null,
            "the in-flight promise is cleared once the scan settles",
          );
        } finally {
          stub.restore();
          internals.clearCache();
        }
      },
    },
    {
      name: "a later call after the scan finished starts a new scan",
      async fn() {
        const stub = stubDelayedDetection();
        try {
          internals.clearCache();
          await internals.detectInstalledBrowsers();
          const afterFirst = stub.calls();
          internals.clearCache();
          await internals.detectInstalledBrowsers();
          assertEquals(
            stub.calls() - afterFirst,
            afterFirst,
            "clearing the cache re-runs the full scan",
          );
        } finally {
          stub.restore();
          internals.clearCache();
        }
      },
    },
  ]);
}
