// SPDX-License-Identifier: MPL-2.0
import { assert, assertEquals, assertThrows } from "@std/assert";

const root = new URL(
  "../../browser-features/chrome/common/split-view/patches/",
  import.meta.url,
);
const url = (s: string) =>
  "data:application/typescript," + encodeURIComponent(s);

async function fixture(fault?: string) {
  const effects: string[] = [];
  const frames: Array<() => void> = [];
  const cancelled: number[] = [];
  class Panels {
    children = [];
    get splitViewPanels() {
      return [];
    }
    set splitViewPanels(_v: string[]) {
      effects.push("panels");
    }
    removeAttribute(key: string) {
      effects.push(key);
    }
    setSplitViewActive() {
      effects.push("active");
    }
    removeTabsFromSplitview() {
      effects.push("remove");
    }
  }
  class Wrapper {
    tabs = [{ linkedPanel: "a", linkedBrowser: {} }, {
      linkedPanel: "b",
      linkedBrowser: {},
    }];
    reverseTabs() {
      effects.push("reverse");
    }
  }
  const panels = new Panels();
  const browser = {
    tabpanels: panels,
    showSplitViewPanels(_tabs: Wrapper["tabs"]) {
      effects.push("show");
    },
  };
  const hooks = url(`
    export const mock={};
    export const getGBrowser=()=>mock.browser;
    export const clearSplitHandles=()=>{};
    export const clearGridStyles=()=>{};
    export const applySplitViewSessionMarkersForTabs=()=>mock.log("markers");
    export const resolveLayoutForPanelIds=()=>"horizontal";
    export const ensureSplitPanelsActiveClassFromState=()=>{};
    export const refreshActiveSplitPaneIndicator=()=>{};
    export const resetSplitPanelPresentationState=()=>{};
    export const ensureSelectedPanelDeckSelected=()=>{};
    export const forceCleanupDragState=()=>mock.log("cleanup");
    export const ensureSplitPaneTabBrowsersAreWarmed=()=>mock.log("warm");
    export const scheduleSplitPaneWarmRetries=()=>mock.log("timers");
    export const reorderSplitTabsForDesiredOrder=()=>{};
    // ${crypto.randomUUID()}
  `);
  const { mock } = await import(hooks);
  Object.assign(mock, {
    browser,
    document: { getElementById: () => null, querySelectorAll: () => [] },
    customElements: { get: () => Wrapper },
    log: (s: string) => effects.push(s),
    cancelAnimationFrame: (id: number) => cancelled.push(id),
    requestAnimationFrame: (f: () => void) => frames.push(f),
  });
  async function load(name: string) {
    const code = (await Deno.readTextFile(new URL(name + ".ts", root)))
      .replace(
        '"./owned-overrides.js"',
        JSON.stringify(new URL("owned-overrides.ts", root)),
      )
      .replace(/"\.\.?\/[^"]+\.js"/g, JSON.stringify(hooks));
    return import(url(`
      import {mock} from "${hooks}";
      const {document,customElements,requestAnimationFrame,cancelAnimationFrame}=mock;
      ${code}
    `));
  }
  const { patchTabpanels } = await load("tabpanels-patch");
  const { patchSplitViewWrapper } = await load("wrapper-patch");
  const logger = {
    debug(s: string) {
      if (fault && s.includes(fault)) throw new Error("injected");
    },
    warn() {},
    error() {},
  };
  const describe = () => [
    Object.getOwnPropertyDescriptor(panels, "splitViewPanels"),
    Object.getOwnPropertyDescriptor(panels, "setSplitViewActive"),
    Object.getOwnPropertyDescriptor(panels, "removeTabsFromSplitview"),
    Object.getOwnPropertyDescriptor(browser, "showSplitViewPanels"),
    Object.getOwnPropertyDescriptor(Wrapper.prototype, "reverseTabs"),
  ];
  return {
    effects,
    frames,
    cancelled,
    browser,
    panels,
    Wrapper,
    describe,
    install: () => patchTabpanels(logger, {}, () => effects.push("paint")),
    wrapper: () => patchSplitViewWrapper(logger),
  };
}

