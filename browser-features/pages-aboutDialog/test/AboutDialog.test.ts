// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../chrome/test/utils/test_harness.ts";

type AboutDialogWindow = Window & {
  closed: boolean;
  close(): void;
  document: Document & {
    l10n?: { ready?: Promise<unknown> };
  };
};

declare const Services: {
  wm: {
    getEnumerator(type: string): {
      hasMoreElements(): boolean;
      getNext(): unknown;
    };
  };
};

declare const ChromeUtils: {
  importESModule(specifier: string): unknown;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(
  condition: () => boolean,
  message: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await sleep(25);
  }
  throw new Error(message);
}

function getOpenAboutDialogWindow(): AboutDialogWindow | null {
  const enumerator = Services.wm.getEnumerator("Browser:About");
  while (enumerator.hasMoreElements()) {
    const win = enumerator.getNext() as unknown as AboutDialogWindow;
    if (!win.closed) return win;
  }
  return null;
}

async function waitForAboutDialogWindow(): Promise<AboutDialogWindow> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const win = getOpenAboutDialogWindow();
    if (win?.document.readyState === "complete") return win;
    await sleep(25);
  }
  throw new Error("About dialog should finish loading");
}

async function testAboutDialogWindowTitle(): Promise<void> {
  const openAboutDialog = (
    globalThis as { openAboutDialog?: () => void }
  ).openAboutDialog;
  assert(
    typeof openAboutDialog === "function",
    "openAboutDialog should be available in the browser test context",
  );

  const existingWindow = getOpenAboutDialogWindow();
  existingWindow?.close();
  if (existingWindow) {
    await waitForCondition(
      () => getOpenAboutDialogWindow() === null,
      "Pre-existing About dialog should close before the test",
    );
  }

  openAboutDialog();
  let aboutWindow: AboutDialogWindow | null = null;
  try {
    aboutWindow = await waitForAboutDialogWindow();
    await (aboutWindow.document.l10n?.ready ?? Promise.resolve()).catch(() =>
      undefined
    );

    const { AppConstants } = ChromeUtils.importESModule(
      "resource://gre/modules/AppConstants.sys.mjs",
    ) as { AppConstants: { platform?: string } };

    if (AppConstants.platform === "macosx") {
      await sleep(100);
      assertEquals(
        aboutWindow.document.title,
        "",
        "macOS About dialog should preserve the upstream untitled window behavior",
      );
      return;
    }

    await waitForCondition(
      () => Boolean(aboutWindow?.document.title),
      "Non-macOS About dialog should receive a document title",
    );
    const title = aboutWindow.document.title;
    assert(
      title.includes("Floorp"),
      `About dialog title should include the product name (actual: ${title})`,
    );

    const fluentTitle = aboutWindow.document.documentElement.getAttribute(
      "title",
    );
    if (fluentTitle) {
      assertEquals(
        title,
        fluentTitle,
        "Document title should use the localized Fluent window title",
      );
    }
  } finally {
    (aboutWindow ?? getOpenAboutDialogWindow())?.close();
  }
}

const tests: TestCase[] = [
  {
    name: "Document should exist in browser test context",
    fn: () =>
      assert(
        typeof document !== "undefined",
        "Document should exist in browser test context",
      ),
  },
  {
    name: "Window should exist in browser test context",
    fn: () =>
      assert(
        typeof window !== "undefined",
        "Window should exist in browser test context",
      ),
  },
  {
    name: "About dialog should receive the localized window title on non-macOS",
    fn: testAboutDialogWindowTitle,
  },
];

export async function runAllTests(): Promise<void> {
  await runTests("AboutDialog.test.ts", tests);
}
