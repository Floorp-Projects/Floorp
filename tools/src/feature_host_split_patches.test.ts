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
    current: string[] = [];
    get splitViewPanels() {
      return this.current;
    }
    set splitViewPanels(ids: string[]) {
      effects.push("panels");
      if (fault === "refuse-native-setter" && effects.length === 1) {
        throw new Error("native setter");
      }
      this.current = ids;
    }
    setAttribute(key: string, _v: string) {
      effects.push(key);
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
    install: (paint: (ids: string[]) => void = () => effects.push("paint")) =>
      patchTabpanels(logger, {}, paint),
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

for (const patch of ["install", "wrapper"] as const) {
  Deno.test(
    "a second owner cannot stack the same Split View override: " + patch,
    async () => {
      const t = await fixture();
      const before = t.describe();
      const first = t[patch]();
      const installed = t.describe();
      assertThrows(t[patch], Error, "already owned");
      assertEquals(t.describe(), installed);
      first.unpatch();
      assertEquals(t.describe(), before);
      const next = t[patch]();
      first.unpatch();
      next.unpatch();
      assertEquals(t.describe(), before);
    },
  );
}

Deno.test("a rejected Split View layout does not suppress retry or the next split", async () => {
  const t = await fixture();
  const seen: string[][] = [];
  const patch = t.install((ids) => {
    seen.push([...ids]);
    if (seen.length === 1) throw new Error("injected layout");
  });
  const set = (ids: string[]) => t.panels.splitViewPanels = ids;
  assertThrows(() => set(["a", "b"]), Error, "injected layout");
  set(["a", "b"]);
  set(["a", "b"]);
  set(["b", "a"]);
  assertEquals(seen, [["a", "b"], ["a", "b"], ["b", "a"]]);
  assertEquals(t.effects.filter((s) => s === "panels").length, 4);
  patch.unpatch();
});

Deno.test("a refused native setter cannot publish the requested layout", async () => {
  const t = await fixture("refuse-native-setter");
  const patch = t.install();
  t.panels.splitViewPanels = ["a", "b"];
  assertEquals(t.effects, ["panels"]);
  assertEquals(t.panels.splitViewPanels, []);
  t.panels.splitViewPanels = ["a", "b"];
  assertEquals(t.effects, ["panels", "panels", "data-floorp-split", "paint"]);
  assertEquals(t.panels.splitViewPanels, ["a", "b"]);
  patch.unpatch();
});

Deno.test("a reentrant change cannot leave the outer layout cached", async () => {
  const t = await fixture();
  const seen: string[][] = [];
  const patch = t.install((ids) => {
    seen.push([...ids]);
    if (seen.length === 1) t.panels.splitViewPanels = ["c", "d"];
  });
  t.panels.splitViewPanels = ["a", "b"];
  assertEquals(t.panels.splitViewPanels, ["c", "d"]);
  t.panels.splitViewPanels = ["a", "b"];
  assertEquals(seen, [["a", "b"], ["a", "b"]]);
  patch.unpatch();
});
