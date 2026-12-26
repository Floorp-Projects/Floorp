// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  NativeSidebarRedirect,
  resolveNativeSidebarRedirect,
} from "../native-sidebar-redirect.ts";
import {
  isPanelSidebarHoverOpen,
  isPanelSidebarHoverPreview,
  panelSidebarConfig,
  panelSidebarData,
  selectedPanelId,
  setIsPanelSidebarHoverOpen,
  setIsPanelSidebarHoverPreview,
  setPanelSidebarConfig,
  setPanelSidebarData,
  setSelectedPanelId,
} from "../data/data.ts";
import type { CPanelSidebar } from "../components/panel-sidebar.tsx";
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

/** Compares structured test observations by value. */
function assertJsonEquals(
  actual: unknown,
  expected: unknown,
  message: string,
): void {
  assertEquals(JSON.stringify(actual), JSON.stringify(expected), message);
}

type NativeCall = {
  method: "show" | "toggle" | "hide" | "showInitially";
  commandID?: string;
  triggerNode?: unknown;
  options?: unknown;
  sameThis: boolean;
};

type RedirectHarness = {
  calls: NativeCall[];
  panelEvents: [string, string][];
  controller: {
    show: (commandID: string, triggerNode?: unknown) => unknown;
    toggle: (commandID?: string, triggerNode?: unknown) => unknown;
    hide: (options?: unknown) => void;
    showInitially: (commandID: string) => string;
    inSingleTabWindow: boolean;
    isOpen: boolean;
    currentID?: string;
  };
  nativeShowInitially: (commandID: string) => string;
  restore: () => void;
};

/** Installs the redirect against a mock native controller and restores all globals. */
function createRedirectHarness(): RedirectHarness {
  const globalScope = globalThis as unknown as {
    SidebarController?: unknown;
  };
  const originalController = globalScope.SidebarController;
  const originalConfig = panelSidebarConfig();
  const originalPanels = panelSidebarData();
  const originalSelectedPanelId = selectedPanelId();
  const originalHoverPreview = isPanelSidebarHoverPreview();
  const originalHoverOpen = isPanelSidebarHoverOpen();
  const calls: NativeCall[] = [];
  const panelEvents: [string, string][] = [];
  const controller = {
    inSingleTabWindow: false,
    isOpen: false,
    currentID: undefined as string | undefined,
    show(commandID: string, triggerNode?: unknown) {
      calls.push({
        method: "show",
        commandID,
        triggerNode,
        sameThis: this === controller,
      });
      return "native-show";
    },
    toggle(commandID?: string, triggerNode?: unknown) {
      calls.push({
        method: "toggle",
        commandID,
        triggerNode,
        sameThis: this === controller,
      });
      return "native-toggle";
    },
    hide(options?: unknown) {
      calls.push({ method: "hide", options, sameThis: this === controller });
    },
    showInitially(commandID: string) {
      calls.push({
        method: "showInitially",
        commandID,
        sameThis: this === controller,
      });
      return "native-show-initially";
    },
  };
  const nativeShowInitially = controller.showInitially;
  const ctx = {
    openPanel(panelId: string) {
      panelEvents.push(["open", panelId]);
    },
    changePanel(panelId: string) {
      panelEvents.push(["change", panelId]);
    },
  } as unknown as CPanelSidebar;

  globalScope.SidebarController = controller;
  const redirect = new NativeSidebarRedirect(ctx);
  redirect.install();
  setPanelSidebarConfig({
    ...originalConfig,
    preferOverFirefoxSidebar: true,
  });
  setPanelSidebarData(panelsWithBookmarksAndHistory);
  setSelectedPanelId(null);
  setIsPanelSidebarHoverPreview(false);
  setIsPanelSidebarHoverOpen(false);

  return {
    calls,
    panelEvents,
    controller,
    nativeShowInitially,
    restore() {
      redirect.destroy();
      globalScope.SidebarController = originalController;
      setPanelSidebarConfig(originalConfig);
      setPanelSidebarData(originalPanels);
      setSelectedPanelId(originalSelectedPanelId);
      setIsPanelSidebarHoverPreview(originalHoverPreview);
      setIsPanelSidebarHoverOpen(originalHoverOpen);
    },
  };
}

