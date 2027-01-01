// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import i18next from "i18next";
import {
  isFloating,
  panelSidebarConfig,
  panelSidebarData,
  selectedPanelId,
  setIsFloating,
  setPanelSidebarConfig,
  setPanelSidebarData,
} from "../data/data.ts";
import { PanelNavigator } from "../panel-navigator.ts";
import { gFlexOrder } from "../../flex-order/flex-order.tsx";
import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";

const testPanelId = "sidebar-header-tooltip-test";
const nextFrame = () =>
  new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });

function element(id: string): HTMLElement {
  const result = document.getElementById(id);
  assert(result, `#${id} should exist`);
  return result as unknown as HTMLElement;
}

async function withPanel(
  test: () => void | Promise<void>,
): Promise<void> {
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

function assertLocalizedTooltip(id: string, key: string): void {
  const button = element(id);
  const expected = i18next.t(key);
  assert(
    typeof expected === "string" && expected.length > 0 && expected !== key,
    `${key} should resolve to a localized label`,
  );
  assertEquals(
    button.getAttribute("tooltiptext"),
    expected,
    `${id} should expose the localized tooltip`,
  );
  assertEquals(
    button.getAttribute("aria-label"),
    expected,
    `${id} should expose the localized accessible name`,
  );
}

async function testHeaderButtonTooltips(): Promise<void> {
  await withPanel(() => {
    const cases = [
      ["panel-sidebar-back", "panelSidebar.header.back"],
      ["panel-sidebar-forward", "panelSidebar.header.forward"],
      ["panel-sidebar-reload", "panelSidebar.header.reload"],
      ["panel-sidebar-go-index", "panelSidebar.header.goIndex"],
      ["panel-sidebar-float", "panelSidebar.header.float"],
      [
        "panel-sidebar-open-in-main-window",
        "panelSidebar.header.openInMainWindow",
      ],
      ["panel-sidebar-close", "panelSidebar.header.close"],
    ] as const;

    for (const [id, key] of cases) {
      assertLocalizedTooltip(id, key);
    }
  });
}

async function testFloatingTooltipFollowsState(): Promise<void> {
  await withPanel(async () => {
    const button = element("panel-sidebar-float");

    setIsFloating(false);
    await nextFrame();
    assertEquals(
      button.getAttribute("tooltiptext"),
      i18next.t("panelSidebar.header.float"),
      "docked state should offer floating",
    );

    setIsFloating(true);
    await nextFrame();
    assertEquals(
      button.getAttribute("tooltiptext"),
      i18next.t("panelSidebar.header.dock"),
      "floating state should offer docking",
    );
    assertEquals(
      button.getAttribute("aria-label"),
      i18next.t("panelSidebar.header.dock"),
      "accessible name should follow the floating state",
    );
  });
}

function testHeaderKeysHaveLocalizedFallbacks(): void {
  const fixedT = i18next.getFixedT("ja-JP");
  for (
    const key of [
      "panelSidebar.header.back",
      "panelSidebar.header.forward",
      "panelSidebar.header.reload",
      "panelSidebar.header.goIndex",
      "panelSidebar.header.float",
      "panelSidebar.header.dock",
      "panelSidebar.header.openInMainWindow",
      "panelSidebar.header.close",
    ]
  ) {
    const value = fixedT(key);
    assert(
      typeof value === "string" && value.length > 0 && value !== key,
      `${key} should resolve through fallback or translation in ja-JP`,
    );
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("panelSidebarHeaderTooltips.test.ts", [
    {
      name: "header buttons expose localized tooltips",
      fn: testHeaderButtonTooltips,
    },
    {
      name: "floating tooltip follows display state",
      fn: testFloatingTooltipFollowsState,
    },
    {
      name: "header keys have localized fallbacks",
      fn: testHeaderKeysHaveLocalizedFallbacks,
    },
  ]);
}
