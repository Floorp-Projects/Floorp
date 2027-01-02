// SPDX-License-Identifier: MPL-2.0

/**
 * Routes shared CustomizableUI widget callbacks back to the window that owns
 * the event. The functions returned by createRoutedWidgetCallbacks live in
 * this shared module realm, so they must never capture a browser window or a
 * callback implemented by one browser window.
 */

export type WidgetCallbackKind = "command" | "created" | "view-showing";

export function widgetCallbackEventName(
  widgetId: string,
  kind: WidgetCallbackKind,
): string {
  return `floorp:customizable-ui:${kind}:${widgetId}`;
}

function windowForEvent(event: Event): Window | null {
  const target = event.target as Node | null;
  const possibleWindow = target as unknown as Window | null;
  if (possibleWindow?.window === possibleWindow) {
    return possibleWindow;
  }
  if (target?.nodeType === 9) {
    return (target as Document).defaultView;
  }
  return target?.ownerDocument?.defaultView ??
    (event as Event & { view?: Window | null }).view ??
    null;
}

function dispatchToWindow(
  win: Window | null,
  type: string,
  detail: unknown,
): void {
  if (!win || win.closed) return;
  win.dispatchEvent(new win.CustomEvent(type, { detail }));
}

function dispatchEventCallback(
  widgetId: string,
  kind: "command" | "view-showing",
  event: Event,
): void {
  dispatchToWindow(
    windowForEvent(event),
    widgetCallbackEventName(widgetId, kind),
    event,
  );
}

export function createRoutedWidgetCallbacks(widgetId: string): {
  onCommand: (event: Event) => void;
  onCreated: (node: XULElement) => void;
  onViewShowing: (event: Event) => void;
} {
  return {
    onCommand(event) {
      dispatchEventCallback(widgetId, "command", event);
    },
    onCreated(node) {
      dispatchToWindow(
        node.ownerDocument?.defaultView ?? null,
        widgetCallbackEventName(widgetId, "created"),
        node,
      );
    },
    onViewShowing(event) {
      dispatchEventCallback(widgetId, "view-showing", event);
    },
  };
}

type RoutedWidgetDefinitionOptions = {
  type: "button" | "view";
  viewId?: string;
  label?: string | null;
  tooltiptext?: string | null;
  removable?: boolean;
  defaultArea?: string;
};

/**
 * Creates the object stored by CustomizableUI in this shared module realm.
 * Copy only primitive settings into it. Even an object with no function
 * properties belongs to the realm that created it, so constructing the object
 * in browser chrome could reintroduce a cross-window lifetime dependency.
 */
export function createRoutedWidgetDefinition(
  widgetId: string,
  options: RoutedWidgetDefinitionOptions,
): Record<string, unknown> {
  const callbacks = createRoutedWidgetCallbacks(widgetId);
  const definition: Record<string, unknown> = {
    id: widgetId,
    type: options.type,
    onCreated: callbacks.onCreated,
  };

  if (typeof options.label === "string") definition.label = options.label;
  if (typeof options.tooltiptext === "string") {
    definition.tooltiptext = options.tooltiptext;
  }
  if (typeof options.removable === "boolean") {
    definition.removable = options.removable;
  }
  if (typeof options.defaultArea === "string") {
    definition.defaultArea = options.defaultArea;
  }

  if (options.type === "button") {
    definition.onCommand = callbacks.onCommand;
  } else {
    definition.viewId = options.viewId;
    definition.onViewShowing = callbacks.onViewShowing;
  }

  return definition;
}

type SharedAreaDefinitionOptions = {
  type: string;
  defaultPlacements?: readonly string[];
};

/**
 * Creates an area definition in this shared module realm. CustomizableUI
 * copies area properties into long-lived application state, so mutable values
 * such as defaultPlacements must not carry a browser window's prototype chain.
 */
export function createSharedAreaDefinition(
  options: SharedAreaDefinitionOptions,
): Record<string, unknown> {
  const definition: Record<string, unknown> = { type: options.type };
  if (options.defaultPlacements) {
    definition.defaultPlacements = [...options.defaultPlacements];
  }
  return definition;
}
