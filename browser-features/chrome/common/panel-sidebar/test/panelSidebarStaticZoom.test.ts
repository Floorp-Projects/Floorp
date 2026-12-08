// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  panelSidebarData,
  selectedPanelId,
  setPanelSidebarData,
} from "../data/data.ts";
import { STATIC_PANEL_DATA } from "../data/static-panels.ts";
import { PanelNavigator } from "../panel-navigator.ts";
import type { Panel } from "../utils/type.ts";
import {
  assert,
  assertApprox,
  runTests,
} from "../../../test/utils/test_harness.ts";

const testPanelId = "static-download-zoom-regression";
const expectedZoom = STATIC_PANEL_DATA["floorp//downloads"].defaultFullZoom;

const nextFrame = () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });

function testPanel(zoomLevel?: number): Panel {
  return {
    id: testPanelId,
    type: "static",
    url: "floorp//downloads",
    width: 400,
    icon: undefined,
    userContextId: undefined,
    zoomLevel,
    userAgent: undefined,
    extensionId: undefined,
  };
}

function browserElement() {
  return document.getElementById(`sidebar-panel-${testPanelId}`) as unknown as
    | { fullZoom?: number }
    | null;
}

async function waitForZoom(expected: number, message: string): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt++) {
    const zoom = browserElement()?.fullZoom;
    if (typeof zoom === "number" && Math.abs(zoom - expected) <= 0.001) {
      return;
    }
    await nextFrame();
  }
  assertApprox(
    browserElement()?.fullZoom ?? 0,
    expected,
    0.001,
    message,
  );
}

function waitForBrowserLoad(
  browser: XULElement & { contentDocument?: Document },
): Promise<void> {
  if (browser.contentDocument?.readyState === "complete") {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error("timed out waiting for about:downloads to load"));
    }, 5000);
    browser.addEventListener("load", () => {
      clearTimeout(timeout);
      resolve();
    }, { once: true });
  });
}

async function withStaticPanel(
  panel: Panel,
  test: () => void | Promise<void>,
): Promise<void> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar should be initialized");
  const panels = panelSidebarData();
  const selected = selectedPanelId();
  try {
    setPanelSidebarData([...panels, panel]);
    controller.changePanel(panel.id);
    await nextFrame();
    await test();
  } finally {
    controller.unloadPanel(panel.id);
    setPanelSidebarData(panels);
    if (selected) controller.changePanel(selected);
  }
}

async function testDownloadsDefaultFullZoom(): Promise<void> {
  assert(expectedZoom, "downloads default zoom should be configured");
  await withStaticPanel(testPanel(), async () => {
    const browser = browserElement();
    assert(browser, "static downloads browser should exist");
    await waitForZoom(
      expectedZoom,
      "downloads panel should apply its configured default zoom",
    );
  });
}

async function testExplicitZoomLevelWins(): Promise<void> {
  await withStaticPanel(testPanel(0.8), async () => {
    const browser = browserElement();
    assert(browser, "static downloads browser should exist");
    await waitForZoom(
      0.8,
      "an explicit panel zoom should override the static default",
    );
  });
}

async function testMainTabDownloadsRemainsUnzoomed(): Promise<void> {
  await withStaticPanel(testPanel(), async () => {
    const principal = Services.scriptSecurityManager.getSystemPrincipal();
    const tab = globalThis.gBrowser.addTab("about:downloads", {
      triggeringPrincipal: principal,
      skipAnimation: true,
    });
    try {
      const browser = globalThis.gBrowser.getBrowserForTab(tab) as unknown as
        & XULElement
        & {
          fullZoom?: number;
          contentDocument?: Document;
        };
      await waitForBrowserLoad(browser);
      assertApprox(
        browser.fullZoom ?? 0,
        1,
        0.001,
        "about:downloads in a normal tab must keep the default zoom",
      );
    } finally {
      globalThis.gBrowser.removeTab(tab);
    }
  });
}

export async function runAllTests(): Promise<void> {
  await runTests("panelSidebarStaticZoom.test.ts", [
    {
      name: "downloads static panel applies default full zoom",
      fn: testDownloadsDefaultFullZoom,
    },
    {
      name: "explicit static panel zoom overrides the default",
      fn: testExplicitZoomLevelWins,
    },
    {
      name: "normal about:downloads tab remains unzoomed",
      fn: testMainTabDownloadsRemainsUnzoomed,
    },
  ]);
}
