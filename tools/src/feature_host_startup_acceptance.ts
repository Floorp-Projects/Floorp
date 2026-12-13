// SPDX-License-Identifier: MPL-2.0

// Linux dev QA. Run with default Vite ports free, after dev-tool rebuild.
// Compare the same two-window restore with no hosts, one, all six or bypass.
// deno run -A tools/src/feature_host_startup_acceptance.ts [--tabs-per-window=32]
import { assert } from "@std/assert";
import { runNativeQA } from "./feature_host_native_qa.ts";

export function startupPlan(args: readonly string[]) {
  const n = args.length
    ? Number(args[0].slice("--tabs-per-window=".length))
    : 2;
  assert(
    args.length <= 1 &&
      (!args.length || args[0] === "--tabs-per-window=" + n) &&
      Number.isInteger(n) && (n === 2 || (n >= 8 && n <= 64)),
    "Expected --tabs-per-window=2 (default) or an integer from 8 to 64",
  );
  // Leave tab 2 and other untouched controls pending throughout the trial.
  return {
    tabsPerWindow: n,
    probes: n === 2 ? [] : [n - 1, Math.floor(n / 2), n - 2],
  };
}

// Shared by the native browser assertions and Deno's negative controls.
export function startupTabMatches(
  tab: {
    id: string;
    pending: boolean;
    linked: boolean;
    index: number;
    entries: { url: string }[];
  },
  id: string,
  current: string,
  previous: string,
  lazy: boolean,
) {
  return tab.id === id && tab.pending === lazy && tab.linked === !lazy &&
    tab.index === 2 && tab.entries.length === 2 &&
    tab.entries[0].url === previous && tab.entries[1].url === current;
}

