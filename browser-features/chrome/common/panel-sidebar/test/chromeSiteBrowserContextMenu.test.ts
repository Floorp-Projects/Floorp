// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  focusPanelBrowserForEditCommand,
  isProductionNotesPanel,
} from "../browsers/chrome-site-browser.tsx";
import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";

const testPanelId = "notes-context-menu-regression";
const globalScope = globalThis as unknown as { gContextMenu?: unknown };

function commandEvent(id: string): Event {
  const command = document.getElementById(id);
  assert(command, `#${id} should exist in the browser document`);
  return { target: command } as unknown as Event;
}

function createPanelHost(): XULElement {
  document.getElementById(`sidebar-panel-${testPanelId}`)?.remove();
  const host = document.createXULElement("browser");
  host.id = `sidebar-panel-${testPanelId}`;
  document.documentElement.append(host);
  return host;
}

function removePanelHost(): void {
  document.getElementById(`sidebar-panel-${testPanelId}`)?.remove();
}

function testProductionNotesDetection(): void {
  assertEquals(
    isProductionNotesPanel(
      "floorp//notes",
      "chrome://noraneko-notes/content/index.html",
    ),
    true,
    "production Notes should use the content browser type",
  );
  assertEquals(
    isProductionNotesPanel("floorp//notes", "http://localhost:5183"),
    false,
    "development Notes should keep the existing HTTP handling",
  );
  assertEquals(
    isProductionNotesPanel(
      "floorp//downloads",
      "chrome://noraneko-notes/content/index.html",
    ),
    false,
    "the Notes content browser type must not apply to other panels",
  );
}

function testEditCommandFocusesContextBrowser(): void {
  const host = createPanelHost();
  const originalContextMenu = globalScope.gContextMenu;
  let focusCount = 0;
  Object.defineProperty(host, "focus", {
    configurable: true,
    value: () => focusCount++,
  });
  try {
    globalScope.gContextMenu = { browser: host };
    const editCommands = [
      "cmd_undo",
      "cmd_redo",
      "cmd_cut",
      "cmd_copy",
      "cmd_paste",
      "cmd_pasteNoFormatting",
      "cmd_delete",
      "cmd_selectAll",
    ];
    for (const [index, commandId] of editCommands.entries()) {
      focusPanelBrowserForEditCommand(testPanelId, commandEvent(commandId));
      assertEquals(
        focusCount,
        index + 1,
        `${commandId} from the Notes context menu should focus the Notes browser`,
      );
    }
  } finally {
    globalScope.gContextMenu = originalContextMenu;
    removePanelHost();
  }
}

function testOtherContextBrowserDoesNotFocus(): void {
  const host = createPanelHost();
  const originalContextMenu = globalScope.gContextMenu;
  let focusCount = 0;
  Object.defineProperty(host, "focus", {
    configurable: true,
    value: () => focusCount++,
  });
  try {
    globalScope.gContextMenu = { browser: globalThis.gBrowser.selectedBrowser };
    focusPanelBrowserForEditCommand(testPanelId, commandEvent("cmd_copy"));
    assertEquals(
      focusCount,
      0,
      "a command from another browser's context menu must not focus Notes",
    );
  } finally {
    globalScope.gContextMenu = originalContextMenu;
    removePanelHost();
  }
}

function testNonEditCommandDoesNotFocus(): void {
  const host = createPanelHost();
  const originalContextMenu = globalScope.gContextMenu;
  let focusCount = 0;
  Object.defineProperty(host, "focus", {
    configurable: true,
    value: () => focusCount++,
  });
  try {
    globalScope.gContextMenu = { browser: host };
    focusPanelBrowserForEditCommand(testPanelId, commandEvent("cmd_find"));
    assertEquals(
      focusCount,
      0,
      "non-edit commands must not change panel focus",
    );
  } finally {
    globalScope.gContextMenu = originalContextMenu;
    removePanelHost();
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("chromeSiteBrowserContextMenu.test.ts", [
    {
      name: "production Notes is the only static panel using content type",
      fn: testProductionNotesDetection,
    },
    {
      name: "edit command focuses the Notes browser",
      fn: testEditCommandFocusesContextBrowser,
    },
    {
      name: "another context browser does not focus Notes",
      fn: testOtherContextBrowserDoesNotFocus,
    },
    {
      name: "non-edit command does not focus Notes",
      fn: testNonEditCommandDoesNotFocus,
    },
  ]);
}
