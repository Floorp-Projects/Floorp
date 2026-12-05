// SPDX-License-Identifier: MPL-2.0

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
