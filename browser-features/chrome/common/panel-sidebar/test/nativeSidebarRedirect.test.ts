// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { resolveNativeSidebarRedirect } from "../native-sidebar-redirect.ts";
import type { Panels } from "../utils/type.ts";
import {
  assertEquals,
  runTests,
  type TestCase,
} from "../../../test/utils/test_harness.ts";

function staticPanel(id: string, url: string): Panels[number] {
  return {
    id,
    type: "static",
    width: 0,
    url,
    icon: undefined,
    userContextId: undefined,
    zoomLevel: undefined,
    userAgent: undefined,
    extensionId: undefined,
  };
}

function webPanel(id: string, url: string): Panels[number] {
  return { ...staticPanel(id, url), type: "web" };
}

const panelsWithBookmarksAndHistory: Panels = [
  staticPanel("default-panel-bookmarks", "floorp//bookmarks"),
  staticPanel("default-panel-history", "floorp//history"),
];

function baseOptions(overrides: Record<string, unknown> = {}) {
  return {
    commandID: "viewBookmarksSidebar",
    preferOverFirefoxSidebar: true,
    panelSidebarEnabled: true,
    controllerAvailable: true,
    panels: panelsWithBookmarksAndHistory,
    ...overrides,
  };
}

function testRedirectsBookmarksWhenRegistered(): void {
  const decision = resolveNativeSidebarRedirect(baseOptions());
  assertEquals(
    decision.action,
    "redirect",
    "bookmarks should redirect",
  );
  assertEquals(
    decision.action === "redirect" ? decision.panelId : "",
    "default-panel-bookmarks",
    "bookmarks should target the registered static panel",
  );
}

function testRedirectsHistoryWhenRegistered(): void {
  const decision = resolveNativeSidebarRedirect(
    baseOptions({ commandID: "viewHistorySidebar" }),
  );
  assertEquals(
    decision.action,
    "redirect",
    "history should redirect",
  );
  assertEquals(
    decision.action === "redirect" ? decision.panelId : "",
    "default-panel-history",
    "history should target the registered static panel",
  );
}

function testPassesThroughWhenPreferenceDisabled(): void {
  const decision = resolveNativeSidebarRedirect(
    baseOptions({ preferOverFirefoxSidebar: false }),
  );
  assertEquals(
    decision.action,
    "passthrough",
    "preference off should pass through",
  );
}

function testPassesThroughWhenPanelSidebarDisabled(): void {
  const decision = resolveNativeSidebarRedirect(
    baseOptions({ panelSidebarEnabled: false }),
  );
  assertEquals(
    decision.action,
    "passthrough",
    "disabled panel sidebar should pass through",
  );
}

function testPassesThroughWhenControllerUnavailable(): void {
  const decision = resolveNativeSidebarRedirect(
    baseOptions({ controllerAvailable: false }),
  );
  assertEquals(
    decision.action,
    "passthrough",
    "missing controller should pass through",
  );
}

function testPassesThroughWhenPanelNotRegistered(): void {
  const decision = resolveNativeSidebarRedirect(
    baseOptions({
      panels: [staticPanel("default-panel-history", "floorp//history")],
    }),
  );
  assertEquals(
    decision.action,
    "passthrough",
    "unregistered bookmarks tool should pass through",
  );
}

function testPassesThroughForUnmappedCommand(): void {
  const decision = resolveNativeSidebarRedirect(
    baseOptions({ commandID: "viewTabsSidebar" }),
  );
  assertEquals(
    decision.action,
    "passthrough",
    "synced tabs has no panel sidebar counterpart",
  );
}

function testPassesThroughForExtensionCommand(): void {
  const decision = resolveNativeSidebarRedirect(
    baseOptions({ commandID: "extension-some-addon" }),
  );
  assertEquals(
    decision.action,
    "passthrough",
    "extension sidebars should pass through",
  );
}

function testIgnoresWebTypePanelsWithSameUrl(): void {
  const decision = resolveNativeSidebarRedirect(
    baseOptions({
      panels: [webPanel("web-panel", "floorp//bookmarks")],
    }),
  );
  assertEquals(
    decision.action,
    "passthrough",
    "web type panels should not count as static tool registration",
  );
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "redirects bookmarks when registered",
      fn: testRedirectsBookmarksWhenRegistered,
    },
    {
      name: "redirects history when registered",
      fn: testRedirectsHistoryWhenRegistered,
    },
    {
      name: "passes through when preference disabled",
      fn: testPassesThroughWhenPreferenceDisabled,
    },
    {
      name: "passes through when panel sidebar disabled",
      fn: testPassesThroughWhenPanelSidebarDisabled,
    },
    {
      name: "passes through when controller unavailable",
      fn: testPassesThroughWhenControllerUnavailable,
    },
    {
      name: "passes through when panel not registered",
      fn: testPassesThroughWhenPanelNotRegistered,
    },
    {
      name: "passes through for unmapped command",
      fn: testPassesThroughForUnmappedCommand,
    },
    {
      name: "passes through for extension command",
      fn: testPassesThroughForExtensionCommand,
    },
    {
      name: "ignores web type panels with same url",
      fn: testIgnoresWebTypePanelsWithSameUrl,
    },
  ];

  await runTests("nativeSidebarRedirect.test.ts", tests);
}
