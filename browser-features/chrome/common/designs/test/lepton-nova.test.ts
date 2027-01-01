// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertApprox,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";
import type { TFloorpDesignConfigs } from "../type.ts";

const NOVA_PREF = "browser.nova.enabled";
const DESIGN_PREF = "floorp.design.configs";
const VERTICAL_PREF = "sidebar.verticalTabs";

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 250));
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

async function withDesign(
  design: "lepton" | "photon" | "protonfix",
  vertical: boolean,
  check: () => void | Promise<void>,
): Promise<void> {
  const previous = Services.prefs.getStringPref(DESIGN_PREF);
  const hadDesign = Services.prefs.prefHasUserValue(DESIGN_PREF);
  const bools = [NOVA_PREF, VERTICAL_PREF].map((name) => ({
    name,
    locked: Services.prefs.prefIsLocked(name),
    hadValue: Services.prefs.prefHasUserValue(name),
    value: Services.prefs.getBoolPref(name, false),
  }));
  try {
    if (!Services.prefs.prefIsLocked(NOVA_PREF)) {
      Services.prefs.setBoolPref(NOVA_PREF, true);
    }
    const config = JSON.parse(previous) as TFloorpDesignConfigs;
    config.globalConfigs.userInterface = design;
    config.tabbar.tabbarStyle = vertical ? "vertical" : "horizontal";
    Services.prefs.setStringPref(DESIGN_PREF, JSON.stringify(config));
    Services.prefs.setBoolPref(VERTICAL_PREF, vertical);
    await settle();
    assert(Services.prefs.getBoolPref(NOVA_PREF), "Nova is active");
    assertEquals(
      document.getElementById("tabbrowser-tabs")?.getAttribute("orient"),
      vertical ? "vertical" : "horizontal",
      "native tabs are in the requested orientation",
    );
    await check();
  } finally {
    if (hadDesign) Services.prefs.setStringPref(DESIGN_PREF, previous);
    else Services.prefs.clearUserPref(DESIGN_PREF);
    for (const pref of bools) {
      if (pref.locked) continue;
      if (pref.hadValue) Services.prefs.setBoolPref(pref.name, pref.value);
      else Services.prefs.clearUserPref(pref.name);
    }
    await settle();
  }
}

async function testConnectedSelectedSurface(): Promise<void> {
  if (
    !document.documentElement.matches(":root[theme-in-app]:not([lwtheme])") ||
    matchMedia("(prefers-contrast), (-moz-native-theme)")?.matches
  ) return;

  const original = gBrowser.selectedTab;
  const tab = gBrowser.addTrustedTab("about:blank", { skipAnimation: true });
  try {
    gBrowser.selectedTab = tab;
    const background = tab.querySelector(".tab-background");
    assert(background, "native tab background exists");
    for (const design of ["lepton", "photon", "protonfix"] as const) {
      await withDesign(design, false, () => {
        const style = getComputedStyle(background);
        assert(style, "native tab background has computed style");
        assertEquals(
          style.backgroundClip,
          design === "protonfix" ? "border-area, padding-box" : "border-box",
          `${design} keeps its selected tab surface in Nova`,
        );
      });
    }
  } finally {
    gBrowser.selectedTab = original;
    gBrowser.removeTab(tab, { animate: false });
  }
}

async function testPhotonPinnedContainerStroke(): Promise<void> {
  const { ContextualIdentityService } = ChromeUtils.importESModule(
    "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs",
  );
  ContextualIdentityService.ensureDataReady();
  const identity = ContextualIdentityService.create(
    "Photon pinned container regression",
    "fingerprint",
    "blue",
  );
  const tab = gBrowser.addTrustedTab("about:blank", {
    skipAnimation: true,
    userContextId: identity.userContextId,
  });
  try {
    await withDesign("photon", true, async () => {
      gBrowser.pinTab(tab);
      await settle();
      const background = tab.querySelector(".tab-background");
      const indicator = tab.querySelector(".tab-context-line");
      assert(background && indicator, "pinned container has a native line");
      const bounds = background.getBoundingClientRect();
      const line = indicator.getBoundingClientRect();
      assertApprox(line.height, 2, 0.5, "pinned Nova line is a thin stroke");
      assertApprox(
        line.left - bounds.left,
        bounds.right - line.right,
        0.5,
        "pinned line is centered above the tab background",
      );
    });
  } finally {
    gBrowser.removeTab(tab, { animate: false });
    ContextualIdentityService.remove(identity.userContextId);
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("lepton-nova", [
    {
      name:
        "connected horizontal tabs paint their selected surface into the border",
      fn: testConnectedSelectedSurface,
    },
    {
      name:
        "Photon preserves the native stroke on pinned vertical container tabs",
      fn: testPhotonPinnedContainerStroke,
    },
  ]);
}
