// SPDX-License-Identifier: MPL-2.0

// FH-R02, FH-R11 / UV-03. Linux, dev assembly, owned synthetic profiles.
// deno task dev-tool rebuild && deno run -A tools/src/feature_host_split_view_acceptance.ts
// Optionally append case names to rerun a subset after a fresh seed.
import { runNativeQA } from "./feature_host_native_qa.ts";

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
  const loaded = boot !== "absent" && !seed;
  const enabled = boot !== "disabled";
  const groupKey = "floorp.splitViewGroupId";
  const paneKey = "floorp.splitViewPaneIndex";
  const url = id => "about:robots#split-" + nonce + "-" + id;
  const selected = JSON.parse(prefs.getStringPref("noraneko.features.enabled"));
  check(selected.common.includes("./split-view/index.ts") === loaded &&
    prefs.getBoolPref("browser.tabs.splitView.enabled") === enabled, "requested Split View configuration");
  if (seed) first.OpenBrowserWindow();
  const initialized = w => Boolean(w.document.getElementById("floorp-split-view-styles"));
  await until(() => windows().length === 2 && windows().every(w => ready(w) &&
    w.document.getElementById("floorp-feature-recovery") && (!(loaded && enabled) || initialized(w))),
    "two ready browser windows");
  const normal = windows();
  check(normal.every(w => !PrivateBrowsingUtils.isWindowPrivate(w) &&
    initialized(w) === (loaded && enabled)), "two normal windows with expected legacy manager state");
  function verifySettings(phase) {
    for (const [name, expected] of Object.entries(params.expected)) {
      check(prefs.getStringPref(name) === expected, phase + " " + name + " original bytes preserved");
    }
  }
  verifySettings("startup");

  function recordedURL(tab) {
    const state = JSON.parse(ss.getTabState(tab));
    return state.entries[(state.index || state.entries.length) - 1]?.url;
  }
  const seen = new Set();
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
      if (native || boot === "legacy") {
        const split = tabs[0].splitview;
        check(split && split.tabs.length === 2 && split.tabs[0] === tabs[0] &&
          split.tabs[1] === tabs[1] && Number.isSafeInteger(split.splitViewId),
          label + "native wrapper and pane order");
      }
    }
    verify("restored");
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
`;

if (import.meta.main) {
  const cases = ["absent", "disabled", "legacy", "incompatible"];
  const requested = Deno.args.length ? Deno.args : cases;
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
    return ["seed", ...requested].map((boot) => ({
      boot,
      verifyLog: boot === "legacy"
        ? (output: string) => verifySplitLog(output, nonce)
        : undefined,
      copySessionFromFirst: boot !== "seed",
      params: { expected: boot === "incompatible" ? incompatible : initial },
      prefs: {
        "noraneko.features.enabled": JSON.stringify({
          common: ["absent", "seed"].includes(boot)
            ? []
            : ["./split-view/index.ts"],
          static: [],
        }),
        "browser.tabs.splitView.enabled": boot !== "disabled",
        // Healthy restarts must read the seed's prefs.js without reseeding.
        ...(boot === "seed" ? initial : {}),
        ...(boot === "incompatible" ? incompatible : {}),
      },
    }));
  });
}
