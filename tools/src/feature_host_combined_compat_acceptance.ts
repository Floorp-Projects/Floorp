// SPDX-License-Identifier: MPL-2.0

// FH-R02/R11, UV-03/12. Prepare both pinned directories as in the individual
// compatibility CLIs, in one disposable Linux dev assembly before Vite starts.
// deno run -A tools/src/feature_host_combined_compat_acceptance.ts
// Use --old-control to check whether the older pair can read its own seed.
// Use --forward to keep both current readers through two further restarts.
// Use --identity to opt into Core tab IDs only on the two managed boots.
import { assertEquals } from "@std/assert";
import { runNativeQA } from "./feature_host_native_qa.ts";
import {
  requireLegacySplit,
  splitCompatPlan,
} from "./feature_host_split_compat_acceptance.ts";
import {
  compatPlan,
  requireLegacyWorkspace,
  verifyLegacyFixture,
} from "./feature_host_workspace_compat_acceptance.ts";

export function combinedCompatPlan(
  nonce: string,
  mode: "roundtrip" | "forward" | "identity" = "roundtrip",
) {
  const identity = mode === "identity";
  const workspace = compatPlan(nonce);
  const split = splitCompatPlan(nonce);
  // Keep the reader and its activation evidence together. User operations
  // advance at every boot, even if the reader stays on the current version.
  const reader = (i: number) => mode === "forward" && i > 0 ? 1 : i;
  return workspace.map((step, index) => {
    const ws = workspace[reader(index)];
    const sv = split[reader(index)];
    const { before, after } = split[index].params;
    assertEquals(ws.boot, sv.boot);
    assertEquals(ws.params.previous, sv.params.previous);
    const entries = [ws.params.entry, sv.params.entry];
    return {
      boot: mode === "forward" && index > 1
        ? "managed-restart-" + (index - 1)
        : step.boot,
      copySessionFromPrevious: step.copySessionFromPrevious,
      verifyLog: identity
        ? (output: string) => {
          if (
            /v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i
              .test(output)
          ) {
            throw new Error("unexpected tab identity in browser diagnostics");
          }
          return sv.verifyLog(output);
        }
        : sv.verifyLog,
      prefs: {
        ...ws.prefs,
        ...sv.prefs,
        ...(identity && index > 0
          ? { "nora.dev.tab_session_identity": ws.params.managed }
          : {}),
        "noraneko.features.enabled": JSON.stringify({
          common: entries,
          static: [],
        }),
      },
      params: {
        ...(identity ? { identity: true } : {}),
        index,
        entries,
        previous: ws.params.previous,
        digests: [ws.params.treeSha256, sv.params.treeSha256],
        managed: ws.params.managed,
        fromManaged: index > 0 && workspace[reader(index - 1)].params.managed,
        settings: sv.params.settings,
        // Reuse the navigation sequence. Here the extra tabs belong to B,
        // and the newest one stays selected at each orderly shutdown.
        pane: before.selected,
        before: before.entries,
        after: after.entries,
      },
    };
  });
}

export function historicalControl(nonce: string) {
  const [seed, next, old] = combinedCompatPlan(nonce);
  return [seed, {
    ...next,
    boot: "old-control",
    prefs: old.prefs,
    verifyLog: old.verifyLog,
    params: { ...next.params, entries: old.params.entries, managed: false },
  }];
}

