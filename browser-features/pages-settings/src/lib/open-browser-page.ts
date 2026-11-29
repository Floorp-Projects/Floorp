type BrowserPageClickEvent = Pick<
  MouseEvent,
  "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "preventDefault"
>;

/**
 * Opens an internal browser page in a new tab without navigating away from Floorp Hub.
 *
 * System-principal `about:` pages cannot rely on normal `about:` link navigation,
 * so ordinary clicks use `NRAddTab`. Modified clicks are left to the browser's
 * native link handling, preserving behaviors such as opening in a background tab.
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