/** Verifies redirected show/toggle calls use panel operations without invoking native. */
function testWrapperRedirectsShowAndToggle(): void {
  const harness = createRedirectHarness();
  try {
    harness.controller.show("viewBookmarksSidebar", { trigger: true });
    assertJsonEquals(
      harness.panelEvents,
      [["open", "default-panel-bookmarks"]],
      "show should open the matching panel",
    );
    harness.controller.toggle("viewHistorySidebar", { trigger: true });
    assertJsonEquals(
      harness.panelEvents,
      [["open", "default-panel-bookmarks"], [
        "change",
        "default-panel-history",
      ]],
      "toggle should switch through panel toggle semantics",
    );
    assertJsonEquals(
      harness.calls.filter((call) =>
        call.method === "show" || call.method === "toggle"
      ),
      [],
      "redirected calls should not invoke the native sidebar",
    );
  } finally {
    harness.restore();
  }
}

/** Verifies passthrough keeps the native receiver, arguments and startup path intact. */
function testWrapperPassthroughPreservesNativeApi(): void {
  const harness = createRedirectHarness();
  try {
    setPanelSidebarConfig({
      ...panelSidebarConfig(),
      preferOverFirefoxSidebar: false,
    });
    const trigger = { trigger: true };
    assertEquals(
      harness.controller.show("viewBookmarksSidebar", trigger),
      "native-show",
      "preference-off show should pass through",
    );
    assertEquals(
      harness.controller.toggle(undefined, trigger),
      "native-toggle",
      "bare toggle should pass through",
    );
    assertJsonEquals(
      harness.calls.slice(0, 2),
      [
        {
          method: "show",
          commandID: "viewBookmarksSidebar",
          triggerNode: trigger,
          sameThis: true,
        },
        {
          method: "toggle",
          commandID: undefined,
          triggerNode: trigger,
          sameThis: true,
        },
      ],
      "native receiver and trigger arguments should be preserved",
    );
    assertEquals(
      harness.controller.showInitially,
      harness.nativeShowInitially,
      "startup restoration must remain unwrapped",
    );
  } finally {
    harness.restore();
  }
}

/** Verifies show pins a retracted hover preview but does not close a visible panel. */
function testShowKeepsOpenOnlySemanticsWithHoverPreview(): void {
  const harness = createRedirectHarness();
  try {
    setSelectedPanelId("default-panel-bookmarks");
    harness.controller.show("viewBookmarksSidebar");
    assertJsonEquals(
      harness.panelEvents,
      [],
      "visible panel should already satisfy show",
    );

    setIsPanelSidebarHoverPreview(true);
    setIsPanelSidebarHoverOpen(true);
    harness.controller.show("viewBookmarksSidebar");
    assertJsonEquals(
      harness.panelEvents,
      [["open", "default-panel-bookmarks"]],
      "active hover preview should be pinned open",
    );

    setIsPanelSidebarHoverPreview(true);
    setIsPanelSidebarHoverOpen(false);
    harness.controller.show("viewBookmarksSidebar");
    assertJsonEquals(
      harness.panelEvents,
      [["open", "default-panel-bookmarks"], [
        "open",
        "default-panel-bookmarks",
      ]],
      "retracted hover preview should be pinned open",
    );
    assertEquals(
      isPanelSidebarHoverPreview(),
      false,
      "explicit show should clear hover preview state",
    );
  } finally {
    harness.restore();
  }
}

/** Verifies only the duplicate native copy of the same tool is closed. */
function testRedirectClosesOnlyDuplicateNativeSidebar(): void {
  const harness = createRedirectHarness();
  try {
    harness.controller.isOpen = true;
    harness.controller.currentID = "viewHistorySidebar";
    harness.controller.show("viewBookmarksSidebar");
    assertJsonEquals(
      harness.calls.filter((call) => call.method === "hide"),
      [],
      "a different native sidebar tool should remain open",
    );

    harness.controller.currentID = "viewBookmarksSidebar";
    harness.controller.show("viewBookmarksSidebar");
    assertJsonEquals(
      harness.calls.filter((call) => call.method === "hide"),
      [{ method: "hide", options: { dismissPanel: false }, sameThis: true }],
      "the same native sidebar tool should close as a duplicate without dismissing its remembered panel",
    );
  } finally {
    harness.restore();
  }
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
    {
      name: "wrapper redirects show and toggle",
      fn: testWrapperRedirectsShowAndToggle,
    },
    {
      name: "wrapper passthrough preserves native api",
      fn: testWrapperPassthroughPreservesNativeApi,
    },
    {
      name: "show keeps open-only semantics with hover preview",
      fn: testShowKeepsOpenOnlySemanticsWithHoverPreview,
    },
    {
      name: "redirect closes only duplicate native sidebar",
      fn: testRedirectClosesOnlyDuplicateNativeSidebar,
    },
  ];

  await runTests("nativeSidebarRedirect.test.ts", tests);
}
