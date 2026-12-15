// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertStringIncludes } from "@std/assert";

Deno.test("single-tab visibility is identical in source and extracted Runtime patches", async () => {
  const file = "single-tab-visibility.patch";
  const target = "browser/components/tabbrowser/Tabbrowser.sys.mjs";
  const tab = "browser/components/tabbrowser/content/tab.mjs";
  const state = "browser/components/sessionstore/TabState.sys.mjs";
  const chrome = "browser/components/tabbrowser/content/";
  const read = async (dir: string) =>
    (await Deno.readTextFile(dir + "/" + file)).replaceAll("\r\n", "\n");
  const source = await read(".github/patches/floorp-runtime/common");
  const extracted = await read("tools/patches");
  assertStringIncludes(source, `diff --git a/${target} b/${target}\n`);
  assertStringIncludes(source, "+  get floorpSingleTabVisibility() {");
  assertEquals(
    source.split("aOptions?.floorpSingleTab === true").length - 1,
    2,
    "both operations require explicit opt-in",
  );
  assertStringIncludes(source, `diff --git a/${tab} b/${tab}\n`);
  assertStringIncludes(source, `diff --git a/${state} b/${state}\n`);
  for (const name of ["browser-ctrlTab.js", "browser-allTabsMenu.js"]) {
    assertStringIncludes(
      source,
      `diff --git a/${chrome}${name} b/${chrome}${name}\n`,
    );
  }
  assertEquals(
    extracted,
    source.replaceAll(target, `moz-src/${target}`).replaceAll(
      tab,
      "browser/chrome/browser/content/browser/tabbrowser/tab.mjs",
    ).replaceAll(state, `moz-src/${state}`).replaceAll(
      chrome,
      "browser/chrome/browser/content/browser/tabbrowser/",
    ),
  );
});

Deno.test("Ctrl+Tab preserves MRU order when the final reveal sends no second TabShow", async () => {
  const patch = await Deno.readTextFile(
    "tools/patches/single-tab-visibility.patch",
  );
  const hunk = patch.split(/^@@ .*$/m).find((part) =>
    part.includes("get tabList()")
  );
  assertEquals(!!hunk, true);
  const getter = hunk!.split("\n")
    .filter((line) => line.startsWith("+") || line.startsWith(" "))
    .map((line) => line.slice(1)).join("\n");
  const ctrl = new Function(`return { ${getter} }`)();
  const pending = { floorpPendingSplitReveal: true };
  const peer = { floorpPendingSplitReveal: true };
  const other = {}, selected = {};
  const list = [selected, pending, other, peer];
  ctrl._recentlyUsedTabs = list;
  ctrl._floorpCheckPending = true;
  assertEquals(ctrl.tabList, [selected, other]);
  pending.floorpPendingSplitReveal = false;
  assertEquals(ctrl.tabList, [selected, pending, other]);
  peer.floorpPendingSplitReveal = false;
  assertEquals(ctrl.tabList, list);
  assertEquals(ctrl._floorpCheckPending, false);
  assertEquals(ctrl.tabList === list, true, "no copy for ordinary navigation");
});

Deno.test("session collection retains the hidden state until the split is published", async () => {
  const patch = await Deno.readTextFile(
    "tools/patches/single-tab-visibility.patch",
  );
  const body = patch.split(/^@@ .*$/m).find((part) =>
    part.includes("collect(tab, extData)")
  );
  assertEquals(!!body, true);
  const lines = body!.split("\n").filter((line) =>
    line.startsWith("+") && !line.startsWith("+++")
  );
  const collect = new Function(`return class {
    #collectBaseTabData(tab, options) { return { hidden: tab.hidden, ...options }; }
    collect(tab, extData) {
      ${lines.map((line) => line.slice(1)).join("\n")}
    }
  }`)();
  const store = new collect();
  const extData = { hiddenBy: "other" };
  const tab = { hidden: false, floorpPendingSplitReveal: true };
  assertEquals(store.collect(tab, extData), { hidden: true, extData });
  assertEquals(tab.hidden, false);
  tab.floorpPendingSplitReveal = false;
  assertEquals(store.collect(tab, extData), { hidden: false, extData });
  tab.hidden = true;
  assertEquals(store.collect(tab, extData), { hidden: true, extData });
});

