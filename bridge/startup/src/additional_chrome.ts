// SPDX-License-Identifier: MPL-2.0

type ChromeWindow = {
  readonly closed: boolean;
  readonly document: { readyState: string; documentURI: string };
  addEventListener(name: string, fn: () => void): void;
  removeEventListener(name: string, fn: () => void): void;
};

type StartupWindow = {
  closed: boolean;
  gBrowserInit?: { delayedStartupFinished?: boolean };
};

// Keep optional HTTP imports off the initial load path in later windows.
// Leave the first window, panels and packaged Core on their
// original paths. Never wait for load in the module's own evaluation.
export function deferAdditionalChrome(
  win: ChromeWindow,
  windows: () => Iterable<StartupWindow>,
  start: () => void,
): boolean {
  const doc = win.document;
  if (
    win.closed || doc.readyState === "complete" ||
    doc.documentURI !== "chrome://browser/content/browser.xhtml"
  ) return false;
  let additional = false;
  try {
    for (const other of windows()) {
      if (
        other !== win && !other.closed &&
        other.gBrowserInit?.delayedStartupFinished
      ) {
        additional = true;
        break;
      }
    }
  } catch {
    return false;
  }
  if (!additional) return false;

  function detach() {
    win.removeEventListener("load", loaded);
    win.removeEventListener("unload", detach);
  }
  function loaded() {
    if (doc.readyState !== "complete") return;
    detach();
    if (!win.closed && win.document === doc) start();
  }
  win.addEventListener("unload", detach);
  win.addEventListener("load", loaded);
  return true;
}
