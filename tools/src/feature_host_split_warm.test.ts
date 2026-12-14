// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertThrows } from "@std/assert";
import { createRoot } from "solid-js";

const root = new URL(
  "../../browser-features/chrome/common/split-view/",
  import.meta.url,
);
const url = (text: string) =>
  "data:application/typescript," + encodeURIComponent(text);

// Deliver cancelled callbacks too, including after the next activation.
async function fixture(fault?: string) {
  const events = new Set<string>();
  class Target extends EventTarget {
    override addEventListener(
      name: string,
      callback: EventListenerOrEventListenerObject | null,
    ) {
      super.addEventListener(name, callback);
      events.add(name);
      if (fault === name) throw new Error("injected " + name);
    }
    override removeEventListener(
      name: string,
      callback: EventListenerOrEventListenerObject | null,
    ) {
      super.removeEventListener(name, callback);
      events.delete(name);
    }
  }
  const frames = new Map<number, () => void>();
  let count = 0;
  const effects: string[] = [];
  const tabContainer = new Target();
  const tabpanels = Object.assign(new Target(), {
    splitViewPanels: ["a", "b"],
    hasAttribute: () => true,
    getAttribute: () => null,
    querySelectorAll: () => [],
    querySelector: () => null,
    children: [],
  });
  const document = Object.assign(new Target(), {
    hidden: false,
    getElementById: () => tabpanels,
  });
  const tabs = ["a", "b", "c", "d"].map((linkedPanel) => ({
    linkedPanel,
    ownerDocument: document,
    isConnected: true,
    closing: false,
    linkedBrowser: {},
    splitview: null as object | null,
  }));
  const a = { tabs: tabs.slice(0, 2) }, b = { tabs: tabs.slice(2) };
  for (const tab of tabs) tab.splitview = a.tabs.includes(tab) ? a : b;
  const browser = {
    tabContainer,
    tabpanels,
    tabs,
    activeSplitView: a,
    selectedTab: tabs[0],
  };
  let mutated = () => {};
  let connected = false;
  const mock = {
    document,
    browser,
    CSS: { escape: (s: string) => s },
    console: { createInstance: () => ({ debug() {}, warn() {} }) },
    requestAnimationFrame(f: () => void) {
      frames.set(++count, f);
      return count;
    },
    cancelAnimationFrame(id: number) {
      frames.delete(id);
    },
    MutationObserver: class {
      constructor(callback: (events: object[]) => void) {
        mutated = () =>
          callback([{
            type: "attributes",
            attributeName: "class",
            target: { classList: { contains: () => true } },
          }]);
      }
      observe() {
        connected = true;
        if (fault === "observer") throw new Error("injected observer");
      }
      disconnect() {
        connected = false;
      }
    },
    warm: () => effects.push("warm " + browser.selectedTab.linkedPanel),
    sync: () => {
      effects.push("sync");
      return [];
    },
  };
  const hooks = url(`
    export const state={};
    export const getGBrowser=()=>state.mock.browser;
    export const syncSplitDeckSelectedClasses=()=>state.mock.sync();
    export const hasLiveSplitPanelsState=(n,active)=>active && n>=2;
    export const ensureSplitPaneTabBrowsersAreWarmed=()=>state.mock.warm();
    // ${crypto.randomUUID()}
  `);
  (await import(hooks)).state.mock = mock;
  const file = await Deno.readTextFile(
    new URL("patches/active-pane-tracker.ts", root),
  );
  const code = file.replace(
    '"solid-js"',
    JSON.stringify(import.meta.resolve("solid-js")),
  ).replace(/"\.\.?\/[^"]+\.js"/g, JSON.stringify(hooks));
  const { initActivePaneTracker } = await import(url(`
    import {state} from "${hooks}";
    const {document,console,requestAnimationFrame,cancelAnimationFrame,CSS,MutationObserver}=state.mock;
    ${code}
  `));
  const send = (type: string, from?: typeof tabs[number]) => {
    const target = type === "TabSwitched"
      ? tabpanels
      : type === "visibilitychange"
      ? document
      : tabContainer;
    const event = new CustomEvent(type, {
      detail: {
        tab: from ?? browser.selectedTab,
        tabs: browser.activeSplitView.tabs,
        splitview: browser.activeSplitView,
      },
    });
    if (type === "SSTabRestored") {
      Object.defineProperty(event, "target", {
        value: from ?? browser.activeSplitView.tabs[1],
      });
    }
    target.dispatchEvent(event);
  };
  const next = () => {
    const queued = [...frames.values()];
    frames.clear();
    for (const work of queued) work();
  };
  return {
    document,
    browser,
    effects,
    frames,
    send,
    next,
    mutate: () => mutated(),
    requested: () => count,
    switch() {
      browser.activeSplitView = b;
      browser.selectedTab = tabs[2];
      tabpanels.splitViewPanels = ["c", "d"];
    },
    start: () =>
      createRoot((dispose) => {
        try {
          initActivePaneTracker({ debug() {}, warn() {} });
          return dispose;
        } catch (e) {
          dispose();
          throw e;
        }
      }),
    detached() {
      assertEquals([...events], []);
      assert(!connected);
      assertEquals(frames.size, 0);
    },
  };
}

