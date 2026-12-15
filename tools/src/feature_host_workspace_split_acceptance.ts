// SPDX-License-Identifier: MPL-2.0

// FH-R02/R03/R08. Linux dev or bundled test assembly, synthetic windows and legacy features.
// deno task dev-tool rebuild && deno run -A tools/src/feature_host_workspace_split_acceptance.ts
// Split View owns native panes. Only Workspaces claims the ordinary-tab lease.
// Add --visibility-conflict to race the real Workspaces controller with a QA peer.
// --startup-snapshot mutates real tabs while reversing the two readiness milestones.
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

// A synthetic peer of the real Workspaces controller, never a second
// visibility policy in Split View. Exercise both simultaneous readiness
// and the withdrawal of an effect which was already active in the window.
const visibilityConflict = `
  async function contend(ctx, workspaceFirst) {
    const {w,gb,tabs,workspaces,split,grouped,recorded,member,owns,order,native}=ctx;
    const {openTabSession,configureTabVisibilityForTests:configure}=
      ChromeUtils.importESModule(base+"feature-host/TabSession.sys.mjs");
    const peerId="qa-visibility-b";
    const controller=new w.AbortController();
    const uuid=()=>Services.uuid.generateUUID().toString();
    const admitPeer=()=>openTabSession(w,{featureId:peerId,epoch:uuid(),generation:1},{
      signal:controller.signal,eligible:()=>!PrivateBrowsingUtils.isWindowPrivate(w),
      now:()=>w.performance.now(),uuid,initialVisibilityCandidates:[peerId],
    });
    const warning=()=>{
      const menu=w.document.getElementById("floorp-feature-recovery");
      menu.querySelector("menupopup").dispatchEvent(new w.Event("popupshowing",{bubbles:true}));
      return w.document.getElementById("floorp-feature-recovery-visibility-conflict");
    };
    const intact=()=>gb.selectedTab===tabs[0] && gb.tabs.length===tabs.length &&
      tabs.every((t,i)=>gb.tabs[i]===t && t.isConnected && recorded(t,i) &&
        t.getAttribute(attr)===member(i) && savedId(t)===observed.get(t) &&
        !ss.getCustomTabValue(t,"hiddenBy")) && grouped() &&
      prefs.getStringPref(workspaceStore)===initial;
    const hide=session=>{
      const view=session.observe(), row=view.tabs[3];
      check(session.current && row.membership===b && row.mutable && !row.hidden,order+" peer target");
      session.apply(view.cursor,[row.ref]);
      check(tabs[3].hidden && intact(),order+" peer effect in this window only");
    };
    const events=[];
    const change=e=>events.push(e.type+"."+tabs.indexOf(e.target));
    const waiting=params.conflict==="pending";
    const gate=Promise.withResolvers();
    let entered=0, released=false, firstAPI, pending, active;
    split.resolve();
    await until(grouped,order+" native pair before visibility requests");
    check(!owns() && intact() && tabs.every(t=>!t.hidden),order+" original tabs before competing requests");
    // Observe registration in this document only. The real coordinator
    // retains its window barrier, cancellation and release behaviour.
    const {FloorpWorkspacesSync:sync}=ChromeUtils.importESModule(base+"workspaces/FloorpWorkspacesSync.sys.mjs");
    const register=Object.getOwnPropertyDescriptor(sync,"register");
    const registrations=[];
    Object.defineProperty(sync,"register",{...register,value:function(provider,signal){
      if(provider.window===w)registrations.push(signal);
      return register.value.apply(this,arguments);
    }});
    // Observe only the Workspaces chunk in this document. Count the
    // original listener objects across retirement, including Sync.
    const restore=[], live=new Map();
    function track(target,name,source,add) {
      const own=Object.getOwnPropertyDescriptor(target,name);
      const method=target[name];
      Object.defineProperty(target,name,{configurable:true,writable:true,value:function(...args){
        const file=Components.stack.caller?.filename||"";
        const result=method.apply(this,args);
        const type=target===gb?"Progress":args[0];
        if (!["TabOpen","TabClose","SSWindowStateReady","Progress"].includes(type)) return result;
        const listener=target===gb?args[0]:args[1];
        const tag=source+"."+type;
        if(add) {
          const matched=bundled ?
            params.reads.workspaces.replace(/:\\d+:$/,":0:")===callerKey(file,0) :
            file.includes("/common/workspaces/");
          if(matched) {
            if(!live.has(tag))live.set(tag,new Set());
            live.get(tag).add(listener);
          }
        } else live.get(tag)?.delete(listener);
        return result;
      }});
      restore.push(()=>own?Object.defineProperty(target,name,own):delete target[name]);
    }
    const outstanding=()=>Array.from(live,([key,value])=>value.size?key+"="+value.size:"").filter(Boolean);
    const managed=["window.TabOpen","window.TabClose","window.SSWindowStateReady","tabs.TabOpen","browser.Progress"];
    for(const e of ["TabHide","TabShow","TabSelect"])gb.tabContainer.addEventListener(e,change,true);
    try{
      for(const add of [true,false]){
        const verb=add?"add":"remove";
        track(w,verb+"EventListener","window",add);
        track(gb.tabContainer,verb+"EventListener","tabs",add);
        track(gb,verb+"TabsProgressListener","browser",add);
      }
      if(waiting){
        // Hold the actual two Core readiness reads at one promise. Keep
        // Gecko and every other caller on the original startup signal.
        Object.defineProperty(w,"delayedStartupPromise",{configurable:true,get(){
          const file=Components.stack.caller?.filename||"";
          if(!file.includes("/TabSession.sys")) return native;
          if(!released)entered++;
          return gate.promise;
        }});
      }
      for(const ws of [workspaceFirst,!workspaceFirst]){
        if(ws)workspaces.resolve();
        else pending=admitPeer().then(session=>({session}),error=>({reason:error.message}));
        if(waiting){
          const expected=ws===workspaceFirst?1:2;
          await until(()=>entered>=expected,order+" admission "+expected+" entered");
          check(entered===expected && !owns() && !events.length && intact(),
            order+" no effect at pending admission "+expected);
        } else if(ws===workspaceFirst){
          if(ws){
            await until(()=>owns() && tabs[3].hidden,order+" initial Workspaces effect");
            firstAPI=w.workspacesFuncs;
            await until(()=>registrations.length,order+" real Sync registration");
            check(registrations.length===1 && registrations[0] && !registrations[0].aborted,
              order+" one current window provider");
            check(intact(),order+" real Workspaces controller active before conflict");
            check(managed.every(k=>live.get(k)?.size>0) && live.get("browser.Progress").size===2,
              order+" live controller and Sync listeners: "+outstanding());
          }else{
            active=(await pending).session;
            hide(active);
          }
        }
      }
      if(waiting){
        check(warning()?.disabled && tabs.every(t=>!t.hidden),
          order+" simultaneous declarations conflict before either grant");
        released=true;
        gate.resolve();
      }
      const result=await pending;
      await until(()=>!owns() && warning()?.disabled && tabs.every(t=>!t.hidden),
        order+" conflict returned every tab");
      check(active ? !active.current : !result.session && result.reason==="RESOURCE_CONFLICT",
        order+" no peer holds the lease after competing requests");
      if(active){
        let reason;
        try {active.observe();}catch(e){reason=e.message;}
        check(reason==="RETIRED",order+" old peer no longer admitted");
      }
      if(firstAPI) firstAPI.changeWorkspace(b);
      check(firstAPI ? registrations.length===1 && registrations[0].aborted : !registrations.length,
        order+" no live Sync provider after the workspace session is retired");
      check(!outstanding().length,order+" no Workspaces tab listeners after retirement: "+outstanding());
      const message=warning()?.getAttribute("label");
      const expectedEvents=waiting?"":"TabHide.3,TabShow.3";
      check(message && !message.includes(peerId) && events.join()===expectedEvents &&
        intact() && !owns() && tabs.every(t=>!t.hidden && gb.visibleTabs.includes(t)),
        order+" conflict and stale commands leave both workspaces reachable; events="+events.join());
      // A new automatic declaration cannot end the conflict. Only the QA
      // Core input below represents an explicit choice for this document.
      const retry=await admitPeer().then(s=>{s.close();return "admitted";},e=>e.message);
      check(retry==="RESOURCE_CONFLICT" && warning()?.getAttribute("label")===message &&
        events.join()===expectedEvents && intact(),order+" no automatic winner on retry");
      check(configure(w,["workspaces",peerId],peerId,2)===3 && !warning(),
        order+" explicit decision on the contested revision");
      const chosen=await admitPeer();
      try {
        hide(chosen);
        if(firstAPI)firstAPI.changeWorkspace(b);
        check(chosen.current && tabs[3].hidden && intact() && !owns(),order+" previous controller stays retired");
      }finally{ chosen.close(); }
      check(intact() && tabs.every(t=>!t.hidden) && !warning() &&
        events.join()===[expectedEvents,"TabHide.3,TabShow.3"].filter(Boolean).join(),
        order+" only explicit owner changed and released visibility");
      return {message,verify:()=>intact() && tabs.every(t=>!t.hidden) && !owns() && !warning()};
    }finally{
      for(const undo of restore.reverse())undo();
      Object.defineProperty(sync,"register",register);
      released=true;
      gate.resolve();
      if(waiting && !w.closed)Object.defineProperty(w,"delayedStartupPromise",{configurable:true,writable:true,value:native});
      for(const e of ["TabHide","TabShow","TabSelect"])gb.tabContainer.removeEventListener(e,change,true);
      controller.abort();
    }
  }
`;

