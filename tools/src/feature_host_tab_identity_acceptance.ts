// SPDX-License-Identifier: MPL-2.0

// Run after a Linux test build. Use --bundled-test with a locally assembled
// feature-host-test build. Always creates its own empty profile.
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { settleWithin } from "./async_utils.ts";
import { PROJECT_ROOT } from "./defines.ts";
import {
  assertProcessRecoveryPlatform,
  buildTrace,
  killBrowser,
  recordTrace,
  reservePort,
  writePrivateProfile,
} from "./hotfix_process_recovery.ts";
import { launchFeatureBrowser } from "./feature_host_qa_environment.ts";

import { nativeQAArguments } from "./feature_host_native_qa.ts";

const exercise = `
const { boot, nonce, profile, pid, buildID2, expected, bundled } = arguments[0];
const finish = arguments[arguments.length - 1];
const checks = [];
const check = (ok, label) => {
  if (!ok) throw new Error(label);
  checks.push(label);
};
const until = async (predicate, label) => {
  const deadline = Date.now() + 15000;
  while (!await predicate()) {
    if (Date.now() >= deadline) throw new Error("timeout " + label);
    await new Promise(resolve => setTimeout(resolve, 40));
  }
};
(async () => {
  check(Services.appinfo.processID === pid &&
    Services.dirsvc.get("ProfD", Components.interfaces.nsIFile).path === profile,
    "owned profile and PID");
  const base = "resource://noraneko/modules/";
  const { NoranekoConstants } = ChromeUtils.importESModule(base + "NoranekoConstants.sys.mjs");
  check(NoranekoConstants.buildID2 === buildID2, "current module build");
  const { createTabSessionIdentityForTests, TAB_SESSION_IDENTITY_TEST_KEY: key } =
    ChromeUtils.importESModule(base + "feature-host/TabSessionIdentity.sys.mjs");
  const { TabStateFlusher } = ChromeUtils.importESModule(
    "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
  const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
    "resource://gre/modules/PrivateBrowsingUtils.sys.mjs");
  const windows = () => Array.from(Services.wm.getEnumerator("navigator:browser"));
  const ready = w => !w.closed && w.gBrowserInit?.delayedStartupFinished && w.gBrowser;
  const initialized = w => !bundled ||
    w.performance.getEntriesByName("floorp-test-bundled-chrome-ready","mark").length===1;
  const first = windows()[0];
  if (bundled) {
    const prefs = Services.prefs;
    await until(()=>{
      check(!prefs.getStringPref("nora.startup.error",""),"no local startup failure");
      return prefs.getStringPref("nora.startup.loader","")==="bundled" && initialized(first);
    },"bundled startup");
    check(prefs.getStringPref("nora.startup.mode","")==="test" &&
      !prefs.getBoolPref("nora.dev.allow_http_loader",true) &&
      prefs.getIntPref("security.sandbox.content.level",0)>0 &&
      Components.utils.isESModuleLoaded(base+"BrowserGlue.sys.mjs"),
      "bundled Core with sandbox enabled and HTTP loader disabled");
  }
  await until(() => ready(first) && first.SessionStore, "initial browser window");
  const ss = first.SessionStore;
  await ss.promiseInitialized;
  await ss.promiseAllWindowsRestored;
  const {reconcile, lookup, watchCopies} = createTabSessionIdentityForTests(nonce);
  const {openTabSession} = ChromeUtils.importESModule(
    base+"feature-host/TabSession.sys.mjs");
  const seed = boot === "seed";
  if (seed) {
    const second = first.OpenBrowserWindow();
    await until(() => ready(second), "second normal window");
    ss.setCustomWindowValue(first, nonce, "a");
    ss.setCustomWindowValue(second, nonce, "b");
  }
  await until(() => windows().length === 2 && windows().every(ready), "two ready windows");
  // Record restore order separately from tab IDs. Native z-order can change.
  const rank = w => ss.getCustomWindowValue(w, nonce);
  const normal = windows().sort((l,r) => rank(l).localeCompare(rank(r)));
  const [a, b] = normal;
  if (bundled) {
    await until(()=>normal.every(initialized),"both bundled normal windows");
    check(normal.every(w=>!w.workspacesFuncs),"synthetic admissions have no legacy owner");
  }
  check(rank(a) === "a" && rank(b) === "b" &&
    normal.every(w => !PrivateBrowsingUtils.isWindowPrivate(w)), "two ordered normal windows");
  const tabs = w => Array.from(w.gBrowser.tabs);
  const all = () => normal.flatMap(tabs);
  const label = t => ss.getCustomTabValue(t, nonce);
  const raw = t => ss.getCustomTabValue(t, key);
  const samePage = "about:robots#identity-" + nonce;
  const unsupported = "v2:" + nonce;
  const recorded = t => {
    const s = JSON.parse(ss.getTabState(t));
    return s.entries[(s.index || s.entries.length)-1]?.url;
  };
  const snapshot = () => normal.map(w => ({
    selected: label(w.gBrowser.selectedTab),
    tabs: tabs(w).map(t => [label(t), raw(t)]),
  }));
  if (seed) {
    const principal = Services.scriptSecurityManager.getSystemPrincipal();
    for (const w of normal) {
      const browser = w.gBrowser;
      const source = browser.selectedTab;
      const extra = browser.addTab(samePage, {triggeringPrincipal: principal, inBackground: true});
      source.linkedBrowser.loadURI(Services.io.newURI(samePage), {triggeringPrincipal: principal});
      ss.setCustomTabValue(source, nonce, rank(w) + "0");
      ss.setCustomTabValue(extra, nonce, rank(w) + "1");
      await until(async () => {
        await TabStateFlusher.flushWindow(w);
        return tabs(w).every(t => recorded(t) === samePage);
      }, "synthetic tab histories");
    }
    check(all().length === 4 && all().every(t => !raw(t) && lookup(t) === null),
      "module import and lookups assign nothing");
    ss.setCustomTabValue(tabs(b)[1], key, unsupported);
    const pb = first.OpenBrowserWindow({private:true});
    await until(() => ready(pb), "private window");
    if(bundled) {
      await until(()=>initialized(pb),"bundled private window");
      check(!pb.workspacesFuncs,"no legacy owner in private window");
    }
    const privateTab = pb.gBrowser.selectedTab;
    check(PrivateBrowsingUtils.isWindowPrivate(pb), "private fixture");
    ss.setCustomTabValue(privateTab, nonce, "private-" + nonce);
    reconcile([pb, a, b]);
    check(lookup(privateTab) === null && !raw(privateTab), "no private identity");
    const testMode="nora.startup.mode";
    const hasMode=Services.prefs.prefHasUserValue(testMode);
    const savedMode=Services.prefs.getStringPref(testMode);
    const firstTab=tabs(a)[0],firstId=lookup(firstTab);
    const initial=JSON.stringify(snapshot());
    check(savedMode==="test" && firstId && raw(firstTab)==="v1:"+firstId,
      "the active QA scope resolved the restored identity");
    try{
      Services.prefs.setStringPref(testMode,"production");
      let denied=false;
      try{reconcile(normal);}catch(error){denied=error.message==="tab identity requires a synthetic QA profile";}
      check(denied && lookup(firstTab)===null && lookup(privateTab)===null &&
        JSON.stringify(snapshot())===initial,"revoked QA scope denies cached IDs and reconciliation");
    }finally{
      if(hasMode)Services.prefs.setStringPref(testMode,savedMode);
      else Services.prefs.clearUserPref(testMode);
    }
    check(lookup(firstTab)===firstId && !raw(privateTab) && JSON.stringify(snapshot())===initial,
      "restoring the test gate preserves the same identities and private exclusion");
    pb.close();
    await until(() => pb.closed && windows().length === 2, "private close");
    const source = tabs(b)[0];
    const prior = lookup(source);
    check(prior && raw(source) === "v1:" + prior, "source assigned");
    const copy = ss.duplicateTab(a, source, 0, true, {inBackground:true});
    await until(() => label(copy) === label(source) && raw(copy) === raw(source), "copied metadata");
    check(lookup(copy) === null, "a copy never inherits its original's live lookup");
    reconcile(normal);
    const copiedId = lookup(copy);
    check(copiedId && copiedId !== prior && lookup(source) === prior && label(copy) === "b0",
      "earlier window duplicate rekeyed with other metadata intact");
    ss.setCustomTabValue(copy, nonce, "copy");
    await TabStateFlusher.flushWindow(a);
    const later = ss.duplicateTab(b, copy, 0, true, {inBackground:true});
    await until(() => label(later) === "copy" && raw(later) === raw(copy), "second native copy");
    const count = ss.getClosedTabCountForWindow(a);
    a.gBrowser.removeTab(copy, {animate:false});
    await until(() => ss.getClosedTabCountForWindow(a) > count, "closed record");
    reconcile(normal, [later]);
    check(lookup(copy) === null, "retire disconnected tab handle");
    const laterId = lookup(later);
    check(laterId && laterId !== copiedId, "known copy does not steal an already closed source ID");
    const reopened = ss.undoCloseTab(a, 0, a);
    await until(() => label(reopened) === "copy", "restored custom tab values");
    reconcile(normal);
    check(reopened !== copy && lookup(reopened) === copiedId && lookup(source) === prior &&
      lookup(later) === laterId,
      "undo close keeps the unclaimed ID on a new live tab");
    // Gecko returns the new tab before restoring its custom values. Arm a
    // one-shot listener synchronously, then close the source without flushing.
    const rapid = ss.duplicateTab(b,reopened,0,true,{inBackground:true});
    let notification = false;
    rapid.addEventListener("SSTabRestoring",()=>{
      notification = label(rapid)==="copy" && raw(rapid)==="v1:"+copiedId;
      if (notification) reconcile(normal,[rapid]);
    },{once:true});
    const priorCount = ss.getClosedTabCountForWindow(a);
    a.gBrowser.removeTab(reopened,{animate:false});
    await until(()=>notification && lookup(rapid) && ss.getClosedTabCountForWindow(a)>priorCount,
      "real tab restore event and immediate source close");
    const rapidId = lookup(rapid);
    check(rapidId!==copiedId && !lookup(reopened), "duplicate rekeyed at native restoration after source closure");
    const undone = ss.undoCloseTab(a,0,a);
    await until(()=>label(undone)==="copy","second undo close");
    reconcile(normal);
    check(lookup(undone)===copiedId && lookup(rapid)===rapidId,
      "undo recovers source identity without changing the live duplicate");
    b.gBrowser.removeTab(rapid,{animate:false});
    await until(()=>!tabs(b).includes(rapid), "rapid copy cleanup");
    b.gBrowser.removeTab(later, {animate:false});
    await until(() => !tabs(b).includes(later), "second copy cleanup");
    // No caller supplies the new tab to Core. Only the native open/restore
    // pair can distinguish the copy from the subsequently reopened source.
    const controller = new a.AbortController();
    const opened = new Set();
    const notice = e => {
      if (e.detail?.floorpSessionDuplicate === true) opened.add(e.target);
    };
    for (const win of normal) win.gBrowser.tabContainer.addEventListener("TabOpen",notice,true);
    try {
      const beforeCount = ss.getClosedTabCountForWindow(a);
      watchCopies(b, () => normal, controller.signal);
      const auto = ss.duplicateTab(b,undone,0,true,{inBackground:true});
      a.gBrowser.removeTab(undone,{animate:false});
      check(opened.size===1 && opened.has(auto), "only SessionStore duplication identifies the newly opened copy");
      await until(()=>label(auto)==="copy" && ss.getClosedTabCountForWindow(a)>beforeCount && lookup(auto),
        "Core assigned the duplicate without an explicit copy argument");
      const assigned = lookup(auto);
      check(assigned && assigned!==copiedId && !lookup(undone) && recorded(auto)===samePage,
        "native duplication after source closure retains history and reserves the undo ID");
      const restored = ss.undoCloseTab(a,0,a);
      await until(()=>label(restored)==="copy","automatic duplicate source undo");
      reconcile(normal);
      check(opened.size===1 && lookup(restored)===copiedId && lookup(auto)===assigned &&
        recorded(restored)===samePage, "undo is not a duplicate and retains source identity");
      controller.abort();
      const detached = ss.duplicateTab(b,restored,0,true,{inBackground:true});
      await until(()=>label(detached)==="copy" && raw(detached)===raw(restored),"metadata after listener removal");
      check(opened.size===2 && opened.has(detached) && lookup(detached)===null &&
        lookup(restored)===copiedId, "an aborted watcher no longer handles native copies");
      b.gBrowser.removeTab(detached,{animate:false});
      b.gBrowser.removeTab(auto,{animate:false});
      await until(()=>!tabs(b).includes(auto) && !tabs(b).includes(detached),"automatic copy cleanup");
    } finally {
      controller.abort();
      for (const win of normal) win.gBrowser.tabContainer.removeEventListener("TabOpen",notice,true);
    }
  } else {
    check(JSON.stringify(snapshot()) === JSON.stringify(expected),
      "native restart retained exact tab order, selection, values and window membership before writes");
    check(all().every(t => lookup(t) === null), "a new Core map starts empty");
    const before = all().map(raw);
    reconcile(normal);
    if (boot === "conflicts") {
      const changed = all().filter((t,i) => raw(t) !== before[i]);
      check(before[0] === before[1] && before[0] === before[3] &&
        changed.length === 2 && changed.includes(tabs(a)[1]) && changed.includes(tabs(b)[0]),
        "only later same-window and cross-window duplicate records changed");
    } else {
      check(all().every((t,i) => raw(t) === before[i]), "no rewrites of valid restored identities");
    }
  }
  const supported = all().filter(t => label(t) !== "b1");
  check(supported.length === 4 && new Set(supported.map(lookup)).size === 4 &&
    supported.every(t => lookup(t) && raw(t) === "v1:" + lookup(t)), "four distinct opaque IDs");
  check(tabs(a).length === 3 && tabs(b).length === 2 && all().every(t => recorded(t) === samePage),
    "five same-URL tabs preserved");
  check(raw(tabs(b)[1]) === unsupported && lookup(tabs(b)[1]) === null,
    "unsupported metadata retained verbatim and unassigned");
  check(!ss.getBrowserState().includes("private-" + nonce), "no private marker in normal session");
  // Bind the real observation snapshot to Core's map. A later admission
  // keeps the persistent IDs and issues fresh, generation-local handles.
  for (const win of normal) {
    const uuid = ()=>Services.uuid.generateUUID().toString();
    let previous;
    for (const generation of [1,2]) {
      const owner = {featureId:"workspaces",epoch:uuid(),generation};
      const control = new win.AbortController();
      const session = await openTabSession(win,owner,{
        eligible:()=>!PrivateBrowsingUtils.isWindowPrivate(win),uuid,
        signal:control.signal,now:()=>win.performance.now(),lookup,
      });
      try {
        const view = session.observe();
        check(view.tabs.length===tabs(win).length && view.tabs.every((row,i)=>
          row.persistentId===lookup(tabs(win)[i]) && row.ref!==row.persistentId &&
          (!previous || (previous.tabs[i].ref!==row.ref && previous.tabs[i].persistentId===row.persistentId))),
          rank(win)+" generation "+generation+" binds stable IDs to new opaque references");
        if (previous) {
          let error;
          try { session.apply(previous.cursor,[],[]); } catch (e) { error=e.message; }
          check(error==="RESYNC_REQUIRED" && session.current && previous.epoch!==view.epoch,
            rank(win)+" prior generation cannot reuse its cursor");
        }
        previous = view;
      } finally {
        control.abort();
        check(!session.current,rank(win)+" generation "+generation+" revoked");
      }
    }
  }
  if (seed) {
    // UV-16. Real tabs, synthetic Core admissions. Neither order may make
    // a contested override stick. A separate window keeps its own lease.
    const uuid = ()=>Services.uuid.generateUUID().toString();
    const enter = (w, id, control, generation=1, read=lookup)=>openTabSession(w,
      {featureId:id,epoch:uuid(),generation},
      {eligible:()=>!PrivateBrowsingUtils.isWindowPrivate(w),uuid,
        signal:control.signal,now:()=>w.performance.now(),lookup:read});
    const control = new b.AbortController();
    const other = await enter(b,"qa-visibility-a",control);
    // UV-04/18. Hold one document in a restore phase. These admissions
    // do not involve the legacy controller or a new Feature process.
    {
      const original=JSON.stringify(snapshot());
      const peer=other.observe();
      const waits=[];
      const open=n=>{
        const request={controller:new a.AbortController(),closed:0,result:"waiting"};
        waits.push(request);
        request.done=openTabSession(a,{featureId:"qa-ready-"+n,epoch:uuid(),generation:1},{
          uuid,signal:request.controller.signal,eligible:()=>!PrivateBrowsingUtils.isWindowPrivate(a),
          now:()=>a.performance.now(),waitForRestore:true,onClose:()=>request.closed++,
        }).then(session=>{session.close();request.result="unexpected";},error=>{request.result=error.message;});
        return request;
      };
      const turn=()=>new Promise(resolve=>Services.tm.dispatchToMainThread(resolve));
      a.dispatchEvent(new a.Event("SSWindowStateBusy"));
      try{
        const pending=Array.from({length:16},(_,i)=>open(i));
        const refused=Array.from({length:64},(_,i)=>open(i+16));
        await turn();
        check(pending.every(r=>r.result==="waiting"&&!r.closed) &&
          refused.every(r=>r.result==="QUOTA_EXCEEDED"&&!r.closed),
          "restore wait bounds sixteen admissions and denies excess before Ready, refused="+
          refused.filter(r=>r.result==="QUOTA_EXCEEDED").length);
        const selected=a.gBrowser.selectedTab;
        const recovery=a.document.getElementById("floorp-feature-recovery");
        const popup=recovery.querySelector("menupopup");
        popup.dispatchEvent(new a.Event("popupshowing",{bubbles:true}));
        a.gBrowser.selectedTab=tabs(a).find(t=>t!==selected);
        check(a.gBrowser.selectedTab!==selected && recovery.isConnected && popup.children.length>0 &&
          other.current && other.changes(peer.cursor).length===0,
          "Core switches tabs and offers recovery while the peer keeps its lease at the readiness limit");
        a.gBrowser.selectedTab=selected;
        pending[0].controller.abort();
        await pending[0].done;
        const replacement=open(80), over=open(81);
        await turn();
        check(pending[0].result==="RETIRED" && pending[0].closed===1 &&
          replacement.result==="waiting" && over.result==="QUOTA_EXCEEDED",
          "a stop reserves no startup slot and frees exactly one admission");
      }finally{
        for(const w of waits)w.controller.abort();
        a.dispatchEvent(new a.Event("SSWindowStateReady"));
        await Promise.all(waits.map(w=>w.done));
      }
      check(waits.filter(w=>w.result==="RETIRED"&&w.closed===1).length===17 &&
        waits.filter(w=>w.result==="QUOTA_EXCEEDED"&&!w.closed).length===65 &&
        original===JSON.stringify(snapshot()) && all().every(t=>recorded(t)===samePage&&!t.hidden) &&
        other.current && other.changes(peer.cursor).length===0,
        "all pending admissions released with both windows intact");
      const current=await enter(a,"qa-ready-0",control,2);
      check(current.current && current.observe().tabs.length===tabs(a).length,
        "a fresh grant sees the complete restored window");
      current.close();
    }
    // UV-04/06. Substitute a readiness signal only until the old
    // continuation runs. Replacing the tab event source is synchronous.
    {
      const original=JSON.stringify(snapshot());
      const peer=other.observe();
      const startup=a.delayedStartupPromise;
      const browser=a.gBrowser, native=browser.tabContainer;
      const scope=new a.AbortController();
      try {
        const prior=enter(a,"qa-ready-0",scope,3);
        let rejected;
        try {
          a.delayedStartupPromise=new a.Promise(()=>{});
          check(a.delayedStartupPromise!==startup,"replace the startup source during a real admission");
          try { (await prior).close(); } catch(error) { rejected=error.message; }
        } finally { a.delayedStartupPromise=startup; }
        check(rejected==="NOT_READY" && a.delayedStartupPromise===startup,
          "an earlier startup signal cannot admit a replacement source ("+rejected+")");
        // The last listener registration can synchronously replace a
        // startup source. Restoring the previous object cannot grant the
        // old request a subscription or operate on a new tab snapshot.
        const originalAdd=Object.getOwnPropertyDescriptor(native,"addEventListener");
        const add=native.addEventListener;
        let interrupted=false, refused, stale;
        try {
          Object.defineProperty(native,"addEventListener",{configurable:true,value:function(name){
            const result=add.apply(this,arguments);
            if(name==="TabMove" && !interrupted){
              interrupted=true;
              a.delayedStartupPromise=new a.Promise(()=>{});
            }
            return result;
          }});
          try { stale=await enter(a,"qa-ready-0",scope,4); }
          catch(error) { refused=error.message; }
          check(interrupted && a.delayedStartupPromise!==startup && !stale && refused==="RETIRED",
            "no live admission after startup changes during native listener installation ("+refused+")");
        } finally {
          if(originalAdd) Object.defineProperty(native,"addEventListener",originalAdd);
          else delete native.addEventListener;
          a.delayedStartupPromise=startup;
          stale?.close();
        }
        const opened=await enter(a,"qa-ready-0",scope,5);
        const snapshotBefore=opened.observe();
        refused=undefined;
        try {
          a.delayedStartupPromise=new a.Promise(()=>{});
          try { opened.changes(snapshotBefore.cursor); } catch(error) { refused=error.message; }
          check(refused==="RETIRED" && !opened.current,"a new startup signal also retires an existing cursor");
        } finally { a.delayedStartupPromise=startup; }
        check(!opened.current && original===JSON.stringify(snapshot()) && other.current &&
          !other.changes(peer.cursor).length,"restoring the signal cannot revive or alter the peer");
        const current=await enter(a,"qa-ready-0",scope,6);
        const view=current.observe();
        let reason, live;
        try {
          browser.tabContainer=new a.EventTarget();
          live=current.current;
          try { current.changes(view.cursor); } catch(error) { reason=error.message; }
        } finally { browser.tabContainer=native; }
        check(!live && reason==="RETIRED" && !current.current,
          "a detached event source cannot answer with an empty change list");
        const next=await enter(a,"qa-ready-0",scope,7);
        const fresh=next.observe();
        const t=tabs(a).find(tab=>!tab.selected && !tab.pinned && !tab.hidden);
        try {
          browser.hideTab(t);
          check(t.hidden,"the replacement subscription sees a native change");
        } finally { if(t.hidden) browser.showTab(t); }
        const events=next.changes(fresh.cursor);
        check(events.length===2 && events[0].event==="TabHide" && events[1].event==="TabShow" &&
          events.every((e,i)=>e.revision===fresh.revision+i+1 && e.origin==="core") &&
          JSON.stringify(snapshot())===original && other.current && !other.changes(peer.cursor).length,
          "re-admission preserves both windows and observes each new event once");
      } finally { scope.abort(); }
    }
    // A delayed timer must not allow an expired contender to revoke
    // the live policy. Advance only the trial admission clock, before
    // Gecko runs a new task. Exercise both the requested and Core limits.
    for (const [deadline,elapsed] of [[1000,1000],[60000,15000]]) {
      const peer = new b.AbortController();
      const view=other.observe(), before=JSON.stringify(snapshot());
      let now=0, reason, ended=0;
      const opening = openTabSession(b,{featureId:"qa-late",epoch:uuid(),generation:1},{
        eligible:()=>!PrivateBrowsingUtils.isWindowPrivate(b),uuid,
        signal:peer.signal,now:()=>now,lookup,deadline,waitForRestore:true,onClose:()=>ended++,
      });
      now=elapsed;
      try { (await opening).close(); } catch(error) { reason=error.message; }
      finally { peer.abort(); }
      check(reason==="RETIRED" && ended===1 && other.current &&
        other.changes(view.cursor).length===0 && JSON.stringify(snapshot())===before,
        "expired contender cannot retire another lease before timer delivery, "+elapsed+" ms ("+reason+")");
    }
    const moving = tabs(a).find(t=>!t.selected && !t.hidden && !t.pinned &&
      t.linkedPanel && !t.hasAttribute("pending") && ["a0","a1"].includes(label(t)));
    const target = tabs(a).find(t=>t!==moving && !t.selected && !t.hidden && !t.pinned);
    check(target && !target.hasAttribute("floorpWorkspaceId"), "unclaimed ordinary visibility fixture");
    target.setAttribute("floorpWorkspaceId",nonce);
    try {
      // UV-03/05. Gecko adopts into a new tab element. The existing custom
      // values must follow the move before Core reconciles either window.
      // Only the stationary control tab above has a test membership.
      const moves = new a.AbortController();
      try {
        const home = await enter(a,"qa-visibility-a",moves);
        check(moving && lookup(moving) && normal.every(w=>typeof w.gBrowser.adoptTab==="function"),
          "loaded background tab and native cross-window adoption");
        const id = lookup(moving);
        const annotation = label(moving);
        const originalIndex = tabs(a).indexOf(moving);
        const initial = JSON.stringify(snapshot());
        const move = async (old,from,to,tabIndex)=>{
          const direction = rank(from)+" to "+rank(to);
          const adopted = to.gBrowser.adoptTab(old,{tabIndex,selectTab:false});
          check(adopted && adopted!==old && tabs(to)[tabIndex]===adopted &&
            !tabs(from).includes(old),direction+" native move replaces the tab element");
          await until(async ()=>{
            await TabStateFlusher.flushWindow(to);
            return !old.isConnected && recorded(adopted)===samePage;
          },direction+" moved tab and history");
          check(raw(adopted)==="v1:"+id && label(adopted)===annotation &&
            lookup(old)===null && lookup(adopted)===null,
            direction+" Gecko moved ID and annotation without transferring the live handle");
          const state = JSON.stringify(snapshot());
          reconcile(normal);
          check(lookup(adopted)===id && lookup(old)===null &&
            all().filter(t=>lookup(t)===id).length===1 && JSON.stringify(snapshot())===state,
            direction+" Core binds exactly one new live handle without rewriting metadata");
          return adopted;
        };
        const rejectHide = (session,view,ref,expected,phase)=>{
          let error;
          try { session.apply(view.cursor,[ref]); } catch(e) { error=e.message; }
          check(error===expected && all().every(t=>!t.hidden),phase+" refuses hide: "+expected);
        };
        const start = home.observe();
        const destination = other.observe();
        const oldRef = start.tabs[originalIndex].ref;
        const witness = start.tabs[tabs(a).indexOf(target)];
        check(start.tabs[originalIndex].persistentId===id && witness.mutable &&
          !witness.selected && !witness.hidden && witness.membership===nonce,
          "source observation includes a separate hideable control tab");
        const away = await move(moving,a,b,tabs(b).length);
        check(home.changes(start.cursor).some(e=>e.event==="TabClose") &&
          other.changes(destination.cursor).some(e=>e.event==="TabOpen"),
          "adoption invalidates topology in both windows");
        rejectHide(home,start,oldRef,"STALE","moved tab in the source window");
        rejectHide(home,start,witness.ref,"STALE","after moving a sibling");
        const arrived = other.observe();
        const awayRow = arrived.tabs[tabs(b).indexOf(away)];
        check(awayRow.persistentId===id && awayRow.ref!==oldRef,
          "destination observes the same identity through a fresh reference");
        rejectHide(other,start,awayRow.ref,"RESYNC_REQUIRED","source cursor at destination");
        rejectHide(other,arrived,oldRef,"DENIED","source handle at destination");

        const back = await move(away,b,a,originalIndex);
        check(back!==moving && JSON.stringify(snapshot())===initial,
          "round trip restores original order, selection, identities and annotations");
        rejectHide(other,arrived,awayRow.ref,"STALE","after leaving the destination");
        rejectHide(home,start,witness.ref,"STALE","after restoring identical tab order");
        const returned = home.observe();
        const row = returned.tabs[originalIndex];
        check(row.persistentId===id && row.ref!==oldRef && row.ref!==awayRow.ref,
          "returned tab receives a third window-local reference");
        rejectHide(home,returned,oldRef,"DENIED","pre-move handle in the original window");
        rejectHide(home,returned,awayRow.ref,"DENIED","destination handle in the original window");
      } finally { moves.abort(); }

      // UV-04/05. These record changes do not require a TabMove, a
      // selection change, or a Busy/Ready pair. An empty delta would
      // let the consumer keep using an obsolete workspace snapshot.
      const silent = new a.AbortController();
      try {
        const home = await enter(a,"qa-visibility-a",silent);
        const before = JSON.stringify(snapshot()), id = raw(target);
        const failure = run => { try { run(); } catch (e) { return e.message; } };
        for (const field of ["workspace","hiddenBy","identity"]) {
          const peer = other.observe(), view = home.observe();
          const row = view.tabs[tabs(a).indexOf(target)];
          check(row.mutable && row.membership===nonce && row.persistentId &&
            !target.hidden && !target.selected && !home.changes(view.cursor).length,
            field+" starts from an unchanged ordinary observation");
          try {
            if (field==="workspace") target.setAttribute("floorpWorkspaceId",uuid());
            if (field==="hiddenBy") ss.setCustomTabValue(target,"hiddenBy",nonce);
            if (field==="identity") ss.setCustomTabValue(target,key,"v1:"+uuid().slice(1,-1).toLowerCase());
            check(failure(()=>home.changes(view.cursor))==="RESYNC_REQUIRED",
              field+" rejects a false empty delta");
          } finally {
            if (field==="workspace") target.setAttribute("floorpWorkspaceId",nonce);
            if (field==="hiddenBy") ss.deleteCustomTabValue(target,"hiddenBy");
            if (field==="identity") {
              ss.setCustomTabValue(target,key,id);
              reconcile(normal);
            }
          }
          check(failure(()=>home.changes(view.cursor))==="RESYNC_REQUIRED" &&
            failure(()=>home.apply(view.cursor,[row.ref]))==="RESYNC_REQUIRED" && !target.hidden,
            field+" reversal does not restore old authority");
          const fresh = home.observe();
          check(fresh.cursor!==view.cursor && !home.changes(fresh.cursor).length &&
            other.current && !other.changes(peer.cursor).length &&
            lookup(target)===row.persistentId && JSON.stringify(snapshot())===before &&
            all().every(t=>recorded(t)===samePage),
            field+" refresh keeps histories, IDs, selection and peer cursor");
        }
      } finally { silent.abort(); }

      const recovery = (win=a) => {
        const menu = win.document.getElementById("floorp-feature-recovery");
        menu.querySelector("menupopup").dispatchEvent(new win.Event("popupshowing",{bubbles:true}));
        return win.document.getElementById("floorp-feature-recovery-show-tab");
      };
      // UV-03/05/25. Keep an owned hide outstanding while a sibling's
      // native events fill the queue. Only the age case substitutes the
      // admission clock. The peer keeps its own unread events and clock.
      for (const age of [false,true]) {
        const phase = age ? "virtual oldest event age 30000 to 30001 ms" : "native queue 64 to 65 events";
        const sibling = tabs(a).find(t=>t!==target && !t.selected && !t.pinned && !t.hidden);
        const peer = tabs(b).find(t=>!t.selected && !t.pinned && !t.hidden);
        const original = JSON.stringify(snapshot());
        const controller = new a.AbortController();
        const owner = {featureId:"qa-visibility-a",epoch:uuid(),generation:1};
        const refusal = run=>{try {run();}catch(e){return e.message;}};
        let now = 0;
        try {
          const session = await openTabSession(a,owner,{
            eligible:()=>!PrivateBrowsingUtils.isWindowPrivate(a),uuid,lookup,
            signal:controller.signal,now:()=>age ? now : a.performance.now(),
          });
          check(sibling && peer && !target.hidden,phase+" starts with three visible background tabs");
          const witness = other.observe();
          b.gBrowser.hideTab(peer);
          b.gBrowser.showTab(peer);
          const unread = other.changes(witness.cursor);
          check(unread.length===2 && unread[0].event==="TabHide" && unread[1].event==="TabShow" &&
            unread.every((e,i)=>e.origin==="core" && e.revision===witness.revision+i+1),
            phase+" peer has two pending native events");
          const view = session.observe();
          const index = tabs(a).indexOf(target);
          const ref = view.tabs[index].ref;
          session.apply(view.cursor,[ref]);
          // Newer events must not renew the oldest event's lifetime.
          if (age) now = 30000;
          const limit = age ? 3 : 64;
          for (let i=1;i<limit;i++) {
            if (i%2) a.gBrowser.hideTab(sibling);
            else a.gBrowser.showTab(sibling);
          }
          const full = session.changes(view.cursor);
          check(target.hidden && full.length===limit && full.every((e,i)=>
            e.revision===view.revision+i+1 && e.origin===(i ? "core" : owner.featureId) &&
            e.event===(!i || i%2 ? "TabHide" : "TabShow")),
            phase+" inclusive boundary retains every revision and origin");
          if (age) now++;
          else a.gBrowser.showTab(sibling);
          check(!sibling.hidden && refusal(()=>session.changes(view.cursor))==="RESYNC_REQUIRED" &&
            refusal(()=>session.apply(view.cursor,[],[ref]))==="RESYNC_REQUIRED" &&
            refusal(()=>session.canMoveMember(view.cursor,index,ref))==="RESYNC_REQUIRED" &&
            session.current && target.hidden,phase+" fences reads, moves and writes without losing ownership");
          if (age) {
            now=30000;
            check(refusal(()=>session.changes(view.cursor))==="RESYNC_REQUIRED" &&
              refusal(()=>session.apply(view.cursor,[],[ref]))==="RESYNC_REQUIRED" &&
              session.current && target.hidden && other.current &&
              JSON.stringify(other.changes(witness.cursor))===JSON.stringify(unread),
              "a clock correction cannot revive an expired cursor or alter the peer queue");
            now=30001;
          }
          const fresh = session.observe();
          const member = fresh.tabs[index];
          check(fresh.cursor!==view.cursor && fresh.epoch===view.epoch &&
            fresh.revision===view.revision+(age ? 3 : 65) && fresh.tabs.length===tabs(a).length &&
            fresh.tabs.every((row,i)=>row.persistentId===lookup(tabs(a)[i]) &&
              row.ref!==view.tabs[i].ref && row.hidden===(i===index) &&
              row.selected===(tabs(a)[i]===a.gBrowser.selectedTab)) &&
            member.hiddenByOwner && member.membership===nonce &&
            session.changes(fresh.cursor).length===0 &&
            refusal(()=>session.changes(view.cursor))==="RESYNC_REQUIRED" &&
            refusal(()=>session.apply(fresh.cursor,[],[ref]))==="DENIED" && target.hidden,
            phase+" new snapshot preserves live ownership but rejects the previous handle");
          session.apply(fresh.cursor,[],[member.ref]);
          const resumed = session.changes(fresh.cursor);
          check(resumed.length===1 && resumed[0].event==="TabShow" && resumed[0].origin===owner.featureId &&
            resumed[0].revision===fresh.revision+1 && all().every(t=>!t.hidden && recorded(t)===samePage) &&
            JSON.stringify(snapshot())===original && other.current &&
            JSON.stringify(other.changes(witness.cursor))===JSON.stringify(unread),
            phase+" resumes exactly once with histories, selections and peer events intact");
          if (age) {
            const clean=session.observe();
            now=Number.NaN;
            a.gBrowser.hideTab(sibling);
            now=30002;
            a.gBrowser.showTab(sibling);
            check(refusal(()=>session.changes(clean.cursor))==="RESYNC_REQUIRED" &&
              session.current && !sibling.hidden && !target.hidden,
              "an unreadable event timestamp invalidates the stream after a later real event");
            const renewed=session.observe();
            check(renewed.revision===clean.revision+2 && !session.changes(renewed.cursor).length &&
              JSON.stringify(snapshot())===original && other.current &&
              JSON.stringify(other.changes(witness.cursor))===JSON.stringify(unread),
              "fresh observation recovers native events without replay or changes to peer data");
          }
        } finally { controller.abort(); }
      }
      const otherView = other.observe();
      // A workspace attribute mutation does not itself emit a TabMove.
      // The final lookup must not publish an already obsolete first row.
      {
        const control = new a.AbortController();
        const first=tabs(a)[0], last=tabs(a).at(-1), attr="floorpWorkspaceId";
        const saved=first.getAttribute(attr), next=uuid();
        const before=JSON.stringify(snapshot());
        let armed=false, reason;
        try {
          const session=await enter(a,"qa-visibility-a",control,1,tab=>{
            if (armed && tab===last) {
              armed=false;
              first.setAttribute(attr,next);
            }
            return lookup(tab);
          });
          const previous=session.observe();
          armed=true;
          try { session.observe(); } catch(error) { reason=error.message; }
          check(first!==last && !armed && reason==="RESYNC_REQUIRED" && session.current,
            "reject mixed membership before publishing the cursor, "+reason);
          let stale;
          try { session.changes(previous.cursor); } catch(error) { stale=error.message; }
          const current=session.observe();
          check(stale==="RESYNC_REQUIRED" && current.tabs[0].membership===next &&
            current.tabs[0].persistentId===lookup(first) &&
            current.tabs.filter(row=>row.selected).length===1 &&
            !session.changes(current.cursor).length && other.current && !other.changes(otherView.cursor).length,
            "fresh observation sees the new membership and preserves the other window");
        } finally {
          control.abort();
          if (saved===null) first.removeAttribute(attr);
          else first.setAttribute(attr,saved);
        }
        check(JSON.stringify(snapshot())===before,"mixed read preserved both sessions");
      }
      // UV-04. Complete a synthetic lazy restore during a real identity
      // lookup. A nested reader must not reset the interrupted baseline.
      {
        const control = new a.AbortController();
        let armed = true, nested, outer;
        try {
          const observing = await enter(a,"qa-visibility-a",control,1,tab=>{
            if (armed && tab===target) {
              armed=false;
              a.dispatchEvent(new a.Event("SSWindowStateBusy"));
              a.dispatchEvent(new a.Event("SSWindowStateReady"));
              try { observing.observe(); } catch(e) { nested=e.message; }
            }
            return lookup(tab);
          });
          const before = JSON.stringify(snapshot());
          try { observing.observe(); } catch(e) { outer=e.message; }
          check(!armed && nested==="BUSY" && outer==="RESYNC_REQUIRED",
            "nested snapshot refused and interrupted observation discarded, nested="+nested+" outer="+outer);
          const fresh = observing.observe();
          check(observing.current && fresh.tabs.length===tabs(a).length &&
            fresh.tabs.every((row,i)=>row.persistentId===lookup(tabs(a)[i])) &&
            observing.changes(fresh.cursor).length===0 && JSON.stringify(snapshot())===before &&
            other.current && other.changes(otherView.cursor).length===0,
            "fresh snapshot after lazy restore retains both windows and the other cursor");
        } finally { control.abort(); }
      }
      // UV-04/05. The tab list may still be identical after a lazy
      // restore or a second snapshot taken during the preflight pass.
      for (const interrupt of ["restore","observe"]) {
        const control = new a.AbortController();
        const before = JSON.stringify(snapshot());
        let armed = false, replacement, hides = 0;
        const hidden = () => { hides++; };
        target.addEventListener("TabHide",hidden);
        try {
          const session = await enter(a,"qa-visibility-a",control,1,tab=>{
            const id = lookup(tab);
            if (armed && tab===target) {
              armed = false;
              if (interrupt==="restore") {
                a.dispatchEvent(new a.Event("SSWindowStateBusy"));
                a.dispatchEvent(new a.Event("SSWindowStateReady"));
              } else replacement = session.observe();
            }
            return id;
          });
          const view = session.observe();
          const index = tabs(a).indexOf(target);
          armed = true;
          let reason;
          try { session.apply(view.cursor,[view.tabs[index].ref]); }
          catch(e) { reason=e.message; }
          check(!armed && reason==="RESYNC_REQUIRED" && !hides && session.current &&
            !target.hidden && JSON.stringify(snapshot())===before,
            interrupt+" during preflight invalidates cursor before TabHide, reason="+reason+" hides="+hides);
          const fresh = replacement ?? session.observe();
          check(fresh.cursor!==view.cursor && fresh.tabs[index].persistentId===lookup(target) &&
            session.changes(fresh.cursor).length===0 && other.current && other.changes(otherView.cursor).length===0,
            interrupt+" retains fresh observation and peer window");
          session.apply(fresh.cursor,[fresh.tabs[index].ref]);
          check(target.hidden && hides===1,interrupt+" fresh cursor authorizes one hide");
        } finally {
          control.abort();
          target.removeEventListener("TabHide",hidden);
        }
        check(!target.hidden && JSON.stringify(snapshot())===before,
          interrupt+" cleanup restores both windows");
      }
      // UV-05. The eligibility callback itself can deliver a stop request.
      {
        const control = new a.AbortController();
        const before = JSON.stringify(snapshot());
        let armed = false;
        try {
          const session = await openTabSession(a,
            {featureId:"qa-visibility-a",epoch:uuid(),generation:1},{
              eligible() {
                if (armed) {
                  armed = false;
                  control.abort();
                }
                return !PrivateBrowsingUtils.isWindowPrivate(a);
              },
              uuid,signal:control.signal,now:()=>a.performance.now(),lookup,
            });
          const view = session.observe();
          const row = view.tabs[tabs(a).indexOf(target)];
          session.apply(view.cursor,[row.ref]);
          check(session.current && target.hidden,"visibility held before the admission callback");
          armed = true;
          const current = session.current;
          check(!armed && control.signal.aborted && !current && !target.hidden,
            "a stop inside the authority check reveals the tab before reporting the generation retired");
          check(other.current && !other.changes(otherView.cursor).length && JSON.stringify(snapshot())===before,
            "the interrupted authority check keeps the other window and both sessions intact");
        } finally { control.abort(); }
      }
      // UV-05. Revoke inside the final identity read, after the topology
      // pass and before the old generation can issue a native hide.
      {
        const abort = new a.AbortController();
        const next = new a.AbortController();
        const original = all();
        const state = ()=>JSON.stringify([snapshot(),all().map(t=>{
          const s = JSON.parse(ss.getTabState(t));
          return [s.entries.map(entry=>entry.url),s.index || s.entries.length];
        })]);
        const initial = state();
        const unchanged = ()=>state()===initial && all().every((t,i)=>t===original[i] && !t.hidden) &&
          other.current && other.changes(otherView.cursor).length===0;
        let armed = false, reads = 0, hides = 0;
        const onHide = ()=>{ hides++; };
        target.addEventListener("TabHide",onHide);
        try {
          const old = await enter(a,"qa-visibility-a",abort,1,tab=>{
            const id = lookup(tab);
            if (armed && tab===target && ++reads===2) abort.abort();
            return id;
          });
          const view = old.observe();
          const index = tabs(a).indexOf(target);
          const row = view.tabs[index];
          check(old.current && row.persistentId && row.persistentId===lookup(target) &&
            row.mutable && row.membership===nonce && !row.selected && !row.hidden,
            "late revocation starts with the current hideable tab");
          const replay = ()=>{
            try { old.apply(view.cursor,[row.ref]); } catch(e) { return e.message; }
          };
          armed = true;
          const reason = replay();
          armed = false;
          check(reads===2 && abort.signal.aborted && !old.current && reason==="RETIRED",
            "second target identity read retires the applying generation");
          check(hides===0 && unchanged(),
            "retired generation emits no TabHide and preserves both windows, identities and histories");

          const successor = await enter(a,"qa-visibility-a",next,2);
          const fresh = successor.observe();
          const replacement = fresh.tabs[index];
          check(replacement.persistentId===row.persistentId && replacement.ref!==row.ref,
            "successor binds a fresh reference to the same tab");
          successor.apply(fresh.cursor,[replacement.ref]);
          check(hides===1 && target.hidden, "only the successor can hide the tab");
          check(replay()==="RETIRED" && successor.current && target.hidden,
            "a late request from the retired generation leaves the successor intact");
          next.abort();
          check(!successor.current && hides===1 && unchanged(),
            "successor releases the tab with both histories and the other window stream intact");
        } finally {
          abort.abort();
          next.abort();
          target.removeEventListener("TabHide",onHide);
        }
        // UV-03/05/16. Attribute and SessionStore changes need not emit a
        // tab event. Keep the epoch live until the final target lookup.
        for (const change of ["membership before hide","membership before show","foreign hide"]) {
          const hide = change==="membership before hide";
          const foreign = change==="foreign hide";
          const membership = foreign ? nonce : uuid();
          const owner = new a.AbortController();
          const selected = a.gBrowser.selectedTab;
          let armed = false, reads = 0, writes = 0;
          const count = ()=>{ writes++; };
          if (!hide) a.gBrowser.hideTab(target);
          target.addEventListener("TabHide",count);
          target.addEventListener("TabShow",count);
          try {
            const session = await enter(a,"qa-visibility-a",owner,3,tab=>{
              const id = lookup(tab);
              if (armed && tab===target && ++reads===2) {
                if (foreign) ss.setCustomTabValue(target,"hiddenBy",nonce);
                else target.setAttribute("floorpWorkspaceId",membership);
              }
              return id;
            });
            const view = session.observe();
            const row = view.tabs[tabs(a).indexOf(target)];
            check(session.current && row.mutable && row.hidden===!hide && row.membership===nonce &&
              !row.selected && row.persistentId===lookup(target),change+" starts on the original tab");
            let reason;
            armed = true;
            try { session.apply(view.cursor,hide?[row.ref]:[],hide?[]:[row.ref]); }
            catch(e) { reason=e.message; }
            check(reason==="STALE" && writes===0 && reads===2 && !session.current &&
              target.hidden===!hide && target.getAttribute("floorpWorkspaceId")===membership &&
              ss.getCustomTabValue(target,"hiddenBy")===(foreign?nonce:""),
              change+" rejects the old action before any visibility event, reason="+reason+" writes="+writes);
            check(a.gBrowser.selectedTab===selected && state()===initial && other.current &&
              other.changes(otherView.cursor).length===0,change+" retains selection, histories and peer cursor");
          } finally {
            owner.abort();
            target.removeEventListener("TabHide",count);
            target.removeEventListener("TabShow",count);
            if (foreign && ss.getCustomTabValue(target,"hiddenBy")===nonce) {
              ss.deleteCustomTabValue(target,"hiddenBy");
            }
            target.setAttribute("floorpWorkspaceId",nonce);
            if (target.hidden && !ss.getCustomTabValue(target,"hiddenBy")) a.gBrowser.showTab(target);
          }
          check(unchanged(),change+" restores the fixture for the next epoch");
        }
      }

      let interruption;
      function conflictNotice(expected, label) {
        recovery();
        const notice = a.document.getElementById("floorp-feature-recovery-visibility-conflict");
        check(expected ? notice?.disabled && !notice.getAttribute("label").includes("qa-visibility") :
          !notice,label+" conflict in the affected window");
        if (expected) {
          const text=notice.getAttribute("label");
          check(!!text && (!interruption || interruption===text),label+" stable notice for a revoked assignment");
          interruption=text;
        }
        recovery(b);
        check(!b.document.getElementById("floorp-feature-recovery-visibility-conflict"),
          label+" no conflict in the other window");
      }
      for (const order of [["a","b"],["b","a"]]) {
        const owners = order.map(role=>"qa-visibility-"+role);
        const requests = new a.AbortController();
        const admissions = await Promise.allSettled(owners.map(id=>enter(a,id,requests)));
        let conflicts = 0;
        for (const outcome of admissions) {
          try {
            if (outcome.status==="rejected") throw outcome.reason;
            outcome.value.observe();
          } catch (e) {
            if (e.message==="RESOURCE_CONFLICT") conflicts++;
            else throw e;
          }
        }
        check(conflicts===2 && !target.hidden, order.join("-")+" simultaneous claimants have no winner");
        conflictNotice(true,order.join("-")+" rejected claimant already closed");
        requests.abort();
        conflictNotice(false,order.join("-")+" both claimants gone");

        const pending = new a.AbortController();
        try {
          // The menu observed an orphaned hidden tab, then a new generation
          // adopted the *same* hidden tab without changing membership or URL.
          a.gBrowser.hideTab(target);
          const stale = recovery();
          check(!stale.disabled,order[0]+" Core can recover an unowned hidden tab");
          const adopter = await enter(a,owners[0],pending);
          const adopted = adopter.observe();
          const row = adopted.tabs.find(row=>row.persistentId===lookup(target));
          check(row.hidden && row.mutable,order[0]+" newly admitted session observes the hidden tab");
          adopter.apply(adopted.cursor,[row.ref]);
          stale.doCommand();
          check(target.hidden && adopter.current,order[0]+" stale Core command cannot reveal a newly owned tab");
          check(recovery().disabled,order[0]+" current menu respects live visibility ownership");
          adopter.close();
          check(!target.hidden, order[0]+" sole owner releases its adopted tab");

          const first = await enter(a,owners[0],pending);
          const snapshot = first.observe();
          const ref = snapshot.tabs.find(row=>row.persistentId===lookup(target)).ref;
          first.apply(snapshot.cursor,[ref]);
          check(target.hidden,order[0]+" sole candidate can hide an ordinary tab");
          let reason;
          try { await enter(a,owners[1],pending); } catch(e) { reason=e.message; }
          check(reason==="RESOURCE_CONFLICT" && !first.current && !target.hidden,
            order.join("-")+" late conflict revokes the old override without granting a new one");
          conflictNotice(true,order.join("-")+" late contender already gone");
          check(other.current && other.changes(otherView.cursor).length===0,
            order.join("-")+" other window retains its own lease and event stream");
        } finally { pending.abort(); }
        conflictNotice(false,order.join("-")+" interrupted claimant closed");
      }

      // UV-16, predeclared candidates. Exercise the real Workspaces adapter
      // against one synthetic claimant after the dynamic cases above.
      const {configureTabVisibilityForTests: configure} = ChromeUtils.importESModule(
        base+"feature-host/TabSession.sys.mjs");
      const {admitWorkspaceTabs} = ChromeUtils.importESModule(
        base+"feature-host/WorkspaceTabSession.sys.mjs");
      const prefs = Services.prefs;
      const previous = ["nora.dev.workspace_tab_session", "floorp.workspaces.enabled"]
        .map(key=>[key, prefs.prefHasUserValue(key) ? prefs.getBoolPref(key) : null]);
      const before = JSON.stringify(snapshot());
      let revision = 0;
      try {
        for (const [key] of previous) prefs.setBoolPref(key,true);
        // A nested Core choice while collecting candidates supersedes this
        // declaration. The older read must not choose its own winner.
        let staleAssignment, reads = 0;
        const resolving = ["qa-visibility-b"];
        Object.defineProperty(resolving,0,{get() {
          if (++reads===1) revision=configure(a,["workspaces","qa-visibility-b"],"workspaces",revision);
          return "qa-visibility-b";
        }});
        try { configure(a,resolving,null,revision); } catch(error) { staleAssignment=error.message; }
        check(staleAssignment==="STALE" && revision===1 && reads===1 && other.current && !target.hidden,
          "nested Workspaces assignment rejects the obsolete choice without a second read");
        const selectedControl = new a.AbortController();
        try {
          const session=await admitWorkspaceTabs(a,selectedControl.signal);
          const view=session.observe();
          session.apply(view.cursor,[view.tabs.find(row=>row.membership===nonce).ref]);
          check(session.current && target.hidden && recovery().disabled &&
            other.current && other.changes(otherView.cursor).length===0,
            "only the intervening choice owns visibility while the neighboring stream stays unchanged");
        } finally { selectedControl.abort(); }
        check(!target.hidden && JSON.stringify(snapshot())===before,"nested choice releases without losing work");
        // Deliver a change in native exclusions while Core is reading the
        // last ownership marker. Keep the real SessionStore read and tab.
        {
          const control = new a.AbortController();
          const descriptor = Object.getOwnPropertyDescriptor(a,"SessionStore");
          const attr = "floorp-disablehistory";
          const events = [];
          const nativeShow = a.gBrowser.showTab;
          const shown = () => events.push("show");
          check(!target.hasAttribute(attr) && !target.hidden,"ordinary tab before late exclusion");
          try {
            const admitted = await admitWorkspaceTabs(a,control.signal);
            const view = admitted.observe();
            admitted.apply(view.cursor,[view.tabs[tabs(a).indexOf(target)].ref]);
            check(target.hidden && admitted.current,"late exclusion starts with a managed hide");
            target.addEventListener("TabShow",shown);
            const store = Object.create(ss, {
              getCustomTabValue: {value(tab,key) {
                const value = ss.getCustomTabValue(tab,key);
                if (tab===target && key==="hiddenBy" && !target.hasAttribute(attr)) {
                  events.push("changed");
                  target.setAttribute(attr,"true");
                }
                return value;
              }},
            });
            Object.defineProperty(a,"SessionStore",{value:store, configurable:true});
            a.gBrowser.showTab = function(tab,...args) {
              if (tab===target) events.push("attempt");
              return nativeShow.call(this,tab,...args);
            };
            admitted.close();
            check(!admitted.current && target.hidden && events.join(",")==="changed",
              "cleanup cannot reveal a newly excluded tab after reading its owner");
          } finally {
            a.gBrowser.showTab = nativeShow;
            if (descriptor) Object.defineProperty(a,"SessionStore",descriptor);
            else delete a.SessionStore;
            target.removeEventListener("TabShow",shown);
            target.removeAttribute(attr);
            control.abort();
            if (target.hidden && !ss.getCustomTabValue(target,"hiddenBy")) {
              a.gBrowser.showTab(target,{floorpSingleTab:true});
            }
          }
          check(a.SessionStore===ss && !target.hidden && other.current &&
            !other.changes(otherView.cursor).length && JSON.stringify(snapshot())===before &&
            all().every(tab=>recorded(tab)===samePage),"late exclusion preserves histories and both windows");
        }
        // A native show that returns without revealing the tab must not
        // discard the previous hide before Core cleans up the failed owner.
        const failedControl = new a.AbortController();
        const originalShow = a.gBrowser.showTab;
        const selectedBefore = a.gBrowser.selectedTab;
        try {
          const failed = await admitWorkspaceTabs(a,failedControl.signal);
          const view = failed.observe();
          failed.apply(view.cursor,[view.tabs.find(row=>row.membership===nonce).ref]);
          const hidden = failed.observe();
          const row = hidden.tabs.find(row=>row.membership===nonce);
          check(row.hiddenByOwner && target.hidden,"real Workspaces hide before interrupted show");
          let calls = 0, reason;
          a.gBrowser.showTab = function(tab,...args) {
            if (tab===target && ++calls===1) return;
            return originalShow.call(this,tab,...args);
          };
          try { failed.apply(hidden.cursor,[],[row.ref]); } catch(error) { reason=error.message; }
          check(reason==="STALE" && !failed.current && calls===2 && !target.hidden &&
            a.gBrowser.selectedTab===selectedBefore && target.getAttribute("floorpWorkspaceId")===nonce,
            "Core retires the failed show and reveals the original tab without a Feature close");
          check(other.current && other.changes(otherView.cursor).length===0 &&
            all().every(tab=>recorded(tab)===samePage) && JSON.stringify(snapshot())===before,
            "failed show preserves both histories and the peer lease");
        } finally {
          a.gBrowser.showTab = originalShow;
          failedControl.abort();
        }
        for (const candidates of [["workspaces","qa-visibility-b"],["qa-visibility-b","workspaces"]]) {
          const [next,chosen] = candidates;
          const order = candidates.join(" then ");
          const requests = new a.AbortController();
          const request = id=>id==="workspaces"
            ? admitWorkspaceTabs(a,requests.signal) : enter(a,id,requests);
          const deny = async (id,phase)=>{
            const reason = await request(id).then(session=>{
              session.close();
              return null;
            },error=>error.message);
            check(reason==="RESOURCE_CONFLICT",order+" "+phase+" rejects "+id);
            recovery();
            const reserved=a.document.getElementById("floorp-feature-recovery-visibility-reserved");
            const label=reserved?.getAttribute("label");
            check(phase==="without preference" ? !reserved : reserved?.disabled && label &&
              !label.includes("qa-visibility") && !label.includes(nonce) &&
              !a.document.getElementById("floorp-feature-recovery-visibility-conflict"),
              order+" "+phase+" distinguishes a reserved slot from no assignment");
            recovery(b);
            check(!b.document.getElementById("floorp-feature-recovery-visibility-reserved"),
              order+" "+phase+" denial stays local");
          };
          const select = id=>{
            const updated = configure(a,candidates,id,revision);
            check(updated===revision+1,order+" revision "+updated+" selects "+(id ?? "neither"));
            revision = updated;
            recovery();
            check(!a.document.getElementById("floorp-feature-recovery-visibility-reserved"),
              order+" fresh decision clears previous denial");
            const notice = a.document.getElementById("floorp-feature-recovery-visibility-conflict");
            check(id===null ? notice?.disabled && !notice.getAttribute("label").includes("qa-visibility")
              : !notice,order+" local conflict notice matches the current assignment");
            if (id===null) check(interruption && notice.getAttribute("label") &&
              notice.getAttribute("label")!==interruption,order+" distinguishes no assignment from an interrupted owner");
            recovery(b);
            check(!b.document.getElementById("floorp-feature-recovery-visibility-conflict"),
              "other window has no conflict notice");
          };
          const hide = session=>{
            const view = session.observe();
            const rows = view.tabs.filter(row=>row.membership===nonce);
            check(session.current && rows.length===1 && rows[0].mutable && !rows[0].hidden,
              order+" selected owner observes the ordinary tab");
            const ref = rows[0].ref;
            session.apply(view.cursor,[ref]);
            check(target.hidden,order+" selected owner hides the tab");
            check(recovery().disabled,order+" selected owner is protected in the Core menu");
            return ()=>session.apply(view.cursor,[ref]);
          };
          try {
            select(null);
            for (const id of candidates) await deny(id,"without preference");
            check(!target.hidden,order+" no implicit winner");

            select(chosen);
            await deny(next,"before selected owner starts");
            const first = await request(chosen);
            const replay = hide(first);
            await deny(next,"while selected owner is active");
            let stale;
            try { configure(a,candidates,next,revision-1); } catch(e) { stale=e.message; }
            check(stale==="STALE" && first.current && target.hidden,
              order+" stale assignment cannot disturb the selected owner");

            select(next);
            check(!first.current && !target.hidden,order+" reassignment immediately reveals the tab");
            let retired;
            try { replay(); } catch(e) { retired=e.message; }
            check(!first.current && retired==="RETIRED" && !target.hidden,
              order+" reassignment fences the old request");
            let second;
            if (next==="workspaces") {
              const [owner,duplicate] = await Promise.allSettled([request(next), request(next)]);
              check(owner.status==="fulfilled" && owner.value.current &&
                duplicate.status==="rejected" && duplicate.reason.message==="Workspaces already admitted" &&
                other.current && other.changes(otherView.cursor).length===0 && !target.hidden,
                "duplicate Workspaces startup preserves the first owner and adjacent window, "+
                owner.status+"/"+duplicate.status);
              second = owner.value;
            } else second = await request(next);
            hide(second);
            if (next==="workspaces") {
              const reason = await request(next).then(()=>null,error=>error.message);
              check(reason==="Workspaces already admitted" && second.current && target.hidden,
                "duplicate active Workspaces startup cannot displace a live hide");
            }
            first.close();
            check(second.current && target.hidden,order+" delayed close leaves new owner intact");
            second.close();
            check(!second.current && !target.hidden,order+" closing the selected owner reveals the tab");
            await deny(chosen,"after selected owner closes");
            check(!second.current && !target.hidden,order+" no automatic transfer on close");

            // UV-26. Only change the runtime pref in this owned test profile.
            if (next==="workspaces") {
              const modeKey = "nora.startup.mode";
              const mode = prefs.getStringPref(modeKey);
              check(mode==="test" && prefs.prefHasUserValue(modeKey),"owned test startup mode");
              const old = await request(next);
              const replayOld = hide(old);
              try {
                prefs.setStringPref(modeKey,"production");
                check(!target.hidden && !old.current,"production mode immediately releases Workspaces effects");
                const reason = await request(next).then(session=>{
                  session.close();
                  return null;
                },error=>error.message);
                check(reason==="Workspaces tab session unavailable","production mode denies new admission");
              } finally {
                prefs.setStringPref(modeKey,mode);
              }
              const fresh = await request(next);
              let reason;
              try { replayOld(); } catch(e) { reason=e.message; }
              old.close();
              check(reason==="RETIRED" && !old.current && fresh.current && !target.hidden,
                "returning to test mode requires fresh authority and keeps old requests retired");
              fresh.close();
            }
            check(other.current && other.changes(otherView.cursor).length===0 &&
              JSON.stringify(snapshot())===before,order+" other lease, stream and tab identities unchanged");
          } finally { requests.abort(); }
        }
        const selected = a.gBrowser.selectedTab;
        const id = "qa-visibility-a";
        configure(a,[id],id,revision);
        // A native TabShow can synchronously hand the tab to another
        // owner. A successful reveal must not close the entire registry.
        const sibling = tabs(a).find(t=>t!==target && t!==selected && !t.hidden && !t.pinned &&
          !t.hasAttribute("floorpWorkspaceId"));
        check(!!sibling,"ordinary sibling for the successor visibility lease");
        for (const phase of ["close","restore pause"]) {
          const controller = new a.AbortController();
          const external = nonce+"@example.invalid";
          const claimed = ()=>target.hidden && ss.getCustomTabValue(target,"hiddenBy")===external;
          let shows = 0, trusted = false;
          const reclaim = event=>{
            shows++;
            trusted = event.isTrusted && event.target===target && !target.hidden;
            a.gBrowser.hideTab(target,external);
          };
          try {
            const old = await enter(a,id,controller);
            const view = old.observe();
            old.apply(view.cursor,[view.tabs[tabs(a).indexOf(target)].ref]);
            check(old.current && target.hidden && !ss.getCustomTabValue(target,"hiddenBy"),
              phase+" starts with an owned hide");
            target.addEventListener("TabShow",reclaim,{once:true});
            let error;
            if (phase==="restore pause") {
              a.dispatchEvent(new a.Event("SSWindowStateBusy"));
              a.dispatchEvent(new a.Event("SSWindowStateReady"));
              check(old.current,phase+" keeps the restored session usable after transfer");
            }
            try { old.close(); } catch { error=true; }
            check(shows===1 && trusted && claimed(),phase+" trusted reveal transfers only the target");
            check(!error && !old.current && recovery().disabled &&
              !a.document.getElementById("floorp-feature-recovery-visibility-cleanup"),
              phase+" confirmed handoff does not report failed cleanup");
            sibling.setAttribute("floorpWorkspaceId",nonce);
            const next = await enter(a,id,controller,2);
            const fresh = next.observe();
            const foreign = fresh.tabs[tabs(a).indexOf(target)];
            check(!foreign.mutable && !foreign.hiddenByOwner,phase+" successor has no claim on the external hide");
            next.apply(fresh.cursor,[fresh.tabs[tabs(a).indexOf(sibling)].ref]);
            check(sibling.hidden && claimed(),phase+" successor controls the unrelated tab");
            next.close();
            check(!sibling.hidden && claimed() && a.gBrowser.selectedTab===selected &&
              other.current && other.changes(otherView.cursor).length===0 && JSON.stringify(snapshot())===before,
              phase+" preserves the new owner, both selections and peer stream");
          } finally {
            controller.abort();
            target.removeEventListener("TabShow",reclaim);
            sibling.removeAttribute("floorpWorkspaceId");
            if (claimed()) {
              ss.deleteCustomTabValue(target,"hiddenBy");
              a.gBrowser.showTab(target,{floorpSingleTab:true});
            }
          }
        }
        // A failed reveal on a restore pause must not look like an ordinary
        // release. Keep the tab reachable from Core but fence all successors.
        const owner = await enter(a,id,control);
        const view = owner.observe();
        owner.apply(view.cursor,[view.tabs.find(row=>row.membership===nonce).ref]);
        check(owner.current && target.hidden,"restore fault starts with an owned hidden tab");
        const show = a.gBrowser.showTab;
        let attempted = 0;
        try {
          a.gBrowser.showTab = function(tab,...args) {
            if (tab!==target) return show.call(this,tab,...args);
            attempted++;
            throw new Error(nonce);
          };
          a.dispatchEvent(new a.Event("SSWindowStateBusy"));
          a.dispatchEvent(new a.Event("SSWindowStateReady"));
        } finally { a.gBrowser.showTab = show; }
        check(attempted===1 && !owner.current && target.hidden,
          "failed native reveal retires the owner without retrying during restore");
        const recover = recovery();
        const notice = "floorp-feature-recovery-visibility-cleanup";
        const reason = a.document.getElementById(notice);
        check(reason?.disabled && reason.getAttribute("label") &&
          !reason.getAttribute("label").includes(nonce) &&
          !a.document.getElementById("floorp-feature-recovery-visibility-conflict"),
          "Core distinguishes failed cleanup from a conflict without exception text");
        recovery(b);
        check(!b.document.getElementById(notice) && other.current,
          "failed cleanup is local to the affected document");
        const denied = await enter(a,id,control).then(session=>{
          session.close();
          return null;
        }, error=>error.message);
        check(denied==="visibility unavailable" && !recover.disabled,
          "no new owner may take over an unreconciled document");
        recover.doCommand();
        check(!target.hidden && a.gBrowser.selectedTab===selected &&
          JSON.stringify(snapshot())===before,"Core can still reveal the tab without a new lease");
      } finally {
        for (const [key,value] of previous) {
          if (value===null) prefs.clearUserPref(key);
          else prefs.setBoolPref(key,value);
        }
      }
    } finally {
      target.removeAttribute("floorpWorkspaceId");
      control.abort();
    }
  }
  const stable = JSON.stringify(snapshot());
  reconcile([...normal].reverse());
  check(JSON.stringify(snapshot()) === stable, "later window enumeration does not reshuffle IDs");
  if (boot === "conflicts") {
    // UV-16. Two Core adapters can initially each see only their own
    // declaration. Neither partial plan is a user choice. Reverse their
    // admission order in the other restored document.
    const {admitWorkspaceTabs}=ChromeUtils.importESModule(base+"feature-host/WorkspaceTabSession.sys.mjs");
    const {configureTabVisibilityForTests:configure}=ChromeUtils.importESModule(base+"feature-host/TabSession.sys.mjs");
    const prefs=Services.prefs;
    const saved=["nora.dev.workspace_tab_session","floorp.workspaces.enabled"]
      .map(k=>[k,prefs.prefHasUserValue(k)?prefs.getBoolPref(k):null]);
    const controls=normal.map(w=>new w.AbortController());
    const targets=normal.map(w=>tabs(w).find(t=>!t.selected&&!t.hidden&&!t.pinned));
    const uuid=()=>Services.uuid.generateUUID().toString();
    const ids=["workspaces","qa-visibility-b"];
    const admission=(w,i,id)=>id==="workspaces"?admitWorkspaceTabs(w,controls[i].signal):openTabSession(w,
      {featureId:id,epoch:uuid(),generation:1},{
        eligible:()=>!PrivateBrowsingUtils.isWindowPrivate(w),uuid,signal:controls[i].signal,
        now:()=>w.performance.now(),lookup,initialVisibilityCandidates:[id],
      });
    const conflict=w=>{
      const popup=w.document.getElementById("floorp-feature-recovery").querySelector("menupopup");
      popup.dispatchEvent(new w.Event("popupshowing",{bubbles:true}));
      return w.document.getElementById("floorp-feature-recovery-visibility-conflict");
    };
    check(targets.every(t=>t && !t.hasAttribute("floorpWorkspaceId")),"restored ordinary targets before independent declarations");
    try{
      for(const [k] of saved)prefs.setBoolPref(k,true);
      for(const t of targets)t.setAttribute("floorpWorkspaceId",nonce);
      const both=await Promise.all(normal.map((w,i)=>Promise.allSettled(
        (i?[...ids].reverse():ids).map(id=>admission(w,i,id)))));
      const results=both.flat().map(row=>row.status==="fulfilled"?"admitted":row.reason.message);
      check(results.length===4 && results.every(x=>x==="RESOURCE_CONFLICT"),
        "independent declarations in both orders have no implicit winner: "+results.join());
      const warnings=normal.map(conflict);
      check(warnings.every(row=>row?.disabled && row.getAttribute("label") &&
        row.getAttribute("label")===warnings[0].getAttribute("label") &&
        !row.getAttribute("label").includes(ids[1])) && targets.every(t=>!t.hidden),
        "each restored window identifies the unassigned resource before any change");
      for(const [i,w] of normal.entries()){
        const chosen=ids[i], denied=ids[1-i];
        check(configure(w,ids,chosen,2)===3 && !conflict(w),
          chosen+" explicit assignment supersedes only the automatic conflict");
        const session=await admission(w,i,chosen);
        const v=session.observe(), row=v.tabs.find(r=>r.membership===nonce);
        check(session.current && row?.mutable,chosen+" has a single verified target");
        session.apply(v.cursor,[row.ref]);
        const no=await admission(w,i,denied).then(()=>null,e=>e.message);
        check(no==="RESOURCE_CONFLICT" && session.current && targets[i].hidden &&
          !targets[1-i].hidden && !conflict(w) && (i || conflict(normal[1])),
          chosen+" later partial declaration cannot overrule the explicit choice or change another window");
        session.close();
        check(!targets[i].hidden && !session.current && JSON.stringify(snapshot())===stable &&
          all().every(t=>recorded(t)===samePage) && targets.every(t=>t.getAttribute("floorpWorkspaceId")===nonce),
          chosen+" cleanup restores reachability and preserves both sessions");
        // UV-04/05. This object is a Core input, not a Feature handle.
        // Reusing it for the next admission must not change an earlier
        // request, its authority or the origin of subsequent events.
        const plan={featureId:denied,epoch:uuid(),generation:1};
        const ask=()=>openTabSession(w,plan,{eligible:()=>!PrivateBrowsingUtils.isWindowPrivate(w),
          uuid,signal:controls[i].signal,now:()=>w.performance.now(),lookup});
        const deniedPending=ask();
        plan.featureId=chosen;
        const wrong=await deniedPending.then(s=>{s.close();return "admitted";},e=>e.message);
        check(wrong==="RESOURCE_CONFLICT" && !targets[i].hidden &&
          JSON.stringify(snapshot())===stable,chosen+" Ready cannot transfer the original request: "+wrong);
        plan.epoch=uuid();
        plan.generation++;
        const allowed=await ask();
        try{
          const start=allowed.observe(), item=start.tabs.find(r=>r.membership===nonce);
          plan.featureId=denied;
          plan.epoch=uuid();
          plan.generation++;
          allowed.apply(start.cursor,[item.ref]);
          const changes=allowed.changes(start.cursor);
          check(allowed.current && changes.length===1 && changes[0].event==="TabHide" &&
            changes[0].origin===chosen && changes[0].revision===start.revision+1 && targets[i].hidden,
            chosen+" current admission preserves its original event origin");
        }finally{allowed.close();}
        check(!targets[i].hidden && !conflict(w) && JSON.stringify(snapshot())===stable &&
          targets.every(t=>t.getAttribute("floorpWorkspaceId")===nonce) &&
          all().every(t=>recorded(t)===samePage),chosen+" reusing a Core input leaves both sessions intact");
      }
    }finally{
      for(const c of controls)c.abort();
      for(const t of targets)t.removeAttribute("floorpWorkspaceId");
      for(const [k,v] of saved)if(v===null)prefs.clearUserPref(k);else prefs.setBoolPref(k,v);
    }
  }
  if (boot === "roundtrip") {
    // UV-03/04/05. Two restored windows, the same workspace and matching
    // generation numbers. Retire one synchronously inside the other's
    // native TabHide and swap the roles, keeping the live stream intact.
    const {admitWorkspaceTabs} = ChromeUtils.importESModule(
      base+"feature-host/WorkspaceTabSession.sys.mjs");
    const prefs = Services.prefs;
    const saved = ["nora.dev.workspace_tab_session","floorp.workspaces.enabled"]
      .map(key=>[key,prefs.prefHasUserValue(key)?prefs.getBoolPref(key):null]);
    const targets = normal.map(w=>tabs(w).find(t=>!t.selected && !t.hidden && !t.pinned));
    check(targets.every(t=>t && !t.hasAttribute("floorpWorkspaceId")),
      "two unclaimed restored workspace targets");
    const sameSession = ()=>JSON.stringify(snapshot())===stable && all().every(t=>recorded(t)===samePage);
    const refusal = run=>{try {run();}catch(e){return e.message;}};
    try {
      for (const [key] of saved) prefs.setBoolPref(key,true);
      for (const t of targets) t.setAttribute("floorpWorkspaceId",nonce);
      for(const [from,to] of [[0,1],[1,0]]) {
        const title = rank(normal[from])+" retired during "+rank(normal[to])+" TabHide";
        const signals = normal.map(w=>new w.AbortController());
        let nested=0;
        const stop = ()=>{nested++;signals[from].abort();};
        try {
          const sessions = await Promise.all(normal.map((w,i)=>admitWorkspaceTabs(w,signals[i].signal)));
          const views = sessions.map(s=>s.observe());
          const refs = views.map(view=>view.tabs.find(row=>row.membership===nonce)?.ref);
          const left=sessions[from], right=sessions[to], cursor=views[to].cursor;
          check(refs.every(Boolean) && refs[0]!==refs[1] && views[0].epoch!==views[1].epoch &&
            refusal(()=>right.apply(views[from].cursor,[refs[to]]))==="RESYNC_REQUIRED" &&
            refusal(()=>right.apply(cursor,[refs[from]]))==="DENIED" &&
            right.changes(cursor).length===0 && targets.every(t=>!t.hidden) && sameSession(),
            title+" rejects the peer cursor and reference before mutation");
          left.apply(views[from].cursor,[refs[from]]);
          check(targets[from].hidden && right.changes(cursor).length===0,title+" first effect is local");
          targets[to].addEventListener("TabHide",stop,{once:true});
          right.apply(cursor,[refs[to]]);
          const events = right.changes(cursor);
          check(nested===1 && !left.current && right.current && !targets[from].hidden && targets[to].hidden &&
            events.length===1 && events[0].event==="TabHide" && sameSession(),
            title+" emits only the survivor's event and reveals only the retiring window");
          const next = right.observe();
          const owned = next.tabs.find(row=>row.membership===nonce);
          check(owned?.hiddenByOwner && refusal(()=>left.apply(next.cursor,[],[owned.ref]))==="RETIRED" &&
            targets[to].hidden && right.changes(next.cursor).length===0,title+" stale caller cannot reveal the peer");
          right.apply(next.cursor,[],[owned.ref]);
          check(targets.every(t=>!t.hidden && t.getAttribute("floorpWorkspaceId")===nonce) &&
            sameSession() && raw(tabs(b)[1])===unsupported,title+" survivor can release its own restored member");
        } finally {
          targets[to].removeEventListener("TabHide",stop);
          for(const signal of signals)signal.abort();
        }
      }
    } finally {
      for (const t of targets) t.removeAttribute("floorpWorkspaceId");
      for (const [key,value] of saved) {
        if (value===null) prefs.clearUserPref(key);
        else prefs.setBoolPref(key,value);
      }
    }
    // Inject copied values into two independent records for the next cold start.
    const retained = raw(tabs(a)[0]);
    ss.setCustomTabValue(tabs(a)[1], key, retained);
    ss.setCustomTabValue(tabs(b)[0], key, retained);
  }
  return { checks, runtime: Services.appinfo.version, next: snapshot() };
})().then(finish, error => finish({ checks, error: String(error) }));
`;

