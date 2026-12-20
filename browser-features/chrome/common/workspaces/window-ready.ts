// SPDX-License-Identifier: MPL-2.0

interface WorkspaceWindow extends Window {
  gBrowser?: { tabContainer?: unknown; selectedTab?: unknown };
  gBrowserInit?: { delayedStartupFinished?: boolean };
}

interface StartupObservers {
  addObserver(observer: nsIObserver, topic: string): void;
  removeObserver(observer: nsIObserver, topic: string): void;
}

/** Recheck lifetime after awaiting readiness; the owner may have been disposed. */
export function canInitializeWorkspace(
  ready: boolean,
  win: Pick<Window, "closed">,
  signal: AbortSignal,
): boolean {
  return ready && !signal.aborted && !win.closed;
}

/** SessionStore readiness is shared; gBrowser readiness belongs to each window. */
export function waitForWorkspaceWindow(
  win: WorkspaceWindow,
  observers: StartupObservers,
  signal: AbortSignal,
): Promise<boolean> {
  const ready = () =>
    win.document.readyState !== "loading" &&
    !!win.document.getElementById("mainPopupSet") &&
    !!win.gBrowser?.tabContainer && !!win.gBrowser.selectedTab;
  const readiness = (): boolean | undefined => {
    if (signal.aborted || win.closed) return false;
    if (ready()) return true;
    return win.gBrowserInit?.delayedStartupFinished ? false : undefined;
  };
  const initial = readiness();
  if (initial !== undefined) return Promise.resolve(initial);
  return new Promise((resolve) => {
    let listening = false;
    const finish = (value: boolean) => {
      if (listening) {
        listening = false;
        observers.removeObserver(observer, "browser-delayed-startup-finished");
      }
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const observer: nsIObserver = {
      observe(subject) {
        if ((subject as unknown) !== win) return;
        finish(!signal.aborted && !win.closed && ready());
      },
    };
    const onAbort = () => finish(false);
    observers.addObserver(observer, "browser-delayed-startup-finished");
    listening = true;
    signal.addEventListener("abort", onAbort, { once: true });
    const afterRegistration = readiness();
    if (afterRegistration !== undefined) finish(afterRegistration);
  });
}