// Reverse the order of the real Workspaces controller and the Core tab
// session. Only the session's read of this window's milestone is gated.
// The browser, identity tracker and the other windows keep native readiness.
const startupSnapshot = `
  // Count the initial and confirmation snapshots separately from live()
  // revalidating the same promise before each operation. Returning the
  // native promise early would revoke the stream under test.
  async function startupSnapshot(ctx) {
    const {w,gb,tabs,workspaces,split,grouped,recorded,owns,order,native,url,group,principal}=ctx;
    const gate=Promise.withResolvers(), waiting=order==="controller-first";
    let entered=0, liveChecks=0;
    const effects=[];
    const change=e=>effects.push([e.type,tabs.indexOf(e.target)]);
    const events=["TabSelect","TabShow","TabHide"];
    const descriptor=Object.getOwnPropertyDescriptor(w,"delayedStartupPromise");
    restoreMilestones.set(w,descriptor);
    Object.defineProperty(w,"delayedStartupPromise",{configurable:true,get(){
      const caller=Components.stack.caller;
      if (!(caller?.filename||"").includes("/TabSession.sys")) return native;
      if (caller.name==="readStartup") entered++;
      else if (caller.name==="live") liveChecks++;
      return gate.promise;
    }});
    for(const e of events)gb.tabContainer.addEventListener(e,change,true);
    try {
      if(waiting) {
        workspaces.resolve();
        await until(()=>entered>0,order+" entered Core before Ready");
      } else gate.resolve();
      check(entered===Number(waiting) && !owns() && !effects.length &&
        tabs.every(t=>!t.hidden && !t.splitview),order+" no policy while one side waits");
      // Replace both pane memberships, open a new ordinary A tab and
      // select the B tab moved to the front, all before admission completes.
      tabs[1].setAttribute(attr,b);
      tabs[2].setAttribute(attr,b);
      const added=gb.addTab("about:blank",{triggeringPrincipal:principal,inBackground:true});
      tabs.push(added);
      added.setAttribute(attr,a);
      added.linkedBrowser.loadURI(Services.io.newURI(url(4)),{triggeringPrincipal:principal});
      gb.moveTabTo(tabs[3],{tabIndex:0});
      gb.selectedTab=tabs[3];
      await until(async()=>{
        await TabStateFlusher.flushWindow(w);
        return tabs.every(recorded);
      },order+" recorded current history in the waiting window");
      await remember([added],order+" added");
      const orderNow=[3,0,1,2,4];
      const intact=()=>gb.tabs.length===5 && gb.selectedTab===tabs[3] &&
        orderNow.every((i,pos)=>gb.tabs[pos]===tabs[i]) &&
        tabs.every((t,i)=>t.isConnected && recorded(t,i) && savedId(t)===observed.get(t) &&
          t.getAttribute(attr)===(i===0||i===4?a:b)) &&
        [1,2].every(i=>ss.getCustomTabValue(tabs[i],groupKey)===group &&
          ss.getCustomTabValue(tabs[i],indexKey)===String(i-1));
      check(intact() && entered===Number(waiting) && !owns() &&
        JSON.stringify(effects)===JSON.stringify([["TabSelect",3]]) &&
        tabs.every(t=>!t.hidden && !t.splitview),order+" only the new native selection before Ready");
      effects.length=0;
      if(waiting) gate.resolve();
      else workspaces.resolve();
      await until(()=>owns() && tabs[0].hidden && added.hidden, order+" current membership applied");
      const correct=()=>intact() && w.workspacesFuncs.getSelectedWorkspaceID()===b &&
        tabs.every((t,i)=>t.hidden===(i===0||i===4));
      check(entered===2 && liveChecks>0 && correct() && effects.length===2 &&
        effects.every(([type])=>type==="TabHide") &&
        effects.map(([,i])=>i).sort().join()==="0,4",
        order+" only the new snapshot applied, no transient hides or selection rollback");
      split.resolve();
      await until(grouped,order+" both panes restored under current membership");
      check(correct() && effects.length===2 && owns(),order+" no repeated policy effects on split restoration");
      return {w,verify(released=false){
        check(intact() && grouped() && (released ?
          !owns() && tabs.every(t=>!t.hidden) : owns() && correct()),
          order+" current order, selection, identities, panes and visibility, released="+released);
      }};
    } finally {
      for(const e of events)gb.tabContainer.removeEventListener(e,change,true);
      gate.resolve();
      // Keep the same milestone until the trial is disabled or the
      // synthetic window is closed by the outer cleanup.
    }
  }
`;

