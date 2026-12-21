// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  isFloating,
  isPanelSidebarEnabled,
  panelSidebarConfig,
  panelSidebarData,
  selectedPanelId,
  setIsFloating,
  setIsPanelSidebarEnabled,
  setPanelSidebarConfig,
  setPanelSidebarData,
  setSelectedPanelId,
} from "../data/data.ts";
import { PanelNavigator } from "../panel-navigator.ts";
import { getFloatingAutoHeight } from "../components/floating.tsx";
import { gFlexOrder } from "../../flex-order/flex-order.tsx";
import {
  assert,
  assertApprox,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";

const testPanelId = "sidebar-layout-regression";
const nextFrame = () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });

function element(id: string): HTMLElement {
  const result = document.getElementById(id);
  assert(result, `#${id} should exist`);
  return result as unknown as HTMLElement;
}

async function withPanel(test: () => Promise<void>): Promise<void> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar should be initialized");
  const config = panelSidebarConfig();
  const panels = panelSidebarData();
  const selected = selectedPanelId();
  const floating = isFloating();
  try {
    setIsFloating(false);
    setPanelSidebarData([...panels, {
      id: testPanelId,
      type: "web",
      url: "about:blank",
      width: 400,
      icon: undefined,
      userContextId: undefined,
      zoomLevel: undefined,
      userAgent: undefined,
      extensionId: undefined,
    }]);
    controller.changePanel(testPanelId);
    await nextFrame();
    await test();
  } finally {
    controller.unloadPanel(testPanelId);
    setPanelSidebarData(panels);
    setPanelSidebarConfig(config);
    gFlexOrder.applyFlexOrder(config.position_start);
    if (selected) controller.changePanel(selected);
    setIsFloating(floating);
  }
}

