// SPDX-License-Identifier: MPL-2.0

// Linux dev or bundled test build. The ordinary window is the positive control.
// --live-update runs a separate UV-24 pair with a dedicated Findbar child.
// --host-group adds the other five dedicated hosts and their chrome
// consumers to the same update, archive and restart checks.
// Add --default-modules to either group to exercise the unfiltered chrome catalog.
// --host-group-loss repeats that group across Findbar process loss and
// quarantined restart. The five healthy children must remain unchanged.
// --process-loss also interrupts that child after rollback, then restarts.
// --browser-loss interrupts the owned browser after a saved disable and
// recovers the two ordinary tabs with both Private windows open at exit.
import {
  defaultModuleChecks,
  nativeQAArguments,
  runNativeQA,
} from "./feature_host_native_qa.ts";

export const workspacePrivateScript = String.raw`
  const { TabStateFlusher } = ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
  const store = "floorp.workspaces.v4.store";
  const config = "floorp.workspaces.v4.config";
  ${defaultModuleChecks}
  checkCatalog("ordinary window");
  const active = "floorp.workspaces.enabled";
  const bytes = () => [prefs.getStringPref(store),prefs.getStringPref(config), prefs.getBoolPref(active)];
  const snapshot = () => JSON.stringify(bytes());
  const owned = win => !!win.workspacesFuncs?.ownsTabVisibility();
  const membership = "floorpWorkspaceId";
  const resumed = params.browserLoss && params.restart;
  await until(() => owned(first) && (resumed ||
    first.gBrowser.selectedTab.getAttribute(membership) === nonce), "normal controller active");
  check(!PrivateBrowsingUtils.isWindowPrivate(first), "verified normal controller");
  const buttonId = "workspaces-toolbar-button", panelId = "workspacesToolbarButtonPanel";
  await until(() => first.document.getElementById(buttonId) && first.document.getElementById(panelId),
    "ordinary Workspaces toolbar and panel ready");
  const normal = first.workspacesFuncs;
  const original = first.gBrowser.selectedTab;
  const firstData = snapshot();
  check(Components.utils.isESModuleLoaded(base + "feature-host/WorkspaceTabSession.sys.mjs") === params.managed &&
    prefs.getBoolPref("nora.dev.workspace_tab_session") === params.managed, "normal adapter matches expected mode");
  const suspension = () => {
    const popup = first.document.getElementById("floorp-feature-recovery").querySelector("menupopup");
    popup.dispatchEvent(new first.Event("popupshowing",{bubbles:true}));
    return !!first.document.getElementById("floorp-feature-recovery-suspend-visibility");
  };
  if (!resumed) check(!suspension() && !original.hidden, "no suspension action without an owned hidden tab");
  const {featureRecovery} = ChromeUtils.importESModule(base + "BrowserGlue.sys.mjs");
  const report = () => JSON.stringify([featureRecovery.diagnostics(),featureRecovery.localDetails(),
    featureRecovery.localHistory()]);
  const keyFor = i => "pb-audit-" + nonce + "-" + i;
  const tabKey = "floorp-core-tab-id";
  const idOf = t => ss.getCustomTabValue(t,tabKey);
  const noIdentity = text => !text.includes(tabKey) &&
    !/v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i.test(text);
  const clean = text => [1,2].every(i => !text.includes(keyFor(i)));
  // Only the additional pair opts into this host. Workspaces and Split View
  // are the stateful peers, not the feature being replaced.
  const samples = [];
  const digest = async text => Array.from(new Uint8Array(await first.crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(text)))).join("-");
  const firstPage = "about:robots#first-"+nonce;
  const page = "about:robots#ordinary-audit-"+nonce;
  const currentURL = t => t.entries[(t.index || t.entries.length)-1]?.url;
  const savedState = (w,record) => digest(JSON.stringify([snapshot(),record,w.selected,
    w.tabs.map(t => [t.extData?.[tabKey], t.floorpWorkspaceId, currentURL(t), !!t.hidden])]));
  const findbarJournal = () => IOUtils.readUTF8(PathUtils.join(profile,"floorp-feature-findbar-placement","state.json"));
  let quarantineDigest;
  // This variant keeps Workspaces and both Private splits in use while
  // a real policy changes. Compare process identities, not just aggregate
  // counts: an unrelated restart must not look like a healthy neighbour.
  async function watchPeers() {
    const load = name => ChromeUtils.importESModule(base+"feature-host/"+name+".sys.mjs");
    const host = load("FeatureHost").M0FeatureHost;
    const specs = [
      ["back-button-visibility","back","BackButtonVisibility"],
      ["forward-button-visibility","forward","ForwardButtonVisibility"],
      ["multirow-newtab-placement","multirow","MultirowNewtabPlacement"],
      ["tab-strip-wheel-guard","wheel","TabStripWheelGuard"],
      ["hub-panel-menu","menu",null],
    ];
    await until(()=>featureRecovery.snapshot().length===6 &&
      featureRecovery.snapshot().every(r=>r.status===(r.id==="findbar-placement" &&
        params.processLoss && params.restart?"quarantined":"active")),
      "all six hosts reached the expected startup decision");
    const peers=[];
    for (const [id,prefix,name] of specs) {
      const instance = name ? await host["open"+name]() : await host.openHubPanelMenu(true);
      const candidates=ChromeUtils.getAllDOMProcesses().filter(p=>
        p.remoteType?.startsWith("webIsolated=https://fh-"+prefix+"-") && p.canSend);
      const [proc]=candidates;
      check(candidates.length===1 && proc.osPid>0 && proc.osPid!==pid && proc.childID>0 &&
        peers.every(p=>p.pid!==proc.osPid && p.childID!==proc.childID),id+" has its own child");
      const actor=proc.getExistingActor("NRWindowPolicyProcess");
      const read=()=>IOUtils.readUTF8(PathUtils.join(profile,"floorp-feature-"+id,"state.json"));
      const record=await read();
      const journal=JSON.parse(record);
      const version=name?"v1":"hub-menu-v1";
      check(journal.featureId===id && journal.desiredEnabled && !journal.attempt &&
        !journal.pending && !journal.blockedReason && journal.selectedHealth==="verified" &&
        journal.selectedVersion===version,id+" settled default selection");
      peers.push({id,name,instance,proc,actor,version,read,record,pid:proc.osPid,childID:proc.childID});
    }
    return async (op,active) => {
      const all=ChromeUtils.getAllDOMProcesses().filter(p=>
        /^webIsolated=https:\/\/fh-(?:[a-z]+-)?[a-f0-9-]{36}\.invalid$/.test(p.remoteType));
      const pb=windows().filter(w=>PrivateBrowsingUtils.isWindowPrivate(w));
      const tree=await ChromeUtils.requestProcInfo();
      check(tree.pid===pid && pb.length===(params.restart?0:2) && all.length===5+Number(active) &&
        load("AppMenuRegistry").getSharedAppMenuRegistry().diagnosticsForTests.connections===1,
        op+" exact child count and one ordinary HUB connection");
      const result=[];
      for(const {id,name,instance,proc,actor,read,record,version,pid:childPid,childID} of peers) {
        const live=tree.children.find(p=>p.pid===childPid);
        check(all.includes(proc) && proc.canSend && proc.osPid===childPid && proc.childID===childID &&
          live?.childID===childID && live.type==="webIsolated" && !live.windows.length &&
          "webIsolated="+live.origin===proc.remoteType && proc.getExistingActor("NRWindowPolicyProcess")===actor &&
          await actor.sendQuery("Health")===version, op+" unchanged windowless process "+id);
        check(instance.recoveryStatus==="active" && instance.evaluationCountForTests===1 &&
          instance.windowIdsForTests.length===1 && instance.windowIdsForTests[0]===instance.windowIdForTests(first) &&
          pb.every(w=>instance.windowIdForTests(w)===null && !featureRecovery.updateAction(w,id) &&
            !featureRecovery.enableAction(w,id) && !featureRecovery.rollbackAction(w,id)) &&
          clean(record) && noIdentity(record) && await read()===record,
          op+" ordinary owner and unchanged journal without Private data "+id);
        if(name) {
          const module=load(name);
          const selection=w=>{
            let value;
            module["observe"+name](w,v=>value=v)();
            return value;
          };
          check(selection(first)==="user-setting" && pb.every(w=>
            !module["usesHosted"+name](w) && selection(w)===null),
            op+" no Private publication "+id);
        }
        result.push({id,pid:childPid,childID,version});
      }
      return result;
    };
  }
  async function exerciseFindbar(inspect) {
    const id = "findbar-placement";
    const recovery = featureRecovery;
    const row = () => recovery.localDetails().find(r => r.id === id);
    const state = () => recovery.diagnostics().features.find(r => r.id === id);
    const verifyPeers=params.hostGroup?await watchPeers():null;
    check(params.managed && prefs.getBoolPref("nora.dev.findbar_placement_feature") &&
      prefs.getBoolPref("nora.dev.findbar_placement_process") && !recovery.blocked &&
      recovery.snapshot().every(r => r.id === id || r.status === (params.hostGroup?"active":"disabled")),
      params.hostGroup?"all six hosted features alongside managed workspaces":
        "only dedicated Findbar opted in alongside managed workspaces");
    const quarantined = params.processLoss && params.restart;
    await until(() => quarantined ? state()?.status === "quarantined" :
      state()?.status === "active" && row()?.resources === 1, "automatic Findbar startup");
    const {M0FeatureHost,m0PayloadEvaluationsForTests} = ChromeUtils.importESModule(base+"feature-host/FeatureHost.sys.mjs");
    const host = await M0FeatureHost.openFindbarPlacement();
    const {observeFindbarPlacement, FINDBAR_PLACEMENT_DEFINITION:{fixtures}} =
      ChromeUtils.importESModule(base+"feature-host/FindbarPlacement.sys.mjs");
    const path = PathUtils.join(profile,"floorp-feature-"+id,"state.json");
    const live = () => ChromeUtils.getAllDOMProcesses().filter(p =>
      /^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/.test(p.remoteType));
    const publications = [], expected = [];
    const stop = observeFindbarPlacement(first, value => publications.push(value));
    let owner;
    async function checkQuarantine(op) {
      await until(() => state()?.status === "quarantined" && !live().length &&
        row()?.resources === 0 && row().childScopes === 0 && row().pendingTasks === 0 &&
        row().operation === null && host.diagnostics.blockedReason, op+" process quarantine");
      const record = await IOUtils.readUTF8(path);
      const journal = JSON.parse(record);
      check(record === JSON.stringify(host.diagnostics) && journal.featureId === id &&
        journal.selectedVersion === "v1" && journal.selectedDigest === fixtures.v1.digest &&
        journal.desiredEnabled && !journal.pending && !journal.attempt &&
        journal.lastOutcome?.request.op === "rollback" && journal.lastOutcome.status === "succeeded" &&
        /^findbar-process-unavailable(:cleanup-failure)?$/.test(journal.blockedReason) &&
        state().version === "v1" && state().phase === null &&
        state().reason === (journal.blockedReason === "findbar-process-unavailable" ? "process" : "cleanup") &&
        clean(record) && clean(report()), op+" durable quarantine distinct from confirmed rollback");
      quarantineDigest = await digest(record);
      const lifecycle = host.windowLifecycleDiagnosticsForTests;
      check(!host.windowIdsForTests.length && !host.windowIdForTests(first) &&
        !lifecycle.observers && !lifecycle.pendingStartup && !lifecycle.readyWaiters &&
        !lifecycle.tracked && !lifecycle.pendingDetaches && !lifecycle.admissionTasks &&
        !lifecycle.cleanupFailures && recovery.windowPolicies(first).length===(params.hostGroup?4:0) &&
        recovery.windowPolicies(first).every(p=>p.id!==id) &&
        !recovery.updateAction(first,id) && !recovery.enableAction(first,id) && !recovery.rollbackAction(first,id) &&
        JSON.stringify(publications) === JSON.stringify([...expected,null]),
        op+" no child, registration, retained window or stale action");
      samples.push({op,version:journal.selectedVersion,revision:journal.stateRevision,
        resources:row().resources,reason:state().reason});
    }
    try {
      if (quarantined) {
        await checkQuarantine("reopen");
        check(host.evaluationCountForTests===0 &&
          m0PayloadEvaluationsForTests()===(params.hostGroup?5:0),
          "no Findbar source evaluated after quarantine");
        if (verifyPeers) samples.at(-1).peers=await verifyPeers("reopen",false);
        return;
      }
      const steps = [["startup_recovery","v1"]];
      if (inspect) {
        steps.push(["update","v2"],["disable","v2"]);
        if (!params.browserLoss) steps.push(["enable","v2"],["rollback","v1"]);
      }
      for (const [op,version] of steps) {
        const active = op !== "disable";
        const count = Number(active);
        const previous = samples.at(-1);
        if (previous) {
          if (active) {
            const run = recovery[op+"Action"](first,id);
            check(typeof run === "function", op+" offered in the ordinary window");
            await run();
          } else await recovery.disable(id);
        }
        if (owner) {
          await until(async () => !owner.canSend &&
            !(await ChromeUtils.requestProcInfo()).children.some(p =>
              p.pid === previous.pid || p.childID === previous.childID), op+" previous child exited");
          expected.push(null);
          owner = undefined;
        }
        if (active) expected.push(version === "v1" ? "top" : "browser-default");
        await until(() => state()?.status === (active ? "active" : "disabled") &&
          row()?.resources === count && row().childScopes === count &&
          row().pendingTasks === 0 && row().operation === null, op+" Findbar settled");
        const record = await IOUtils.readUTF8(path);
        const journal = JSON.parse(record);
        check(journal.featureId === id && journal.selectedVersion === version &&
          journal.selectedDigest === fixtures[version].digest && journal.selectedHealth === "verified" &&
          journal.desiredEnabled === active && !journal.pending && !journal.attempt && !journal.blockedReason &&
          journal.lastOutcome?.request.op === op && journal.lastOutcome.status === "succeeded" &&
          (!previous || (journal.lastOutcome.request.expectedRevision === previous.revision &&
            journal.stateRevision > previous.revision)) &&
          state().version === version && state().phase === "succeeded" && clean(record) && clean(report()),
          op+" exact durable choice and local diagnostics exclude both Private histories");
        check(host.windowIdsForTests.length === count && !!host.windowIdForTests(first) === active &&
          recovery.windowPolicies(first).length === count+(params.hostGroup?4:0) &&
          recovery.windowPolicies(first).filter(p=>p.id===id).length===count && JSON.stringify(publications) === JSON.stringify(expected),
          op+" exact ordinary registration and publication sequence");
        const sample = {op,version,revision:journal.stateRevision,resources:row().resources};
        const children = live();
        check(children.length === count, op+" exact number of Findbar children");
        if (active) {
          owner = children[0];
          const child = (await ChromeUtils.requestProcInfo()).children.find(p => p.pid === owner.osPid);
          check(owner.canSend && owner.osPid > 0 && owner.osPid !== pid && owner.childID > 0 &&
            child?.childID === owner.childID && child.type === "webIsolated" && !child.windows.length &&
            "webIsolated="+child.origin === owner.remoteType && samples.every(s => s.childID !== owner.childID) &&
            await owner.getExistingActor("NRWindowPolicyProcess").sendQuery("Health") === version,
            op+" fresh healthy dedicated child without browsing windows");
          sample.pid = owner.osPid;
          sample.childID = owner.childID;
        }
        samples.push(sample);
        if (inspect) await inspect(op, host, id, observeFindbarPlacement);
        if (verifyPeers) sample.peers=await verifyPeers(op,active);
      }
      if (params.processLoss) {
        const last = samples.at(-1);
        const {nsIProcessToolsService,nsIPropertyBag2} = Components.interfaces;
        const tools = Components.classes["@mozilla.org/processtools-service;1"].getService(nsIProcessToolsService);
        let abnormal = false;
        const shutdown = subject => {
          const bag = subject.QueryInterface(nsIPropertyBag2);
          if (bag.get("childID") === last.childID) abnormal = bag.get("abnormal") === true;
        };
        Services.obs.addObserver(shutdown,"ipc:content-shutdown");
        try {
          // Only the dedicated, windowless child of this harness-owned browser.
          // Reconfirm its identity after the inspection's asynchronous writes.
          const tree = await ChromeUtils.requestProcInfo();
          const child = tree.children.find(c => c.pid === last.pid);
          const current = live();
          check(tree.pid === pid && last.op === "rollback" && last.pid > 0 && last.pid !== pid &&
            child?.childID === last.childID && child.type === "webIsolated" && !child.windows.length &&
            current.length === 1 && current[0] === owner && owner.canSend &&
            owner.osPid === last.pid && owner.childID === last.childID &&
            "webIsolated="+child.origin === owner.remoteType && state().status === "active" &&
            row().resources === 1,"dedicated rollback child still owned immediately before interruption");
          tools.kill(last.pid);
          await until(async () => abnormal && !owner.canSend &&
            !(await ChromeUtils.requestProcInfo()).children.some(c =>
              c.pid === last.pid || c.childID === last.childID), "abnormal exit of the exact child");
          check(abnormal, "Gecko reported abnormal child shutdown");
        } finally {
          Services.obs.removeObserver(shutdown,"ipc:content-shutdown");
        }
        await checkQuarantine("loss");
        check(samples.at(-1).revision > last.revision, "loss recorded after the rollback");
        await inspect("loss", host, id, observeFindbarPlacement);
        if (verifyPeers) samples.at(-1).peers=await verifyPeers("loss",false);
      }
    } finally {
      stop();
    }
  }
  const archive = PathUtils.join(profile,"workspaces","archive");
  const persistedBytes = async () => {
    const files = await IOUtils.getChildren(archive);
    check(files.length===1,"only ordinary archive after shutdown");
    return await IOUtils.readUTF8(files[0]);
  };
  if (resumed) {
    const id = "findbar-placement";
    const state = () => featureRecovery.diagnostics().features.find(r => r.id === id);
    await until(() => state()?.status === "disabled", "disabled intent restored after browser loss");
    const {M0FeatureHost,m0PayloadEvaluationsForTests} =
      ChromeUtils.importESModule(base+"feature-host/FeatureHost.sys.mjs");
    const {FINDBAR_PLACEMENT_DEFINITION:{fixtures},observeFindbarPlacement} =
      ChromeUtils.importESModule(base+"feature-host/FindbarPlacement.sys.mjs");
    const host = await M0FeatureHost.openFindbarPlacement();
    const record = await findbarJournal();
    const journal = JSON.parse(record);
    let published;
    observeFindbarPlacement(first,value=>published=value)();
    check(journal.featureId===id && journal.desiredEnabled===false && journal.selectedVersion==="v2" &&
      journal.selectedDigest===fixtures.v2.digest && journal.selectedHealth==="verified" &&
      !journal.attempt && !journal.pending && !journal.blockedReason &&
      journal.lastOutcome?.request.op==="disable" && journal.lastOutcome.status==="succeeded" &&
      record===JSON.stringify(host.diagnostics) && state().phase==="succeeded" && state().version==="v2",
      "verified v2 remains disabled after an abnormal exit");
    check(!featureRecovery.blocked && m0PayloadEvaluationsForTests()===0 && published===null &&
      !host.windowIdsForTests.length && !featureRecovery.windowPolicies(first).length &&
      !ChromeUtils.getAllDOMProcesses().some(p=>p.remoteType?.startsWith("webIsolated=https://fh-")),
      "neither selected code nor the fallback starts a child or publishes");
    const gb = first.gBrowser;
    const step = nonce+"-disable";
    check(windows().length===1 && gb.tabs.length===2 && ss.getCustomWindowValue(first,"qa-step")===step,
      "only the checkpointed ordinary window reopened");
    const tabs = [...gb.tabs];
    const hidden = tabs.find(t=>t.getAttribute(membership)===nonce);
    const selected = gb.selectedTab, other = selected.getAttribute(membership);
    check(hidden && hidden!==selected && hidden.hidden && !selected.hidden && other && other!==nonce &&
      normal.getSelectedWorkspaceID()===other && suspension(),"restored both owners and the selected workspace");
    await until(() => selected.linkedBrowser.currentURI?.spec===page &&
      tabs.every(t=>idOf(t).startsWith("v1:")), "selected document and tab identities available");
    const live = JSON.parse(ss.getBrowserState());
    const before = ss.getCustomWindowValue(first,"qa-digest");
    check(live.windows.length===1 && !live.windows[0].isPrivate && before &&
      await savedState(live.windows[0],record)===before,
      "tab IDs, order, URLs, membership, visibility, selection, settings and journal match the checkpoint");
    const prefsFile = await IOUtils.readUTF8(PathUtils.join(profile,"prefs.js"));
    check(clean([record,report(),snapshot(),prefsFile,JSON.stringify(live)].join(" ")) && noIdentity(report()),
      "no Private history or diagnostic ID leak after crash recovery");
    const ids = tabs.map(idOf);
    for (const [target,tab,url] of [[nonce,hidden,firstPage],[other,selected,page]]) {
      normal.changeWorkspace(target);
      await until(() => normal.getSelectedWorkspaceID()===target && gb.selectedTab===tab &&
        !tab.hidden && tab.linkedBrowser.currentURI?.spec===url, "restored workspace usable");
      check(gb.tabs.length===2 && tabs.every((t,i)=>t===gb.tabs[i] && idOf(t)===ids[i] &&
        t.hidden===(t!==tab)) && state().status==="disabled", "workspace switch without replacing a restored tab");
    }
    return {checks,runtime:Services.appinfo.version};
  }
  if(params.restart){
    if (params.liveUpdate) await exerciseFindbar();
    const record = JSON.parse(ss.getCustomWindowValue(first,nonce));
    if (params.processLoss) {
      check(quarantineDigest && record.quarantineDigest === quarantineDigest,
        "quarantine journal unchanged across archiving, shutdown and restart");
    }
    if (params.liveUpdate) {
      check(noIdentity([await persistedBytes(),report(),snapshot()].join(" ")),
        "archive, preferences and diagnostics exclude Core IDs on reopen");
    }
    check(windows().length===1 && first.gBrowser.tabs.length===1 && normal.getSelectedWorkspaceID()===nonce,
      "only the normal window and workspace restored");
    check((await normal.listArchivedWorkspaces()).some(x=>x.archiveId===record.id && x.tabCount===1),
      "normal archive still accessible after restart");
    const disk = await IOUtils.readUTF8(PathUtils.join(profile,"prefs.js"));
    check(clean([await persistedBytes(),disk,snapshot(),ss.getBrowserState(),report()].join(" ")),
      "synthetic Private history absent after relaunch");
    return {checks, runtime:Services.appinfo.version, ...(params.liveUpdate ? {samples} : {})};
  }
  const markers = [], privateTabs = [];
  const checkPrivate = (w, phase) => {
    if (params.liveUpdate) {
      check(w.gBrowser.tabs.every(t => idOf(t)==="" &&
        !Object.hasOwn(ss.getInternalObjectState(t)??{},tabKey)),
        phase + " Private tabs have no Core identity");
    }
    check(PrivateBrowsingUtils.isWindowPrivate(w) && !w.workspacesFuncs &&
      !w.document.getElementById("floorp-feature-recovery"), phase + " Private window has no ordinary commands");
    check(!w.document.getElementById(buttonId) && !w.document.getElementById(panelId),
      phase + " no orphaned Workspaces button or panel");
    check(w.gBrowser.tabs.every(tab => !tab.hidden && !tab.hasAttribute(membership) &&
      !tab.hasAttribute("floorpWorkspaceLastShowId")), phase + " no Private workspace associations");
  };
  async function openPrivate(index) {
    const key = "nora.startup.loader";
    let started = false, completed = false;
    const changed = () => {
      const value = prefs.getStringPref(key);
      if (value === "") started = true;
      if (started && value === "loaded") completed = true;
    };
    if (!bundled) prefs.addObserver(key, changed);
    let w;
    try {
      w = first.OpenBrowserWindow({private:true});
      await until(() => bundled ? bundledReady(w) : completed && ready(w),
        "Private window completed its loader and delayed startup");
      if (bundled) check(bundledReady(w), "fresh Private window-local completion");
    } finally { if (!bundled) prefs.removeObserver(key, changed); }
    check(!prefs.getStringPref("nora.startup.error",""), "Private loader completed without error");
    checkPrivate(w, "opened");
    checkCatalog("Private window "+index);
    const marker = keyFor(index);
    markers.push(marker);
    const uri = "about:robots#" + marker;
    const principal = Services.scriptSecurityManager.getSystemPrincipal();
    const before = w.gBrowser.selectedTab;
    const tab = w.gBrowser.addTab(uri, {skipAnimation:true,triggeringPrincipal:principal});
    w.gBrowser.selectedTab = tab;
    const link = w.gBrowser.getBrowserForTab(tab);
    await until(() => link.currentURI?.spec === uri && !tab.hasAttribute("busy"), "Private page loaded");
    await TabStateFlusher.flush(link);
    await until(() => JSON.parse(ss.getTabState(tab)).entries.some(entry => entry.url === uri), "Private history is real");
    w.gBrowser.selectedTab = before;
    check(before !== tab && tab.isConnected && w.gBrowser.selectedTab === before, "Private tab switching");
    w.gBrowser.selectedTab = tab;
    check(tab.isConnected && w.gBrowser.selectedTab === tab && !tab.hidden, "Private tab reachable");
    checkPrivate(w,"navigated");
    // Closed groups use createTabsForSessionRestore even in a Private window.
    // Cover the missing-ID fallback and stale labels from a legacy controller.
    if (index === 2) {
      tab.setAttribute(membership, nonce);
      tab.setAttribute("floorpWorkspaceLastShowId", nonce);
    }
    const group = w.gBrowser.addTabGroup([tab]);
    const groupId = group.id;
    await w.gBrowser.removeTabGroup(group, {animate:false});
    await until(() => !tab.isConnected && before.isConnected, "Private group closed");
    const reopened = ss.undoCloseTabGroup(w, groupId, w);
    const restored = reopened.tabs[0];
    await until(() => restored && w.gBrowser.selectedTab === restored &&
      restored.linkedBrowser?.currentURI?.spec === uri && !restored.hasAttribute("busy"),
      "Private group restored with its actual history");
    checkPrivate(w, index === 1 ? "restored without labels" : "restored with stale labels");
    const state = JSON.parse(ss.getTabState(restored));
    check(!state.floorpWorkspaceId && !state.floorpLastShowWorkspaceId &&
      state.entries.some(entry => entry.url === uri), "Private session keeps history without workspace ownership");
    w.gBrowser.ungroupTab(restored);
    privateTabs.push({w,tab:restored,link:restored.linkedBrowser,uri});
    check(snapshot() === firstData && original === first.gBrowser.selectedTab, "ordinary workspace untouched");
    return w;
  }
  const left = await openPrivate(1);
  const right = await openPrivate(2);
  const changes = new Set();
  const watcher = {observe(_,topic,key) { changes.add(key); }};
  prefs.addObserver("floorp.splitView.", watcher);
  for (const {w,tab} of privateTabs) {
    await until(() => w.document.getElementById("floorp-split-view-styles"), "Private Split View loaded alongside Workspaces");
    const gb = w.gBrowser;
    const pair = [tab,gb.addTab("about:blank", {inBackground:true,
      triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()})];
    const split = gb.addTabSplitView(pair, {insertBefore:tab});
    await until(() => split && gb.activeSplitView === split && pair.every(t => t.splitview === split), "two visible panes");
    if (w === left) {
      const popup = w.document.getElementById("split-view-menu");
      popup.dispatchEvent(new w.Event("popupshowing",{bubbles:true}));
      const item = popup.querySelector('[data-floorp-context-menu-key="floorp.split-view.layout.vertical"]');
      check(item && !item.disabled, "layout switch available");
      item.doCommand();
      await until(() => gb.tabpanels.getAttribute("split-view-layout") === "vertical", "left layout switched");
    } else {
      check(!gb.tabpanels.hasAttribute("split-view-layout"), "Private windows start with independent layouts");
    }
    check(pair.every(t => !ss.getCustomTabValue(t, "floorp.splitViewGroupId") &&
      !ss.getCustomTabValue(t, "floorp.splitViewPaneIndex")), "no persistent pane associations");
  }
  if (params.browserLoss) {
    original.linkedBrowser.loadURI(Services.io.newURI(firstPage), {
      triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()
    });
    await until(() => original.linkedBrowser.currentURI?.spec === firstPage && !original.hasAttribute("busy"),
      "first ordinary document loaded before hiding it");
    await TabStateFlusher.flush(original.linkedBrowser);
    await until(() => currentURL(JSON.parse(ss.getTabState(original))) === firstPage,"first document recorded");
  }
  const x = normal.createNoNameWorkspace();
  check(clean(report()),"no Private history in normal diagnostics while both windows are open");
  check(x !== nonce && normal.getSelectedWorkspaceID() === x && snapshot() !== firstData, "normal mutation control");
  check(original.hidden && suspension() === params.managed,"actual window lease matches expected mode");
  const normalTab = first.gBrowser.selectedTab;
  const afterCreate = snapshot();
  for (const {w,tab,link,uri} of privateTabs) {
    checkPrivate(w,"while normal data changed");
    check(w.gBrowser.selectedTab === tab && link.currentURI.spec === uri, "normal edits cannot switch Private tabs");
  }
  if (params.liveUpdate) {
    const {SessionSaver} = ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/SessionSaver.sys.mjs");
    const {SessionFile} = ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/SessionFile.sys.mjs");
    const pairs = privateTabs.map(({w}) => {
      const wrapper = w.gBrowser.activeSplitView;
      return {wrapper, panes:[...wrapper.tabs]};
    });
    const ordinary = [...first.gBrowser.tabs];
    await until(()=>ordinary.every(t=>idOf(t).startsWith("v1:")),"both ordinary Core IDs");
    const identities = ordinary.map(idOf);
    check(new Set(identities).size===2,"normal ID trial active beside Private windows");
    const selected = ordinary.indexOf(normalTab)+1;
    // A newly opened workspace tab can still have no history. SessionSaver
    // filters those tabs even though getBrowserState includes them. Require
    // an actual selected document before exercising the first transition.
    const recorded = t => currentURL(t) === page;
    normalTab.linkedBrowser.loadURI(Services.io.newURI(page), {
      triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()
    });
    await until(() => normalTab.linkedBrowser.currentURI?.spec === page && !normalTab.hasAttribute("busy"),
      "selected ordinary document loaded");
    await TabStateFlusher.flush(normalTab.linkedBrowser);
    await until(() => recorded(JSON.parse(ss.getTabState(normalTab))), "selected ordinary history recorded");
    const verifyOrdinary = (w,label) => {
      check(w.tabs.length === ordinary.length,label+" both ordinary tabs retained");
      check(w.tabs.every((t,i)=>t.extData?.[tabKey]===identities[i]),
        label+" retains the exact ordinary IDs");
      check(w.selected === selected,label+" ordinary selection retained");
      check(recorded(w.tabs[selected-1]),label+" selected ordinary document retained");
      if (params.browserLoss) check(currentURL(w.tabs[ordinary.indexOf(original)]) === firstPage,
        label+" hidden ordinary document retained");
      check(w.tabs.every((t,i) => t.floorpWorkspaceId === ordinary[i].getAttribute(membership)),
        label+" ordinary workspace membership and order retained");
      check(w.tabs.every((t,i) => !!t.hidden === (ordinary[i] === original)),
        label+" only the original tab hidden");
    };
    await exerciseFindbar(async (op, host, id, observePlacement) => {
      check(windows().length === 3 && owned(first) && normal.getSelectedWorkspaceID() === x &&
        snapshot() === afterCreate && first.gBrowser.selectedTab === normalTab && !normalTab.hidden &&
        original.hidden && original.getAttribute(membership) === nonce && normalTab.getAttribute(membership) === x &&
        ordinary.length === 2 && first.gBrowser.tabs.length === 2 && ordinary.every((t,i) => first.gBrowser.tabs[i] === t),
        op+" ordinary workspace ownership, selection, tabs and settings preserved");
      for (const [i,{w,tab,link,uri}] of privateTabs.entries()) {
        const {wrapper,panes} = pairs[i], gb = w.gBrowser;
        checkPrivate(w,op);
        let placement;
        observePlacement(w,value => { placement = value; })();
        check(placement === null && !host.windowIdForTests(w) && !featureRecovery.windowPolicies(w).length &&
          !featureRecovery.updateAction(w,id) && !featureRecovery.enableAction(w,id) &&
          !featureRecovery.rollbackAction(w,id), op+" Private window excluded from all ordinary actions");
        check(gb.selectedTab === tab && tab.linkedBrowser === link && link.currentURI.spec === uri &&
          gb.activeSplitView === wrapper && panes.length === 2 && wrapper.tabs.length === 2 &&
          panes.every((t,j) => wrapper.tabs[j] === t && t.splitview === wrapper &&
            !ss.getCustomTabValue(t,"floorp.splitViewGroupId") && !ss.getCustomTabValue(t,"floorp.splitViewPaneIndex")) &&
          (w === left ? gb.tabpanels.getAttribute("split-view-layout") === "vertical" :
            !gb.tabpanels.hasAttribute("split-view-layout")), op+" Private selection, panes and layout unchanged");
      }
      // Live SessionStore includes Private windows. Require their real markers
      // there before checking the filtered file written for this specific step.
      const step = nonce+"-"+op;
      ss.setCustomWindowValue(first,"qa-step",step);
      await TabStateFlusher.flushWindow(first);
      const live = JSON.parse(ss.getBrowserState());
      const privateRows = live.windows.filter(w => w.isPrivate);
      const normalRows = live.windows.filter(w => !w.isPrivate);
      check(noIdentity(JSON.stringify(privateRows)) && noIdentity(report()) &&
        ordinary.every((t,i)=>idOf(t)===identities[i]),
        op+" Core IDs confined to the normal session");
      check(privateRows.length === 2 && markers.every(marker =>
        privateRows.filter(w => JSON.stringify(w).includes(marker)).length === 1) &&
        privateRows.every(w => markers.some(marker => JSON.stringify(w).includes(marker))),
        op+" both real Private histories confined to separate live windows");
      check(normalRows.length === 1 && clean(JSON.stringify({...live, windows:normalRows})),
        op+" ordinary live session excludes both Private histories");
      verifyOrdinary(normalRows[0],op+" live");
      if (params.defaultModules) {
        // Screen the actual saved preferences before closing either Private
        // window. Checking only after restart could miss transient writes.
        prefs.savePrefFile(null);
        const savedPrefs=await IOUtils.readUTF8(PathUtils.join(profile,"prefs.js"));
        check(savedPrefs.includes(store) && savedPrefs.includes(nonce) &&
          clean(savedPrefs) && !savedPrefs.includes(tabKey) && identities.every(id=>!savedPrefs.includes(id)),
          op+" persisted preferences retain the ordinary workspace without Private markers or Core tab identities");
      }
      if (params.browserLoss && op==="disable") {
        // Flush the ordinary configuration before taking the recovery file.
        // Only a digest goes into the synthetic window marker.
        prefs.savePrefFile(null);
        const value = await savedState(normalRows[0],await findbarJournal());
        ss.setCustomWindowValue(first,"qa-digest",value);
      }
      await SessionSaver.run();
      const disk = await IOUtils.readUTF8(SessionFile.Paths.recovery,{decompress:true});
      const saved = JSON.parse(disk);
      check(clean(disk),op+" recovery file excludes both Private markers");
      check(saved.windows.length === 1 && !saved.windows[0].isPrivate,op+" recovery has one ordinary window only");
      check(saved.windows[0].extData?.["qa-step"] === step,op+" fresh recovery file for this operation");
      verifyOrdinary(saved.windows[0],op+" recovery");
      if (params.browserLoss && op==="disable") {
        check(saved.windows[0].extData["qa-digest"]===await savedState(saved.windows[0],await findbarJournal()),
          "live and recovery checkpoints agree before abnormal exit");
      }
    });
    if (params.browserLoss) {
      check(samples.at(-1).op==="disable" && changes.size===0 && windows().length===3 &&
        privateTabs.every(({w})=>!w.closed && w.gBrowser.activeSplitView),
        "confirmed disable with both Private splits still open");
      return {checks,runtime:Services.appinfo.version,samples,crashCheckpoint:"disabled-with-private-windows"};
    }
  }
  left.close();
  await until(() => left.closed && windows().length === 2, "first Private closed");
  checkPrivate(right,"surviving");
  check(right.gBrowser.selectedTab === privateTabs[1].tab && first.gBrowser.selectedTab === normalTab &&
    snapshot() === afterCreate, "closing one preserves normal record and both selections");
  const saved = await normal.archiveWorkspace(x);
  const files = await normal.listArchivedWorkspaces();
  check(saved && files.length === 1 && files[0].archiveId === saved &&
    files[0].tabCount === 1, "normal archive includes only its own tab");
  checkPrivate(right,"normal archive");
  check(right.gBrowser.activeSplitView && !right.gBrowser.tabpanels.hasAttribute("split-view-layout"),
    "remaining Private split unchanged after workspace archive");
  const remaining = snapshot();
  right.close();
  await until(() => right.closed && windows().length === 1, "last Private closed");
  prefs.removeObserver("floorp.splitView.", watcher);
  check(changes.size === 0, "no Private Split View writes to preferences");
  check(first.gBrowser.selectedTab === original && normal.getSelectedWorkspaceID() === nonce &&
    snapshot() === remaining && owned(first), "normal session usable after all Private windows close");
  const path = PathUtils.join(profile,"workspaces","archive");
  const persisted = await IOUtils.getChildren(path);
  check(persisted.length===1 && persisted[0]===files[0].filePath,"only the deliberate ordinary archive exists");
  const data = await IOUtils.readUTF8(persisted[0]);
  if (params.liveUpdate) check(noIdentity(data) && noIdentity(snapshot()) && noIdentity(report()),
    "normal archive, preferences and diagnostics do not copy session IDs");
  const exported = [data, snapshot(), ss.getBrowserState(),report()].join(" ");
  check(markers.length === 2 && markers.every(marker => !exported.includes(marker)),
    "no Private history in ordinary archive, preferences or session");
  ss.setCustomWindowValue(first,nonce,JSON.stringify({id:saved,quarantineDigest}));
  if (params.liveUpdate) return {checks, runtime:Services.appinfo.version, samples};
`;

