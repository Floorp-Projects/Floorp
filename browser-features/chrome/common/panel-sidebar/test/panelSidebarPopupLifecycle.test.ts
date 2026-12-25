// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";

import type { PopupWindow } from "./types.ts";

async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (check()) return;
    await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for native popup startup");
}

async function testPaymentPopupDoesNotPreloadSidebar(): Promise<void> {
  const prefs = ["floorp.panelSidebar.enabled", "floorp.panelSidebar.data"];
  const previous = prefs.map((name) => ({
    name,
    owned: Services.prefs.prefHasUserValue(name),
    value: name.endsWith("enabled")
      ? Services.prefs.getBoolPref(name, true)
      : Services.prefs.getStringPref(name, "{}"),
  }));
  let popup: PopupWindow | null = null;
  try {
    Services.prefs.setBoolPref(prefs[0], true);
    Services.prefs.setStringPref(
      prefs[1],
      JSON.stringify({
        data: [{
          id: "popup-lifecycle-fixture",
          type: "web",
          url: "about:blank",
          width: 300,
          userContextId: 0,
          loadAtStartupForBadges: true,
        }],
      }),
    );
    popup = Services.ww.openWindow(
      window as unknown as mozIDOMWindowProxy,
      "chrome://browser/content/browser.xhtml",
      "_blank",
      "chrome,dialog=no,all=no,location=yes,width=420,height=500",
      // WindowWatcher accepts a null argument list; the generated IDL type
      // does not currently include that nullable case.
      null as unknown as nsISupports,
    ) as PopupWindow;
    const owner = popup;
    await waitFor(() => !!owner.gBrowser?.selectedBrowser);
    await owner.delayedStartupPromise;
    assertEquals(
      owner.toolbar.visible,
      false,
      "fixture is a native script popup",
    );
    // Allow delayed feature initialization to finish; the configured startup
    // panel must still never create nested browser chrome in this window.
    await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 500));
    assertEquals(
      owner.document.querySelectorAll(".sidebar-panel-browser").length,
      0,
      "payment popups must not inherit or preload messaging panels",
    );
    assert(
      owner.gBrowser?.selectedBrowser,
      "native popup content browser remains available",
    );
  } finally {
    popup?.close();
    for (const saved of previous) {
      if (!saved.owned) Services.prefs.clearUserPref(saved.name);
      else if (typeof saved.value === "boolean") {
        Services.prefs.setBoolPref(saved.name, saved.value);
      } else Services.prefs.setStringPref(saved.name, saved.value);
    }
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("panelSidebarPopupLifecycle.test.ts", [{
    name: "native payment popup does not preload messaging panels",
    fn: testPaymentPopupDoesNotPreloadSidebar,
  }]);
}
