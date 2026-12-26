// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { createRoot } from "solid-js";
import {
  handlePanelBrowserEditCommand,
  installContextMenuEditCommandBridge,
  isNotesPanel,
  isProductionNotesPanel,
} from "../browsers/chrome-site-browser.tsx";
import { PRODUCTION_NOTES_URL } from "../data/static-panels.ts";
import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";

const testPanelId = "notes-context-menu-regression";
const globalScope = globalThis as unknown as { gContextMenu?: unknown };

function commandElement(id: string): XULElement {
  const command = document.getElementById(id);
  assert(command, `#${id} should exist in the browser document`);
  return command as unknown as XULElement;
}

function commandEvent(id: string): Event {
  const event = {
    target: commandElement(id),
    defaultPrevented: false,
    immediatePropagationStopped: false,
    preventDefault() {
      event.defaultPrevented = true;
    },
    stopImmediatePropagation() {
      event.immediatePropagationStopped = true;
    },
  };
  return event as unknown as Event;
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
    isNotesPanel("floorp//notes"),
    true,
    "the edit command bridge should apply to production and development Notes",
  );
  assertEquals(
    isNotesPanel("floorp//downloads"),
    false,
    "the edit command bridge must not apply to other panels",
  );
  assertEquals(
    isProductionNotesPanel(
      "floorp//notes",
      PRODUCTION_NOTES_URL,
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
      PRODUCTION_NOTES_URL,
    ),
    false,
    "the Notes content browser type must not apply to other panels",
  );
}

function testEditCommandFocusesContextBrowser(): void {
  const host = createPanelHost();
  const originalContextMenu = globalScope.gContextMenu;
  let focusCount = 0;
  Object.defineProperty(host, "isRemoteBrowser", {
    configurable: true,
    value: false,
  });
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
      handlePanelBrowserEditCommand(testPanelId, commandEvent(commandId));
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

function testRemoteEditCommandUsesControllersActor(): void {
  const host = createPanelHost();
  const originalContextMenu = globalScope.gContextMenu;
  const commands: string[] = [];
  let focusCount = 0;
  Object.defineProperty(host, "isRemoteBrowser", {
    configurable: true,
    value: true,
  });
  Object.defineProperty(host, "focus", {
    configurable: true,
    value: () => focusCount++,
  });
  Object.defineProperty(host, "browsingContext", {
    configurable: true,
    value: {
      currentWindowGlobal: {
        getActor(name: string) {
          assertEquals(
            name,
            "Controllers",
            "the remote controller actor should be used",
          );
          return {
            doCommand(command: string) {
              commands.push(command);
            },
          };
        },
      },
    },
  });
  try {
    globalScope.gContextMenu = { browser: host };
    const event = commandEvent("cmd_copy") as Event & {
      immediatePropagationStopped?: boolean;
    };
    handlePanelBrowserEditCommand(testPanelId, event);
    assertEquals(
      commands.length,
      1,
      "remote Notes should forward exactly one edit command",
    );
    assertEquals(
      commands[0],
      "cmd_copy",
      "remote Notes should forward edit commands to the Controllers actor",
    );
    assertEquals(
      focusCount,
      0,
      "remote command forwarding must not depend on focus",
    );
    assertEquals(
      event.defaultPrevented,
      true,
      "the default chrome command dispatch should be prevented",
    );
    assertEquals(
      event.immediatePropagationStopped,
      true,
      "the chrome command listener should not also run",
    );
  } finally {
    globalScope.gContextMenu = originalContextMenu;
    removePanelHost();
  }
}

function testInstalledBridgeHandlesDocumentCommandEvents(): void {
  const host = createPanelHost();
  const originalContextMenu = globalScope.gContextMenu;
  let focusCount = 0;
  let disposeBridge = () => {};
  Object.defineProperty(host, "focus", {
    configurable: true,
    value: () => focusCount++,
  });
  createRoot((dispose) => {
    installContextMenuEditCommandBridge(testPanelId);
    disposeBridge = dispose;
  });
  try {
    globalScope.gContextMenu = { browser: host };
    commandElement("cmd_copy").dispatchEvent(
      new Event("command", { bubbles: true }),
    );
    assertEquals(
      focusCount,
      1,
      "the installed bridge should handle command events from the document",
    );
    disposeBridge();
    commandElement("cmd_copy").dispatchEvent(
      new Event("command", { bubbles: true }),
    );
    assertEquals(
      focusCount,
      1,
      "disposing the panel should remove the installed command listener",
    );
  } finally {
    disposeBridge();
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
    handlePanelBrowserEditCommand(testPanelId, commandEvent("cmd_copy"));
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
    handlePanelBrowserEditCommand(testPanelId, commandEvent("cmd_find"));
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
      name: "remote edit command uses the Controllers actor",
      fn: testRemoteEditCommandUsesControllersActor,
    },
    {
      name: "installed bridge handles document command events",
      fn: testInstalledBridgeHandlesDocumentCommandEvents,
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
