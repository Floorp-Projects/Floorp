// SPDX-License-Identifier: MPL-2.0

// Linux. deno task dev-tool rebuild && deno run -A tools/src/feature_host_workspace_acceptance.ts
// --interrupted [absent|disabled|corrupt|incompatible|orphan] repeats each
// case from its own saved session after a forced exit. Use --bundled-test
// with the local feature-host-test build to exercise mounted scripts.
// managed-dialog-conflict submits two edits in both orders in --bundled-test.
// managed-dialog-peers checks both editor replacement orders in --bundled-test.
// managed-dialog-race contends for the same unassigned editor before publication.
// managed-dialog-process additionally requires a remote editor document.
// The bundled legacy chrome editor currently fails this independent probe.
// --archive-interrupted [archive-stored|session-saved|restore-returned]
// forces a process exit and restarts without the workspace controller.
import { nativeQAArguments, runNativeQA } from "./feature_host_native_qa.ts";

export const workspaceScript = `
  const { TabStateFlusher } = ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
  const store = "floorp.workspaces.v4.store";
  const config = "floorp.workspaces.v4.config";
  const membership = "floorpWorkspaceId";
  const seed = boot === "seed";
  const live = boot === "live";
  const managed = boot.startsWith("managed");
  const service = seed || live || managed;
  const selected = JSON.parse(prefs.getStringPref("noraneko.features.enabled"));
  check(selected.common.includes("./workspaces/index.ts") === (boot !== "absent") &&
    prefs.getBoolPref("floorp.workspaces.enabled") === (boot !== "disabled"), "loader and workspace eligibility");
  const url = i => "about:robots#ws-" + nonce + "-" + i;
  const command = win => {
    const menu = win.document.getElementById("floorp-feature-recovery");
    const popup = menu.querySelector("menupopup");
    popup.dispatchEvent(new win.Event("popupshowing", {bubbles:true}));
    return win.document.getElementById("floorp-feature-recovery-show-tab");
  };
  const owns = w => w.workspacesFuncs && w.gBrowser.selectedTab.getAttribute(membership) === nonce;
  if (seed) {
    await until(() => owns(first), "legacy controller on original window");
    const second = first.OpenBrowserWindow();
    await until(() => ready(second) && owns(second), "legacy controller on second window");
  }
  await until(() => windows().length === 2 && windows().every(w => ready(w) && (!bundled || bundledReady(w)) &&
    w.document.getElementById("floorp-feature-recovery") && (!service || owns(w))), "two eligible windows");
  const workspaceMenus = w => ["context_openInWorkspace","context_MoveTabToOtherWorkspace",
    "workspaces-toolbar-item-context-menu"].map(id=>w.document.getElementById(id));
  const runLink = (item,w=first) => {
    const context = Object.getOwnPropertyDescriptor(w,"gContextMenu");
    try {
      Object.defineProperty(w,"gContextMenu",{configurable:true,value:{linkURL:url(2)}});
      item.dispatchEvent(new w.Event("command",{bubbles:true}));
    } finally {
      if(context)Object.defineProperty(w,"gContextMenu",context);
      else delete w.gContextMenu;
    }
  };
  const normal = windows();
  check(normal.every(w => !PrivateBrowsingUtils.isWindowPrivate(w)), "normal windows");
  if (managed) {
    check(Components.utils.isESModuleLoaded(base + "feature-host/WorkspaceTabSession.sys.mjs"),
      "Core window lifetime adapter loaded");
    check(normal.every(w => command(w).disabled), "managed controller owns restored tabs");
    const gb = first.gBrowser;
    const [a,b] = gb.tabs;
    check(first.workspacesFuncs.ownsTabVisibility(), "managed has ownership before change");
    const second = normal.find(w => w !== first);
    const otherSelected = second.gBrowser.selectedTab;
    // Selecting a hidden Firefox tab implicitly shows it and clears hiddenBy.
    // The controller must refuse before that happens.
    let notifications = 0;
    const count = () => notifications++;
    first.addEventListener("floorp-workspace-container-ready", count);
    ss.setCustomTabValue(b, "hiddenBy", "other-owner");
    try {
      first.workspacesFuncs.changeWorkspace(b.getAttribute(membership));
      check(gb.selectedTab === a && b.hidden && !a.hidden && gb.tabs.length === 2 &&
        ss.getCustomTabValue(b, "hiddenBy") === "other-owner" && notifications === 0,
        "selection cannot bypass a different visibility owner");
    } finally {
      ss.deleteCustomTabValue(b, "hiddenBy");
      first.removeEventListener("floorp-workspace-container-ready", count);
    }
    if (boot === "managed") {
      const api = first.workspacesFuncs;
      const c = gb.addTrustedTab("about:blank", {inBackground:true});
      await until(() => c.getAttribute(membership) === nonce && !c.hidden &&
        gb.selectedTab === a, "ordinary alternate in the original workspace");
      // Replace a duplicate hint between Core's observation and removal.
      // The only mutation must be this simulated newer action. A direct
      // fallback would remove it or rewrite the selected tab's marker.
      const marker="floorpWorkspaceLastShowId";
      const cRead=c.getAttribute;
      const cDescriptor=Object.getOwnPropertyDescriptor(c,"getAttribute");
      const replacement=b.getAttribute(membership);
      const audit=new first.MutationObserver(()=>{});
      let reads=0;
      c.setAttribute(marker,nonce);
      audit.observe(gb.tabContainer,{subtree:true,attributes:true,attributeFilter:[marker,membership]});
      try {
        Object.defineProperty(c,"getAttribute",{configurable:true,value(name){
          const value=cRead.call(this,name);
          if(name===marker && (Components.stack.caller?.filename||"").includes("/TabSession.sys") && ++reads===2){
            c.setAttribute(marker,replacement);
          }
          return value;
        }});
        api.changeWorkspace(replacement);
        const changed=audit.takeRecords();
        check(reads>=2 && changed.length===1 && changed[0].target===c && changed[0].attributeName===marker &&
          cRead.call(c,marker)===replacement,"only the superseding marker write is visible");
        check(gb.selectedTab===a && !a.hidden && b.hidden && !c.hidden && api.ownsTabVisibility() &&
          api.getSelectedWorkspaceID()===nonce,"a Core marker refusal cannot fall back or continue the switch");
      }finally{
        audit.disconnect();
        if(cDescriptor) Object.defineProperty(c,"getAttribute",cDescriptor);
        else delete c.getAttribute;
        c.removeAttribute(marker);
      }
      // A stored selection depends on two tabs. A newer selection or
      // superseding marker can arrive without a native tab event while
      // Core verifies the duplicate or its workspace membership.
      const originalHint = a.getAttribute(marker);
      for (const stage of ["selection", "membership"]) {
        const target = stage === "selection" ? a : c;
        const attribute = stage === "selection" ? marker : membership;
        let samples = 0;
        c.setAttribute(marker,nonce);
        audit.observe(gb.tabContainer,{subtree:true,attributes:true,attributeFilter:[marker,membership]});
        first.addEventListener("floorp-workspace-container-ready",count);
        try {
          Object.defineProperty(c,"getAttribute",{configurable:true,value(name){
            const value = cRead.call(this,name);
            if (name===attribute && (Components.stack.caller?.filename||"").includes("/TabSession.sys") &&
                ++samples===2) target.setAttribute(marker,replacement);
            return value;
          }});
          api.changeWorkspace(replacement);
          const changes = audit.takeRecords();
          check(samples >= 2 && changes.length===1 && changes[0].attributeName===marker &&
            changes[0].target===target && cRead.call(target,marker)===replacement,
            "a newer choice survives duplicate cleanup during "+stage);
          check(cRead.call(c,marker)===(target===c ? replacement : nonce) &&
            a.getAttribute(marker)===(target===a ? replacement : originalHint),
            "both hints survive a superseded switch during "+stage);
          check(gb.selectedTab===a && !a.hidden && b.hidden && !c.hidden && gb.tabs.length===3 &&
            api.ownsTabVisibility() && api.getSelectedWorkspaceID()===nonce && notifications===0 &&
            second.gBrowser.selectedTab===otherSelected,
            "no transition follows concurrent "+stage+" changes");
        } finally {
          audit.disconnect();
          first.removeEventListener("floorp-workspace-container-ready",count);
          if(cDescriptor) Object.defineProperty(c,"getAttribute",cDescriptor);
          else delete c.getAttribute;
          c.removeAttribute(marker);
          if (originalHint===null) a.removeAttribute(marker);
          else a.setAttribute(marker,originalHint);
        }
      }
      const original = Object.getOwnPropertyDescriptor(b, "getAttribute");
      const read = b.getAttribute;
      let redirected = false;
      first.addEventListener("floorp-workspace-container-ready", count);
      try {
        Object.defineProperty(b, "getAttribute", {
          configurable:true,
          value(name) {
            const result = read.call(this,name);
            if (!redirected && name === "floorpWorkspaceLastShowId") {
              redirected = true;
              gb.selectedTab = c;
            }
            return result;
          }
        });
        api.changeWorkspace(b.getAttribute(membership));
        check(redirected, "a new selection occurred during last-show lookup");
        check(gb.selectedTab === c, "the newer selection survives the older switch");
        check(!c.hidden && !a.hidden && b.hidden && gb.tabs.length === 3,
          "the older switch stops before reveal or tab creation");
        check(notifications === 0 && api.getSelectedWorkspaceID() === nonce &&
          api.ownsTabVisibility(), "the original workspace remains active without a switch notification");
      } finally {
        if (original) Object.defineProperty(b, "getAttribute", original);
        else delete b.getAttribute;
        first.removeEventListener("floorp-workspace-container-ready", count);
        gb.selectedTab = a;
        gb.removeTab(c,{animate:false,skipSessionStore:true});
      }
    }
    if (boot === "managed") {
      // Install a claim after reveal, as the controller checks whether it
      // is about to select a lazy browser. No native event announces it.
      const api = first.workspacesFuncs;
      const original = Object.getOwnPropertyDescriptor(b,"hasAttribute");
      const has = b.hasAttribute;
      let claimed = false, selected = 0;
      const onSelect = () => selected++;
      gb.tabContainer.addEventListener("TabSelect",onSelect,true);
      first.addEventListener("floorp-workspace-container-ready",count);
      try {
        Object.defineProperty(b,"hasAttribute",{
          configurable:true,
          value(name) {
            const result=has.call(this,name);
            if(!claimed && !b.hidden && name==="pending") {
              claimed=true;
              ss.setCustomTabValue(b,"hiddenBy","late-owner");
            }
            return result;
          }
        });
        api.changeWorkspace(b.getAttribute(membership));
        check(claimed && ss.getCustomTabValue(b,"hiddenBy")==="late-owner",
          "another owner acquired the tab after reveal");
        check(selected===0, "a late ownership claim prevents even a transient TabSelect");
        check(gb.selectedTab===a && !a.hidden && notifications===0,
          "the source remains selected and reachable without a switch notification");
        check(api.ownsTabVisibility() && api.getSelectedWorkspaceID()===nonce &&
          gb.tabs.length===2,"selection refusal leaves the live controller and both tabs intact");
      } finally {
        if(original) Object.defineProperty(b,"hasAttribute",original);
        else delete b.hasAttribute;
        ss.deleteCustomTabValue(b,"hiddenBy");
        gb.tabContainer.removeEventListener("TabSelect",onSelect,true);
        first.removeEventListener("floorp-workspace-container-ready",count);
        if(gb.selectedTab===a && !b.hidden) gb.hideTab(b);
      }
    }
    first.workspacesFuncs.changeWorkspace(b.getAttribute(membership));
    check(gb.selectedTab === b && a.hidden && !b.hidden, "Core applied a window policy");
    check(otherSelected === second.gBrowser.selectedTab && !otherSelected.hidden, "other window unchanged");
    first.workspacesFuncs.changeWorkspace(nonce);
    check(gb.selectedTab === a && !a.hidden && b.hidden, "restore original policy");
  }
  if (live) {
    check(normal.every(w => command(w).disabled), "Core respects the live controller");
    prefs.setStringPref(store, params.corrupt);
  }
  const seen = new Set();
  const idKey = "floorp-core-tab-id";
  const identities = new Set();
  const fingerprint = async value => {
    const bytes = await first.crypto.subtle.digest("SHA-256",new TextEncoder().encode(value));
    return Array.from(new Uint8Array(bytes)).join("-");
  };
  const digest = async state => {
    const value = [state.selected,state.tabs.map(t=>[
      t.extData?.[nonce], t.extData?.[idKey], t.floorpWorkspaceId,
      t.entries[(t.index||t.entries.length)-1]?.url, !!t.hidden
    ])];
    return fingerprint(JSON.stringify(value));
  };
  const digestKey = nonce+"-checkpoint";
  const archiveKey = nonce+"-archived";
  if (boot==="absent" && params.archiveCut) {
    check(normal.every(w=>!w.workspacesFuncs), "Core recovers the archive checkpoint without Workspaces");
    const owner=normal.filter(w=>ss.getCustomWindowValue(w,archiveKey));
    check(owner.length===1,"one checkpoint window after forced exit");
    const [w]=owner, peer=normal.find(x=>x!==w), gb=w.gBrowser;
    const expected=JSON.parse(ss.getCustomWindowValue(w,archiveKey));
    check(await digest(ss.getWindowState(peer).windows[0])===expected.peer,
      "other window is unchanged after the archive interruption");
    const tabs=Array.from(gb.tabs);
    const fallback=tabs.filter(t=>ss.getCustomTabValue(t,nonce)===expected.fallback);
    check(fallback.length===1 && fallback[0].getAttribute(membership)===nonce,
      "original fallback remains in the checkpoint window");
    const restored=tabs.filter(t=>ss.getCustomTabValue(t,nonce)===expected.saved);
    const path=PathUtils.join(profile,"workspaces","archive");
    const files=await IOUtils.getChildren(path);
    let exact=false;
    if (files.length===1) {
      const file=await IOUtils.readUTF8(files[0]);
      const archived=JSON.parse(file).snapshot;
      exact=await fingerprint(file)===expected.hash && archived.tabs.length===1 &&
        archived.tabs[0].state.extData[nonce]===expected.saved;
    }
    const recovered=restored.length===1 && JSON.parse(ss.getTabState(restored[0])).entries.some(e=>e.url===url(1));
    check(files.length<=1 && restored.length<=1 && tabs.length===1+restored.length,
      "no duplicate fallback, restored member or archive");
    if (params.archiveCut==="restore-blocked") check(exact && !recovered,
      "an unconfirmed write leaves the original recovery copy after a forced exit");
    if (params.archiveCut==="archive-stored") check(exact && !recovered,
      "a forced exit before restoration leaves the exact archive");
    if (params.archiveCut==="session-saved") check(!exact && recovered &&
      await digest(ss.getWindowState(w).windows[0])===ss.getCustomWindowValue(w,digestKey),
      "the explicit session checkpoint recovers both tabs, identities, histories and selection");
    check(exact || recovered, "the exported tab survives as either an intact archive or an open restored tab; files="+
      files.length+" matching tabs="+restored.length);
    if (recovered) {
      const copy=restored[0];
      check(copy.getAttribute(membership) && copy.getAttribute(membership)!==nonce &&
        ss.getCustomTabValue(copy,idKey)!==ss.getCustomTabValue(fallback[0],idKey),
        "the recovered member retains its independent membership and identity");
      if(copy.hidden) command(w).doCommand();
      gb.selectedTab=copy;
      check(!copy.hidden && gb.selectedTab===copy,"Core can reach the recovered document");
    }
    return {checks,runtime:Services.appinfo.version,archiveCut:params.archiveCut,exact,recovered};
  }
  for (const [i, win] of normal.entries()) {
    const gb = win.gBrowser;
    const principal = Services.scriptSecurityManager.getSystemPrincipal();
    if (seed) {
      const a = gb.selectedTab;
      const id = win.workspacesFuncs.createNoNameWorkspace();
      const b = gb.selectedTab;
      check(a !== b && id !== nonce && b.getAttribute(membership) === id, "service created a second workspace");
      for (const [index, tab] of [a,b].entries()) {
        ss.setCustomTabValue(tab, nonce, i + "-" + index);
        ss.setCustomTabValue(tab, nonce + "-membership", tab.getAttribute(membership));
        tab.linkedBrowser.loadURI(Services.io.newURI(url(index)), {triggeringPrincipal:principal});
      }
      win.workspacesFuncs.changeWorkspace(nonce);
      await until(async () => {
        await TabStateFlusher.flushWindow(win);
        return [a,b].every((t,j) => recordedURL(t) === url(j));
      }, "both session entries flushed");
    }
    function recordedURL(tab) {
      const state = JSON.parse(ss.getTabState(tab));
      return state.entries[(state.index || state.entries.length) - 1]?.url;
    }
    const tabs = Array.from(gb.tabs);
    const ids = tabs.map(t => ss.getCustomTabValue(t, nonce));
    const key = ids[0]?.split("-")[0];
    check(tabs.length === 2 && ["0","1"].includes(key) && !seen.has(key) &&
      ids.join() === key + "-0," + key + "-1", "window " + i + " exact tab identity and order");
    seen.add(key);
    check(tabs.every((t,j) => recordedURL(t) === url(j) &&
      t.getAttribute(membership) && t.getAttribute(membership) === ss.getCustomTabValue(t, nonce + "-membership")),
      "window " + i + " exact URLs and membership");
    check(gb.selectedTab === tabs[0] && !tabs[0].hidden && tabs[1].hidden, "selection and hidden state restored");
    const coreId = t => ss.getCustomTabValue(t,idKey);
    if (params.interrupted) {
      await until(() => tabs.every(t=>coreId(t).startsWith("v1:")), "window identities reconciled");
      for (const t of tabs) {
        check(!identities.has(coreId(t)), "Core identity unique across both windows");
        identities.add(coreId(t));
      }
      const live = ss.getWindowState(win).windows[0];
      check(live.tabs.length===2 && live.tabs.every((t,index)=>t.extData?.[idKey]===coreId(tabs[index])),
        "session sees current Core identities");
      const value = await digest(live);
      if (seed) ss.setCustomWindowValue(win,digestKey,value);
      else check(value===ss.getCustomWindowValue(win,digestKey), "this window matches its pre-crash checkpoint");
    }
    const show = command(win);
    if (seed || managed) {
      check(show.disabled && win.workspacesFuncs, "no competing visibility command while healthy");
    } else {
      check(Boolean(win.workspacesFuncs) === live, "controller matches recovery scenario");
      check(!show.disabled, "hidden tab reachable from Core");
      const other = normal.find(w => w !== win);
      const before = params.interrupted && await digest(ss.getWindowState(other).windows[0]);
      const original = params.interrupted && tabs.map(coreId);
      const lateChange = (event,action,revoke) => {
        const target = tabs[1], owner = nonce + "-" + event;
        const descriptor = Object.getOwnPropertyDescriptor(ss,"getCustomTabValue");
        const get = ss.getCustomTabValue;
        let claimed = false, count = 0;
        const countChange = e => { if (e.target === target) count++; };
        gb.tabContainer.addEventListener(event,countChange);
        try {
          Object.defineProperty(ss,"getCustomTabValue",{configurable:true,value:function(tab,name) {
            const result = get.apply(this,arguments);
            if (!claimed && tab===target && name==="hiddenBy" &&
                Components.stack.caller?.filename?.includes("Tabbrowser.sys.mjs")) {
              claimed = true;
              if (revoke) revoke();
              else ss.setCustomTabValue(target,"hiddenBy",owner);
            }
            return result;
          }});
          action();
        } finally {
          if (descriptor) Object.defineProperty(ss,"getCustomTabValue",descriptor);
          else delete ss.getCustomTabValue;
          gb.tabContainer.removeEventListener(event,countChange);
        }
        const reason = revoke ? "retirement" : "the late owner";
        check(claimed, reason + " intervened at the native visibility check for " + event);
        check(!count && target.hidden === (event === "TabShow") &&
          gb.visibleTabs.includes(target) === (event === "TabHide") &&
          ss.getCustomTabValue(target,"hiddenBy") === (revoke ? "" : owner) && gb.selectedTab === tabs[0] &&
          target.getAttribute(membership) === ss.getCustomTabValue(target,nonce+"-membership"),
          reason + " prevents even a temporary " + event + " in Core recovery");
        if (!revoke) ss.deleteCustomTabValue(target,"hiddenBy");
      };
      const retiredChange = async event => {
        const {admitWorkspaceTabs} = ChromeUtils.importESModule(base+"feature-host/WorkspaceTabSession.sys.mjs");
        const key = "nora.dev.workspace_tab_session";
        const stop = new win.AbortController();
        try {
          prefs.setBoolPref(key,true);
          const client = await admitWorkspaceTabs(win,stop.signal);
          const view = client.observe(), target = view.tabs[1];
          check(client.current && target.mutable && target.hidden === (event==="TabShow"),
            "a fresh active lease can request " + event);
          const apply = () => event==="TabShow" ? client.apply(view.cursor,[],[target.ref]) :
            client.apply(view.cursor,[target.ref]);
          let rejected;
          lateChange(event,() => {
            try { apply(); } catch (error) { rejected = error.message; }
          },() => stop.abort());
          check(rejected === "RETIRED" && !client.current, "the revoked operation reports retirement");
          rejected = undefined;
          try { apply(); } catch (error) { rejected = error.message; }
          check(rejected === "RETIRED" && tabs[1].hidden === target.hidden &&
            tabs[1].getAttribute(membership) === target.membership && recordedURL(tabs[1]) === url(1),
            "replay from the old generation changes no tab or membership");
        } finally {
          stop.abort();
          prefs.setBoolPref(key,false);
        }
      };
      if (boot === "absent" && !params.interrupted) {
        lateChange("TabShow", () => show.doCommand());
        await retiredChange("TabShow");
      }
      show.doCommand();
      check(!tabs[1].hidden && gb.selectedTab === tabs[0] &&
        tabs[1].getAttribute(membership) === ss.getCustomTabValue(tabs[1], nonce + "-membership"),
        "only visibility changed");
      if (boot === "absent" && !params.interrupted) {
        lateChange("TabHide", () => gb.hideTab(tabs[1],undefined,{floorpSingleTab:true}));
        await retiredChange("TabHide");
        // UV-04/05/07. No running legacy controller. Exercise the actual
        // Core admission in both windows with the optional ID trial off.
        const {admitWorkspaceTabs} = ChromeUtils.importESModule(base+"feature-host/WorkspaceTabSession.sys.mjs");
        const trial = "nora.dev.workspace_tab_session";
        const firstOwner = new win.AbortController(), nextOwner = new win.AbortController();
        const label = "window "+i+" stopped Workspaces ";
        const refusal = run => {
          try { run(); } catch (error) { return error.message; }
          return "accepted";
        };
        const capture = () => JSON.stringify([
          prefs.getStringPref(store), prefs.getStringPref(config,""),
          ...normal.map(w=>[w.gBrowser.tabs.indexOf(w.gBrowser.selectedTab),Array.from(w.gBrowser.tabs,t=>[
            t.selected,t.hidden,t.pinned,t.getAttribute(membership),t.getAttribute("floorpWorkspaceLastShowId"),
            ss.getCustomTabValue(t,"hiddenBy"),ss.getCustomTabValue(t,idKey),ss.getCustomTabValue(t,nonce),
            JSON.parse(ss.getTabState(t)).entries,
          ])]),
        ]);
        try {
          prefs.setBoolPref(trial,true);
          const old = await admitWorkspaceTabs(win,firstOwner.signal);
          const offer = old.captureMove(), prior = old.observe();
          const release = old.reserveArchiveRestore(nonce);
          check(old.current && release && !prefs.getBoolPref("nora.dev.tab_session_identity",false) &&
            old.canMoveMember(prior.cursor,1,prior.tabs[1].ref),label+"old grant is live before retirement");
          firstOwner.abort();
          const active = await admitWorkspaceTabs(win,nextOwner.signal);
          const unlock = active.reserveArchiveRestore(nonce);
          const view = active.observe(), current = view.tabs[1];
          check(!old.current && old.signal.aborted && active.current && unlock &&
            active.canMoveMember(view.cursor,1,current.ref),label+"only the new owner has access");
          const before = capture();
          const member = [view.cursor,1,current.ref];
          for (const [name,run] of [
            ["observe",()=>old.observe()],
            ["capture",()=>old.captureMove()],
            ["offer",offer],
            ["changes",()=>old.changes(view.cursor)],
            ["hide",()=>old.apply(view.cursor,[current.ref])],
            ["eligibility",()=>old.canMoveMember(...member)],
            ["select",()=>old.selectMember(...member)],
            ["move",()=>old.moveMember(...member,nonce)],
            ["missing",()=>old.assignMissingMember(...member,nonce)],
            ["open",()=>old.assignOpenedMember(new win.Event("TabOpen"),nonce)],
            ["remember",()=>old.recordLastShown(view.cursor,0,view.tabs[0].ref,nonce,"switch")],
            ["split",()=>old.revealSplit(...member)],
          ]) check(refusal(run)==="RETIRED",label+name+" denied even with new references");
          release();
          old.close();
          check(old.reserveArchiveRestore(nonce+"-free")===null && old.reserveArchiveRestore(nonce)===null &&
            active.reserveArchiveRestore(nonce)===null &&
            active.current && !active.changes(view.cursor).length && gb.selectedTab===tabs[0] &&
            tabs.every((tab,j)=>gb.tabs[j]===tab) && capture()===before,
            label+"requests and late cleanup preserve grants, both tab strips, histories and annotations");
          unlock();
          let reason;
          try {
            win.dispatchEvent(new win.Event("SSWindowStateBusy"));
            check(!active.current && !active.signal.aborted,label+"restore pauses the new owner");
            reason = refusal(()=>active.captureMove());
          } finally {
            win.dispatchEvent(new win.Event("SSWindowStateReady"));
          }
          check(reason==="NOT_READY",label+"no command offered during restore ("+reason+")");
          const resume = active.captureMove(), refreshed = resume();
          check(active.current && active.canMoveMember(refreshed.cursor,1,refreshed.tabs[1].ref) &&
            refusal(resume)==="STALE" && capture()===before,label+"Ready allows a fresh one-shot command");
          const counts = [0,0];
          const plan = (ref,slot) => Object.defineProperty([""],0,{get() {
            counts[slot]++;
            return ref;
          }});
          const hide = plan(refreshed.tabs[1].ref,0);
          check(refusal(()=>active.apply(refreshed.cursor,hide,["one","two"]))==="INVALID" &&
            counts[0]===0 && capture()===before,label+"rejects over-capacity before reading a target");
          active.apply(refreshed.cursor,hide);
          check(tabs[1].hidden && gb.selectedTab===tabs[0] && active.current,label+"hides only the requested tab");
          const hidden = active.observe();
          active.apply(hidden.cursor,[],plan(hidden.tabs[1].ref,1));
          check(counts.join()==="1,1" && active.current && !tabs[1].hidden && capture()===before,
            label+"reads each hide and show reference once ("+counts.join()+") and restores both windows");
        } finally {
          firstOwner.abort();
          nextOwner.abort();
          prefs.setBoolPref(trial,false);
        }
      }
      gb.selectedTab = tabs[1];
      check(gb.selectedTab === tabs[1] && !gb.selectedTab.hidden, "recovered tab selectable");
      if (params.interrupted) {
        await until(() => tabs[1].linkedBrowser.currentURI?.spec===url(1), "recovered document loaded");
        check(gb.tabs.length===2 && tabs.every((t,j)=>gb.tabs[j]===t && coreId(t)===original[j] &&
          recordedURL(t)===url(j) && t.getAttribute(membership)===ss.getCustomTabValue(t,nonce+"-membership")),
          "reveal and selection preserve every original tab");
        check(before===await digest(ss.getWindowState(other).windows[0]),
          "recovery in one window leaves the other untouched");
      }
    }
  }
  if (boot === "managed-lost") {
    const other = normal.find(w => w !== first);
    const [a,b] = first.gBrowser.tabs;
    const [c,d] = other.gBrowser.tabs;
    const lost = b.getAttribute(membership);
    check(lost && lost !== nonce && lost !== d.getAttribute(membership) && b.hidden && d.hidden,
      "two distinct hidden workspace memberships");
    const raw = JSON.parse(prefs.getStringPref(store));
    const replacement = JSON.stringify({...raw,
      order:raw.order.filter(id=>id!==lost), data:raw.data.filter(([id])=>id!==lost)});
    prefs.setStringPref(store, replacement);
    await until(() => !b.hidden, "release a managed tab whose workspace disappeared");
    check(first.gBrowser.selectedTab === a && !a.hidden && !b.hidden && b.getAttribute(membership) === lost &&
      first.gBrowser.tabs.length === 2 && first.gBrowser.tabs[1] === b,
      "lost workspace cannot strand or relabel its tab");
    check(other.gBrowser.selectedTab === c && !c.hidden && d.hidden && other.workspacesFuncs.ownsTabVisibility(),
      "valid workspace in the other window remains hidden");
    check(prefs.getStringPref(store) === replacement, "no implicit repair of the external record");
    first.gBrowser.selectedTab = b;
    check(first.gBrowser.selectedTab === b && !b.hidden && b.getAttribute(membership) === lost,
      "orphan remains reachable with its annotation");
  } else if (["managed-dialog","managed-dialog-process","managed-dialog-peers","managed-dialog-conflict","managed-dialog-race"].includes(boot)) {
    const other=normal.find(w=>w!==first);
    const edit=w=>w.document.getElementById("workspacesManageworkspacesServicesButton");
    const visible=w=>w.document.getElementById("modal-parent-container")?.getAttribute("data-visible")==="true";
    const child=w=>w.document.getElementById("modal-child-browser")?.browsingContext?.currentWindowGlobal;
    const status=w=>[w.gBrowser.selectedTab,...w.gBrowser.tabs];
    const before=normal.map(status);
    const data=()=>JSON.stringify([store,config].map(key=>prefs.getStringPref(key,"")));
    const original=data();
    const stop=w=>{
      command(w);
      const item=w.document.getElementById("floorp-feature-recovery-suspend-visibility");
      check(item && !item.disabled,"active Workspaces has a window-local stop");
      item.doCommand();
      check(!w.workspacesFuncs.ownsTabVisibility(),"only this window releases tab visibility");
    };
    await until(()=>normal.every(w=>edit(w)?.isConnected),"both workspace commands ready");
    const [a,b]=[edit(first),edit(other)];
    const remote=!bundled || boot==="managed-dialog-process";
    const form=w=>w.document.getElementById("modal-child-browser")?.contentDocument
      ?.getElementById("dynamic-form")?.querySelector('button[type="submit"]');
    const open=async(w,button)=>{
      button.doCommand();
      await until(()=>visible(w) && child(w)?.documentURI?.spec &&
        child(w).documentURI.spec!=="about:blank" &&
        child(w).documentURI.spec===w.document.getElementById("modal-child-browser")?.getAttribute("src"),
        "workspace editor reached its document");
      const editor=child(w);
      if(remote){
        check(editor.osPid>0 && editor.osPid!==pid && !editor.isInProcess,
          "workspace form runs in a child process "+[editor.osPid,pid,editor.isInProcess].join());
      } else {
        // As in the packaged sidebar UI probe, the legacy chrome document
        // is local. This is a teardown test, with no claim of isolation.
        check(editor.isInProcess &&
          editor.documentURI.spec==="chrome://noraneko-modal-child/content/index.html",
          "packaged legacy workspace editor is a local chrome document");
        await until(()=>form(w)?.isConnected,"the workspace form is rendered");
      }
      check(!!editor.getExistingActor("NRChromeModal"),"workspace modal actor exists");
    };
    let count=0;
    const hidden=()=>count++;
    Services.obs.addObserver(hidden,"nora:modal:hide");
    try {
      if (boot==="managed-dialog-conflict") {
        const field=w=>w.document.getElementById("modal-child-browser").contentDocument
          ?.querySelector('#dynamic-form input[name="name"]');
        const rename=(w,value)=>{
          const input=field(w), win=input.ownerDocument.defaultView;
          Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype,"value").set.call(input,value);
          input.dispatchEvent(new win.Event("input",{bubbles:true}));
          input.dispatchEvent(new win.Event("change",{bubbles:true}));
        };
        const save=async w=>{
          form(w).click();
          await until(()=>!visible(w) && !form(w),"the workspace form answered");
        };
        const read=()=>JSON.parse(prefs.getStringPref(store)).data.find(([key])=>key===nonce)[1];
        const notice=w=>w.gNotificationBox.getNotificationWithValue("floorp-workspace-edit-conflict");
        for(const [index,winner] of [first,other].entries()){
          const stale=winner===first?other:first;
          const current=read().name;
          await open(first,a);
          await open(other,b);
          await until(()=>normal.every(w=>field(w)?.value===current),"both editors see the same revision");
          const revised="Saved "+index;
          rename(winner,revised);
          rename(stale,"Stale "+index);
          await save(winner);
          await until(()=>read().name===revised,"the first edit commits");
          const saved=data();
          await save(stale);
          await new Promise(resolve=>Services.tm.dispatchToMainThread(resolve));
          check(data()===saved && read().name===revised,
            "a stale second workspace edit cannot overwrite the first saved name in order "+index);
          await until(()=>notice(stale),"the affected window reports a conflict");
          check(!notice(winner) && !notice(stale).textContent.includes(revised),
            "conflict stays in the editing window and omits workspace names");
          await open(stale,edit(stale));
          await until(()=>field(stale)?.value===revised,"explicit retry reads the newer name");
          rename(stale,"Retry "+index);
          await save(stale);
          await until(()=>read().name==="Retry "+index && !notice(stale),"a current edit succeeds and clears the conflict");
        }
        check(count===6 && normal.every((w,i)=>status(w).length===before[i].length &&
          status(w).every((t,j)=>before[i][j]===t) && w.workspacesFuncs.ownsTabVisibility()),
          "both editor orders preserve every tab, selection and owner");
        // A valid terminal envelope may still carry malformed field values.
        // Change the returned value only in this synthetic editor window.
        const actor=child(first).getExistingActor("NRChromeModal");
        const query=actor.sendQuery;
        const prior=Object.getOwnPropertyDescriptor(actor,"sendQuery");
        const saved=data();
        let invalid, replies=0;
        try {
          Object.defineProperty(actor,"sendQuery",{configurable:true,async value(message,request){
            const response=await query.call(this,message,request);
            if(message!=="NRChromeModal:show" || response?.reason!=="submit") return response;
            replies++;
            return {...response,result:{...response.result,...invalid}};
          }});
          for (const fields of [{userContextId:"4294967296"},{userContextId:""},{name:7}]) {
            invalid=fields;
            const priorReplies=replies;
            await open(first,a);
            rename(first,"Must not commit");
            await save(first);
            await new Promise(resolve=>Services.tm.dispatchToMainThread(resolve));
            check(replies===priorReplies+1,"the real editor returned a synthetic invalid field");
            check(data()===saved && normal.every(w=>w.workspacesFuncs.ownsTabVisibility()),
              "malformed replies cannot corrupt the preference or release the two owners");
          }
        } finally {
          if(prior) Object.defineProperty(actor,"sendQuery",prior);
          else delete actor.sendQuery;
        }
        await open(first,a);
        rename(first,"Valid fields");
        await save(first);
        await until(()=>read().name==="Valid fields","a fresh ordinary reply still saves after malformed fields");
        check(replies===3 && count===10 && normal.every((w,i)=>status(w).length===before[i].length &&
          status(w).every((t,j)=>before[i][j]===t) && w.workspacesFuncs.ownsTabVisibility()),
          "malformed edits leave both working sessions available");
        return {checks,runtime:Services.appinfo.version};
      }
      if (boot==="managed-dialog-peers" || boot==="managed-dialog-race") {
        const sidebar=w=>w.document.getElementById("panel-sidebar-add");
        const field=(w,name)=>w.document.getElementById("modal-child-browser")?.contentDocument
          ?.querySelector('#dynamic-form input[name="'+name+'"]');
        const openSidebar=async w=>{
          sidebar(w).dispatchEvent(new w.Event("command",{bubbles:true}));
          await until(()=>visible(w) && field(w,"width")?.isConnected && !field(w,"name") && form(w),
            "Panel Sidebar add form is rendered");
        };
        const sidebarPrefs=()=>JSON.stringify(["data","config"].map(key=>
          prefs.getStringPref("floorp.panelSidebar."+key,"")));
        await until(()=>normal.every(w=>sidebar(w)?.isConnected),"two independent sidebar commands ready");
        const sidebarBefore=sidebarPrefs();
        const cancel=async w=>{
          const button=form(w)?.parentElement?.querySelector('button[type="submit"] + button[type="button"]');
          check(!!button,"sidebar still accepts cancellation");
          button.click();
          await until(()=>!visible(w) && !form(w),"sidebar settled by its own cancel command");
        };
        if (boot==="managed-dialog-race") {
          const notice=w=>w.gNotificationBox.getNotificationWithValue("floorp-workspace-editor-occupied");
          const requestSidebar=w=>sidebar(w).dispatchEvent(new w.Event("command",{bubbles:true}));
          const unchanged=()=>sidebarPrefs()===sidebarBefore && data()===original &&
            normal.every((w,i)=>status(w).length===before[i].length &&
              status(w).every((t,j)=>before[i][j]===t) && w.workspacesFuncs.ownsTabVisibility() &&
              Array.from(w.gBrowser.tabs).every(t=>t.getAttribute(membership)===ss.getCustomTabValue(t,nonce+"-membership")));
          for (const warm of [false,true]) {
            const phase=warm?"warm":"cold";
            for(const [i,w] of normal.entries()){
              const workspaceFirst=(i===0)!==warm;
              if(workspaceFirst) edit(w).doCommand();
              requestSidebar(w);
              if(!workspaceFirst) edit(w).doCommand();
            }
            await until(()=>normal.every(w=>notice(w) || form(w)),phase+" editor decision in both windows");
            check(normal.every(w=>notice(w) && !visible(w) && !form(w) &&
              !notice(w).textContent.includes(nonce)) && unchanged(),
              phase+" opposite simultaneous commands produce the same conflict before either editor is shown");
            if(!warm){
              for(const w of normal) w.gNotificationBox.removeNotification(notice(w),true);
              await until(()=>!normal.some(notice),"both notices dismissed");
            }
            await open(first,a);
            await openSidebar(other);
            check(field(first,"name")?.isConnected && field(other,"width")?.isConnected &&
              !field(first,"width") && !field(other,"name") && unchanged(),
              phase+" separate explicit retries reach both real editors in their own windows");
            await cancel(first);
            await cancel(other);
          }
          stop(first);
          await until(()=>!notice(first),"only stopped editor clears its warning");
          check(notice(other) && other.workspacesFuncs.ownsTabVisibility(),"the other warning and controller remain");
          stop(other);
          await until(()=>!normal.some(notice),"both stopped editors clear their warnings");
          check(!normal.some(visible) && !normal.some(form) && data()===original && sidebarPrefs()===sidebarBefore &&
            normal.every((w,i)=>status(w).length===before[i].length && status(w).every((t,j)=>before[i][j]===t && !t.hidden)),
            "retirement after both conflict orders leaves both sessions reachable");
          return {checks,runtime:Services.appinfo.version};
        }
        // Reverse the actual command order across windows. Sequential user
        // requests intentionally switch forms, with no implicit stop of the peer.
        await open(first,a);
        await until(()=>field(first,"name"),"Workspaces active before sidebar");
        await openSidebar(other);
        await openSidebar(first);
        await open(other,b);
        await until(()=>field(other,"name") && !field(other,"width"),"Workspaces replaced sidebar");
        const input=field(first,"width"), actor=child(first).getExistingActor("NRChromeModal");
        check(actor && child(first).isInProcess && input && !count,
          "both local chrome editors switched without hiding the overlay");
        stop(first);
        a.doCommand();
        stop(other);
        await until(()=>!visible(other) && !form(other),"only the current Workspaces form is retired");
        check(count===1 && visible(first) && field(first,"width")===input && input.isConnected &&
          child(first).getExistingActor("NRChromeModal")===actor,
          "retiring and replaying displaced Workspaces leaves the newer sidebar form and actor intact");
        await cancel(first);
        await openSidebar(other);
        await cancel(other);
        check(count===3 && sidebarPrefs()===sidebarBefore &&
          normal.every(w=>Array.from(w.gBrowser.tabs).every(t=>
            t.getAttribute(membership)===ss.getCustomTabValue(t,nonce+"-membership"))),
          "both owners can retire without changing any sidebar data or membership");
      } else {
        await open(first,a);
        await open(other,b);
        const sibling=child(other);
        other.focus();
        await until(()=>Services.focus.activeWindow===other && other.document.hasFocus(),
          "peer editing window focused before retirement");
        check(visible(first) && visible(other) && !count,"two simultaneous workspace editors");
        stop(first);
        check(!visible(first) && visible(other) && child(other)===sibling && count===1 &&
          other.workspacesFuncs.ownsTabVisibility(),"retiring one owner dismisses only its own editor");
        if (!remote) await until(()=>!form(first) && form(other)?.isConnected,
          "the exact packaged form is removed, with its peer still rendered");
        a.doCommand();
        await new Promise(resolve=>Services.tm.dispatchToMainThread(resolve));
        check(!visible(first) && visible(other) && count===1,"a retained command cannot reopen a retired form");
        check(Services.focus.activeWindow===other && other.document.hasFocus(),
          "retiring the background workspace editor leaves focus in the active window");
        stop(other);
        check(!normal.some(visible) && count===2,"the second editor also settles exactly once");
        if (!remote) await until(()=>!normal.some(form),"both packaged forms are removed");
      }
      check(data()===original && normal.every((w,i)=>status(w).length===before[i].length &&
        status(w).every((t,j)=>before[i][j]===t && !t.hidden)),
        "dialog cancellation preserves both selections, tabs and workspace data");
    } finally { Services.obs.removeObserver(hidden,"nora:modal:hide"); }
  } else if (boot === "managed-stop") {
    const other = normal.find(w => w !== first);
    const before = [store,config].map(key => prefs.getStringPref(key,""));
    const {CustomizableUI}=ChromeUtils.importESModule(
      "moz-src:///browser/components/customizableui/CustomizableUI.sys.mjs");
    const buttonId="workspaces-toolbar-button", panelId="workspacesToolbarButtonPanel";
    const tooltip="data-workspace-sync-tooltip";
    const placement=()=>JSON.stringify(CustomizableUI.getPlacementOfWidget(buttonId));
    const controls=w=>{
      const doc=w.document, button=doc.getElementById(buttonId), panel=doc.getElementById(panelId);
      const tip=doc.getElementById(button?.getAttribute(tooltip)||"");
      return {doc,button,panel,tip};
    };
    const live=({doc,button,panel,tip})=>button?.isConnected && !button.hidden && !button.disabled &&
      panel?.isConnected && tip?.isConnected && doc.getElementById(panelId)===panel &&
      doc.getElementById(buttonId)===button && button.getAttribute(tooltip)===tip.id;
    const withdrawn=({doc,button,panel,tip})=>!panel.isConnected && !doc.getElementById(panelId) &&
      !tip.isConnected && !button.hasAttribute(tooltip) && !button.hasAttribute("data-workspace-sync") &&
      !button.hasAttribute("data-has-container") && !button.hasAttribute("data-container-color") &&
      !button.style.getPropertyValue("list-style-image") &&
      (!button.isConnected || button.hidden && button.disabled);
    await until(()=>normal.every(w=>live(controls(w))),"both windows own their local toolbar controls");
    const position=placement();
    const cycle=()=>{
      const {area,position:index}=CustomizableUI.getPlacementOfWidget(buttonId);
      const tips=normal.map(w=>controls(w).tip).filter(Boolean);
      CustomizableUI.removeWidgetFromArea(buttonId);
      try {
        check(normal.every(w=>!w.document.getElementById(buttonId)) && tips.every(t=>!t.isConnected),
          "removing the shared widget releases each window's focus tooltip");
      } finally { CustomizableUI.addWidgetToArea(buttonId,area,index); }
      check(placement()===position,"restore the fixture's widget placement");
    };
    cycle();
    await until(()=>normal.every(w=>live(controls(w))),"controls follow the reinserted toolbar widget");
    const local=controls(first), sibling=controls(other);
    check(position && position!=="null" && local.button!==sibling.button && local.tip!==sibling.tip,
      "distinct window controls share a configured widget placement");
    const item = w => {
      command(w);
      return w.document.getElementById("floorp-feature-recovery-suspend-visibility");
    };
    const gb = first.gBrowser;
    const [a,b] = gb.tabs;
    const stale = item(first);
    const current = item(first);
    check(stale && !stale.isConnected && current && !current.disabled,
      "Core offers a local stop for the managed policy");
    stale.doCommand();
    check(b.hidden && first.workspacesFuncs.ownsTabVisibility(), "detached stop cannot release a policy");
    // UV-05. Retire this owner while its real archive lookup is in flight.
    // A null result alone cannot prove the old owner wrote no snapshot.
    const {archiveWorkspace, captureWorkspaceSnapshot} = first.workspacesFuncs;
    const workspace = b.getAttribute(membership);
    const linkMenu = w=>w.document.getElementById("context_openInWorkspace");
    const linkPopup = first.document.getElementById("context_openInWorkspace_popup");
    const linkTarget = "floorp.workspaces.link.target."+encodeURIComponent(workspace);
    const populate = () => {
      linkPopup.dispatchEvent(new first.Event("popupshowing"));
      return Array.from(linkPopup.children).find(el=>el.getAttribute("data-floorp-context-menu-key")===linkTarget);
    };
    const localMenu = linkMenu(first), siblingMenu = linkMenu(other);
    const localMenus = workspaceMenus(first), siblingMenus = workspaceMenus(other);
    check([...localMenus,...siblingMenus].every(el=>el?.isConnected), "all active workspace menus are present");
    const detached = populate(), oldLink = populate();
    check(localMenu?.isConnected && siblingMenu?.isConnected && oldLink?.isConnected,
      "the managed windows have independent workspace link menus");
    check(detached && !detached.isConnected && detached!==oldLink, "reopening the popup replaces its commands");
    runLink(detached);
    check(gb.tabs.length===2 && gb.selectedTab===a && gb.tabs[1]===b,
      "a superseded workspace link command cannot create a background tab");
    const directory = PathUtils.join(profile, "workspaces", "archive");
    const io = Components.utils.getGlobalForObject(archiveWorkspace).IOUtils;
    const exists = Object.getOwnPropertyDescriptor(io, "exists");
    check(typeof exists?.value === "function" && !await io.exists(directory) &&
      (await captureWorkspaceSnapshot(workspace))?.tabs.length === 1,
      "the active window can capture its sole member before the first archive");
    let stopped = false, revoked = false, writes;
    async function intercept(path) {
      const found = await exists.value.apply(this, arguments);
      if (path === directory && !stopped) {
        check(!found && current.isConnected && !current.disabled &&
          first.workspacesFuncs.ownsTabVisibility(), "first lookup precedes local stop");
        // Stop from the previous membership lookup. A remove followed by
        // setting the old value would escape a before/after value check.
        const descriptor=Object.getOwnPropertyDescriptor(a,"getAttribute");
        const read=a.getAttribute;
        const watch=new first.MutationObserver(()=>{});
        watch.observe(gb.tabContainer,{subtree:true,attributes:true,
          attributeFilter:[membership,"floorpWorkspaceLastShowId"]});
        try {
          Object.defineProperty(a,"getAttribute",{configurable:true,value(name){
            const result=read.call(this,name);
            if(!stopped && name===membership) {
              stopped=true;
              current.doCommand();
              revoked=!first.workspacesFuncs.ownsTabVisibility();
            }
            return result;
          }});
          first.workspacesFuncs.changeWorkspace(workspace);
          writes=watch.takeRecords().map(e=>e.attributeName);
        } finally {
          watch.disconnect();
          if(descriptor)Object.defineProperty(a,"getAttribute",descriptor);
          else delete a.getAttribute;
        }
      }
      return found;
    }
    try {
      Object.defineProperty(io, "exists", {...exists, value:intercept});
      check(await archiveWorkspace(workspace) === null && stopped,
        "the pending archive did not commit after retirement");
      check(revoked && writes,"the window retired during the previous membership lookup");
      check(!writes.length,"no annotation write across a local stop: "+writes.join());
    } finally {
      Object.defineProperty(io, "exists", exists);
    }
    check(!a.hidden && !b.hidden && gb.selectedTab === a && !first.workspacesFuncs.ownsTabVisibility(),
      "Core releases this window's managed tabs without changing selection");
    check(await archiveWorkspace(workspace) === null && await captureWorkspaceSnapshot(workspace) === null &&
      !await io.exists(directory) && !(await other.workspacesFuncs.listArchivedWorkspaces()).length,
      "neither the pending archive nor a replay wrote a directory or snapshot");
    first.workspacesFuncs.changeWorkspace(b.getAttribute(membership));
    check(gb.tabs.length === 2 && gb.tabs[0] === a && gb.tabs[1] === b &&
      !a.hidden && !b.hidden && gb.selectedTab === a &&
      [a,b].every(t => t.getAttribute(membership) === ss.getCustomTabValue(t,nonce+"-membership")),
      "the stopped controller cannot select, hide or replace tabs");
    runLink(oldLink);
    check(gb.tabs.length===2 && gb.selectedTab===a && gb.tabs[1]===b,
      "retained workspace link command cannot open a tab after local stop");
    check(!localMenu.isConnected && !linkMenu(first) && siblingMenu.isConnected && linkMenu(other)===siblingMenu,
      "local stop removes only this window's workspace link menu");
    check(localMenus.every(el=>!el.isConnected) && workspaceMenus(first).every(el=>!el) &&
      workspaceMenus(other).every((el,i)=>el===siblingMenus[i] && el.isConnected),
      "the tab and toolbar menus follow the same window lifetime as the link menu");
    check(withdrawn(local) && live(sibling) && placement()===position,
      "local stop releases the toolbar, tooltip and panel without moving or muting the peer "+
      [local.panel.isConnected,local.tip.isConnected,local.button.hidden,local.button.disabled,live(sibling)].join());
    cycle();
    const retired=controls(first), reattached=controls(other);
    check(!retired.tip && !retired.panel &&
      (!retired.button || retired.button.hidden && retired.button.disabled) &&
      live(reattached) && reattached.panel===sibling.panel && reattached.tip!==sibling.tip,
      "a later customization reattaches only the surviving window");
    check(!item(first) && item(other) && other.workspacesFuncs.ownsTabVisibility() &&
      other.gBrowser.tabs[1].hidden && other.gBrowser.selectedTab === other.gBrowser.tabs[0],
      "only the other window retains authority and its own stop command");
    check(prefs.getBoolPref("floorp.workspaces.enabled") &&
      prefs.getBoolPref("nora.dev.workspace_tab_session") &&
      [store,config].every((key,i) => prefs.getStringPref(key,"") === before[i]),
      "a window stop changes no feature choice or stored workspace data");
    const peer = other.gBrowser;
    const originals = Array.from(peer.tabs);
    const siblingPopup = other.document.getElementById("context_openInWorkspace_popup");
    siblingPopup.dispatchEvent(new other.Event("popupshowing"));
    const activeLink = Array.from(siblingPopup.children).find(el=>el.getAttribute("data-floorp-context-menu-key")===linkTarget);
    check(activeLink?.isConnected && !activeLink.disabled,"the sibling still offers the target workspace");
    runLink(activeLink,other);
    const added = Array.from(peer.tabs).filter(tab=>!originals.includes(tab));
    check(added.length===1 && peer.selectedTab===originals[0] && originals.every(t=>peer.tabs.includes(t)) &&
      added[0].getAttribute(membership)===workspace && added[0].hidden, "the surviving link command opens one background member");
    await until(()=>added[0].linkedBrowser.currentURI?.spec===url(2), "the live link loads the requested document");
    check(gb.tabs.length===2 && gb.selectedTab===a && !a.hidden && !b.hidden,
      "sibling navigation does not reactivate the stopped workspace");
    const stopPeer = item(other);
    siblingPopup.dispatchEvent(new other.Event("popupshowing"));
    const nextLink = Array.from(siblingPopup.children).find(el=>el.getAttribute("data-floorp-context-menu-key")===linkTarget);
    check(nextLink?.isConnected && stopPeer?.isConnected && !stopPeer.disabled,
      "the next link command and local stop are both available");
    let duringOpen;
    const stopDuringOpen = event => {
      const tab = event.target;
      stopPeer.doCommand();
      duringOpen = {tab,member:tab.getAttribute(membership),load:peer.floorpTabLoadToken(tab),
        retired:!other.workspacesFuncs.ownsTabVisibility()};
    };
    peer.tabContainer.addEventListener("TabOpen",stopDuringOpen,{once:true});
    try {
      runLink(nextLink,other);
    } finally {
      peer.tabContainer.removeEventListener("TabOpen",stopDuringOpen);
    }
    check(duringOpen?.retired && duringOpen.load && duringOpen.member===nonce && peer.tabs.length===4 &&
      peer.tabs.includes(duringOpen.tab), "the peer stops synchronously inside the real TabOpen");
    check(duringOpen.tab.getAttribute(membership)===duringOpen.member &&
      peer.floorpTabLoadToken(duringOpen.tab)===duringOpen.load && !duringOpen.tab.hidden,
      "retirement during TabOpen prevents both link reassignment and navigation");
    check(peer.selectedTab===originals[0] && [...originals,...added].every(tab=>peer.tabs.includes(tab) && !tab.hidden) &&
      added[0].getAttribute(membership)===workspace && added[0].linkedBrowser.currentURI?.spec===url(2),
      "the stopped peer keeps its original members and the successful link");
    check(withdrawn(local) && withdrawn(sibling) && withdrawn(reattached) && placement()===position,
      "retiring the last window leaves no active controls and keeps the shared placement");
  } else if (boot === "managed-link") {
    const gb = first.gBrowser, [a,b] = gb.tabs;
    const workspace = b.getAttribute(membership);
    const popup = first.document.getElementById("context_openInWorkspace_popup");
    const target = "floorp.workspaces.link.target."+encodeURIComponent(workspace);
    const open = during => {
      popup.dispatchEvent(new first.Event("popupshowing"));
      const next = Array.from(popup.children).find(el=>el.getAttribute("data-floorp-context-menu-key")===target);
      check(next?.isConnected && !next.disabled && gb.selectedTab===a && b.hidden, "current link command and selection");
      let tab, failure;
      const claimed = event => {
        tab=event.target;
        try { during(tab); } catch(error) { failure=error; }
      };
      gb.tabContainer.addEventListener("TabOpen",claimed,{once:true});
      try { runLink(next); } finally { gb.tabContainer.removeEventListener("TabOpen",claimed); }
      if (failure) throw failure;
      check(tab && !tab.closing && tab.isConnected && gb.tabs.includes(tab),
        "a tab claimed during the command remains available");
      return tab;
    };
    let load;
    const redirected = open(tab=>{
      tab.linkedBrowser.loadURI(Services.io.newURI(url(3)),{
        triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()
      });
      load=gb.floorpTabLoadToken(tab);
    });
    check(load && gb.floorpTabLoadToken(redirected)===load && redirected.getAttribute(membership)===nonce,
      "a newer load during TabOpen keeps its tab and membership");
    await until(()=>redirected.linkedBrowser.currentURI?.spec===url(3),"the competing document loads");
    const claimed = open(tab=>{
      ss.setCustomTabValue(tab,"hiddenBy","other-owner");
      load=gb.floorpTabLoadToken(tab);
    });
    check(load && gb.floorpTabLoadToken(claimed)===load && claimed.getAttribute(membership)===nonce &&
      ss.getCustomTabValue(claimed,"hiddenBy")==="other-owner",
      "a competing claim prevents reassignment and navigation");
    const changed = open(tab=>{
      tab.setAttribute(membership,"unresolved");
      load=gb.floorpTabLoadToken(tab);
    });
    check(load && gb.floorpTabLoadToken(changed)===load && changed.getAttribute(membership)==="unresolved",
      "unrecognized membership written by a TabOpen listener is not overwritten");
    let restore, attempted=false;
    try {
      const taken = open(tab=>{
        const browser=tab.linkedBrowser, desc=Object.getOwnPropertyDescriptor(browser,"loadURI");
        restore=()=>{if(desc)Object.defineProperty(browser,"loadURI",desc);else delete browser.loadURI;};
        Object.defineProperty(browser,"loadURI",{configurable:true,value() {
          attempted=true;
          browser.userTypedValue="new input";
          gb.selectedTab=tab;
          throw new Error("test navigation refused");
        }});
      });
      check(attempted && gb.selectedTab===taken && taken.linkedBrowser.userTypedValue==="new input",
        "a rejected navigation does not discard a selected or edited tab");
    } finally {
      restore?.();
    }
    check(gb.tabs.length===6 && gb.tabs.includes(a) && gb.tabs.includes(b) &&
      redirected.linkedBrowser.currentURI?.spec===url(3) && first.workspacesFuncs.ownsTabVisibility(),
      "independent refusals retain the session and original tabs");
  } else if (boot==="managed-capacity") {
    const second=normal.find(w=>w!==first);
    const third=first.OpenBrowserWindow();
    await until(()=>ready(third) && third.workspacesFuncs?.ownsTabVisibility(),
      "three managed archive readers");
    const callers=[first,second,third].map(w=>w.workspacesFuncs);
    const before=prefs.getStringPref(store);
    const originals=[first,second,third].map(w=>Array.from(w.gBrowser.tabs));
    const ids=Array.from({length:10},()=>first.crypto.randomUUID());
    const targets=ids.map(id=>PathUtils.join(profile,"workspaces","archive",id+".json"));
    const reads=[],pending=[],reset=[];
    let unblock;
    const gate=new Promise(r=>{unblock=r;});
    try {
      for(const io of new Set(callers.map(api=>Components.utils.getGlobalForObject(api.archiveWorkspace).IOUtils))) {
        const desc=Object.getOwnPropertyDescriptor(io,"readJSON");
        async function hold(path) {
          const n=targets.indexOf(path);
          if(n<0) return desc.value.apply(this,arguments);
          reads.push(n);
          if(n<8) await gate;
          throw new Error("controlled unavailable archive");
        }
        Object.defineProperty(io,"readJSON",{...desc,value:hold});
        reset.push(()=>Object.defineProperty(io,"readJSON",desc));
      }
      for(let i=0;i<4;i++) pending.push(callers[0].restoreArchivedWorkspace(ids[i]));
      check(reads.join()==="0,1,2,3","four reads pending in one window");
      check(await callers[0].restoreArchivedWorkspace(ids[8])===null && reads.length===4,
        "a fifth request from the same window is refused before I/O");
      for(let i=4;i<8;i++) pending.push(callers[1].restoreArchivedWorkspace(ids[i]));
      check(reads.join()==="0,1,2,3,4,5,6,7" &&
        await callers[2].restoreArchivedWorkspace(ids[9])===null && reads.length===8,
        "eight pending restores leave no additional profile slot");
      command(second);
      const stop=second.document.getElementById("floorp-feature-recovery-suspend-visibility");
      check(stop?.isConnected && !stop.disabled && originals[1][1].hidden,
        "the Core control is available while profile admission is full");
      stop.doCommand();
      check(!callers[1].ownsTabVisibility() && !originals[1][1].hidden &&
        await callers[2].restoreArchivedWorkspace(ids[9])===null && reads.join()==="0,1,2,3,4,5,6,7,9",
        "stopping one window immediately allows a third window to reach I/O");
      unblock();
      check((await Promise.all(pending)).every(value=>value===null) &&
        await callers[0].restoreArchivedWorkspace(ids[8])===null && reads.at(-1)===8,
        "failed reads release the original window's slots");
      check(prefs.getStringPref(store)===before && [first,second,third].every((w,i)=>
        w.gBrowser.tabs.length===originals[i].length && w.gBrowser.selectedTab===originals[i][0] &&
        originals[i].every((t,j)=>w.gBrowser.tabs[j]===t)) && originals[0][1].hidden &&
        callers[0].ownsTabVisibility() && callers[2].ownsTabVisibility(),
        "no archive was published and the other windows retain their own authority");
    } finally {
      unblock();
      for(const cleanup of reset.reverse())cleanup();
      await Promise.allSettled(pending);
      third.close();
    }
  } else if (boot==="managed-write") {
    const gb=first.gBrowser, [a,b]=gb.tabs, api=first.workspacesFuncs;
    const old=b.getAttribute(membership);
    const before=prefs.getStringPref(store), label=ss.getCustomTabValue(b,nonce);
    ss.setCustomTabValue(b,nonce+"-unicode","作業🦊");
    await until(()=>b.linkedBrowser.currentURI?.spec===url(1) && !b.hasAttribute("busy"),
      "stable archive source before the I/O fault");
    await TabStateFlusher.flushWindow(first);
    const directory=PathUtils.join(profile,"workspaces","archive");
    const io=Components.utils.getGlobalForObject(api.archiveWorkspace).IOUtils;
    const write=Object.getOwnPropertyDescriptor(io,"writeJSON");
    check(typeof write?.value==="function" && old && b.hidden && label,"archive fault control");
    for(const mode of ["short","changed"]) {
      let remaining=1, actual, report;
      async function fault(path,record,options) {
        if(!path.startsWith(directory) || !remaining) return write.value.apply(this,arguments);
        remaining--;
        const expected=JSON.stringify(record);
        const data=mode==="changed"?JSON.parse(expected.replace(JSON.stringify(label),JSON.stringify(label[0]+"-9"))):record;
        const n=await write.value.call(this,path,data,options);
        actual=await io.readUTF8(path);
        const size=new TextEncoder().encode(expected).length;
        const count=typeof n==="number"?n:n?.size;
        report=mode==="short"?(typeof n==="number"?n-1:{...n,size:count-1}):n;
        check(count===size && (mode==="changed")===(actual!==expected) && actual.includes("作業🦊"),
          "controlled "+mode+" archive write in "+size+" UTF-8 bytes with "+(typeof n==="number"?"numeric":"object")+" result");
        return report;
      }
      let result;
      try {
        Object.defineProperty(io,"writeJSON",{...write,value:fault});
        result=await api.archiveWorkspace(old);
      } finally { Object.defineProperty(io,"writeJSON",write); }
      check(!remaining && actual && (typeof report==="number"?report:report?.size)>0,"real "+mode+" write was exercised");
      check(result===null && api.isWorkspaceID(old) && gb.tabs.length===2 && gb.tabs[0]===a && gb.tabs[1]===b &&
        !b.closing && b.hidden && gb.selectedTab===a && ss.getCustomTabValue(b,nonce)===label &&
        b.getAttribute(membership)===old && prefs.getStringPref(store)===before,
        mode+" archive cannot close or delete the original workspace");
    }
    const good=await api.archiveWorkspace(old);
    check(good && !api.isWorkspaceID(old),"a confirmed archive can still commit after both refusals");
    await until(()=>!b.isConnected && gb.tabs.length===1 && gb.selectedTab===a,
      "only the confirmed archive closed its member");
  } else if (params.archive) {
    const gb=first.gBrowser, [a,b]=gb.tabs;
    const api=first.workspacesFuncs, other=normal.find(w=>w!==first), peer=other.gBrowser;
    const selected=peer.selectedTab, others=Array.from(peer.tabs);
    const id=t=>ss.getCustomTabValue(t,idKey);
    const original=[a,b,...others];
    await until(()=>original.every(t=>id(t).startsWith("v1:")), "trial identities before archiving");
    const keys=original.map(id);
    check(new Set(keys).size===4,"each source has its own identity");
    const old=b.getAttribute(membership), custom=ss.getCustomTabValue(b,nonce);
    if (boot==="managed-collision") {
      const records=JSON.parse(prefs.getStringPref(store));
      const source=records.data.find(([key])=>key===old)[1];
      Object.assign(source,{icon:"🦊",userContextId:1});
      prefs.setStringPref(store,JSON.stringify(records));
    }
    api.changeWorkspace(old);
    await until(()=>gb.selectedTab===b && b.linkedBrowser.currentURI?.spec===url(1) && !b.hasAttribute("busy"),
      "archive source selected and loaded");
    // The about:robots icon can arrive after busy clears. A changed
    // SessionStore image during the write correctly vetoes tab closure.
    await until(()=>!!JSON.parse(ss.getTabState(b)).image, "archive source has its page icon");
    await TabStateFlusher.flushWindow(first);
    const capture=await api.captureWorkspaceSnapshot(old);
    check(capture?.tabs.length===1 && capture.tabs[0].state?.extData?.[nonce]===custom &&
      !JSON.stringify(capture).includes(idKey) && keys.every(k=>!JSON.stringify(capture).includes(k)),
      "exported capture excludes Core identity while retaining custom state");
    const saved=await api.archiveWorkspace(old);
    const files=await api.listArchivedWorkspaces();
    check(saved && files.length===1 && files[0].archiveId===saved && files[0].tabCount===1,
      "one ordinary archive was committed before closing the source");
    await until(()=>!b.isConnected && gb.tabs.length===1 && gb.selectedTab===a && !a.hidden,
      "the source closed and fallback is available");
    const file=files[0].filePath, bytes=await IOUtils.readUTF8(file);
    check(!bytes.includes(idKey) && keys.every(k=>!bytes.includes(k)) &&
      JSON.parse(bytes).snapshot.tabs[0].state.extData[nonce]===custom,
      "on-disk archive is portable and retains custom state");
    if (boot==="managed-epoch") {
      const io=Components.utils.getGlobalForObject(api.archiveWorkspace).IOUtils;
      const before=prefs.getStringPref(store);
      const directory=PathUtils.parent(file);
      const duplicate=PathUtils.join(directory,nonce+".json");
      let copied=false;
      try {
        // Close a list while it has one archive in flight, then reopen it
        // against a second, independent inventory before releasing the read.
        const doc=first.document;
        const toggle=doc.getElementById("workspacesRestoreWorkspaceButton");
        const content=doc.getElementById("workspacesPopupContent");
        const rows=()=>Array.from(content.querySelectorAll(".workspaceRestoreItem"));
        const restoring=()=>content.getAttribute("data-restore-mode")==="true";
        const read=Object.getOwnPropertyDescriptor(io,"readJSON");
        const held=Promise.withResolvers(), returned=Promise.withResolvers();
        let blocked=false;
        async function delay(path) {
          const result=await read.value.apply(this,arguments);
          if(path===file && !blocked) {
            blocked=true;
            await held.promise;
            returned.resolve();
          }
          return result;
        }
        try {
          check(toggle?.isConnected && !restoring(),"archive toolbar starts in the workspace view");
          Object.defineProperty(io,"readJSON",{...read,value:delay});
          toggle.doCommand();
          await until(()=>blocked && restoring(),"older archive list paused after reading its one file");
          toggle.doCommand();
          check(!restoring(),"closing an in-flight list returns to workspace commands");
          await IOUtils.copy(file,duplicate,{noOverwrite:true});
          copied=true;
          toggle.doCommand();
          await until(()=>restoring() && rows().length===2,"new listing shows both archive entries");
          const visible=rows();
          held.resolve();
          await returned.promise;
          await new Promise(resolve=>Services.tm.dispatchToMainThread(resolve));
          check(restoring() && rows().length===2 && visible.every((row,i)=>rows()[i]===row && row.isConnected),
            "an obsolete read cannot replace the newer list or its current commands");
          toggle.doCommand();
          check(!restoring() && !rows().length && gb.selectedTab===a && prefs.getStringPref(store)===before,
            "closing the new list preserves the current workspace");
          // A detached row still carries the same public archive ID as
          // a new row. Neither old action may cross the service boundary.
          const buttons=row=>[row.querySelector(".workspaceRestoreItemButton"),
            row.querySelector(".workspaceRestoreDeleteButton")];
          const stale=buttons(visible[0]);
          check(stale.every(button=>button && !button.isConnected),"retained archive commands detached");
          toggle.doCommand();
          await until(()=>restoring() && rows().length===2,"fresh rows for the same archive IDs");
          const exists=Object.getOwnPropertyDescriptor(io,"exists");
          async function click(button) {
            const calls=[];
            const intercept=(name,descriptor)=>function(path) {
              if (path!==file && path!==duplicate) return descriptor.value.apply(this,arguments);
              calls.push(name);
              // Observe the real, synchronous entry into IOUtils. Neither
              // the old command nor the positive control may change a file.
              return Promise.resolve(name==="exists"?false:null);
            };
            try {
              Object.defineProperty(io,"readJSON",{...read,value:intercept("readJSON",read)});
              Object.defineProperty(io,"exists",{...exists,value:intercept("exists",exists)});
              button.dispatchEvent(new first.MouseEvent("click",{bubbles:true,cancelable:true}));
            } finally {
              Object.defineProperty(io,"readJSON",read);
              Object.defineProperty(io,"exists",exists);
            }
            await new Promise(resolve=>Services.tm.dispatchToMainThread(resolve));
            return calls;
          }
          for (const [index,method] of ["readJSON","exists"].entries()) {
            const now=rows();
            const old=await click(stale[index]);
            check(!old.length && now.length===2 && now.every((row,i)=>rows()[i]===row && row.isConnected),
              "detached "+method+" never reaches archive I/O or changes the new list: "+old.join());
            const control=await click(buttons(now[0])[index]);
            check(control.join()===method,"current archive command reaches only "+method);
            await until(()=>!now[0].isConnected && rows().length===2,"current control has refreshed the list");
          }
          toggle.doCommand();
          check(!restoring() && await IOUtils.readUTF8(file)===bytes && await IOUtils.readUTF8(duplicate)===bytes &&
            gb.tabs.length===1 && gb.selectedTab===a && prefs.getStringPref(store)===before,
            "paired archive controls preserve the original files, workspace and selection");
        } finally {
          held.resolve();
          Object.defineProperty(io,"readJSON",read);
        }
        // Stall two consecutive openings at the first directory lookup.
        // Further toggles must stay usable without adding requests or rows.
        const pending=Promise.withResolvers(), done=Promise.withResolvers();
        const exists=Object.getOwnPropertyDescriptor(io,"exists");
        const children=Object.getOwnPropertyDescriptor(io,"getChildren");
        let started=0, resumed=0, enumerations=0;
        async function delayDirectory(path) {
          if(path!==directory) return exists.value.apply(this,arguments);
          started++;
          await pending.promise;
          if(++resumed===2) done.resolve();
          return true;
        }
        try {
          Object.defineProperty(io,"exists",{...exists,value:delayDirectory});
          Object.defineProperty(io,"getChildren",{...children,value:function(path) {
            if(path===directory) enumerations++;
            return children.value.apply(this,arguments);
          }});
          toggle.doCommand();
          toggle.doCommand();
          toggle.doCommand();
          const status=()=>content.querySelector(".workspaceRestoreStatus")?.textContent?.trim();
          const loading=status();
          check(started===2 && restoring() && !rows().length && !!loading,"one reopening can proceed past an older stalled list");
          for(let n=0;n<32;n++) {
            toggle.doCommand();
            toggle.doCommand();
          }
          check(started===2 && !enumerations && restoring() && !rows().length &&
            content.querySelectorAll(".workspaceRestoreStatus").length===1 && status() && status()!==loading &&
            api.ownsTabVisibility() && first.gBrowser.selectedTab===a && peer.selectedTab===selected,
            "archive pressure limits starts without blocking the window or showing a permanent spinner: "+started);
          // Release the hooks, not the waiting requests. A healthy second
          // document must still be able to use its own archive view.
          Object.defineProperty(io,"exists",exists);
          const peerToggle=other.document.getElementById("workspacesRestoreWorkspaceButton");
          peerToggle.doCommand();
          await until(()=>other.document.querySelectorAll("#workspacesPopupContent .workspaceRestoreItem").length===2,
            "the peer list is independent of both stalled reads");
          peerToggle.doCommand();
          check(!resumed && started===2 && peer.selectedTab===selected && other.workspacesFuncs.ownsTabVisibility(),
            "the peer can finish before either stalled read");
          toggle.doCommand();
          pending.resolve();
          await done.promise;
          await new Promise(resolve=>Services.tm.dispatchToMainThread(resolve));
          check(!restoring() && resumed===2 && !enumerations,"dismissed reads stop before directory enumeration");
        } finally {
          pending.resolve();
          Object.defineProperty(io,"exists",exists);
          Object.defineProperty(io,"getChildren",children);
        }
        toggle.doCommand();
        await until(()=>restoring() && rows().length===2,"UI admission recovers after the pending reads drain");
        toggle.doCommand();
        check(!restoring() && !rows().length && prefs.getStringPref(store)===before,
          "the restored toolbar accepts commands without changing data");
        for (const stage of ["exists","getChildren","readJSON"]) {
          const calls=[], resets=[];
          let changed=false, result;
          try {
            for(const name of ["exists","getChildren","readJSON"]) {
              const descriptor=Object.getOwnPropertyDescriptor(io,name);
              async function intercept(path) {
                const data=await descriptor.value.apply(this,arguments);
                if (path!==directory && path!==file && path!==duplicate) return data;
                calls.push(name);
                if (!changed && name===stage) {
                  changed=true;
                  ss.setTabState(a,ss.getTabState(a));
                }
                return data;
              }
              Object.defineProperty(io,name,{...descriptor,value:intercept});
              resets.push(()=>Object.defineProperty(io,name,descriptor));
            }
            result=await api.listArchivedWorkspaces();
          } finally { for(const reset of resets)reset(); }
          const order=["exists","getChildren","readJSON"];
          check(changed && result.length===0 && api.ownsTabVisibility() &&
            calls.join()===order.slice(0,order.indexOf(stage)+1).join(),
            "no archive reads beyond "+stage+" after a completed restoration: "+calls.join());
          const fresh=await api.listArchivedWorkspaces();
          check(fresh.length===2 && [saved,nonce].every(key=>fresh.some(row=>row.archiveId===key)) &&
            gb.tabs.length===1 && gb.selectedTab===a && id(a)===keys[0] && !a.hidden &&
            peer.selectedTab===selected && others.every((t,i)=>peer.tabs[i]===t && id(t)===keys[i+2]) &&
            prefs.getStringPref(store)===before && await IOUtils.readUTF8(file)===bytes &&
            await IOUtils.readUTF8(duplicate)===bytes,
            "fresh listing after "+stage+" sees both archives without changing either window");
        }
      } finally {
        if (copied && await IOUtils.readUTF8(duplicate)===bytes) await IOUtils.remove(duplicate);
      }
      for (const step of ["load","delete","consume"]) {
        const key=step==="load"?"readJSON":"exists";
        const descriptor=Object.getOwnPropertyDescriptor(io,key);
        const events=[];
        const onState=e=>events.push(e.type+":"+api.ownsTabVisibility());
        const signals=["SSWindowStateBusy","SSWindowStateReady"];
        let changed=false, result;
        async function interrupt(path) {
          const data=await descriptor.value.apply(this,arguments);
          if (!changed && path===file) {
            changed=true;
            for(const type of signals)first.addEventListener(type,onState);
            try { ss.setTabState(a,ss.getTabState(a)); }
            finally { for(const type of signals)first.removeEventListener(type,onState); }
          }
          return data;
        }
        try {
          Object.defineProperty(io,key,{...descriptor,value:interrupt});
          result=step==="delete"?await api.deleteArchivedWorkspace(saved):await api.restoreArchivedWorkspace(saved);
        } finally { Object.defineProperty(io,key,descriptor); }
        check(changed && events.join()==="SSWindowStateBusy:false,SSWindowStateReady:true" &&
          api.ownsTabVisibility(),step+" crossed a real completed tab restore");
        check(result===(step==="delete"?false:null) && await IOUtils.exists(file) &&
          await IOUtils.readUTF8(file)===bytes,step+" cannot consume an archive from an earlier restore epoch");
        check(gb.tabs.includes(a) && id(a)===keys[0] && peer.selectedTab===selected &&
          others.every((t,i)=>peer.tabs[i]===t && id(t)===keys[i+2]),
          step+" preserves the original and peer tabs");
        if(step==="consume"){
          const copy=gb.tabs.find(t=>t!==a);
          check(gb.tabs.length===2 && copy && ss.getCustomTabValue(copy,nonce)===custom,
            "already restored work survives interrupted final confirmation");
        } else {
          check(gb.tabs.length===1 && gb.selectedTab===a && !a.hidden && prefs.getStringPref(store)===before,
            step+" leaves selection and workspaces unchanged");
        }
      }
      check(await api.deleteArchivedWorkspace(saved) && !await IOUtils.exists(file),
        "an explicit deletion from the current epoch can still remove the same archive");
      return {checks,runtime:Services.appinfo.version};
    }
    let primary;
    if (boot==="managed-collision") {
      const scope=Components.utils.getGlobalForObject(api.restoreArchivedWorkspace);
      const services=scope.Services, descriptor=Object.getOwnPropertyDescriptor(scope,"Services");
      const before=prefs.getStringPref(store);
      let calls=0, reserved=nonce;
      const uuid={generateUUID(){
        if (++calls>4) throw new Error("unbounded workspace ID retry");
        return "{"+reserved+"}";
      }};
      try {
        Object.defineProperty(scope,"Services",{
          configurable:true, value:Object.create(services,{uuid:{value:uuid}})
        });
        for(reserved of [nonce,old]) {
          calls=0;
          const result=await api.restoreArchivedWorkspace(saved);
          check(result===null && calls===4 && prefs.getStringPref(store)===before &&
            await IOUtils.readUTF8(file)===bytes,
            "repeated "+(reserved===nonce?"live":"archived")+" workspace collisions stop before creating or replacing any record"+
            " (calls="+calls+", reused="+(result===reserved)+", changed="+(prefs.getStringPref(store)!==before)+")");
        }
      } finally {
        if(descriptor) Object.defineProperty(scope,"Services",descriptor);
        else delete scope.Services;
      }
      check(scope.Services===services && prefs.getStringPref(store)===before &&
        await IOUtils.readUTF8(file)===bytes && api.getSelectedWorkspaceID()===nonce &&
        gb.tabs.length===1 && gb.selectedTab===a && id(a)===keys[0] && !a.hidden &&
        a.getAttribute(membership)===nonce && peer.selectedTab===selected &&
        others.every((t,i)=>peer.tabs[i]===t && id(t)===keys[2+i]) &&
        other.workspacesFuncs.ownsTabVisibility() && api.ownsTabVisibility(),
        "the exact archive, preference, selection and both windows survive exhausted IDs");
      const snapshot=JSON.parse(bytes).snapshot.workspace;
      check(snapshot.icon==="🦊" && snapshot.userContextId===1,
        "the archive contains non-default workspace metadata");
      const publications=[];
      const observed=()=>publications.push(JSON.parse(prefs.getStringPref(store)));
      prefs.addObserver(store,observed);
      try {
        primary=await api.restoreArchivedWorkspace(saved);
      } finally {
        prefs.removeObserver(store,observed);
      }
      const observedRecord=record=>record.data.find(([key])=>key===primary)?.[1];
      const published=publications.filter(record=>observedRecord(record) || record.order.includes(primary));
      check(primary && published.length===1 && published.every(record=>{
        const value=observedRecord(record);
        return record.order.filter(key=>key===primary).length===1 &&
          value?.name===snapshot.name && value?.icon===snapshot.icon &&
          value?.userContextId===snapshot.userContextId;
      }), "every publication includes the new record, order and restored metadata together"+
        " (publications="+published.length+", missing order="+published.filter(r=>!r.order.includes(primary)).length+
        ", missing container="+published.filter(r=>observedRecord(r)?.userContextId!==1).length+")");
    }
    if (boot==="managed-duplicate" || boot==="managed-takeover") {
      const reader=boot==="managed-takeover"?other.workspacesFuncs:api;
      const io=Components.utils.getGlobalForObject(reader.archiveWorkspace).IOUtils;
      const descriptor=Object.getOwnPropertyDescriptor(io,"readJSON");
      const before=prefs.getStringPref(store);
      let blocked=false,unblock,reads=0;
      const barrier=new Promise(r=>{unblock=r;});
      async function holdSource(path) {
        const data=await descriptor.value.apply(this,arguments);
        if (path===file && ++reads===1) {
          blocked=true;
          await barrier;
        }
        return data;
      }
      try {
        Object.defineProperty(io,"readJSON",{...descriptor,value:holdSource});
        primary=reader.restoreArchivedWorkspace(saved);
        await until(()=>blocked,"first window is reading this archive");
        if (boot==="managed-takeover") {
          command(other);
          const stop=other.document.getElementById("floorp-feature-recovery-suspend-visibility");
          check(stop?.isConnected && !stop.disabled && others[1].hidden,
            "the first owner has an independent stop");
          stop.doCommand();
          check(!other.workspacesFuncs.ownsTabVisibility() && api.ownsTabVisibility() &&
            !others[1].hidden && peer.selectedTab===selected,"only the pending owner's authority was retired");
          const acquired=await api.restoreArchivedWorkspace(saved);
          check(acquired && acquired!==old && gb.tabs.length===2 &&
            api.isWorkspaceID(acquired) && !await IOUtils.exists(file),
            "the other window can restore without awaiting the retired reader");
          const copy=gb.tabs.find(t=>t!==a);
          await until(()=>copy && id(copy).startsWith("v1:") && copy.linkedBrowser.currentURI?.spec===url(1),
            "the new owner restored the archived page");
          const after=prefs.getStringPref(store);
          unblock();
          check(await primary===null && await reader.restoreArchivedWorkspace(saved)===null &&
            !reader.ownsTabVisibility() && prefs.getStringPref(store)===after &&
            peer.tabs.length===2 && peer.selectedTab===selected &&
            others.every((t,i)=>peer.tabs[i]===t && !t.hidden && id(t)===keys[i+2]),
            "the retired read and its replay cannot publish a workspace or a tab");
          check(gb.tabs.length===2 && gb.selectedTab===copy && !copy.hidden && a.hidden && id(a)===keys[0] &&
            !keys.includes(id(copy)) && copy.getAttribute(membership)===acquired &&
            ss.getCustomTabValue(copy,nonce)===custom &&
            !await IOUtils.exists(file),"only the new owner committed, without changing other identities");
          return {checks,runtime:Services.appinfo.version};
        }
        const duplicate=await other.workspacesFuncs.restoreArchivedWorkspace(saved);
        check(duplicate===null && peer.tabs.length===others.length && peer.selectedTab===selected &&
          others.every((t,i)=>peer.tabs[i]===t && id(t)===keys[i+2]) &&
          prefs.getStringPref(store)===before && await IOUtils.readUTF8(file)===bytes,
          "the second window cannot consume the first window's pending restore");
        check(await api.restoreArchivedWorkspace(saved)===null && reads===1 && gb.tabs.length===1 &&
          gb.selectedTab===a && !a.hidden && prefs.getStringPref(store)===before,
          "repeated commands are refused before another read or focus change");
      } finally {
        unblock();
        Object.defineProperty(io,"readJSON",descriptor);
      }
    }
    if (boot==="managed-replaced") {
      const io=Components.utils.getGlobalForObject(api.archiveWorkspace).IOUtils;
      const descriptor=Object.getOwnPropertyDescriptor(io,"exists");
      const replacement=JSON.parse(bytes);
      replacement.snapshot.workspace.name="Revised";
      replacement.laterVersion={retained:true};
      const updated=JSON.stringify(replacement);
      let changed=false;
      async function replaceBeforeRemove(path) {
        const result=await descriptor.value.apply(this,arguments);
        if (path===file && result && !changed && gb.tabs.length===2) {
          await IOUtils.writeUTF8(file,updated);
          changed=true;
        }
        return result;
      }
      let result;
      try {
        Object.defineProperty(io,"exists",{...descriptor,value:replaceBeforeRemove});
        result=await api.restoreArchivedWorkspace(saved);
      } finally { Object.defineProperty(io,"exists",descriptor); }
      check(changed && gb.tabs.length===2 && gb.tabs.includes(a) && id(a)===keys[0],
        "a later archive revision arrived after restoring the member");
      check(result===null && await IOUtils.exists(file) && await IOUtils.readUTF8(file)===updated,
        "restoration cannot delete a newer archive revision");
      const restoredTab=gb.tabs.find(t=>t!==a);
      check(ss.getCustomTabValue(restoredTab,nonce)===custom && peer.selectedTab===selected &&
        others.every((t,i)=>peer.tabs[i]===t && id(t)===keys[i+2]),
        "a failed removal preserves restored work and the other window");
      return {checks, runtime:Services.appinfo.version};
    }
    if (params.archiveCut) {
      const {SessionSaver}=ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/SessionSaver.sys.mjs");
      const {SessionFile}=ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/SessionFile.sys.mjs");
      for (const w of normal) await TabStateFlusher.flushWindow(w);
      const expected={saved:custom,fallback:ss.getCustomTabValue(a,nonce),hash:await fingerprint(bytes),
        peer:await digest(ss.getWindowState(other).windows[0])};
      ss.setCustomWindowValue(first,archiveKey,JSON.stringify(expected));
      prefs.savePrefFile(null);
      await SessionSaver.run();
      const disk=JSON.parse(await IOUtils.readUTF8(SessionFile.Paths.recovery,{decompress:true}));
      const stored=disk.windows.find(w=>w.extData?.[archiveKey]===JSON.stringify(expected));
      check(disk.windows.length===2 && stored?.tabs.length===1 && stored.tabs[0].extData[nonce]===expected.fallback &&
        !stored._closedTabs?.length && disk.windows.every(w=>w.tabs.every(t=>t.extData?.[nonce]!==custom)),
        "the pre-restore checkpoint contains only the fallback and no undo copy of the archive");
      if(params.archiveCut==="archive-stored") return {checks,runtime:Services.appinfo.version,crashCheckpoint:params.archiveCut};
    }
    if (params.archiveCut==="restore-blocked") {
      const {SessionFile}=ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/SessionFile.sys.mjs");
      const {SessionSaver}=ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/SessionSaver.sys.mjs");
      const recovery=SessionFile.Paths.recovery, temp=recovery+".tmp";
      check(recovery===PathUtils.join(profile,"sessionstore-backups","recovery.jsonlz4") && !await IOUtils.exists(temp),
        "only the synthetic profile's unused recovery temp path is occupied");
      const prior=await IOUtils.readUTF8(recovery,{decompress:true});
      await IOUtils.makeDirectory(temp);
      const marker=PathUtils.join(temp,"occupied");
      await IOUtils.writeUTF8(marker,nonce);
      const topic="sessionstore-state-write-complete";
      let count=0, atReturn=0, result;
      const observer=()=>{count++;};
      Services.obs.addObserver(observer,topic);
      try {
        result=await api.restoreArchivedWorkspace(saved);
        atReturn=count;
        // Isolate the Runtime's receipt even on builds that do not yet
        // request a write while restoring. Skip this control when the writer already ran.
        if(!count)await SessionSaver.run();
        const recovered=await IOUtils.exists(recovery)?recovery:SessionFile.Paths.recoveryBackup;
        check(count>0 && await IOUtils.readUTF8(marker)===nonce &&
          await IOUtils.readUTF8(recovered,{decompress:true})===prior,
          "write completion with a blocked temporary file left the previous data on disk, notifications at return "+atReturn);
      } finally {
        Services.obs.removeObserver(observer,topic);
        if(await IOUtils.readUTF8(marker)===nonce) {
          await IOUtils.remove(marker);
          await IOUtils.remove(temp);
        }
      }
      check(result===null && gb.tabs.length===2 && gb.tabs.includes(a) &&
        ss.getCustomTabValue(gb.tabs.find(t=>t!==a),nonce)===custom &&
        await IOUtils.exists(file) && await IOUtils.readUTF8(file)===bytes,
        "a missing session receipt preserves the original archive and the live copy");
      return {checks,runtime:Services.appinfo.version,crashCheckpoint:params.archiveCut};
    }
    const restored=await (primary ?? api.restoreArchivedWorkspace(saved));
    check(restored && restored!==old && api.isWorkspaceID(restored) && !api.isWorkspaceID(old) &&
      gb.tabs.length===2 && gb.tabs.includes(a),"restore completes into a fresh workspace");
    const copy=gb.tabs.find(t=>t!==a);
    await until(()=>copy && id(copy).startsWith("v1:") && copy.linkedBrowser.currentURI?.spec===url(1),
      "restored copy gets an identity and the original page");
    check(!keys.includes(id(copy)) && copy.getAttribute(membership)===restored &&
      gb.selectedTab===copy && !copy.hidden && ss.getCustomTabValue(copy,nonce)===custom,
      "the copy has fresh identity and the expected selection, membership and custom state");
    check(id(a)===keys[0] && a.hidden && a.getAttribute(membership)===nonce &&
      others.every((t,i)=>peer.tabs[i]===t && id(t)===keys[2+i]) &&
      peer.selectedTab===selected && !selected.hidden && others[1].hidden && other.workspacesFuncs.ownsTabVisibility(),
      "archive round trip leaves fallback and sibling identities intact");
    check(!await IOUtils.exists(file) && !(await api.listArchivedWorkspaces()).length,
      "only confirmed restoration releases the archive");
    if (params.archiveCut==="session-saved") {
      const {SessionSaver}=ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/SessionSaver.sys.mjs");
      const {SessionFile}=ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/SessionFile.sys.mjs");
      await TabStateFlusher.flushWindow(first);
      const value=await digest(ss.getWindowState(first).windows[0]);
      ss.setCustomWindowValue(first,digestKey,value);
      prefs.savePrefFile(null);
      await SessionSaver.run();
      const disk=JSON.parse(await IOUtils.readUTF8(SessionFile.Paths.recovery,{decompress:true}));
      const stored=disk.windows.find(w=>w.extData?.[digestKey]===value);
      check(stored && !stored.isPrivate && stored.tabs.length===2 && await digest(stored)===value,
        "control confirms the restored window in the recovery file before exit");
    }
    if(params.archiveCut) return {checks,runtime:Services.appinfo.version,crashCheckpoint:params.archiveCut};
  } else if (managed) {
    const linkPopup = first.document.getElementById("context_openInWorkspace_popup");
    linkPopup.dispatchEvent(new first.Event("popupshowing"));
    const oldLink = linkPopup.querySelector("[data-floorp-context-menu-key]");
    check(oldLink?.isConnected && !oldLink.disabled,"a current workspace link command before global stop");
    if (boot === "managed-corrupt") {
      prefs.setStringPref(store, params.corrupt);
      await until(() => normal.every(w => !w.gBrowser.tabs[1].hidden), "release after loss of settings");
    } else prefs.setBoolPref("floorp.workspaces.enabled", false);
    runLink(oldLink);
    check(first.gBrowser.tabs.length===2,
      "retained workspace link command cannot open a tab after global stop");
    check(normal.every(w=>workspaceMenus(w).every(el=>!el)), "global stop removes every workspace menu");
    for (const w of normal) {
      check(w.gBrowser.tabs.length === 2 && Array.from(w.gBrowser.tabs).every(t =>
        !t.hidden && t.getAttribute(membership) === ss.getCustomTabValue(t, nonce + "-membership")),
        "Core released hidden tabs and preserved every membership");
      check(w.gBrowser.selectedTab === w.gBrowser.tabs[0], "release preserved selection");
    }
  }
  if (params.orphan) check(prefs.getStringPref(store) === params.orphan, "empty store with existing tab membership preserved");
  if (params.corrupt) check(prefs.getStringPref(store) === params.corrupt, "unreadable store unchanged");
  if (params.incompatible) check(prefs.getStringPref(config) === params.incompatible, "incompatible config unchanged");
  if (seed) check(JSON.parse(prefs.getStringPref(store)).data.length === 3, "legacy v4 and new workspaces coexist");
  if (params.interrupted && seed) {
    const {SessionSaver} = ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/SessionSaver.sys.mjs");
    const {SessionFile} = ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/SessionFile.sys.mjs");
    prefs.savePrefFile(null);
    for (const w of normal) await TabStateFlusher.flushWindow(w);
    await SessionSaver.run();
    const recovery = JSON.parse(await IOUtils.readUTF8(SessionFile.Paths.recovery,{decompress:true}));
    const expected = new Set(normal.map(w=>ss.getCustomWindowValue(w,digestKey)));
    check(expected.size===2 && recovery.windows.length===2 && identities.size===4, "two independent checkpoints");
    for (const w of recovery.windows) {
      const value = await digest(w);
      check(!w.isPrivate && w.extData?.[digestKey]===value && expected.delete(value),
        "exact ordinary checkpoint in recovery file");
    }
    return {checks,runtime:Services.appinfo.version,target:params.target,crashCheckpoint:"saved-workspaces"};
  }
`;

