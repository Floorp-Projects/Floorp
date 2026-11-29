type BrowserPageClickEvent = Pick<
  MouseEvent,
  "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "preventDefault"
>;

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
