// SPDX-License-Identifier: MPL-2.0

// FH-R02/R11, UV-03/12. Disposable Linux dev assembly only. Install the
// pinned source before starting Vite. Never package this copy or reuse a
// real profile. Historical diagnostics can contain synthetic page details.
// prior=browser-features/chrome/common/split-view-7e44eb3
// mkdir "$prior" && git archive 7e44eb3d9effafce8b535952a8d3b497bd713da8:browser-features/chrome/common/split-view | tar -x -C "$prior"
// deno run -A tools/src/feature_host_split_compat_acceptance.ts
import { assertEquals } from "@std/assert";
import { runNativeQA } from "./feature_host_native_qa.ts";
import { verifySplitLog } from "./feature_host_split_view_acceptance.ts";
import {
  compatStages,
  digestEntries,
  verifyLegacyFixture,
} from "./feature_host_workspace_compat_acceptance.ts";

const prior = "split-view-7e44eb3";
const treeSha256 =
  "cb3525002573d05bb78db4084ce6f1044816fe34f8b76d621e4f3227a514e9d0";

export async function requireLegacySplit(entries: [string, string][]) {
  assertEquals(
    await digestEntries(entries),
    treeSha256,
    "unexpected prior Split View tree",
  );
}

// Derive expectations independently of the profile. Each boot navigates
// the selected pane, opens an ordinary tab and selects the opposite pane.
function expected(nonce: string, rounds: number) {
  const prefix = "about:robots#split-" + nonce;
  const entries = Array.from(
    { length: 2 + rounds },
    (_, i) => [prefix + "-tab-" + i],
  );
  for (let i = 0; i < rounds; ++i) entries[i % 2].push(prefix + "-step-" + i);
  return { selected: rounds % 2, entries };
}

export function splitCompatPlan(nonce: string) {
  const settings = {
    "floorp.splitView.config": JSON.stringify({
      layout: "vertical",
      maxPanes: 4,
    }),
    "floorp.splitView.paneSizes": JSON.stringify({
      flexRatios: [0.25, 0.75],
      gridColRatio: 0.25,
      gridRowRatio: 0.75,
    }),
  };
  return compatStages("split-view", prior, treeSha256).map((stage, i) => ({
    ...stage,
    params: {
      ...stage.params,
      settings,
      before: expected(nonce, i),
      after: expected(nonce, i + 1),
    },
    prefs: {
      ...stage.prefs,
      "browser.tabs.splitView.enabled": true,
      ...(i === 0 ? settings : {}),
    },
    verifyLog(output: string) {
      // Both versions install the same stylesheet. Require an actual pane
      // activation from the requested implementation and reject mixed logs.
      const activation =
        "[session-restore:markers] source=TabSplitViewActivate";
      const historical = output.includes(activation + " groupId=");
      const current = output.includes(activation + ", tabs=2,");
      if (historical !== (i % 2 === 0) || current !== (i % 2 === 1)) {
        throw new Error("unexpected Split View activation diagnostics");
      }
      return historical
        ? "pinned Split View activated on synthetic tabs"
        : verifySplitLog(output, nonce);
    },
  }));
}

