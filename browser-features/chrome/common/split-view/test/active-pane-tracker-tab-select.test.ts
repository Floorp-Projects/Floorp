// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { createRoot } from "solid-js";
import { initActivePaneTracker } from "../patches/active-pane-tracker.ts";
import type {
  SplitViewGBrowser,
  SplitViewTab,
  SplitViewWrapper,
} from "../data/types.ts";
import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../../test/utils/test_harness.ts";

const noopLogger = {
  debug() {},
  warn() {},
  error() {},
} as unknown as ConsoleInstance;

function makeTab(label: string): SplitViewTab {
  return {
    linkedBrowser: null,
    linkedPanel: `${label}-panel`,
    splitview: null,
    selected: false,
    label,
  };
}

type WarmBrowser = {
  mDestroyed: boolean;
  isRemoteBrowser: boolean;
  docShellIsActive: boolean;
  renderLayers: boolean;
  preserveLayers(value: boolean): void;
  frameLoader: { remoteTab: { priorityHint: boolean } };
};

function makeRestoredTab(label: string, panelId: string): {
  tab: SplitViewTab;
  browser: WarmBrowser;
} {
  const browser: WarmBrowser = {
    mDestroyed: false,
    isRemoteBrowser: true,
    docShellIsActive: false,
    renderLayers: false,
    preserveLayers() {},
    frameLoader: { remoteTab: { priorityHint: false } },
  };
  const tab = {
    linkedBrowser: browser as unknown as XULElement,
    linkedPanel: panelId,
    splitview: null,
    selected: false,
    label,
    // The warm helper skips tabs whose embedding window document is hidden.
    ownerGlobal: { document: { hidden: false } },
  } as unknown as SplitViewTab;
  return { tab, browser };
}

function makeWrapper(tabs: SplitViewTab[]): SplitViewWrapper {
  return {
    tabs,
    addTabs() {},
    reverseTabs() {},
    unsplitTabs() {},
  };
}

function setGlobal(
  key: string,
  value: unknown,
): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, {
    value,
    configurable: true,
    writable: true,
  });
  return () => {
    if (descriptor) {
      Object.defineProperty(globalThis, key, descriptor);
    } else {
      Reflect.deleteProperty(globalThis, key);
    }
  };
}

function createTabContainer(): {
  element: XULElement;
  dispatch: (type: string) => void;
  listenerCount: (type: string) => number;
} {
  const handlers = new Map<string, Array<() => void>>();
  const element = {
    addEventListener(type: string, handler: () => void) {
      const list = handlers.get(type) ?? [];
      list.push(handler);
      handlers.set(type, list);
    },
    removeEventListener(type: string, handler: () => void) {
      const list = handlers.get(type) ?? [];
      handlers.set(
        type,
        list.filter((registered) => registered !== handler),
      );
    },
  } as unknown as XULElement;
  return {
    element,
    dispatch(type: string) {
      for (const handler of [...(handlers.get(type) ?? [])]) {
        handler();
      }
    },
    listenerCount(type: string) {
      return handlers.get(type)?.length ?? 0;
    },
  };
}

function installRafQueue(): {
  pending: () => number;
  flushOne: () => void;
  restore: () => void;
} {
  let nextId = 1;
  const pending = new Map<number, FrameRequestCallback>();
  const restoreRaf = setGlobal("requestAnimationFrame", (
    cb: FrameRequestCallback,
  ) => {
    const id = nextId++;
    pending.set(id, cb);
    return id;
  });
  const restoreCancel = setGlobal("cancelAnimationFrame", (id: number) => {
    pending.delete(id);
  });
  return {
    pending: () => pending.size,
    flushOne: () => {
      const entry = pending.entries().next();
      if (entry.done) return;
      const [id, cb] = entry.value;
      pending.delete(id);
      cb(0);
    },
    restore: () => {
      restoreCancel();
      restoreRaf();
    },
  };
}