// Use a native window restore, including its early Restoring notification.
// Append one synthetic member without replacing the user's current tabs.
const restoreAtStartup = `
  async function restoreAtStartup(ctx) {
    const {w,gb,tabs,workspaces,split,grouped,recorded,owns,order,native,url,group}=ctx;
    const gate=Promise.withResolvers(), waiting=order==="restore-pending";
    const {isTabRestoreReady}=ChromeUtils.importESModule(base+"feature-host/TabSession.sys.mjs");
    split.resolve();
    await until(grouped,order+" native split before the second restore");
    const phases=[], effects=[];
    const record=e=>phases.push([e.type,isTabRestoreReady(w),!!owns()]);
    const observe=e=>effects.push(e.type+"."+tabs.indexOf(e.target));
    const signals=["SSWindowRestoring","SSWindowStateBusy","SSWindowStateReady"];
    let entered=0, liveChecks=0;
    Object.defineProperty(w,"delayedStartupPromise",{configurable:true,get(){
      const caller=Components.stack.caller;
      if (!(caller?.filename||"").includes("/TabSession.sys")) return native;
      if (caller.name==="readStartup") entered++;
      else if (caller.name==="live") liveChecks++;
      return gate.promise;
    }});
    for(const name of signals)w.addEventListener(name,record);
    for(const name of ["TabShow","TabHide"])gb.tabContainer.addEventListener(name,observe,true);
    try {
      if(!waiting)gate.resolve();
      workspaces.resolve();
      await until(()=>waiting?entered>0:owns() && tabs[3].hidden,order+" admission reached");
      const previous=w.workspacesFuncs;
      check(entered===(waiting?1:2) && (liveChecks>0)===!waiting && !!previous===!waiting && isTabRestoreReady(w) &&
        !phases.length && effects.join()===(waiting?"":"TabHide.3"),order+" exact admission phase before native restore");
      const member={entries:[{url:url(4)}],index:1,floorpWorkspaceId:b,extData:{[nonce]:"new"}};
      ss.setWindowState(w,JSON.stringify({windows:[{tabs:[member],selected:1}]}),false);
      await until(()=>phases.some(([type])=>type==="SSWindowStateReady") &&
        isTabRestoreReady(w) && gb.tabs.length===5,order+" native Ready after appending a member");
      check(phases[0][0]==="SSWindowRestoring" && phases[1][0]==="SSWindowStateBusy" &&
        phases.at(-1)[0]==="SSWindowStateReady" && phases.every(([type,ready,owner])=>
          !owner && ready===(type==="SSWindowStateReady")),order+" authority lost on Restoring before Busy through Ready");
      gate.resolve();
      tabs.push(gb.tabs[4]);
      await remember([tabs[4]],order+" restored member");
      await TabStateFlusher.flushWindow(w);
      const verify=()=>{
        check(!owns() && w.workspacesFuncs===previous && gb.tabs.length===5 && gb.selectedTab===tabs[0] &&
          grouped() && effects.join()===(waiting?"":"TabHide.3,TabShow.3") &&
          ss.getCustomTabValue(tabs[4],nonce)==="new" &&
          tabs.every((t,i)=>gb.tabs[i]===t && t.isConnected && !t.hidden && recorded(t,i) &&
            t.getAttribute(attr)===(i>=3?b:a) && savedId(t)===observed.get(t)) &&
          [1,2].every(i=>ss.getCustomTabValue(tabs[i],groupKey)===group &&
            ss.getCustomTabValue(tabs[i],indexKey)===String(i-1)),
          order+" previous workspaces owner cannot return or change the five accessible tabs");
      };
      verify();
      previous?.changeWorkspace(b);
      verify();
      return {w,verify};
    } finally {
      gate.resolve();
      for(const name of signals)w.removeEventListener(name,record);
      for(const name of ["TabShow","TabHide"])gb.tabContainer.removeEventListener(name,observe,true);
      if(!w.closed)Object.defineProperty(w,"delayedStartupPromise",{configurable:true,writable:true,value:native});
    }
  }
`;

