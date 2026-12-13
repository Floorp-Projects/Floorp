// SPDX-License-Identifier: MPL-2.0

// Linux. deno task dev-tool rebuild && deno run -A tools/src/feature_host_workspace_acceptance.ts
import { runNativeQA } from "./feature_host_native_qa.ts";

const exercise = `
  const { TabStateFlusher } = ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
  const store = "floorp.workspaces.v4.store";
  const config = "floorp.workspaces.v4.config";
  const membership = "floorpWorkspaceId";
  const seed = boot === "seed";
  const live = boot === "live";
  const service = seed || live;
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
    if (seed) {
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
  if (params.orphan) check(prefs.getStringPref(store) === params.orphan, "empty store with existing tab membership preserved");
  if (params.corrupt) check(prefs.getStringPref(store) === params.corrupt, "unreadable store unchanged");
  if (params.incompatible) check(prefs.getStringPref(config) === params.incompatible, "incompatible config unchanged");
  if (seed) check(JSON.parse(prefs.getStringPref(store)).data.length === 3, "legacy v4 and new workspaces coexist");
`;

if (import.meta.main) {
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
    return [
      "seed",
      "live",
      "disabled",
      "corrupt",
      "incompatible",
      "orphan",
      "absent",
    ]
      .map((boot) => ({
        boot,
        copySessionFromFirst: boot !== "seed",
        params: {
          corrupt: ["corrupt", "live"].includes(boot) ? corrupt : null,
          orphan: boot === "orphan" ? orphan : null,
          incompatible: boot === "incompatible" ? incompatible : null,
        },
        prefs: {
          "noraneko.features.enabled": enabled(boot !== "absent"),
          "floorp.workspaces.enabled": boot !== "disabled",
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
  });
}
