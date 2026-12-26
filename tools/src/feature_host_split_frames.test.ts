// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals } from "@std/assert";
import { createRoot } from "solid-js";

// Keep the production registration, retirement and frame callbacks. Mock
// chrome's drawing endpoints and explicitly deliver even cancelled callbacks.
const source = new URL(
  "../../browser-features/chrome/common/split-view/patches/event-listeners.ts",
  import.meta.url,
);
const file = await Deno.readTextFile(source);
const url = (s: string) =>
  "data:application/typescript," + encodeURIComponent(s);

async function fixture() {
  const effects: string[] = [];
  const frames: Array<() => void> = [];
  const cancelled: number[] = [];
  const tabContainer = new EventTarget();
  const tabpanels = {
    splitViewPanels: ["a", "b"],
    getAttribute: () => "",
    querySelectorAll: () => [],
  };
  const doc = {
    getElementById: (name: string) =>
      name === "tabbrowser-tabpanels" ? tabpanels : null,
  };
  const pair = (ids: string[]) => {
    const wrapper = {
      tabs: [] as Array<
        {
          linkedPanel: string;
          splitview: object;
          ownerDocument: object;
          isConnected: boolean;
        }
      >,
    };
    wrapper.tabs = ids.map((linkedPanel) => ({
      linkedPanel,
      splitview: wrapper,
      ownerDocument: doc,
      isConnected: true,
    }));
    return wrapper;
  };
  const a = pair(["a", "b"]), b = pair(["c", "d"]);
  const browser = {
    tabContainer,
    tabpanels,
    activeSplitView: a,
    tabs: [...a.tabs, ...b.tabs],
  };
  const target = {
    browser,
    document: doc,
    requestAnimationFrame(callback: () => void) {
      return frames.push(callback);
    },
    cancelAnimationFrame(id: number) {
      cancelled.push(id);
    },
    effect(name: string) {
      effects.push(name);
    },
  };
  const endpoints = url(`
    export const state={};
    export const getGBrowser=()=>state.target.browser;
    export const resolveLayoutForSplitTabs=()=>{state.target.effect("read");return "vertical";};
    export const applyLayoutAttribute=()=>state.target.effect("layout");
    export const hasNativeHorizontalSplitter=()=>false;
    export const updateHandles=()=>state.target.effect("handles");
    export const updatePaneDragGrips=()=>state.target.effect("grips");
    // ${crypto.randomUUID()}
  `);
  (await import(endpoints)).state.target = target;
  const code = file
    .replace('"solid-js"', JSON.stringify(import.meta.resolve("solid-js")))
    .replace(
      '"../utils/effective-layout.js"',
      JSON.stringify(new URL("../utils/effective-layout.ts", source)),
    )
    .replace(
      /"(\.\.[^"]+|\.\/session-restore)\.js"/g,
      JSON.stringify(endpoints),
    );
  const { initSplitViewEvents } = await import(url(`
    import {state} from "${endpoints}";
    const {document,requestAnimationFrame,cancelAnimationFrame}=state.target;
    ${code}
  `));
  const dispose = createRoot((stop) => {
    initSplitViewEvents({ debug() {} });
    return stop;
  });
  const deliver = (type: string, splitview: typeof a) =>
    tabContainer.dispatchEvent(
      new CustomEvent(type, {
        detail: { tabs: splitview.tabs, splitview },
      }),
    );
  return {
    activate: (split = a) => deliver("TabSplitViewActivate", split),
    deactivate: (split = a) => deliver("TabSplitViewDeactivate", split),
    a,
    b,
    browser,
    tabpanels,
    effects,
    cancelled,
    frames,
    target,
    dispose,
    [Symbol.dispose]: dispose,
  };
}

for (
  const cause of [
    "stop",
    "deactivate",
    "replace",
    "other split",
    "moved",
    "other panels",
    "detached",
    "reordered",
  ]
) {
  Deno.test(
    "Split View cannot paint a stale activation after " + cause,
    async () => {
      using t = await fixture();
      t.activate();
      assertEquals(t.frames.length, 1);
      switch (cause) {
        case "stop":
          t.dispose();
          break;
        case "deactivate":
          t.deactivate();
          break;
        case "replace":
          t.target.browser = { ...t.browser };
          break;
        case "other split":
          t.browser.activeSplitView = t.b;
          t.tabpanels.splitViewPanels = ["c", "d"];
          break;
        case "moved":
          t.a.tabs[0].ownerDocument = {};
          break;
        case "other panels":
          t.tabpanels.splitViewPanels = ["a", "c"];
          break;
        case "detached":
          t.a.tabs[0].isConnected = false;
          break;
        case "reordered":
          t.a.tabs.reverse();
          t.tabpanels.splitViewPanels.reverse();
          break;
      }
      const before = [...t.effects];
      t.frames[0]();
      assertEquals(t.effects, before);
      if (cause === "stop" || cause === "deactivate") {
        assertEquals(t.cancelled, [1]);
      }
    },
  );
}

Deno.test("Split View keeps only the newest frame and ignores a foreign activation", async () => {
  using t = await fixture();
  t.activate();
  t.activate();
  t.b.tabs[0].ownerDocument = {};
  t.activate(t.b);
  assertEquals(t.cancelled, [1]);
  assertEquals(t.frames.length, 2);
  t.frames[0]();
  assertEquals(t.effects, []);
  t.frames[1]();
  assertEquals(t.effects, ["grips", "read", "layout", "handles", "grips"]);
  t.dispose();
  t.activate();
  assertEquals(t.frames.length, 2);
  assertEquals(t.cancelled, [1]);
});

for (const step of ["read", "layout", "handles"]) {
  Deno.test("Split View stops painting if retired during " + step, async () => {
    using t = await fixture();
    t.target.effect = (name: string) => {
      t.effects.push(name);
      if (name === step) t.dispose();
    };
    t.activate();
    t.frames[0]();
    assert(t.effects.includes(step));
    assertEquals(t.effects.at(-1), step);
  });
}

Deno.test("a late deactivation cannot remove another active split's grips", async () => {
  using t = await fixture();
  t.activate();
  t.frames[0]();
  const before = [...t.effects];
  t.deactivate(t.b);
  assertEquals(t.effects, before);
  t.deactivate();
  assertEquals(t.effects, [...before, "grips"]);
});