async function testWebPanelViewport(): Promise<void> {
  await withPanel(async () => {
    const browser = element(`sidebar-panel-${testPanelId}`) as unknown as {
      browsingContext: { associatedWindow: Window & typeof globalThis };
      getBoundingClientRect(): DOMRect;
    };
    let child: (Window & typeof globalThis) | undefined;
    for (let attempt = 0; attempt < 200; attempt++) {
      child = browser.browsingContext?.associatedWindow;
      if (child?.document.getElementById("floorp-webpanel-styles")) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert(
      child && child.document.getElementById("floorp-webpanel-styles"),
      "web panel should initialize",
    );
    for (const width of [225, 400, 600]) {
      element("panel-sidebar-box").style.width = `${width}px`;
      await nextFrame();
      assertApprox(
        child.document.documentElement.getBoundingClientRect().width,
        browser.getBoundingClientRect().width,
        1,
        `child viewport should fit its ${width}px panel instead of the taskbar window minimum`,
      );
    }
  });
}

async function testCompletedResizePersists(): Promise<void> {
  await withPanel(async () => {
    const controller = PanelNavigator.gPanelSidebar!;
    for (const atEnd of [false, true]) {
      setPanelSidebarConfig((config) => ({ ...config, position_start: atEnd }));
      await nextFrame();
      const box = element("panel-sidebar-box");
      box.style.width = "475px";
      // Gecko dispatches command after committing mouse or keyboard resizing.
      element("panel-sidebar-splitter").dispatchEvent(new Event("command"));
      const savedWidth = Math.round(box.getBoundingClientRect().width);
      assertEquals(
        controller.getPanelData(testPanelId)?.width,
        savedWidth,
        "completed resize should update panel data",
      );
      const saved = JSON.parse(
        Services.prefs.getStringPref("floorp.panelSidebar.data"),
      ) as { data: { id: string; width: number }[] };
      assertEquals(
        saved.data.find((panel) => panel.id === testPanelId)?.width,
        savedWidth,
        "completed width should be persisted in preferences",
      );
      controller.changePanel(testPanelId);
      await nextFrame();
      controller.saveCurrentSidebarWidth();
      assertEquals(
        controller.getPanelData(testPanelId)?.width,
        savedWidth,
        "hidden panel must not save zero width",
      );
      controller.changePanel(testPanelId);
      await nextFrame();
      assertApprox(
        box.getBoundingClientRect().width,
        savedWidth,
        1,
        "reopening should restore width",
      );
      controller.unloadPanel(testPanelId);
      controller.changePanel(testPanelId);
      await nextFrame();
      assertApprox(
        box.getBoundingClientRect().width,
        savedWidth,
        1,
        "recreating a panel should restore width",
      );
    }
  });
}

async function testExternalPreferenceRoundTrip(): Promise<void> {
  async function waitFor(
    ready: () => boolean,
    description: string,
    timeoutMs = 15_000,
  ): Promise<void> {
    const end = performance.now() + timeoutMs;
    while (!ready() && performance.now() < end) {
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
    assert(ready(), description);
  }

  const pref = "floorp.panelSidebar.enabled";
  const vertical = "sidebar.verticalTabs";
  const saved = [pref, vertical].map((name) => ({
    name,
    present: Services.prefs.prefHasUserValue(name),
    value: Services.prefs.getBoolPref(name, false),
  }));
  const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
    "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  ) as { PrivateBrowsingUtils: { isWindowPrivate(win: Window): boolean } };
  const other = (globalThis as unknown as {
    OpenBrowserWindow(options: { private: boolean }): Window & {
      gBrowserInit?: { delayedStartupFinished: boolean };
    };
  }).OpenBrowserWindow({ private: true });
  try {
    await waitFor(
      () => Boolean(other.gBrowserInit?.delayedStartupFinished),
      "private window finishes startup",
      30_000,
    );
    assert(PrivateBrowsingUtils.isWindowPrivate(other), "private window");
    Services.prefs.setBoolPref(vertical, true);
    for (const enabled of [true, false, true, false, true]) {
      // Write through the external API, including duplicates before paint.
      Services.prefs.setBoolPref(pref, enabled);
      Services.prefs.setBoolPref(pref, enabled);
      await waitFor(
        () =>
          isPanelSidebarEnabled() === enabled &&
          [document, other.document].every((doc) =>
            Boolean(doc.getElementById("panel-sidebar-select-box")) === enabled &&
            doc.getElementById("sidebar-container") !== null
          ),
        `both rails follow ${enabled} while preserving vertical tabs`,
      );
      assertEquals(Services.prefs.getBoolPref(pref), enabled, "stored value");
      assert(Services.prefs.getBoolPref(vertical), "vertical tabs stay on");
    }
  } finally {
    other.close();
    for (const { name, present, value } of saved) {
      if (present) Services.prefs.setBoolPref(name, value);
      else Services.prefs.clearUserPref(name);
    }
    await nextFrame();
  }
}

async function testFeatureToggleWithVerticalTabs(): Promise<void> {
  await withPanel(async () => {
    const root = document.documentElement;
    const verticalPref = "sidebar.verticalTabs";
    const hadVerticalPref = Services.prefs.prefHasUserValue(verticalPref);
    const savedVerticalPref = Services.prefs.getBoolPref(verticalPref, false);
    const enabled = isPanelSidebarEnabled();
    try {
      Services.prefs.setBoolPref(verticalPref, true);
      await nextFrame();
      assert(
        root.hasAttribute("sidebar-mode") ||
          document.getElementById("sidebar-container") !== null,
        "Firefox sidebar should remain initialized with vertical tabs",
      );

      for (const atEnd of [false, true]) {
        setPanelSidebarConfig((config) => ({
          ...config,
          position_start: atEnd,
        }));
        gFlexOrder.applyFlexOrder(atEnd);
        await nextFrame();

        setIsPanelSidebarEnabled(false);
        await nextFrame();
        assertEquals(
          document.getElementById("panel-sidebar-select-box"),
          null,
          "disabling should remove only Floorp's panel sidebar",
        );
        assert(
          document.getElementById("sidebar-container") !== null,
          "disabling Floorp's panel sidebar must preserve Firefox vertical tabs",
        );

        setIsPanelSidebarEnabled(true);
        await nextFrame();
        element("panel-sidebar-select-box");
        element("panel-sidebar-box");
        element(`sidebar-panel-${testPanelId}`);
        assert(
          document.getElementById("sidebar-container") !== null,
          "re-enabling Floorp's panel sidebar must preserve Firefox vertical tabs",
        );
      }
    } finally {
      setIsPanelSidebarEnabled(enabled);
      if (hadVerticalPref) {
        Services.prefs.setBoolPref(verticalPref, savedVerticalPref);
      } else {
        Services.prefs.clearUserPref(verticalPref);
      }
    }
  });
}

async function testFloatingFeatureToggleRestoresBehavior(): Promise<void> {
  await withPanel(async () => {
    const enabled = isPanelSidebarEnabled();
    try {
      setPanelSidebarConfig((config) => ({
        ...config,
        floatingWidth: 520,
        floatingHeight: 300,
        floatingPositionLeft: 40,
        floatingPositionTop: 60,
      }));
      setIsFloating(true);
      await nextFrame();
      const originalBox = element("panel-sidebar-box");

      setIsPanelSidebarEnabled(false);
      await nextFrame();
      assertEquals(
        document.getElementById("panel-sidebar-box"),
        null,
        "disabling should unmount the floating panel",
      );

      setIsPanelSidebarEnabled(true);
      await nextFrame();
      const restoredBox = element("panel-sidebar-box");
      assert(
        restoredBox !== originalBox,
        "re-enabling should mount a new floating panel element",
      );
      assertApprox(
        restoredBox.getBoundingClientRect().width,
        520,
        1,
        "re-enabled floating panel should restore its width",
      );
      assertApprox(
        restoredBox.getBoundingClientRect().height,
        300,
        1,
        "re-enabled floating panel should restore its height",
      );

      const header = element("panel-sidebar-header");
      assertEquals(
        header.style.getPropertyValue("cursor"),
        "move",
        "re-enabled floating panel should restore header dragging",
      );
      const before = restoredBox.getBoundingClientRect();
      header.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          clientX: before.left + 10,
          clientY: before.top + 10,
          screenX: before.left + 10,
          screenY: before.top + 10,
        }),
      );
      document.dispatchEvent(
        new MouseEvent("mousemove", {
          clientX: before.left + 30,
          clientY: before.top + 25,
          screenX: before.left + 30,
          screenY: before.top + 25,
        }),
      );
      await nextFrame();
      document.dispatchEvent(new MouseEvent("mouseup"));
      assert(
        (panelSidebarConfig().floatingPositionLeft ?? before.left) >
          before.left,
        "re-enabled floating panel header should remain draggable",
      );
    } finally {
      setIsFloating(false);
      setIsPanelSidebarEnabled(enabled);
      await nextFrame();
    }
  });
}

