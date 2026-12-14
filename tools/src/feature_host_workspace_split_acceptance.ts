// SPDX-License-Identifier: MPL-2.0

// FH-R02/R03/R08. Linux dev or bundled test assembly, synthetic windows and legacy features.
// deno task dev-tool rebuild && deno run -A tools/src/feature_host_workspace_split_acceptance.ts
// Split View owns native panes. Only Workspaces claims the ordinary-tab lease.
// This complements the competing admissions in feature_host_tab_identity_acceptance.ts.
import { nativeQAArguments, runNativeQA } from "./feature_host_native_qa.ts";
import { SourceMap } from "node:module";
import { join } from "@std/path";
import { PROJECT_ROOT } from "./defines.ts";

// Vite's local build assigns chunk names at build time. Match the exact
// generated source line, not every reader in the same chunk or window.
export async function bundledStartupReads(dir: string) {
  const targets = {
    workspaces: "/common/workspaces/utils/workspace-startup.ts",
    split: "/common/split-view/patches/session-restore.ts",
  };
  const reads: Record<string, string> = {};
  for await (const file of Deno.readDir(dir)) {
    if (!file.isFile || !file.name.endsWith(".js")) continue;
    const path = join(dir, file.name);
    const text = await Deno.readTextFile(path);
    if (!text.includes("delayedStartupPromise")) continue;
    const data = JSON.parse(await Deno.readTextFile(path + ".map"));
    if (data.file !== file.name) throw new Error("Wrong chunk map");
    const map = new SourceMap(data);
    for (const [index, line] of text.split("\n").entries()) {
      const column = line.indexOf("delayedStartupPromise");
      if (column < 0) continue;
      const point = map.findEntry(index, column);
      if (!("originalSource" in point)) continue;
      for (const [key, suffix] of Object.entries(targets)) {
        if (!point.originalSource.endsWith(suffix)) continue;
        // A truthiness check or a Promise.all argument is not a property read.
        const source =
          data.sourcesContent[data.sources.indexOf(point.originalSource)];
        const original = source.split("\n")[point.originalLine];
        if (
          !/\.delayedStartupPromise\b|\{\s*delayedStartupPromise\s*\}/.test(
            original,
          )
        ) continue;
        if (reads[key]) throw new Error("Ambiguous startup read for " + key);
        reads[key] = "chrome://noraneko/content/assets/js/" + file.name + ":" +
          (index + 1) + ":";
      }
    }
  }
  if (!reads.workspaces || !reads.split) {
    throw new Error("Missing startup read");
  }
  return reads;
}

// A cached chrome script may be attributed to its srcScript loader. Keep
// the immediate caller's generated line, never the loader's or an ancestor's.
export function bundledCaller(filename: string, line: number) {
  return filename.replace(/ line [0-9]+ > srcScript$/, "") + ":" + line + ":";
}