export function workspacePrivatePlan(nonce: string, args: readonly string[]) {
  const defaultModules = args.includes("--default-modules");
  if (defaultModules) {
    if (args.length !== 2) throw new Error("Specify --default-modules once");
    args = args.filter((arg) => arg !== "--default-modules");
    if (
      args.length !== 1 ||
      (args[0] !== "--host-group" && args[0] !== "--host-group-loss")
    ) {
      throw new Error(
        "Use --default-modules with exactly one host group scenario",
      );
    }
  }
  const browserLoss = args.length === 1 && args[0] === "--browser-loss";
  const groupLoss = args.length === 1 && args[0] === "--host-group-loss";
  const processLoss = groupLoss ||
    (args.length === 1 && args[0] === "--process-loss");
  const hostGroup = groupLoss ||
    (args.length === 1 && args[0] === "--host-group");
  const liveUpdate = hostGroup || browserLoss || processLoss ||
    (args.length === 1 && args[0] === "--live-update");
  if (args.length && !liveUpdate) {
    throw new Error(
      "Expected no arguments, --live-update, --host-group, --host-group-loss, --process-loss or --browser-loss",
    );
  }
  const initial = JSON.stringify({
    defaultID: nonce,
    data: [[nonce, { name: "Initial", userContextId: 0 }]],
    order: [nonce],
  });
  const modes = liveUpdate ? [true] : [false, true];
  return modes.flatMap((managed) =>
    modes.flatMap((workspaceFirst) =>
      [false, true].map((restart) => ({
        boot: [
          defaultModules ? "managed-default" : managed ? "managed" : "legacy",
          groupLoss
            ? "group-loss"
            : hostGroup
            ? "group"
            : browserLoss
            ? "crash"
            : processLoss
            ? "loss"
            : liveUpdate
            ? "update"
            : workspaceFirst
            ? "workspace-first"
            : "split-first",
          restart ? "reopen" : "live",
        ].join("-"),
        restartPrevious: restart,
        ...(browserLoss && !restart
          ? {
            crashAfter: "disabled-with-private-windows",
            // A user.js seed would erase the second workspace on restart.
            seedProfile: async (profile: string) => {
              await Deno.writeTextFile(
                profile + "/prefs.js",
                'user_pref("floorp.workspaces.v4.store", ' +
                  JSON.stringify(initial) + ");\n",
                { createNew: true, mode: 0o600 },
              );
            },
          }
          : {}),
        params: {
          managed,
          restart,
          ...(liveUpdate ? { liveUpdate } : {}),
          ...(hostGroup ? { hostGroup } : {}),
          ...(defaultModules ? { defaultModules } : {}),
          ...(processLoss ? { processLoss } : {}),
          ...(browserLoss ? { browserLoss } : {}),
        },
        prefs: {
          ...(liveUpdate
            ? {
              "nora.dev.findbar_placement_feature": true,
              "nora.dev.findbar_placement_process": true,
              "nora.dev.tab_session_identity": true,
            }
            : {}),
          ...(hostGroup
            ? {
              "nora.dev.forward_button_visibility_feature": true,
              "nora.dev.forward_button_visibility_process": true,
              "nora.dev.back_button_visibility_feature": true,
              "nora.dev.back_button_visibility_process": true,
              "nora.dev.tab_strip_wheel_guard_feature": true,
              "nora.dev.tab_strip_wheel_guard_process": true,
              "nora.dev.multirow_newtab_feature": true,
              "nora.dev.multirow_newtab_process": true,
              "nora.dev.hub_menu_feature": true,
              "nora.dev.hub_panel_menu_process": true,
            }
            : {}),
          "browser.tabs.splitView.enabled": true,
          ...(defaultModules ? {} : {
            "noraneko.features.enabled": JSON.stringify({
              common: hostGroup
                ? [
                  "./workspaces/index.ts",
                  "./split-view/index.ts",
                  "./ui-custom/index.ts",
                  "./tab-strip-wheel-guard/index.ts",
                  "./hub-panel-menu/index.ts",
                ]
                : workspaceFirst
                ? ["./workspaces/index.ts", "./split-view/index.ts"]
                : ["./split-view/index.ts", "./workspaces/index.ts"],
              static: [],
            }),
          }),
          "floorp.workspaces.enabled": true,
          "nora.dev.workspace_tab_session": managed,
          ...(browserLoss
            ? { "browser.sessionstore.resume_from_crash": true }
            : { "floorp.workspaces.v4.store": initial }),
        },
      }))
    )
  );
}

if (import.meta.main) {
  const { args, assembly } = nativeQAArguments(Deno.args);
  await runNativeQA(
    "workspace-private",
    workspacePrivateScript,
    (nonce) => workspacePrivatePlan(nonce, args),
    assembly,
  );
}