async function testHoverAnchor(): Promise<void> {
  await withPanel(async () => {
    const root = document.documentElement;
    const launcher = element("sidebar-container");
    const savedRoot = root.hasAttribute("sidebar-expand-on-hover");
    const savedEnd = launcher.hasAttribute("sidebar-positionend");
    const savedExpanded = launcher.hasAttribute("sidebar-launcher-expanded");
    const pref = "sidebar.position_start";
    const hadPref = Services.prefs.prefHasUserValue(pref);
    const savedPref = Services.prefs.getBoolPref(pref, true);
    const verticalPref = "sidebar.verticalTabs";
    const hadVerticalPref = Services.prefs.prefHasUserValue(verticalPref);
    const savedVerticalPref = Services.prefs.getBoolPref(verticalPref, false);
    const sidebar = (globalThis as unknown as {
      SidebarController: {
        setPosition(): void;
        waitUntilStable(): Promise<unknown>;
      };
    }).SidebarController;
    try {
      Services.prefs.setBoolPref(verticalPref, true);
      await nextFrame();
      root.setAttribute("sidebar-expand-on-hover", "");
      for (const firefoxAtStart of [true, false]) {
        Services.prefs.setBoolPref(pref, firefoxAtStart);
        sidebar.setPosition();
        await sidebar.waitUntilStable();
        for (const floorpAtEnd of [false, true]) {
          setPanelSidebarConfig((config) => ({
            ...config,
            position_start: floorpAtEnd,
          }));
          gFlexOrder.applyFlexOrder(floorpAtEnd);
          for (const open of [true, false]) {
            setSelectedPanelId(open ? testPanelId : null);
            launcher.removeAttribute("sidebar-launcher-expanded");
            await nextFrame();
            const collapsed = launcher.getBoundingClientRect();
            launcher.setAttribute("sidebar-launcher-expanded", "");
            await nextFrame();
            const expanded = launcher.getBoundingClientRect();
            assertApprox(
              firefoxAtStart ? expanded.left : expanded.right,
              firefoxAtStart ? collapsed.left : collapsed.right,
              1,
              `hover anchor should stay put: Firefox start=${firefoxAtStart}, Floorp end=${floorpAtEnd}, open=${open}`,
            );
            launcher.removeAttribute("sidebar-launcher-expanded");
            await nextFrame();
            const browser = element("browser");
            const browserRect = browser.getBoundingClientRect();
            const panelRects = [
              "panel-sidebar-select-box",
              "panel-sidebar-box",
              "panel-sidebar-splitter",
            ].flatMap((id) => {
              const panelElement = document.getElementById(id);
              if (!panelElement) return [];
              const style = getComputedStyle(panelElement);
              if (
                !style || style.display === "none" ||
                style.position === "absolute" || style.position === "fixed"
              ) return [];
              return [panelElement.getBoundingClientRect()];
            });
            const occupiedEdge = floorpAtEnd
              ? Math.min(browserRect.right, ...panelRects.map((r) => r.left))
              : Math.max(browserRect.left, ...panelRects.map((r) => r.right));
            const occupiedWidth = floorpAtEnd
              ? browserRect.right - occupiedEdge
              : occupiedEdge - browserRect.left;
            const property = floorpAtEnd
              ? "--floorp-panel-end-width"
              : "--floorp-panel-start-width";
            assertApprox(
              parseFloat(browser.style.getPropertyValue(property)),
              occupiedWidth,
              1,
              "hover offset should refresh after the launcher collapses",
            );
          }
        }
      }
    } finally {
      if (hadPref) Services.prefs.setBoolPref(pref, savedPref);
      else Services.prefs.clearUserPref(pref);
      if (hadVerticalPref) {
        Services.prefs.setBoolPref(verticalPref, savedVerticalPref);
      } else Services.prefs.clearUserPref(verticalPref);
      sidebar.setPosition();
      root.toggleAttribute("sidebar-expand-on-hover", savedRoot);
      launcher.toggleAttribute("sidebar-positionend", savedEnd);
      launcher.toggleAttribute("sidebar-launcher-expanded", savedExpanded);
      await sidebar.waitUntilStable();
    }
  });
}

function resizeFloatingHandle(
  id: string,
  deltaX: number,
  deltaY: number,
): void {
  const handle = element(id);
  const rect = handle.getBoundingClientRect();
  const clientX = rect.left + rect.width / 2;
  const clientY = rect.top + rect.height / 2;
  handle.dispatchEvent(
    new MouseEvent("mousedown", {
      bubbles: true,
      // Embedded documents can report client coordinates in the wrong viewport.
      clientX: 0,
      clientY: 0,
      screenX: clientX,
      screenY: clientY,
    }),
  );
  // Release before the queued frame to cover short drags as well.
  document.dispatchEvent(
    new MouseEvent("mousemove", {
      clientX: 0,
      clientY: 0,
      screenX: clientX + deltaX,
      screenY: clientY + deltaY,
    }),
  );
  document.dispatchEvent(new MouseEvent("mouseup"));
}

function assertDockedWidth(width: number): void {
  assertEquals(
    PanelNavigator.gPanelSidebar!.getPanelData(testPanelId)?.width,
    width,
    "floating resize must preserve the docked width, including the global-width sentinel",
  );
  const saved = JSON.parse(
    Services.prefs.getStringPref("floorp.panelSidebar.data"),
  ) as { data: { id: string; width: number }[] };
  assertEquals(
    saved.data.find((panel) => panel.id === testPanelId)?.width,
    width,
    "persisted docked width should remain independent of floating dimensions",
  );
}