export const splitExercise = `
  ${visibilityConflict}
  ${startupSnapshot}
  ${restoreAtStartup}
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
  const restoreMilestones = new Map();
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
    if (params.snapshot && order.startsWith("restore-")) return restoreAtStartup(
      {w,gb,tabs,workspaces,split,grouped,recorded,owns,order,native,url,group});
    if (params.snapshot) return startupSnapshot(
      {w,gb,tabs,workspaces,split,grouped,recorded,owns,order,native,url,group,principal});
    if (params.conflict) return contend(
      {w,gb,tabs,workspaces,split,grouped,recorded,member,owns,order,native},
      order === "workspace-first");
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
    if(params.snapshot) {
      const left=await prepare("controller-first");
      const right=await prepare("core-first");
      const pending=await prepare("restore-pending");
      const published=await prepare("restore-published");
      pending.verify();
      published.verify();
      left.verify();
      right.verify();
      check(first.gBrowser.selectedTab===original && !original.hidden && first.workspacesFuncs.ownsTabVisibility() &&
        savedId(original)===observed.get(original),"original window remains live through both admission orders");
      prefs.setBoolPref("floorp.workspaces.enabled",false);
      left.verify(true);
      right.verify(true);
      pending.verify();
      published.verify();
      check(prefs.getStringPref(workspaceStore)===initial,"release preserves the workspace store");
      return {checks,runtime:Services.appinfo.version};
    }
    if(params.conflict){
      const left=await prepare("workspace-first");
      const right=await prepare("peer-first");
      check(left.message===right.message && left.verify() && right.verify(),
        "opposite orders give the same local conflict without changing the other window");
      check(first.gBrowser.selectedTab===original && !original.hidden &&
        first.workspacesFuncs.ownsTabVisibility() && savedId(original)===observed.get(original),
        "the first window retains the actual workspace controller and selection");
      return {checks, runtime:Services.appinfo.version};
    }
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
      if (!w.closed && restoreMilestones.has(w)) {
        Object.defineProperty(w,"delayedStartupPromise",restoreMilestones.get(w));
      }
      if (!w.closed) w.close();
      workspaces.resolve();
      split.resolve();
    }
    await until(() => windows().length === 1, "synthetic windows closed");
  }
`;

