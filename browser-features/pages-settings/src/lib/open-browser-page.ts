// SPDX-License-Identifier: MPL-2.0

import type {} from "@/types/settings_format.d.ts";
import type { BrowserPageClickEvent } from "@/lib/types.ts";

/**
 * Opens an internal browser page in a new tab without navigating away from Floorp Hub.
 *
 * System-principal `about:` pages cannot rely on normal `about:` link navigation,
 * so ordinary clicks use `NRAddTab`. Modified clicks are left to the browser's
 * native link handling, preserving behaviors such as opening in a background tab.
 * Alt-click behavior is browser- and platform-dependent and may not open a tab.
 */
export function openBrowserPageInTab(
  event: BrowserPageClickEvent,
  url: string,
): void {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
    return;
  }
  event.preventDefault();
  (globalThis as unknown as Window).NRAddTab(url);
}
