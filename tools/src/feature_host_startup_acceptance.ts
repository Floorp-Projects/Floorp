// SPDX-License-Identifier: MPL-2.0

// Linux. Use --bundled-test after feles-build feature-host-test, or rebuild dev with free Vite ports.
// Compare the same two-window restore with no hosts, one, all six or bypass.
// deno run -A tools/src/feature_host_startup_acceptance.ts [--tabs-per-window=32] [--default-modules]
import { assert } from "@std/assert";
import {
  defaultModuleChecks,
  nativeQAArguments,
  runNativeQA,
} from "./feature_host_native_qa.ts";

export function startupPlan(args: readonly string[]) {
  const defaultModules = args.includes("--default-modules");
  if (defaultModules) {
    const filtered = args.filter((arg) => arg !== "--default-modules");
    assert(
      filtered.length === args.length - 1,
      "Specify --default-modules only once",
    );
    args = filtered;
  }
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
    ...(defaultModules ? { defaultModules } : {}),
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

export function findbarLayoutMatches(
  above: boolean,
  styles: number,
  bar: { top: number; bottom: number },
  content: { top: number; bottom: number },
) {
  return styles === Number(above) &&
    [bar.top, bar.bottom, content.top, content.bottom].every(Number.isFinite) &&
    bar.bottom > bar.top && content.bottom > content.top &&
    (above ? bar.bottom <= content.top : bar.top >= content.bottom);
}

export function startupActivationMatches(
  active: boolean,
  measured: { start: number; windows: number } | null,
  detail: { activationMs?: { start: number; windows: number } },
) {
  if (!active) return measured === null && !("activationMs" in detail);
  const times = detail.activationMs;
  return !!measured && !!times &&
    Object.keys(times).sort().join() === "start,windows" &&
    [times.start, times.windows].every((ms) =>
      Number.isSafeInteger(ms) && ms >= 0
    ) &&
    measured.start === times.start && measured.windows === times.windows;
}

// The global menu retains Core tracking for its fallback. A disabled
// isolated window policy has neither a live effect nor a window table.
export function startupScopeMatches(
  row: {
    observers: boolean;
    tracked: number;
    windows: number;
    resources: number;
    childScopes: number;
    pendingTasks: number;
    taskFailures: number;
    pendingStartup: number;
    readyWaiters: number;
    admissionTasks: number;
    pendingDetaches: number;
    cleanupFailures: number;
  },
  state: "active" | "disabled" | "closed",
  windows: number,
  menu: boolean,
) {
  const attached = state === "active" ? windows : 0;
  const watching = state === "active" || (menu && state === "disabled");
  return row.observers === watching &&
    row.tracked === (watching ? windows : 0) &&
    row.windows === attached && row.childScopes === attached &&
    row.resources === (menu && attached ? 1 : attached) &&
    row.pendingTasks === 0 && row.taskFailures === 0 &&
    row.pendingStartup === 0 && row.readyWaiters === 0 &&
    row.admissionTasks === 0 && row.pendingDetaches === 0 &&
    row.cleanupFailures === 0;
}

const exercise = String.raw`
  ${defaultModuleChecks}
  async function checkWindowCatalog(w,label) {
    if (bundled) {
      await until(()=>bundledReady(w),label+" finishes bundled chrome");
      check(bundledReady(w),label+" has its own bundled chrome completion");
    }
    checkCatalog(label);
  }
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
    if (params.defaultModules) await checkWindowCatalog(second,"second seed window");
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
  // Gecko startup timestamps have a wall-clock origin. Never persist
  // absolute timestamps or substitute driver connection time for startup.
  const info = Services.startup.getStartupInfo();
  const origin = info.process.getTime();
  const sinceProcess = stamp => Math.round(stamp - origin);
  const menuReadyMs = bundled ? normal.map(w => {
    const marks = w.performance.getEntriesByName("floorp-test-core-recovery-ready","mark");
    check(marks.length===1, "one recovery publication per document");
    return sinceProcess(w.performance.timeOrigin + marks[0].startTime);
  }).sort((a,b)=>a-b) : [];
  const timing = {menuReadyMs, lazy:[]};
  for (const key of ["firstPaint","sessionRestored"]) {
    if (info[key]) timing[key+"Ms"] = sinceProcess(info[key].getTime());
  }
  check([...menuReadyMs, timing.firstPaintMs, timing.sessionRestoredMs]
    .every(t=>t===undefined || Number.isSafeInteger(t) && t>=0), "startup deltas");

  if (params.defaultModules) for(const [i,w] of normal.entries()) await checkWindowCatalog(w,"ordinary "+i);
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
      const started = ChromeUtils.now();
      select(w,slot);
      const loaded = url => g.selectedTab===tab && tab.linkedPanel && !tab.hasAttribute("pending") &&
        !ss.isTabRestoring(tab) && tab.linkedBrowser.currentURI.spec===url &&
        !tab.linkedBrowser.webProgress.isLoadingDocument;
      await until(()=>loaded(address),phase+" lazy browser restored "+id);
      timing.lazy.push({phase, selectionToLoadedMs:ChromeUtils.now()-started});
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
  // This includes Marionette startup. It is an upper bound for the
  // first successful operation, not a browser readiness event.
  timing.verifiedTabSelectionByMs = sinceProcess(Date.now());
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
  const regular = boot === "regular";
  const mixed = boot === "mixed-update";
  const rotating = boot === "live-update" || mixed;
  const privateTag="private-window-"+nonce;
  const privateWindows=[];
  const control = boot === "baseline";
  const enabled = boot === "all" || regular || rotating ? specs : boot === "single" ? specs.slice(0,1) : [];
  const status = id => core.snapshot().find(item=>item.id===id)?.status;
  const activationMatches = ${startupActivationMatches.toString()};
  function activation(id,host,active){
    const rows=core.localDetails().filter(row=>row.id===id);
    return rows.length===1 && activationMatches(active,host.activationDurationForTests,rows[0])
      ? rows[0].activationMs??null : false;
  }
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
  if (boot==="disabled" || boot==="mixed-restart") {
    const {M0FeatureHost:host,m0PayloadEvaluationsForTests:evaluations}=load("FeatureHost");
    const matchesDisabled = ${startupScopeMatches.toString()};
    check(evaluations()===0,"no startup evaluations after disabling all six");
    for (const [id,,name] of specs) {
      const h=name?await host["open"+name]():await host.openHubPanelMenu(true);
      const d=h.diagnostics;
      check(h.recoveryStatus==="disabled" && !h.runningLifecycleForTests &&
        !h.windowIdsForTests.length && d.featureId===id && d.desiredEnabled===false &&
        !d.pending && !d.attempt && !d.blockedReason && d.lastOutcome?.request.op==="disable" &&
        d.lastOutcome.status==="succeeded",id+" persisted normal disable after restart");
      check(activation(id,h,false)===null,id+" no activation timings after disabled restart");
      check(matchesDisabled({...h.runningScopeDiagnosticsForTests,...h.windowLifecycleDiagnosticsForTests,
        windows:h.windowIdsForTests.length},"disabled",normal.length,id==="hub-panel-menu"),
        id+" no retained policy windows at disabled restart");
    }
    check(evaluations()===0 && !childList().length,"reopening preserved disabled intent");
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
    children.set(id,{proc,actor,version,probe:actor.sendQuery.bind(actor)});
    samples.push({id,pid:row.pid,childID:row.childID,bytes:row.memory});
  }
  async function peers(phase) {
    const live = childList();
    check(live.length===children.size,phase+" process count");
    const identities = core.localExecutions();
    const exported = JSON.stringify(core.diagnostics());
    check(identities.length===children.size && identities.every(row=>
      children.get(row.id)?.version===row.version && !exported.includes(row.digest) &&
      !exported.includes(row.epoch)), phase+" only active child identities in local diagnostics");
    for (const [id,{proc,actor,version,probe}] of children) {
      check(status(id)==="active" && live.includes(proc) && proc.canSend &&
        proc.getExistingActor(actorName)===actor && await probe("Health")===version,
        phase+" unchanged "+id);
    }
    for (const [id,,name,value] of specs) {
      if (!name) continue;
      const expected = !children.has(id)?null:
        id==="findbar-placement" && children.get(id).version==="v2"?"browser-default":value;
      await until(()=>normal.every(w=>selection(w,name)===expected),phase+" "+id+" in both windows");
    }
    inspectSession(phase);
  }
  await peers("healthy");
  if (large) await restoreLazy("healthy", probes[1]);
  const scopeMatches = ${startupScopeMatches.toString()};
  const hosts = new Map(), snapshots = [], ipc = [], restoreQueries = [];
  const wheel = [], previousGuards = new WeakMap();
  function wheelState(w) {
    return {
      ready:!!ready(w), bundled:!!bundledReady(w),
      configured:prefs.getIntPref("floorp.tabstrip.wheelguard",0)===3,
      subscribed:w.__floorpWheelGuard?.mode===3, published:!!w.__floorpWheelGuard,
      policy:selection(w,"TabStripWheelGuard")==="user-setting",
      running:status("tab-strip-wheel-guard")==="active",
    };
  }
  const originalWheel = new Map(normal.map(w=>[w,wheelState(w)]));
  async function wheelInput(phase,wins) {
    // A synthetic line event must pass through the live guard exactly once.
    // Its counter distinguishes a real chrome subscription from the registry
    // alone. Do not count this as physical input or time to paint.
    const active=children.has("tab-strip-wheel-guard");
    for (const [index,w] of wins.entries()) {
      try {
        await until(()=>active?w.__floorpWheelGuard?.mode===3:!w.__floorpWheelGuard,
          phase+" wheel subscription "+index);
      } catch(error) {
        throw new Error(error+" "+JSON.stringify({initial:originalWheel.get(w),current:wheelState(w)}));
      }
      const readout=w.__floorpWheelGuard;
      const old=previousGuards.get(w);
      if (active) {
        check(!old || readout===old,phase+" wheel owner stable "+index);
        previousGuards.set(w,readout);
      }
      const witness=readout??old;
      check(witness,phase+" original wheel owner "+index);
      const count=witness.ignored;
      const selected=w.gBrowser.selectedTab;
      const event=new w.WheelEvent("wheel",{
        deltaY:1,deltaMode:1,cancelable:true,bubbles:true,
      });
      // Gecko marks chrome-created events trusted even before dispatch.
      // This flag cannot identify hardware input. Prove synthetic
      // origin by matching this exact instance on the real tab container.
      const strip=w.gBrowser.tabContainer;
      const createdTrusted=event.isTrusted;
      let hits=0;
      // As in the distribution trial, target the strip itself. Its scrollbox
      // can consume bubbled line events from a tab when the strip overflows.
      const observe=e=>{ if (e===event && e.target===strip) hits++; };
      strip.addEventListener("wheel",observe,true);
      const started=ChromeUtils.now();
      try { strip.dispatchEvent(event); }
      finally { strip.removeEventListener("wheel",observe,true); }
      await new Promise(resolve=>Services.tm.dispatchToMainThread(resolve));
      const ms=ChromeUtils.now()-started;
      check(createdTrusted===true && event.isTrusted===true && hits===1 &&
        event.deltaMode===1 && event.deltaY===1 && !event.defaultPrevented &&
        witness.ignored===count+Number(active) &&
        (!active || witness.lastDecision==="ignored-non-pixel") && w.gBrowser.selectedTab===selected &&
        ms>=0 && ms<=1500,phase+" synthetic wheel response "+index+" "+JSON.stringify({
          createdTrusted,trusted:event.isTrusted,hits,canceled:event.defaultPrevented,
          active,before:count,after:witness.ignored,decision:witness.lastDecision,
          same:w.gBrowser.selectedTab===selected,ms
        }));
      wheel.push({phase,index,active,ms,source:"synthetic-chrome",hits,
        createdTrusted,dispatchedTrusted:event.isTrusted,before:count,after:witness.ignored});
    }
  }
  let pending = 0, failed = false;
  // Only the six already-running actors, from the first window change to
  // normal stop. QA health probes use the original bound method above.
  function measure(id, actor) {
    const original = Object.getOwnPropertyDescriptor(actor,"sendQuery");
    const send = actor.sendQuery;
    const size = value => value === undefined ? 0 :
      new first.StructuredCloneHolder("FeatureHost QA",null,value).dataSize;
    Object.defineProperty(actor,"sendQuery",{configurable:true,value:function(op,...args) {
      if (!["Attach","Health","Stop"].includes(op) || ipc.length+pending>=512) {
        failed=true;
        return send.call(this,op,...args);
      }
      let requestBytes;
      try { requestBytes=size(args[0]); } catch { failed=true; }
      const start=ChromeUtils.now();
      const result=send.call(this,op,...args);
      pending++;
      result.then(reply=>{
        pending--;
        const ms=ChromeUtils.now()-start;
        try { ipc.push({id,op,ms,requestBytes,responseBytes:size(reply)}); }
        catch { failed=true; }
      },()=>{pending--;failed=true;});
      return result;
    }});
    restoreQueries.push(()=>{
      if (original) Object.defineProperty(actor,"sendQuery",original);
      else delete actor.sendQuery;
    });
  }
  async function snapshot(phase, wins, closed=false) {
    if (control) {
      const info=await ChromeUtils.requestProcInfo();
      check(info.pid===pid && info.memory>0 && !childList().length &&
        specs.every(([id])=>status(id)==="disabled"),phase+" no-host control");
      snapshots.push({phase,parentBytes:info.memory});
      inspectSession(phase,true);
      return;
    }
    const registry=load("AppMenuRegistry").getSharedAppMenuRegistry();
    const menuActive=children.has("hub-panel-menu");
    const read = () => Array.from(hosts,([id,h])=>({
      id,state:closed?"closed":children.has(id)?"active":"disabled",
      ...h.runningScopeDiagnosticsForTests,...h.windowLifecycleDiagnosticsForTests,
      windows:h.windowIdsForTests.length,
    }));
    try {
      await until(()=>{
        const d=registry.diagnosticsForTests;
        return d.connections===wins.length && d.staged===menuActive && d.published===menuActive &&
          d.enabled===menuActive && d.pendingAcknowledgements===0 && read().every(row=>
            scopeMatches(row,row.state,wins.length,row.id==="hub-panel-menu"));
      }, phase+" settled scopes");
    } catch (error) {
      throw new Error(error+" "+JSON.stringify({rows:read(),menu:registry.diagnosticsForTests}));
    }
    const info=await ChromeUtils.requestProcInfo();
    const memory=samples.map(({id,pid,childID})=>{
      const row=info.children.find(p=>p.pid===pid || p.childID===childID);
      check(children.has(id)?row?.pid===pid && row.childID===childID && row.memory>0:!row,
        phase+" native process "+id);
      return {id,bytes:row?.memory??0};
    });
    check(info.pid===pid && info.memory>0 && hosts.size===6,phase+" parent and hosts");
    for (const [id,h] of hosts) {
      const ids=wins.map(w=>h.windowIdForTests(w));
      const detached=closed || (!children.has(id) && id!=="hub-panel-menu");
      check(detached?ids.every(i=>i===null):
        ids.every(Boolean) && new Set(ids).size===wins.length &&
        (!children.has(id) || ids.every(i=>h.windowIdsForTests.includes(i))),
        phase+" exact window registrations "+id);
    }
    snapshots.push({phase,parentBytes:info.memory,memory,rows:read(),menu:registry.diagnosticsForTests});
    await wheelInput(phase,wins);
    inspectSession(phase,true);
  }
  async function observeHosts() {
    const host=load("FeatureHost").M0FeatureHost;
    for (const [id,,name] of specs) {
      const instance=name?await host["open"+name]():await host.openHubPanelMenu(true);
      check(instance.evaluationCountForTests===1 && instance.runningLifecycleForTests,
        "reuse active "+id+" without evaluation");
      hosts.set(id,instance);
      if (regular) measure(id,children.get(id).actor);
    }
  }
  async function changeWindows() {
    await snapshot("baseline",normal);
    for (let i=0;i<2;i++) {
      const extra=first.OpenBrowserWindow();
      try {
        await until(()=>ready(extra) && menu(extra),"additional ordinary window");
        if (params.defaultModules) await checkWindowCatalog(extra,"additional "+i);
        await snapshot("open "+i,[...normal,extra]);
        await peers("open "+i);
      } finally { extra.close(); }
      await until(()=>extra.closed && windows().length===2,"additional window closed");
      await snapshot("close "+i,normal);
      await peers("close "+i);
    }
  }
  const shutdown = [];
  const placements=[], rotations=[], frameSamples=[];
  async function openPrivateWindows(){
    for (let i=0;i<2;i++) {
      const w=first.OpenBrowserWindow({private:true});
      const marker=privateTag+"-"+i;
      privateWindows.push({w,marker});
      await until(()=>ready(w),"private startup "+i);
      check(PrivateBrowsingUtils.isWindowPrivate(w),"private origin "+i);
      if (params.defaultModules) await checkWindowCatalog(w,"Private "+i);
      const tab=w.gBrowser.selectedTab;
      const url="about:robots#"+marker;
      ss.setCustomTabValue(tab,key,marker);
      tab.linkedBrowser.loadURI(Services.io.newURI(url),{
        triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()
      });
      await until(async()=>{
        await TabStateFlusher.flushWindow(w);
        return w.gBrowser.selectedTab===tab && readURL(tab)===url;
      },"private history "+i);
    }
  }
  async function closePrivateWindow(){
    const {w}=privateWindows.pop();
    w.close();
    await until(()=>w.closed && windows().length===normal.length+privateWindows.length,
      "private window closed");
  }
  async function verifyPrivateBoundary(phase){
    if(!mixed && boot!=="mixed-restart")return;
    for(const {w,marker} of privateWindows){
      const tab=w.gBrowser.selectedTab;
      check(!menu(w) && !core.windowPolicies(w).length &&
        ss.getCustomTabValue(tab,key)===marker && readURL(tab)==="about:robots#"+marker &&
        specs.every(([,,name])=>!name || (!load(name)["usesHosted"+name](w) && selection(w,name)===null)),
        phase+" private history stays local and receives no normal policy");
    }
    for (const [id,h] of hosts) {
      const attached=h.windowIdsForTests;
      check(privateWindows.every(({w})=>h.windowIdForTests(w)===null) &&
        attached.length===(children.has(id)?normal.length:0) &&
        (!children.has(id)||normal.every(w=>attached.includes(h.windowIdForTests(w)))),
        phase+" only normal windows admitted by "+id);
    }
    const registry=load("AppMenuRegistry").getSharedAppMenuRegistry();
    if(mixed)check(registry.diagnosticsForTests.connections===normal.length,
      phase+" only normal HUB adapters");
    const report=JSON.stringify([core.snapshot(),core.diagnostics(),core.localDetails(),core.localHistory()]);
    check(!report.includes(privateTag),phase+" no private marker in Core reports");
    for(const [id] of specs){
      const journal=await IOUtils.readUTF8(PathUtils.join(profile,"floorp-feature-"+id,"state.json"));
      check(JSON.parse(journal).featureId===id && !journal.includes(privateTag),
        phase+" normal journal excludes private marker for "+id);
      check(!journal.includes("activationMs"),phase+" journal excludes activation times for "+id);
      check(!journal.includes("rateLimited") && !journal.includes("brokerRefusals"),
        phase+" journal excludes broker counts for "+id);
    }
    if(!privateWindows.length)check(!ss.getBrowserState().includes(privateTag),
      phase+" normal SessionStore excludes private markers");
  }
  async function exerciseFindbar(){
    const id="findbar-placement";
    const host=await load("FeatureHost").M0FeatureHost.openFindbarPlacement();
    const layoutMatches=${findbarLayoutMatches.toString()};
    const bars=await Promise.all(normal.map(w=>w.gBrowser.getFindBar()));
    const generations=new Set([children.get(id).proc.childID]);
    // One real registration. Additional unsupported requests exercise the
    // parent callback synchronously and do not come from the child.
    async function underPressure(run) {
      const proto=load("WindowPolicyProcess").WindowPolicyProcess.prototype;
      const activate=proto.activate, digest=load("FindbarPlacement").FINDBAR_PLACEMENT_DEFINITION.fixtures.v2.digest;
      let replies=0, refused=0;
      try {
        proto.activate=function(context,send){
          if(this.digest!==digest)return activate.call(this,context,send);
          return activate.call(this,context,json=>{
            replies++;
            const reply=send(json);
            for(let i=0;i<129;i++){
              let reason;
              try{send("{}");}catch(e){reason=e;}
              if(i<127 && reason?.message==="unsupported broker request")continue;
              if(i>=127 && reason?.code==="RATE_LIMITED" && reason.retryable===true){
                refused++;
                continue;
              }
              throw new Error("unexpected Findbar broker capacity");
            }
            return reply;
          });
        };
        const outcome=await run();
        check(replies===1 && refused===2,"one real registration and two refused parent calls");
        return outcome;
      } finally {proto.activate=activate;}
    }
    async function inspectRefusals(expected){
      const rows=core.localDetails().filter(row=>row.brokerRefusals);
      check(rows.length===Number(expected) && (!expected || (rows[0].id===id &&
        rows[0].brokerRefusals.rateLimited===2 && rows[0].brokerRefusals.quotaExceeded===0)),
        "only the charged Findbar generation exposes local refusal counts");
      const get=suffix=>first.document.getElementById("floorp-feature-recovery-"+suffix);
      openRecovery("diagnostics").doCommand();
      const text=get("history-refusals"), report=get("report").textContent;
      try {
        check(!text.textContent && !report.includes("brokerRefusals") && !report.includes("rateLimited"),
          "refusals absent before expansion and omitted from export");
        const history=get("history");
        history.querySelector("summary").click();
        await until(()=>history.open && get("history-list").textContent,"local refusal history opened");
        const ja=Services.locale.appLocaleAsBCP47.startsWith("ja");
        const line=[id,(ja?"頻度制限":"Rate limit")+" 2",(ja?"資源上限":"Resource quota")+" 0"].join(" · ");
        check(expected ? text.textContent.split("\n").slice(1).join("\n")===line : !text.textContent,
          "current refusal summary after update or rollback");
      } finally {
        get("close").click();
        await until(()=>!get("preview"),"local refusal history closed");
      }
      check(!text.textContent,"closing the preview clears refusal counts");
    }
    // Sample the gap before each successor publishes. Two successive
    // generations can legitimately measure the same rounded durations.
    const releases=[];
    const unwatch=load("FindbarPlacement").observeFindbarPlacement(normal[0],value=>{
      if(value===null)releases.push(activation(id,host,false)===null);
    });
    async function layout(phase,above){
      const owner=children.get(id);
      const read=()=>({...host.runningScopeDiagnosticsForTests,...host.windowLifecycleDiagnosticsForTests,
        windows:host.windowIdsForTests.length});
      await until(()=>scopeMatches(read(),owner?"active":"disabled",normal.length,false),
        phase+" Findbar ownership settled");
      const row={phase,version:owner?.version??null,scope:read()};
      check(releases.length===rotations.length && releases.every(Boolean),
        phase+" activation times cleared at every prior Findbar release");
      const times=activation(id,host,!!owner);
      check(times!==false && !JSON.stringify([core.diagnostics(),core.localHistory(),core.snapshot()])
        .includes("activationMs"),phase+" only current Findbar activation timings in local details");
      if(times)row.activationMs={start:times.start,windows:times.windows};
      if(owner){
        const process=(await ChromeUtils.requestProcInfo()).children.find(p=>p.pid===owner.proc.osPid);
        check(process && process.type==="webIsolated" && process.childID===owner.proc.childID &&
          "webIsolated="+process.origin===owner.proc.remoteType && !process.windows.length && process.memory>0,
          phase+" dedicated native Findbar child without tabs");
        Object.assign(row,{pid:process.pid,childID:process.childID,bytes:process.memory});
      }
      rotations.push(row);
      if(mixed && phase==="live 1 v1")await closePrivateWindow();
      await verifyPrivateBoundary(phase);
      for (const [index,w] of normal.entries()) {
        const gb=w.gBrowser, bar=bars[index];
        const sample=()=>{
          const {top,bottom}=bar.getBoundingClientRect();
          const content=gb.selectedBrowser.getBoundingClientRect();
          const styles=w.document.querySelectorAll("#floorp-searchbartop").length;
          return {phase,index,styles,bar:{top,bottom},content:{top:content.top,bottom:content.bottom}};
        };
        const placed=s=>layoutMatches(above,s.styles,s.bar,s.content);
        try {await until(()=>placed(sample()),phase+" Findbar layout "+index);}
        catch (error){throw new Error(error+" "+JSON.stringify(sample()));}
        const row=sample();
        check(placed(row) && gb.getCachedFindBar()===bar && !bar.hidden && bar.isConnected &&
          JSON.parse(prefs.getStringPref("floorp.design.configs")).uiCustomization.navbar.searchBarTop===true,
          phase+" same open Findbar, placement and saved intent in window "+index);
        placements.push(row);
      }
      inspectSession(phase);
    }
    // Observe chrome before paint, not actual display presentation.
    // Keep a constant-size summary even if the command stalls. A background
    // window can have no frames, which is not evidence of uninterrupted UI.
    async function monitor(phase, run) {
      const start = ChromeUtils.now();
      const stops = [];
      try {
        for (const [index,w] of normal.entries()) {
          const bar = bars[index];
          const sample = {phase,index,frames:0,missing:0,maxGapMs:0};
          let last = start, handle;
          const read = () => {
            const now = ChromeUtils.now();
            sample.maxGapMs = Math.max(sample.maxGapMs, now-last);
            last = now;
            sample.frames++;
            if (!bar.isConnected || bar.hidden || !bar.getClientRects().length) sample.missing++;
            handle = w.requestAnimationFrame(read);
          };
          handle = w.requestAnimationFrame(read);
          stops.push(() => {
            w.cancelAnimationFrame(handle);
            const end = ChromeUtils.now();
            sample.maxGapMs = Math.max(sample.maxGapMs, end-last);
            frameSamples.push({...sample, commandMs:end-start});
          });
        }
        return await run();
      } finally {
        for (const stop of stops) stop();
      }
    }
    try {
      for(const bar of bars)bar.open(bar.FIND_NORMAL);
      await layout("initial",true);
      for(let step=0;step<4;step++){
        const upgrade=step%2===0, version=upgrade?"v2":"v1", phase="live "+step+" "+version;
        const old=children.get(id);
        const oldPID=old.proc.osPid,oldChildID=old.proc.childID;
        const previous=core.localExecutions().find(row=>row.id===id);
        const revision=host.diagnostics.stateRevision;
        const tx=nonce+"-"+step;
        const run=()=>upgrade?host.update(tx,revision,version):host.rollback(tx,revision);
        const change=monitor(phase,()=>mixed && step===0?underPressure(run):run());
        const [result]=await Promise.all([change,wheelInput(phase,normal)]);
        const sampled = frameSamples.slice(-2);
        check(sampled.length===2 && sampled.every(row=>row.phase===phase && row.missing===0),
          phase+" no missing Findbar observed across "+sampled.reduce((n,s)=>n+s.frames,0)+" frame callbacks");
        check(result.status==="succeeded" && host.diagnostics.stateRevision>revision &&
          host.diagnostics.selectedVersion===version && host.evaluationCountForTests===step+2,
          phase+" single change committed");
        await until(async()=>!old.proc.canSend && !(await ChromeUtils.requestProcInfo()).children.some(p=>
          p.pid===oldPID || p.childID===oldChildID),phase+" prior process exit");
        let rejected=false;
        try {await old.probe("Health");} catch {rejected=true;}
        const candidates=childList().filter(p=>/^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/.test(p.remoteType));
        const [proc]=candidates;
        check(rejected && candidates.length===1 && proc.canSend && proc.osPid>0 && proc.osPid!==pid &&
          proc.childID>0 && !generations.has(proc.childID),phase+" revoked actor and fresh child");
        generations.add(proc.childID);
        const actor=proc.getExistingActor(actorName);
        children.set(id,{proc,actor,version,probe:actor.sendQuery.bind(actor)});
        await peers(phase);
        const publication=core.localExecutions().find(row=>row.id===id);
        check(previous && publication && previous.epoch===publication.epoch &&
          previous.generation<publication.generation && publication.generation===host.recoveryGeneration &&
          previous.digest!==publication.digest && publication.digest===host.diagnostics.selectedDigest,
          phase+" new live generation and exact selected digest");
        await layout(phase,!upgrade);
        if(mixed && step<=1)await inspectRefusals(step===0);
      }
      await stopHost(id);
      await layout("disabled",false);
    } finally {
      unwatch();
      for(const bar of bars)bar.close();
    }
  }
  async function stopHost(id) {
    const {proc,actor,probe} = children.get(id);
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
    const measured={id,fault,ms:ChromeUtils.now()-t};
    shutdown.push(measured);
    if (regular) {
      const {pid,childID}=samples.find(s=>s.id===id);
      await until(async()=>!(await ChromeUtils.requestProcInfo()).children.some(p=>
        p.pid===pid || p.childID===childID),id+" native process exit");
      const timing=core.localDetails().find(row=>row.id===id)?.durationMs;
      check([timing?.opening,timing?.disable].every(ms=>Number.isSafeInteger(ms) && ms>=0),
        id+" Core durations independent of polling");
      measured.durationMs=timing;
    }
    let rejected = false;
    try { await probe("Health"); } catch { rejected = true; }
    check(rejected,id+" old actor revoked");
    children.delete(id);
    const timed=core.localDetails().filter(row=>"activationMs" in row);
    check(timed.length===children.size && [...children.keys()].every(key=>timed.some(row=>row.id===key)),
      id+" only surviving hosts retain activation times");
    check(openRecovery(id).disabled,id+" recovery menu reflects retirement");
    await peers("after "+id);
    if (regular) await snapshot("after "+id,normal);
  }
  async function releaseHosts() {
    await until(()=>!pending,"all queries returned");
    check(!failed && ipc.every(row=>row.ms>=0 && row.requestBytes>=0 && row.responseBytes>0),
      "bounded actor replies with structured clone sizes");
    for (const [id,h] of hosts) {
      const count=op=>ipc.filter(row=>row.id===id && row.op===op).length;
      check(count("Attach")===2 && count("Stop")===1,id+" two new attachments and one stop");
      const report=await h.shutdown();
      check(!report.errors.length && !report.timedOut && !report.pendingTasks &&
        !report.pendingResources && !h.runningLifecycleForTests,id+" clean shutdown");
    }
    await snapshot("shutdown",normal,true);
  }
  try {
    if (regular || mixed) await observeHosts();
    if (mixed) await openPrivateWindows();
    if (rotating) await exerciseFindbar();
    if (regular || control) await changeWindows();
    for (const [id] of enabled) {
      if (rotating && id==="findbar-placement") continue;
      await stopHost(id);
      if (mixed) await verifyPrivateBoundary("after "+id);
    }
    if (regular) await releaseHosts();
  } finally {
    while(privateWindows.length)await closePrivateWindow();
    for (const restore of restoreQueries) restore();
  }
  await verifyPrivateBoundary("normal only");
  if (regular || control) {
    // Keep immediate samples above. Forced collection gives a separate
    // comparison and does not establish the natural steady-state cost.
    const turn=()=>new Promise(resolve=>Services.tm.dispatchToMainThread(resolve));
    await turn();
    Components.utils.forceGC();
    Components.utils.forceCC();
    Components.utils.forceGC();
    await turn();
    await snapshot("after forced collection",normal,regular);
  }
  checkCatalog("final");
  inspectSession("final",true);
  if (large) await restoreLazy("final", probes[2], true);
  return {checks,timing,frameSamples,samples,shutdown,tabsPerWindow,session,snapshots,ipc,wheel,placements,rotations,runtime:Services.appinfo.version};
`;

if (import.meta.main) {
  const { args, assembly } = nativeQAArguments(Deno.args);
  const params = startupPlan(args);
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
    if (params.defaultModules) delete prefs["noraneko.features.enabled"];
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
    const livePrefs = {
      ...prefs,
      ...all,
      "floorp.tabstrip.wheelguard": 3,
      "floorp.design.configs": JSON.stringify({
        uiCustomization: { navbar: { searchBarTop: true } },
      }),
    };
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
      { boot: "live-update", prefs: livePrefs, copySessionFromFirst: true },
      { boot: "mixed-update", prefs: livePrefs, copySessionFromFirst: true },
      { boot: "mixed-restart", prefs: livePrefs, restartPrevious: true },
      {
        boot: "regular",
        prefs: { ...prefs, ...all, "floorp.tabstrip.wheelguard": 3 },
        copySessionFromFirst: true,
      },
      {
        boot: "disabled",
        prefs: { ...prefs, ...all, "floorp.tabstrip.wheelguard": 3 },
        restartPrevious: true,
      },
      {
        boot: "bypass",
        prefs: { ...prefs, ...all, "nora.featureHost.disableOnStartup": true },
        copySessionFromFirst: true,
      },
    ].map((test) => ({ ...test, params }));
  }, assembly);
}