export function splitPlan(
  nonce: string,
  other: string,
  reads: Record<string, string> | undefined,
  conflict: boolean,
  snapshot = false,
) {
  const order = [nonce, other];
  return [false, true].flatMap((identity) =>
    (snapshot
      ? ["startup-snapshot"]
      : conflict
      ? ["live", "pending"]
      : ["both-orders", "mixed-membership"]).map((
        boot,
      ) => ({
        boot: identity ? boot + "-identity" : boot,
        params: {
          identity,
          mixed: boot === "mixed-membership",
          reads,
          ...(conflict ? { conflict: boot } : {}),
          ...(snapshot ? { snapshot: true } : {}),
        },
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
}

if (import.meta.main) {
  const { args, assembly } = nativeQAArguments(Deno.args);
  const conflict = args[0] === "--visibility-conflict";
  const snapshot = args[0] === "--startup-snapshot";
  if (args.length !== (conflict || snapshot ? 1 : 0)) {
    throw new Error(
      "Expected optional --bundled-test and either --visibility-conflict or --startup-snapshot",
    );
  }
  const reads = assembly
    ? await bundledStartupReads(
      join(PROJECT_ROOT, "bridge/loader-features/_dist/assets/js"),
    )
    : undefined;
  await runNativeQA(
    snapshot
      ? "feature-workspace-startup-snapshot"
      : conflict
      ? "feature-workspace-visibility-conflict"
      : "feature-workspace-split",
    splitExercise,
    (nonce) => splitPlan(nonce, crypto.randomUUID(), reads, conflict, snapshot),
    assembly,
  );
}