function ensureRoot(): {
  element: HTMLElement;
  cleanup: () => void;
} {
  const existing = document.getElementById(
    "tabbrowser-tabpanels",
  ) as HTMLElement | null;
  if (existing) {
    const originalAttr = existing.getAttribute("data-floorp-split");
    return {
      element: existing,
      cleanup: () => {
        if (originalAttr === null) {
          existing.removeAttribute("data-floorp-split");
        } else {
          existing.setAttribute("data-floorp-split", originalAttr);
        }
      },
    };
  }
  const created = document.createElement("div");
  created.id = "tabbrowser-tabpanels";
  document.documentElement!.appendChild(created);
  return {
    element: created,
    cleanup: () => created.remove(),
  };
}

interface Scenario {
  gb: SplitViewGBrowser;
  container: ReturnType<typeof createTabContainer>;
  marker: HTMLElement;
  raf: ReturnType<typeof installRafQueue>;
  dispose: () => void;
  cleanup: () => void;
}

function setupScenario(): Scenario {
  const { element: root, cleanup: cleanupRoot } = ensureRoot();
  // The ordinary-tab fast path is keyed on the split-view root attribute;
  // keep the environment ordinary for the duration of the scenario.
  root.removeAttribute("data-floorp-split");
  const marker = document.createElement("div");
  marker.setAttribute("data-floorp-active-pane", "true");
  root.appendChild(marker);

  const container = createTabContainer();
  const tabs = [makeTab("a"), makeTab("b")];
  const gb = {
    tabpanels: null,
    tabContainer: container.element,
    tabs,
    selectedTab: tabs[0],
    selectedTabs: [],
    activeSplitView: null,
  } as unknown as SplitViewGBrowser;

  const restoreGBrowser = setGlobal("gBrowser", gb);
  const raf = installRafQueue();
  let dispose = () => {};
  createRoot((disposeRoot) => {
    dispose = disposeRoot;
    initActivePaneTracker(noopLogger);
  });

  return {
    gb,
    container,
    marker,
    raf,
    dispose,
    cleanup: () => {
      dispose();
      raf.restore();
      restoreGBrowser();
      marker.remove();
      cleanupRoot();
      assertEquals(
        container.listenerCount("TabSelect"),
        0,
        "cleanup removes the TabSelect listener",
      );
    },
  };
}

function runWithScenario(run: (scenario: Scenario) => void): void {
  const scenario = setupScenario();
  try {
    run(scenario);
  } finally {
    scenario.cleanup();
  }
}

interface RestoredSplitScenario {
  gb: SplitViewGBrowser;
  container: ReturnType<typeof createTabContainer>;
  marker: HTMLElement;
  root: HTMLElement;
  panels: HTMLElement[];
  tabs: SplitViewTab[];
  browsers: WarmBrowser[];
  setTabStateCalls: Array<{ tab: SplitViewTab; state: number }>;
  raf: ReturnType<typeof installRafQueue>;
  cleanup: () => void;
}

/**
 * Session restore can leave `activeSplitView` null while `splitViewPanels`
 * still names the restored panes. Isolate the tabpanels root so the deck and
 * pane class sync never touches the live browser's real tabpanels.
 */