export const splitCompatScript = `
  const {index,entry,previous,treeSha256,settings,before,after} = params;
  const {TabStateFlusher} = ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
  const gb = first.gBrowser;
  const principal = Services.scriptSecurityManager.getSystemPrincipal();
  const groupKey = "floorp.splitViewGroupId", paneKey = "floorp.splitViewPaneIndex";
  const workspace = "floorpWorkspaceId";
  const enabled = JSON.parse(prefs.getStringPref("noraneko.features.enabled"));
  const available = JSON.parse(prefs.getStringPref("noraneko.features.all")).common;
  check(windows().length === 1 && !PrivateBrowsingUtils.isWindowPrivate(first), "one normal browser window");
  check(enabled.common.length === 1 && enabled.common[0] === entry && !enabled.static.length &&
    prefs.getBoolPref("browser.tabs.splitView.enabled"), "only requested Split View candidate selected");
  check(available.includes("./split-view/index.ts") && available.includes("./split-view-7e44eb3/index.ts"),
    "both entries available with pinned prior source " + previous + " SHA256 " + treeSha256);
  await first.delayedStartupPromise;
  await until(() => first.document.getElementById("floorp-split-view-styles"), "Split View manager initialized");

  const historyMatches = (tab, urls) => {
    const state = JSON.parse(ss.getTabState(tab));
    return state.entries.length === urls.length &&
      (state.index || state.entries.length) === urls.length &&
      state.entries.every((item,i) => item.url === urls[i]);
  };
  async function navigate(tab, urls) {
    const url = urls.at(-1);
    tab.linkedBrowser.loadURI(Services.io.newURI(url), {
      triggeringPrincipal: principal,
      loadFlags: urls.length === 1 ? Components.interfaces.nsIWebNavigation.LOAD_FLAGS_REPLACE_HISTORY : 0,
    });
    await until(async () => {
      await TabStateFlusher.flushWindow(first);
      return tab.linkedBrowser.currentURI.spec === url && historyMatches(tab, urls);
    }, "authored history of length " + urls.length);
  }
  async function author(i, urls) {
    const tab = i === 0 ? gb.selectedTab : gb.addTab("about:blank", {
      inBackground:true, triggeringPrincipal:principal,
    });
    tab.setAttribute(workspace, nonce);
    ss.setCustomTabValue(tab, nonce, String(i));
    await navigate(tab, urls);
    return tab;
  }
  if (index === 0) {
    check(gb.tabs.length === 1 && !gb.selectedTab.splitview, "one ungrouped seed tab");
    const a = await author(0, before.entries[0]);
    const b = await author(1, before.entries[1]);
    const created = gb.addTabSplitView([a,b], {insertBefore:a});
    check(created && created === a.splitview && created === b.splitview, "old code observes native split creation");
    await until(() => ss.getCustomTabValue(a,groupKey), "historical Split View wrote a group");
    // Keep an independent witness. The test never authors split metadata.
    ss.setCustomWindowValue(first, nonce, ss.getCustomTabValue(a,groupKey));
  }
  const group = ss.getCustomWindowValue(first, nonce);
  const tabs = Array.from(gb.tabs);
  const wrapper = tabs[0]?.splitview;
  function inspect(expected, label) {
    check(tabs.length === expected.entries.length && gb.tabs.length === tabs.length &&
      tabs.every((t,i) => t === gb.tabs[i] && t.isConnected && !t.hidden &&
        ss.getCustomTabValue(t,nonce) === String(i) && t.getAttribute(workspace) === nonce),
      label + " exact tab count, order, identities and unrelated annotations");
    check(tabs.every((t,i) => historyMatches(t, expected.entries[i])), label + " exact full histories and indices");
    check(gb.selectedTab === tabs[expected.selected] && gb.activeSplitView === wrapper,
      label + " selected pane restored");
    check(wrapper && Number.isSafeInteger(wrapper.splitViewId) && !wrapper.hidden &&
      wrapper.tabs.length === 2 && wrapper.tabs.every((t,i) => t === tabs[i] && t.splitview === wrapper) &&
      tabs.slice(2).every(t => !t.splitview), label + " native group and ordered panes");
    check(group && tabs.every((t,i) => ss.getCustomTabValue(t,groupKey) === (i < 2 ? group : "") &&
      ss.getCustomTabValue(t,paneKey) === (i < 2 ? String(i) : "")),
      label + " original Floorp group and pane markers");
    const {groups} = JSON.parse(prefs.getStringPref("floorp.splitView.sessionState"));
    check(Object.entries(settings).every(([k,v]) => prefs.getStringPref(k) === v) &&
      groups.length === 1 && groups[0].groupId === group && groups[0].layout === "vertical" &&
      JSON.stringify(groups[0].paneSizes) === settings["floorp.splitView.paneSizes"],
      label + " preserved layout, ratios and preferences");
  }
  inspect(before, "before");
  for (const [i,tab] of tabs.entries()) {
    gb.selectedTab = tab;
    await until(() => gb.selectedTab === tab && !tab.hidden && !tab.hasAttribute("pending") &&
      tab.linkedBrowser.currentURI.spec === before.entries[i].at(-1), "reachable tab " + i);
  }
  gb.selectedTab = tabs[before.selected];
  await TabStateFlusher.flushWindow(first);
  inspect(before, "after visiting every tab");
  await navigate(gb.selectedTab, after.entries[before.selected]);
  tabs.push(await author(tabs.length, after.entries.at(-1)));
  gb.selectedTab = tabs.at(-1);
  check(gb.selectedTab === tabs.at(-1) && !gb.activeSplitView, "new ordinary tab suspends the split");
  gb.selectedTab = tabs[after.selected];
  await TabStateFlusher.flushWindow(first);
  inspect(after, "after user operations");
  check(gb.tabpanels.getAttribute("split-view-layout") === "vertical", "restored layout applied to native panels");
`;

if (import.meta.main) {
  await verifyLegacyFixture(prior, requireLegacySplit);
  await runNativeQA("feature-split-compat", splitCompatScript, splitCompatPlan);
}