type WorkspaceStages = ReturnType<Parameters<typeof runNativeQA>[2]>;

export function workspacePlan(
  nonce: string,
  args: readonly string[],
): WorkspaceStages {
  if (args[0] === "--archive-interrupted") {
    const cuts = [
      "archive-stored",
      "session-saved",
      "restore-returned",
      "restore-blocked",
    ];
    const requested = args.slice(1);
    if (requested.some((name) => !cuts.includes(name))) {
      throw new Error("Unknown archive checkpoint");
    }
    const [seed, restoring, absent] = workspacePlan(nonce, [
      "managed-archive",
      "absent",
    ]);
    const prefs = {
      ...restoring.prefs,
      "browser.sessionstore.resume_from_crash": true,
      // Hold the normal periodic write past the forced exit. Do not
      // depend on undo-close as a substitute for the only archive.
      "browser.sessionstore.interval": 600000,
      "browser.sessionstore.max_tabs_undo": 0,
    };
    return [
      seed,
      ...(requested.length ? requested : cuts).flatMap((archiveCut) => [{
        ...restoring,
        prefs,
        params: { ...restoring.params, archiveCut },
        crashAfter: archiveCut,
        afterCrash: (profile: string) =>
          Deno.writeTextFile(
            profile + "/user.js",
            'user_pref("noraneko.features.enabled", ' +
              JSON.stringify(absent.prefs["noraneko.features.enabled"]) +
              ");\n",
            { create: false, append: true },
          ),
      }, {
        boot: absent.boot,
        prefs,
        restartPrevious: true,
        params: { ...absent.params, archiveCut },
      }]),
    ];
  }
  const corrupt = '{"data":';
  const orphan = JSON.stringify({
    defaultID: "00000000-0000-0000-0000-000000000000",
    data: [],
    order: [],
  });
  const incompatible = '{"manageOnBms":{"unsupported":true}}';
  const enabled = (load: boolean) =>
    JSON.stringify({
      common: load ? ["./workspaces/index.ts"] : [],
      static: [],
    });
  const archive = [
    "managed-archive",
    "managed-collision",
    "managed-replaced",
    "managed-duplicate",
    "managed-takeover",
    "managed-epoch",
  ];
  const cases = [
    "managed-lost",
    "managed",
    "managed-corrupt",
    "managed-stop",
    "managed-dialog",
    "managed-link",
    "managed-archive",
    "managed-collision",
    "managed-write",
    "managed-capacity",
    "managed-replaced",
    "managed-duplicate",
    "managed-takeover",
    "managed-epoch",
    "live",
    "disabled",
    "corrupt",
    "incompatible",
    "orphan",
    "absent",
  ];
  const interrupted = args[0] === "--interrupted";
  const eligible = interrupted
    ? ["absent", "disabled", "corrupt", "incompatible", "orphan"]
    : cases;
  const requested = interrupted ? args.slice(1) : args;
  if (
    requested.some((name) =>
      !eligible.includes(name) &&
      (interrupted ||
        ![
          "managed-dialog-process",
          "managed-dialog-peers",
          "managed-dialog-race",
          "managed-dialog-conflict",
        ].includes(name))
    )
  ) {
    throw new Error("Unknown workspace acceptance case");
  }
  const stages: WorkspaceStages = [
    "seed",
    ...(requested.length ? requested : eligible),
  ]
    .map((boot) => ({
      boot,
      copySessionFromFirst: boot !== "seed",
      params: {
        archive: archive.includes(boot),
        corrupt: ["corrupt", "live", "managed-corrupt"].includes(boot)
          ? corrupt
          : null,
        orphan: boot === "orphan" ? orphan : null,
        incompatible: boot === "incompatible" ? incompatible : null,
      },
      prefs: {
        "noraneko.features.enabled":
          boot === "managed-dialog-peers" || boot === "managed-dialog-race"
            ? JSON.stringify({
              common: ["./workspaces/index.ts", "./panel-sidebar/index.ts"],
              static: [],
            })
            : enabled(boot !== "absent"),
        "floorp.workspaces.enabled": boot !== "disabled",
        "nora.dev.workspace_tab_session": boot.startsWith("managed"),
        ...(archive.includes(boot)
          ? { "nora.dev.tab_session_identity": true }
          : {}),
        ...(boot === "seed"
          ? {
            "floorp.workspaces.v4.store": JSON.stringify({
              defaultID: nonce,
              data: [[nonce, { name: "Old v4", userContextId: 0 }]],
              order: [nonce],
            }),
          }
          : {}),
        ...(boot === "corrupt"
          ? { "floorp.workspaces.v4.store": corrupt }
          : {}),
        ...(boot === "orphan" ? { "floorp.workspaces.v4.store": orphan } : {}),
        ...(boot === "incompatible"
          ? { "floorp.workspaces.v4.config": incompatible }
          : {}),
      },
    }));
  if (!interrupted) return stages;
  const [seed, ...rest] = stages;
  const settings = (stage: WorkspaceStages[number]) =>
    Object.entries(stage.prefs)
      .filter(([key]) => !key.startsWith("nora.dev."))
      .map(([key, value]) =>
        "user_pref(" + JSON.stringify(key) + ", " + JSON.stringify(value) +
        ");\n"
      )
      .join("");
  const prefs = {
    "browser.sessionstore.resume_from_crash": true,
    "nora.dev.workspace_tab_session": true,
    "nora.dev.tab_session_identity": true,
  };
  return rest.flatMap((stage) => [
    {
      boot: seed.boot,
      prefs,
      params: { ...seed.params, interrupted: true, target: stage.boot },
      crashAfter: "saved-workspaces",
      seedProfile: (profile) =>
        Deno.writeTextFile(profile + "/prefs.js", settings(seed), {
          createNew: true,
          mode: 0o600,
        }),
      // Change only the synthetic next-start feature configuration after
      // confirmed OS exit. Leave session files and the saved prefs intact.
      afterCrash: (profile) =>
        Deno.writeTextFile(profile + "/user.js", settings(stage), {
          create: false,
          append: true,
        }),
    },
    {
      boot: stage.boot,
      prefs,
      params: { ...stage.params, interrupted: true },
      restartPrevious: true,
    },
  ]);
}

if (import.meta.main) {
  const { args, assembly } = nativeQAArguments(Deno.args);
  if (
    (args.includes("managed-dialog-peers") ||
      args.includes("managed-dialog-race") ||
      args.includes("managed-dialog-conflict")) && !assembly
  ) {
    throw new Error("Use --bundled-test to inspect both local editor forms");
  }
  await runNativeQA(
    "feature-workspaces",
    workspaceScript,
    (nonce) => workspacePlan(nonce, args),
    assembly,
  );
}