Deno.test("split recovery reveals only the original unclaimed pane and stops at TabShow", async () => {
  const patch = await Deno.readTextFile(
    "tools/patches/single-tab-visibility.patch",
  );
  // Exercise the two showTab hunks together. The omitted native code
  // refreshes the tab strip between removing hidden and dispatching TabShow.
  const hunks = patch.split(/^@@ .*$/m);
  const start = hunks.findIndex((h) =>
    h.includes("+  get floorpSingleTabVisibility()")
  );
  const methods = hunks.slice(start, start + 2).join("\n")
    .split("\n").filter((line) => line.startsWith("+") || line.startsWith(" "))
    .map((line) => line.slice(1)).join("\n");
  assertStringIncludes(methods, "floorpShowSplitPane(");
  const claims = new Map<object, string>();
  let onRead: ((tab: object) => void) | undefined;
  const deleted: object[] = [];
  const Browser = new Function(
    "lazy",
    `return class {
    ${methods}
    }
  }`,
  )({
    SessionStore: {
      getCustomTabValue(tab: object) {
        const value = claims.get(tab) ?? "";
        onRead?.(tab);
        return value;
      },
      getInternalObjectState(tab: object) {
        return claims.has(tab) ? { hiddenBy: claims.get(tab) } : undefined;
      },
      deleteCustomTabValue(tab: object) {
        claims.delete(tab);
        deleted.push(tab);
      },
    },
  });
  const browser = new Browser();
  let invalidations = 0;
  browser.tabContainer = {
    _invalidateCachedVisibleTabs() {
      invalidations++;
    },
    _updateCloseButtons() {},
  };
  const doc = browser.document = {
    createEvent: () => ({
      type: "",
      initEvent(type: string) {
        this.type = type;
      },
    }),
  };
  browser.documentGlobal = { FirefoxViewHandler: { tab: null } };
  const shows: object[] = [];
  const wrapper = {
    localName: "tab-split-view-wrapper",
    ownerDocument: doc,
    isConnected: true,
    tabs: [] as object[],
    hidden: true,
    toggleAttribute(name: string, on: boolean) {
      assertEquals(name, "hidden");
      this.hidden = on;
    },
  };
  const pane = () => ({
    ownerDocument: doc,
    isConnected: true,
    hidden: true,
    splitview: wrapper,
    hasAttribute: () => false,
    removeAttribute(name: string) {
      assertEquals(name, "hidden");
      this.hidden = false;
    },
    dispatchEvent({ type }: { type: string }) {
      assertEquals(type, "TabShow");
      shows.push(this);
      // A synchronous observer takes ownership before Gecko returns.
      claims.set(this, "new-owner");
    },
  });
  const left = pane(), right = pane();
  wrapper.tabs.push(left, right);
  const ordinary = { ...pane(), splitview: null };
  let calls = 0;
  const retired = () => {
    calls++;
    return false;
  };
  browser.showTab(ordinary, { floorpSingleTab: true, floorpCanApply: retired });
  browser.floorpShowSplitPane(left, wrapper, retired);
  assertEquals(calls, 2);
  assertEquals(shows.length, 0);
  assertEquals(ordinary.hidden && left.hidden, true);
  onRead = (tab) => claims.set(tab, "late-owner");
  browser.showTab(ordinary, { floorpSingleTab: true });
  assertEquals(ordinary.hidden, true, "late claim blocks single-tab reveal");
  assertEquals(shows.length, 0);
  assertEquals(claims.get(ordinary), "late-owner");
  onRead = (tab) => {
    if (tab === right) claims.set(left, "late-sibling");
  };
  browser.floorpShowSplitPane(left, wrapper);
  assertEquals(shows.length, 0, "second read invalidates the first pane");
  assertEquals(claims.get(left), "late-sibling");
  assertEquals(Reflect.get(wrapper, "floorpPendingReveal"), undefined);
  claims.clear();
  onRead = undefined;
  browser.showTab(left, { floorpSingleTab: true });
  browser.floorpShowSplitPane(left, null);
  browser.floorpShowSplitPane(left, { ...wrapper });
  browser.floorpShowSplitPane(pane(), wrapper);
  claims.set(left, "other-owner");
  browser.floorpShowSplitPane(left, wrapper);
  assertEquals(claims.get(left), "other-owner");
  assertEquals(shows.length, 0);
  assertEquals(left.hidden, true);
  claims.delete(left);
  claims.set(right, "sibling-owner");
  browser.floorpShowSplitPane(left, wrapper);
  assertEquals(shows.length, 0, "do not reveal the sibling of a claimed pane");
  assertEquals(claims.get(right), "sibling-owner");
  assertEquals(Reflect.get(wrapper, "floorpPendingReveal"), undefined);
  claims.delete(right);
  wrapper.tabs = [left, left];
  browser.floorpShowSplitPane(left, wrapper);
  browser.floorpRevealSplitWrapper(wrapper);
  assertEquals(shows.length, 0, "a duplicate is not a pair");
  wrapper.tabs = [left, right, pane()];
  browser.floorpShowSplitPane(left, wrapper);
  assertEquals(shows.length, 0, "a larger split cannot inherit the operation");
  wrapper.tabs = [left, right];
  browser.floorpShowSplitPane(left, wrapper);
  assertEquals(shows.length, 1);
  assertEquals(shows[0] === left, true);
  assertEquals(left.hidden, false);
  assertEquals(right.hidden, true);
  assertEquals(wrapper.hidden, true);
  assertEquals(claims.get(left), "new-owner");
  assertEquals(deleted.length, 0);
  assertEquals(Reflect.get(wrapper, "floorpPendingReveal"), true);
  browser.floorpShowSplitPane(right, wrapper);
  assertEquals(
    shows.length,
    1,
    "a claim from TabShow protects the next sibling",
  );
  assertEquals(right.hidden, true);
  browser.floorpRevealSplitWrapper(wrapper);
  assertEquals(wrapper.hidden, true);
  claims.clear();
  browser.floorpRevealSplitWrapper(wrapper);
  assertEquals(wrapper.hidden, true, "the other pane is still hidden");
  browser.floorpShowSplitPane(right, wrapper);
  assertEquals(claims.get(right), "new-owner");
  browser.floorpRevealSplitWrapper(wrapper);
  assertEquals(wrapper.hidden, true, "a new owner in the last notification");
  assertEquals(invalidations, 0);
  claims.clear();
  wrapper.tabs = [left, left];
  browser.floorpRevealSplitWrapper(wrapper);
  assertEquals(wrapper.hidden, true, "publishing also requires distinct panes");
  wrapper.tabs = [left, right];
  onRead = (tab) => {
    if (tab === right) claims.set(left, "late-publisher");
  };
  browser.floorpRevealSplitWrapper(wrapper);
  assertEquals(wrapper.hidden, true, "final read can still block publication");
  assertEquals(claims.get(left), "late-publisher");
  assertEquals(invalidations, 0);
  onRead = undefined;
  claims.clear();
  browser.floorpRevealSplitWrapper(wrapper, retired);
  assertEquals(calls, 3);
  assertEquals(wrapper.hidden, true);
  assertEquals(invalidations, 0);
  browser.floorpRevealSplitWrapper(wrapper);
  assertEquals(wrapper.hidden, false);
  assertEquals(!!Reflect.get(wrapper, "floorpPendingReveal"), false);
  assertEquals(
    invalidations,
    1,
    "refresh tab numbering after both notifications",
  );
});