for (
  const fault of [
    "splitViewPanels setter/getter patched",
    "setSplitViewActive method patched",
    "removeTabsFromSplitview method patched",
    "showSplitViewPanels patched",
    "MozTabpanels patched successfully",
    "reverseTabs patched",
  ]
) {
  Deno.test(
    "Split View rolls back every descriptor when interrupted after " + fault,
    async () => {
      const t = await fixture(fault);
      const before = t.describe();
      assertThrows(
        fault.startsWith("reverse") ? t.wrapper : t.install,
        Error,
        "injected",
      );
      assertEquals(t.describe(), before);
    },
  );
}

Deno.test("a refused method override cannot strand an installed panel setter", async () => {
  const t = await fixture();
  Object.defineProperty(t.panels, "removeTabsFromSplitview", {
    value: () => {},
    writable: false,
    configurable: false,
  });
  const before = t.describe();
  assertThrows(t.install, TypeError);
  assertEquals(t.describe(), before);
});

Deno.test("Split View restores all original descriptor flags and inherited methods", async () => {
  const t = await fixture();
  for (
    const [obj, key] of [[t.panels, "setSplitViewActive"], [
      t.panels,
      "removeTabsFromSplitview",
    ], [t.Wrapper.prototype, "reverseTabs"]] as const
  ) {
    Object.defineProperty(obj, key, {
      value: () => {},
      enumerable: true,
      configurable: true,
      writable: key !== "reverseTabs",
    });
  }
  Object.defineProperty(t.panels, "splitViewPanels", {
    get: () => [],
    set: () => {},
    configurable: true,
    enumerable: true,
  });
  const before = t.describe();
  const a = t.install(), b = t.wrapper();
  assert(
    t.describe().every((item, i) =>
      item && (item.value ?? item.set) !== (before[i]?.value ?? before[i]?.set)
    ),
  );
  b.unpatch();
  a.unpatch();
  assertEquals(t.describe(), before);
  const released = [...t.effects];
  a.unpatch();
  b.unpatch();
  assertEquals(t.effects, released);
});

Deno.test("retiring Split View leaves other replacements alone and restores unaffected slots", async () => {
  const t = await fixture();
  const before = t.describe();
  const a = t.install(), b = t.wrapper();
  const next = () => {};
  t.panels.setSplitViewActive = next;
  t.browser.showSplitViewPanels = next;
  t.Wrapper.prototype.reverseTabs = next;
  const expected = t.describe();
  a.unpatch();
  b.unpatch();
  assertEquals(t.describe(), [
    before[0],
    expected[1],
    before[2],
    expected[3],
    expected[4],
  ]);
  assert(!t.effects.includes("cleanup"));
});

Deno.test("retained Split View callbacks and old drawing work are inert after release", async () => {
  const t = await fixture();
  const a = t.install(), b = t.wrapper();
  const wrapper = new t.Wrapper();
  const show = t.browser.showSplitViewPanels;
  const reverse = wrapper.reverseTabs;
  const setter = t.describe()[0]!.set!;
  const active = t.panels.setSplitViewActive;
  const remove = t.panels.removeTabsFromSplitview;
  show(wrapper.tabs);
  assert(t.effects.includes("markers") && t.frames.length > 0);
  a.unpatch();
  b.unpatch();
  const before = [...t.effects];
  for (const frame of [...t.frames]) frame();
  assertEquals(t.effects, before);
  show(wrapper.tabs);
  reverse.call(wrapper);
  active.call(t.panels);
  Reflect.apply(remove, t.panels, [[]]);
  setter.call(t.panels, []);
  assertEquals(t.effects, before);
});

Deno.test("panel presentation bounds redraws during repeated show and never sets retry timers", async () => {
  const t = await fixture();
  const a = t.install();
  const wrapper = new t.Wrapper();
  for (let i = 0; i < 32; i++) t.browser.showSplitViewPanels(wrapper.tabs);
  assertEquals(t.frames.length, 1);
  assert(!t.effects.includes("timers"));
  a.unpatch();
  assertEquals(t.cancelled, [1]);
  const before = [...t.effects];
  t.frames[0]();
  assertEquals(t.effects, before);
});