async function testFloatingResizePersists(): Promise<void> {
  await withPanel(async () => {
    setPanelSidebarConfig((config) => ({
      ...config,
      floatingWidth: 500,
      floatingHeight: 300,
      floatingPositionLeft: 100,
      floatingPositionTop: 60,
    }));
    setIsFloating(true);
    await nextFrame();
    const box = element("panel-sidebar-box");
    const before = box.getBoundingClientRect();
    resizeFloatingHandle("floating-splitter-right", 60, 0);
    const width = box.getBoundingClientRect().width;
    assertApprox(
      width,
      before.width + 60,
      1,
      "floating resize should flush the final frame",
    );
    assertApprox(
      panelSidebarConfig().floatingWidth ?? 0,
      width,
      1,
      "floating configuration should persist the final width",
    );
    assertDockedWidth(400);
    resizeFloatingHandle("floating-splitter-corner-bottomright", 20, 30);
    assertApprox(
      panelSidebarConfig().floatingWidth ?? 0,
      width + 20,
      1,
      "diagonal resize should save floating width",
    );
    assertApprox(
      panelSidebarConfig().floatingHeight ?? 0,
      before.height + 30,
      1,
      "diagonal resize should save floating height",
    );
    assertDockedWidth(400);
    await nextFrame();
    const browser = element("browser");
    const property = panelSidebarConfig().position_start
      ? "--floorp-panel-end-width"
      : "--floorp-panel-start-width";
    assertApprox(
      parseFloat(browser.style.getPropertyValue(property)),
      element("panel-sidebar-select-box").getBoundingClientRect().width,
      1,
      "floating panel should not reserve space for the hover launcher",
    );
  });
}

async function testVerticalFloatingResizePreservesGlobalWidth(): Promise<void> {
  await withPanel(async () => {
    const controller = PanelNavigator.gPanelSidebar!;
    setPanelSidebarData((panels) =>
      panels.map((panel) =>
        panel.id === testPanelId ? { ...panel, width: 0 } : panel
      )
    );
    setPanelSidebarConfig((config) => ({
      ...config,
      globalWidth: 400,
      floatingWidth: 520,
      floatingHeight: 300,
    }));
    setIsFloating(true);
    await nextFrame();
    resizeFloatingHandle("floating-splitter-bottom", 0, 40);
    assertDockedWidth(0);
    assertApprox(
      panelSidebarConfig().floatingWidth ?? 0,
      520,
      1,
      "vertical resize should keep the floating width",
    );
    assertApprox(
      panelSidebarConfig().floatingHeight ?? 0,
      340,
      1,
      "vertical resize should persist the final height",
    );
    setIsFloating(false);
    setPanelSidebarConfig((config) => ({ ...config, globalWidth: 450 }));
    controller.changePanel(testPanelId);
    controller.changePanel(testPanelId);
    await nextFrame();
    assertApprox(
      element("panel-sidebar-box").getBoundingClientRect().width,
      450,
      1,
      "default panel should continue following global width",
    );
    setIsFloating(true);
    await nextFrame();
    assertApprox(
      element("panel-sidebar-box").getBoundingClientRect().width,
      520,
      1,
      "floating width should remain independent of global width",
    );
    assertDockedWidth(0);
  });
}

/**
 * Verifies that the automatic floating height keeps the bottom resize handle
 * inside the browser area when no saved floating geometry exists.
 */
async function testFloatingAutoHeightStaysInBrowser(): Promise<void> {
  assertEquals(
    getFloatingAutoHeight(1710),
    1539,
    "automatic floating height should use the 90% resize limit on tall windows",
  );
  assertEquals(
    getFloatingAutoHeight(1000),
    880,
    "automatic floating height should preserve the default margins below the cap",
  );
  assertEquals(
    getFloatingAutoHeight(300),
    200,
    "automatic floating height should keep the minimum height on short windows",
  );
  await withPanel(async () => {
    setPanelSidebarConfig((config) => {
      const next = { ...config };
      delete next.floatingWidth;
      delete next.floatingHeight;
      delete next.floatingPositionLeft;
      delete next.floatingPositionTop;
      return next;
    });
    setIsFloating(true);
    await nextFrame();
    const panel = element("panel-sidebar-box").getBoundingClientRect();
    const browser = element("browser").getBoundingClientRect();
    const expectedHeight = getFloatingAutoHeight(browser.height);
    assertApprox(
      panel.height,
      expectedHeight,
      1,
      "automatic floating height should account for the default top position and resize limit",
    );
    assert(
      panel.bottom <= browser.bottom + 1,
      "automatic floating height should keep the bottom resize handle visible",
    );
  });
}

/**
 * Verifies that the default right-side floating position accounts for a saved
 * floating width rather than the smaller docked width it replaces.
 */
async function testFloatingDefaultRightPositionUsesStoredWidth(): Promise<
  void
> {
  await withPanel(async () => {
    element("panel-sidebar-box").style.width = "325px";
    setPanelSidebarConfig((config) => {
      const next = {
        ...config,
        position_start: false,
        floatingWidth: 400,
        floatingHeight: 300,
      };
      delete next.floatingPositionLeft;
      delete next.floatingPositionTop;
      return next;
    });
    setIsFloating(true);
    await nextFrame();
    const panel = element("panel-sidebar-box").getBoundingClientRect();
    const browser = element("browser").getBoundingClientRect();
    assert(
      panel.right <= browser.right + 1,
      "default right-side floating position should keep the panel inside the browser",
    );
  });
}

