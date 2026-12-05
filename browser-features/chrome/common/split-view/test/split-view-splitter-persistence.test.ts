// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  assertStringArrayEqual,
  runTests,
} from "../../../test/utils/test_harness.ts";
import { updateHandles } from "../components/split-view-splitters.tsx";
import {
  getGBrowser,
  PREF_SPLIT_VIEW_SESSION_STATE,
  type SplitViewTab,
} from "../data/types.ts";
import {
  getActiveSplitViewGroupId,
  getPersistedGroupPaneSizes,
  setPersistedGroupPaneSizes,
} from "../patches/session-restore.ts";

type TestTab = XULElement & SplitViewTab;

async function testNativeSplitterPersistence(): Promise<void> {
  const browser = getGBrowser()!;
  const originalTab = gBrowser.selectedTab;
  const prefs = Services.prefs;
  const enabledPref = "browser.tabs.splitView.enabled";
  const originalEnabled = prefs.prefHasUserValue(enabledPref)
    ? prefs.getBoolPref(enabledPref)
    : undefined;
  const originalState = prefs.prefHasUserValue(PREF_SPLIT_VIEW_SESSION_STATE)
    ? prefs.getStringPref(PREF_SPLIT_VIEW_SESSION_STATE)
    : undefined;
  const options = {
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    inBackground: true,
    skipAnimation: true,
  };
  const root = document.getElementById("tabbrowser-tabpanels")!;
  const maxWidth = root.style.getPropertyValue("max-width");
  const maxWidthPriority = root.style.getPropertyPriority("max-width");
  const nextFrame = () =>
    new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  prefs.setBoolPref(enabledPref, true);
  const first = gBrowser.addTab("about:blank", options) as TestTab;
  const second = gBrowser.addTab("about:blank", options) as TestTab;
  const testTabs = [first, second];
  try {
    gBrowser.selectedTab = first;
    const split = browser.addTabSplitView([first, second], {
      insertBefore: first,
    });
    assert(split, "the split view was created");
    await nextFrame();
    const groupId = getActiveSplitViewGroupId();
    assert(groupId, "the split group has a persistent ID");
    const ids = [first.linkedPanel, second.linkedPanel];
    const left = document.getElementById(first.linkedPanel)!;
    const right = document.getElementById(second.linkedPanel)!;
    const splitter = root.querySelector(":scope > .split-view-splitter")!;
    const totalWidth = () =>
      left.getBoundingClientRect().width + right.getBoundingClientRect().width;
    const save = (ratio: number) =>
      setPersistedGroupPaneSizes(groupId, {
        flexRatios: [ratio, 1 - ratio],
        gridColRatio: 0.5,
        gridRowRatio: 0.5,
      });

    // A max-width caps the pane area without enlarging a narrow window.
    // Choose a ratio whose requested width crosses the minimum in this viewport.
    const minPaneWidth = 140;
    root.style.setProperty("max-width", "800px");
    const wideWidth = totalWidth();
    root.style.setProperty("max-width", `${Math.floor(wideWidth * 0.75)}px`);
    const narrowWidth = totalWidth();
    assert(
      narrowWidth >= 2 * minPaneWidth && wideWidth - narrowWidth > 20,
      "the test can fit two minimum-width panes and widen their container",
    );
    const savedRatio = 2 * minPaneWidth / (narrowWidth + wideWidth);
    save(savedRatio);
    updateHandles(ids, "horizontal");
    assertEquals(
      left.getAttribute("width"),
      String(minPaneWidth),
      "narrow restore clamps",
    );
    await new Promise((resolve) => setTimeout(resolve, 350));
    assertEquals(
      getPersistedGroupPaneSizes(groupId)?.flexRatios[0],
      savedRatio,
      "restoring a clamped width leaves the stored ratio intact",
    );

    root.style.setProperty("max-width", "800px");
    updateHandles(ids, "horizontal");
    const widerRestoredWidth = Number(left.getAttribute("width"));
    assert(
      widerRestoredWidth > minPaneWidth &&
        Math.abs(widerRestoredWidth - totalWidth() * savedRatio) <= 1,
      "wider restore uses saved ratio",
    );
    const resizedWidth = Math.round(totalWidth() * 0.65);
    left.setAttribute("width", String(resizedWidth));
    left.style.setProperty("width", `${resizedWidth}px`);
    splitter.dispatchEvent(new Event("command"));
    gBrowser.selectedTab = originalTab;
    assert(
      Math.abs(
        (getPersistedGroupPaneSizes(groupId)?.flexRatios[0] ?? 0) - 0.65,
      ) < 0.01,
      "completed resize is saved before switching to an ordinary tab",
    );

    gBrowser.selectedTab = first;
    await nextFrame();
    const restoredWidth = left.getAttribute("width");
    const previousTotal = totalWidth();
    root.style.setProperty("max-width", `${Math.floor(previousTotal * 0.9)}px`);
    assert(totalWidth() < previousTotal - 20, "the pane area becomes narrower");
    gBrowser.selectedTab = second;
    await nextFrame();
    assertEquals(
      left.getAttribute("width"),
      restoredWidth,
      "selecting the other pane leaves the divider in place after resizing",
    );

    root.style.setProperty("max-width", "800px");
    split.reverseTabs();
    assert(
      !left.hasAttribute("width"),
      "the former first pane can flex after reversal",
    );
    assert(
      right.hasAttribute("width"),
      "the current first pane receives the saved width",
    );

    updateHandles([...ids].reverse(), "vertical");
    assert(
      !right.hasAttribute("width"),
      "stacked layout clears the native width",
    );
    save(0.35);
    updateHandles([...ids].reverse(), "horizontal");
    assert(
      Math.abs(Number(right.getAttribute("width")) / totalWidth() - 0.35) <
        0.01,
      "returning to side by side uses the updated ratio",
    );

    const third = gBrowser.addTab("about:blank", options) as TestTab;
    const fourth = gBrowser.addTab("about:blank", options) as TestTab;
    testTabs.push(third, fourth);
    const secondSplit = browser.addTabSplitView([third, fourth], {
      insertBefore: third,
    });
    assert(secondSplit, "the second split view was created");
    const gripPanelIds = () =>
      Array.from(
        root.querySelectorAll(".floorp-pane-drag-grip"),
        (grip) => grip.parentElement!.id,
      ).sort();
    gBrowser.selectedTab = third;
    await nextFrame();
    assertStringArrayEqual(
      gripPanelIds(),
      [third.linkedPanel, fourth.linkedPanel].sort(),
      "the newer split has one drag grip on each active pane",
    );
    gBrowser.selectedTab = first;
    await nextFrame();
    assertStringArrayEqual(
      gripPanelIds(),
      [...ids].sort(),
      "switching back restores the older split's drag grips",
    );
    gBrowser.selectedTab = originalTab;
    await nextFrame();
    assertEquals(gripPanelIds().length, 0, "ordinary tabs have no drag grips");
  } finally {
    root.style.setProperty("max-width", maxWidth, maxWidthPriority);
    gBrowser.selectedTab = originalTab;
    for (const tab of testTabs.reverse()) {
      gBrowser.removeTab(tab, { animate: false });
    }
    if (originalEnabled === undefined) prefs.clearUserPref(enabledPref);
    else prefs.setBoolPref(enabledPref, originalEnabled);
    if (originalState === undefined) {
      prefs.clearUserPref(PREF_SPLIT_VIEW_SESSION_STATE);
    } else prefs.setStringPref(PREF_SPLIT_VIEW_SESSION_STATE, originalState);
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("split-view-splitter-persistence.test.ts", [{
    name: "native split widths and drag grips follow pane and layout changes",
    fn: testNativeSplitterPersistence,
  }]);
}
