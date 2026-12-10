// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { BrowserActionUtils } from "../browser-action.tsx";
import {
  assert,
  assertEquals,
  runTests,
} from "../../test/utils/test_harness.ts";

const { CustomizableUI } = ChromeUtils.importESModule(
  "moz-src:///browser/components/customizableui/CustomizableUI.sys.mjs",
) as {
  CustomizableUI: {
    AREA_NAVBAR: string;
    readyPromise?: Promise<unknown>;
    getWidget(id: string): {
      type: string;
    } | null;
    destroyWidget(id: string): void;
  };
};

const {
  createRoutedWidgetCallbacks,
  createRoutedWidgetDefinition,
  createSharedAreaDefinition,
  widgetCallbackEventName,
} = ChromeUtils
  .importESModule(
    "resource://noraneko/modules/customizable-ui/WidgetCallbackRouter.sys.mjs",
  ) as {
    createRoutedWidgetCallbacks(widgetId: string): {
      onCommand: (event: Event) => void;
    };
    createRoutedWidgetDefinition(
      widgetId: string,
      options: { type: "button" },
    ): Record<string, unknown>;
    createSharedAreaDefinition(options: {
      type: string;
      defaultPlacements?: readonly string[];
    }): Record<string, unknown>;
    widgetCallbackEventName(
      widgetId: string,
      kind: "command" | "created" | "view-showing",
    ): string;
  };

async function waitForNode(
  doc: Document,
  widgetId: string,
): Promise<Element | null> {
  const deadline = Date.now() + 5000;
  let node = doc.getElementById(widgetId);
  while (!node && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    node = doc.getElementById(widgetId);
  }
  return node;
}

async function testWidgetCommandRoutesToCurrentWindowListener(): Promise<void> {
  const widgetId = `floorp-test-routed-widget-${crypto.randomUUID()}`;
  let commandCount = 0;

  try {
    BrowserActionUtils.createToolbarClickActionButton(
      widgetId,
      null,
      () => {
        commandCount += 1;
      },
      null,
      CustomizableUI.AREA_NAVBAR as TCustomizableUIArea,
      0,
      null,
    );

    await (CustomizableUI.readyPromise ?? Promise.resolve());
    const widget = CustomizableUI.getWidget(widgetId);
    assert(widget, "test widget must be registered");
    assertEquals(widget.type, "button", "test widget is a button");
    const node = await waitForNode(document, widgetId);
    assert(node, "test widget node must be built in the navbar");

    node.dispatchEvent(new Event("command"));
    assertEquals(
      commandCount,
      1,
      "shared widget callback routes the command to this window",
    );

    const openWindow = (globalThis as unknown as {
      OpenBrowserWindow(): Window;
    }).OpenBrowserWindow;
    let otherWindow: Window | null = null;
    const eventName = widgetCallbackEventName(widgetId, "command");
    let otherWindowEvents = 0;
    const otherWindowListener = () => {
      otherWindowEvents += 1;
    };
    try {
      otherWindow = openWindow();
      otherWindow.addEventListener(eventName, otherWindowListener);
      const commandEvent = new otherWindow.Event("command");
      otherWindow.document.dispatchEvent(commandEvent);
      createRoutedWidgetCallbacks(widgetId).onCommand(commandEvent);
      assertEquals(
        otherWindowEvents,
        1,
        "command targeted at a document is routed to the second window",
      );

      const windowCommandEvent = new otherWindow.Event("command");
      otherWindow.dispatchEvent(windowCommandEvent);
      createRoutedWidgetCallbacks(widgetId).onCommand(windowCommandEvent);
      assertEquals(
        otherWindowEvents,
        2,
        "command targeted at a window is routed to the second window",
      );
      assertEquals(
        commandCount,
        1,
        "commands in the second window do not reach the first window",
      );
    } finally {
      otherWindow?.removeEventListener(eventName, otherWindowListener);
      otherWindow?.close();
    }
  } finally {
    CustomizableUI.destroyWidget(widgetId);
  }
}

function testRoutedWidgetDefinitionUsesSharedRealm(): void {
  const definition = createRoutedWidgetDefinition("floorp-test-shared-realm", {
    type: "button",
  });
  assert(
    Object.getPrototypeOf(definition) !== Object.prototype,
    "widget definition object must not use the browser window realm",
  );
  assert(
    Object.getPrototypeOf(definition.onCommand as object) !==
      Function.prototype,
    "widget callback must not use the browser window realm",
  );
}

function testSharedAreaDefinitionUsesSharedRealm(): void {
  const definition = createSharedAreaDefinition({
    type: "toolbar",
    defaultPlacements: ["test-widget"],
  });
  assert(
    Object.getPrototypeOf(definition) !== Object.prototype,
    "area definition object must not use the browser window realm",
  );
  assert(
    Object.getPrototypeOf(definition.defaultPlacements) !== Array.prototype,
    "defaultPlacements array must not use the browser window realm",
  );
}

export async function runAllTests(): Promise<void> {
  await runTests("browserActionRouting.test.ts", [
    {
      name: "shared widget command routes to the current window listener",
      fn: testWidgetCommandRoutesToCurrentWindowListener,
    },
    {
      name: "routed widget definition uses the shared module realm",
      fn: testRoutedWidgetDefinitionUsesSharedRealm,
    },
    {
      name: "shared area definition uses the shared module realm",
      fn: testSharedAreaDefinitionUsesSharedRealm,
    },
  ]);
}