const exercise = String.raw`
  const load = name => ChromeUtils.importESModule(base+"feature-host/"+name+".sys.mjs");
  const {featureRecovery:core} = ChromeUtils.importESModule(base+"BrowserGlue.sys.mjs");
  const {TabStateFlusher} = ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
  const seed = boot === "seed", bypass = boot === "bypass";
  const menu = win => win.document.getElementById("floorp-feature-recovery");
  const key = nonce + "-identity";
  const address = "about:robots#mixed-" + nonce;
  const {tabsPerWindow, probes} = params;
  const large = tabsPerWindow > 2;
  const prior = id => "about:robots#previous-" + nonce + "-" + id;
  const matches = ${startupTabMatches.toString()};
  const activated = new Set(), session = [];
  const readURL = tab => {
    const state = JSON.parse(ss.getTabState(tab));
    return state.entries[(state.index || state.entries.length)-1]?.url;
  };
  if (seed) {
    const second = first.OpenBrowserWindow();
    await until(() => ready(second), "second session window");
    const triggeringPrincipal = Services.scriptSecurityManager.getSystemPrincipal();
    for (const [index,win] of [first,second].entries()) {
      const g = win.gBrowser;
      const a = g.selectedTab;
      const b = g.addTab("about:blank", {triggeringPrincipal});
      for (const [i,tab] of [a,b].entries()) {
        ss.setCustomTabValue(tab, key, index+"-"+i);
        tab.linkedBrowser.loadURI(Services.io.newURI(address), {triggeringPrincipal});
      }
      g.selectedTab = index === 0 ? b : a;
      await until(async () => {
        await TabStateFlusher.flushWindow(win);
        return [a,b].every(t => readURL(t) === address);
      }, "duplicate URLs and IDs flushed");
      if (large) {
        ss.setCustomWindowValue(win, key, String(index));
        for (let j=2; j<tabsPerWindow; j++) {
          const id = index+"-"+j;
          const tab = g.addTab(address, {triggeringPrincipal, inBackground:true,
            createLazyBrowser:true, tabIndex:j, skipAnimation:true});
          // Preserve Gecko's serialized triggering principal in both entries.
          const entry = JSON.parse(ss.getTabState(tab)).entries[0];
          check(entry?.url===address && !tab.linkedPanel, "lazy seed "+id);
          ss.setTabState(tab, {entries:[{...entry,url:prior(id)},entry], index:2});
          ss.setCustomTabValue(tab,key,id);
        }
      }
    }
  }
  await until(() => windows().length === 2 && windows().every(w => ready(w) && menu(w)), "two Core windows");
  const normal = windows();
  const originals = normal.map(w => [...w.gBrowser.tabs]);
  const identities = new Set();
  const select = (w,index) => {
    const g = w.gBrowser;
    g.selectedTab = g.tabs[index];
    check(g.selectedTab === g.tabs[index] && !g.selectedTab.hidden, "Core tab selected");
  };
  function inspectSession(phase, toggle = false) {
    identities.clear();
    for (const [i,w] of normal.entries()) {
      const g = w.gBrowser;
      const tabs = [...g.tabs];
      const ids = tabs.map(t => ss.getCustomTabValue(t,key));
      const id = ids[0]?.split("-")[0];
      check(!PrivateBrowsingUtils.isWindowPrivate(w) && ["0","1"].includes(id) &&
        !identities.has(id) && ids.every((value,j)=>value===id+"-"+j) && tabs.length === tabsPerWindow &&
        tabs.every((t,j) => originals[i][j] === t && !t.hidden && readURL(t) === address),
        phase + " preserves duplicate URLs, IDs and order in window "+i);
      identities.add(id);
      check(g.selectedTab === tabs[1-Number(id)], phase + " selection in window "+i);
      if (large) {
        check(ss.getCustomWindowValue(w,key)===id && tabs.slice(2).every((t,k)=>{
          const expected = id+"-"+(k+2);
          return matches({...JSON.parse(ss.getTabState(t)), id:ids[k+2],
            pending:t.hasAttribute("pending"),linked:!!t.linkedPanel},
            expected,address,prior(expected),!activated.has(t));
        }),phase+" preserves window identity, per-tab histories and lazy holdouts in window "+id);
        session.push({phase,window:id,selected:ids.indexOf(ss.getCustomTabValue(g.selectedTab,key)),
          count:tabs.length,lazyExtras:tabs.slice(2).filter(t=>!t.linkedPanel).length});
      }
      if (toggle) { select(w,Number(id)); select(w,1-Number(id)); }
    }
  }
  async function restoreLazy(phase, slot, navigate = false) {
    for (const w of normal) {
      const g = w.gBrowser;
      const tab = g.tabs[slot];
      const selected = g.selectedTab;
      const id = ss.getCustomTabValue(tab,key);
      check(!tab.linkedPanel && tab.hasAttribute("pending"),phase+" pending before selection "+id);
      select(w,slot);
      const loaded = url => g.selectedTab===tab && tab.linkedPanel && !tab.hasAttribute("pending") &&
        !ss.isTabRestoring(tab) && tab.linkedBrowser.currentURI.spec===url &&
        !tab.linkedBrowser.webProgress.isLoadingDocument;
      await until(()=>loaded(address),phase+" lazy browser restored "+id);
      const browser = tab.linkedBrowser;
      check(browser.canGoBack && ss.getCustomTabValue(tab,key)===id,phase+" restored live history "+id);
      if (navigate) {
        browser.goBack();
        await until(()=>loaded(prior(id)) && browser.canGoForward,"unique previous document "+id);
        browser.goForward();
        await until(()=>loaded(address),"duplicate current document "+id);
      }
      await TabStateFlusher.flush(browser);
      activated.add(tab);
      g.selectedTab = selected;
      check(g.selectedTab===selected && !selected.hidden,phase+" original selection recovered "+id);
    }
    inspectSession(phase+" after lazy selection");
  }
  inspectSession("restore",true);
  if (large) await restoreLazy("restore", probes[0]);
  check(core.blocked === bypass && core.blockedOnStartup === bypass,"Core choice matches boot");
  const specs = [
    ["findbar-placement", "", "FindbarPlacement", "top"],
    ["forward-button-visibility","forward-", "ForwardButtonVisibility", "user-setting"],
    ["back-button-visibility","back-","BackButtonVisibility","user-setting"],
    ["tab-strip-wheel-guard","wheel-","TabStripWheelGuard","user-setting"],
    ["multirow-newtab-placement","multirow-","MultirowNewtabPlacement","user-setting"],
    ["hub-panel-menu","menu-"],
  ];
  const enabled = boot === "all" ? specs : boot === "single" ? specs.slice(0,1) : [];
  const status = id => core.snapshot().find(item=>item.id===id)?.status;
  const childList = () => ChromeUtils.getAllDOMProcesses().filter(p=>
    /^webIsolated=https:\/\/fh-(?:[a-z]+-)?[a-f0-9-]{36}\.invalid$/.test(p.remoteType));
  const selection = (win,name) => {
    let value;
    const stop = load(name)["observe"+name](win,v=>{value=v;});
    stop();
    return value;
  };
  const openRecovery = id => {
    const parent = menu(first);
    parent.querySelector("menupopup").dispatchEvent(new first.Event("popupshowing",{bubbles:true}));
    check(!parent.hidden && !first.document.getElementById("floorp-feature-recovery-startup").disabled,"Core bypass available");
    return first.document.getElementById("floorp-feature-recovery-"+id);
  };
  await until(()=>core.snapshot().length===6 && specs.every(([id])=>status(id)!=="starting"), "six terminal statuses");
  check(specs.every(spec => status(spec[0]) === (enabled.includes(spec)?"active":bypass?"stopped":"disabled")),
    "only requested hosts are active");
  if (bypass) {
    check(!Components.utils.isESModuleLoaded(base+"feature-host/FeatureHost.sys.mjs"),"startup bypass skipped host import");
  }
  const children = new Map(), samples = [];
  const actorName = "NRWindowPolicyProcess";
  const initial = childList();
  check(initial.length === enabled.length, "exact initial process count");
  const rows = (await ChromeUtils.requestProcInfo()).children;
  for (const [id,prefix] of enabled) {
    const matcher = new RegExp("^webIsolated=https://fh-"+prefix+"[a-f0-9-]{36}\\.invalid$");
    const candidates = initial.filter(p=>matcher.test(p.remoteType));
    const [proc] = candidates;
    const row = proc && rows.find(p=>p.pid===proc.osPid);
    check(candidates.length===1 && proc.canSend && proc.osPid>0 && proc.osPid!==pid &&
      proc.childID>0 && row?.childID===proc.childID && row.type==="webIsolated" &&
      "webIsolated="+row.origin===proc.remoteType && row.windows.length===0 &&
      row.memory>0 && samples.every(s=>s.pid!==row.pid && s.childID!==row.childID),
      id+" owns one dedicated headless child");
    const actor = proc.getExistingActor(actorName);
    const version = id==="hub-panel-menu"?"hub-menu-v1":"v1";
    check(actor && await actor.sendQuery("Health")===version,id+" initial health");
    children.set(id,{proc,actor,version});
    samples.push({id,pid:row.pid,childID:row.childID,bytes:row.memory});
  }
  async function peers(phase) {
    const live = childList();
    check(live.length===children.size,phase+" process count");
    for (const [id,{proc,actor,version}] of children) {
      check(status(id)==="active" && live.includes(proc) && proc.canSend &&
        proc.getExistingActor(actorName)===actor && await actor.sendQuery("Health")===version,
        phase+" unchanged "+id);
    }
    for (const [id,,name,value] of specs) {
      if (!name) continue;
      const expected = children.has(id)?value:null;
      await until(()=>normal.every(w=>selection(w,name)===expected),phase+" "+id+" in both windows");
    }
    inspectSession(phase);
  }
  await peers("healthy");
  if (large) await restoreLazy("healthy", probes[1]);
  const shutdown = [];
  for (const [id] of enabled) {
    const {proc,actor} = children.get(id);
    const t = ChromeUtils.now();
    const action = openRecovery(id);
    check(action && !action.disabled, id+" individually stoppable");
    const fault = boot==="all" && id==="findbar-placement";
    if (fault) {
      // A real child retires without a Core transaction. The watchdog
      // must notice that it can no longer answer a health request.
      check(await actor.sendQuery("Stop")===true,"child stopped independently");
      inspectSession("during fault",true);
    } else action.doCommand();
    await until(()=>status(id)===(fault?"quarantined":"disabled") &&
      !proc.canSend && !childList().includes(proc), id+" retired");
    shutdown.push({id,fault,ms:ChromeUtils.now()-t});
    let rejected = false;
    try { await actor.sendQuery("Health"); } catch { rejected = true; }
    check(rejected,id+" old actor revoked");
    children.delete(id);
    check(openRecovery(id).disabled,id+" recovery menu reflects retirement");
    await peers("after "+id);
  }
  inspectSession("final",true);
  if (large) await restoreLazy("final", probes[2], true);
  return {checks,samples,shutdown,tabsPerWindow,session,runtime:Services.appinfo.version};
`;

