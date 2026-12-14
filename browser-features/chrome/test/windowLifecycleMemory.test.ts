// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { assert, assertEquals, runTests } from "./utils/test_harness.ts";

type MemoryReporterManager = {
  minimizeMemoryUsage(callback: () => void): void;
  getReports(
    handleReport: (
      process: string,
      path: string,
      kind: number,
      units: number,
      amount: number,
      description: string,
    ) => void,
    handleError: unknown,
    finishReporting: () => void,
    finishReportingData: unknown,
    anonymize: boolean,
  ): void;
};

function memoryReporterManager(): MemoryReporterManager {
  return Cc["@mozilla.org/memory-reporter-manager;1"].getService(
    Ci.nsIMemoryReporterManager,
  ) as MemoryReporterManager;
}

function minimizeMemoryUsage(): Promise<void> {
  return new Promise((resolve) => {
    memoryReporterManager().minimizeMemoryUsage(resolve);
  });
}

function countDetachedBrowserWindows(): Promise<number> {
  return new Promise((resolve) => {
    let count = 0;
    memoryReporterManager().getReports(
      (_process, path) => {
        if (
          path.includes("detached/window(") &&
          path.includes("browser.xhtml") &&
          !path.includes("/data-documents/") &&
          path.endsWith("/dom/element-nodes")
        ) {
          count += 1;
        }
      },
      null,
      () => resolve(count),
      null,
      false,
    );
  });
}

async function measureDetachedBrowserWindows(): Promise<number> {
  await minimizeMemoryUsage();
  return countDetachedBrowserWindows();
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function observeNextDOMWindowClosed(): Promise<void> {
  return new Promise((resolve) => {
    const observer = {
      observe() {
        Services.obs.removeObserver(observer, "domwindowclosed");
        resolve();
      },
    };
    Services.obs.addObserver(observer, "domwindowclosed");
  });
}

async function testClosedBrowserWindowDoesNotRemainDetached(): Promise<void> {
  const openWindow = (globalThis as unknown as { OpenBrowserWindow(): Window })
    .OpenBrowserWindow;
  const baseline = await measureDetachedBrowserWindows();
  let otherWindow: Window | null = null;

  try {
    otherWindow = openWindow();
    await waitFor(
      () => otherWindow?.document.readyState === "complete",
      "test window load",
    );
    await waitFor(
      () =>
        (otherWindow as
          | Window & {
            __keyboardShortcutControllerAttached?: boolean;
          }
          | null)?.__keyboardShortcutControllerAttached === true,
      "feature initialization in the test window",
    );
    await waitFor(
      () =>
        (otherWindow as
            | Window & {
              gBrowserInit?: { delayedStartupFinished?: boolean };
              __floorpZenModeController?: unknown;
            }
            | null)?.gBrowserInit?.delayedStartupFinished === true &&
        !!(otherWindow as
          | Window & { __floorpZenModeController?: unknown }
          | null)?.__floorpZenModeController,
      "browser and feature startup in the test window",
    );
    await new Promise((resolve) => setTimeout(resolve, 100));

    const closedNotification = observeNextDOMWindowClosed();
    otherWindow.close();
    let closedWindow: Window | null = otherWindow;
    otherWindow = null;
    await waitFor(() => closedWindow?.closed === true, "test window close");
    closedWindow = null;
    await closedNotification;

    const afterClose = await measureDetachedBrowserWindows();
    assertEquals(
      afterClose,
      baseline,
      "closing a browser window must not add a detached browser.xhtml window",
    );
  } finally {
    otherWindow?.close();
  }
}

export async function runAllTests(): Promise<void> {
  assert(
    typeof (globalThis as unknown as { OpenBrowserWindow?: unknown })
      .OpenBrowserWindow === "function",
    "window lifecycle memory test requires OpenBrowserWindow",
  );
  await runTests("windowLifecycleMemory.test.ts", [
    {
      name: "closing a browser window does not leave a detached browser window",
      fn: testClosedBrowserWindowDoesNotRemainDetached,
    },
  ]);
}
