// SPDX-License-Identifier: MPL-2.0

type ChromeWindow = {
  readonly closed: boolean;
  readonly delayedStartupPromise?: Promise<unknown>;
  gBrowserInit?: { delayedStartupFinished?: boolean };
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
    win.closed || win.gBrowserInit?.delayedStartupFinished ||
    (doc.readyState === "complete" && !win.delayedStartupPromise) ||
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

  let retired = false;
  function detach() {
    retired = true;
    win.removeEventListener("load", loaded);
    win.removeEventListener("unload", detach);
  }
  function ready() {
    if (retired) return;
    detach();
    if (!win.closed && win.document === doc) start();
  }
  function loaded() {
    if (doc.readyState !== "complete") return;
    win.removeEventListener("load", loaded);
    if (win.closed || win.document !== doc) {
      detach();
      return;
    }
    // Firefox resolves this per-window promise when it has finished
    // delayed startup. load alone can still precede SessionStore and
    // native UI setup. Leave the startup module free to finish meanwhile.
    const startup = win.delayedStartupPromise;
    if (startup && !win.gBrowserInit?.delayedStartupFinished) {
      void startup.then(ready, detach);
    } else ready();
  }
  win.addEventListener("unload", detach);
  if (doc.readyState === "complete") loaded();
  else win.addEventListener("load", loaded);
  return true;
}
