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
      name: "ordinary to split to ordinary clears synchronously before frames drain",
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
  ];

  await runTests("active-pane-tracker-tab-select.test.ts", tests);
}
