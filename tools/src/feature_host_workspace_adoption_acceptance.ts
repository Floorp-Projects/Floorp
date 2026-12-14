// SPDX-License-Identifier: MPL-2.0

// Linux dev assembly. FH-R01/02/03/06, UV-01/03/04.
// Only the live destination controller may choose a new membership. The
// driver never sets a workspace attribute, stored membership or Core ID.
import { runNativeQA } from "./feature_host_native_qa.ts";

const exercise = `
  const { TabStateFlusher } = ChromeUtils.importESModule(
    "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
  const member = "floorpWorkspaceId";
  const store = "floorp.workspaces.v4.store";
  const principal = Services.scriptSecurityManager.getSystemPrincipal();
  const page = "about:robots#same-"+nonce;
  const waypoint = "about:robots#previous-"+nonce;
  const key = "floorp-core-tab-id";
  const valid = /^v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const read = t => ss.getCustomTabValue(t,key);
  const label = t => ss.getCustomTabValue(t,nonce);
  const rank = w => ss.getCustomWindowValue(w,nonce);
  const tabs = w => Array.from(w.gBrowser.tabs);
  const live = w => ready(w) && !PrivateBrowsingUtils.isWindowPrivate(w) &&
    w.workspacesFuncs?.ownsTabVisibility();
  const history = t => {
    const data = JSON.parse(ss.getTabState(t));
    return [data.index ?? data.entries.length,data.entries.map(e=>e.url)];
  };
  const saved = t => JSON.parse(ss.getTabState(t)).floorpWorkspaceId;
  async function visit(w,t,url) {
    t.linkedBrowser.loadURI(Services.io.newURI(url),{triggeringPrincipal:principal});
    await until(async()=>{
      await TabStateFlusher.flushWindow(w);
      const [index,entries]=history(t);
      return entries[index-1]===url && !t.hasAttribute("busy") && valid.test(read(t));
    },"native visit and Core registration");
  }
  const seed = boot==="adopt";
  const blocked = boot==="core";
  const { featureRecovery } = ChromeUtils.importESModule(base+"BrowserGlue.sys.mjs");
  const action = (w,key) => {
    const id="floorp-feature-recovery";
    const popup=w.document.getElementById(id).querySelector("menupopup");
    popup.dispatchEvent(new w.Event("popupshowing",{bubbles:true}));
    const button=w.document.getElementById(id+"-"+key);
    check(button && !button.disabled,"Core offers "+key);
    button.doCommand();
  };
  const toggle = async w => {
    action(w,"startup");
    await until(()=>featureRecovery.blockedOnStartup!==blocked,"next boot changed");
    check(featureRecovery.blocked===blocked,"startup choice applies on restart");
  };
  check(featureRecovery.blocked===blocked && featureRecovery.blockedOnStartup===blocked,
    "expected Core startup choice");
  check(prefs.prefHasUserValue("nora.dev.tab_session_identity") &&
    prefs.getBoolPref("nora.dev.tab_session_identity") &&
    prefs.getBoolPref("nora.dev.workspace_tab_session"),"explicit Core ID and Workspace trials");
  if(seed) {
    await until(()=>live(first),"first managed window");
    ss.setCustomWindowValue(first,nonce,"a");
    const receiver=first.OpenBrowserWindow();
    await until(()=>live(receiver),"second managed window");
    ss.setCustomWindowValue(receiver,nonce,"b");
  }
  await until(()=>windows().length===2 && windows().every(w=>ready(w) &&
    !PrivateBrowsingUtils.isWindowPrivate(w) && rank(w) &&
    w.document.getElementById("floorp-feature-recovery") &&
    (blocked ? !w.workspacesFuncs : live(w))),"two ordinary windows with expected owners");
  const [a,b]=windows().sort((l,r)=>rank(l).localeCompare(rank(r)));
  const all=()=>[...tabs(a),...tabs(b)];
  const unique=()=>all().every(t=>valid.test(read(t))) && new Set(all().map(read)).size===4;
  const snapshot=(visibility)=>JSON.stringify([a,b].map(w=>[
    rank(w),label(w.gBrowser.selectedTab),tabs(w).map(t=>[
      label(t),read(t),history(t),t.getAttribute(member),saved(t),visibility && !!t.hidden
    ])
  ]));
  const digest=async(visibility=true)=>{
    const bytes=new a.TextEncoder().encode(snapshot(visibility));
    const hash=await a.crypto.subtle.digest("SHA-256",bytes);
    return Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,"0")).join("");
  };
  check(rank(a)==="a" && rank(b)==="b","original ordinary windows");
  if(seed) {
    for(const w of [a,b]){
      const t=w.gBrowser.selectedTab;
      check(tabs(w).length===1 && t.getAttribute(member)===nonce,"one initial ordinary member");
      ss.setCustomTabValue(t,nonce,rank(w));
      await visit(w,t,page);
    }
    const destination=b.workspacesFuncs.createNoNameWorkspace();
    const selected=b.gBrowser.selectedTab;
    ss.setCustomTabValue(selected,nonce,"destination");
    await visit(b,selected,page);
    check(destination && destination!==nonce && selected.getAttribute(member)===destination &&
      tabs(b).length===2 && tabs(b)[0].hidden, "receiver selects a separate workspace");
    const source=a.gBrowser.addTab(waypoint,{triggeringPrincipal:principal,inBackground:true});
    ss.setCustomTabValue(source,nonce,"moving");
    await until(()=>source.linkedBrowser.currentURI.spec===waypoint &&
      !source.linkedBrowser.webProgress.isLoadingDocument,"background history");
    await visit(a,source,page);
    const [index,entries]=history(source);
    check(index>=2 && entries[index-2]===waypoint && entries[index-1]===page &&
      source.getAttribute(member)===nonce && saved(source)===nonce && unique(),
      "source belongs to the donor with an independent history despite matching URLs");
    const previous=read(source), peers=all().filter(t=>t!==source).map(t=>[t,read(t),t.getAttribute(member)]);
    const donor=a.gBrowser.selectedTab;
    const moved=b.gBrowser.adoptTab(source,{tabIndex:2,selectTab:false});
    check(moved && tabs(b)[2]===moved && read(moved)===previous && label(moved)==="moving" &&
      moved.getAttribute(member)===destination,"native handoff retains ID and accepts destination membership");
    await until(async()=>{
      await Promise.all([a,b].map(w=>TabStateFlusher.flushWindow(w)));
      return !source.isConnected && saved(moved)===destination;
    },"native handoff saved");
    check(a.gBrowser.selectedTab===donor && b.gBrowser.selectedTab===selected &&
      peers.every(([t,id,ws])=>all().includes(t) && read(t)===id && t.getAttribute(member)===ws) &&
      JSON.stringify(history(moved))===JSON.stringify([index,entries]) && read(moved)===previous,
      "both selections, peer identities, memberships and complete transferred history survive");
    ss.setCustomWindowValue(a,nonce+"-witness",await digest());
  }
  const destination=JSON.parse(prefs.getStringPref(store)).order.find(id=>id!==nonce);
  const moved=tabs(b)[2];
  const witness=ss.getCustomWindowValue(a,nonce+"-witness");
  if(blocked || boot==="resume"){
    const [original,peer]=tabs(b);
    check(unique() && label(moved)==="moving" && moved.getAttribute(member)===destination &&
      saved(moved)===destination && !tabs(a)[0].hidden,"donor and transferred tab survive");
    if(blocked){
      check(await digest()===witness && original===b.gBrowser.selectedTab &&
        !original.hidden && peer.hidden && moved.hidden,"Core restores the last saved selection and visibility");
      for(const t of [peer,moved]){
        action(b,"show-tab");
        check(!t.hidden && original===b.gBrowser.selectedTab,"Core reveals one member without switching");
      }
      b.gBrowser.selectedTab=moved;
      await until(()=>moved.linkedBrowser.currentURI.spec===page && moved.linkedBrowser.canGoBack,
        "adopted document reachable without a Feature");
      check(all().every(t=>!t.hidden) && !a.workspacesFuncs && !b.workspacesFuncs,
        "all four tabs accessible in Core alone");
      ss.setCustomWindowValue(a,nonce+"-witness",await digest(false));
      await toggle(a);
    } else {
      check(await digest(false)===witness && moved===b.gBrowser.selectedTab &&
        original.hidden && !peer.hidden && !moved.hidden && live(a) && live(b),
        "controllers honor the selection made during Core recovery without reverting data");
    }
    return {checks,runtime:Services.appinfo.version};
  }
  check(destination && unique() && tabs(a).map(label).join()==="a" &&
    tabs(b).map(label).join()==="b,destination,moving" &&
    moved.getAttribute(member)===destination && saved(moved)===destination && !moved.hidden &&
    await digest()===witness,"exact cross-window witness and destination survive");
  const prior=read(moved);
  b.workspacesFuncs.changeWorkspace(nonce);
  check(moved.hidden && b.gBrowser.selectedTab===tabs(b)[0] && !tabs(a)[0].hidden,
    "only receiver controls visibility of the adopted tab");
  b.workspacesFuncs.changeWorkspace(destination);
  check(!moved.hidden && read(moved)===prior && saved(moved)===destination &&
    b.gBrowser.selectedTab===tabs(b)[1] && await digest()===witness,
    "reopening the destination restores the same ordered, selected tabs");
  if(!seed){
    b.gBrowser.selectedTab=moved;
    const browser=moved.linkedBrowser;
    const loaded=url=>browser.currentURI.spec===url && !browser.webProgress.isLoadingDocument;
    await until(()=>loaded(page) && browser.canGoBack,"restored current document");
    browser.goBack();
    await until(()=>loaded(waypoint) && browser.canGoForward,"restored previous document");
    browser.goForward();
    await until(()=>loaded(page),"restored forward entry");
    check(read(moved)===prior && moved.getAttribute(member)===destination && unique() &&
      live(a) && live(b) && b.gBrowser.selectedTab===moved,"adopted history stays usable after restart");
    await TabStateFlusher.flushWindow(b);
    b.workspacesFuncs.changeWorkspace(nonce);
    check(moved.hidden && tabs(b)[1].hidden && b.gBrowser.selectedTab===tabs(b)[0],
      "transferred tab is hidden before disabling");
    ss.setCustomWindowValue(a,nonce+"-witness",await digest());
    await toggle(b);
  }
`;

if (import.meta.main) {
  await runNativeQA("feature-workspace-adoption", exercise, (nonce) => {
    const prefs = {
      "noraneko.features.enabled": JSON.stringify({
        common: ["./workspaces/index.ts"],
        static: [],
      }),
      "floorp.workspaces.enabled": true,
      "nora.dev.workspace_tab_session": true,
      "nora.dev.tab_session_identity": true,
    };
    return [
      {
        boot: "adopt",
        prefs,
        seedProfile: async (profile) => {
          const value = JSON.stringify({
            defaultID: nonce,
            data: [[nonce, { name: "Original", userContextId: 0 }]],
            order: [nonce],
          });
          // Seed once. A user.js override would reset the workspace list at restart.
          await Deno.writeTextFile(
            profile + "/prefs.js",
            'user_pref("floorp.workspaces.v4.store", ' + JSON.stringify(value) +
              ");\n",
            { createNew: true, mode: 0o600 },
          );
        },
      },
      { boot: "restore", prefs, restartPrevious: true },
      { boot: "core", prefs, restartPrevious: true },
      { boot: "resume", prefs, restartPrevious: true },
    ];
  });
}