const exercise = `
  const callerKey = ${bundledCaller.toString()};
  const { TabStateFlusher } = ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
  const attr = "floorpWorkspaceId";
  const groupKey = "floorp.splitViewGroupId";
  const indexKey = "floorp.splitViewPaneIndex";
  const workspaceStore = "floorp.workspaces.v4.store";
  const [a, b] = JSON.parse(prefs.getStringPref(workspaceStore)).order;
  const splitLoaded = w => !!w.document.getElementById("floorp-split-view-styles");
  await until(() => first.workspacesFuncs?.ownsTabVisibility() && splitLoaded(first),
    "both features on original window");
  const original = first.gBrowser.selectedTab;
  const identityTrial = params.identity;
  const idKey = "floorp-core-tab-id";
  const savedId = t => ss.getCustomTabValue(t,idKey);
  const valid = t => /^v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(savedId(t));
  check(prefs.prefHasUserValue("nora.dev.tab_session_identity")===identityTrial &&
    prefs.getBoolPref("nora.dev.tab_session_identity",false)===identityTrial,
    "profile has the intended identity setting");
  const observed = new Map();
  async function remember(tabs, label) {
    if (identityTrial) await until(()=>tabs.every(valid),label+" Core registration");
    for (const t of tabs) observed.set(t,savedId(t));
    const values = Array.from(observed.values());
    check(identityTrial ? new Set(values).size===observed.size :
      values.every(value=>value===""),label+" identity scope across ordinary windows");
  }
  await remember([original],"initial window");
  check(a === nonce && b && a !== b && !PrivateBrowsingUtils.isWindowPrivate(first) &&
    Components.utils.isESModuleLoaded(base + "feature-host/WorkspaceTabSession.sys.mjs"),
    "ordinary-tab trial and both legacy features loaded");
  const initial = prefs.getStringPref(workspaceStore);
  const mixed = params.mixed;
  const children = [];
  async function prepare(order) {
    const workspaces = Promise.withResolvers(), split = Promise.withResolvers();
    const url = i => "about:robots#mixed-" + nonce + "-" + order + "-" + i;
    let native, child, reads = 0, assigned = 0;
    const waiting = new Set();
    // Only intercept the two target modules' reads, before window scripts run.
    // Gecko and all other callers keep their original sticky readiness signal.
    function intercept(doc) {
      if (child || doc.documentURI !== "chrome://browser/content/browser.xhtml") return;
      child = doc.defaultView;
      native = child.delayedStartupPromise;
      Object.defineProperty(child, "delayedStartupPromise", {
        configurable:true,
        get() {
          reads++;
          const frame = bundled && Components.stack.caller;
          const key = frame ? callerKey(frame.filename || "", frame.lineNumber) : "";
          const stack = bundled ? "" : String(new Error().stack);
          if (bundled ? key === params.reads.workspaces : stack.includes("/workspaces/utils/workspace-startup.ts")) {
            waiting.add("workspaces");
            return workspaces.promise;
          }
          if (bundled ? key === params.reads.split : stack.includes("/split-view/patches/session-restore.ts")) {
            waiting.add("split");
            return split.promise;
          }
          return native;
        },
        set(value) { assigned++; native = value; }
      });
    }
    Services.obs.addObserver(intercept, "document-element-inserted");
    let w;
    try {
      // A new window can still navigate to its home page after delayed
      // startup. Give Gecko the first URL directly so it cannot overtake
      // our first tab's navigation while the two feature reads are held.
      const args = Cc["@mozilla.org/supports-string;1"].createInstance(Ci.nsISupportsString);
      args.data = url(0);
      w = first.OpenBrowserWindow({args});
      children.push({w, workspaces, split});
      try {
        await until(() => child === w && ready(w) && waiting.size === 2, order + " both module reads intercepted");
      } catch {
        const installed = !!Object.getOwnPropertyDescriptor(w, "delayedStartupPromise")?.get;
        throw new Error(order + " intercept failed, target=" + (child === w) + " ready=" + !!ready(w) +
          " installed=" + installed + " reads=" + reads + " writes=" + assigned +
          " held=" + [...waiting].join(",") + " workspaces=" + !!w.workspacesFuncs + " split=" + splitLoaded(w));
      }
      check(!PrivateBrowsingUtils.isWindowPrivate(w) && !w.workspacesFuncs && splitLoaded(w),
        order + " normal window with both operations pending");
    } finally {
      Services.obs.removeObserver(intercept, "document-element-inserted");
      if (child && !child.closed) {
        Object.defineProperty(child, "delayedStartupPromise", {
          configurable:true, writable:true, value:native
        });
      }
    }
    await native;
    const gb = w.gBrowser;
    check(gb.tabs.length === 1, order + " clean startup");
    const principal = Services.scriptSecurityManager.getSystemPrincipal();
    const group = nonce + "-" + order;
    const conflict = group+"-conflict";
    const member = i => i === 3 || i === 5 ? b : a;
    const tabs = [gb.selectedTab];
    for (let i=1; i<(mixed ? 6 : 4); ++i) tabs.push(gb.addTab("about:blank",{triggeringPrincipal:principal,inBackground:true}));
    for (const [i,t] of tabs.entries()) {
      if (i) t.linkedBrowser.loadURI(Services.io.newURI(url(i)), {triggeringPrincipal:principal});
      t.setAttribute(attr, member(i));
      if (i === 1 || i === 2) {
        ss.setCustomTabValue(t, groupKey, group);
        ss.setCustomTabValue(t, indexKey, String(i-1));
      } else if (i >= 4) {
        ss.setCustomTabValue(t, groupKey, conflict);
        ss.setCustomTabValue(t, indexKey, String(i-4));
      }
    }
    const recorded = (t,i) => {
      const state = JSON.parse(ss.getTabState(t));
      return state.entries[(state.index || state.entries.length)-1]?.url === url(i);
    };
    try {
      await until(async () => {
        await TabStateFlusher.flushWindow(w);
        return tabs.every(recorded);
      }, order + " real tabs recorded");
    } catch {
      const states = tabs.map((t,i) => {
        if (!gb.tabs.includes(t)) return "gone";
        if (recorded(t,i)) return "recorded";
        const current = t.linkedBrowser.currentURI?.spec;
        return current===url(i) ? "not saved" :
          current==="about:blank" ? "blank" :
          current===w.BROWSER_NEW_TAB_URL ? "new tab" : "other";
      });
      throw new Error(order+" session records: "+states.join(","));
    }
    // Both feature restore operations are still held here. Core must be
    // able to identify the panes before either feature is allowed to run.
    await remember(tabs,order);
    const pair = tabs.slice(1,3);
    const grouped = () => {
      const wrapper = pair[0].splitview;
      return wrapper && wrapper.tabs.length === 2 && pair.every((t,i) => wrapper.tabs[i] === t) &&
        !wrapper.hidden && w.getComputedStyle(wrapper).display !== "none";
    };
    const owns = () => w.workspacesFuncs?.ownsTabVisibility();
    check(!owns() && tabs.every(t => !t.splitview && !t.hidden), order + " no operation before release");
    if (order === "workspace-first") {
      workspaces.resolve();
      await until(() => owns() && tabs[3].hidden, "Workspaces running before Split View");
      w.workspacesFuncs.changeWorkspace(b);
      check(gb.selectedTab === tabs[3] && pair.every(t => !t.splitview && t.hidden),
        "ordinary pair can be hidden before becoming split panes");
      w.workspacesFuncs.changeWorkspace(a);
      check(gb.selectedTab === tabs[0] && pair.every(t => !t.hidden) && tabs[3].hidden,
        "ordinary pair released with original selection");
      split.resolve();
    } else {
      split.resolve();
      await until(grouped, "Split View running before Workspaces");
      check(!owns() && tabs.every(t => !t.hidden), "Split View alone has no ordinary-tab policy");
      workspaces.resolve();
    }
    await until(() => grouped() && owns() && tabs[3].hidden, order + " both owners ready");
    const wrapper = pair[0].splitview;
    let paneVisibilityChanges = 0;
    function watch(event) {
      if (pair.includes(event.target)) ++paneVisibilityChanges;
    }
    for (const name of ["TabHide","TabShow"]) gb.tabContainer.addEventListener(name, watch);
    function verify(selected, released = false) {
      const label = order + (released ? " released" : " workspace " + selected);
      check(gb.tabs.length === (mixed ? 6 : 4) && tabs.every((t,i) =>
        gb.tabs[i] === t && t.isConnected && recorded(t,i) && t.getAttribute(attr) === member(i)),
        label + " tab identity, order, URLs and membership");
      check(tabs.every(t=>savedId(t)===observed.get(t)) && savedId(original)===observed.get(original),
        label + " keeps every original ID including hidden tabs and panes");
      if (mixed) {
        check(tabs.slice(4).every((t,i) => !t.splitview &&
          t.hidden === (!released && member(i+4) !== member(selected)) &&
          ss.getCustomTabValue(t,groupKey) === conflict &&
          ss.getCustomTabValue(t,indexKey) === String(i)),
          label + " mixed pair stays ungrouped with ordinary visibility and intact annotations");
      }
      check(grouped() && pair[0].splitview === wrapper && paneVisibilityChanges === 0 &&
        pair.every((t,i) => !t.hidden && ss.getCustomTabValue(t,groupKey) === group &&
          ss.getCustomTabValue(t,indexKey) === String(i)), label + " native panes untouched");
      check(gb.selectedTab === tabs[selected] && !gb.selectedTab.hidden &&
        tabs[0].hidden === (!released && selected !== 0) && tabs[3].hidden === (!released && selected !== 3) &&
        owns() === !released, label + " only ordinary tabs under Workspaces control");
    }
    return {w, verify};
  }
  try {
    const left = await prepare("workspace-first");
    const right = await prepare("split-first");
    for (const target of [left, right]) target.verify(0);
    left.w.workspacesFuncs.changeWorkspace(b);
    left.verify(3);
    right.verify(0);
    right.w.workspacesFuncs.changeWorkspace(b);
    for (const target of [left, right]) target.verify(3);
    if (identityTrial) {
      prefs.setBoolPref("nora.dev.tab_session_identity",false);
      for (const target of [left, right]) target.verify(3);
    }
    for (const target of [left, right]) {
      const {w, verify} = target;
      const gb = w.gBrowser, api = w.workspacesFuncs;
      api.changeWorkspace(a);
      verify(0);
      const pane = gb.tabs[1], wrapper = pane.splitview;
      gb.selectedTab = pane;
      check(gb.selectedTab === pane && gb.activeSplitView === wrapper,
        "the user can activate the restored split");
      api.changeWorkspace(b);
      verify(3);
      check(!gb.activeSplitView && pane.getAttribute("floorpWorkspaceLastShowId") === a,
        "leaving A suspends its selected split and remembers the pane");
      api.changeWorkspace(a);
      verify(0);
      check(api.getSelectedWorkspaceID() === a && !gb.activeSplitView,
        "A remains reachable through its ordinary tab without activating a pane");
      gb.selectedTab = pane;
      check(gb.selectedTab === pane && gb.activeSplitView === wrapper,
        "the same native split can still be reactivated");
      api.changeWorkspace(b);
      verify(3);
      (target === left ? right : left).verify(3);
    }
    check(first.gBrowser.selectedTab === original && !original.hidden && first.workspacesFuncs.ownsTabVisibility(),
      "other window and its lease unaffected");
    prefs.setBoolPref("floorp.workspaces.enabled", false);
    for (const target of [left, right]) target.verify(3, true);
    check(prefs.getStringPref(workspaceStore) === initial, "workspace store byte-for-byte unchanged");
  } finally {
    for (const {w,workspaces,split} of children) {
      if (!w.closed) w.close();
      workspaces.resolve();
      split.resolve();
    }
    await until(() => windows().length === 1, "synthetic windows closed");
  }
`;

