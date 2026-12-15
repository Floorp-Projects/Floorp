// SPDX-License-Identifier: MPL-2.0

// UV-03/12. Run only in a disposable Linux dev assembly. Prepare the pinned
// historical source in this copy before starting Vite. Never use this copy
// for a packaged build. No user profile or external archive is an input.
// prior=browser-features/chrome/common/workspaces-7e44eb3
// mkdir "$prior" && git archive 7e44eb3d9effafce8b535952a8d3b497bd713da8:browser-features/chrome/common/workspaces | tar -x -C "$prior"
// deno run -A tools/src/feature_host_workspace_compat_acceptance.ts
// Append --migrated to carry a migrated PF11 record across both readers.
// Append --hidden-split to compare old and current recovery of hidden native panes.
// Use --hidden-split-identity to also verify IDs in the two managed readers.
// Use --hidden-split-core to recover that session without a live controller.
// Use --restoring-split to interrupt Core recovery with a native tab restore.
// Use --interrupted-restart to quit while a different owner still holds a pane.
// Use --interrupted-close to exercise native close actions, Ctrl+Tab and All Tabs.
// Use --revoked-split to retire the trial during each final ownership read.
// Use --claimed-split for an external claim just before each native reveal.
// Use --claimed-split-native for the same claim without the Core ID trial.
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { PROJECT_ROOT } from "./defines.ts";
import { runNativeQA } from "./feature_host_native_qa.ts";

const previous = "7e44eb3d9effafce8b535952a8d3b497bd713da8";
const treeSha256 =
  "fdea2263407050ada0c1a5c440276b2ccc7da3e8262af793f9cf56ecfe8af7a3";
const prior = "workspaces-7e44eb3";

async function sha256(bytes: Uint8Array<ArrayBuffer>) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(
    new Uint8Array(digest),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}
