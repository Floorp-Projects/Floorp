// SPDX-License-Identifier: MPL-2.0

import { launchDevPorts } from "#modules/common/dev-port-offset.ts";
import { createSignal } from "solid-js";
import type { ModalActorLike } from "./modalManager.tsx";

export const modalChildURL = import.meta.env.DEV
  ? launchDevPorts().httpOrigin("modalChild", "/")
  : "chrome://noraneko-modal-child/content/index.html";

// Each unused remote browser can retain an entire closed chrome window.
// Only the first request mounts it. Later requests can reuse the child.
const [modalBrowserRequested, requestBrowser] = createSignal(false);
export { modalBrowserRequested };

export function getModalActor(
  signal: AbortSignal,
): Promise<ModalActorLike | null> {
  if (signal.aborted) return Promise.resolve(null);
  const container = document.getElementById("modal-parent-container");
  if (!container) return Promise.resolve(null);
  requestBrowser(true);

  return new Promise((resolve) => {
    let finished = false;
    let progress: nsIWebProgress | undefined;
    const observer = new MutationObserver(check);
    const listener: nsIWebProgressListener = {
      onProgressChange() {},
      onStatusChange() {},
      onSecurityChange() {},
      onContentBlockingEvent() {},
      onLocationChange: check,
      onStateChange: check,
      QueryInterface: ChromeUtils.generateQI([
        "nsIWebProgressListener",
        "nsISupportsWeakReference",
      ]),
    };
    function cancel() {
      finish(null);
    }
    function finish(actor: ModalActorLike | null) {
      if (finished) return;
      finished = true;
      signal.removeEventListener("abort", cancel);
      globalThis.removeEventListener("unload", cancel);
      container?.removeEventListener("XULFrameLoaderCreated", check, true);
      observer.disconnect();
      try {
        progress?.removeProgressListener(listener);
      } catch {
        // The loader may already have been destroyed.
      }
      resolve(actor);
    }
    function check() {
      if (finished) return;
      if (signal.aborted || !container?.isConnected) return cancel();
      const browser = container.querySelector<XULBrowserElement>(
        "#modal-child-browser",
      );
      if (!browser) return;
      try {
        const current = browser.browsingContext?.currentWindowGlobal;
        if (current?.documentURI?.spec === modalChildURL) {
          finish(current.getActor("NRChromeModal"));
          return;
        }
        const next = browser.webProgress;
        if (next && next !== progress) {
          progress?.removeProgressListener(listener);
          progress = next;
          progress.addProgressListener(
            listener,
            (Ci.nsIWebProgress.NOTIFY_LOCATION ?? 0) |
              (Ci.nsIWebProgress.NOTIFY_STATE_DOCUMENT ?? 0),
          );
          check();
        }
      } catch {
        cancel();
      }
    }
    signal.addEventListener("abort", cancel, { once: true });
    globalThis.addEventListener("unload", cancel, { once: true });
    container.addEventListener("XULFrameLoaderCreated", check, true);
    observer.observe(container, { childList: true });
    check();
  });
}