/**
 * Verifies that restoring a resized floating panel without a saved position
 * clamps the default top position so the bottom edge stays reachable.
 */
async function testFloatingRestoredHeightClampsDefaultTop(): Promise<void> {
  await withPanel(async () => {
    const browser = element("browser").getBoundingClientRect();
    setPanelSidebarConfig((config) => {
      const next = {
        ...config,
        floatingWidth: 400,
        floatingHeight: browser.height - 50,
      };
      delete next.floatingPositionLeft;
      delete next.floatingPositionTop;
      return next;
    });
    setIsFloating(true);
    await nextFrame();
    const panel = element("panel-sidebar-box").getBoundingClientRect();
    assertApprox(
      panel.bottom,
      browser.bottom,
      1,
      "restored floating height should keep the bottom edge inside the browser",
    );
  });
}

/**
 * Verifies that right, bottom, and corner resizing do not expand an in-bounds
 * floating panel beyond the visible browser area.
 */
async function testFloatingResizeCapsAtVisibleBrowserEdges(): Promise<void> {
  await withPanel(async () => {
    const browserSize = element("browser").getBoundingClientRect();
    const initialLeft = browserSize.width - 500;
    const initialTop = browserSize.height - 400;
    setPanelSidebarConfig((config) => ({
      ...config,
      floatingWidth: 400,
      floatingHeight: 300,
      floatingPositionLeft: initialLeft,
      floatingPositionTop: initialTop,
    }));
    setIsFloating(true);
    await nextFrame();

    let panel = element("panel-sidebar-box").getBoundingClientRect();
    let browser = element("browser").getBoundingClientRect();
    resizeFloatingHandle("floating-splitter-corner-bottomright", 200, 200);
    panel = element("panel-sidebar-box").getBoundingClientRect();
    assertApprox(
      panel.width,
      500,
      1,
      "corner resize should not expand width beyond the visible browser edge",
    );
    assertApprox(
      panel.height,
      400,
      1,
      "corner resize should not expand height beyond the visible browser edge",
    );
    assert(
      panel.right <= browser.right + 1 && panel.bottom <= browser.bottom + 1,
      "corner resize should keep the panel inside the visible browser area",
    );

    setPanelSidebarConfig((config) => ({
      ...config,
      floatingWidth: 400,
      floatingHeight: 300,
      floatingPositionLeft: initialLeft,
      floatingPositionTop: initialTop,
    }));
    await nextFrame();

    resizeFloatingHandle("floating-splitter-right", 200, 0);
    panel = element("panel-sidebar-box").getBoundingClientRect();
    browser = element("browser").getBoundingClientRect();
    assertApprox(
      panel.width,
      500,
      1,
      "right resize should stop at the visible browser edge",
    );
    assertApprox(
      panel.right,
      browser.right,
      1,
      "right resize should leave the panel right edge inside the browser",
    );

    resizeFloatingHandle("floating-splitter-bottom", 0, 200);
    panel = element("panel-sidebar-box").getBoundingClientRect();
    browser = element("browser").getBoundingClientRect();
    assertApprox(
      panel.height,
      400,
      1,
      "bottom resize should stop at the visible browser edge",
    );
    assertApprox(
      panel.bottom,
      browser.bottom,
      1,
      "bottom resize should leave the panel bottom edge inside the browser",
    );
  });
}

/**
 * Verifies that top and left resize operations persist the floating position
 * they intentionally move.
 */
async function testFloatingEdgeResizePersistsPosition(): Promise<void> {
  await withPanel(async () => {
    setPanelSidebarConfig((config) => ({
      ...config,
      floatingWidth: 400,
      floatingHeight: 300,
      floatingPositionLeft: 150,
      floatingPositionTop: 200,
    }));
    setIsFloating(true);
    await nextFrame();
    resizeFloatingHandle("floating-splitter-left", -40, 0);
    assertApprox(
      panelSidebarConfig().floatingWidth ?? 0,
      440,
      1,
      "left resize should persist the expanded floating width",
    );
    assertApprox(
      panelSidebarConfig().floatingPositionLeft ?? 0,
      110,
      1,
      "left resize should persist the moved floating position",
    );
    resizeFloatingHandle("floating-splitter-top", 0, -30);
    assertApprox(
      panelSidebarConfig().floatingHeight ?? 0,
      330,
      1,
      "top resize should persist the expanded floating height",
    );
    assertApprox(
      panelSidebarConfig().floatingPositionTop ?? 0,
      170,
      1,
      "top resize should persist the moved floating position",
    );
  });
}

/**
 * Verifies that a resize which does not move the panel does not overwrite a
 * stored position merely because the current window clamps the visual position.
 */
async function testFloatingVerticalResizeKeepsClampedStoredPosition(): Promise<
  void