type Entry = [string, string];
export function digestEntries(entries: Entry[]) {
  const ordered = [...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return sha256(new TextEncoder().encode(JSON.stringify(ordered)));
}

export async function requireLegacyWorkspace(entries: Entry[]) {
  assertEquals(
    await digestEntries(entries),
    treeSha256,
    "unexpected prior Workspaces tree",
  );
}

export async function verifyLegacyFixture(
  directory: string,
  verify: (entries: Entry[]) => Promise<void>,
) {
  const root = join(PROJECT_ROOT, "browser-features/chrome/common", directory);
  assertEquals(await Deno.realPath(root), root);
  const entries: Entry[] = [];
  async function scan(dir: string) {
    for await (const entry of Deno.readDir(join(root, dir))) {
      const name = join(dir, entry.name);
      assert(!entry.isSymlink && (entry.isDirectory || entry.isFile));
      if (entry.isDirectory) await scan(name);
      else {
        entries.push([
          name,
          await sha256(await Deno.readFile(join(root, name))),
        ]);
      }
    }
  }
  await scan("");
  await verify(entries);
}

export function compatStages(
  current: string,
  directory: string,
  digest: string,
) {
  return ["old-seed", "upgrade", "downgrade", "upgrade-again"].map(
    (boot, index) => {
      const entry = "./" + (index % 2 === 1 ? current : directory) +
        "/index.ts";
      return {
        boot,
        copySessionFromPrevious: index > 0,
        params: { index, entry, previous, treeSha256: digest },
        prefs: {
          "noraneko.features.enabled": JSON.stringify({
            common: [entry],
            static: [],
          }),
        },
      };
    },
  );
}

export function compatPlan(nonce: string) {
  return compatStages("workspaces", prior, treeSha256).map(
    (stage, index) => {
      const managed = index % 2 === 1;
      return {
        ...stage,
        params: { ...stage.params, managed },
        prefs: {
          ...stage.prefs,
          "floorp.workspaces.enabled": true,
          "nora.dev.workspace_tab_session": managed,
          ...(index === 0
            ? {
              "floorp.workspaces.v4.store": JSON.stringify({
                defaultID: nonce,
                data: [[nonce, { name: "Old v4", userContextId: 0 }]],
                order: [nonce],
              }),
            }
            : {}),
        },
      };
    },
  );
}

// The same ordinary session and an actual PF11 file reach the migration
// reader. Only the first two boots set an empty v4 destination. Later code
// changes must consume the latest orderly shutdown, including user edits.
export function migratedCompatPlan(nonce: string) {
  const [, current, old] = compatPlan(nonce);
  const empty = JSON.stringify({
    defaultID: "00000000-0000-0000-0000-000000000000",
    data: [],
    order: [],
  });
  return [
    "prepare-pf11",
    "migrate",
    "downgrade",
    "upgrade-again",
    "downgrade-again",
  ].map(
    (boot, i) => {
      const reader = i === 0 || i % 2 === 1 ? current : old;
      return {
        boot,
        restartPrevious: i === 1,
        copySessionFromPrevious: i >= 2,
        params: { ...reader.params, index: i - 1, migrated: true },
        prefs: {
          ...reader.prefs,
          ...(i < 2 ? { "floorp.workspaces.v4.store": empty } : {}),
        },
        verifyLog(output: string) {
          const migrations =
            output.split("Workspaces migration: store updated").length - 1;
          assertEquals(migrations, i === 1 ? 1 : 0);
          return i === 1
            ? "one real PF11 publication"
            : "no repeated migration";
        },
      };
    },
  );
}

// Keep the Core, Runtime and Vite loader fixed. Only the Workspaces entry
// changes. Each iteration consumes the previous browser's orderly-shutdown
// files, including mutations made *after* upgrade and again after downgrade.
const workspaceSetup = `
  const {index,entry,managed,previous,treeSha256}=params;
  const {TabStateFlusher}=ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
  const gb=first.gBrowser;
  const membership="floorpWorkspaceId";
  const store=()=>JSON.parse(prefs.getStringPref("floorp.workspaces.v4.store"));
  const url=i=>"about:robots#workspace-" + nonce + "-" + i;
  const principal=Services.scriptSecurityManager.getSystemPrincipal();
  const selected=JSON.parse(prefs.getStringPref("noraneko.features.enabled"));
  check(selected.common.length===1 && selected.common[0]===entry && selected.static.length===0 &&
    prefs.getBoolPref("nora.dev.workspace_tab_session")===managed,"only requested Workspaces candidate selected");
  check(windows().length===1 && !PrivateBrowsingUtils.isWindowPrivate(first),"one normal browser window");
  const expectedWorkspace=params.restoreB ? store().order[1] : nonce;
  await until(()=>first.workspacesFuncs && gb.selectedTab.getAttribute(membership)===
    (params.migrated?store().defaultID:expectedWorkspace),"restored original selection");
  const api=first.workspacesFuncs;
  check(managed ? api.ownsTabVisibility?.()===true &&
    Components.utils.isESModuleLoaded(base+"feature-host/WorkspaceTabSession.sys.mjs")
    : typeof api.ownsTabVisibility==="undefined","expected controller actually running");
  const available=JSON.parse(prefs.getStringPref("noraneko.features.all")).common;
  check(available.includes("./workspaces/index.ts") && available.includes("./workspaces-7e44eb3/index.ts"),
    "loader offers both entries with pinned prior source " + previous + " SHA256 " + treeSha256);
  const recorded=tab=>{
    const state=JSON.parse(ss.getTabState(tab));
    return state.entries[(state.index||state.entries.length)-1]?.url;
  };
  async function author(tab,i){
    ss.setCustomTabValue(tab,nonce,String(i));
    ss.setCustomTabValue(tab,nonce+"-membership",tab.getAttribute(membership));
    tab.linkedBrowser.loadURI(Services.io.newURI(url(i)),{triggeringPrincipal:principal});
    await until(async()=>{
      await TabStateFlusher.flushWindow(first);
      return recorded(tab)===url(i);
    },"flush authored tab "+i);
  }
`;

export const compatScript = workspaceSetup + `
  const migratedName="PF11 仕事 📝";
  if (params.migrated) {
    const root=PathUtils.join(profile,"Workspaces");
    const source=PathUtils.join(root,"Workspaces.json");
    if(index===-1) {
      const tab=gb.selectedTab;
      const id=tab.getAttribute(membership);
      check(id && id===store().defaultID && gb.tabs.length===1,"one managed source member");
      await author(tab,0);
      const legacy=JSON.stringify({windows:{one:{[id]:{
        id,name:migratedName,defaultWorkspace:true,tabs:[],icon:null,userContextId:"2"
      }}}});
      await IOUtils.makeDirectory(root,{ignoreExisting:true});
      await IOUtils.writeUTF8(source,legacy,{noOverwrite:true});
      check(await IOUtils.readUTF8(source)===legacy && store().data[0][1].name!==migratedName,
        "old format exists separately from the temporary v4 seed");
      return {checks,runtime:Services.appinfo.version};
    }
    check(!await IOUtils.exists(source),"verified migration retired the source before code changes");
    check(!prefs.getBoolPref("nora.dev.tab_session_identity",false),"the identity trial stays off");
  }
  const original=params.migrated?ss.getCustomTabValue(gb.tabs[0],nonce+"-membership"):nonce;
  const inspect=(n,label)=>{
    const {data,order,defaultID}=store();
    const tabs=Array.from(gb.tabs);
    check(original && defaultID===original && tabs.length===n && order.length===n && data.length===n &&
      new Set(order).size===n && order[0]===original && data.some(([key,record])=>key===original &&
        (params.migrated ? record.name===migratedName && record.userContextId===2 : record.name==="Old v4")),
      label+" original metadata and exact workspace count");
    check(tabs.every((tab,i)=>recorded(tab)===url(i) && ss.getCustomTabValue(tab,nonce)===String(i) &&
      tab.getAttribute(membership)===order[i] && api.isWorkspaceID(order[i]) &&
      ss.getCustomTabValue(tab,nonce+"-membership")===order[i]),label+" exact identities, locations, membership and order");
    check(gb.selectedTab===tabs[0] && !tabs[0].hidden && api.getSelectedWorkspaceID()===original,
      label+" restored selection");
    for(const [i,tab] of tabs.entries()){
      api.changeWorkspace(order[i]);
      check(gb.selectedTab===tab && !tab.hidden && tabs.every(t=>t===tab||t.hidden) &&
        gb.tabs.length===n && api.getSelectedWorkspaceID()===order[i],label+" restored tab reachable "+i);
    }
    api.changeWorkspace(original);
    check(gb.selectedTab===tabs[0] && !tabs[0].hidden && gb.tabs.length===n,label+" return to original tab");
  };
  if(index===0 && !params.migrated)await author(gb.selectedTab,0);
  const count=index+1;
  inspect(count,"before");
  if(index<3){
    const id=api.createNoNameWorkspace();
    const tab=gb.selectedTab;
    check(gb.tabs.length===count+1 && id!==original && tab.getAttribute(membership)===id,"new user operation in "+boot);
    await author(tab,count);
    api.changeWorkspace(original);
    inspect(count+1,"after");
  }
  await TabStateFlusher.flushWindow(first);
`;

// Each reader gets an independent copy of the same orderly shutdown. Only
// Workspaces is loaded. Gecko creates and restores the actual split wrapper.
export function hiddenSplitPlan(nonce: string, identity = false) {
  const [seed, trial, control] = compatPlan(nonce);
  return [seed, control, trial, trial].map(({ params, prefs }, i) => ({
    boot: ["old-hidden-seed", "old-control", "upgrade", "interrupt"][i],
    copySessionFromFirst: i !== 0,
    params: {
      ...params,
      restoreB: i !== 0,
      ...(identity && params.managed ? { identity: true } : {}),
    },
    prefs: {
      ...prefs,
      "browser.tabs.splitView.enabled": true,
      ...(identity && params.managed
        ? { "nora.dev.tab_session_identity": true }
        : {}),
    },
  }));
}

// The numbered-tab shortcut uses visibleTabs, independently of the wrapper's
// CSS. Exercise it even if the list is wrong so a failure records whether
// Gecko also activated the claimed peer's content panel.
const interruptedSelection = `
  {
    const originalTab=gb.tabs[2];
    check(gb.tabs[0]===pair[0] && gb.tabs[1]===pair[1] && gb.selectedTab===originalTab,
      "interrupted split precedes the selected ordinary tab");
    const visible=Array.from(gb.visibleTabs);
    gb.selectTabAtIndex(0);
    const panels=gb.tabpanels.splitViewPanels;
    const active=pair.map(tab=>!!first.document.getElementById(tab.linkedPanel)?.classList.contains("split-view-panel-active"));
    const state=" visible="+visible.map(tab=>gb.tabs.indexOf(tab)).join(",")+
      " selected="+gb.tabs.indexOf(gb.selectedTab)+" activeSplit="+!!gb.activeSplitView+
      " panels="+panels.length+" peerListed="+panels.includes(pair[1].linkedPanel)+" active="+active;
    check(gb.selectedTab===originalTab && !gb.activeSplitView && panels.length===0 && !active.some(Boolean),
      "numbered shortcut cannot activate an interrupted split"+state);
    check(visible.length===1 && visible[0]===originalTab,
      "both panes stay outside numbered navigation until recovery completes"+state);
    if(boot==="last-show" || boot==="last-reopened"){
      check(wrapper.hidden && ss.getCustomTabValue(pair[0],"hiddenBy")===nonce &&
        !ss.getCustomTabValue(pair[1],"hiddenBy"),"numbered navigation preserves the late claim"+state);
    }else{
      check(wrapper.hidden && pair[1].hidden && ss.getCustomTabValue(pair[1],"hiddenBy")===nonce,
        "numbered navigation preserves the sibling claim"+state);
    }
  }
`;

export const hiddenSplitScript = workspaceSetup + `
  check(prefs.getBoolPref("browser.tabs.splitView.enabled") &&
    !first.document.getElementById("floorp-split-view-styles"),"native split without the Split View feature");
  if(!params.restoreB){
    check(!managed && gb.tabs.length===1 && api.getSelectedWorkspaceID()===nonce,"old Workspaces starts in A");
    const left=gb.selectedTab;
    await author(left,0);
    const right=gb.addTab("about:blank",{inBackground:true,triggeringPrincipal:principal});
    check(right.getAttribute(membership)===nonce,"old Workspaces adopts the second A tab");
    await author(right,1);
    const created=gb.addTabSplitView([left,right],{insertBefore:left});
    gb.selectedTab=right;
    check(created && gb.activeSplitView===created && gb.selectedTab===right &&
      !left.hidden && !right.hidden,"old A contains only the active native pair");
    const id=api.createNoNameWorkspace();
    check(id!==nonce && gb.selectedTab.getAttribute(membership)===id,"old Workspaces creates and selects B");
    await author(gb.selectedTab,2);
    await TabStateFlusher.flushWindow(first);
  }
  const {order,data,defaultID}=store();
  const [a,b]=order;
  const tabs=Array.from(gb.tabs);
  const pair=tabs.slice(0,2), current=tabs[2], wrapper=pair[0]?.splitview;
  const readID=tab=>ss.getCustomTabValue(tab,"floorp-core-tab-id");
  const trial=!!params.identity;
  check(prefs.getBoolPref("nora.dev.tab_session_identity",false)===trial &&
    (!trial || managed),"identity trial only on requested managed readers");
  if(trial) await until(()=>tabs.every(t=>readID(t).startsWith("v1:")),"Core observed the three restored tabs");
  const ids=tabs.map(readID);
  check(trial ? new Set(ids).size===3 && ids.every(id=>
    /^v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))
    : ids.every(id=>id===""),"three distinct IDs or no IDs outside the trial");
  const sameIDs=label=>check(tabs.every((tab,i)=>readID(tab)===ids[i]),
    label+" no ID was replaced or reassigned");
  const contents=label=>{
    sameIDs(label);
    check(gb.tabs.length===3 && tabs.length===3 && tabs.every((tab,i)=>
      gb.tabs[i]===tab && tab.isConnected && recorded(tab)===url(i) &&
      ss.getCustomTabValue(tab,nonce)===String(i) &&
      tab.getAttribute(membership)===(i<2?a:b) &&
      ss.getCustomTabValue(tab,nonce+"-membership")===(i<2?a:b) &&
      !ss.getCustomTabValue(tab,"hiddenBy")),label+" original tabs, history, order, memberships and no other owner");
    check(wrapper && Number.isSafeInteger(wrapper.splitViewId) && wrapper.tabs.length===2 &&
      pair.every((tab,i)=>tab.splitview===wrapper && wrapper.tabs[i]===tab) && !current.splitview,
      label+" intact native pair and ordinary B");
  };
  check(order.length===2 && data.length===2 && defaultID===nonce && a===nonce &&
    b!==a && api.isWorkspaceID(a) && api.isWorkspaceID(b),"exact A and B metadata");
  contents("before");
  check(api.getSelectedWorkspaceID()===b && gb.selectedTab===current && !current.hidden && !gb.activeSplitView,
    "B selected with a suspended native split");
  const state=()=> " hidden="+pair.map(t=>t.hidden).join(",")+" wrapperHidden="+wrapper.hidden+
    " selectedB="+(gb.selectedTab===current)+" workspaceB="+(api.getSelectedWorkspaceID()===b);
  check(pair.every(tab=>tab.hidden && JSON.parse(ss.getTabState(tab)).hidden),
    "both A panes hidden before switching"+state());
  if(params.restoreB){
    // Selecting a pane directly can implicitly reveal its sibling. Inspect the
    // result of the user switch before making any direct selections.
    if(boot==="interrupt"){
      const shows=[];
      const takeOwnership=()=>{
        shows.push(0);
        ss.setCustomTabValue(pair[1],"hiddenBy",nonce);
      };
      const observePeer=()=>shows.push(1);
      pair[0].addEventListener("TabShow",takeOwnership,{once:true});
      pair[1].addEventListener("TabShow",observePeer);
      try {
        api.changeWorkspace(a);
        check(shows.join()==="0" && !pair[0].hidden && pair[1].hidden &&
          wrapper.hidden && ss.getCustomTabValue(pair[1],"hiddenBy")===nonce &&
          gb.selectedTab===current && api.getSelectedWorkspaceID()===b &&
          !current.hidden && api.ownsTabVisibility(),
          "synchronous sibling claim interrupts selection without dismissing the existing session"+state());
        api.changeWorkspace(a);
        check(shows.join()==="0" && pair[1].hidden && wrapper.hidden &&
          ss.getCustomTabValue(pair[1],"hiddenBy")===nonce && gb.selectedTab===current,
          "subsequent attempt preserves the new owner"+state());
        ${interruptedSelection}
        check(shows.join()==="0" && api.getSelectedWorkspaceID()===b && api.ownsTabVisibility(),
          "navigation preserves the session and does not show the claimed pane"+state());
        sameIDs("interrupted switch");
      } finally {
        pair[0].removeEventListener("TabShow",takeOwnership);
        pair[1].removeEventListener("TabShow",observePeer);
        ss.deleteCustomTabValue(pair[1],"hiddenBy");
      }
    }
    const progress=[];
    const paneState=()=>pair.map(t=>t.hasAttribute("pending")?"p":t.linkedPanel?"l":"x").join("");
    const inspect=e=>progress.push(e.type+"."+pair.indexOf(e.target)+":"+paneState());
    const events=["SSWindowStateBusy","SSWindowStateReady","SSWindowRestoring",
      "SSTabRestoring","SSTabRestored","TabSelect","TabShow","TabHide","TabMove"];
    if(managed){
      progress.push("before:"+paneState());
      for(const e of events)first.addEventListener(e,inspect,true);
    }
    try { api.changeWorkspace(a); }
    finally{
      if(managed){
        for(const e of events)first.removeEventListener(e,inspect,true);
        progress.push("after:"+paneState());
      }
    }
    contents("after switch");
    check(api.getSelectedWorkspaceID()===a && pair.includes(gb.selectedTab) &&
      gb.activeSplitView===wrapper && !wrapper.hidden && first.getComputedStyle(wrapper).display!=="none" &&
      pair.every(t=>!t.hidden && gb.visibleTabs.includes(t)) && current.hidden,
      "return to A reveals the native pair without a replacement"+state()+" trace="+progress.slice(0,16).join());
    if(managed) check(progress.filter(item=>item.startsWith("TabSelect.")).length===1,
      "one user switch selects exactly one pane, including after a sibling claim");
    for(const [i,tab] of pair.entries()){
      gb.selectedTab=tab;
      await until(()=>gb.selectedTab===tab && !tab.hidden && !tab.hasAttribute("pending") &&
        tab.linkedBrowser.currentURI.spec===url(i),"reach original pane "+i);
    }
    api.changeWorkspace(b);
    await TabStateFlusher.flushWindow(first);
    contents("after round trip");
    check(api.getSelectedWorkspaceID()===b && gb.selectedTab===current && !current.hidden &&
      !gb.activeSplitView,"B remains reachable after visiting both panes");
    if(managed){
      api.changeWorkspace(a);
      check(api.getSelectedWorkspaceID()===a && pair.includes(gb.selectedTab) &&
        gb.activeSplitView===wrapper && !wrapper.hidden && pair.every(t=>!t.hidden),
        "A remains reachable on the next explicit switch"+state());
      contents("subsequent visit");
    }
  }
`;

export function hiddenCorePlan(nonce: string) {
  return [
    hiddenSplitPlan(nonce)[0],
    ...["absent", "disabled"].map((boot) => ({
      boot,
      copySessionFromFirst: true,
      prefs: {
        "browser.tabs.splitView.enabled": true,
        "nora.dev.workspace_tab_session": false,
        "noraneko.features.enabled": JSON.stringify({
          common: boot === "disabled" ? ["./workspaces/index.ts"] : [],
          static: [],
        }),
        "floorp.workspaces.enabled": boot === "absent",
      },
    })),
  ];
}

export function restoringSplitPlan(nonce: string) {
  const [seed, absent] = hiddenCorePlan(nonce);
  return [
    seed,
    ...["restore-busy", "restore-ready", "restore-second", "restore-wrapper"]
      .map((boot) => ({ ...absent, boot })),
  ];
}

export function interruptedRestartPlan(nonce: string) {
  const [seed, absent] = hiddenCorePlan(nonce);
  return [
    seed,
    { ...absent, boot: "interrupted" },
    { boot: "reopened", restartPrevious: true, prefs: absent.prefs },
    { ...absent, boot: "last-show" },
    { boot: "last-reopened", restartPrevious: true, prefs: absent.prefs },
  ];
}

export function revokedSplitPlan(nonce: string) {
  const [seed, absent] = hiddenCorePlan(nonce);
  return [
    seed,
    ...["revoke-first", "revoke-second", "revoke-wrapper"].map((boot) => ({
      ...absent,
      boot,
    })),
  ];
}

export function claimedSplitPlan(nonce: string, identity = true) {
  const [seed, absent] = hiddenCorePlan(nonce);
  return [
    seed,
    ...["claim-first", "claim-second", "claim-wrapper"].map((boot) => ({
      ...absent,
      boot,
      ...(identity ? {} : { params: { nativeClaim: true } }),
      prefs: identity
        ? { ...absent.prefs, "nora.dev.tab_session_identity": true }
        : absent.prefs,
    })),
  ];
}

export function interruptedClosePlan(nonce: string) {
  const [seed, absent] = hiddenCorePlan(nonce);
  // Enable Gecko's MRU listener before restore so it observes every TabShow.
  const prefs = { ...absent.prefs, "browser.ctrlTab.sortByRecentlyUsed": true };
  return [
    seed,
    { ...absent, prefs, boot: "close-ordinary" },
    { ...absent, prefs, boot: "close-others" },
  ];
}

export const hiddenCoreScript = `
  if(boot==="old-hidden-seed"){
    ${hiddenSplitScript}
  } else {
    const gb=first.gBrowser;
    const features=JSON.parse(prefs.getStringPref("noraneko.features.enabled"));
    check(features.common.join()===(boot==="disabled"?"./workspaces/index.ts":"") &&
      features.static.length===0 && prefs.getBoolPref("floorp.workspaces.enabled")===(boot!=="disabled") &&
      !first.workspacesFuncs && !Components.utils.isESModuleLoaded(base+"feature-host/WorkspaceTabSession.sys.mjs"),
      "no active controller or trial adapter");
    const key="floorp.workspaces.v4.store";
    const store=prefs.getStringPref(key);
    const [a,b]=JSON.parse(store).order;
    const tabs=Array.from(gb.tabs), [left,right,original]=tabs, wrapper=left.splitview;
    const pair=[left,right];
    function intact(label){
      check(a===nonce && b!==a && tabs.length===3 && gb.tabs.length===3 &&
        tabs.every((tab,i)=>{
          const state=JSON.parse(ss.getTabState(tab));
          return tab.isConnected && gb.tabs[i]===tab && tab.getAttribute("floorpWorkspaceId")===(i===2?b:a) &&
            state.entries[(state.index||state.entries.length)-1]?.url==="about:robots#workspace-"+nonce+"-"+i &&
            ss.getCustomTabValue(tab,nonce)===String(i) &&
            ss.getCustomTabValue(tab,nonce+"-membership")===(i===2?b:a);
        }) && prefs.getStringPref(key)===store && !first.workspacesFuncs &&
        wrapper && wrapper.tabs.length===2 && pair.every((t,i)=>t.splitview===wrapper && wrapper.tabs[i]===t),
        label+" original tabs, order, memberships and stored data");
    }
    intact("before");
    const menu=first.document.getElementById("floorp-feature-recovery");
    const command=()=>{
      menu.querySelector("menupopup").dispatchEvent(new first.Event("popupshowing",{bubbles:true}));
      return first.document.getElementById("floorp-feature-recovery-show-split");
    };
    const late=boot==="last-show" || boot==="last-reopened";
    const savedHidden=tab=>JSON.parse(ss.getTabState(tab)).hidden;
    if(boot.startsWith("restore-")){
      // A different tab restores under the same menu, owner, selection and
      // native split. Only its restore epoch can retire the queued action.
      const boundary=boot==="restore-second"?1:boot==="restore-wrapper"?2:0;
      const other=gb.addTab("about:blank",{inBackground:true,skipAnimation:true,
        triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()});
      const old=command();
      check(old && !old.disabled && wrapper.hidden && pair.every(t=>t.hidden),
        boot+" pending hidden panes and attached offer");
      const shown=[];
      let busy=0,complete=0,guarded=false;
      const begin=()=>{
        busy++;
        if(boot==="restore-busy"){
          old.doCommand();
          guarded=!command() &&
            !first.document.getElementById("floorp-feature-recovery-diagnostics").disabled &&
            !first.document.getElementById("floorp-feature-recovery-startup").disabled;
        }
      };
      const end=()=>complete++;
      const restore=()=>ss.setTabState(other,JSON.stringify({entries:[{url:"about:blank#restore-pair"}],index:1}));
      const onShow=e=>{
        if(!pair.includes(e.target))return;
        shown.push(pair.indexOf(e.target));
        if(boundary && shown.length===boundary)restore();
      };
      try {
        gb.tabContainer.addEventListener("TabShow",onShow);
        first.addEventListener("SSWindowStateBusy",begin);
        first.addEventListener("SSWindowStateReady",end);
        if(boundary)old.doCommand();
        else restore();
        await until(()=>busy>0 && complete===busy,boot+" real restore finished");
        if(boot==="restore-ready"){
          check(old.isConnected && !old.disabled,boot+" old item remains on the same menu");
          old.doCommand();
        }
        if(boot==="restore-busy")check(guarded,boot+" no split offer during Busy, independent controls active");
        check(shown.join()===[0,1].slice(0,boundary).join() && pair.every((t,i)=>t.hidden===(i>=boundary)) &&
          wrapper.hidden && !gb.activeSplitView && gb.selectedTab===original && !original.hidden,
          boot+" no stale pane or wrapper reveal; TabShow order="+shown.join());
        check(pair.every(savedHidden) && !savedHidden(original) && pair.every(t=>!gb.visibleTabs.includes(t)),
          boot+" unpublished panes absent from saved and visible tabs");
      } finally {
        first.removeEventListener("SSWindowStateBusy",begin);
        first.removeEventListener("SSWindowStateReady",end);
        gb.tabContainer.removeEventListener("TabShow",onShow);
        gb.removeTab(other,{animate:false});
      }
      intact(boot+" before retry");
      const fresh=command();
      check(fresh && !fresh.disabled,boot+" new recovery offer after Ready");
      fresh.doCommand();
      check(!wrapper.hidden && !gb.activeSplitView && gb.selectedTab===original && !command() &&
        pair.every(t=>!t.hidden && gb.visibleTabs.includes(t)) && tabs.every(t=>savedHidden(t)===false),
        boot+" fresh command restores both panes without selecting them");
      intact(boot+" after retry");
      return {checks,runtime:Services.appinfo.version};
    }
    const claim = boot.startsWith("claim-");
    if (boot.startsWith("revoke-") || claim) {
      const key="nora.dev.workspace_tab_session";
      const boundary=["first","second","wrapper"].indexOf(boot.split("-")[1]);
      check(boundary>=0 && !prefs.getBoolPref(key) && pair.every(t=>t.hidden) &&
        wrapper.hidden && gb.selectedTab===original && !original.hidden &&
        !gb.activeSplitView && command(),"hidden legacy pair available for "+boot);
      const {admitWorkspaceTabs}=ChromeUtils.importESModule(base+"feature-host/WorkspaceTabSession.sys.mjs");
      const control=new first.AbortController(), shown=[];
      const onShow=e=>shown.push(pair.indexOf(e.target));
      const prop=Object.getOwnPropertyDescriptor(ss,"getCustomTabValue");
      const get=ss.getCustomTabValue;
      const peer = boundary===0 ? right : left;
      const record = tab=>ss.getCustomTabValue(tab,"floorp-core-tab-id");
      let reads=0, retired=false, reason, session, result, owner, records;
      try {
        if (claim && !params?.nativeClaim) {
          await until(()=>tabs.every(t=>record(t).startsWith("v1:")),"IDs for the ordinary restored tabs");
          records=tabs.map(record);
          check(new Set(records).size===3 && prefs.getBoolPref("nora.dev.tab_session_identity"),
            "three distinct IDs before the competing claim");
        } else if (claim) {
          check(!prefs.getBoolPref("nora.dev.tab_session_identity", false) &&
            !Components.utils.isESModuleLoaded(base+"feature-host/TabSessionIdentity.sys.mjs"),
            "no identity reader for the native owner check");
        }
        prefs.setBoolPref(key,true);
        session=await admitWorkspaceTabs(first,control.signal);
        const view=session.observe();
        check(view.tabs.length===3 && view.tabs[0].membership===a && view.tabs[1].membership===a &&
          view.tabs[2].selected && session.current,"trial observes the original split without selecting it");
        gb.tabContainer.addEventListener("TabShow",onShow);
        Object.defineProperty(ss,"getCustomTabValue",{configurable:true,value:function(tab,name){
          const value=get.apply(this,arguments);
          // First bind the pair. Change ownership only on the last read
          // before the indicated native operation.
          if (name==="hiddenBy" && tab===right && ++reads>1 &&
              !retired && !owner && shown.length===boundary) {
            if (claim) {
              owner="qa-split-"+nonce;
              ss.setCustomTabValue(peer,"hiddenBy",owner);
            } else {
              retired=true;
              control.abort();
            }
          }
          return value;
        }});
        try { result=session.revealSplit(view.cursor,0,view.tabs[0].ref); }
        catch(e) { reason=e.message; }
        if (claim) {
          check(owner && session.current && !reason && result===false &&
            ss.getCustomTabValue(peer,"hiddenBy")===owner &&
            (params?.nativeClaim ? !records : tabs.every((t,i)=>record(t)===records[i])) &&
            shown.join()===[0,1].slice(0,boundary).join() && pair.every((t,i)=>t.hidden===(i>=boundary)) &&
            wrapper.hidden && !gb.activeSplitView && gb.selectedTab===original && !original.hidden,
            "the whole pair respects the new claim before "+boot+" shown="+shown);
          control.abort();
        }
      } finally {
        if (prop) Object.defineProperty(ss,"getCustomTabValue",prop);
        else delete ss.getCustomTabValue;
        gb.tabContainer.removeEventListener("TabShow",onShow);
        prefs.setBoolPref(key,false);
      }
      if (!claim) check(retired && reason==="RETIRED" && !session.current &&
        shown.join()===[0,1].slice(0,boundary).join() && pair.every((t,i)=>t.hidden===(i>=boundary)) &&
        wrapper.hidden && !gb.activeSplitView && gb.selectedTab===original && !original.hidden,
        "no native reveal after "+boot+" reads="+reads+" shown="+shown+" wrapperHidden="+wrapper.hidden+" reason="+reason);
      check(pair.every(savedHidden) && !savedHidden(original) && gb.visibleTabs.length===1 &&
        gb.visibleTabs[0]===original, "no partial reveal reaches saved visibility or navigation");
      intact("after retirement");
      if (claim) {
        check(!session.current && !command() && ss.getCustomTabValue(peer,"hiddenBy")===owner,
          "Core recovery also respects the new claim");
        ss.deleteCustomTabValue(peer,"hiddenBy");
      }
      if (!claim) {
        // A new lease may inherit a still hidden wrapper with zero, one
        // or both panes already shown. Retire it inside the native check.
        const abort = new first.AbortController();
        try {
          prefs.setBoolPref(key,true);
          const pending=await admitWorkspaceTabs(first,abort.signal);
          const active=pending.observe();
          let stopped=false, rejected;
          gb.tabContainer.addEventListener("TabShow",onShow);
          Object.defineProperty(ss,"getCustomTabValue",{configurable:true,value:function(tab,name){
            const value=get.apply(this,arguments);
            if (name==="hiddenBy" && tab===right && !stopped &&
                Components.stack.caller?.filename?.includes("Tabbrowser.sys.mjs")) {
              stopped=true;
              abort.abort();
            }
            return value;
          }});
          try { pending.revealSplit(active.cursor,0,active.tabs[0].ref); }
          catch(e) { rejected=e.message; }
          check(stopped && rejected==="RETIRED" && !pending.current &&
            shown.join()===[0,1].slice(0,boundary).join() && pair.every((t,i)=>t.hidden===(i>=boundary)) &&
            wrapper.hidden && !gb.activeSplitView && gb.selectedTab===original && !original.hidden &&
            pair.every(savedHidden) && gb.visibleTabs.length===1,
            "retirement inside the native check prevents "+boot+" stopped="+stopped+
            " result="+rejected+" shown="+shown+" wrapperHidden="+wrapper.hidden);
          intact("native retirement");
        } finally {
          if(prop) Object.defineProperty(ss,"getCustomTabValue",prop);
          else delete ss.getCustomTabValue;
          gb.tabContainer.removeEventListener("TabShow",onShow);
          abort.abort();
          prefs.setBoolPref(key,false);
        }
      }
      if (claim && params?.nativeClaim) {
        const recover=command();
        let changed=false;
        gb.tabContainer.addEventListener("TabShow",onShow);
        try {
          Object.defineProperty(ss,"getCustomTabValue",{configurable:true,value:function(tab,name){
            const value=get.apply(this,arguments);
            if (name==="hiddenBy" && tab===right && !changed &&
                Components.stack.caller?.filename?.includes("Tabbrowser.sys.mjs")) {
              changed=true;
              ss.setCustomTabValue(peer,"hiddenBy",owner);
            }
            return value;
          }});
          recover.doCommand();
        } finally {
          if(prop) Object.defineProperty(ss,"getCustomTabValue",prop);
          else delete ss.getCustomTabValue;
          gb.tabContainer.removeEventListener("TabShow",onShow);
        }
        check(changed && ss.getCustomTabValue(peer,"hiddenBy")===owner &&
          shown.join()===[0,1].slice(0,boundary).join() && pair.every((t,i)=>t.hidden===(i>=boundary)) &&
          wrapper.hidden && !gb.activeSplitView && gb.selectedTab===original && !original.hidden &&
          pair.every(savedHidden) && gb.visibleTabs.length===1 && !command(),
          "the native check rejects a late pane claim before "+boot+" changed="+changed+" shown="+shown);
        intact("late native claim");
        ss.deleteCustomTabValue(peer,"hiddenBy");
      }
      command().doCommand();
      check(!wrapper.hidden && pair.every(t=>!t.hidden && gb.visibleTabs.includes(t)) &&
        tabs.every(t=>savedHidden(t)===false) && gb.selectedTab===original && !gb.activeSplitView &&
        !command(),"independent Core command reveals both panes after retirement");
      intact("after manual recovery");
      if (claim) {
        const retry=new first.AbortController();
        const change=boundary===0?left:right;
        const selected=[];
        const onSelect=e=>selected.push(tabs.indexOf(e.target));
        try {
          prefs.setBoolPref(key,true);
          const next=await admitWorkspaceTabs(first,retry.signal);
          const visible=next.observe();
          check(next.current && pair.every((t,i)=>!visible.tabs[i].hidden && !t.hidden) &&
            gb.selectedTab===original,"new lease observes a visible pair after Core recovery");
          let reads=0, changed=false;
          gb.tabContainer.addEventListener("TabSelect",onSelect);
          Object.defineProperty(ss,"getCustomTabValue",{configurable:true,value:function(tab,name){
            const value=get.apply(this,arguments);
            if(name==="hiddenBy" && tab===right && ++reads===2){
              changed=true;
              ss.setCustomTabValue(change,"hiddenBy",owner);
            }
            return value;
          }});
          let result, refused;
          try { result=next.selectMember(visible.cursor,1,visible.tabs[1].ref,"split"); }
          catch(e){ refused=e.message; }
          finally{
            if(prop) Object.defineProperty(ss,"getCustomTabValue",prop);
            else delete ss.getCustomTabValue;
          }
          check(changed && !refused && result===false && next.current &&
            !selected.length && gb.selectedTab===original && !gb.activeSplitView &&
            ss.getCustomTabValue(change,"hiddenBy")===owner &&
            (!records || tabs.every((t,i)=>record(t)===records[i])),
            "claim in the last pane read prevents native selection "+boot+
            " changed="+changed+" selections="+selected.join()+" refused="+refused);
          intact("refused pane selection");
          ss.deleteCustomTabValue(change,"hiddenBy");
          const refreshed=next.observe();
          const committed=next.selectMember(refreshed.cursor,1,refreshed.tabs[1].ref,"split");
          check(committed?.revision===refreshed.revision+1 && selected.join()==="1" &&
            gb.activeSplitView===wrapper && gb.selectedTab===right && !wrapper.hidden &&
            pair.every(t=>!t.hidden && gb.visibleTabs.includes(t)) &&
            (!records || tabs.every((t,i)=>record(t)===records[i])),
            "fresh request selects the same split once after release");
          intact("fresh selection");
        } finally{
          gb.tabContainer.removeEventListener("TabSelect",onSelect);
          retry.abort();
          prefs.setBoolPref(key,false);
        }
      }
      return {checks,runtime:Services.appinfo.version};
    }
    if(boot==="last-reopened"){
      check(ss.getCustomTabValue(left,"hiddenBy")===nonce && !ss.getCustomTabValue(right,"hiddenBy") &&
        pair.every(t=>t.hidden) && wrapper.hidden && gb.selectedTab===original && !original.hidden &&
        !gb.activeSplitView && gb.visibleTabs.length===1 && gb.visibleTabs[0]===original &&
        pair.every(t=>!first.document.getElementById(t.linkedPanel)?.classList.contains("split-view-panel-active")),
        "restored split respects the late left owner before any navigation");
      check(!command(),"no Core reveal before release of the late claim");
    }else if(boot==="reopened"){
      const claimed=ss.getCustomTabValue(right,"hiddenBy")===nonce;
      const state=" hidden="+pair.map(t=>t.hidden)+" wrapper="+wrapper.hidden+
        " selected="+gb.tabs.indexOf(gb.selectedTab)+" claimed="+claimed;
      check(claimed && right.hidden && wrapper.hidden && gb.selectedTab===original &&
        !original.hidden && !gb.activeSplitView && !command(),"restored split respects the existing owner"+state);
    }else{
      check(pair.every(t=>t.hidden) && wrapper.hidden && gb.selectedTab===original &&
        !original.hidden && !gb.activeSplitView,"hidden split and unrelated selection restored");
      const stale=command();
      check(stale && !stale.disabled,"separate Core recovery command for hidden native panes");
      ss.setCustomTabValue(right,"hiddenBy",nonce);
      stale.doCommand();
      check(wrapper.hidden && pair.every(t=>t.hidden) && ss.getCustomTabValue(right,"hiddenBy")===nonce &&
        !command(),"a new owner on the other pane prevents recovery");
      ss.deleteCustomTabValue(right,"hiddenBy");
      if(late){
        const shown=[];
        left.addEventListener("TabShow",()=>shown.push(0),{once:true});
        right.addEventListener("TabShow",()=>{
          shown.push(1);
          ss.setCustomTabValue(left,"hiddenBy",nonce);
        },{once:true});
        command().doCommand();
        check(shown.join()==="0,1" && !left.hidden && !right.hidden && wrapper.hidden &&
          !gb.activeSplitView && gb.selectedTab===original && ss.getCustomTabValue(left,"hiddenBy")===nonce &&
          !ss.getCustomTabValue(right,"hiddenBy") && !command(),
          "second TabShow claims the left pane before wrapper reveal");
      }else{
        left.addEventListener("TabShow",()=>ss.setCustomTabValue(right,"hiddenBy",nonce),{once:true});
        command().doCommand();
        check(!left.hidden && wrapper.hidden && right.hidden && gb.selectedTab===original &&
          ss.getCustomTabValue(right,"hiddenBy")===nonce && !command(),"synchronous claim stops the second reveal");
      }
    }
    ${interruptedSelection}
    if(boot==="close-ordinary" || boot==="close-others"){
      // Read the live MRU cache and the main All Tabs rows, independently of
      // visibleTabs. Hidden Tabs has its own subview.
      async function checkNavigation(label, ordinary, recovered){
        const expected=recovered?[...pair,ordinary]:[ordinary];
        const panel=first.gTabsPanel;
        check(first.ctrlTab.tabList && panel.canOpen,label+" MRU and All Tabs available");
        const mru=Array.from(first.ctrlTab.tabList);
        const matches=list=>list.length===expected.length && expected.every(t=>list.includes(t));
        const indices=list=>list.map(t=>gb.tabs.indexOf(t)).join(",");
        try {
          panel.showAllTabsPanel(null,"alltabs-button");
          await until(()=>panel.allTabsView.closest("panel")?.state==="open" &&
            panel.allTabsPanel.listenersRegistered,label+" All Tabs populated");
          const rows=Array.from(panel.allTabsViewTabs.querySelectorAll(":scope > .all-tabs-item"),
            row=>row._tab);
          const state=" expected="+indices(expected)+" MRU="+indices(mru)+" AllTabs="+indices(rows);
          check(matches(mru),label+" Ctrl+Tab candidates"+state);
          check(matches(rows),label+" All Tabs candidates"+state);
        } finally {
          panel.hideAllTabsPanel();
          await until(()=>!panel.allTabsPanel.listenersRegistered,label+" All Tabs dismissed");
        }
        check(gb.selectedTab===ordinary && !gb.activeSplitView,label+" no implicit pane selection");
      }
      await checkNavigation("interrupted",original,false);
      const ordered = gb._getTabsToTheStartFrom(original);
      const diagnostic = () => " count="+gb.tabs.length+" visible="+gb.visibleTabs.length+
        " selected="+gb.tabs.indexOf(gb.selectedTab)+" closeLeft="+ordered.length;
      for(const pane of pair){
        gb.selectedTab=pane;
        check(gb.selectedTab===original && !gb.activeSplitView && wrapper.hidden && right.hidden &&
          ss.getCustomTabValue(right,"hiddenBy")===nonce,"direct selection cannot open the claimed split");
      }
      if(boot==="close-ordinary"){
        gb.removeTab(original,{animate:false,closeWindowWithLastTab:false});
        await until(()=>!original.isConnected,"ordinary tab closed");
        check(!first.closed && gb.tabs.length===3 && gb.selectedTab?.isConnected &&
          !pair.includes(gb.selectedTab) && gb.visibleTabs.length===1 &&
          gb.visibleTabs[0]===gb.selectedTab && !gb.activeSplitView,
          "a new ordinary selection replaces the last usable tab"+diagnostic());
      }else{
        const extra=gb.addTab("about:blank",{inBackground:true,skipAnimation:true,
          triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()});
        check(gb._getTabsToTheEndFrom(original).length===1 && gb._getTabsToTheEndFrom(original)[0]===extra,
          "ordinary extra tab is a close target");
        gb.removeAllTabsBut(original,{animate:false,skipWarnAboutClosingTabs:true});
        await until(()=>!extra.isConnected,"other ordinary tab closed");
        check(gb.selectedTab===original && gb.visibleTabs.length===1 && gb.visibleTabs[0]===original &&
          !gb.activeSplitView && gb.tabs.length===3,"close others leaves both pending panes"+diagnostic());
      }
      check(ordered.length===0 && wrapper.hidden && right.hidden && ss.getCustomTabValue(right,"hiddenBy")===nonce &&
        prefs.getStringPref(key)===store && pair.every((t,i)=>gb.tabs[i]===t && t.isConnected &&
          t.splitview===wrapper && t.getAttribute("floorpWorkspaceId")===a &&
          ss.getCustomTabValue(t,nonce)===String(i) && JSON.parse(ss.getTabState(t)).entries.at(-1).url===
          "about:robots#workspace-"+nonce+"-"+i),"closing leaves the interrupted pair and history intact"+diagnostic());
      const ordinary=gb.selectedTab;
      await checkNavigation("after close",ordinary,false);
      ss.deleteCustomTabValue(right,"hiddenBy");
      command().doCommand();
      check(!wrapper.hidden && pair.every(t=>gb.visibleTabs.includes(t)),"release and recover after close");
      await checkNavigation("recovered",ordinary,true);
      gb.selectedTab=left;
      check(gb.selectedTab===left && gb.activeSplitView===wrapper,"recovered panes are selectable again");
      return {checks,runtime:Services.appinfo.version};
    }
    if(boot==="interrupted" || boot==="last-show"){
      const {TabStateFlusher}=ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
      await TabStateFlusher.flushWindow(first);
      intact("before interrupted shutdown");
      if(late){
        check(wrapper.hidden && !left.hidden && !right.hidden && gb.selectedTab===original &&
          !gb.activeSplitView && ss.getCustomTabValue(left,"hiddenBy")===nonce &&
          !ss.getCustomTabValue(right,"hiddenBy") && !command(),"late claim still held at shutdown");
      }else{
        check(wrapper.hidden && right.hidden && gb.selectedTab===original &&
          ss.getCustomTabValue(right,"hiddenBy")===nonce && !command(),"peer still claimed at shutdown");
      }
      check(pair.every(savedHidden) && !savedHidden(original),"only published visibility is saved");
      return {checks,runtime:Services.appinfo.version};
    }
    ss.deleteCustomTabValue(late?left:right,"hiddenBy");
    check(pair.every(t=>!ss.getCustomTabValue(t,"hiddenBy")),"current owner released");
    command().doCommand();
    check(!wrapper.hidden && pair.every(t=>!t.hidden && gb.visibleTabs.includes(t)) &&
      first.getComputedStyle(wrapper).display!=="none" && gb.selectedTab===original &&
      !gb.activeSplitView && !command(),"Core reveals just this split without selecting it");
    intact("after recovery");
    check(tabs.every(t=>savedHidden(t)===false),"recovered split saved as visible");
    for(const [i,tab] of pair.entries()){
      gb.selectedTab=tab;
      await until(()=>gb.activeSplitView===wrapper && gb.selectedTab===tab &&
        !tab.hasAttribute("pending") && tab.linkedBrowser.currentURI.spec==="about:robots#workspace-"+nonce+"-"+i,
        "reach restored pane "+i);
    }
    intact("after visiting both");
  }
`;

if (import.meta.main) {
  const migrated = Deno.args[0] === "--migrated";
  const hidden = Deno.args[0] === "--hidden-split";
  const identity = Deno.args[0] === "--hidden-split-identity";
  const core = Deno.args[0] === "--hidden-split-core";
  const restore = Deno.args[0] === "--restoring-split";
  const restart = Deno.args[0] === "--interrupted-restart";
  const close = Deno.args[0] === "--interrupted-close";
  const revoke = Deno.args[0] === "--revoked-split";
  const claim = Deno.args[0] === "--claimed-split";
  const nativeClaim = Deno.args[0] === "--claimed-split-native";
  if (
    Deno.args.length !==
      (migrated || hidden || identity || core || restore || restart || close ||
          revoke ||
          claim ||
          nativeClaim
        ? 1
        : 0)
  ) {
    throw new Error(
      "Expected no options, --migrated, --hidden-split, --hidden-split-identity, --hidden-split-core, --interrupted-restart, --interrupted-close, --claimed-split, --claimed-split-native, --restoring-split or --revoked-split",
    );
  }
  await verifyLegacyFixture(prior, requireLegacyWorkspace);
  if (migrated) {
    await runNativeQA(
      "feature-workspace-compat",
      compatScript,
      migratedCompatPlan,
    );
  } else if (claim || nativeClaim) {
    await runNativeQA(
      claim
        ? "feature-workspace-split-claim"
        : "feature-workspace-split-claim-native",
      hiddenCoreScript,
      (nonce) => claimedSplitPlan(nonce, claim),
    );
  } else if (revoke) {
    await runNativeQA(
      "feature-workspace-split-revoke",
      hiddenCoreScript,
      revokedSplitPlan,
    );
  } else if (close) {
    await runNativeQA(
      "feature-workspace-split-close",
      hiddenCoreScript,
      interruptedClosePlan,
    );
  } else if (restore) {
    await runNativeQA(
      "feature-workspace-split-restore",
      hiddenCoreScript,
      restoringSplitPlan,
    );
  } else if (restart) {
    await runNativeQA(
      "feature-workspace-split-restart",
      hiddenCoreScript,
      interruptedRestartPlan,
    );
  } else if (core) {
    await runNativeQA(
      "feature-workspace-split-core",
      hiddenCoreScript,
      hiddenCorePlan,
    );
  } else if (hidden || identity) {
    await runNativeQA(
      identity
        ? "feature-workspace-hidden-split-identity"
        : "feature-workspace-hidden-split",
      hiddenSplitScript,
      (nonce) => hiddenSplitPlan(nonce, identity),
    );
  } else {
    await runNativeQA("feature-workspace-compat", compatScript, compatPlan);
  }
}