Deno.test("native tab commands ignore both panes of a pending wrapper only until publication", async () => {
  const patch = await Deno.readTextFile(
    "tools/patches/single-tab-visibility.patch",
  );
  const hunks = patch.split(/^@@ .*$/m);
  const hunk = hunks.find((part) =>
    part.includes("+  get floorpPendingSplitReveal()")
  );
  assertEquals(!!hunk, true);
  const methods = hunk!.split("\n")
    .filter((line) => line.startsWith("+") || line.startsWith(" "))
    .map((line) => line.slice(1)).join("\n");
  const Tab = new Function(`return class { ${methods} }`)();
  const tab = Object.assign(new Tab(), {
    isOpen: true,
    hidden: false,
    parentElement: null,
  });
  assertEquals(tab.visible, true);
  const wrapper = { hidden: true, floorpPendingReveal: true };
  tab.parentElement = wrapper;
  assertEquals(tab.floorpPendingSplitReveal, true);
  assertEquals(tab.visible, false);
  wrapper.hidden = false;
  assertEquals(tab.floorpPendingSplitReveal, false);
  assertEquals(tab.visible, true);
  tab.hidden = true;
  assertEquals(tab.visible, false);
  assertEquals(patch.split("tabs[i].floorpPendingSplitReveal").length - 1, 2);
  assertStringIncludes(patch, "!otherTab.floorpPendingSplitReveal");
  assertStringIncludes(patch, "val?.floorpPendingSplitReveal");
});