if (import.meta.main) {
  const { args, assembly } = nativeQAArguments(Deno.args);
  if (args.length) throw new Error("Expected no arguments or --bundled-test");
  const reads = assembly
    ? await bundledStartupReads(
      join(PROJECT_ROOT, "bridge/loader-features/_dist/assets/js"),
    )
    : undefined;
  await runNativeQA("feature-workspace-split", exercise, (nonce) => {
    const order = [nonce, crypto.randomUUID()];
    return [false, true].flatMap((identity) =>
      ["both-orders", "mixed-membership"].map((boot) => ({
        boot: identity ? boot + "-identity" : boot,
        params: { identity, mixed: boot === "mixed-membership", reads },
        prefs: {
          ...(identity ? { "nora.dev.tab_session_identity": true } : {}),
          "noraneko.features.enabled": JSON.stringify({
            common: ["./workspaces/index.ts", "./split-view/index.ts"],
            static: [],
          }),
          "nora.dev.workspace_tab_session": true,
          "floorp.workspaces.enabled": true,
          "browser.tabs.splitView.enabled": true,
          "floorp.workspaces.v4.store": JSON.stringify({
            defaultID: nonce,
            order,
            data: order.map((
              id,
              i,
            ) => [id, { name: "Workspace " + i, userContextId: 0 }]),
          }),
        },
      }))
    );
  }, assembly);
}