if (import.meta.main) {
  const params = startupPlan(Deno.args);
  await runNativeQA("feature-startup", exercise, () => {
    const prefs: Record<string, string | boolean> = {
      "noraneko.features.enabled": JSON.stringify({
        common: [
          "./ui-custom/index.ts",
          "./hub-panel-menu/index.ts",
          "./tab-strip-wheel-guard/index.ts",
        ],
        static: [],
      }),
      "dom.ipc.processPrelaunch.enabled": false,
      "nora.dev.hub_menu_manual_host": false,
    };
    if (params.tabsPerWindow > 2) {
      prefs["browser.sessionstore.restore_on_demand"] = true;
      prefs["browser.sessionstore.restore_tabs_lazily"] = true;
    }
    const all: Record<string, boolean> = {};
    for (
      const name of [
        "findbar_placement",
        "back_button_visibility",
        "forward_button_visibility",
        "tab_strip_wheel_guard",
        "multirow_newtab",
        "hub_menu",
      ]
    ) {
      all["nora.dev." + name + "_feature"] = true;
      all[
        "nora.dev." + (name === "hub_menu" ? "hub_panel_menu" : name) +
        "_process"
      ] = true;
    }
    return [
      { boot: "seed", prefs },
      { boot: "baseline", prefs, copySessionFromFirst: true },
      {
        boot: "single",
        prefs: {
          ...prefs,
          "nora.dev.findbar_placement_feature": true,
          "nora.dev.findbar_placement_process": true,
        },
        copySessionFromFirst: true,
      },
      { boot: "all", prefs: { ...prefs, ...all }, copySessionFromFirst: true },
      {
        boot: "bypass",
        prefs: { ...prefs, ...all, "nora.featureHost.disableOnStartup": true },
        copySessionFromFirst: true,
      },
    ].map((test) => ({ ...test, params }));
  });
}
