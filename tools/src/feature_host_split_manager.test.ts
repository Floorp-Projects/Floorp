// SPDX-License-Identifier: MPL-2.0
import { assert, assertEquals, assertThrows } from "@std/assert";
import { createRoot } from "solid-js";

const manager = new URL(
  "../../browser-features/chrome/common/split-view/split-view-manager.ts",
  import.meta.url,
);
const data = (text: string) =>
  "data:application/typescript," + encodeURIComponent(text);
const source = await Deno.readTextFile(manager);

async function fixture(fault?: string) {
  const held = new Set<string>();
  const calls: string[] = [];
  const fail = (key: string) => {
    if (key === fault) throw new Error("injected " + fault);
  };
  let close: () => void;
  const add = (key: string) => {
    assert(!held.has(key));
    held.add(key);
    calls.push("add " + key);
    if (fault === "close " + key) close();
    fail("add " + key);
  };
  const remove = (key: string) => {
    calls.push("remove " + key);
    held.delete(key);
    fail("remove " + key);
  };
  const hooks = data(`
    export const state={};
    const add=k=>state.add(k);
    const remove=k=>state.remove(k);
    export const createPatchState=()=>({});
    export default "";
    export const splitViewConfig=()=>({layout:"horizontal",maxPanes:4});
    export const patchTabpanels=(_,__,cb)=>{
      state.paint=cb;
      add("panels");return {unpatch:()=>remove("panels")};
    };
    export const patchSplitViewWrapper=()=>{add("wrapper");return {unpatch:()=>remove("wrapper")}};
    export const initLayoutPicker=()=>add("picker");
    export const destroyLayoutPicker=()=>remove("picker");
    export const initToolbarButtonEnhancement=()=>add("toolbar");
    export const destroyToolbarButtonEnhancement=()=>remove("toolbar");
    export const initContextMenu=()=>{};
    export const initSplitViewEvents=()=>{};
    export const initActivePaneTracker=()=>{};
    export const initSessionRestore=()=>state.fail("session");
    export const initOpenTabsPickerEscape=()=>{};
    export const initPaneDrag=()=>add("drag");
    export const destroyPaneDrag=()=>remove("drag");
    export const initTabDrop=()=>add("drop");
    export const destroyTabDrop=()=>remove("drop");
    export const clearSplitHandles=()=>remove("handles");
    export const applyLayout=()=>{};
    export const applyLayoutAttribute=()=>state.calls.push("layout");
    export const updateHandles=()=>state.calls.push("handles");
    export const updatePaneDragGrips=()=>state.calls.push("grips");
    // ${crypto.randomUUID()}
  `);
  const { state } = await import(hooks);
  Object.assign(state, {
    add,
    remove,
    calls,
    fail,
    document: {
      createElement: () => ({ remove: () => remove("style") }),
      head: { appendChild: () => add("style") },
      getElementById: () => null,
    },
  });
  const code = source.replace(
    '"solid-js"',
    JSON.stringify(import.meta.resolve("solid-js")),
  ).replace(/"\.\/[^"]+\.(?:js|css\?inline)"/g, JSON.stringify(hooks));
  const { SplitViewManager } = await import(
    data(
      `import {state} from "${hooks}"; const document=state.document;\n` + code,
    )
  );
  const managerInstance = new SplitViewManager({
    debug() {},
    warn() {},
    error() {},
  });
  function begin() {
    return createRoot((dispose) => {
      try {
        close = dispose;
        managerInstance.init();
        return dispose;
      } catch (e) {
        dispose();
        throw e;
      }
    });
  }
  return {
    held,
    calls,
    begin,
    paint: () => state.paint(["a", "b"], "vertical"),
  };
}

for (
  const fault of [
    "add style",
    "add picker",
    "add toolbar",
    "session",
    "add drag",
    "add drop",
  ]
) {
  Deno.test(
    "Split View releases partial initialization after " + fault,
    async () => {
      const t = await fixture(fault);
      assertThrows(t.begin, Error, "injected " + fault);
      assertEquals([...t.held], []);
      const acquired = t.calls.filter((k) => k.startsWith("add ")).map((k) =>
        k.slice(4)
      );
      const removed = t.calls.filter((k) =>
        k.startsWith("remove ") && k !== "remove handles"
      ).map((k) => k.slice(7));
      assertEquals(removed.sort(), acquired.sort());
    },
  );
}
for (
  const step of [
    "style",
    "panels",
    "wrapper",
    "picker",
    "toolbar",
    "drag",
    "drop",
    "handles",
  ]
) {
  Deno.test(
    "Split View detaches the remaining resources after a fault at " + step,
    async () => {
      const t = await fixture("remove " + step);
      const dispose = t.begin();
      assert(t.held.size >= 7);
      dispose();
      assertEquals([...t.held], []);
      for (
        const resource of [
          "style",
          "panels",
          "wrapper",
          "drag",
          "drop",
          "handles",
          "picker",
          "toolbar",
        ]
      ) {
        assertEquals(
          t.calls.filter((s) => s === "remove " + resource).length,
          1,
          resource,
        );
      }
    },
  );
}
Deno.test("Split View rejects retained patch notifications after its manager stops", async () => {
  const t = await fixture();
  const dispose = t.begin();
  t.paint();
  assertEquals(t.calls.slice(-3), ["layout", "handles", "grips"]);
  dispose();
  const expected = [...t.calls];
  t.paint();
  assertEquals(t.calls, expected);
});

for (
  const stage of [
    "style",
    "panels",
    "wrapper",
    "picker",
    "toolbar",
    "drag",
    "drop",
  ]
) {
  Deno.test(
    "Split View stops acquiring registrations on synchronous close during " +
      stage,
    async () => {
      const t = await fixture("close " + stage);
      const dispose = t.begin();
      assertEquals(
        t.calls.filter((name) => name.startsWith("add ")).at(-1),
        "add " + stage,
      );
      assertEquals([...t.held], []);
      const before = [...t.calls];
      dispose();
      assertEquals(t.calls, before);
    },
  );
}