> {
  await withPanel(async () => {
    const outsideLeft = element("browser").getBoundingClientRect().width + 1000;
    setPanelSidebarConfig((config) => ({
      ...config,
      floatingWidth: 400,
      floatingHeight: 300,
      floatingPositionLeft: outsideLeft,
      floatingPositionTop: 60,
    }));
    setIsFloating(true);
    await nextFrame();
    const visualLeft = Number.parseFloat(
      element("panel-sidebar-box").style.getPropertyValue("left") || "0",
    );
    assert(
      visualLeft < outsideLeft,
      "the visual position should be clamped inside the current browser width",
    );
    resizeFloatingHandle("floating-splitter-bottom", 0, 40);
    assertEquals(
      panelSidebarConfig().floatingPositionLeft,
      outsideLeft,
      "bottom resize should not overwrite a horizontally clamped position",
    );
    assertEquals(
      panelSidebarConfig().floatingPositionTop,
      60,
      "bottom resize should not overwrite the stored vertical position",
    );
  });
}

/**
 * Verifies that moving one edge while the other axis is visually clamped does
 * not overwrite the unrelated stored coordinate.
 */
async function testFloatingEdgeResizePreservesClampedUnrelatedAxis(): Promise<
  void
> {
  await withPanel(async () => {
    const browser = element("browser").getBoundingClientRect();
    const outsideLeft = browser.width + 1000;
    setPanelSidebarConfig((config) => ({
      ...config,
      floatingWidth: 400,
      floatingHeight: 300,
      floatingPositionLeft: outsideLeft,
      floatingPositionTop: 200,
    }));
    setIsFloating(true);
    await nextFrame();
    const visualLeft = Number.parseFloat(
      element("panel-sidebar-box").style.getPropertyValue("left") || "0",
    );
    assert(
      visualLeft < outsideLeft,
      "the horizontal visual position should be clamped",
    );
    resizeFloatingHandle("floating-splitter-top", 0, -30);
    assertEquals(
      panelSidebarConfig().floatingPositionLeft,
      outsideLeft,
      "top resize should preserve the horizontally clamped stored position",
    );
    assertApprox(
      panelSidebarConfig().floatingPositionTop ?? 0,
      170,
      1,
      "top resize should persist the intentionally moved vertical position",
    );

    const outsideTop = browser.height + 1000;
    setPanelSidebarConfig((config) => ({
      ...config,
      floatingWidth: 400,
      floatingHeight: 300,
      floatingPositionLeft: 150,
      floatingPositionTop: outsideTop,
    }));
    setIsFloating(false);
    await nextFrame();
    setIsFloating(true);
    await nextFrame();
    const visualTop = Number.parseFloat(
      element("panel-sidebar-box").style.getPropertyValue("top") || "0",
    );
    assert(
      visualTop < outsideTop,
      "the vertical visual position should be clamped",
    );
    resizeFloatingHandle("floating-splitter-left", -40, 0);
    assertEquals(
      panelSidebarConfig().floatingPositionTop,
      outsideTop,
      "left resize should preserve the vertically clamped stored position",
    );
    assertApprox(
      panelSidebarConfig().floatingPositionLeft ?? 0,
      110,
      1,
      "left resize should persist the intentionally moved horizontal position",
    );
  });
}

/**
 * Verifies that a position saved for only one axis is restored without
 * discarding the default position of the other axis.
 */
async function testFloatingPartiallySavedPositionRestoresIndependentAxes(): Promise<
  void
> {
  await withPanel(async () => {
    const resetPositions = () => {
      setPanelSidebarConfig((config) => {
        const next = {
          ...config,
          position_start: false,
          floatingWidth: 400,
          floatingHeight: 300,
        };
        delete next.floatingPositionLeft;
        delete next.floatingPositionTop;
        return next;
      });
    };
    const restartFloating = async () => {
      setIsFloating(false);
      await nextFrame();
      setIsFloating(true);
      await nextFrame();
    };
    const visualLeft = () =>
      Number.parseFloat(
        element("panel-sidebar-box").style.getPropertyValue("left") || "0",
      );
    const visualTop = () =>
      Number.parseFloat(
        element("panel-sidebar-box").style.getPropertyValue("top") || "0",
      );

    resetPositions();
    setIsFloating(true);
    await nextFrame();
    const defaultLeft = visualLeft();
    const defaultTop = visualTop();

    resizeFloatingHandle("floating-splitter-top", 0, -30);
    const savedTop = panelSidebarConfig().floatingPositionTop;
    assert(
      savedTop !== undefined,
      "top resize should save the vertical position",
    );
    assertEquals(
      panelSidebarConfig().floatingPositionLeft,
      undefined,
      "top resize should not create a horizontal position",
    );
    assertApprox(
      savedTop,
      defaultTop - 30,
      1,
      "top resize should move the panel upward",
    );
    await restartFloating();
    assertApprox(
      visualTop(),
      savedTop,
      1,
      "reopening should restore the saved vertical position",
    );
    assertApprox(
      visualLeft(),
      defaultLeft,
      1,
      "reopening should keep the default horizontal position",
    );

    resetPositions();
    await restartFloating();
    resizeFloatingHandle("floating-splitter-left", -40, 0);
    const savedLeft = panelSidebarConfig().floatingPositionLeft;
    assert(
      savedLeft !== undefined,
      "left resize should save the horizontal position",
    );
    assertEquals(
      panelSidebarConfig().floatingPositionTop,
      undefined,
      "left resize should not create a vertical position",
    );
    assertApprox(
      savedLeft,
      defaultLeft - 40,
      1,
      "left resize should move the panel leftward",
    );
    await restartFloating();
    assertApprox(
      visualLeft(),
      savedLeft,
      1,
      "reopening should restore the saved horizontal position",
    );
    assertApprox(
      visualTop(),
      defaultTop,
      1,
      "reopening should keep the default vertical position",
    );
  });
}