function setupRestoredSplitScenario(
  hasFloorpSplitAttr: boolean,
): RestoredSplitScenario {
  const existingRoot = document.getElementById("tabbrowser-tabpanels");
  const originalRootId = existingRoot?.getAttribute("id") ?? null;
  existingRoot?.removeAttribute("id");

  const root = document.createElement("div");
  root.id = "tabbrowser-tabpanels";
  if (hasFloorpSplitAttr) {
    root.setAttribute("data-floorp-split", "true");
  }
  document.documentElement!.appendChild(root);

  const suffix = crypto.randomUUID().slice(0, 8);
  const panelIds = [
    `floorp-restored-${suffix}-a`,
    `floorp-restored-${suffix}-b`,
  ];
  const panels = panelIds.map((id) => {
    const panel = document.createElement("div");
    panel.id = id;
    panel.classList.add("split-view-panel");
    root.appendChild(panel);
    return panel;
  });
  Object.defineProperty(root, "splitViewPanels", {
    value: panelIds,
    configurable: true,
  });

  const marker = document.createElement("div");
  marker.setAttribute("data-floorp-active-pane", "true");
  root.appendChild(marker);

  const restored = panelIds.map((id, index) =>
    makeRestoredTab(index === 0 ? "a" : "b", id)
  );
  const tabs = restored.map(({ tab }) => tab);
  tabs[0].selected = true;
  const browsers = restored.map(({ browser }) => browser);

  const states = new Map<SplitViewTab, number>();
  const setTabStateCalls: Array<{ tab: SplitViewTab; state: number }> = [];
  const switcher = {
    STATE_UNLOADED: 0,
    STATE_LOADING: 1,
    STATE_LOADED: 2,
    STATE_UNLOADING: 3,
    getTabState: (tab: SplitViewTab) => states.get(tab) ?? 0,
    setTabState: (tab: SplitViewTab, state: number) => {
      setTabStateCalls.push({ tab, state });
      states.set(tab, state);
    },
  };

  const container = createTabContainer();
  const gb = {
    tabpanels: root,
    tabContainer: container.element,
    tabs,
    selectedTab: tabs[0],
    selectedTabs: [],
    activeSplitView: null,
    _getSwitcher: () => switcher,
  } as unknown as SplitViewGBrowser;

  const restoreGBrowser = setGlobal("gBrowser", gb);
  const raf = installRafQueue();
  let dispose = () => {};
  createRoot((disposeRoot) => {
    dispose = disposeRoot;
    initActivePaneTracker(noopLogger);
  });

  return {
    gb,
    container,
    marker,
    root,
    panels,
    tabs,
    browsers,
    setTabStateCalls,
    raf,
    cleanup: () => {
      dispose();
      raf.restore();
      restoreGBrowser();
      root.remove();
      if (existingRoot) {
        existingRoot.setAttribute(
          "id",
          originalRootId ?? "tabbrowser-tabpanels",
        );
      }
      assertEquals(
        container.listenerCount("TabSelect"),
        0,
        "cleanup removes the TabSelect listener",
      );
    },
  };
}

function runWithRestoredScenario(
  hasFloorpSplitAttr: boolean,
  run: (scenario: RestoredSplitScenario) => void,
): void {
  const scenario = setupRestoredSplitScenario(hasFloorpSplitAttr);
  try {
    run(scenario);
  } finally {
    scenario.cleanup();
  }
}

