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
    const fixture = {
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
    };
    const retained = { ...fixture, id: "retained-panel" };
    const revoked = { ...fixture, id: "revoked-panel" };
    Services.prefs.setStringPref(
      prefs[1],
      JSON.stringify({ data: [fixture, retained, revoked] }),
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
            3,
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
        second.document.querySelectorAll(".sidebar-panel-browser").length === 3,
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
    const retainedHosts = [normal, second].map((w) =>
      w.document.getElementById("sidebar-panel-retained-panel")
    );
    for (const w of [normal, second]) {
      const button = w.document.querySelector(
        '[data-panel-id="retained-panel"]',
      );
      assert(button, "retained panel button exists");
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await waitFor(
        () => w.gFloorpPanelSidebarCurrentPanel === retained.id,
        "retained panel is selected",
      );
    }
    Services.prefs.setStringPref(
      prefs[1],
      JSON.stringify({ data: [retained, revoked] }),
    );
    for (const w of [normal, second]) {
      await waitFor(
        () =>
          !w.document.getElementById("sidebar-panel-popup-lifecycle-fixture"),
        "deleted background panel unloads",
      );
    }
    // Reorder and resize the retained panel while revoking the unopened host.
    Services.prefs.setStringPref(
      prefs[1],
      JSON.stringify({
        data: [{ ...revoked, loadAtStartupForBadges: false }, {
          ...retained,
          width: 420,
        }],
      }),
    );
    for (const [index, w] of [normal, second].entries()) {
      await waitFor(
        () => !w.document.getElementById("sidebar-panel-revoked-panel"),
        "revoked background panel unloads",
      );
      assertEquals(
        w.document.getElementById("sidebar-panel-retained-panel"),
        retainedHosts[index],
        "retained browser identity survives reconciliation",
      );
      assertEquals(
        w.gFloorpPanelSidebarCurrentPanel,
        retained.id,
        "retained selection survives reconciliation",
      );
      assertEquals(
        retainedHosts[index]?.hasAttribute("hidden"),
        false,
        "retained browser remains visible",
      );
    }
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

async function testQueuedChildRejectsChangedApproval(): Promise<void> {
  const name = "floorp.panelSidebar.data";
  const owned = Services.prefs.prefHasUserValue(name);
  const previous = Services.prefs.getStringPref(name, "{}");
  const enabledOwned = Services.prefs.prefHasUserValue(
    "floorp.panelSidebar.enabled",
  );
  const enabled = Services.prefs.getBoolPref(
    "floorp.panelSidebar.enabled",
    true,
  );
  const offline = Services.io.offline;
  const manageOfflineStatus = Services.io.manageOfflineStatus;
  const original = {
    id: "queued-approval",
    type: "web",
    url: "https://web.whatsapp.com/",
    userContextId: 0,
    width: 300,
    icon: null,
    zoomLevel: null,
    userAgent: null,
    extensionId: null,
    loadAtStartupForBadges: true,
  };
  const identity = JSON.stringify([original.type, original.url, 0]);
  let child: XULBrowserElement | null = null;
  try {
    Services.io.manageOfflineStatus = false;
    Services.io.offline = true;
    for (
      const changed of [
        { ...original, url: "https://chat.google.com/" },
        { ...original, userContextId: 1 },
        { ...original, loadAtStartupForBadges: false },
      ]
    ) {
      Services.prefs.setBoolPref("floorp.panelSidebar.enabled", true);
      // Host approval was captured before this edit. The child starts later.
      Services.prefs.setStringPref(name, JSON.stringify({ data: [changed] }));
      child = document.createXULElement(
        "browser",
      ) as unknown as XULBrowserElement;
      child.setAttribute("data-panel-background-only", "true");
      child.setAttribute("width", "400");
      child.setAttribute("height", "400");
      child.setAttribute(
        "src",
        `chrome://browser/content/browser.xhtml?floorpWebPanelId=${original.id}&floorpWebPanelIdentity=${
          encodeURIComponent(identity)
        }&floorpWebPanelStartupOnly=true`,
      );
      const parent = document.getElementById("panel-sidebar-browser-box");
      assert(parent, "test uses a real embedded chrome browser host");
      parent.appendChild(child);
      const host = child;
      await waitFor(() => !!host.contentWindow, "embedded queued child window");
      const owner = ChromeUtils.waiveXrays(host.contentWindow) as PopupWindow;
      await waitFor(
        () => !!owner.floorpWebPanelWindow && !!owner.gBrowser?.selectedBrowser,
        "queued child module and content tab initialization",
      );
      for (let sample = 0; sample < 30; sample++) {
        assertEquals(
          owner.floorpWebPanelContentBrowser,
          undefined,
          "changed approval never prepares a content browser",
        );
        assertEquals(
          owner.gBrowser?.selectedBrowser?.currentURI?.spec,
          "about:blank",
          "queued child does not navigate to the edited destination",
        );
        await new Promise<void>((resolve) =>
          globalThis.setTimeout(resolve, 50)
        );
      }
      child.remove();
      child = null;
    }
  } finally {
    child?.remove();
    if (owned) Services.prefs.setStringPref(name, previous);
    else Services.prefs.clearUserPref(name);
    if (enabledOwned) {
      Services.prefs.setBoolPref("floorp.panelSidebar.enabled", enabled);
    } else Services.prefs.clearUserPref("floorp.panelSidebar.enabled");
    Services.io.offline = offline;
    Services.io.manageOfflineStatus = manageOfflineStatus;
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("panelSidebarPopupLifecycle.test.ts", [{
    name: "native payment popup does not preload messaging panels",
    fn: testPaymentPopupDoesNotPreloadSidebar,
  }, {
    name: "queued child rejects changed destination, container, or consent",
    fn: testQueuedChildRejectsChangedApproval,
  }]);
}
