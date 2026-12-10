// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import type { StatusbarTestWindow } from "./types.ts";
import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";

const area = "nora-statusbar";
const expectedWidgets = ["screenshot-button", "fullscreen-button"];
const browserWindow = window as unknown as StatusbarTestWindow;

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return;
    await new Promise((resolve) => browserWindow.setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for statusbar lifecycle: ${label}`);
}

async function waitForToolbarWidgets(
  win: StatusbarTestWindow,
  label: string,
): Promise<void> {
  await waitFor(() => {
    const toolbar = win.document.getElementById(area);
    return !!toolbar?.isConnected &&
      expectedWidgets.every((id) =>
        toolbar.querySelector(`[id="${id}"]`)?.isConnected
      );
  }, label);
}

function assertToolbarWidgets(win: StatusbarTestWindow, label: string): void {
  assertEquals(win.CustomizableUI.getAreaType(area), "toolbar", label);
  assert(win.CustomizableUI.areas.includes(area), `${label}: area is listed`);
  const toolbar = win.document.getElementById(area);
  assert(toolbar?.isConnected, `${label}: toolbar remains connected`);
  const placements = win.CustomizableUI.getWidgetIdsInArea(area);
  for (const id of expectedWidgets) {
    assert(placements.includes(id), `${label}: placement for ${id} survives`);
    assert(
      toolbar.querySelector(`[id="${id}"]`)?.isConnected,
      `${label}: real toolbar still contains ${id}`,
    );
  }
}

async function closeNativeWindow(win: StatusbarTestWindow): Promise<void> {
  let unloaded = false;
  const onUnload = () => unloaded = true;
  win.addEventListener("unload", onUnload, { once: true });
  try {
    win.close();
    await waitFor(() => win.closed && unloaded, "native unload completes");
    await new Promise((resolve) => browserWindow.setTimeout(resolve, 0));
  } finally {
    win.removeEventListener("unload", onUnload);
  }
}

async function testNativeOwnerClosePreservesArea(): Promise<void> {
  const hadPref = Services.prefs.prefHasUserValue("noraneko.statusbar.enable");
  const previous = Services.prefs.getBoolPref(
    "noraneko.statusbar.enable",
    false,
  );
  const originalPlacements = browserWindow.CustomizableUI.getWidgetIdsInArea(
    area,
  );
  const mainToolbar = document.getElementById(area);
  let first: StatusbarTestWindow | null = null;
  let survivor: StatusbarTestWindow | null = null;
  try {
    Services.prefs.setBoolPref("noraneko.statusbar.enable", true);
    first = browserWindow.OpenBrowserWindow();
    await waitFor(
      () =>
        !!first?.document.getElementById(area)?.querySelector(
          "#fullscreen-button",
        ),
      "first real window toolbar",
    );
    survivor = browserWindow.OpenBrowserWindow();
    await waitFor(
      () =>
        !!survivor?.document.getElementById(area)?.querySelector(
          "#fullscreen-button",
        ),
      "surviving real window toolbar",
    );
    await waitForToolbarWidgets(survivor, "before first owner close");
    assertToolbarWidgets(survivor, "before first owner close");
    await closeNativeWindow(first);
    assertToolbarWidgets(survivor, "after first owner close");
    assert(
      survivor.document.getElementById(area)!.getBoundingClientRect().height >
        0,
      "survivor's enabled toolbar remains visible",
    );

    await closeNativeWindow(survivor);
    assertToolbarWidgets(browserWindow, "remaining test browser");
    assertEquals(
      document.getElementById(area),
      mainToolbar,
      "native close preserves the remaining window's toolbar node",
    );
    assertEquals(
      JSON.stringify(browserWindow.CustomizableUI.getWidgetIdsInArea(area)),
      JSON.stringify(originalPlacements),
      "native close must not destroy process-wide saved placements",
    );
  } finally {
    if (first && !first.closed) first.close();
    if (survivor && !survivor.closed) survivor.close();
    if (hadPref) {
      Services.prefs.setBoolPref("noraneko.statusbar.enable", previous);
    } else {
      Services.prefs.clearUserPref("noraneko.statusbar.enable");
    }
  }
}

async function testEarlyUnloadEventPreservesSharedArea(): Promise<void> {
  const hadPref = Services.prefs.prefHasUserValue("noraneko.statusbar.enable");
  const previous = Services.prefs.getBoolPref(
    "noraneko.statusbar.enable",
    false,
  );
  const originalPlacements = browserWindow.CustomizableUI.getWidgetIdsInArea(
    area,
  );
  const originalFullscreenIndex = originalPlacements.indexOf(
    "fullscreen-button",
  );
  assert(
    originalFullscreenIndex !== -1,
    "fullscreen-button starts in the statusbar",
  );
  let movedFullscreen = false;
  let earlyUnload: StatusbarTestWindow | null = null;
  try {
    Services.prefs.setBoolPref("noraneko.statusbar.enable", true);
    browserWindow.CustomizableUI.moveWidgetWithinArea(
      "fullscreen-button",
      originalFullscreenIndex === 0 ? 1 : 0,
    );
    movedFullscreen = true;
    const customizedPlacements = browserWindow.CustomizableUI
      .getWidgetIdsInArea(area);

    earlyUnload = browserWindow.OpenBrowserWindow();
    await waitFor(
      () =>
        !!earlyUnload?.document.getElementById(area)?.querySelector(
          "#fullscreen-button",
        ),
      "early-unload real window toolbar",
    );
    const closingToolbar = earlyUnload.document.getElementById(area);
    assert(
      closingToolbar?.isConnected,
      "closing window's toolbar starts connected",
    );

    // Gecko can dispatch unload while window.closed is still false. The
    // statusbar teardown must not treat that as permission to destroy the
    // process-wide CustomizableUI area and its user placements.
    earlyUnload.dispatchEvent(new Event("unload"));
    await new Promise((resolve) => browserWindow.setTimeout(resolve, 0));

    assertEquals(
      closingToolbar.isConnected,
      false,
      "early unload runs the closing window's statusbar teardown",
    );
    await waitForToolbarWidgets(browserWindow, "after early unload event");
    assertToolbarWidgets(browserWindow, "after early unload event");
    assertEquals(
      JSON.stringify(browserWindow.CustomizableUI.getWidgetIdsInArea(area)),
      JSON.stringify(customizedPlacements),
      "early unload must not destroy customized process-wide placements",
    );
  } finally {
    if (earlyUnload && !earlyUnload.closed) {
      earlyUnload.close();
    }
    if (movedFullscreen) {
      browserWindow.CustomizableUI.moveWidgetWithinArea(
        "fullscreen-button",
        originalFullscreenIndex,
      );
    }
    if (hadPref) {
      Services.prefs.setBoolPref("noraneko.statusbar.enable", previous);
    } else {
      Services.prefs.clearUserPref("noraneko.statusbar.enable");
    }
    if (earlyUnload && !earlyUnload.closed) {
      await waitFor(() => earlyUnload?.closed === true, "early-unload close");
    }
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("window-lifecycle.test.ts", [{
    name:
      "native window close preserves surviving toolbar widgets and global area",
    fn: testNativeOwnerClosePreservesArea,
  }, {
    name: "early unload event preserves shared area and placements",
    fn: testEarlyUnloadEventPreservesSharedArea,
  }]);
}