export const combinedCompatScript = `
  const {index,entries,previous,digests,managed,settings,pane,before,after} = params;
  const gb=first.gBrowser, principal=Services.scriptSecurityManager.getSystemPrincipal();
  const {TabStateFlusher}=ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
  const flush=()=>TabStateFlusher.flushWindow(first);
  const membership="floorpWorkspaceId", groupKey="floorp.splitViewGroupId", paneKey="floorp.splitViewPaneIndex";
  const workspaceBytes=()=>prefs.getStringPref("floorp.workspaces.v4.store");
  const splitBytes=()=>prefs.getStringPref("floorp.splitView.sessionState");
  const enabled=JSON.parse(prefs.getStringPref("noraneko.features.enabled"));
  const available=JSON.parse(prefs.getStringPref("noraneko.features.all")).common;
  check(windows().length===1 && !PrivateBrowsingUtils.isWindowPrivate(first),"one normal window");
  check(JSON.stringify(enabled.common)===JSON.stringify(entries) && enabled.static.length===0 &&
    prefs.getBoolPref("floorp.workspaces.enabled") && prefs.getBoolPref("browser.tabs.splitView.enabled") &&
    prefs.getBoolPref("nora.dev.workspace_tab_session")===managed,"only the requested pair enabled");
  check(["workspaces","split-view"].every(name=>["","-7e44eb3"].every(suffix=>
    available.includes("./"+name+suffix+"/index.ts"))),"both generations available "+previous+" SHA256 "+digests.join(" "));
  await first.delayedStartupPromise;
  await until(()=>first.workspacesFuncs && gb.selectedTab.hasAttribute(membership) &&
    first.document.getElementById("floorp-split-view-styles"),"both features initialized");
  const api=first.workspacesFuncs;
  check(managed ? api.ownsTabVisibility?.()===true &&
    Components.utils.isESModuleLoaded(base+"feature-host/WorkspaceTabSession.sys.mjs")
    : typeof api.ownsTabVisibility==="undefined","active Workspaces implementation "+entries[0]);

  function matches(tab,urls){
    const state=JSON.parse(ss.getTabState(tab));
    return state.entries.length===urls.length && (state.index||state.entries.length)===urls.length &&
      state.entries.every((item,i)=>item.url===urls[i]);
  }
  async function navigate(tab,urls){
    const url=urls.at(-1);
    tab.linkedBrowser.loadURI(Services.io.newURI(url),{triggeringPrincipal:principal,
      loadFlags:urls.length===1?Components.interfaces.nsIWebNavigation.LOAD_FLAGS_REPLACE_HISTORY:0});
    await until(async()=>{
      await flush();
      return tab.linkedBrowser.currentURI.spec===url && matches(tab,urls);
    },"record complete history of length "+urls.length);
  }
  const add=()=>gb.addTab("about:blank",{inBackground:true,triggeringPrincipal:principal});
  async function author(tab,i,urls){
    ss.setCustomTabValue(tab,nonce,String(i));
    await navigate(tab,urls);
  }
  if(!index){
    check(gb.tabs.length===1 && api.getSelectedWorkspaceID()===nonce,"old A starts with one tab");
    const left=gb.selectedTab;
    await author(left,0,before[0]);
    const right=add();
    await author(right,1,before[1]);
    const created=gb.addTabSplitView([left,right],{insertBefore:left});
    check(created && gb.activeSplitView===created && gb.selectedTab===left,"native pair created in A");
    await until(()=>ss.getCustomTabValue(left,groupKey),"old Split View authored the group");
  }
  await flush();
  const tabs=Array.from(gb.tabs), pair=tabs.slice(0,2), wrapper=pair[0]?.splitview;
  let inspectIds, recordNewTab;
  if(params.identity){
    const pref="nora.dev.tab_session_identity", key="floorp-core-tab-id";
    check(prefs.prefHasUserValue(pref)===(index>0) && prefs.getBoolPref(pref,false)===managed &&
      Components.utils.isESModuleLoaded(base+"feature-host/TabSessionIdentity.sys.mjs")===managed,
      "Core tab ID trial only on the two opted-in boots");
    const id=tab=>ss.getCustomTabValue(tab,key);
    const absent=(tab,name)=>!Object.hasOwn(ss.getInternalObjectState(tab)??{},name) &&
      ss.getCustomTabValue(tab,name)==="";
    const valid=tab=>/^v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id(tab));
    if(managed) await until(()=>tabs.every(valid),"Core assigned restored tab IDs");
    const initial=tabs.map(id);
    // Only the first upgrade writes this run-specific digest to the synthetic
    // window. The downgrade adds one tab outside its ordered prefix.
    const witness=nonce+"-tab-identities";
    const digest=async ids=>{
      const bytes=new first.TextEncoder().encode(JSON.stringify([nonce,ids]));
      const hash=await first.crypto.subtle.digest("SHA-256",bytes);
      return Array.from(new Uint8Array(hash),byte=>byte.toString(16).padStart(2,"0")).join("");
    };
    let expected="";
    if(index>=2){
      const retained=before.length-Number(index===3);
      expected=await digest(initial.slice(0,retained));
    }
    inspectIds=label=>{
      const count=managed?tabs.length:index===0?0:before.length;
      const assigned=tabs.slice(0,count);
      check(assigned.every(valid) && new Set(assigned.map(id)).size===count &&
        tabs.slice(count).every(tab=>absent(tab,key)) && tabs.every(tab=>absent(tab,"floorp-qa-core-tab-id")) &&
        initial.every((value,i)=>id(tabs[i])===value) && ss.getCustomWindowValue(first,witness)===expected,
        label+" stable ordered Core IDs, "+count+" assigned out of "+tabs.length);
    };
    recordNewTab=async tab=>{
      if(managed) await until(()=>valid(tab),"Core assigned the new B tab");
      initial.push(id(tab));
      if(index===1){
        expected=await digest(initial);
        ss.setCustomWindowValue(first,witness,expected);
      }
    };
  }
  // The QA witness is independent of both features. Never rewrite lost
  // memberships or split markers, even if a later selection could repair them.
  const saved=index ? JSON.parse(ss.getCustomWindowValue(first,nonce)) : {
    group:ss.getCustomTabValue(pair[0],groupKey), id:wrapper.splitViewId, split:splitBytes()
  };
  function inspect(label,histories){
    inspectIds?.(label);
    const {order,defaultID,data}=JSON.parse(workspaceBytes());
    const [a,b]=order;
    check(a===nonce && defaultID===nonce && order.length===(saved.workspace?2:1) &&
      data.length===order.length && order.every(id=>api.isWorkspaceID(id)) &&
      data.some(([id,item])=>id===a && item.name==="Old v4") &&
      (!saved.workspace || (b!==a && saved.workspace===workspaceBytes())),label+" workspace records");
    check(tabs.length===histories.length && gb.tabs.length===tabs.length &&
      tabs.every((tab,i)=>gb.tabs[i]===tab && tab.isConnected && matches(tab,histories[i]) &&
        ss.getCustomTabValue(tab,nonce)===String(i) && tab.getAttribute(membership)===(i<2?a:b) &&
        !ss.getCustomTabValue(tab,"hiddenBy")),label+" exact identities, memberships, order and full histories");
    check(wrapper && Number.isSafeInteger(saved.id) && wrapper.splitViewId===saved.id &&
      wrapper.tabs.length===2 && pair.every((t,i)=>wrapper.tabs[i]===t && t.splitview===wrapper) &&
      tabs.slice(2).every(t=>!t.splitview),label+" same native split and ordered panes");
    check(saved.group && tabs.every((t,i)=>ss.getCustomTabValue(t,groupKey)===(i<2?saved.group:"") &&
      ss.getCustomTabValue(t,paneKey)===(i<2?String(i):"")),label+" historical group and pane markers");
    const {groups}=JSON.parse(splitBytes());
    check(saved.split===splitBytes() && groups.length===1 && groups[0].groupId===saved.group &&
      groups[0].layout==="vertical" && JSON.stringify(groups[0].paneSizes)===settings["floorp.splitView.paneSizes"] &&
      Object.entries(settings).every(([key,value])=>prefs.getStringPref(key)===value),label+" layout, ratios and preference bytes");
  }
  const inB=()=>gb.selectedTab===tabs.at(-1) && !gb.activeSplitView &&
    api.getSelectedWorkspaceID()===JSON.parse(workspaceBytes()).order[1] && tabs.slice(2).every(t=>!t.hidden);
  inspect("before",before);
  if(index){
    check(inB(),"restored the newest B tab before any selection");
    if(managed && params.fromManaged){
      check(pair.every(t=>!t.hidden && gb.visibleTabs.includes(t)) && !wrapper.hidden &&
        first.getComputedStyle(wrapper).display!=="none","managed Workspaces left both A panes visible");
    }else if(managed)check(pair.every(t=>t.hidden),"old Workspaces left both A panes hidden");
    api.changeWorkspace(nonce);
  }
  check(api.getSelectedWorkspaceID()===nonce && pair.includes(gb.selectedTab) && gb.activeSplitView===wrapper &&
    pair.every(t=>!t.hidden && gb.visibleTabs.includes(t)) && !wrapper.hidden &&
    first.getComputedStyle(wrapper).display!=="none" && tabs.slice(2).every(t=>t.hidden),
    "A reachable through Workspaces before touching individual panes");
  for(const i of [1-pane,pane]){
    gb.selectedTab=pair[i];
    await until(()=>gb.selectedTab===pair[i] && !pair[i].hasAttribute("pending") &&
      pair[i].linkedBrowser.currentURI.spec===before[i].at(-1),"visit pane "+i);
  }
  inspect("active A",before);
  const originalTab=gb.selectedTab;
  const request=(items=pair,id=saved.group,insertBefore=items[0])=>gb.addTabSplitView(items,{id,insertBefore});
  function reject(call,label){
    let error="";
    try{call();}catch(e){error=e.message}
    check(error==="Unexpected id type: string",label+" retains the original failure");
    check(gb.activeSplitView===wrapper && gb.selectedTab===originalTab &&
      pair.every((t,i)=>t.splitview===wrapper && t===wrapper.tabs[i]),label+" keeps the same split");
  }
  reject(()=>request(pair,saved.group+"x"),"other annotation");
  reject(()=>request([...pair].reverse()),"reversed panes");
  reject(()=>request(pair,saved.group,pair[1]),"other insertion point");
  reject(()=>request([pair[0]]),"only one pane");
  reject(()=>request([pair[0],pair[0]]),"same pane twice");
  reject(()=>gb.addTabSplitView(pair,{id:saved.group,trigger:"menu_add",insertBefore:pair[0]}),"native menu");
  ss.setCustomTabValue(pair[1],"hiddenBy","another-owner");
  try{
    reject(()=>request(),"claimed second pane");
    check(ss.getCustomTabValue(pair[1],"hiddenBy")==="another-owner","preserves owner");
  }finally{ss.deleteCustomTabValue(pair[1],"hiddenBy")}
  check(request()===wrapper && gb.selectedTab===originalTab && gb.activeSplitView===wrapper,"exact retry returns the existing split and preserves selection");
  inspect("after requests",before);
  check(gb.tabpanels.getAttribute("split-view-layout")==="vertical","restored layout applied");
  await navigate(pair[pane],after[pane]);
  if(!index){
    api.createNoNameWorkspace();
    saved.workspace=workspaceBytes();
    ss.setCustomWindowValue(first,nonce,JSON.stringify(saved));
  }else{
    api.changeWorkspace(JSON.parse(saved.workspace).order[1]);
    check(inB(),"return to the same selected B tab");
  }
  const next=index ? add() : gb.selectedTab;
  await author(next,tabs.length,after.at(-1));
  tabs.push(next);
  gb.selectedTab=next;
  await flush();
  if(recordNewTab) await recordNewTab(next);
  inspect("after user operations",after);
  check(inB() && pair.every(t=>t.hidden===!managed),"B selected with the expected suspended panes at shutdown");
`;

if (import.meta.main) {
  const control = Deno.args[0] === "--old-control";
  const forward = Deno.args[0] === "--forward";
  const identity = Deno.args[0] === "--identity";
  if (Deno.args.length !== (control || forward || identity ? 1 : 0)) {
    throw new Error(
      "Expected no options, --old-control, --forward or --identity",
    );
  }
  await verifyLegacyFixture("workspaces-7e44eb3", requireLegacyWorkspace);
  await verifyLegacyFixture("split-view-7e44eb3", requireLegacySplit);
  await runNativeQA(
    control
      ? "feature-combined-control"
      : forward
      ? "feature-combined-forward"
      : identity
      ? "feature-combined-identity"
      : "feature-combined-compat",
    combinedCompatScript,
    control ? historicalControl : (nonce) =>
      combinedCompatPlan(
        nonce,
        forward ? "forward" : identity ? "identity" : "roundtrip",
      ),
  );
}
