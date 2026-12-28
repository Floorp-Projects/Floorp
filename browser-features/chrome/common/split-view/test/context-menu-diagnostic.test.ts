// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { createRoot } from "solid-js";
import {
  initContextMenu,
  logSplitViewContextState,
} from "../patches/context-menu.ts";
import { setSplitViewConfig, splitViewConfig } from "../data/config.ts";
import type {
  SplitViewContextTab,
  SplitViewTab,
  SplitViewWrapper,
} from "../data/types.ts";
import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../../test/utils/test_harness.ts";

function makeLogger(): { logger: ConsoleInstance; lines: string[] } {
  const lines: string[] = [];
  const logger = {
    debug: (...args: unknown[]) => lines.push(args.join(" ")),
    warn() {},
    error() {},
  } as unknown as ConsoleInstance;
  return { logger, lines };
}

function wrapper(tabCount: number): SplitViewWrapper {
  const tabs = Array.from({ length: tabCount }, (_, i) => ({
    label: `tab-${i}`,
    linkedBrowser: null,
    linkedPanel: `panel-${i}`,
    splitview: null,
    selected: false,
  })) as SplitViewTab[];
  return {
    tabs,
    addTabs() {},
    reverseTabs() {},
    unsplitTabs() {},
  };
}

type SplitBrowser = typeof gBrowser & {
  addTabSplitView(
    tabs: SplitViewContextTab[],
    options: { insertBefore: SplitViewContextTab },
  ): SplitViewWrapper | null;
};

type OpenPopup = XULElement & {
  triggerNode?: Element;
};

async function waitFor(check: () => boolean, message: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert(check(), message);
}

/**
 * Drive the native popupshowing path with the tab a real right-click would
 * supply as triggerNode, without leaving a widget-level popup open in the
 * shared test window.
 */
function showTabContextMenu(
  menu: OpenPopup,
  tab: SplitViewContextTab,
): void {
  Object.defineProperty(menu, "triggerNode", {
    value: tab,
    configurable: true,
  });
  menu.dispatchEvent(
    new Event("popupshowing", { bubbles: true, cancelable: true }),
  );
}

function hideTabContextMenu(menu: OpenPopup): void {
  menu.dispatchEvent(new Event("popuphidden", { bubbles: true }));
}

/**
 * Drive the real tab context menu against a real split view. The helper
 * tests only cover logSplitViewContextState; this case proves the native
 * popupshowing caller passes native contextTabs through and updates the
 * visible menu rows and submenu without duplicating targets or diagnostics.
 */
