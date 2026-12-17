// SPDX-License-Identifier: MPL-2.0

import { onCleanup } from "solid-js";

// Document-scoped agent-sheet rules did not apply to about:opentabs in local
// verification. This upstream-specific custom property is inert in documents
// whose styles do not reference it.
export const OPEN_TABS_WIDTH_CSS = `:root {
  --splitview-opentabs-card-width: clamp(
    0px,
    calc(100% - var(--space-large, 1rem) - var(--space-large, 1rem)),
    var(--page-main-content-width, 664px)
  ) !important;
}`;

export function createOpenTabsWidthSheetURI(
  css = OPEN_TABS_WIDTH_CSS,
): nsIURI {
  return Services.io.newURI(
    `data:text/css;charset=utf-8,${encodeURIComponent(css)}`,
  );
}

export function initOpenTabsWidthOverride(
  logger: ConsoleInstance,
  uri = createOpenTabsWidthSheetURI(),
): void {
  const sheetService = Cc["@mozilla.org/content/style-sheet-service;1"]
    .getService(Ci.nsIStyleSheetService);
  const sheetType = Ci.nsIStyleSheetService.AGENT_SHEET as number;

  try {
    sheetService.loadAndRegisterSheet(uri, sheetType);
  } catch (error) {
    logger.error("[opentabs-width] failed to register width override:", error);
    return;
  }

  logger.debug("[opentabs-width] registered responsive width override");
  onCleanup(() => {
    try {
      sheetService.unregisterSheet(uri, sheetType);
    } catch (error) {
      logger.error(
        "[opentabs-width] failed to unregister width override:",
        error,
      );
    }
  });
}
