// SPDX-License-Identifier: MPL-2.0

// Linux. deno task dev-tool rebuild && deno run -A tools/src/feature_host_workspace_acceptance.ts
import { nativeQAArguments, runNativeQA } from "./feature_host_native_qa.ts";

const exercise = `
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
  await until(() => windows().length === 2 && windows().every(w => ready(w) &&
    w.document.getElementById("floorp-feature-recovery") && (!service || owns(w))), "two eligible windows");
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
    const show = command(win);
    if (seed || managed) {
      check(show.disabled && win.workspacesFuncs, "no competing visibility command while healthy");
    } else {
      check(Boolean(win.workspacesFuncs) === live, "controller matches recovery scenario");
      check(!show.disabled, "hidden tab reachable from Core");
      show.doCommand();
      check(!tabs[1].hidden && gb.selectedTab === tabs[0] &&
        tabs[1].getAttribute(membership) === ss.getCustomTabValue(tabs[1], nonce + "-membership"),
        "only visibility changed");
      gb.selectedTab = tabs[1];
      check(gb.selectedTab === tabs[1] && !gb.selectedTab.hidden, "recovered tab selectable");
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
  } else if (boot === "managed-stop") {
    const other = normal.find(w => w !== first);
    const before = [store,config].map(key => prefs.getStringPref(key,""));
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
    const directory = PathUtils.join(profile, "workspaces", "archive");
    const io = Components.utils.getGlobalForObject(archiveWorkspace).IOUtils;
    const exists = Object.getOwnPropertyDescriptor(io, "exists");
    check(typeof exists?.value === "function" && !await io.exists(directory) &&
      (await captureWorkspaceSnapshot(workspace))?.tabs.length === 1,
      "the active window can capture its sole member before the first archive");
    let stopped = false;
    async function intercept(path) {
      const found = await exists.value.apply(this, arguments);
      if (path === directory && !stopped) {
        check(!found && current.isConnected && !current.disabled &&
          first.workspacesFuncs.ownsTabVisibility(), "first lookup precedes local stop");
        current.doCommand();
        stopped = true;
      }
      return found;
    }
    try {
      Object.defineProperty(io, "exists", {...exists, value:intercept});
      check(await archiveWorkspace(workspace) === null && stopped,
        "the pending archive did not commit after retirement");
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
    check(!item(first) && item(other) && other.workspacesFuncs.ownsTabVisibility() &&
      other.gBrowser.tabs[1].hidden && other.gBrowser.selectedTab === other.gBrowser.tabs[0],
      "only the other window retains authority and its own stop command");
    check(prefs.getBoolPref("floorp.workspaces.enabled") &&
      prefs.getBoolPref("nora.dev.workspace_tab_session") &&
      [store,config].every((key,i) => prefs.getStringPref(key,"") === before[i]),
      "a window stop changes no feature choice or stored workspace data");
  } else if (managed) {
    if (boot === "managed-corrupt") {
      prefs.setStringPref(store, params.corrupt);
      await until(() => normal.every(w => !w.gBrowser.tabs[1].hidden), "release after loss of settings");
    } else prefs.setBoolPref("floorp.workspaces.enabled", false);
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
`;

if (import.meta.main) {
  const { args, assembly } = nativeQAArguments(Deno.args);
  await runNativeQA("feature-workspaces", exercise, (nonce) => {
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
    const cases = [
      "managed-lost",
      "managed",
      "managed-corrupt",
      "managed-stop",
      "live",
      "disabled",
      "corrupt",
      "incompatible",
      "orphan",
      "absent",
    ];
    const requested = args.length ? args : cases;
    if (requested.some((name) => !cases.includes(name))) {
      throw new Error("Unknown workspace acceptance case");
    }
    return ["seed", ...requested]
      .map((boot) => ({
        boot,
        copySessionFromFirst: boot !== "seed",
        params: {
          corrupt: ["corrupt", "live", "managed-corrupt"].includes(boot)
            ? corrupt
            : null,
          orphan: boot === "orphan" ? orphan : null,
          incompatible: boot === "incompatible" ? incompatible : null,
        },
        prefs: {
          "noraneko.features.enabled": enabled(boot !== "absent"),
          "floorp.workspaces.enabled": boot !== "disabled",
          "nora.dev.workspace_tab_session": boot.startsWith("managed"),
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
          ...(boot === "orphan"
            ? { "floorp.workspaces.v4.store": orphan }
            : {}),
          ...(boot === "incompatible"
            ? { "floorp.workspaces.v4.config": incompatible }
            : {}),
        },
      }));
  }, assembly);
}
