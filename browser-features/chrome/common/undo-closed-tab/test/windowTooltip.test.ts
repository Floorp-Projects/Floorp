// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";

const id = "undo-closed-tab-tooltip";

function tooltip(win: Window) {
  const doc = win.document;
  const button = doc.getElementById("undo-closed-tab");
  assert(button?.isConnected, "real toolbar button");
  assertEquals(button?.getAttribute("tooltip"), id, "tooltip reference");
  const labels = doc.querySelectorAll("#" + id);
  assertEquals(labels.length, 1, "one tooltip in the button's document");
  const label = labels[0];
  assert(
    label.parentElement === doc.getElementById("mainPopupSet"),
    "mounted in local popup set",
  );
  assert(!!label.getAttribute("label"), "nonempty localized tooltip");
  return label;
}

async function testWindowTooltip() {
  const original = tooltip(window);
  const started = Promise.withResolvers<void>();
  const topic = "browser-delayed-startup-finished";
  const peer = (window as unknown as { OpenBrowserWindow(): Window })
    .OpenBrowserWindow();
  const ready = (subject: unknown) => {
    if (subject === peer) started.resolve();
  };
  const deadline = globalThis.setTimeout(
    () => started.reject(new Error("Missing peer startup")),
    20000,
  );
  Services.obs.addObserver(ready, topic);
  try {
    await started.promise;
    const other = tooltip(peer);
    assert(other !== original, "two independent tooltip nodes");
    assert(tooltip(window) === original, "original node unchanged");
    const closed = Promise.withResolvers<void>();
    peer.addEventListener("unload", () => closed.resolve(), { once: true });
    peer.close();
    await closed.promise;
    assert(!other.isConnected, "the retired tooltip was removed");
    assert(
      tooltip(window) === original,
      "surviving window still owns its label",
    );
  } finally {
    globalThis.clearTimeout(deadline);
    Services.obs.removeObserver(ready, topic);
    if (!peer.closed) peer.close();
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("windowTooltip.test.ts", [{
    name:
      "a toolbar created by another window uses the target document for its tooltip",
    fn: testWindowTooltip,
  }]);
}
