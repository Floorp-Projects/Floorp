// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";

import type { PopupWindow } from "./types.ts";

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 600; attempt++) {
    if (check()) return;
    await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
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
  let control: PopupWindow | null = null;
  let secondControl: PopupWindow | null = null;
  const offline = Services.io.offline;
  const manageOfflineStatus = Services.io.manageOfflineStatus;
  try {
    // Browser-creation test only: use an eligible destination while completely
    // disabling network access. No signed-in account or external response is
    // needed; the embedded browser must still be created in the control.
    Services.io.manageOfflineStatus = false;
    Services.io.offline = true;
    Services.prefs.setBoolPref(prefs[0], true);
    Services.prefs.setStringPref(
      prefs[1],
      JSON.stringify({
        data: [{
          id: "popup-lifecycle-fixture",
          type: "web",
          url: "https://web.whatsapp.com/",
          icon: null,
          zoomLevel: null,
          userAgent: null,
          extensionId: null,
          width: 300,
          userContextId: 0,
          loadAtStartupForBadges: true,
        }],
      }),
    );
    control = Services.ww.openWindow(
      window as unknown as mozIDOMWindowProxy,
      "chrome://browser/content/browser.xhtml",
      "_blank",
      "chrome,dialog=no,all=yes,toolbar=yes,menubar=yes,location=yes,width=700,height=600",
      null as unknown as nsISupports,
    ) as PopupWindow;
    const normal = ChromeUtils.waiveXrays(control) as PopupWindow;
    await waitFor(
      () => !!normal.gBrowserInit?.delayedStartupFinished,
      "normal delayed startup",
    );
    try {
      await waitFor(
        () =>
          normal.document.querySelectorAll(".sidebar-panel-browser").length ===
            1,
        "eligible normal-window startup panel",
      );
    } catch (error) {
      throw new Error(
        `${error}; toolbar=${normal.toolbar.visible}; box=${!!normal.document
          .getElementById("panel-sidebar-box")}; pref=${
          Services.prefs.getStringPref(prefs[1])
        }`,
      );
    }
    assertEquals(normal.toolbar.visible, true, "ordinary window control");
    assert(
      normal.document.getElementById("sidebar-panel-popup-lifecycle-fixture"),
      "the same eligible startup panel is actually mounted in a normal window",
    );
    const embedded = normal.document.getElementById(
      "sidebar-panel-popup-lifecycle-fixture",
    ) as unknown as XULBrowserElement;
    await waitFor(
      () =>
        !!ChromeUtils.waiveXrays(embedded.contentWindow)
          ?.floorpWebPanelContentBrowser,
      "embedded child content browser initialization",
    );
    secondControl = Services.ww.openWindow(
      window as unknown as mozIDOMWindowProxy,
      "chrome://browser/content/browser.xhtml",
      "_blank",
      "chrome,dialog=no,all=yes,toolbar=yes,menubar=yes,location=yes,width=700,height=600",
      null as unknown as nsISupports,
    ) as PopupWindow;
    const second = ChromeUtils.waiveXrays(secondControl) as PopupWindow;
    await waitFor(
      () =>
        second.document.querySelectorAll(".sidebar-panel-browser").length === 1,
      "second owning window preloads the panel",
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
    const owner = ChromeUtils.waiveXrays(popup) as PopupWindow;
    await waitFor(
      () => !!owner.gBrowserInit?.delayedStartupFinished,
      "popup delayed startup",
    );
    await owner.delayedStartupPromise;
    assertEquals(
      owner.toolbar.visible,
      false,
      "fixture is a native script popup",
    );
    await owner.SidebarController?.promiseInitialized;
    // Check throughout a bounded observation interval after native startup,
    // rather than taking a single sample before delayed mounting can occur.
    for (let sample = 0; sample < 40; sample++) {
      assertEquals(
        owner.document.querySelectorAll(".sidebar-panel-browser").length,
        0,
        "no delayed startup browser may appear in the popup",
      );
      await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 50));
    }
    assertEquals(
      owner.document.querySelectorAll(".sidebar-panel-browser").length,
      0,
      "payment popups must not inherit or preload messaging panels",
    );
    assert(
      owner.gBrowser?.selectedBrowser,
      "native popup content browser remains available",
    );
    Services.prefs.setStringPref(prefs[1], '{"data":[]}');
    await waitFor(
      () =>
        normal.document.querySelectorAll(".sidebar-panel-browser").length === 0,
      "Hub deletion to unload the preloaded control browser",
    );
    await waitFor(
      () =>
        second.document.querySelectorAll(".sidebar-panel-browser").length === 0,
      "Hub deletion to unload the other owning window",
    );
  } finally {
    popup?.close();
    control?.close();
    secondControl?.close();
    Services.io.offline = offline;
    Services.io.manageOfflineStatus = manageOfflineStatus;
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
