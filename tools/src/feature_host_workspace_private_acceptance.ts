// SPDX-License-Identifier: MPL-2.0

// Linux dev build, synthetic session. The normal loader is the positive control.
import { runNativeQA } from "./feature_host_native_qa.ts";

const exercise = `
  const { TabStateFlusher } = ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
  const store = "floorp.workspaces.v4.store";
  const config = "floorp.workspaces.v4.config";
  const active = "floorp.workspaces.enabled";
  const bytes = () => [prefs.getStringPref(store),prefs.getStringPref(config), prefs.getBoolPref(active)];
  const snapshot = () => JSON.stringify(bytes());
  const owned = win => !!win.workspacesFuncs?.ownsTabVisibility();
  const membership = "floorpWorkspaceId";
  await until(() => owned(first) && first.gBrowser.selectedTab.getAttribute(membership) === nonce, "normal controller active");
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
  check(!suspension() && !original.hidden, "no suspension action without an owned hidden tab");
  const {featureRecovery} = ChromeUtils.importESModule(base + "BrowserGlue.sys.mjs");
  const report = () => JSON.stringify([featureRecovery.diagnostics(),featureRecovery.localDetails(),
    featureRecovery.localHistory()]);
  const keyFor = i => "pb-audit-" + nonce + "-" + i;
  const clean = text => [1,2].every(i => !text.includes(keyFor(i)));
  const archive = PathUtils.join(profile,"workspaces","archive");
  const persistedBytes = async () => {
    const files = await IOUtils.getChildren(archive);
    check(files.length===1,"only ordinary archive after shutdown");
    return await IOUtils.readUTF8(files[0]);
  };
  if(params.restart){
    const record = JSON.parse(ss.getCustomWindowValue(first,nonce));
    check(windows().length===1 && first.gBrowser.tabs.length===1 && normal.getSelectedWorkspaceID()===nonce,
      "only the normal window and workspace restored");
    check((await normal.listArchivedWorkspaces()).some(x=>x.archiveId===record.id && x.tabCount===1),
      "normal archive still accessible after restart");
    const disk = await IOUtils.readUTF8(PathUtils.join(profile,"prefs.js"));
    check(clean([await persistedBytes(),disk,snapshot(),ss.getBrowserState(),report()].join(" ")),
      "synthetic Private history absent after relaunch");
    return {checks, runtime:Services.appinfo.version};
  }
  const markers = [], privateTabs = [];
  const checkPrivate = (w, phase) => {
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
    prefs.addObserver(key, changed);
    let w;
    try {
      w = first.OpenBrowserWindow({private:true});
      await until(() => completed && ready(w), "Private window completed its dev loader and delayed startup");
    } finally { prefs.removeObserver(key, changed); }
    check(!prefs.getStringPref("nora.startup.error",""), "Private loader completed without error");
    checkPrivate(w, "opened");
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
  const exported = [data, snapshot(), ss.getBrowserState(),report()].join(" ");
  check(markers.length === 2 && markers.every(marker => !exported.includes(marker)),
    "no Private history in ordinary archive, preferences or session");
  ss.setCustomWindowValue(first,nonce,JSON.stringify({id:saved}));
`;

if (import.meta.main) {
  await runNativeQA(
    "workspace-private",
    exercise,
    (nonce) =>
      [false, true].flatMap((managed) =>
        [false, true].flatMap((workspaceFirst) =>
          [false, true].map((restart) => ({
            boot: [
              managed ? "managed" : "legacy",
              workspaceFirst ? "workspace-first" : "split-first",
              restart ? "reopen" : "live",
            ].join("-"),
            restartPrevious: restart,
            params: { managed, restart },
            prefs: {
              "browser.tabs.splitView.enabled": true,
              "noraneko.features.enabled": JSON.stringify({
                common: workspaceFirst
                  ? ["./workspaces/index.ts", "./split-view/index.ts"]
                  : ["./split-view/index.ts", "./workspaces/index.ts"],
                static: [],
              }),
              "floorp.workspaces.enabled": true,
              "nora.dev.workspace_tab_session": managed,
              "floorp.workspaces.v4.store": JSON.stringify({
                defaultID: nonce,
                data: [[nonce, { name: "Initial", userContextId: 0 }]],
                order: [nonce],
              }),
            },
          }))
        )
      ),
  );
}
