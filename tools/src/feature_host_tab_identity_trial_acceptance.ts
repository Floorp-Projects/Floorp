// SPDX-License-Identifier: MPL-2.0

// Linux dev or bundled test assembly. Only the browser's own startup may install the trial.
// Never import the identity module, request a scan or supply the copy to Core.
import { nativeQAArguments, runNativeQA } from "./feature_host_native_qa.ts";

const exercise = `
  const { TabStateFlusher } = ChromeUtils.importESModule(
    "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
  const setting = "nora.dev.tab_session_identity";
  const key = "floorp-core-tab-id";
  const qa = "floorp-qa-core-tab-id";
  const version = /^v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const page = "about:robots#trial-" + nonce;
  const principal = Services.scriptSecurityManager.getSystemPrincipal();
  const tabs = w => Array.from(w.gBrowser.tabs);
  const raw = tab => ss.getCustomTabValue(tab,key);
  const absent = (tab,name = key) =>
    !Object.hasOwn(ss.getInternalObjectState(tab) ?? {},name) &&
    ss.getCustomTabValue(tab,name) === "";
  const valid = tab => version.test(raw(tab));
  const label = tab => ss.getCustomTabValue(tab,nonce);
  const rank = win => ss.getCustomWindowValue(win,nonce);
  const recorded = tab => {
    const state = JSON.parse(ss.getTabState(tab));
    return state.entries[(state.index || state.entries.length)-1]?.url;
  };
  const add = (win,name) => {
    const tab = win.gBrowser.addTab(page,{triggeringPrincipal:principal,inBackground:true});
    ss.setCustomTabValue(tab,nonce,name);
    return tab;
  };
  const seedWindow = (win,name) => {
    ss.setCustomWindowValue(win,nonce,name);
    const tab = win.gBrowser.selectedTab;
    ss.setCustomTabValue(tab,nonce,name+"0");
    tab.linkedBrowser.loadURI(Services.io.newURI(page),{triggeringPrincipal:principal});
  };
  const flushed = async (win,items) => {
    await until(async () => {
      await TabStateFlusher.flushWindow(win);
      return items.every(t=>recorded(t)===page);
    }, "native session histories");
  };
  const enabled = JSON.parse(prefs.getStringPref("noraneko.features.enabled"));
  check(enabled.common.length===0 && enabled.static.length===0 &&
    !first.workspacesFuncs, "no legacy features selected");
  const expected = boot==="active" || boot==="restored" || boot==="series";
  check(prefs.prefHasUserValue(setting)===(boot!=="unset") &&
    prefs.getBoolPref(setting,false)===expected, "trial permission at startup: "+boot);
  const permit = value => {
    prefs.setBoolPref(setting,value);
    prefs.savePrefFile(null);
    check(prefs.prefHasUserValue(setting) && prefs.getBoolPref(setting)===value,
      value ? "explicit user opt-in" : "explicit user revocation");
  };

  if (boot==="unset") {
    seedWindow(first,"a");
    await flushed(first,tabs(first));
    check(tabs(first).length===1 && absent(first.gBrowser.selectedTab),
      "no startup assignment without opt-in");
    permit(true);
    add(first,"a1");
    await flushed(first,tabs(first));
    check(tabs(first).length===2 && tabs(first).every(t=>absent(t) && absent(t,qa)),
      "late opt-in waits for the next startup even on new tabs");
    return {checks,runtime:Services.appinfo.version};
  }

  const count = boot==="active" ? 1 : boot==="series" ? 3 : 2;
  await until(()=>windows().length===count && windows().every(w=>ready(w) && rank(w)),
    "expected session windows restored");
  const a = windows().find(w=>rank(w)==="a");
  check(a && !PrivateBrowsingUtils.isWindowPrivate(a), "original ordinary window");
  let b = windows().find(w=>rank(w)==="b");
  const all = () => [...tabs(a),...tabs(b)];
  const identities = items => items.every(valid) && new Set(items.map(raw)).size===items.length;
  const snapshot = () => JSON.stringify([a,b].map(w=>({
    selected:label(w.gBrowser.selectedTab),
    tabs:tabs(w).map(t=>[label(t),raw(t),recorded(t)])
  })));
  // A synthetic witness in the normal window, independent of the tab keys.
  // Never emit tab identifiers or histories to the QA trace.
  const save = () => ss.setCustomWindowValue(a,nonce+"-expected",snapshot());
  const third = w => JSON.stringify({
    selected:tabs(w).indexOf(w.gBrowser.selectedTab),
    tabs:tabs(w).map(t=>[label(t), raw(t), recorded(t)]),
  });

  if (boot==="series") {
    const c = windows().find(w=>rank(w)==="c");
    check(b && c && windows().every(w=>!PrivateBrowsingUtils.isWindowPrivate(w)) &&
      all().length===6 && snapshot()===ss.getCustomWindowValue(a,nonce+"-expected"),
      "immediate quit preserves the original six identities, histories, order and selection");
    check(ss.getClosedWindowCount()===0 && third(c)===ss.getCustomWindowValue(a,nonce+"-third") &&
      tabs(c).some(t=>label(t)==="reload-replacement" && recorded(t)===page) &&
      identities([...all(),...tabs(c)]),
      "Gecko restores the whole closing series including the identified replacement in order");
    const tabsBefore = third(c);
    const control = add(c,"after-series");
    await flushed(c,[control]);
    await until(()=>valid(control),"assignment resumes on the restored third document");
    check(identities([...all(),...tabs(c)]) &&
      snapshot()===ss.getCustomWindowValue(a,nonce+"-expected"),
      "restored third window assigns a distinct ID without changing either peer");
    c.gBrowser.removeTab(control,{animate:false,skipSessionStore:true});
    await until(()=>!control.isConnected,"series control retired");
    const before = JSON.parse(tabsBefore), after = JSON.parse(third(c));
    check(before.tabs.length===after.tabs.length, "series tab count after continued use");
    check(before.selected===after.selected, "series selected index after continued use");
    for (const [i,row] of before.tabs.entries()) {
      check(row[0]===after.tabs[i][0],"series annotation and order at "+i);
      check(row[1]===after.tabs[i][1],"series ID at "+i);
      check(row[2]===after.tabs[i][2],"series history at "+i+
        " before="+(row[2]===null?"empty":row[2]===page?"fixture":"native")+
        " after="+(after.tabs[i][2]===null?"empty":after.tabs[i][2]===page?"fixture":"native"));
    }
    check(third(c)===tabsBefore,"restored third document remains usable");
    return {checks,runtime:Services.appinfo.version};
  }

  // A duplicate can inherit extData even when assignment is disabled. Observe
  // native restoration itself so later deletion cannot mask that exposure.
  const excludedCopy = async (win,source,kind) => {
    const original = raw(source);
    const annotation = label(source);
    const noHistory = kind==="no-history";
    check(version.test(original) && annotation==="source" &&
      PrivateBrowsingUtils.isWindowPrivate(win)===(kind==="private"),
      kind+" duplicate has an identified ordinary source and the intended destination");
    const container = win.gBrowser.tabContainer;
    const mark = e => e.target.setAttribute("floorp-disablehistory","true");
    let copy;
    let during, after;
    const intact = () => absent(copy) && absent(copy,qa) && label(copy)===annotation &&
      raw(source)===original && label(source)===annotation &&
      (!noHistory || copy.getAttribute("floorp-disablehistory")==="true");
    const restoring = () => {
      during = intact();
      Services.tm.dispatchToMainThread(()=>{ after = intact(); });
    };
    try {
      if (noHistory) container.addEventListener("TabOpen",mark,{once:true});
      copy = ss.duplicateTab(win,source,0,true,{inBackground:true});
      check(copy && copy!==source && copy.ownerDocument===win.document &&
        (!noHistory || copy.getAttribute("floorp-disablehistory")==="true"),
        kind+" duplicate opened in the intended scope");
      // SessionStore returns the new tab before the asynchronous source flush.
      copy.addEventListener("SSTabRestoring",restoring,{once:true});
      await until(()=>after!==undefined,kind+" native duplicate restoration");
      check(during,kind+" duplicate excludes only the Core ID at SSTabRestoring");
      check(after && intact(),kind+" duplicate still has its annotation but no ID after restore");
    } finally {
      container.removeEventListener("TabOpen",mark);
      if (copy && copy!==source && tabs(win).includes(copy)) {
        copy.removeEventListener("SSTabRestoring",restoring);
        win.gBrowser.removeTab(copy,{animate:false,skipSessionStore:true});
        await until(()=>!copy.isConnected,kind+" duplicate closed");
      }
    }
    check(source.isConnected && raw(source)===original && label(source)===annotation,
      kind+" duplicate cleanup preserves the source ID and annotation");
  };

  if (boot==="active") {
    check(tabs(a).map(label).join()==="a0,a1" && label(a.gBrowser.selectedTab)==="a0" &&
      tabs(a).every(t=>recorded(t)===page), "late opt-in retained order, selection and history");
    await until(()=>tabs(a).every(valid),"Core automatically identified both restored tabs");
    check(identities(tabs(a)),"two identical URLs get distinct versioned UUIDs");
    const original = tabs(a).map(raw);
    b = a.OpenBrowserWindow();
    await until(()=>ready(b) && b.SessionStore,"second ordinary window");
    seedWindow(b,"b");
    const source = add(a,"source");
    await flushed(a,[source]);
    await flushed(b,tabs(b));
    await until(()=>all().every(valid),"new tab and new ordinary window identified");
    check(!PrivateBrowsingUtils.isWindowPrivate(b) && all().length===4 && identities(all()) &&
      all().every(t=>absent(t,qa)), "new tabs are distinct from the QA experiment");
    const sourceID = raw(source);
    const secondID = raw(b.gBrowser.selectedTab);
    // Fault injection in this disposable profile only. Let the real
    // SessionStore answer first, then replace the record before the caller
    // receives the ownership result. No startup or reconciliation hooks.
    const replaceDuringOwnerRead = (at, action) => {
      const name = "getCustomTabValue";
      const original = Object.getOwnPropertyDescriptor(ss,name);
      const read = ss[name];
      const replacement = "v1:"+Services.uuid.generateUUID().toString().slice(1,-1);
      let reads = 0;
      Object.defineProperty(ss,name,{configurable:true,value(tab,field) {
        const value = read.call(ss,tab,field);
        if (tab===source && field==="hiddenBy" &&
            (at!=="native" || Components.stack.caller?.filename?.includes("Tabbrowser.sys.mjs")) &&
            ++reads===(at==="native"?1:at)) {
          ss.setCustomTabValue(tab,key,replacement);
        }
        return value;
      }});
      try {
        const result = action();
        check(reads===(at==="native"?1:at) && raw(source)===replacement,
          "the ownership read completed with a different stored tab ID");
        return result;
      } finally {
        if (original) Object.defineProperty(ss,name,original);
        else delete ss[name];
        ss.setCustomTabValue(source,key,sourceID);
      }
    };
    // Exercise the same temporary adapter as Workspaces. Its view contains
    // only cursor-local references, never the Core's stored UUIDs.
    const { admitWorkspaceTabs } = ChromeUtils.importESModule(
      "resource://noraneko/modules/feature-host/WorkspaceTabSession.sys.mjs");
    const controller = new a.AbortController();
    // An empty native queue and a reusable observation are independent.
    // Measure the former on the actual event target. Reading the latter
    // after a silent identity change must instead force a fresh snapshot.
    const noTabNotification = (action, label) => {
      const events = ["TabOpen","TabClose","TabMove","TabSelect","TabHide","TabShow",
        "TabPinned","TabUnpinned","SSTabRestoring","SSTabRestored"];
      const container = a.gBrowser.tabContainer;
      let count = 0;
      const notify = () => count++;
      try {
        for (const type of events) container.addEventListener(type,notify,true);
        const result = action();
        check(a.gBrowser.tabContainer===container && count===0,label+" fires no native tab events");
        return result;
      } finally {
        for (const type of events) container.removeEventListener(type,notify,true);
      }
    };
    const expectResync = (session,view,label) => {
      let reason;
      try { session.changes(view.cursor); } catch(error) { reason=error.message; }
      check(reason==="RESYNC_REQUIRED" && session.current,label+" requires reobservation without stopping");
    };
    const memberKey = "floorpWorkspaceId";
    const previousMember = source.getAttribute(memberKey);
    // Abort between the adapter's initial check and actual listener
    // registration. Adding a listener does not replay an earlier abort.
    const early = new a.AbortController();
    const signal = early.signal;
    const addListener = signal.addEventListener;
    const originalAdd = Object.getOwnPropertyDescriptor(signal,"addEventListener");
    let delivered = false, earlyOwner, admissionError;
    Object.defineProperty(signal,"addEventListener",{configurable:true,value(type,...args){
      if(type==="abort" && !delivered) {
        delivered = true;
        early.abort();
      }
      return addListener.call(this,type,...args);
    }});
    try {
      earlyOwner = await admitWorkspaceTabs(a,signal);
    } catch(error) {
      admissionError = error.message;
    } finally {
      if (originalAdd) Object.defineProperty(signal,"addEventListener",originalAdd);
      else delete signal.addEventListener;
      earlyOwner?.close();
    }
    check(delivered && signal.aborted && !earlyOwner && admissionError==="RETIRED" &&
      raw(source)===sourceID && !source.hidden && source.getAttribute(memberKey)===previousMember,
      "registration cannot miss a parent abort or publish the cancelled Workspaces owner");

    // Abort during the final native membership sample. A rejection after
    // the fact is insufficient if a tab was hidden after Core already ran
    // the retirement handler and emptied its ledger.
    for (const action of ["hide","show","offer","move","assign","select","select-final"]) {
      const lease = new a.AbortController();
      const client = await admitWorkspaceTabs(a,lease.signal);
      const index = tabs(a).indexOf(source);
      const original = Object.getOwnPropertyDescriptor(source,"getAttribute");
      const read = source.getAttribute;
      const to = Services.uuid.generateUUID().toString().slice(1,-1);
      const visibility = action==="hide" || action==="show";
      try {
        if (action==="assign") source.removeAttribute(memberKey);
        else source.setAttribute(memberKey,nonce);
        if (action==="show") a.gBrowser.hideTab(source);
        const {cursor,tabs:rows} = client.observe();
        const row = rows[index];
        check(row.mutable && !row.selected && row.hidden===(action==="show") &&
          row.membership===(action==="assign"?null:nonce),"current target before final "+action+" read");
        let reads=0;
        Object.defineProperty(source,"getAttribute",{configurable:true,value(name){
          const value=read.call(this,name);
          if(name===memberKey && ++reads===(visibility || action==="select-final"?3:2)) lease.abort();
          return value;
        }});
        let error;
        noTabNotification(()=>{
          try {
            if (action==="hide") client.apply(cursor,[row.ref]);
            if (action==="show") client.apply(cursor,[],[row.ref]);
            if (action==="select" || action==="select-final") client.selectMember(cursor,index,row.ref);
            if (action==="offer") client.canMoveMember(cursor,index,row.ref);
            if (action==="move") client.moveMember(cursor,index,row.ref,to);
            if (action==="assign") client.assignMissingMember(cursor,index,row.ref,to);
          } catch(e) { error=e.message; }
        },"retirement during final "+action+" sample");
        check(lease.signal.aborted && error==="RETIRED" && !client.current &&
          source.hidden===row.hidden && read.call(source,memberKey)===row.membership && raw(source)===sourceID,
          "aborted "+action+" cannot modify the tab or offer a stale move");
      } finally {
        if(original) Object.defineProperty(source,"getAttribute",original);
        else delete source.getAttribute;
        lease.abort();
        if(source.hidden) a.gBrowser.showTab(source);
        if(previousMember===null) source.removeAttribute(memberKey);
        else source.setAttribute(memberKey,previousMember);
      }
    }
    // Demand the same selection admission from the live adapter. A stale
    // request must not reach Gecko's automatic show-on-selection behavior.
    const focusLease = new a.AbortController();
    const focus = await admitWorkspaceTabs(a,focusLease.signal);
    const priorFocus = a.gBrowser.selectedTab;
    try {
      source.setAttribute(memberKey,nonce);
      const index = tabs(a).indexOf(source);
      const select = view => focus.selectMember(view.cursor,index,view.tabs[index].ref);
      const stale = focus.observe();
      noTabNotification(() => {
        check(replaceDuringOwnerRead(1,()=>select(stale))===false &&
          a.gBrowser.selectedTab===priorFocus,"identity replaced during ownership sampling prevents selection");
      },"changed identity before selection");
      const guarded = focus.observe();
      ss.setCustomTabValue(source,"hiddenBy","other-owner");
      try {
        noTabNotification(() => {
          check(select(guarded)===false && a.gBrowser.selectedTab===priorFocus &&
            ss.getCustomTabValue(source,"hiddenBy")==="other-owner",
            "a later visibility owner cannot be cleared through selection");
        },"selection after another owner");
      } finally {
        ss.deleteCustomTabValue(source,"hiddenBy");
      }
      a.gBrowser.hideTab(source);
      const hidden = focus.observe();
      noTabNotification(() => {
        check(hidden.tabs[index].hidden && select(hidden)===false &&
          source.hidden && a.gBrowser.selectedTab===priorFocus,
          "a hidden tab needs a separate authorized reveal");
      },"hidden selection");
      a.gBrowser.showTab(source);
      const fresh = focus.observe();
      const receipt = select(fresh);
      const changes = focus.changes(fresh.cursor);
      check(receipt.durability==="memory" && receipt.revision===fresh.revision+1 &&
        changes.length===1 && changes[0].event==="TabSelect" && changes[0].origin==="workspaces" &&
        a.gBrowser.selectedTab===source && !source.hidden && raw(source)===sourceID &&
        raw(b.gBrowser.selectedTab)===secondID,"a live visible member receives exactly one owned selection");
      a.gBrowser.selectedTab=priorFocus;
      noTabNotification(() => {
        check(select(fresh)===false && a.gBrowser.selectedTab===priorFocus && raw(source)===sourceID,
          "the previous selection cannot replay over a later choice");
      },"old selection after user input");
    } finally {
      focusLease.abort();
      if(source.hidden) a.gBrowser.showTab(source);
      if(previousMember===null) source.removeAttribute(memberKey);
      else source.setAttribute(memberKey,previousMember);
    }
    const workspaces = await admitWorkspaceTabs(a,controller.signal);
    try {
      source.setAttribute(memberKey,nonce);
      const index = tabs(a).indexOf(source);
      const unseen = "v1:"+Services.uuid.generateUUID().toString().slice(1,-1);
      ss.setCustomTabValue(source,key,unseen);
      try {
        const early = workspaces.observe();
        const row = early.tabs[index];
        check(!row.mutable && row.persistentId===null &&
          !workspaces.canMoveMember(early.cursor,index,row.ref),
          "the first Workspaces observation cannot claim an ID changed after Core assignment");
        let denied = false;
        try { workspaces.apply(early.cursor,[row.ref]); }
        catch (error) { denied = error.message==="DENIED"; }
        check(denied && !source.hidden && raw(source)===unseen &&
          source.getAttribute(memberKey)===nonce && workspaces.current,
          "unresolved first observation leaves the new bytes, membership and visibility alone");
      } finally {
        ss.setCustomTabValue(source,key,sourceID);
      }
      const view = workspaces.observe();
      const member = view.tabs[index];
      check(member.mutable && member.membership===nonce &&
        workspaces.canMoveMember(view.cursor,index,member.ref),
        "a current ordinary tab is eligible for a workspace move");
      check(view.tabs.every(row=>row.persistentId===null) &&
        tabs(a).every(tab=>!JSON.stringify(view).includes(raw(tab).slice(3))),
        "Workspaces receives no stored identity or internal comparison token");
      const replacement = "v1:"+Services.uuid.generateUUID().toString().slice(1,-1);
      check(workspaces.changes(view.cursor).length===0,"identity replacement starts with no pending events");
      noTabNotification(()=>{
        ss.setCustomTabValue(source,key,replacement);
        check(valid(source) && raw(source)===replacement && raw(source)!==sourceID &&
          tabs(a)[index]===source && source.getAttribute(memberKey)===nonce,
          "only SessionStore changed on the observed DOM node");
        check(!workspaces.canMoveMember(view.cursor,index,member.ref),
          "the old observation cannot move a tab with a different persisted ID");
        let rejected = false;
        try { workspaces.apply(view.cursor,[member.ref]); }
        catch (error) { rejected = error.message==="STALE"; }
        check(rejected && !source.hidden && raw(source)===replacement && workspaces.current,
          "a stale hide has no effect and never repairs the test record");
        expectResync(workspaces,view,"silent identity replacement");
      },"silent identity replacement and write refusals");
      const missing = workspaces.observe();
      const unavailable = missing.tabs[index];
      check(!unavailable.mutable && !unavailable.hiddenByOwner &&
        !workspaces.canMoveMember(missing.cursor,index,unavailable.ref),
        "a new observation cannot grant access to a known but unresolved ID");
      check(!workspaces.moveMember(missing.cursor,index,unavailable.ref,
        Services.uuid.generateUUID().toString().slice(1,-1)) &&
        source.getAttribute(memberKey)===nonce,
        "a fresh reference cannot move the unresolved record");
      let refused = false;
      try { workspaces.apply(missing.cursor,[unavailable.ref]); }
      catch (error) { refused = error.message==="DENIED"; }
      check(refused && !source.hidden && raw(source)===replacement && workspaces.current &&
        raw(b.gBrowser.selectedTab)===secondID,
        "a fresh reference cannot hide an unresolved record or change the peer");
      ss.setCustomTabValue(source,key,sourceID);
      const fresh = workspaces.observe();
      check(fresh.cursor!==view.cursor && fresh.tabs[index].ref!==member.ref &&
        workspaces.canMoveMember(fresh.cursor,index,fresh.tabs[index].ref),
        "fresh observation works after restoring the original identity");
      const allowed = replaceDuringOwnerRead(1, () =>
        workspaces.canMoveMember(fresh.cursor,index,fresh.tabs[index].ref));
      check(!allowed && workspaces.current && !source.hidden,
        "a replacement within the ownership read blocks the very first move");
      const last = workspaces.observe();
      let hides = 0;
      const hidden = () => hides++;
      source.addEventListener("TabHide",hidden);
      try {
        const reason = replaceDuringOwnerRead(2, () => {
          try { workspaces.apply(last.cursor,[last.tabs[index].ref]); }
          catch (error) { return error.message; }
        });
        check(reason==="STALE" && hides===0 && !source.hidden && !workspaces.current,
          "replacement before hide retires the session before any native change");
      } finally {
        source.removeEventListener("TabHide",hidden);
      }
    } finally {
      controller.abort();
      if (previousMember===null) source.removeAttribute(memberKey);
      else source.setAttribute(memberKey,previousMember);
    }
    check(!workspaces.current && raw(source)===sourceID && !source.hidden,
      "adapter retirement leaves the tab and its identity in Core");
    const moveOwner = new a.AbortController();
    const placement = await admitWorkspaceTabs(a,moveOwner.signal);
    const destination = Services.uuid.generateUUID().toString().slice(1,-1);
    try {
      source.setAttribute(memberKey,nonce);
      const index=tabs(a).indexOf(source);
      const first=placement.observe();
      placement.apply(first.cursor,[first.tabs[index].ref]);
      const hidden=placement.observe();
      check(source.hidden && hidden.tabs[index].hiddenByOwner,
        "Core holds the hide before changing membership");
      check(!placement.changes(hidden.cursor).length,"interrupted move starts with no pending events");
      noTabNotification(()=>{
        const denied=replaceDuringOwnerRead(1,()=>placement.moveMember(
          hidden.cursor,index,hidden.tabs[index].ref,destination));
        check(denied===false && source.getAttribute(memberKey)===nonce &&
          source.hidden && raw(source)===sourceID,
          "ownership alone cannot commit a move after identity replacement");
        expectResync(placement,hidden,"interrupted move after restoring original bytes");
      },"interrupted move");
      const clean=placement.observe();
      const ref=clean.tabs[index].ref;
      const receipt=placement.moveMember(clean.cursor,index,ref,destination);
      check(receipt.durability==="memory" && receipt.revision===clean.revision+1 &&
        source.getAttribute(memberKey)===destination && raw(source)===sourceID &&
        !placement.canMoveMember(clean.cursor,index,ref) && source.hidden,
        "only the originally observed membership changes, with no persisted claim");
      let resync;
      try { placement.changes(clean.cursor); } catch(error) { resync=error.message; }
      check(resync==="RESYNC_REQUIRED","a move never looks like an empty delta");
      const after=placement.observe();
      check(after.tabs[index].hiddenByOwner && after.tabs[index].membership===destination &&
        after.tabs[index].persistentId===null && after.revision===receipt.revision,
        "a fresh observation proves membership and the original hide lease");
      moveOwner.abort();
      check(!source.hidden && !placement.current && raw(source)===sourceID &&
        source.getAttribute(memberKey)===destination &&
        JSON.parse(ss.getTabState(source)).floorpWorkspaceId===destination,
        "Core releases its hide without reverting the latest native membership");
    } finally {
      moveOwner.abort();
      if(previousMember===null)source.removeAttribute(memberKey);
      else source.setAttribute(memberKey,previousMember);
    }
    const reveal = () => {
      const id = "floorp-feature-recovery";
      const popup = a.document.getElementById(id).querySelector("menupopup");
      popup.dispatchEvent(new a.Event("popupshowing",{bubbles:true}));
      const item = a.document.getElementById(id+"-show-tab");
      check(item && !item.disabled,"Core offers unowned ordinary tab recovery");
      return item;
    };
    const selectedBefore = a.gBrowser.selectedTab;
    const pausing = new a.AbortController();
    const paused = await admitWorkspaceTabs(a,pausing.signal);
    try {
      source.setAttribute(memberKey,nonce);
      const index = tabs(a).indexOf(source);
      const initial = paused.observe();
      paused.apply(initial.cursor,[initial.tabs[index].ref]);
      check(source.hidden && paused.current,"acquired a hide before restore");
      let shows = 0, available = false, published = false;
      const onShow = () => {
        if (++shows !== 1) return;
        // Only these restore notifications are synthetic. The hide, show
        // and callback are native and run on the real tab.
        a.dispatchEvent(new a.Event("SSWindowStateReady"));
        available = paused.current;
        try {
          const nested = paused.observe();
          published = true;
          paused.apply(nested.cursor,[nested.tabs[index].ref]);
        } catch {}
      };
      source.addEventListener("TabShow",onShow);
      try {
        a.dispatchEvent(new a.Event("SSWindowStateBusy"));
      } finally {
        source.removeEventListener("TabShow",onShow);
        a.dispatchEvent(new a.Event("SSWindowStateReady"));
      }
      check(!available && !published && shows===1 && !source.hidden,
        "nested Ready cannot rehide the tab during native restore cleanup");
      const fresh = paused.observe();
      check(paused.current && fresh.cursor!==initial.cursor && !fresh.tabs[index].hiddenByOwner &&
        raw(source)===sourceID && a.gBrowser.selectedTab===selectedBefore,
        "fresh work after restore keeps its selection and record");
    } finally {
      pausing.abort();
      if (previousMember===null) source.removeAttribute(memberKey);
      else source.setAttribute(memberKey,previousMember);
    }
    for (const at of [1,"native"]) {
      const retiredHide = new a.AbortController();
      const oldLease = await admitWorkspaceTabs(a,retiredHide.signal);
      try {
        source.setAttribute(memberKey,nonce);
        const first = oldLease.observe();
        const ref = first.tabs[tabs(a).indexOf(source)].ref;
        oldLease.apply(first.cursor,[ref]);
        check(source.hidden && oldLease.current,"old owner acquired its hide");
        noTabNotification(()=>replaceDuringOwnerRead(at,()=>retiredHide.abort()),
          "cleanup after a new tab record at "+at);
        check(source.hidden && !oldLease.current && raw(source)===sourceID &&
          a.gBrowser.selectedTab===selectedBefore && source.getAttribute(memberKey)===nonce,
          "cleanup cannot reveal a different record at the last ownership read");
        reveal().doCommand();
        check(!source.hidden && a.gBrowser.selectedTab===selectedBefore && raw(source)===sourceID,
          "a new Core recovery command remains available after the owner retires");
      } finally {
        retiredHide.abort();
        if (previousMember===null) source.removeAttribute(memberKey);
        else source.setAttribute(memberKey,previousMember);
      }
    }
    try {
      source.setAttribute(memberKey,nonce);
      a.gBrowser.hideTab(source,undefined,{floorpSingleTab:true});
      check(source.hidden && selectedBefore!==source,"ordinary tab hidden for recovery");
      const old = reveal();
      const replacement = "v1:"+Services.uuid.generateUUID().toString().slice(1,-1);
      ss.setCustomTabValue(source,key,replacement);
      old.doCommand();
      check(source.hidden && source.getAttribute(memberKey)===nonce &&
        a.gBrowser.selectedTab===selectedBefore && raw(source)===replacement,
        "a Core command cannot follow a changed tab ID on the same element");
      // Neither replacement has been published by the identity scan.
      // They must not compare equal just because both lookups lack a token.
      const unresolved = reveal();
      const current = "v1:"+Services.uuid.generateUUID().toString().slice(1,-1);
      ss.setCustomTabValue(source,key,current);
      unresolved.doCommand();
      check(source.hidden && a.gBrowser.selectedTab===selectedBefore &&
        raw(source)===current && source.getAttribute(memberKey)===nonce,
        "two unassigned replacement IDs cannot authorize the same recovery command");
      ss.setCustomTabValue(source,key,"v2:future");
      const unknown = reveal();
      ss.setCustomTabValue(source,key,current);
      unknown.doCommand();
      check(source.hidden && raw(source)===current && a.gBrowser.selectedTab===selectedBefore,
        "a command built with an unknown format cannot act on a newly readable record");
      const method = "getInternalObjectState";
      const previous = Object.getOwnPropertyDescriptor(ss,method);
      const state = ss[method];
      let failures = 0, unreadable;
      Object.defineProperty(ss,method,{configurable:true,value(tab) {
        if (tab===source) {
          failures++;
          throw new Error("synthetic identity read failure");
        }
        return state.call(ss,tab);
      }});
      try {
        unreadable = reveal();
      } finally {
        if (previous) Object.defineProperty(ss,method,previous);
        else delete ss[method];
      }
      unreadable.doCommand();
      check(failures>0 && source.hidden && raw(source)===current &&
        a.gBrowser.selectedTab===selectedBefore,
        "a temporary identity read failure cannot authorize a subsequently readable record");
      ss.setCustomTabValue(source,key,"v2:future");
      reveal().doCommand();
      check(!source.hidden && raw(source)==="v2:future" && source.getAttribute(memberKey)===nonce &&
        a.gBrowser.selectedTab===selectedBefore,
        "a fresh command can recover a tab without changing an unknown record");
      a.gBrowser.hideTab(source,undefined,{floorpSingleTab:true});
      ss.setCustomTabValue(source,key,current);
      check(source.hidden,"ordinary recovery remains available after an unknown format");
      reveal().doCommand();
      check(!source.hidden && raw(source)===current && source.getAttribute(memberKey)===nonce &&
        a.gBrowser.selectedTab===selectedBefore,
        "Core can still reveal the current record explicitly without publishing or rewriting its ID");
      a.gBrowser.hideTab(source,undefined,{floorpSingleTab:true});
      check(source.hidden,"hide again to test replacement during the final ownership check");
      ss.setCustomTabValue(source,key,sourceID);
      const raced = reveal();
      replaceDuringOwnerRead(2, () => raced.doCommand());
      check(source.hidden && source.getAttribute(memberKey)===nonce &&
        a.gBrowser.selectedTab===selectedBefore,
        "Core declines recovery when the final ownership read replaces the ID");
      reveal().doCommand();
      check(!source.hidden && raw(source)===sourceID && a.gBrowser.selectedTab===selectedBefore &&
        source.getAttribute(memberKey)===nonce,"a fresh Core command reveals the original tab");
    } finally {
      ss.setCustomTabValue(source,key,sourceID);
      if (previousMember===null) source.removeAttribute(memberKey);
      else source.setAttribute(memberKey,previousMember);
    }
    const pb = a.OpenBrowserWindow({private:true});
    await until(()=>ready(pb) && pb.SessionStore,"private window ready");
    check(PrivateBrowsingUtils.isWindowPrivate(pb),"private control is genuinely private");
    const privateExtra = pb.gBrowser.addTab(page,{triggeringPrincipal:principal,inBackground:true});
    await until(()=>privateExtra.linkedBrowser?.currentURI?.spec===page &&
      !privateExtra.hasAttribute("busy"),"private tab fully loaded");
    // Mirror the timing of the Floorp Private Container TabOpen listener.
    let marked;
    let alreadyAssigned;
    const mark = e => {
      marked = e.target;
      alreadyAssigned = !absent(marked);
      marked.setAttribute("floorp-disablehistory","true");
    };
    a.gBrowser.tabContainer.addEventListener("TabOpen",mark,{once:true});
    const excluded = a.gBrowser.addTab(page,{triggeringPrincipal:principal,inBackground:true});
    check(marked===excluded && !alreadyAssigned,"no ID before the tab's no-history marker");
    const control = add(b,"b1");
    await flushed(b,[control]);
    await until(()=>valid(control),"ordinary positive control during private browsing");
    check(tabs(pb).length===2 && tabs(pb).every(t=>absent(t) && absent(t,qa)) &&
      absent(excluded) && absent(excluded,qa), "private and no-history tabs stay outside the ID store");
    await excludedCopy(b,source,"no-history");
    await excludedCopy(pb,source,"private");
    a.gBrowser.removeTab(excluded,{animate:false,skipSessionStore:true});
    pb.close();
    await until(()=>pb.closed && windows().length===2 && !excluded.isConnected,
      "excluded fixtures closed");

    const before = ss.getClosedTabCountForWindow(a);
    const copy = ss.duplicateTab(b,source,0,true,{inBackground:true});
    a.gBrowser.removeTab(source,{animate:false});
    await until(()=>ss.getClosedTabCountForWindow(a)>before && label(copy)==="source" &&
      valid(copy) && raw(copy)!==sourceID,"native duplicate rekeyed after immediate source close");
    const copyID = raw(copy);
    check(recorded(copy)===page && !source.isConnected,"copy retains native history");
    ss.setCustomTabValue(copy,nonce,"copy");
    const undo = ss.undoCloseTab(a,0,a);
    await until(()=>label(undo)==="source" && raw(undo)===sourceID,"undo restores original identity");
    await flushed(a,tabs(a));
    await flushed(b,tabs(b));
    check(raw(copy)===copyID && raw(undo)!==copyID && all().length===6 && identities(all()),
      "undo and live duplicate remain separate");
    check(raw(tabs(a)[0])===original[0] && raw(tabs(a)[1])===original[1] &&
      raw(b.gBrowser.selectedTab)===secondID && all().every(t=>absent(t,qa)),
      "other tabs and the peer window keep their identities");
    // Close a whole window containing the rekeyed duplicate. Retain the
    // client on the surviving side without issuing a cooperative abort.
    const beforeWindow = snapshot();
    const prior = b;
    const owner = new a.AbortController();
    const retired = await admitWorkspaceTabs(prior,owner.signal);
    const old = retired.observe();
    const windowsBefore = ss.getClosedWindowCount();
    const refuses = fn => {
      try { fn(); } catch(error) { return error.message==="RETIRED"; }
      return false;
    };
    try {
      check(retired.current && old.tabs.length===3 &&
        old.tabs.every(row=>row.persistentId===null), "old admission bound to the duplicate's window");
      prior.close();
      await until(()=>prior.closed && windows().length===1 &&
        ss.getClosedWindowCount()===windowsBefore+1,"native closed window available");
      check(!owner.signal.aborted && !retired.current && refuses(()=>retired.observe()) &&
        refuses(()=>retired.changes(old.cursor)), "closing a whole window retires its unattended client");
      const witness = add(a,"during-close");
      await flushed(a,[witness]);
      await until(()=>valid(witness),"Core still identifies tabs while peer is closed");
      check(raw(witness)!==copyID && raw(witness)!==secondID && raw(undo)===sourceID &&
        identities(tabs(a)), "closed peer and live source retain distinct identities");
      a.gBrowser.removeTab(witness,{animate:false,skipSessionStore:true});
      b = ss.undoCloseWindow(0);
      await until(()=>ready(b) && rank(b)==="b" && windows().length===2 &&
        tabs(b).length===3 && tabs(b).every(valid),"native whole window undo");
      await flushed(b,tabs(b));
      check(b!==prior && ss.getClosedWindowCount()===windowsBefore &&
        snapshot()===beforeWindow && identities(all()) &&
        raw(tabs(b).find(t=>label(t)==="copy"))===copyID,
        "whole-window undo preserves source, duplicate, histories, selection and order");
      const replacement = await admitWorkspaceTabs(b,owner.signal);
      const fresh = replacement.observe();
      check(replacement.current && fresh.cursor!==old.cursor && fresh.tabs.length===old.tabs.length &&
        fresh.tabs.every(row=>row.persistentId===null && old.tabs.every(x=>x.ref!==row.ref)),
        "reopened window has fresh references without exposing persistent IDs");
      check(!retired.current && refuses(()=>retired.apply(old.cursor,[old.tabs[0].ref])) &&
        replacement.current && replacement.changes(fresh.cursor).length===0 &&
        snapshot()===beforeWindow && tabs(b).every(t=>!t.hidden),
        "closed window cannot change the reopened session");
    } finally {
      owner.abort();
    }
    // Reload a disposable third window. Leave the two restoration witnesses
    // open and compare them before, during and after the document handoff.
    const previousPair = snapshot();
    const closedBeforeReload = ss.getClosedWindowCount();
    const trialWindow = a.OpenBrowserWindow();
    const lease = new a.AbortController();
    let replacementID;
    try {
      await until(()=>ready(trialWindow) && trialWindow.SessionStore,"identity reload window");
      const originalDoc = trialWindow.document;
      const selected = trialWindow.gBrowser.selectedTab;
      const member = add(trialWindow,"reload-control");
      await flushed(trialWindow,[member]);
      await until(()=>tabs(trialWindow).every(valid),"initial reload window IDs");
      const stored = raw(member);
      member.setAttribute(memberKey,nonce);
      const client = await admitWorkspaceTabs(trialWindow,lease.signal);
      const observed = client.observe();
      const index = tabs(trialWindow).indexOf(member);
      const row = observed.tabs[index];
      check(identities([...all(),...tabs(trialWindow)]) && row.persistentId===null &&
        client.canMoveMember(observed.cursor,index,row.ref) && row.membership===nonce,
        "ordinary reload window has its own identified workspace member");
      client.apply(observed.cursor,[row.ref]);
      check(member.hidden && client.observe().tabs[index].hiddenByOwner,
        "reload client owns a hide on an identified tab");
      let witnessed = false, detached = false, released = false;
      const leaving = event => {
        if (!event.isTrusted || event.target!==originalDoc) return;
        witnessed = true;
        detached = !client.current && refuses(()=>client.observe()) &&
          refuses(()=>client.apply(observed.cursor,[row.ref]));
        released = member.isConnected && !member.hidden && raw(member)===stored &&
          member.getAttribute(memberKey)===nonce && trialWindow.gBrowser.selectedTab===selected;
      };
      trialWindow.addEventListener("pagehide",leaving,true);
      try {
        trialWindow.location.reload();
        await until(()=>trialWindow.document!==originalDoc && ready(trialWindow) &&
          trialWindow.SessionStore,"replacement identity window");
      } finally {
        trialWindow.removeEventListener("pagehide",leaving,true);
      }
      check(witnessed && detached && !lease.signal.aborted,
        "trusted chrome pagehide retires the client without cooperation");
      check(released,"Core verifies the stored identity and reveals the owned tab before unload");
      if (params?.quitAfterReload) {
        // A freshly created browser may have no history yet. Give the
        // selected tab a real entry before comparing across restarts.
        seedWindow(trialWindow,"c");
        await flushed(trialWindow,[trialWindow.gBrowser.selectedTab]);
      }
      const next = add(trialWindow,"reload-replacement");
      await flushed(trialWindow,[next]);
      await until(()=>tabs(trialWindow).every(valid),"replacement identity assignments");
      const current = await admitWorkspaceTabs(trialWindow,lease.signal);
      const view = current.observe();
      replacementID = raw(next);
      check(current.current && view.cursor!==observed.cursor && raw(next)!==stored &&
        view.tabs.every(item=>item.persistentId===null && observed.tabs.every(t=>t.ref!==item.ref)) &&
        identities([...all(),...tabs(trialWindow)]),
        "replacement document assigns fresh identities and workspace references");
      check(!client.current && refuses(()=>client.changes(observed.cursor)) &&
        current.changes(view.cursor).length===0 && snapshot()===previousPair,
        "stale client cannot affect the replacement or either surviving window");
      if (params?.quitAfterReload) {
        check(tabs(trialWindow).length===2 &&
          tabs(trialWindow).map(label).join()==="c0,reload-replacement" &&
          tabs(trialWindow).every(t=>recorded(t)===page),
          "both replacement tabs have native histories before immediate quit");
        ss.setCustomWindowValue(a,nonce+"-third",third(trialWindow));
      }
    } finally {
      lease.abort();
      trialWindow.close();
    }
    await until(()=>trialWindow.closed && windows().length===2 &&
      ss.getClosedWindowCount()===closedBeforeReload+1,"reload window closed");
    const savedReplacement = closed => closed.length===closedBeforeReload+1 &&
      closed[0].tabs.some(t=>t.extData?.[nonce]==="reload-replacement" &&
        t.extData?.[key]===replacementID);
    check(savedReplacement(ss.getClosedWindowData()),
      "native closed record contains the identified replacement tab");
    if (params?.quitAfterReload) {
      check(snapshot()===previousPair && identities(all()),
        "both survivors are intact before immediate quit");
      save();
      return {checks,runtime:Services.appinfo.version};
    }
    // Gecko restores a series of windows closed immediately before quit.
    // Continue work in a surviving window and verify the recovery file
    // before exercising the original two-window restart.
    const witness = add(a,"continued-work");
    await flushed(a,[witness]);
    await until(()=>valid(witness),"surviving document remains writable");
    check(raw(witness)!==replacementID && identities(all()),
      "new assignment follows the closure without consuming its record");
    a.gBrowser.removeTab(witness,{animate:false,skipSessionStore:true});
    await until(()=>!witness.isConnected,"continued work complete");
    await TabStateFlusher.flushWindow(a);
    const { SessionSaver } = ChromeUtils.importESModule(
      "moz-src:///browser/components/sessionstore/SessionSaver.sys.mjs");
    const { SessionFile } = ChromeUtils.importESModule(
      "moz-src:///browser/components/sessionstore/SessionFile.sys.mjs");
    await SessionSaver.run();
    const disk = JSON.parse(await IOUtils.readUTF8(SessionFile.Paths.recovery,{decompress:true}));
    check(disk.windows.length===2 && disk.windows.map(w=>w.extData?.[nonce]).sort().join()==="a,b" &&
      savedReplacement(disk._closedWindows),
      "recovery file separates both survivors from the closed reload window");
    check(snapshot()===previousPair && identities(all()),
      "both original windows keep identity, history, membership, order and selection after reload");
    save();
  } else {
    check(b && !PrivateBrowsingUtils.isWindowPrivate(b) &&
      all().length===(boot==="restored" ? 6 : 7) &&
      snapshot()===ss.getCustomWindowValue(a,nonce+"-expected"),
      "restart preserves exact IDs, histories, order, selection and window membership");
    if (boot==="restored") {
      check(identities(all()),"all six identities survive the enabled restart");
      const positive = add(b,"before-revoke");
      await flushed(b,[positive]);
      await until(()=>valid(positive),"assignment active immediately before revocation");
      b.gBrowser.removeTab(positive,{animate:false,skipSessionStore:true});
      await until(()=>!positive.isConnected,"positive control retired");
      permit(false);
    }
    const prior = snapshot();
    await excludedCopy(b,tabs(a).find(t=>label(t)==="source"),"disabled-"+boot);
    const extra = add(a,"after-"+boot);
    await flushed(a,[extra]);
    check(absent(extra) && absent(extra,qa),"revocation prevents new writes: "+boot);
    if (boot==="restored") {
      a.gBrowser.removeTab(extra,{animate:false,skipSessionStore:true});
      await until(()=>!extra.isConnected,"temporary control closed");
      check(snapshot()===prior,"revocation does not mutate existing ID bytes");
      const retained = add(b,"without-id");
      await flushed(b,[retained]);
      check(absent(retained),"the second window observes the same revocation");
      save();
    } else {
      check(all().filter(valid).length===6 &&
        all().every(t=>absent(t,qa) && (valid(t) || absent(t))),
        "revoked restart leaves six original records and both new tabs unassigned");
    }
  }
`;

if (import.meta.main) {
  const { args, assembly } = nativeQAArguments(Deno.args);
  if (args.length && (args.length !== 1 || args[0] !== "--quit-after-reload")) {
    throw new Error("Expected no arguments or --quit-after-reload");
  }
  const prefs = {
    "noraneko.features.enabled": JSON.stringify({ common: [], static: [] }),
    "nora.dev.workspace_tab_session": true,
    "floorp.workspaces.enabled": true,
  };
  const quitAfterReload = args.includes("--quit-after-reload");
  const boots = quitAfterReload
    ? ["unset", "active", "series"]
    : ["unset", "active", "restored", "revoked"];
  await runNativeQA(
    "feature-tab-identity-trial",
    exercise,
    () =>
      boots.map((boot, i) => ({
        boot,
        prefs,
        params: { quitAfterReload },
        restartPrevious: i > 0,
      })),
    assembly,
  );
}
