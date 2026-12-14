// SPDX-License-Identifier: MPL-2.0

// NOTICE: Do not add toolbar buttons code here. Create new folder or file for new toolbar buttons.

import { render } from "@nora/solid-xul";
import { createRoot, getOwner, type JSXElement, onCleanup } from "solid-js";

const { CustomizableUI } = ChromeUtils.importESModule(
  "moz-src:///browser/components/customizableui/CustomizableUI.sys.mjs",
);

const { createRoutedWidgetDefinition, widgetCallbackEventName } = ChromeUtils
  .importESModule(
    "resource://noraneko/modules/customizable-ui/WidgetCallbackRouter.sys.mjs",
  ) as {
    createRoutedWidgetDefinition(
      widgetId: string,
      options: {
        type: "button" | "view";
        viewId?: string;
        label?: string | null;
        tooltiptext?: string | null;
        removable?: boolean;
        defaultArea?: string;
      },
    ): Record<string, unknown>;
    widgetCallbackEventName(
      widgetId: string,
      kind: "command" | "created" | "view-showing",
    ): string;
  };

type WidgetCallbackKind = "command" | "created" | "view-showing";

function isOwnWindowUnloadEvent(event: Event): boolean {
  const target = event.target as unknown;
  return target === globalThis || target === document;
}

let windowUnloadStarted = false;
globalThis.addEventListener(
  "unload",
  (event) => {
    if (isOwnWindowUnloadEvent(event)) {
      windowUnloadStarted = true;
    }
  },
  { capture: true },
);

function isWindowClosingOrClosed(): boolean {
  return windowUnloadStarted ||
    (globalThis as { closed?: boolean }).closed === true;
}

function registerWidgetEventListener<T>(
  widgetId: string,
  kind: WidgetCallbackKind,
  callback: (detail: T) => void,
): void {
  const targetWindow = globalThis as unknown as Window;
  if (isWindowClosingOrClosed()) return;

  const eventName = widgetCallbackEventName(widgetId, kind);
  const listener = (event: Event) => {
    callback((event as CustomEvent<T>).detail);
  };
  targetWindow.addEventListener(eventName, listener);

  const removeListener = () => {
    targetWindow.removeEventListener(eventName, listener);
  };
  if (getOwner()) {
    onCleanup(removeListener);
  } else {
    const unloadListener = (event: Event) => {
      if (!isOwnWindowUnloadEvent(event)) return;
      targetWindow.removeEventListener("unload", unloadListener, true);
      removeListener();
    };
    targetWindow.addEventListener("unload", unloadListener, true);
  }

  // A widget node can already exist when this window's feature module loads
  // after toolbar construction. Replaying creation preserves the previous
  // per-node setup without storing that node in the shared widget definition.
  if (kind === "created") {
    const existingNode = document?.getElementById(widgetId) as T | null;
    if (existingNode) {
      try {
        callback(existingNode);
      } catch (error) {
        console.error(
          `Failed to replay widget creation for ${widgetId}:`,
          error,
        );
      }
    }
  }
}