async function testNativeContextMenuSplitState(): Promise<void> {
  const browser = gBrowser as unknown as SplitBrowser;
  const menu = document.getElementById("tabContextMenu") as OpenPopup | null;
  const tabContextMenu = globalThis.TabContextMenu as unknown as {
    contextTabs: SplitViewContextTab[];
  };
  const openInSplit = document.getElementById("context_moveTabToSplitView");
  assert(menu && openInSplit, "the native tab context menu is present");

  const originalTab = browser.selectedTab;
  const originalConfig = splitViewConfig();
  const pref = "browser.tabs.splitView.enabled";
  const hadPref = Services.prefs.prefHasUserValue(pref);
  const previousPref = Services.prefs.getBoolPref(pref, false);
  const created: SplitViewContextTab[] = [];
  const tabsBefore = new Set(browser.tabs);

  const { logger, lines } = makeLogger();
  let dispose = () => {};
  try {
    Services.prefs.setBoolPref(pref, true);
    setSplitViewConfig({ ...originalConfig, maxPanes: 3 });
    assertEquals(
      splitViewConfig().maxPanes,
      3,
      "menu configuration uses the requested three-pane limit",
    );

    const addTab = (label: string): SplitViewContextTab => {
      const tab = browser.addTab(
        `data:text/html,<title>QA ${label}</title>`,
        {
          triggeringPrincipal: Services.scriptSecurityManager
            .getSystemPrincipal(),
          inBackground: true,
          skipAnimation: true,
        },
      ) as unknown as SplitViewContextTab;
      created.push(tab);
      return tab;
    };
    const tabA = addTab("split A");
    const tabB = addTab("split B");
    const tabC = addTab("ordinary C");
    browser.addTabSplitView([tabA, tabB], { insertBefore: tabA });
    await waitFor(
      () => tabA.splitview === tabB.splitview && tabA.splitview !== null,
      "tabs A and B form a split view",
    );

    createRoot((cleanup) => {
      dispose = cleanup;
      initContextMenu(logger);
    });
    lines.length = 0;

    // The native popup resolves contextTabs from the right-clicked tab A,
    // not from the selected tab C.
    browser.selectedTab = tabC;
    await waitFor(
      () => browser.activeSplitView === null,
      "selecting ordinary C suspends the split view",
    );
    showTabContextMenu(menu, tabA);
    try {
      const contextFirst = tabContextMenu.contextTabs[0];
      assertEquals(
        contextFirst,
        tabA,
        "native contextTabs identifies right-clicked tab A " +
          `(actual=${
            contextFirst?.getAttribute("label")
          }/${contextFirst?.linkedPanel}, ` +
          `A=${tabA.getAttribute("label")}/${tabA.linkedPanel}, ` +
          `selected=${browser.selectedTab.getAttribute("label")})`,
      );
      const addPane = document.getElementById("floorp_addPaneToSplitView") as
        | XULElement
        | null;
      const moveMenu = document.getElementById("floorp_moveTabToPane") as
        | XULElement
        | null;
      assertEquals(
        openInSplit.hasAttribute("disabled"),
        true,
        "Open in Split View is disabled for a split-view member",
      );
      assertEquals(
        addPane?.hidden ?? true,
        true,
        "Add Pane stays hidden while the split is suspended by tab C",
      );
      assertEquals(
        moveMenu?.hidden ?? true,
        true,
        "Move to Pane stays hidden while the split is suspended by tab C",
      );
      assertEquals(
        lines.length,
        1,
        "a split-view member still emits one root diagnostic",
      );
    } finally {
      hideTabContextMenu(menu);
    }

    // Selecting split tab A activates the split view, so the pane-management
    // rows appear on the same native menu.
    browser.selectedTab = tabA;
    await waitFor(
      () => browser.activeSplitView !== null,
      "selecting split tab A activates the split view",
    );
    lines.length = 0;
    showTabContextMenu(menu, tabA);
    try {
      assertEquals(
        tabContextMenu.contextTabs[0],
        tabA,
        "native contextTabs still identifies tab A",
      );
      const addPane = document.getElementById("floorp_addPaneToSplitView");
      const moveMenu = document.getElementById("floorp_moveTabToPane");
      assert(addPane && moveMenu, "pane actions exist on the native menu");
      assertEquals(addPane.hidden, false, "Add Pane is visible");
      assertEquals(moveMenu.hidden, false, "Move to Pane is visible");
      assertEquals(
        openInSplit.hasAttribute("disabled"),
        true,
        "Open in Split View stays disabled for split tab A",
      );
      const rootDiagnostics = lines.length;
      assertEquals(
        rootDiagnostics,
        1,
        "active split member emits one root diagnostic",
      );

      const popup = document.getElementById(
        "floorp_moveTabToPanePopup",
      ) as OpenPopup | null;
      assert(popup, "Move to Pane creates its submenu popup");
      for (let opening = 0; opening < 2; opening++) {
        popup.dispatchEvent(
          new Event("popupshowing", { bubbles: true, cancelable: true }),
        );
        const targets = Array.from(popup.children);
        assertEquals(
          targets.length,
          1,
          "reopening the submenu does not duplicate target entries",
        );
        assertEquals(
          targets[0].getAttribute("data-floorp-context-menu-key"),
          "floorp.split-view.move-to-pane.2",
          "submenu entry addresses the other pane",
        );
        assertEquals(
          lines.length,
          rootDiagnostics,
          "opening the submenu adds no root diagnostic",
        );
      }
    } finally {
      hideTabContextMenu(menu);
    }

    // Right-clicking the ordinary tab C hides the pane actions and enables
    // the native Open in Split View entry.
    showTabContextMenu(menu, tabC);
    try {
      assertEquals(
        tabContextMenu.contextTabs[0],
        tabC,
        "native contextTabs identifies ordinary tab C",
      );
      const addPane = document.getElementById("floorp_addPaneToSplitView");
      const moveMenu = document.getElementById("floorp_moveTabToPane");
      assertEquals(
        addPane?.hidden ?? true,
        true,
        "Add Pane is hidden for an ordinary tab",
      );
      assertEquals(
        moveMenu?.hidden ?? true,
        true,
        "Move to Pane is hidden for an ordinary tab",
      );
      assertEquals(
        openInSplit.hasAttribute("disabled"),
        false,
        "Open in Split View is enabled for an ordinary tab",
      );
    } finally {
      hideTabContextMenu(menu);
    }

    // With the split removed, an ordinary popup must not emit any state
    // diagnostic at all.
    for (const tab of created.slice()) {
      if (tab.isConnected && browser.tabs.includes(tab)) {
        browser.removeTab(tab, { animate: false });
      }
    }
    created.length = 0;
    await waitFor(
      () => browser.activeSplitView === null,
      "removing the split tabs clears the active split view",
    );
    browser.selectedTab = originalTab;
    const ordinaryTab = browser.addTab("about:blank", {
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
      inBackground: true,
      skipAnimation: true,
    }) as unknown as SplitViewContextTab;
    created.push(ordinaryTab);
    await waitFor(
      () => ordinaryTab.isConnected,
      "ordinary fixture tab is connected",
    );
    lines.length = 0;
    showTabContextMenu(menu, ordinaryTab);
    try {
      assertEquals(
        lines.length,
        0,
        "ordinary popup with no active split emits zero state diagnostics",
      );
    } finally {
      hideTabContextMenu(menu);
    }
  } finally {
    dispose();
    for (const tab of created.reverse()) {
      if (tab.isConnected && browser.tabs.includes(tab)) {
        browser.removeTab(tab, { animate: false });
      }
    }
    for (const tab of Array.from(browser.tabs)) {
      if (!tabsBefore.has(tab)) browser.removeTab(tab, { animate: false });
    }
    if (originalTab?.isConnected && browser.tabs.includes(originalTab)) {
      browser.selectedTab = originalTab;
    }
    setSplitViewConfig(originalConfig);
    if (hadPref) Services.prefs.setBoolPref(pref, previousPref);
    else Services.prefs.clearUserPref(pref);
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve())
    );
  }
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "stays silent for an ordinary root popup",
      fn: () => {
        const { logger, lines } = makeLogger();
        const hasSplitTab = logSplitViewContextState(logger, null, [
          { splitview: null },
        ]);
        assertEquals(hasSplitTab, false, "ordinary tab is not a split member");
        assertEquals(lines.length, 0, "ordinary root popup logs nothing");

        logSplitViewContextState(logger, null, []);
        assertEquals(
          lines.length,
          0,
          "repeated ordinary openings stay silent",
        );
      },
    },
    {
      name: "logs once when an active split wrapper is open",
      fn: () => {
        const { logger, lines } = makeLogger();
        const hasSplitTab = logSplitViewContextState(
          logger,
          wrapper(2),
          [{ splitview: null }],
        );
        assertEquals(hasSplitTab, false, "wrapper state is not a split tab");
        assertEquals(lines.length, 1, "active wrapper logs one diagnostic");
        assert(
          lines[0].includes("activeSplitView=true") &&
            lines[0].includes("activeTabs=2"),
          "diagnostic reports wrapper state and active pane count",
        );

        logSplitViewContextState(logger, wrapper(2), [{ splitview: null }]);
        assertEquals(
          lines.length,
          2,
          "each opening emits exactly one line",
        );
      },
    },
    {
      name: "logs once when the context tab belongs to a split view",
      fn: () => {
        const { logger, lines } = makeLogger();
        const hasSplitTab = logSplitViewContextState(logger, null, [
          { splitview: {} as XULElement },
        ]);
        assertEquals(hasSplitTab, true, "split-member tab is detected");
        assertEquals(lines.length, 1, "split-member tab logs one diagnostic");
        assert(
          lines[0].includes("activeSplitView=false") &&
            lines[0].includes("hasSplitViewTab=true"),
          "diagnostic reports the split-member condition",
        );
      },
    },
    {
      name: "native tab context menu updates panes, submenu and diagnostics",
      fn: testNativeContextMenuSplitState,
    },
  ];

  await runTests("context-menu-diagnostic.test.ts", tests);
}
