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

function resolveCSSLength(
  doc: Document,
  view: Window,
  value: string,
  fallback: number,
): number {
  const probe = doc.createElement("div");
  probe.style.cssText =
    `position:absolute;visibility:hidden;width:${value};height:0`;
  doc.body.appendChild(probe);
  const probeStyle = view.getComputedStyle(probe);
  const width = probeStyle ? parseFloat(probeStyle.width) : NaN;
  probe.remove();
  return Number.isFinite(width) && width >= 0 ? width : fallback;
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
  const spaceLargeValue = rootStyle.getPropertyValue("--space-large").trim();
  const spaceLarge = spaceLargeValue
    ? resolveCSSLength(doc, view, spaceLargeValue, rootFontSize)
    : rootFontSize;
  const pageWidthValue = rootStyle.getPropertyValue("--page-main-content-width")
    .trim();
  const pageWidth = pageWidthValue
    ? resolveCSSLength(doc, view, pageWidthValue, 664)
    : 664;
  const expectedWidth = Math.min(
    pageWidth,
    Math.max(0, hostWidth - spaceLarge * 2),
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

async function waitForResponsiveMetrics(
  tab: TestTab,
  matches: (metrics: OpenTabsMetrics) => boolean,
  message: string,
): Promise<OpenTabsMetrics> {
  let latest: OpenTabsMetrics | null = null;
  for (let attempt = 0; attempt < 150; attempt++) {
    latest = readOpenTabsMetrics(tab);
    if (
      latest !== null &&
      Math.abs(latest.cardWidth - latest.expectedWidth) <= 1 &&
      Math.abs(latest.searchWidth - latest.expectedWidth) <= 1 &&
      matches(latest)
    ) {
      return latest;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${message}; latest=${JSON.stringify(latest)}`);
}

function createTestSheetURI(): nsIURI {
  return createOpenTabsWidthSheetURI(
    `${OPEN_TABS_WIDTH_CSS}\n/* opentabs-width test-owned sheet */`,
  );
}

function once(fn: () => void): () => void {
  let called = false;
  return () => {
    if (called) return;
    called = true;
    fn();
  };
}

function registerTestOverride(
  logger: ConsoleInstance,
  uri: nsIURI,
): () => void {
  return createRoot((disposeRoot) => {
    initOpenTabsWidthOverride(logger, uri);
    return disposeRoot;
  });
}

function removeTestSheetRegistrations(uri: nsIURI): void {
  for (let index = 0; index < 2; index++) {
    if (!sheetService.sheetRegistered(uri, sheetType)) return;
    try {
      sheetService.unregisterSheet(uri, sheetType);
    } catch {
      return;
    }
  }
}

function testOpenTabsWidthSheetLifecycle(): void {
  const logger = console as unknown as ConsoleInstance;
  const uri = createTestSheetURI();
  assertEquals(
    sheetService.sheetRegistered(uri, sheetType),
    false,
    "test-owned sheet starts unregistered",
  );

  const firstDispose = once(registerTestOverride(logger, uri));
  const secondDispose = once(registerTestOverride(logger, uri));
  try {
    assert(
      sheetService.sheetRegistered(uri, sheetType),
      "duplicate owners register the sheet",
    );
    firstDispose();
    assert(
      sheetService.sheetRegistered(uri, sheetType),
      "one duplicate registration survives the first owner",
    );
    secondDispose();
    assertEquals(
      sheetService.sheetRegistered(uri, sheetType),
      false,
      "the last owner unregisters the sheet",
    );
  } finally {
    firstDispose();
    secondDispose();
    removeTestSheetRegistrations(uri);
  }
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
  const productionUri = createOpenTabsWidthSheetURI();
  const testUri = createTestSheetURI();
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
    assert(
      sheetService.sheetRegistered(productionUri, sheetType),
      "split view startup registers the production width override",
    );
    dispose = registerTestOverride(logger, testUri);
    assert(
      sheetService.sheetRegistered(testUri, sheetType),
      "the test-owned width override sheet is registered",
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
    const wide = await waitForResponsiveMetrics(
      picker,
      (metrics) => metrics.hostWidth > 430,
      "wide pane layout settles",
    );
    assert(wide.hostWidth > 430, "wide test pane is wide enough to expand");
    assertResponsiveWidth(wide, "wide pane");
    assert(wide.cardWidth > 358, "wide pane expands beyond 358px");

    const openTabsRoot = picker.linkedBrowser.contentDocument?.documentElement;
    assert(openTabsRoot, "open tabs document root is available");
    const originalPageWidth = openTabsRoot.style.getPropertyValue(
      "--page-main-content-width",
    );
    const originalPageWidthPriority = openTabsRoot.style.getPropertyPriority(
      "--page-main-content-width",
    );
    try {
      openTabsRoot.style.setProperty("--page-main-content-width", "400px");
      const capped = await waitForResponsiveMetrics(
        picker,
        (metrics) => Math.abs(metrics.cardWidth - 400) <= 1,
        "the upper width cap applies",
      );
      assertResponsiveWidth(capped, "capped pane");
      assert(
        capped.cardWidth < wide.cardWidth,
        "the width ceiling can clamp the expanded card",
      );
    } finally {
      if (originalPageWidth) {
        openTabsRoot.style.setProperty(
          "--page-main-content-width",
          originalPageWidth,
          originalPageWidthPriority,
        );
      } else {
        openTabsRoot.style.removeProperty("--page-main-content-width");
      }
    }

    panels.style.setProperty("max-width", "700px");
    const narrow = await waitForResponsiveMetrics(
      picker,
      (metrics) => metrics.expectedWidth < 358,
      "narrow pane layout settles",
    );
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
    const testSheetRegisteredAfterDispose = sheetService.sheetRegistered(
      testUri,
      sheetType,
    );
    const productionSheetRegisteredAfterDispose = sheetService.sheetRegistered(
      productionUri,
      sheetType,
    );
    removeTestSheetRegistrations(testUri);
    if (hadEnabledPref) {
      Services.prefs.setBoolPref(enabledPref, enabledPrefValue);
    } else Services.prefs.clearUserPref(enabledPref);
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve())
    );
    assertEquals(
      testSheetRegisteredAfterDispose,
      false,
      "test-owned sheet registration is balanced",
    );
    assertEquals(
      productionSheetRegisteredAfterDispose,
      true,
      "production sheet registration survives test cleanup",
    );
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("opentabs-width.test.ts", [{
    name: "open tabs width sheet registration is owner-balanced",
    fn: testOpenTabsWidthSheetLifecycle,
  }, {
    name: "open tabs picker width is responsive and the sheet is balanced",
    fn: testOpenTabsResponsiveWidth,
  }]);
}