// deno-lint-ignore no-namespace
export namespace BrowserActionUtils {
  export function createToolbarClickActionButton(
    widgetId: string,
    l10nId: string | null,
    onCommandFunc: () => void,
    styleElement: JSXElement | null = null,
    area: TCustomizableUIArea | null = CustomizableUI.AREA_NAVBAR,
    position: number | null = 0,
    onCreatedFunc: null | ((aNode: XULElement) => void) = null,
  ) {
    // Add style Element for toolbar button icon.
    // This render is runnning every open browser window.
    if (styleElement) {
      render(() => styleElement, document?.head, {
        marker: document?.head?.lastChild as Element,
      });
    }

    registerWidgetEventListener<Event>(widgetId, "command", () => {
      onCommandFunc?.();
    });
    if (onCreatedFunc) {
      registerWidgetEventListener<XULElement>(widgetId, "created", (node) => {
        onCreatedFunc(node);
      });
    }

    // Create toolbar button only once per profile. Subsequent window opens reuse
    // the existing widget and respect saved customization data.
    // custom type is temporary widget type. It will be changed to button type.
    const widget = CustomizableUI.getWidget(widgetId);
    if (widget && widget.type !== "custom") {
      return;
    }
    (async () => {
      if (isWindowClosingOrClosed()) return;
      const localizedText = l10nId
        ? await document.l10n?.formatValue(l10nId)
        : null;
      if (isWindowClosingOrClosed()) return;
      CustomizableUI.createWidget(
        createRoutedWidgetDefinition(widgetId, {
          type: "button",
          tooltiptext: localizedText,
          label: localizedText,
          removable: true,
          defaultArea: area ?? undefined,
        }),
      );

      if (!area) {
        return;
      }

      try {
        await (CustomizableUI.readyPromise ?? Promise.resolve());
      } catch (error) {
        console.error(
          "Failed waiting for CustomizableUI readiness for",
          widgetId,
          error,
        );
        return;
      }

      if (isWindowClosingOrClosed()) return;
      const hasUserCustomized = typeof Services !== "undefined" &&
        Services.prefs?.prefHasUserValue?.("browser.uiCustomization.state");

      if (hasUserCustomized) {
        return;
      }

      if (position === null || position === undefined) {
        CustomizableUI.addWidgetToArea(widgetId, area);
      } else {
        CustomizableUI.addWidgetToArea(widgetId, area, position);
      }
    })();
  }

  export function createMenuToolbarButton(
    widgetId: string,
    l10nId: string,
    targetViewId: string,
    popupElement: JSXElement,
    onViewShowingFunc?: ((event: Event) => void) | null,
    onCreatedFunc?: ((aNode: XULElement) => void) | null,
    area: string = CustomizableUI.AREA_NAVBAR,
    styleElement: JSXElement | null = null,
    position: number | null = 0,
  ) {
    if (styleElement) {
      render(() => styleElement, document?.head, {
        marker: document?.head?.lastChild as Element,
      });
    }

    if (popupElement) {
      render(() => popupElement, document?.getElementById("mainPopupSet"), {
        marker: document?.getElementById("mainPopupSet")?.lastChild as Element,
      });
    }

    const owner = getOwner();
    if (onCreatedFunc) {
      registerWidgetEventListener<XULElement>(widgetId, "created", (node) => {
        createRoot(() => onCreatedFunc(node), owner);
      });
    }
    if (onViewShowingFunc) {
      registerWidgetEventListener<Event>(widgetId, "view-showing", (event) => {
        createRoot(() => onViewShowingFunc(event), owner);
      });
    }

    const widget = CustomizableUI.getWidget(widgetId);
    if (widget && widget.type !== "custom") {
      return;
    }
    (async () => {
      if (isWindowClosingOrClosed()) return;
      const localizedText = await document?.l10n?.formatValue(l10nId) ?? "";
      if (isWindowClosingOrClosed()) return;
      CustomizableUI.createWidget(
        createRoutedWidgetDefinition(widgetId, {
          type: "view",
          viewId: targetViewId,
          tooltiptext: localizedText,
          label: localizedText,
          removable: true,
          defaultArea: area,
        }),
      );

      try {
        await (CustomizableUI.readyPromise ?? Promise.resolve());
      } catch (error) {
        console.error(
          "Failed waiting for CustomizableUI readiness for",
          widgetId,
          error,
        );
        return;
      }

      if (isWindowClosingOrClosed()) return;
      const hasUserCustomized = typeof Services !== "undefined" &&
        Services.prefs?.prefHasUserValue?.("browser.uiCustomization.state");

      if (hasUserCustomized) {
        return;
      }

      if (position === null || position === undefined) {
        CustomizableUI.addWidgetToArea(widgetId, area);
      } else {
        CustomizableUI.addWidgetToArea(widgetId, area, position);
      }
    })();
  }
}
