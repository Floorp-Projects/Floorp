// SPDX-License-Identifier: MPL-2.0

// FH-R02, FH-R11, FH-R12 / UV-03 and private storage isolation from UV-24. Linux, dev assembly, owned synthetic profiles.
// deno task dev-tool rebuild && deno run -A tools/src/feature_host_split_view_acceptance.ts
// Optionally append case names to rerun a subset after a fresh seed.
// "duplicate" exercises native retry handling without the legacy chrome manager.
import { nativeQAArguments, runNativeQA } from "./feature_host_native_qa.ts";

export function verifySplitLog(output: string, nonce: string) {
  const lines = output.split("\n").filter((line) =>
    /nora@split-view|\[swapPanesByTab|\[session-restore:|\[refreshIndicator|splitTab#/
      .test(line)
  );
  if (!lines.some((line) => line.includes("[refreshIndicator] splitTabs="))) {
    throw new Error("missing active pane diagnostics");
  }
  if (
    lines.some((line) =>
      line.includes(nonce) ||
      /label=|spec=|groupId=|about:robots|klaatu barada/i.test(line)
    )
  ) {
    throw new Error(
      "unexpected browsing or group data in Split View diagnostics",
    );
  }
  return "Split View diagnostics omit titles, URLs and saved group identities";
}

const exercise = `
  const { TabStateFlusher } = ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
  const seed = boot === "seed";
  const loaded = !["absent", "seed", "duplicate", "invalid-json", "invalid-common"].includes(boot);
  const enabled = boot !== "disabled";
  const groupKey = "floorp.splitViewGroupId";
  const paneKey = "floorp.splitViewPaneIndex";
  const url = id => "about:robots#split-" + nonce + "-" + id;
  const choice = prefs.getStringPref("noraneko.features.enabled");
  check(choice === params.choice, "startup preserved the exact legacy module preference");
  if (boot === "invalid-json" || boot === "invalid-common") {
    check(!loaded && prefs.getBoolPref("browser.tabs.splitView.enabled"),
      "the malformed legacy selection must not start the manager");
  } else {
    const selected = JSON.parse(choice);
    check(selected.common.includes("./split-view/index.ts") === loaded &&
      prefs.getBoolPref("browser.tabs.splitView.enabled") === enabled, "requested Split View configuration");
  }
  if (seed) first.OpenBrowserWindow();
  const initialized = w => Boolean(w.document.getElementById("floorp-split-view-styles"));
  await until(() => windows().length === 2 && windows().every(w => ready(w) &&
    w.document.getElementById("floorp-feature-recovery") && (!(loaded && enabled) || initialized(w))),
    "two ready browser windows");
  const normal = windows();
  check(normal.every(w => !PrivateBrowsingUtils.isWindowPrivate(w) &&
    initialized(w) === (loaded && enabled)), "two normal windows with expected legacy manager state");
  function verifySettings(phase) {
    check(prefs.getStringPref("noraneko.features.enabled") === choice,
      phase + " exact feature selection preserved");
    check(normal.every(w => Boolean(w.document.getElementById("floorp-feature-recovery")) &&
      initialized(w) === (loaded && enabled)), phase + " recovery and expected manager in both windows");
    for (const [name, expected] of Object.entries(params.expected)) {
      check(prefs.getStringPref(name) === expected, phase + " " + name + " original bytes preserved");
    }
  }
  verifySettings("startup");

  function recordedURL(tab) {
    const state = JSON.parse(ss.getTabState(tab));
    return state.entries[(state.index || state.entries.length) - 1]?.url;
  }
  function retryPair(win, pair, id, mode) {
    const gb = win.gBrowser, wrapper = pair[0].splitview;
    const tabs = Array.from(gb.tabs), selected = gb.selectedTab, active = gb.activeSplitView;
    const nativeId = wrapper.splitViewId;
    const intact = () => wrapper.isConnected && wrapper.ownerDocument === win.document &&
      wrapper.splitViewId === nativeId && wrapper.tabs.length === 2 &&
      gb.selectedTab === selected && gb.activeSplitView === active &&
      gb.tabs.length === tabs.length && tabs.every((t,i) => t === gb.tabs[i]) &&
      pair.every((t,i) => wrapper.tabs[i] === t && t.splitview === wrapper &&
        t.isConnected && t.ownerDocument === win.document && !t.closing && !t.hidden &&
        ss.getCustomTabValue(t, "hiddenBy") === "" &&
        ss.getCustomTabValue(t, groupKey) === id && ss.getCustomTabValue(t, paneKey) === String(i));
    check(PrivateBrowsingUtils.isWindowPrivate(win) === (mode === "private") &&
      (mode === "inactive" ? !active && !pair.includes(selected) : active === wrapper && pair.includes(selected)) &&
      Number.isSafeInteger(nativeId) && id.length > 0 && id.length <= 128 && intact(),
      mode + " ordered, visible, unclaimed native pair with matching annotations");
    let created = 0, result, failure;
    const count = () => created++;
    gb.tabContainer.addEventListener("SplitViewCreated", count);
    try {
      result = gb.addTabSplitView(pair, {id, insertBefore:pair[0]});
    } catch (error) {
      failure = error.message;
    } finally {
      gb.tabContainer.removeEventListener("SplitViewCreated", count);
    }
    check(mode === "ordinary" ? result === wrapper && !failure : failure === "Unexpected id type: string",
      mode + (mode === "ordinary" ? " retry returns the original wrapper" : " retry retains native rejection"));
    check(!created && intact(), mode + " retry preserves tabs, selection, wrapper and annotations");
  }
  async function duplicateRequests(win, tabs, id) {
    const gb = win.gBrowser, pair = tabs.slice(0,2), original = gb.selectedTab;
    const restored = pair[0].splitview;
    gb.selectedTab = tabs[2];
    await until(() => !gb.activeSplitView && gb.selectedTab === tabs[2], "inactive native pair");
    retryPair(win, pair, id, "inactive");
    gb.selectedTab = original;
    await until(() => gb.activeSplitView === restored && gb.selectedTab === original, "restored active pair");

    const marker = nonce + "-private";
    const pb = win.OpenBrowserWindow({private:true});
    try {
      await until(() => ready(pb), "private window");
      check(PrivateBrowsingUtils.isWindowPrivate(pb) && !initialized(pb), "private fixture has no legacy manager");
      const browser = pb.gBrowser;
      const panes = [0,1].map(() => browser.addTab("about:blank",
        {inBackground:true, triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()}));
      browser.selectedTab = panes[1];
      const split = browser.addTabSplitView(panes, {insertBefore:panes[0]});
      await until(() => split && browser.activeSplitView === split, "active private native pair");
      panes.forEach((tab,i) => {
        ss.setCustomTabValue(tab, groupKey, marker);
        ss.setCustomTabValue(tab, paneKey, String(i));
      });
      retryPair(pb, panes, marker, "private");
    } finally {
      if (!pb.closed) pb.close();
    }
    await until(() => pb.closed && windows().length === normal.length, "private fixture closed");
    check(!ss.getBrowserState().includes(marker), "private group absent from normal session");
    check(gb.activeSplitView === restored && gb.selectedTab === original, "private retry leaves the restored pair active");
    verifySettings("after private retry");
    retryPair(win, pair, id, "ordinary");
  }
  const seen = new Set();
  const verifyNormal = [];
  for (const [index, win] of normal.entries()) {
    const gb = win.gBrowser;
    // One genuine Gecko split, one older session with Floorp annotations
    // but no native wrapper. An incomplete group must survive as well.
    const key = seed ? ["native", "legacy"][index] : ss.getCustomWindowValue(win, nonce);
    check(["native", "legacy"].includes(key) && !seen.has(key), "distinct restored window identity");
    seen.add(key);
    const native = key === "native";
    const count = native ? 3 : 4;
    const selectedIndex = native ? 1 : 2;
    const id = i => key + "-" + i;
    const group = i => i < 2 ? nonce + "-" + key : i === 3 ? nonce + "-partial" : "";
    const pane = i => i < 2 ? String(i) : i === 3 ? "2" : "";
    if (seed) {
      ss.setCustomWindowValue(win, nonce, key);
      check(gb.tabs.length === 1, key + " starts with one synthetic tab");
      const principal = Services.scriptSecurityManager.getSystemPrincipal();
      for (let n = 1; n < count; ++n) {
        gb.addTab("about:blank", {inBackground:true, triggeringPrincipal:principal});
      }
      const tabs = Array.from(gb.tabs);
      for (const [i, tab] of tabs.entries()) {
        tab.linkedBrowser.loadURI(Services.io.newURI(url(id(i))), {triggeringPrincipal:principal});
        tab.setAttribute("floorpWorkspaceId", nonce);
        ss.setCustomTabValue(tab, nonce, id(i));
        if (group(i)) {
          ss.setCustomTabValue(tab, groupKey, group(i));
          ss.setCustomTabValue(tab, paneKey, pane(i));
        }
      }
      gb.selectedTab = tabs[selectedIndex];
      if (native) gb.addTabSplitView(tabs.slice(0, 2), {insertBefore:tabs[0]});
      await until(async () => {
        await TabStateFlusher.flushWindow(win);
        return tabs.every((tab, i) => recordedURL(tab) === url(id(i)));
      }, key + " session recorded every URL");
    }

    const tabs = Array.from(gb.tabs);
    function verify(phase) {
      const label = key + " " + phase + " ";
      check(gb.tabs.length === count && tabs.length === count &&
        tabs.every((t,i) => gb.tabs[i] === t && t.isConnected && !t.hidden &&
          ss.getCustomTabValue(t, nonce) === id(i) && recordedURL(t) === url(id(i))),
        label + "exact tab identity, order, URL and visibility");
      check(gb.selectedTab === tabs[selectedIndex], label + "selection");
      check(tabs.every(t => t.getAttribute("floorpWorkspaceId") === nonce),
        label + "unrelated Workspace annotations");
      check(tabs.every((t,i) => ss.getCustomTabValue(t, groupKey) === group(i) &&
        ss.getCustomTabValue(t, paneKey) === pane(i)), label + "exact group and pane annotations including partial group");
      if (native || boot === "legacy" || boot === "invalid-static" || boot === "restore" || boot === "switches") {
        const split = tabs[0].splitview;
        check(split && split.tabs.length === 2 && split.tabs[0] === tabs[0] &&
          split.tabs[1] === tabs[1] && Number.isSafeInteger(split.splitViewId),
          label + "native wrapper and pane order");
      }
    }
    verify("restored");
    verifyNormal.push(verify);
    if(boot==="switches"){
      // Exercise real selections and wait for native panel readiness. Do
      // not keep either pane loaded by issuing unrequested selections.
      const pair=tabs.slice(0,2), wrapper=tabs[0].splitview, ordinary=tabs[2];
      check(wrapper && pair.every(t=>t.splitview===wrapper),key+" native split for switching");
      const request=t=>{ if(gb.selectedTab!==t){expected.push(t);gb.selectedTab=t;} };
      const expected=[],actual=[];
      const onSelect=e=>actual.push(e.target);
      const frame=()=>new Promise(resolve=>win.requestAnimationFrame(resolve));
      const active=()=>gb.activeSplitView===wrapper && pair.every((t,i)=>
        t.isConnected && !t.hidden && t.splitview===wrapper && !t.hasAttribute("pending") &&
        t.linkedBrowser.currentURI.spec===url(id(i)) && t.linkedBrowser.docShellIsActive &&
        win.document.getElementById(t.linkedPanel)?.classList.contains("split-view-panel-active"));
      const original=win.setTimeout;
      const descriptor=Object.getOwnPropertyDescriptor(win,"setTimeout");
      let retries=0;
      const intercept=function(...args){
        if(Components.stack.caller?.name==="scheduleSplitPaneWarmRetries")retries++;
        return Reflect.apply(original,win,args);
      };
      win.focus();
      await until(()=>!win.document.hidden,key+" foreground browser window");
      gb.tabContainer.addEventListener("TabSelect",onSelect);
      try{
        Object.defineProperty(win,"setTimeout",{value:intercept,writable:true,configurable:true});
        request(pair[0]);
        await until(()=>active(),key+" both restored panes loaded without selecting their peer");
        await frame();
        for(let n=0;n<12;++n){
          request(ordinary);
          request(pair[n%2]);
        }
        await frame();
        await frame();
        check(active() && gb.selectedTab===pair[1],key+" both panes active after twelve quick round trips");
        request(tabs[selectedIndex]);
        await frame();
        await frame();
        check(expected.length>=24 && expected.length===actual.length && actual.every((t,i)=>t===expected[i]),
          key+" exactly the requested TabSelect sequence, count="+actual.length);
        check(retries===0,key+" no delayed pane retry timers, count="+retries);
      }finally{
        gb.tabContainer.removeEventListener("TabSelect",onSelect);
        if(descriptor)Object.defineProperty(win,"setTimeout",descriptor);
        else delete win.setTimeout;
      }
      verify("after fast switching");
      verifySettings(key+" after fast switching");
    }
    if (boot==="restore") {
      // Gecko supplies Busy/Ready for a real restore. Deliver the legacy
      // callbacks inside it, as if a prior wrapper had just detached.
      const add = () => gb.addTab("about:blank", {
        inBackground:true, triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()
      });
      const pair = [add(),add()];
      const resume = add();
      const saved = nonce+"-partial";
      const active = gb.activeSplitView;
      const original = () => pair.every((tab,i)=>ss.getCustomTabValue(tab,groupKey)===saved &&
        ss.getCustomTabValue(tab,paneKey)===String(i));
      const deliver = (type, members) => gb.tabContainer.dispatchEvent(new win.CustomEvent(type,{
        // Only exercise the legacy container listeners. Gecko keeps its
        // native active wrapper on separate, window-level notifications.
        detail:{tabs:members},bubbles:false
      }));
      let busy=0, complete=0, cleared=false, changed=false;
      const during=()=>{
        busy++;
        deliver("TabSplitViewDeactivate",pair);
        cleared ||= !original();
        deliver("TabSplitViewActivate", [...pair].reverse());
        changed ||= !original();
      };
      const readyAgain=()=>complete++;
      try {
        for(const [i,tab] of pair.entries()){
          ss.setCustomTabValue(tab,groupKey,saved);
          ss.setCustomTabValue(tab,paneKey,String(i));
        }
        check(original(),key+" pending annotations present before native restore");
        win.addEventListener("SSWindowStateBusy",during);
        win.addEventListener("SSWindowStateReady",readyAgain);
        ss.setTabState(resume,JSON.stringify({entries:[{url:"about:blank#split-restore"}],index:1}));
        await until(()=>busy>0 && complete===busy,"native window ready again");
        check(!cleared,key+" early deactivation preserves both pending annotations");
        check(!changed && original(),key+" early activation cannot change group or pane order");
        verifySettings(key+" pending restore");
        deliver("TabSplitViewActivate",[...pair].reverse());
        check(pair.every((tab,i)=>ss.getCustomTabValue(tab,groupKey)===saved &&
          ss.getCustomTabValue(tab,paneKey)===String(1-i)),key+" current activation records pane order after Ready");
        deliver("TabSplitViewDeactivate",pair);
        check(pair.every(tab=>!ss.getCustomTabValue(tab,groupKey) && !ss.getCustomTabValue(tab,paneKey)),
          key+" current deactivation can clear detached annotations after Ready");
      } finally {
        win.removeEventListener("SSWindowStateBusy",during);
        win.removeEventListener("SSWindowStateReady",readyAgain);
        for(const tab of [...pair,resume])gb.removeTab(tab,{animate:false});
      }
      check(gb.activeSplitView===active,key+" original active split retained");
      verify("after native restore");
    }
    if (native && boot === "duplicate") {
      await duplicateRequests(win, tabs, group(0));
      verify("after duplicate requests");
    }
    if (!seed) {
      // Switching away from a split dispatches TabSplitViewDeactivate. It
      // must not erase metadata on unrelated ordinary or incomplete tabs.
      for (const [i, tab] of tabs.entries()) {
        gb.selectedTab = tab;
        await until(() => gb.selectedTab === tab && !tab.hidden &&
          !tab.hasAttribute("pending") && tab.linkedBrowser.currentURI.spec === url(id(i)),
          key + " select tab " + i);
      }
      gb.selectedTab = tabs[selectedIndex];
      await TabStateFlusher.flushWindow(win);
      verify("after selecting each tab");
    }
  }
  verifySettings("after tab operations");
  if (boot === "failed-registration") {
    // Fail deliberately after the real window has installed both native
    // patches, but before SessionStore registration can complete.
    let child,probe,desc,hook,originals,failed=0,installed=false;
    const snapshot=w=>{
      const gb=w.gBrowser, tp=gb?.tabpanels;
      if(!tp)return;
      const prototype=w.customElements.get("tab-split-view-wrapper")?.prototype;
      return {gb,tp,prototype,show:gb.showSplitViewPanels,own:Object.hasOwn(gb,"showSplitViewPanels"),
        panels:Object.getOwnPropertyDescriptor(tp,"splitViewPanels")?.set,
        set:tp.setSplitViewActive,remove:tp.removeTabsFromSplitview,reverse:prototype?.reverseTabs};
    };
    const intercept=doc=>{
      if(child || doc.documentURI!=="chrome://browser/content/browser.xhtml")return;
      child=doc.defaultView;
      const add=child.addEventListener;
      desc=Object.getOwnPropertyDescriptor(child,"addEventListener");
      hook=function(type,...args){
        // Call sites inside the window can use the global function unbound.
        const receiver=this instanceof child.EventTarget?this:child;
        const result=Reflect.apply(add,receiver,[type,...args]);
        if(receiver!==child || failed)return result;
        if(!initialized(child)){
          const before=snapshot(child);
          if(before?.show && before?.reverse)originals=before;
        }else if(type==="SSWindowStateReady"){
          const active=snapshot(child);
          if(active?.panels && active.own){
            installed=!!originals && active.gb===originals.gb && active.tp===originals.tp &&
              active.prototype===originals.prototype && active.set!==originals.set &&
              active.show!==originals.show && active.reverse!==originals.reverse;
            failed++;
            if(desc)Object.defineProperty(child,"addEventListener",desc);
            else delete child.addEventListener;
            throw new Error("injected Split View listener registration failure");
          }
        }
        return result;
      };
      Object.defineProperty(child,"addEventListener",{value:hook,configurable:true,writable:true});
    };
    Services.obs.addObserver(intercept,"document-element-inserted");
    try{
      probe=first.OpenBrowserWindow();
      await until(()=>probe===child && ready(probe) && failed &&
        probe.document.getElementById("floorp-feature-recovery"),"new ordinary window with interrupted registration");
      check(installed && failed===1,"observed the native panel and wrapper replacements before the fault");
      const current=snapshot(probe);
      check(current.gb===originals.gb && current.tp===originals.tp && current.prototype===originals.prototype,
        "the failed window still uses the same native controls");
      check(!initialized(probe),"failed manager removed its stylesheet");
      check(current.panels===originals.panels && current.set===originals.set && current.remove===originals.remove,
        "failed manager removed panel overrides");
      check(current.show===originals.show && current.own===originals.own && current.reverse===originals.reverse,
        "failed manager restored the exact show and reverse methods");
      const gb=probe.gBrowser, initial=gb.selectedTab;
      const extra=gb.addTab("about:blank",{inBackground:true,triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()});
      gb.selectedTab=extra;
      check(gb.selectedTab===extra && !extra.hidden,"ordinary tab selection after interrupted split startup");
      const wrapper=gb.addTabSplitView([initial,extra],{insertBefore:initial});
      check(wrapper && gb.activeSplitView===wrapper && wrapper.tabs.length===2 &&
        [initial,extra].every(t=>t.isConnected && !t.hidden && !ss.getCustomTabValue(t,groupKey) &&
          !ss.getCustomTabValue(t,paneKey)), "native split works without the failed manager");
      wrapper.unsplitTabs();
      // Gecko removes the wrapper in its child-list MutationObserver.
      await until(()=>!wrapper.isConnected && !gb.splitViews.includes(wrapper),"native wrapper removed");
      check(!gb.activeSplitView && gb.tabs.length===2 && !extra.splitview && !initial.splitview &&
        initial.isConnected && extra.isConnected && gb.tabs.includes(initial) && gb.tabs.includes(extra),
        "native unsplit keeps both tabs");
      for(const verify of verifyNormal)verify("after peer failure");
      verifySettings("after peer failure");
    }finally{
      Services.obs.removeObserver(intercept,"document-element-inserted");
      if(child && !child.closed && child.addEventListener===hook){
        if(desc)Object.defineProperty(child,"addEventListener",desc);
        else delete child.addEventListener;
      }
      if(probe && !probe.closed)probe.close();
      await until(()=>windows().length===2 && (!probe || probe.closed),"failed manager window closed");
    }
    verifySettings("after failed window closes");
  }

  if (boot === "private") {
    const marker = "private-split-" + nonce;
    const changes = new Set();
    const watch = {
      observe(_subject, _topic, key) {
        if (Object.hasOwn(params.expected, key)) changes.add(key);
      }
    };
    // Also catch writes subsequently undone on close.
    prefs.addObserver("floorp.splitView.", watch);
    let pb, secondPrivate, groupId, privateAnnotations;
    try {
      pb = first.OpenBrowserWindow({private:true});
      await until(() => ready(pb) && initialized(pb), "private Split View manager");
      await pb.delayedStartupPromise;
      check(PrivateBrowsingUtils.isWindowPrivate(pb) && windows().length === 3,
        "two normal windows and one private window");
      const gb = pb.gBrowser;
      const principal = Services.scriptSecurityManager.getSystemPrincipal();
      const tabs = [0,1].map(i => gb.addTab(url(marker + i), {
        inBackground:true, triggeringPrincipal:principal
      }));
      gb.selectedTab = tabs[0];
      const split = gb.addTabSplitView(tabs, {insertBefore:tabs[0]});
      await until(() => split && gb.activeSplitView === split && tabs.every((t,i) =>
        t.splitview === split && !t.hidden && t.linkedBrowser.currentURI.spec === url(marker + i)),
        "two live private panes");
      groupId = ss.getCustomTabValue(tabs[0], groupKey);
      const popup = pb.document.getElementById("split-view-menu");
      popup.dispatchEvent(new pb.Event("popupshowing", {bubbles:true}));
      const item = popup.querySelector('[data-floorp-context-menu-key="floorp.split-view.layout.vertical"]');
      check(item && !item.disabled && item.getAttribute("checked") !== "true",
        "private layout picker offers a different layout");
      item.doCommand();
      await until(() => gb.tabpanels.getAttribute("split-view-layout") === "vertical",
        "private split responded to the layout command");
      gb.selectedTab = tabs[1];
      check(gb.selectedTab === tabs[1] && tabs.every((t,i) =>
        t.splitview === split && t.linkedBrowser.currentURI.spec === url(marker + i)),
        "private panes remain usable");
      privateAnnotations = tabs.some(t => ss.getCustomTabValue(t, groupKey) ||
        ss.getCustomTabValue(t, paneKey) || t.hasAttribute("floorpSplitViewGroupId") ||
        t.hasAttribute("floorpSplitViewPaneIndex"));

      // Simulate a delayed notification arriving at the wrong manager.
      // Neither the normal source nor an unrelated private tab is writable.
      const ordinary = first.gBrowser;
      const foreign=ordinary.tabs[0];
      const privateIntact=()=>tabs.every(t=>!ss.getCustomTabValue(t,groupKey) && !ss.getCustomTabValue(t,paneKey) &&
        !t.hasAttribute("floorpSplitViewGroupId") && !t.hasAttribute("floorpSplitViewPaneIndex"));
      check(privateIntact(),"private markers absent before misrouted activation");
      const relay=members=>ordinary.tabContainer.dispatchEvent(new first.CustomEvent("TabSplitViewActivate",{
        detail:{tabs:members},bubbles:false
      }));
      relay([foreign,tabs[1]]);
      check(privateIntact(),"mixed notification cannot annotate a private pane");
      relay(tabs);
      check(privateIntact(),"ordinary manager rejects two private panes");
      for(const verify of verifyNormal)verify("after misrouted private activation");
      verifySettings("after misrouted private activation");

      secondPrivate = first.OpenBrowserWindow({private:true});
      await until(() => ready(secondPrivate) && initialized(secondPrivate), "another private Split View manager");
      await secondPrivate.delayedStartupPromise;
      check(PrivateBrowsingUtils.isWindowPrivate(secondPrivate) && windows().length === 4,
        "two distinct private windows alongside both normal windows");
      const other = secondPrivate.gBrowser;
      const pair = [other.selectedTab, other.addTab("about:blank", {inBackground:true, triggeringPrincipal:principal})];
      const secondSplit = other.addTabSplitView(pair, {insertBefore:pair[0]});
      await until(() => secondSplit && other.activeSplitView === secondSplit &&
        pair.every(t => t.splitview === secondSplit), "second private split active");
      check(!other.tabpanels.hasAttribute("split-view-layout") &&
        gb.tabpanels.getAttribute("split-view-layout") === "vertical",
        "private layout is confined to its originating window");

      const more = [2,3].map(i => gb.addTab(url(marker + i), {
        inBackground:true, triggeringPrincipal:principal
      }));
      gb.selectedTab = more[0];
      const temporary = gb.addTabSplitView(more, {insertBefore:more[0]});
      await until(() => temporary && gb.activeSplitView === temporary &&
        gb.splitViews.includes(split) && gb.splitViews.includes(temporary) &&
        gb.tabpanels.getAttribute("split-view-layout") === "vertical",
        "another split inherits the private window default");
      check(more.every(t=>!t.hidden && !ss.getCustomTabValue(t,groupKey) && !ss.getCustomTabValue(t,paneKey) &&
        !t.hasAttribute("floorpSplitViewGroupId") && !t.hasAttribute("floorpSplitViewPaneIndex")),
        "second private pair unannotated on activation");
      await until(() => more.every((t,i) => t.splitview===temporary && !t.hidden &&
        t.linkedBrowser.currentURI.spec === url(marker+(i+2))),
        "second private pair reached both requested pages");
      popup.dispatchEvent(new pb.Event("popupshowing", {bubbles:true}));
      const horizontal = popup.querySelector('[data-floorp-context-menu-key="floorp.split-view.layout.horizontal"]');
      check(horizontal && !horizontal.disabled && horizontal.getAttribute("checked") !== "true",
        "the second split can change its own layout");
      horizontal.doCommand();
      await until(() => !gb.tabpanels.hasAttribute("split-view-layout"),
        "the private window default is now horizontal");
      gb.selectedTab = tabs[0];
      await until(() => gb.activeSplitView === split &&
        gb.tabpanels.getAttribute("split-view-layout") === "vertical",
        "the suspended first split kept its layout");
      // Switch twice in one frame. The first activation's callback runs
      // before the second one, with the same number of panels in both splits.
      const between=await new Promise((resolve,reject)=>pb.requestAnimationFrame(()=>{
        try{
          gb.selectedTab=more[0];
          check(gb.activeSplitView===temporary && !gb.tabpanels.hasAttribute("split-view-layout"),
            "rapid switch starts on the horizontal pair");
          pb.requestAnimationFrame(()=>resolve(gb.activeSplitView===split && gb.selectedTab===tabs[1] &&
            gb.tabpanels.getAttribute("split-view-layout")==="vertical"));
          gb.selectedTab=tabs[1];
          check(gb.activeSplitView===split && gb.tabpanels.getAttribute("split-view-layout")==="vertical",
            "second switch selects the original vertical pair in the same frame");
        }catch(error){reject(error);}
      }));
      check(between,"pending activation of the other pair cannot change the current layout");
      await new Promise(resolve=>pb.requestAnimationFrame(resolve));
      check(gb.activeSplitView===split && gb.tabpanels.getAttribute("split-view-layout")==="vertical",
        "active split keeps its own layout after both callbacks");
      gb.selectedTab = more[1];
      await until(() => gb.activeSplitView === temporary &&
        !gb.tabpanels.hasAttribute("split-view-layout"),
        "the second split stayed horizontal");
      temporary.unsplitTabs();
      await until(() => !gb.splitViews.includes(temporary) && more.every(t => !t.splitview),
        "only the second wrapper was released");
      gb.selectedTab = tabs[1];
      await until(() => gb.activeSplitView === split &&
        gb.tabpanels.getAttribute("split-view-layout") === "vertical",
        "removing a neighbouring split preserved the first layout");
      check([...tabs,...more].every((t,i) => !t.hidden &&
        t.linkedBrowser.currentURI.spec === url(marker + i) &&
        !ss.getCustomTabValue(t, groupKey) && !ss.getCustomTabValue(t, paneKey) &&
        !t.hasAttribute("floorpSplitViewGroupId") && !t.hasAttribute("floorpSplitViewPaneIndex")),
        "all four private tabs stay usable and unannotated. Flags for visibility, navigation, group, pane and attributes " +
        [...tabs,...more].map((t,i) => [!t.hidden,t.linkedBrowser.currentURI.spec === url(marker+i),
          !ss.getCustomTabValue(t,groupKey),!ss.getCustomTabValue(t,paneKey),
          !t.hasAttribute("floorpSplitViewGroupId"),!t.hasAttribute("floorpSplitViewPaneIndex")].map(Number).join("")).join(","));
    } finally {
      try {
        if (secondPrivate && !secondPrivate.closed) secondPrivate.close();
        if (pb && !pb.closed) pb.close();
        await until(() => windows().length === 2 && (!pb || pb.closed), "private window closed");
      } finally {
        prefs.removeObserver("floorp.splitView.", watch);
      }
    }
    for (const verify of verifyNormal) verify("after private close");
    const session = ss.getBrowserState();
    check(!session.includes(marker) && (!groupId || !session.includes(groupId)),
      "private URLs and split identifier absent from normal session");
    check(!changes.size, "private actions must not change normal preferences " + Array.from(changes).join(", "));
    verifySettings("after private close");
    check(!privateAnnotations, "no session-persisted Split View tab fields in private browsing");
  }
`;

if (import.meta.main) {
  const { args, assembly } = nativeQAArguments(Deno.args);
  const cases = [
    "absent",
    "disabled",
    "legacy",
    "restore",
    "switches",
    "failed-registration",
    "incompatible",
    "duplicate",
    "private",
    "invalid-json",
    "invalid-common",
    "invalid-static",
  ];
  const requested = args.length ? args : cases;
  for (const name of requested) {
    if (!cases.includes(name)) throw new Error("Unknown case " + name);
  }
  await runNativeQA("feature-split-view", exercise, (nonce) => {
    const paneSizes = {
      flexRatios: [0.25, 0.75],
      gridColRatio: 0.25,
      gridRowRatio: 0.75,
    };
    const groups = ["native", "legacy", "partial"].map((key) => ({
      groupId: nonce + "-" + key,
      layout: "vertical",
      paneSizes,
    }));
    const initial = {
      "floorp.splitView.config": JSON.stringify({
        layout: "horizontal",
        maxPanes: 4,
      }),
      "floorp.splitView.paneSizes": JSON.stringify(paneSizes),
      "floorp.splitView.sessionState": JSON.stringify({ groups }),
    };
    const incompatible = {
      "floorp.splitView.config": '{"layout":"future","maxPanes":8}',
      "floorp.splitView.paneSizes": '{"flexRatios":',
      "floorp.splitView.sessionState": JSON.stringify({ groups, version: 99 }),
    };
    const split = "./split-view/index.ts";
    function selection(boot: string) {
      if (boot === "invalid-json") return '{"common":["' + split + '"';
      if (boot === "invalid-common") {
        // A string has .includes too. It must not act like a list of modules.
        return JSON.stringify({
          common: split,
          static: ["./overrides/index.ts"],
        });
      }
      return JSON.stringify({
        common: ["absent", "seed", "duplicate"].includes(boot) ? [] : [split],
        static: boot === "invalid-static" ? null : [],
      });
    }
    return ["seed", ...requested].map((boot) => {
      const choice = selection(boot);
      return {
        boot,
        verifyLog: boot === "legacy" || boot === "invalid-static"
          ? (output: string) => verifySplitLog(output, nonce)
          : undefined,
        copySessionFromFirst: boot !== "seed",
        params: {
          choice,
          expected: boot === "incompatible" ? incompatible : initial,
        },
        prefs: {
          "noraneko.features.enabled": choice,
          "browser.tabs.splitView.enabled": boot !== "disabled",
          // Healthy restarts must read the seed's prefs.js without reseeding.
          ...(boot === "seed" ? initial : {}),
          ...(boot === "incompatible" ? incompatible : {}),
        },
      };
    });
  }, assembly);
}