Deno.test("Split View coalesces activation and selection bursts and paints only the current panes", async () => {
  const f = await fixture();
  const dispose = f.start();
  for (let n = 0; n < 128; n++) {
    f.send("TabSelect");
    f.send("TabSplitViewActivate");
  }
  assertEquals(f.frames.size, 1);
  assertEquals(f.requested(), 1);
  const [stale] = f.frames.values();
  f.send("TabSplitViewDeactivate");
  f.switch();
  f.send("TabSplitViewActivate");
  stale();
  assertEquals(f.effects, []);
  f.next();
  f.next();
  f.next();
  assertEquals(f.frames.size, 0);
  const warm = f.effects.filter((x) => x.startsWith("warm"));
  assert(
    warm.length > 0 && warm.length <= 2 && warm.every((x) => x === "warm c"),
  );
  dispose();
  f.detached();
});
Deno.test("Split View ignores late notifications from a different split", async () => {
  const f = await fixture(), dispose = f.start();
  const previous = f.browser.selectedTab;
  f.switch();
  f.send("SSTabRestored", previous);
  f.send("TabSwitched", previous);
  assertEquals(f.requested(), 0);
  assertEquals(f.effects, []);
  dispose();
  f.detached();
});
for (const signal of ["SSTabRestored", "TabSwitched", "visibilitychange"]) {
  Deno.test(
    "Split View refreshes from " + signal + " without a new selection",
    async () => {
      const f = await fixture();
      const dispose = f.start();
      f.send(signal);
      f.next();
      f.next();
      f.next();
      assert(f.effects.includes("warm a"));
      assertEquals(f.frames.size, 0);
      dispose();
      f.detached();
    },
  );
}
for (
  const stop of [
    "close",
    "deactivate",
    "hidden",
    "replacement",
    "second frame",
    "observer",
  ]
) {
  Deno.test("Split View cancels pending work at " + stop, async () => {
    const f = await fixture(), dispose = f.start();
    if (stop === "observer") f.mutate();
    else f.send("TabSelect");
    if (stop === "second frame") f.next();
    const retained = [...f.frames.values()];
    assert(retained.length);
    if (stop === "hidden") {
      f.document.hidden = true;
      f.send("visibilitychange");
    } else if (stop === "deactivate") f.send("TabSplitViewDeactivate");
    else if (stop === "replacement") f.switch();
    else dispose();
    f.effects.length = 0;
    for (const work of retained) work();
    f.next();
    f.next();
    assertEquals(f.effects, []);
    dispose();
    f.detached();
  });
}
for (
  const step of [
    "TabSelect",
    "TabSplitViewActivate",
    "TabSplitViewDeactivate",
    "SSTabRestored",
    "TabSwitched",
    "visibilitychange",
    "observer",
  ]
) {
  Deno.test(
    "Split View undoes partial pane listener registration at " + step,
    async () => {
      const f = await fixture(step);
      assertThrows(f.start, Error, "injected " + step);
      f.detached();
    },
  );
}