/**
 * Verifies that the right-side default position is recalculated from the
 * reopened panel width when the browser was resized while the panel was closed.
 */
async function testFloatingDefaultPositionRecalculatesAfterClosedResize(): Promise<
  void
> {
  const originalOuterWidth = window.outerWidth;
  const originalOuterHeight = window.outerHeight;
  const wasMaximized =
    document.documentElement.getAttribute("sizemode") === "maximized";

  try {
    await withPanel(async () => {
      const controller = PanelNavigator.gPanelSidebar!;
      setPanelSidebarConfig((config) => {
        const next = {
          ...config,
          position_start: false,
          floatingHeight: 300,
        };
        delete next.floatingWidth;
        delete next.floatingPositionLeft;
        delete next.floatingPositionTop;
        return next;
      });
      setIsFloating(true);
      await nextFrame();

      const wideWidth = element("browser").clientWidth;
      controller.closePanel();
      await nextFrame();

      const narrowOuterWidth = Math.max(
        600,
        Math.floor(originalOuterWidth * 0.65),
      );
      window.resizeTo(narrowOuterWidth, originalOuterHeight);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await nextFrame();

      const narrowBrowserBeforeOpen = element("browser")
        .getBoundingClientRect();
      assert(
        narrowBrowserBeforeOpen.width < wideWidth,
        "window resize should be applied before reopening the panel",
      );
      assert(
        narrowBrowserBeforeOpen.width > 440,
        "test environment should leave enough width for a panel wider than the hidden fallback",
      );
      const reopenedWidth = Math.min(
        600,
        Math.floor(narrowBrowserBeforeOpen.width) - 40,
      );
      setPanelSidebarData((panels) =>
        panels.map((panel) =>
          panel.id === testPanelId ? { ...panel, width: reopenedWidth } : panel
        )
      );

      controller.changePanel(testPanelId);
      await nextFrame();

      const panel = element("panel-sidebar-box").getBoundingClientRect();
      const browser = element("browser").getBoundingClientRect();
      assertApprox(
        panel.width,
        reopenedWidth,
        1,
        "reopened panel should use its width",
      );
      assert(
        panel.right <= browser.right + 1,
        "default right-side floating position should be recalculated after reopening",
      );
      assertApprox(
        browser.right - panel.right,
        20,
        1,
        "default right-side floating position should use the reopened panel width",
      );
    });
  } finally {
    if (wasMaximized) {
      window.maximize();
    } else {
      window.resizeTo(originalOuterWidth, originalOuterHeight);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    await nextFrame();
  }
}

/**
 * Verifies that automatic floating height is recalculated when the browser was
 * resized while the panel was closed.
 */
async function testFloatingAutoHeightRecalculatesAfterClosedResize(): Promise<
  void
> {
  const originalOuterWidth = window.outerWidth;
  const originalOuterHeight = window.outerHeight;
  const wasMaximized =
    document.documentElement.getAttribute("sizemode") === "maximized";

  try {
    await withPanel(async () => {
      const controller = PanelNavigator.gPanelSidebar!;
      setPanelSidebarConfig((config) => {
        const next = { ...config };
        delete next.floatingWidth;
        delete next.floatingHeight;
        delete next.floatingPositionLeft;
        delete next.floatingPositionTop;
        return next;
      });
      setIsFloating(true);
      await nextFrame();

      const initialHeight =
        element("panel-sidebar-box").getBoundingClientRect().height;
      const initialBrowserHeight = element("browser").clientHeight;
      controller.closePanel();
      await nextFrame();

      window.resizeTo(
        originalOuterWidth,
        Math.max(500, Math.floor(originalOuterHeight * 0.65)),
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      await nextFrame();

      const narrowBrowserHeight = element("browser").clientHeight;
      assert(
        narrowBrowserHeight < initialBrowserHeight,
        "window resize should be applied before reopening the panel",
      );
      assert(
        initialHeight > narrowBrowserHeight,
        "test setup should make the stale automatic height overflow",
      );

      controller.changePanel(testPanelId);
      await nextFrame();

      const panel = element("panel-sidebar-box").getBoundingClientRect();
      const browser = element("browser").getBoundingClientRect();
      assert(
        panel.height <= browser.height + 1,
        "automatic floating height should be recalculated after reopening",
      );
      assert(
        panel.bottom <= browser.bottom + 1,
        "recalculated floating height should keep the bottom edge inside the browser",
      );
    });
  } finally {
    if (wasMaximized) {
      window.maximize();
    } else {
      window.resizeTo(originalOuterWidth, originalOuterHeight);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    await nextFrame();
  }
}

/**
 * Verifies that narrowing the browser window clamps the visible floating
 * position without rewriting the stored position, including across close/reopen.
 */
async function testFloatingPositionClampsAfterWindowShrinkAndReopen(): Promise<
  void
> {
  const originalOuterWidth = window.outerWidth;
  const originalOuterHeight = window.outerHeight;
  const wasMaximized =
    document.documentElement.getAttribute("sizemode") === "maximized";

  try {
    await withPanel(async () => {
      const controller = PanelNavigator.gPanelSidebar!;
      const browser = element("browser");
      const wideWidth = browser.clientWidth;
      const floatingWidth = Math.min(400, Math.floor(wideWidth * 0.35));
      const initialLeft = Math.max(0, wideWidth - floatingWidth - 20);

      setPanelSidebarConfig((config) => ({
        ...config,
        floatingWidth,
        floatingHeight: 300,
        floatingPositionLeft: initialLeft,
        floatingPositionTop: 60,
      }));
      setIsFloating(true);
      await nextFrame();

      const narrowOuterWidth = Math.max(
        600,
        Math.floor(originalOuterWidth * 0.65),
      );
      window.resizeTo(narrowOuterWidth, originalOuterHeight);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await nextFrame();

      controller.changePanel(testPanelId);
      await nextFrame();
      controller.changePanel(testPanelId);
      await nextFrame();

      const panel = element("panel-sidebar-box").getBoundingClientRect();
      const narrowBrowser = element("browser").getBoundingClientRect();
      assert(
        initialLeft + floatingWidth > narrowBrowser.width + 1,
        "test setup should narrow the window enough to require position clamping",
      );
      assert(
        panel.right <= narrowBrowser.right + 1,
        "floating panel should be clamped inside the narrowed browser after close/reopen",
      );
      assertEquals(
        panelSidebarConfig().floatingPositionLeft,
        initialLeft,
        "visual clamping should not overwrite the stored floating position",
      );
    });
  } finally {
    if (wasMaximized) {
      window.maximize();
    } else {
      window.resizeTo(originalOuterWidth, originalOuterHeight);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    await nextFrame();
  }
}

async function testModeSwitchRestoresIndependentWidths(): Promise<void> {
  await withPanel(async () => {
    const controller = PanelNavigator.gPanelSidebar!;
    setPanelSidebarConfig((config) => ({
      ...config,
      floatingWidth: 560,
      floatingHeight: 320,
    }));
    setIsFloating(true);
    await nextFrame();
    controller.changePanel(testPanelId);
    controller.changePanel(testPanelId);
    await nextFrame();
    assertApprox(
      element("panel-sidebar-box").getBoundingClientRect().width,
      560,
      1,
      "reopening a floating panel should use floating width",
    );
    setIsFloating(false);
    await nextFrame();
    assertApprox(
      element("panel-sidebar-box").getBoundingClientRect().width,
      400,
      1,
      "docking should restore the panel's saved docked width",
    );
    assertDockedWidth(400);
    setIsFloating(true);
    await nextFrame();
    assertApprox(
      element("panel-sidebar-box").getBoundingClientRect().width,
      560,
      1,
      "floating again should restore floating width",
    );
  });
}

export async function runAllTests(): Promise<void> {
  await runTests("panelSidebarLayout.test.ts", [
    {
      name: "embedded web panel viewport fits its container",
      fn: testWebPanelViewport,
    },
    {
      name: "completed resize persists across closing and recreating panels",
      fn: testCompletedResizePersists,
    },
    {
      name: "external panel preference returns to its initial value in both windows",
      fn: testExternalPreferenceRoundTrip,
    },
    {
      name:
        "feature toggling preserves Floorp panels and Firefox vertical tabs",
      fn: testFeatureToggleWithVerticalTabs,
    },
    {
      name: "feature toggling restores floating panel behavior",
      fn: testFloatingFeatureToggleRestoresBehavior,
    },
    {
      name:
        "hover expansion preserves the anchor on either side with panels open or closed",
      fn: testHoverAnchor,
    },
    {
      name: "floating resize flushes and persists the final animation frame",
      fn: testFloatingResizePersists,
    },
    {
      name: "vertical floating resize preserves the global-width sentinel",
      fn: testVerticalFloatingResizePreservesGlobalWidth,
    },
    {
      name: "automatic floating height stays inside the browser area",
      fn: testFloatingAutoHeightStaysInBrowser,
    },
    {
      name: "default right-side floating position uses the stored width",
      fn: testFloatingDefaultRightPositionUsesStoredWidth,
    },
    {
      name: "restored floating height clamps the default top position",
      fn: testFloatingRestoredHeightClampsDefaultTop,
    },
    {
      name: "right bottom and corner floating resize cap at visible edges",
      fn: testFloatingResizeCapsAtVisibleBrowserEdges,
    },
    {
      name: "top and left floating resize persist the moved position",
      fn: testFloatingEdgeResizePersistsPosition,
    },
    {
      name: "bottom-only floating resize preserves a clamped stored position",
      fn: testFloatingVerticalResizeKeepsClampedStoredPosition,
    },
    {
      name: "edge resize preserves the clamped unrelated stored axis",
      fn: testFloatingEdgeResizePreservesClampedUnrelatedAxis,
    },
    {
      name: "partially saved floating position restores axes independently",
      fn: testFloatingPartiallySavedPositionRestoresIndependentAxes,
    },
    {
      name:
        "right-side floating position recalculates after resizing while closed",
      fn: testFloatingDefaultPositionRecalculatesAfterClosedResize,
    },
    {
      name:
        "automatic floating height recalculates after resizing while closed",
      fn: testFloatingAutoHeightRecalculatesAfterClosedResize,
    },
    {
      name: "window shrinking clamps floating position across close and reopen",
      fn: testFloatingPositionClampsAfterWindowShrinkAndReopen,
    },
    {
      name: "mode switches restore independent docked and floating widths",
      fn: testModeSwitchRestoresIndependentWidths,
    },
  ]);
}
