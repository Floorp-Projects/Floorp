// SPDX-License-Identifier: MPL-2.0

// Linux dev assembly. FH-R01/02/03/04/05/06, UV-01/03/04/05.
// --bundled-test requires test modules, local chrome assets, and startup
// built with --env.MODE=test --env.FLOORP_BUNDLED_TRIAL=enabled. No Vite server.
// Only the live destination controller may choose a new membership. The
// driver never sets membership. It changes one Core ID only in the final
// stale-command test, after verifying the entire four-boot handoff.
// --closed-receiver also runs the handoff with the destination closed
// across the switch to Core-only startup. No driver writes session files.
import { nativeQAArguments, runNativeQA } from "./feature_host_native_qa.ts";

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
  const closedReceiver = params?.closedReceiver;
  const receiverSaved = closed => {
    const w = closed[0];
    return closed.length===1 && w.extData?.[nonce]==="b" && w.selected===1 &&
      w.tabs.length===3 && w.tabs.map(t=>t.extData?.[nonce]).join()==="b,destination,moving" &&
      w.tabs.every((t,i)=>!!t.hidden===(i!==0) && valid.test(t.extData?.[key]) &&
        t.floorpWorkspaceId===(i===0 ? nonce : JSON.parse(prefs.getStringPref(store)).order.find(id=>id!==nonce)));
  };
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
  if(blocked && closedReceiver){
    check(windows().length===1 && rank(first)==="a" && !first.workspacesFuncs &&
      receiverSaved(ss.getClosedWindowData()),"only the donor started, with the receiver still in closed windows");
    const reopened=ss.undoCloseWindow(0);
    await until(()=>ready(reopened) && rank(reopened)==="b" && tabs(reopened).length===3 &&
      ss.getClosedWindowCount()===0,"Core-only undo of the previous session's receiver");
    check(reopened!==first && !reopened.workspacesFuncs &&
      first.gBrowser.selectedTab===tabs(first)[0],"native undo needs no Workspaces controller");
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
      const node=id=>b.document.getElementById(id);
      const root=node("tabContextMenu"), menu=node("context_MoveTabToOtherWorkspace");
      const popup=node("WorkspacesTabContextMenu");
      const open=async()=>{
        root.openPopup(moved,"after_start",0,0,true,false);
        await until(()=>root.state==="open","tab menu open");
        popup.openPopup(menu,"end_before",0,0,false,false);
        await until(()=>popup.state==="open","workspace submenu open");
        const item=Array.from(popup.children).find(child=>
          child.getAttribute("data-floorp-context-menu-key")==="floorp.workspaces.tab.target."+nonce);
        check(item && !item.disabled && item.isConnected && b.TabContextMenu.contextTab===moved,
          "workspace menu targets the adopted tab");
        return item;
      };
      const close=async()=>{
        popup.hidePopup();
        root.hidePopup();
        await until(()=>root.state==="closed" && popup.state==="closed","menus closed");
      };
      let moves=0;
      const count=()=>moves++;
      const previous=read(moved);
      b.addEventListener("floorp-workspace-tab-moved",count);
      try {
        const stale=await open();
        const replacement="v1:"+Services.uuid.generateUUID().toString().slice(1,-1);
        ss.setCustomTabValue(moved,key,replacement);
        stale.dispatchEvent(new b.Event("command"));
        check(!moves && moved.getAttribute(member)===destination && saved(moved)===destination &&
          read(moved)===replacement && moved===b.gBrowser.selectedTab && original.hidden &&
          !peer.hidden && !moved.hidden,"old menu cannot move a restored record on the same element");
        ss.setCustomTabValue(moved,key,previous);
        await close();
        check(await digest(false)===witness,"refused move leaves the exact prior session");
        const fresh=await open();
        // Exercise a visibility refresh while the submenu stays open. This
        // invalidates the cursor without changing the target or any peer.
        b.dispatchEvent(new b.Event("SSWindowStateReady"));
        await Promise.resolve();
        check(await digest(false)===witness && fresh.isConnected && popup.state==="open" &&
          b.TabContextMenu.contextTab===moved && live(b),"ready refresh leaves the same target");
        popup.activateItem(fresh);
        await until(()=>moves===1,"fresh native move");
        check(moved.getAttribute(member)===nonce && saved(moved)===nonce && moved.hidden &&
          read(moved)===previous && b.gBrowser.selectedTab===peer && !peer.hidden &&
          original.hidden && live(a) && live(b),"a new command moves just the intended current tab");
      } finally {
        b.removeEventListener("floorp-workspace-tab-moved",count);
        ss.setCustomTabValue(moved,key,previous);
        await close();
      }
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
    if(closedReceiver) {
      const {SessionSaver}=ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/SessionSaver.sys.mjs");
      const {SessionFile}=ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/SessionFile.sys.mjs");
      check(ss.getClosedWindowCount()===0,"no previous closed receiver");
      check(window.document===a.document,"exercise runs in the surviving donor");
      b.close();
      await until(()=>b.closed && windows().length===1 && ss.getClosedWindowCount()===1,
        "native window close completed");
      check(receiverSaved(ss.getClosedWindowData()),"closed receiver includes both hidden destination tabs");
      // Gecko restores a series of windows closed before quit. Let the user
      // continue work in the donor and verify the real recovery file first.
      const extra=a.gBrowser.addTab(page,{triggeringPrincipal:principal,inBackground:true});
      await until(()=>valid.test(read(extra)) && extra.linkedBrowser.currentURI.spec===page,
        "continued work in the surviving donor");
      a.gBrowser.removeTab(extra,{animate:false,skipSessionStore:true});
      await until(()=>!extra.isConnected && tabs(a).length===1,"temporary donor tab closed");
      await TabStateFlusher.flushWindow(a);
      await SessionSaver.run();
      const disk=JSON.parse(await IOUtils.readUTF8(SessionFile.Paths.recovery,{decompress:true}));
      check(live(a) && disk.windows.length===1 && disk.windows[0].extData?.[nonce]==="a" &&
        receiverSaved(disk._closedWindows),"recovery file separates the donor and closed receiver");
    }
  }
`;

if (import.meta.main) {
  const { args, assembly } = nativeQAArguments(Deno.args);
  if (args.length && (args.length !== 1 || args[0] !== "--closed-receiver")) {
    throw new Error("Expected no arguments or --closed-receiver");
  }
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
    const cases = [
      {
        boot: "adopt",
        prefs,
        seedProfile: async (profile: string) => {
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
    return args.includes("--closed-receiver")
      ? [
        ...cases,
        ...cases.map((test) => ({
          ...test,
          params: { closedReceiver: true },
          runInRestoredWindow: test.boot === "restore" ? "a" : undefined,
        })),
      ]
      : cases;
  }, assembly);
}
