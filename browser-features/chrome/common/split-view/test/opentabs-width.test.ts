// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { createRoot } from "solid-js";
import {
  createOpenTabsWidthSheetURI,
  initOpenTabsWidthOverride,
  OPEN_TABS_WIDTH_CSS,
} from "../patches/opentabs-width.ts";
import {
  assert,
  assertApprox,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";

type TestBrowser = typeof gBrowser & {
  addTabSplitView(
    tabs: TestTab[],
    options: { insertBefore: TestTab },
  ): { unsplitTabs(trigger?: string | null): void } | null;
};

type TestTab = XULElement & {
  linkedBrowser: XULElement & {
    currentURI: { spec: string };
    contentDocument: Document | null;
  };
  splitview: { unsplitTabs(trigger?: string | null): void } | null;
};

type OpenTabsMetrics = {
  hostWidth: number;
  cardWidth: number;
  searchWidth: number;
  expectedWidth: number;
  horizontalOverflow: boolean;
};

const sheetService = Cc["@mozilla.org/content/style-sheet-service;1"]
  .getService(Ci.nsIStyleSheetService);
const sheetType = Ci.nsIStyleSheetService.AGENT_SHEET as number;

async function waitFor(check: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert(check(), message);
}

function readOpenTabsMetrics(tab: TestTab): OpenTabsMetrics | null {
  const doc = tab.linkedBrowser?.contentDocument;
  const component = doc?.querySelector("splitview-opentabs");
  const card = component?.shadowRoot?.querySelector("moz-card");
  const search = component?.shadowRoot?.querySelector("moz-input-search");
  const view = doc?.defaultView;
  if (!doc || !component || !card || !search || !view) return null;

  const hostWidth = component.getBoundingClientRect().width;
  const cardWidth = card.getBoundingClientRect().width;
  const searchWidth = search.getBoundingClientRect().width;
  const rootStyle = view.getComputedStyle(doc.documentElement);
  if (!rootStyle) return null;
  const rootFontSize = parseFloat(rootStyle.fontSize);
  const pageWidth = parseFloat(
    rootStyle.getPropertyValue("--page-main-content-width"),
  ) || 664;
  const expectedWidth = Math.min(
    pageWidth,
    Math.max(0, hostWidth - rootFontSize * 2),
  );
  return {
    hostWidth,
    cardWidth,
    searchWidth,
    expectedWidth,
    horizontalOverflow:
      doc.documentElement.scrollWidth > doc.documentElement.clientWidth,
  };
}

function assertResponsiveWidth(
  metrics: OpenTabsMetrics,
  label: string,
): void {
  assertApprox(metrics.cardWidth, metrics.expectedWidth, 1, `${label} card`);
  assertApprox(
    metrics.searchWidth,
    metrics.expectedWidth,
    1,
    `${label} search box`,
  );
  assertEquals(metrics.horizontalOverflow, false, `${label} has no overflow`);
}

async function testOpenTabsResponsiveWidth(): Promise<void> {
  assert(
    OPEN_TABS_WIDTH_CSS.includes("var(--page-main-content-width, 664px)"),
    "the override uses the 664px design-token ceiling",
  );

  const browser = gBrowser as TestBrowser;
  const enabledPref = "browser.tabs.splitView.enabled";
  const hadEnabledPref = Services.prefs.prefHasUserValue(enabledPref);
  const enabledPrefValue = Services.prefs.getBoolPref(enabledPref, false);
  const originalTab = browser.selectedTab;
  const uri = createOpenTabsWidthSheetURI();
  const initiallyRegistered = sheetService.sheetRegistered(uri, sheetType);
  const logger = console as unknown as ConsoleInstance;
  const panels = document.getElementById("tabbrowser-tabpanels")!;
  const originalMaxWidth = panels.style.getPropertyValue("max-width");
  const originalMaxWidthPriority = panels.style.getPropertyPriority(
    "max-width",
  );
  const options = {
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    inBackground: true,
    skipAnimation: true,
  };
  const createdTabs: TestTab[] = [];
  let split: { unsplitTabs(trigger?: string | null): void } | null = null;
  let dispose = () => {};

  Services.prefs.setBoolPref(enabledPref, true);
  try {
    dispose = createRoot((disposeRoot) => {
      initOpenTabsWidthOverride(logger);
      return disposeRoot;
    });
    assert(
      sheetService.sheetRegistered(uri, sheetType),
      "the width override sheet is registered",
    );

    const source = browser.addTab("about:blank", options) as TestTab;
    const available = browser.addTab("about:blank", options) as TestTab;
    const picker = browser.addTrustedTab("about:opentabs") as TestTab;
    createdTabs.push(source, available, picker);
    split = browser.addTabSplitView([source, picker], {
      insertBefore: source,
    });
    assert(split, "the split view was created");
    browser.selectedTab = picker;

    await waitFor(
      () => picker.linkedBrowser?.currentURI?.spec === "about:opentabs",
      "about:opentabs stays open inside the split view",
    );
    await waitFor(
      () => readOpenTabsMetrics(picker) !== null,
      "open tabs card and search box are rendered",
    );

    panels.style.setProperty("max-width", "1000px");
    await waitFor(
      () => (readOpenTabsMetrics(picker)?.hostWidth ?? 0) > 430,
      "wide pane layout settles",
    );
    const wide = readOpenTabsMetrics(picker);
    assert(wide, "wide metrics are available");
    assert(wide.hostWidth > 430, "wide test pane is wide enough to expand");
    assertResponsiveWidth(wide, "wide pane");
    assert(wide.cardWidth > 358, "wide pane expands beyond 358px");

    panels.style.setProperty("max-width", "700px");
    await waitFor(
      () => (readOpenTabsMetrics(picker)?.expectedWidth ?? Infinity) < 358,
      "narrow pane layout settles",
    );
    const narrow = readOpenTabsMetrics(picker);
    assert(narrow, "narrow metrics are available");
    assert(narrow.expectedWidth < 358, "narrow test pane must shrink");
    assertResponsiveWidth(narrow, "narrow pane");
    assert(narrow.cardWidth < 358, "narrow pane shrinks below 358px");
  } finally {
    if (originalTab?.isConnected) browser.selectedTab = originalTab;
    try {
      split?.unsplitTabs("test_cleanup");
    } catch (error) {
      console.warn("[opentabs-width.test] split cleanup failed", error);
    }
    for (const tab of createdTabs.reverse()) {
      if (tab.isConnected) browser.removeTab(tab, { animate: false });
    }
    if (originalMaxWidth) {
      panels.style.setProperty(
        "max-width",
        originalMaxWidth,
        originalMaxWidthPriority,
      );
    } else {
      panels.style.removeProperty("max-width");
    }
    dispose();
    assertEquals(
      sheetService.sheetRegistered(uri, sheetType),
      initiallyRegistered,
      "test-owned sheet registration is balanced",
    );
    if (hadEnabledPref) {
      Services.prefs.setBoolPref(enabledPref, enabledPrefValue);
    } else Services.prefs.clearUserPref(enabledPref);
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve())
    );
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("opentabs-width.test.ts", [{
    name: "open tabs picker width is responsive and the sheet is balanced",
    fn: testOpenTabsResponsiveWidth,
  }]);
}
