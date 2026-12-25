// SPDX-License-Identifier: MPL-2.0

// Gecko's native anonymous scrollbars are not matched by descendant selectors.
// This document-wide sheet intentionally covers every native scrollbar: any
// scrollbar inside a titlebar-like drag region must scroll instead of moving
// the window.
export const VERTICAL_TAB_SCROLLBAR_NO_DRAG_CSS = `
scrollbar {
  -moz-window-dragging: no-drag !important;
}
`;

export const VERTICAL_TAB_SCROLLBAR_NO_DRAG_STYLE_URI =
  `data:text/css;charset=utf-8,${
    encodeURIComponent(VERTICAL_TAB_SCROLLBAR_NO_DRAG_CSS)
  }`;

const appliedDocuments = new WeakSet<Document>();

export function ensureVerticalTabScrollbarNoDrag(): boolean {
  const targetDocument = document;
  if (appliedDocuments.has(targetDocument)) return true;

  const targetWindow = targetDocument.defaultView;
  if (!targetWindow || targetWindow.closed) return false;

  try {
    const windowUtils = targetWindow.windowUtils;
    const sheetType = windowUtils.AGENT_SHEET ?? 0;
    windowUtils.loadSheetUsingURIString(
      VERTICAL_TAB_SCROLLBAR_NO_DRAG_STYLE_URI,
      sheetType,
    );
    appliedDocuments.add(targetDocument);
    return true;
  } catch (error) {
    if ((error as { result?: number }).result === Cr.NS_ERROR_INVALID_ARG) {
      appliedDocuments.add(targetDocument);
      return true;
    }
    console.error(
      "[TabbarStyle] Failed to apply vertical-tab scrollbar no-drag stylesheet",
      error,
    );
    return false;
  }
}