function drainFrames(raf: ReturnType<typeof installRafQueue>): void {
  let guard = 0;
  while (raf.pending() > 0 && guard < 20) {
    raf.flushOne();
    guard++;
  }
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "ordinary tab select requests no frame and clears stale indicator",
      fn: () => {
        runWithScenario(({ container, marker, raf }) => {
          container.dispatch("TabSelect");
          assertEquals(
            marker.hasAttribute("data-floorp-active-pane"),
            false,
            "stale indicator clears synchronously",
          );
          assertEquals(
            raf.pending(),
            0,
            "ordinary tab select schedules no frame",
          );
        });
      },
    },
    {
      name: "split tab select schedules the nested pane sync frames",
      fn: () => {
        runWithScenario(({ gb, container, raf }) => {
          const tabs = gb.tabs;
          gb.activeSplitView = makeWrapper(tabs);
          gb.selectedTab = tabs[0];
          container.dispatch("TabSelect");
          assertEquals(
            raf.pending(),
            1,
            "split-active tab select schedules one frame",
          );
          raf.flushOne();
          assertEquals(
            raf.pending(),
            1,
            "outer frame queues the nested pane sync frame",
          );
          raf.flushOne();
          assertEquals(raf.pending(), 0, "queued frames drain cleanly");
        });
      },
    },
    {
      name:
        "ordinary to split to ordinary clears synchronously before frames drain",
      fn: () => {
        runWithScenario(({ gb, container, marker, raf }) => {
          const tabs = gb.tabs;
          gb.activeSplitView = makeWrapper(tabs);
          gb.selectedTab = tabs[0];
          container.dispatch("TabSelect");
          assertEquals(
            raf.pending(),
            1,
            "entering split schedules a frame",
          );

          marker.setAttribute("data-floorp-active-pane", "true");
          gb.activeSplitView = null;
          container.dispatch("TabSelect");
          assertEquals(
            marker.hasAttribute("data-floorp-active-pane"),
            false,
            "leaving split clears the indicator synchronously",
          );
          assertEquals(
            raf.pending(),
            1,
            "leaving split does not add a frame request",
          );

          raf.flushOne();
          assertEquals(
            marker.hasAttribute("data-floorp-active-pane"),
            false,
            "a frame queued while split was active does not restore the indicator",
          );
          while (raf.pending() > 0) {
            raf.flushOne();
          }
        });
      },
    },
    {
      name: "delayed split activation still schedules the activation refresh",
      fn: () => {
        runWithScenario(({ gb, container, raf }) => {
          // Ordinary tab select first: hot path stays quiet.
          container.dispatch("TabSelect");
          assertEquals(
            raf.pending(),
            0,
            "ordinary tab select before split schedules nothing",
          );

          gb.activeSplitView = makeWrapper(gb.tabs);
          container.dispatch("TabSplitViewActivate");
          assertEquals(
            raf.pending(),
            1,
            "delayed split activation schedules its frame",
          );
          raf.flushOne();
          assertEquals(
            raf.pending(),
            0,
            "activation refresh completes in one frame",
          );
        });
      },
    },
    {
      name: "wrapper-less restored split syncs panes and warms their browsers",
      fn: () => {
        runWithRestoredScenario(
          true,
          ({ container, panels, tabs, browsers, setTabStateCalls, raf }) => {
            assertEquals(
              panels.every((panel) =>
                !panel.classList.contains("split-view-panel-active")
              ),
              true,
              "restored panes start without the active class",
            );
            container.dispatch("TabSelect");
            assertEquals(
              raf.pending(),
              1,
              "restored split schedules one frame",
            );
            raf.flushOne();
            assertEquals(
              raf.pending(),
              1,
              "outer frame queues the nested pane sync frame",
            );
            raf.flushOne();

            assertEquals(
              panels.every((panel) =>
                panel.classList.contains("split-view-panel-active")
              ),
              true,
              "both restored panes receive split-view-panel-active",
            );
            assertEquals(
              panels.every((panel) =>
                panel.classList.contains("deck-selected")
              ),
              true,
              "both restored panes receive deck-selected",
            );
            assertEquals(
              setTabStateCalls.length,
              tabs.length,
              "every restored pane browser is warmed through the switcher",
            );
            assert(
              setTabStateCalls.every(({ state }) => state === 1),
              "unloaded remote panes are moved to STATE_LOADING",
            );
            assert(
              browsers.every((browser) =>
                browser.docShellIsActive && browser.renderLayers &&
                browser.frameLoader.remoteTab.priorityHint
              ),
              "revived restored pane browsers are active with layer priority",
            );
            drainFrames(raf);
          },
        );
      },
    },
    {
      name:
        "wrapper-less panels without split attr clear synchronously and schedule nothing",
      fn: () => {
        runWithRestoredScenario(
          false,
          ({ container, marker, panels, setTabStateCalls, raf }) => {
            container.dispatch("TabSelect");
            assertEquals(
              marker.hasAttribute("data-floorp-active-pane"),
              false,
              "stale indicator clears synchronously without the split attribute",
            );
            assertEquals(
              raf.pending(),
              0,
              "no split attribute means no frame is scheduled",
            );
            assertEquals(
              panels.some((panel) =>
                panel.classList.contains("split-view-panel-active") ||
                panel.classList.contains("deck-selected")
              ),
              false,
              "panes stay untouched when the split is not live",
            );
            assertEquals(
              setTabStateCalls.length,
              0,
              "no pane browser warming runs without the split attribute",
            );
          },
        );
      },
    },
  ];

  await runTests("active-pane-tracker-tab-select.test.ts", tests);
}