if (import.meta.main) {
  assertProcessRecoveryPlatform(Deno.build.os);
  const { args, assembly } = nativeQAArguments(Deno.args);
  assertEquals(args, []);
  const bundled = assembly === "bundled-test";
  const nonce = crypto.randomUUID();
  const dir = join(PROJECT_ROOT, "_dist", "feature-tabs-" + nonce);
  const profile = join(dir, "profile");
  const path = join(dir, "trace.json");
  const port = reservePort();
  let server = reservePort();
  while (server === port) server = reservePort();
  await Deno.mkdir(dir, { mode: 0o700 });
  await writePrivateProfile(profile, port, server, assembly);
  if (bundled) {
    const selected = JSON.stringify({ common: [], static: [] });
    await Deno.writeTextFile(
      join(profile, "user.js"),
      `user_pref("noraneko.features.enabled", ${JSON.stringify(selected)});\n`,
      { append: true },
    );
  }
  await Deno.writeTextFile(
    join(profile, "user.js"),
    `
user_pref("browser.startup.homepage", "about:blank");
user_pref("browser.startup.page", 3);
user_pref("browser.sessionstore.newTabOnRestore", false);
user_pref("browser.warnOnQuit", false);
user_pref("browser.tabs.warnOnClose", false);
`,
    { append: true },
  );
  const trace = await buildTrace(nonce, port, server);
  const buildID2 =
    (await Deno.readTextFile(join(PROJECT_ROOT, "_dist", "buildid2"))).trim();
  console.log(path);
  let expected: unknown;
  try {
    for (
      const [index, boot] of ["seed", "roundtrip", "conflicts", "repaired"]
        .entries()
    ) {
      const launch = await launchFeatureBrowser(
        trace,
        profile,
        port,
        index + 1,
        dir,
        trace.runtimeExpectedBuildId,
      );
      const pid = launch.root.pid;
      try {
        await launch.client.send("WebDriver:SetTimeouts", { script: 60000 });
        const { value } = await launch.client.sendWithTimeout(
          "WebDriver:ExecuteAsyncScript",
          {
            script: exercise,
            args: [{ boot, nonce, pid, profile, buildID2, expected, bundled }],
          },
          65000,
        );
        const { next, ...result } = value;
        trace.scenarios.push({
          boot,
          pid,
          buildID2,
          environment: Deno.build.target,
          ...(bundled ? { mode: "test", loader: "bundled" } : {}),
          ...result,
        });
        assert(!value.error, boot + " " + value.error);
        assertEquals(next.length, 2);
        expected = next;
        for (const id of value.checks) {
          trace.assertions.push({ id, detail: boot, passed: true });
        }
        await launch.client.executeScript(
          "Services.tm.dispatchToMainThread(() => Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit)); return true;",
        );
        launch.client.abort();
        assert(
          await settleWithin(launch.child.status, 30000),
          "orderly quit deadline",
        );
        assert((await launch.child.status).success, "orderly quit failed");
      } finally {
        await killBrowser(launch);
      }
      await recordTrace(path, trace);
    }
    console.log("Passed", trace.assertions.length, "checks");
  } catch (error) {
    trace.failure = String(error);
    throw error;
  } finally {
    await recordTrace(path, trace);
  }
}
