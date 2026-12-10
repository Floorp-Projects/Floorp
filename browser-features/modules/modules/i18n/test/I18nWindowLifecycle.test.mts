// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../../chrome/test/utils/test_harness.ts";

const { I18nUtils } = ChromeUtils.importESModule(
  "resource://noraneko/modules/i18n/I18n-Utils.sys.mjs",
) as {
  I18nUtils: {
    getTranslationProvider(): object | null;
  } & {
    listeners?: unknown[];
  };
};

function listenerCount(): number {
  return I18nUtils.listeners?.length ?? 0;
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function testWindowCloseUnregistersBrowserChromeLocaleListener(): Promise<
  void
> {
  const openWindow = (globalThis as unknown as { OpenBrowserWindow(): Window })
    .OpenBrowserWindow;
  const baselineListeners = listenerCount();
  const baselineProvider = I18nUtils.getTranslationProvider();
  let otherWindow: Window | null = null;

  try {
    otherWindow = openWindow();
    await waitFor(
      () => listenerCount() > baselineListeners,
      "new window locale listener registration",
    );

    const providerWhileOpen = I18nUtils.getTranslationProvider();
    otherWindow.close();
    const closedWindow = otherWindow;
    otherWindow = null;
    await waitFor(() => closedWindow.closed, "test window close");
    await waitFor(
      () => listenerCount() === baselineListeners,
      "closed window locale listener removal",
    );

    if (providerWhileOpen && providerWhileOpen !== baselineProvider) {
      assertEquals(
        I18nUtils.getTranslationProvider(),
        baselineProvider,
        "closing the newest window restores the previous translation provider",
      );
    }
  } finally {
    otherWindow?.close();
  }
}

export async function runAllTests(): Promise<void> {
  assert(
    typeof (globalThis as unknown as { OpenBrowserWindow?: unknown })
      .OpenBrowserWindow === "function",
    "browser window lifecycle test requires OpenBrowserWindow",
  );
  await runTests("I18nWindowLifecycle.test.mts", [
    {
      name: "closing a browser window unregisters its locale listener",
      fn: testWindowCloseUnregistersBrowserChromeLocaleListener,
    },
  ]);
}
