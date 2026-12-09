// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { panelSidebarConfig, setPanelSidebarConfig } from "../data/data.ts";
import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../../test/utils/test_harness.ts";

/** Waits until the sidebar has rendered pending reactive updates. */
const nextFrame = () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });

/** Asserts that a shortcut is visible and has matching accessible text. */
function assertDefaultVisible(id: string): void {
  const button = document.getElementById(id);
  assert(button, `${id} should be visible by default`);
  assert(
    button.getAttribute("aria-label")?.length,
    `${id} should have an accessible name`,
  );
  assertEquals(
    button.getAttribute("tooltiptext"),
    button.getAttribute("aria-label"),
    `${id} tooltip should match its accessible name`,
  );
}

/** Verifies that missing visibility prefs keep every shortcut visible. */
async function testDefaultButtonsVisible(): Promise<void> {
  const original = panelSidebarConfig();
  const {
    showAddonsManagerShortcut: _showAddonsManagerShortcut,
    showPasswordsShortcut: _showPasswordsShortcut,
    showFirefoxSettingsShortcut: _showFirefoxSettingsShortcut,
    ...configWithoutVisibilityFlags
  } = original;
  try {
    setPanelSidebarConfig(configWithoutVisibilityFlags);
    await nextFrame();
    assertDefaultVisible("panel-sidebar-addons-icon");
    assertDefaultVisible("panel-sidebar-passwords-icon");
    assertDefaultVisible("panel-sidebar-preferences-icon");
  } finally {
    setPanelSidebarConfig(original);
    await nextFrame();
  }
}

/** Verifies that shortcuts can be hidden and restored independently. */
async function testButtonsCanBeHidden(): Promise<void> {
  const original = panelSidebarConfig();
  try {
    setPanelSidebarConfig((config) => ({
      ...config,
      showAddonsManagerShortcut: false,
      showPasswordsShortcut: false,
      showFirefoxSettingsShortcut: false,
    }));
    await nextFrame();

    assertEquals(
      document.getElementById("panel-sidebar-addons-icon"),
      null,
      "Add-ons Manager shortcut should be hidden",
    );
    assertEquals(
      document.getElementById("panel-sidebar-passwords-icon"),
      null,
      "Passwords shortcut should be hidden",
    );
    assertEquals(
      document.getElementById("panel-sidebar-preferences-icon"),
      null,
      "Firefox Settings shortcut should be hidden",
    );
    assertEquals(
      document.getElementById("panel-sidebar-bottomButtonBox"),
      null,
      "bottom button container should be hidden when all shortcuts are hidden",
    );

    setPanelSidebarConfig((config) => ({
      ...config,
      showPasswordsShortcut: true,
    }));
    await nextFrame();
    assert(
      document.getElementById("panel-sidebar-passwords-icon"),
      "Passwords shortcut should reappear independently",
    );
    assertEquals(
      document.getElementById("panel-sidebar-addons-icon"),
      null,
      "Add-ons Manager shortcut should remain hidden",
    );
    assertEquals(
      document.getElementById("panel-sidebar-preferences-icon"),
      null,
      "Firefox Settings shortcut should remain hidden",
    );
    assert(
      document.getElementById("panel-sidebar-bottomButtonBox"),
      "bottom button container should reappear with a visible shortcut",
    );
  } finally {
    setPanelSidebarConfig(original);
    await nextFrame();
  }
}

/** Runs the panel sidebar built-in shortcut test cases. */
export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "built-in shortcuts are visible and named by default",
      fn: testDefaultButtonsVisible,
    },
    {
      name: "built-in shortcuts can be hidden independently",
      fn: testButtonsCanBeHidden,
    },
  ];

  await runTests("panelSidebarBuiltinShortcuts.test.ts", tests);
}
