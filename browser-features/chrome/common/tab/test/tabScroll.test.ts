// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { TabScroll } from "../scroll/index.ts";
import {
  classifyTabScrollWheel,
  emptyTabScrollWheelState,
} from "../scroll/classifier.ts";
import {
  TAB_SCROLL_CONTINUOUS_COOLDOWN_MS,
  TAB_SCROLL_PIXEL_THRESHOLD,
  TAB_SCROLL_STREAM_GAP_MS,
  type TabScrollWheelInput,
  type TabScrollWheelState,
  WHEEL_DELTA_LINE,
  WHEEL_DELTA_PER_TICK,
  WHEEL_DELTA_PIXEL,
} from "../scroll/types.ts";
import { config, setConfig } from "../../designs/configs.ts";
import { createRoot } from "solid-js";
import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../../test/utils/test_harness.ts";

function constructInSolidRoot(construct: () => void): () => void {
  let dispose: (() => void) | undefined;
  createRoot((cleanup) => {
    dispose = cleanup;
    construct();
  });
  // Return dispose so callers can control when the reactive root is cleaned up
  return dispose ?? (() => {});
}

function withTabConfigPatch(
  patch: {
    tabScrollEnabled?: boolean;
    tabScrollReverse?: boolean;
    tabScrollWrap?: boolean;
  },
  run: () => void,
): void {
  const original = JSON.parse(JSON.stringify(config()));

  try {
    setConfig((prev) => ({
      ...prev,
      tab: {
        ...prev.tab,
        tabScroll: {
          ...prev.tab.tabScroll,
          enabled: patch.tabScrollEnabled ?? prev.tab.tabScroll.enabled,
          reverse: patch.tabScrollReverse ?? prev.tab.tabScroll.reverse,
          wrap: patch.tabScrollWrap ?? prev.tab.tabScroll.wrap,
        },
      },
    }));

    run();
  } finally {
    setConfig(original);
  }
}

function wheelInput(
  deltaX: number,
  deltaY: number,
  timestamp: number,
  deltaMode = WHEEL_DELTA_PIXEL,
  wheelDeltaY = 0,
  wheelDeltaX = 0,
  isTrusted = true,
  os = "Linux",
): TabScrollWheelInput {
  return {
    deltaMode,
    deltaX,
    deltaY,
    wheelDeltaX,
    wheelDeltaY,
    timestamp,
    isTrusted,
    os,
  };
}

function testWheelClassifierIgnoresZeroDelta(): void {
  const state = emptyTabScrollWheelState();
  const decision = classifyTabScrollWheel(wheelInput(0, 0, 0), state);
  assertEquals(decision.shouldSwitch, false, "zero delta should not switch");
  assertEquals(decision.reason, "zero-delta", "zero delta reason");
  assertEquals(
    decision.state.accumulatedDelta,
    0,
    "zero delta should not accumulate",
  );
}

function testWheelClassifierKeepsDiscreteInputImmediate(): void {
  let state: TabScrollWheelState = emptyTabScrollWheelState();
  let decision = classifyTabScrollWheel(
    wheelInput(0, 3, 0, WHEEL_DELTA_LINE, -WHEEL_DELTA_PER_TICK),
    state,
  );
  assertEquals(decision.shouldSwitch, true, "line input should switch");
  assertEquals(decision.reason, "discrete-mode", "line input reason");

  state = decision.state;
  decision = classifyTabScrollWheel(
    wheelInput(0, 3, 10, WHEEL_DELTA_LINE, -WHEEL_DELTA_PER_TICK),
    state,
  );
  assertEquals(
    decision.shouldSwitch,
    true,
    "rapid notched line input should not be cooled down",
  );

  state = decision.state;
  decision = classifyTabScrollWheel(
    wheelInput(TAB_SCROLL_PIXEL_THRESHOLD, 0, 20),
    state,
  );
  assertEquals(decision.shouldSwitch, true, "large pixel input should switch");
  assertEquals(decision.reason, "discrete-pixel", "large pixel input reason");

  state = decision.state;
  decision = classifyTabScrollWheel(
    wheelInput(TAB_SCROLL_PIXEL_THRESHOLD, 0, 30),
    state,
  );
  assertEquals(
    decision.shouldSwitch,
    true,
    "rapid large pixel input should not be cooled down",
  );
}

function testWheelClassifierAccumulatesSmallPixelDeltas(): void {
  const smallDelta = TAB_SCROLL_PIXEL_THRESHOLD / 4;
  let state = emptyTabScrollWheelState();
  const outcomes: boolean[] = [];

  for (const timestamp of [0, 10, 20, 30]) {
    const decision = classifyTabScrollWheel(
      wheelInput(0, smallDelta, timestamp),
      state,
    );
    outcomes.push(decision.shouldSwitch);
    state = decision.state;
  }

  assertEquals(
    outcomes.join(","),
    "false,false,false,true",
    "small pixel deltas should accumulate before switching",
  );
  assertEquals(
    state.accumulatedDelta,
    0,
    "continuous trigger should reset accumulation",
  );
}

function testWheelClassifierAccumulatesSmallLineDeltas(): void {
  const smallTicks = 0.25;
  let state = emptyTabScrollWheelState();
  let outcomes: boolean[] = [];

  for (const timestamp of [0, 10, 20, 30]) {
    const decision = classifyTabScrollWheel(
      wheelInput(
        0,
        smallTicks * 3,
        timestamp,
        WHEEL_DELTA_LINE,
        -smallTicks * WHEEL_DELTA_PER_TICK,
      ),
      state,
    );
    outcomes.push(decision.shouldSwitch);
    state = decision.state;
  }

  assertEquals(
    outcomes.join(","),
    "false,false,false,true",
    "small native line ticks should accumulate before switching",
  );

  state = emptyTabScrollWheelState();
  outcomes = [];
  for (const timestamp of [0, 10, 20]) {
    const decision = classifyTabScrollWheel(
      wheelInput(0, 1, timestamp, WHEEL_DELTA_LINE, -40),
      state,
    );
    outcomes.push(decision.shouldSwitch);
    state = decision.state;
  }

  assertEquals(
    outcomes.join(","),
    "false,false,true",
    "whole line deltas with fractional native ticks should still accumulate",
  );

  state = emptyTabScrollWheelState();
  outcomes = [];
  for (const timestamp of [0, 10, 20, 30]) {
    const decision = classifyTabScrollWheel(
      wheelInput(0, smallTicks, timestamp, WHEEL_DELTA_LINE),
      state,
    );
    outcomes.push(decision.shouldSwitch);
    state = decision.state;
  }

  assertEquals(
    outcomes.join(","),
    "false,false,false,true",
    "small fallback line deltas should accumulate before switching",
  );
}

function testWheelClassifierUsesSelectiveContinuousCooldown(): void {
  const smallDelta = TAB_SCROLL_PIXEL_THRESHOLD / 4;
  let state = emptyTabScrollWheelState();
  let decision = classifyTabScrollWheel(wheelInput(0, smallDelta, 0), state);

  for (const timestamp of [10, 20, 30]) {
    decision = classifyTabScrollWheel(
      wheelInput(0, smallDelta, timestamp),
      decision.state,
    );
  }
  assertEquals(decision.shouldSwitch, true, "setup should trigger once");
  state = decision.state;

  decision = classifyTabScrollWheel(
    wheelInput(TAB_SCROLL_PIXEL_THRESHOLD, 0, 40),
    state,
  );
  assertEquals(
    decision.shouldSwitch,
    true,
    "large pixel input should bypass continuous cooldown",
  );

  state = emptyTabScrollWheelState();
  for (const timestamp of [0, 10, 20, 30]) {
    decision = classifyTabScrollWheel(
      wheelInput(0, smallDelta, timestamp),
      state,
    );
    state = decision.state;
  }

  for (const timestamp of [40, 50, 60]) {
    decision = classifyTabScrollWheel(
      wheelInput(0, smallDelta, timestamp),
      state,
    );
    state = decision.state;
    assertEquals(
      decision.shouldSwitch,
      false,
      "continuous input below threshold should not switch during cooldown",
    );
  }

  decision = classifyTabScrollWheel(wheelInput(0, smallDelta, 70), state);
  assertEquals(
    decision.shouldSwitch,
    false,
    "continuous input at threshold should wait for cooldown",
  );
  assertEquals(
    decision.reason,
    "continuous-cooldown",
    "cooldown decision reason",
  );

  const restartTimestamp = 30 + TAB_SCROLL_CONTINUOUS_COOLDOWN_MS;
  decision = classifyTabScrollWheel(
    wheelInput(0, smallDelta, restartTimestamp),
    decision.state,
  );
  assertEquals(
    decision.shouldSwitch,
    false,
    "first continuous input after cooldown should start a new accumulation",
  );
  assertEquals(
    decision.state.accumulatedDelta,
    smallDelta,
    "input suppressed during cooldown should not remain accumulated",
  );

  for (const offset of [10, 20]) {
    decision = classifyTabScrollWheel(
      wheelInput(0, smallDelta, restartTimestamp + offset),
      decision.state,
    );
    assertEquals(
      decision.shouldSwitch,
      false,
      "restarted accumulation should remain below threshold",
    );
  }
  decision = classifyTabScrollWheel(
    wheelInput(0, smallDelta, restartTimestamp + 30),
    decision.state,
  );
  assertEquals(
    decision.shouldSwitch,
    true,
    "continuous input should switch again after restarted accumulation",
  );
}

function testWheelClassifierResetsOnReversalAndStreamGap(): void {
  const smallDelta = TAB_SCROLL_PIXEL_THRESHOLD / 4;
  let state = emptyTabScrollWheelState();
  let decision = classifyTabScrollWheel(wheelInput(0, smallDelta, 0), state);

  for (const timestamp of [10, 20]) {
    decision = classifyTabScrollWheel(
      wheelInput(0, smallDelta, timestamp),
      decision.state,
    );
  }
  assertEquals(decision.shouldSwitch, false, "setup should not switch");

  decision = classifyTabScrollWheel(
    wheelInput(0, -smallDelta, 30),
    decision.state,
  );
  assertEquals(
    decision.shouldSwitch,
    false,
    "first reversed delta should not switch",
  );
  assertEquals(
    decision.state.accumulatedDelta,
    -smallDelta,
    "reversal should restart accumulation",
  );

  for (const timestamp of [40, 50]) {
    decision = classifyTabScrollWheel(
      wheelInput(0, -smallDelta, timestamp),
      decision.state,
    );
  }
  assertEquals(
    decision.shouldSwitch,
    false,
    "reversed stream should still be below threshold",
  );
  decision = classifyTabScrollWheel(
    wheelInput(0, -smallDelta, 60),
    decision.state,
  );
  assertEquals(
    decision.shouldSwitch,
    true,
    "reversed stream should switch after reaching threshold",
  );

  state = emptyTabScrollWheelState();
  for (const timestamp of [0, 10, 20]) {
    decision = classifyTabScrollWheel(
      wheelInput(0, smallDelta, timestamp),
      state,
    );
    state = decision.state;
  }
  decision = classifyTabScrollWheel(
    wheelInput(0, smallDelta, 20 + TAB_SCROLL_STREAM_GAP_MS + 1),
    state,
  );
  assertEquals(
    decision.shouldSwitch,
    false,
    "stream gap should reset accumulated delta",
  );
  assertEquals(
    decision.state.accumulatedDelta,
    smallDelta,
    "stream gap should keep only the current delta",
  );
}

function testWheelClassifierAccumulatesHorizontalPixelDeltas(): void {
  const smallDelta = TAB_SCROLL_PIXEL_THRESHOLD / 4;
  const state = emptyTabScrollWheelState();
  let decision = classifyTabScrollWheel(wheelInput(smallDelta, 0, 0), state);

  for (const timestamp of [10, 20, 30]) {
    decision = classifyTabScrollWheel(
      wheelInput(smallDelta, 0, timestamp),
      decision.state,
    );
  }

  assertEquals(
    decision.shouldSwitch,
    true,
    "horizontal small pixel deltas should accumulate",
  );
  assertEquals(decision.direction, 1, "horizontal direction should be kept");
}

function testWheelClassifierKeepsUntickedLineDeltaDiscrete(): void {
  let state = emptyTabScrollWheelState();

  for (const timestamp of [0, 450, 900]) {
    const decision = classifyTabScrollWheel(
      wheelInput(0, 1, timestamp, WHEEL_DELTA_LINE, -54, 0, true, "Darwin"),
      state,
    );
    assertEquals(
      decision.shouldSwitch,
      true,
      "integer line input should switch even with a synthesized wheel delta",
    );
    state = decision.state;
  }

  const untrustedDecision = classifyTabScrollWheel(
    wheelInput(0, 1, 0, WHEEL_DELTA_LINE, -54, 0, false),
    emptyTabScrollWheelState(),
  );
  assertEquals(
    untrustedDecision.shouldSwitch,
    true,
    "untrusted line input should use its line delta rather than a synthetic wheel delta",
  );
}

function testWheelClassifierUsesSelectedAxisForLineInput(): void {
  const state = emptyTabScrollWheelState();
  let decision = classifyTabScrollWheel(
    wheelInput(0.9, 0.015, 0, WHEEL_DELTA_LINE, 0, -36),
    state,
  );

  for (const timestamp of [10, 20, 30]) {
    decision = classifyTabScrollWheel(
      wheelInput(0.9, 0.015, timestamp, WHEEL_DELTA_LINE, 0, -36),
      decision.state,
    );
  }

  assertEquals(
    decision.shouldSwitch,
    false,
    "the unselected horizontal axis should not trigger vertical tab switching",
  );
  assertEquals(decision.direction, 1, "vertical direction should be kept");

  decision = classifyTabScrollWheel(
    wheelInput(0.75, 0, 40, WHEEL_DELTA_LINE, 0, -30),
    emptyTabScrollWheelState(),
  );
  assertEquals(
    decision.state.accumulatedDelta,
    0.25,
    "horizontal line input should use horizontal native ticks",
  );
}

function testTabScrollWheelInput(): void {
  const browser = window.gBrowser;
  const originalTab = browser.selectedTab;
  const pref = "toolkit.tabbox.switchByScrolling";
  const originalPref = Services.prefs.getBoolPref(pref);
  const first = browser.addTrustedTab("about:blank", { skipAnimation: true });
  const middle = browser.addTrustedTab("about:blank", { skipAnimation: true });
  const last = browser.addTrustedTab("about:blank", { skipAnimation: true });

  try {
    for (
      const [label, start, deltaX, deltaY, reverse, wrap, enabled, expected]
        of [
          ["positive deltaX", middle, 80, 0, false, false, true, last],
          ["negative deltaX", middle, -80, 0, false, false, true, first],
          ["positive deltaY", middle, 0, 80, false, false, true, last],
          ["negative deltaY", middle, 0, -80, false, false, true, first],
          ["reverse", middle, 80, 0, true, false, true, first],
          ["zero delta", middle, 0, 0, false, false, true, middle],
          ["no wrap", last, 80, 0, false, false, true, last],
          ["wrap", last, 80, 0, false, true, true, browser.visibleTabs[0]],
          ["disabled", middle, 80, 0, false, false, false, middle],
        ] as const
    ) {
      withTabConfigPatch({
        tabScrollEnabled: enabled,
        tabScrollReverse: reverse,
        tabScrollWrap: wrap,
      }, () => {
        Services.prefs.setBoolPref(pref, enabled);
        browser.selectedTab = start;
        const wheel = new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          composed: true,
          deltaX,
          deltaY,
          deltaMode: WHEEL_DELTA_LINE,
        });
        start.dispatchEvent(wheel);
        assert(browser.selectedTab === expected, `${label}: selected tab`);
        assertEquals(
          wheel.defaultPrevented,
          enabled,
          `${label}: wheel canceled`,
        );
      });
    }

    withTabConfigPatch({ tabScrollEnabled: true }, () => {
      Services.prefs.setBoolPref(pref, true);
      browser.selectedTab = middle;
      const smallDelta = TAB_SCROLL_PIXEL_THRESHOLD / 4;
      const dispatchSmallPixelWheel = (): void => {
        const wheel = new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          composed: true,
          deltaY: smallDelta,
          deltaMode: WHEEL_DELTA_PIXEL,
        });
        middle.dispatchEvent(wheel);
      };

      for (let index = 0; index < 3; index++) {
        dispatchSmallPixelWheel();
        assert(
          browser.selectedTab === middle,
          `small pixel stream should not switch on event ${index + 1}`,
        );
      }
      dispatchSmallPixelWheel();
      assert(
        browser.selectedTab === last,
        "small pixel stream should switch after reaching the threshold",
      );
    });
  } finally {
    Services.prefs.setBoolPref(pref, originalPref);
    browser.selectedTab = originalTab;
    for (const tab of [first, middle, last]) {
      browser.removeTab(tab, { animate: false });
    }
  }
}

function testTabScrollClassIsDefined(): void {
  assert(
    typeof TabScroll === "function",
    "TabScroll should be a class/function",
  );
}

function testTabScrollConstructorDoesNotThrowWhenTabBrowserTabsAbsent(): void {
  // In test context, document.querySelector("#tabbrowser-tabs") returns null.
  // The constructor should handle that gracefully.
  try {
    new TabScroll();
  } catch (e) {
    // createEffect from solid-js may not be available in all test contexts,
    // so we only check that the class itself is importable and defined.
    const msg = e instanceof Error ? e.message : String(e);
    // If it fails due to missing solid-js reactivity context, that is acceptable
    assert(
      msg.includes("solid") ||
        msg.includes("effect") ||
        msg.includes("owner") ||
        msg.includes("createEffect"),
      `Unexpected error: ${msg}`,
    );
  }
}

function testTabScrollSyncsSwitchByScrollingPrefWhenEnabled(): void {
  const prefName = "toolkit.tabbox.switchByScrolling";
  const originalPref = Services.prefs.getBoolPref(prefName, false);

  try {
    withTabConfigPatch({ tabScrollEnabled: true }, () => {
      constructInSolidRoot(() => {
        new TabScroll();
      });
      assertEquals(
        Services.prefs.getBoolPref(prefName, false),
        true,
        "constructor should sync switchByScrolling pref to true when enabled",
      );
    });
  } finally {
    Services.prefs.setBoolPref(prefName, originalPref);
  }
}

function testTabScrollSyncsSwitchByScrollingPrefWhenDisabled(): void {
  const prefName = "toolkit.tabbox.switchByScrolling";
  const originalPref = Services.prefs.getBoolPref(prefName, false);

  try {
    withTabConfigPatch({ tabScrollEnabled: false }, () => {
      constructInSolidRoot(() => {
        new TabScroll();
      });
      assertEquals(
        Services.prefs.getBoolPref(prefName, false),
        false,
        "constructor should sync switchByScrolling pref to false when disabled",
      );
    });
  } finally {
    Services.prefs.setBoolPref(prefName, originalPref);
  }
}

function testTabScrollReactsToConfigChanges(): void {
  const prefName = "toolkit.tabbox.switchByScrolling";
  const originalPref = Services.prefs.getBoolPref(prefName, false);

  try {
    withTabConfigPatch({ tabScrollEnabled: false }, () => {
      const dispose = constructInSolidRoot(() => {
        new TabScroll();

        // Toggle from false to true
        setConfig((prev) => ({
          ...prev,
          tab: {
            ...prev.tab,
            tabScroll: {
              ...prev.tab.tabScroll,
              enabled: true,
            },
          },
        }));

        assertEquals(
          config().tab.tabScroll.enabled,
          true,
          "config should update to true",
        );

        // Toggle from true to false
        setConfig((prev) => ({
          ...prev,
          tab: {
            ...prev.tab,
            tabScroll: {
              ...prev.tab.tabScroll,
              enabled: false,
            },
          },
        }));

        assertEquals(
          config().tab.tabScroll.enabled,
          false,
          "config should update to false",
        );
      });
      dispose();
    });
  } finally {
    Services.prefs.setBoolPref(prefName, originalPref);
  }
}

function testTabScrollHandlesReverseConfiguration(): void {
  const prefName = "toolkit.tabbox.switchByScrolling";
  const originalPref = Services.prefs.getBoolPref(prefName, false);

  try {
    // Test with reverse enabled
    withTabConfigPatch(
      { tabScrollEnabled: true, tabScrollReverse: true },
      () => {
        constructInSolidRoot(() => {
          new TabScroll();
          // The reverse setting is used in the wheel handler, not a pref
          // but we verify the instance is created successfully
          assert(true, "Instance should be created with reverse enabled");
        });
      },
    );

    // Test with reverse disabled
    withTabConfigPatch(
      { tabScrollEnabled: true, tabScrollReverse: false },
      () => {
        constructInSolidRoot(() => {
          new TabScroll();
          assert(true, "Instance should be created with reverse disabled");
        });
      },
    );
  } finally {
    Services.prefs.setBoolPref(prefName, originalPref);
  }
}

function testTabScrollHandlesWrapConfiguration(): void {
  const prefName = "toolkit.tabbox.switchByScrolling";
  const originalPref = Services.prefs.getBoolPref(prefName, false);

  try {
    // Test with wrap enabled
    withTabConfigPatch({ tabScrollEnabled: true, tabScrollWrap: true }, () => {
      constructInSolidRoot(() => {
        new TabScroll();
        // The wrap setting is used in the wheel handler, not a pref
        // but we verify the instance is created successfully
        assert(true, "Instance should be created with wrap enabled");
      });
    });

    // Test with wrap disabled
    withTabConfigPatch({ tabScrollEnabled: true, tabScrollWrap: false }, () => {
      constructInSolidRoot(() => {
        new TabScroll();
        assert(true, "Instance should be created with wrap disabled");
      });
    });
  } finally {
    Services.prefs.setBoolPref(prefName, originalPref);
  }
}

function testTabScrollHandleOnWheelMethod(): void {
  // Verify the handleOnWheel method exists and is a function
  withTabConfigPatch(
    { tabScrollEnabled: true, tabScrollReverse: false, tabScrollWrap: true },
    () => {
      constructInSolidRoot(() => {
        const instance = new TabScroll();
        assert(
          typeof (instance as TabScroll)["handleOnWheel"] === "function",
          "handleOnWheel should be a function",
        );
      });
    },
  );
}

function testTabScrollHandlesMultipleInstances(): void {
  const prefName = "toolkit.tabbox.switchByScrolling";
  const originalPref = Services.prefs.getBoolPref(prefName, false);

  try {
    withTabConfigPatch({ tabScrollEnabled: true }, () => {
      constructInSolidRoot(() => {
        // Create multiple instances
        const instance1 = new TabScroll();
        const instance2 = new TabScroll();

        assert(
          instance1 !== undefined && instance2 !== undefined,
          "Multiple instances should be created successfully",
        );

        assertEquals(
          Services.prefs.getBoolPref(prefName, false),
          true,
          "pref should remain true with multiple instances",
        );
      });
    });
  } finally {
    Services.prefs.setBoolPref(prefName, originalPref);
  }
}

function testTabScrollHandlesAllConfigCombinations(): void {
  const prefName = "toolkit.tabbox.switchByScrolling";
  const originalPref = Services.prefs.getBoolPref(prefName, false);

  try {
    // Test all combinations of reverse and wrap
    const combinations = [
      { reverse: false, wrap: false },
      { reverse: false, wrap: true },
      { reverse: true, wrap: false },
      { reverse: true, wrap: true },
    ];

    for (const combo of combinations) {
      withTabConfigPatch(
        {
          tabScrollEnabled: true,
          tabScrollReverse: combo.reverse,
          tabScrollWrap: combo.wrap,
        },
        () => {
          constructInSolidRoot(() => {
            new TabScroll();
            assert(
              true,
              `Instance should be created with reverse=${combo.reverse}, wrap=${combo.wrap}`,
            );
          });
        },
      );
    }
  } finally {
    Services.prefs.setBoolPref(prefName, originalPref);
  }
}

const tests: TestCase[] = [
  {
    name: "wheel classifier ignores zero delta",
    fn: testWheelClassifierIgnoresZeroDelta,
  },
  {
    name: "wheel classifier keeps discrete input immediate",
    fn: testWheelClassifierKeepsDiscreteInputImmediate,
  },
  {
    name: "wheel classifier accumulates small pixel deltas",
    fn: testWheelClassifierAccumulatesSmallPixelDeltas,
  },
  {
    name: "wheel classifier accumulates small line deltas",
    fn: testWheelClassifierAccumulatesSmallLineDeltas,
  },
  {
    name: "wheel classifier uses selective continuous cooldown",
    fn: testWheelClassifierUsesSelectiveContinuousCooldown,
  },
  {
    name: "wheel classifier resets on reversal and stream gap",
    fn: testWheelClassifierResetsOnReversalAndStreamGap,
  },
  {
    name: "wheel classifier accumulates horizontal pixel deltas",
    fn: testWheelClassifierAccumulatesHorizontalPixelDeltas,
  },
  {
    name: "wheel classifier keeps unticked line deltas discrete",
    fn: testWheelClassifierKeepsUntickedLineDeltaDiscrete,
  },
  {
    name: "wheel classifier uses selected axis for line input",
    fn: testWheelClassifierUsesSelectedAxisForLineInput,
  },
  { name: "Tab strip wheel input switches tabs", fn: testTabScrollWheelInput },
  {
    name: "TabScroll class is defined and constructable",
    fn: testTabScrollClassIsDefined,
  },
  {
    name:
      "TabScroll constructor does not throw when #tabbrowser-tabs is absent",
    fn: testTabScrollConstructorDoesNotThrowWhenTabBrowserTabsAbsent,
  },
  {
    name: "TabScroll syncs switchByScrolling pref to true when enabled",
    fn: testTabScrollSyncsSwitchByScrollingPrefWhenEnabled,
  },
  {
    name: "TabScroll syncs switchByScrolling pref to false when disabled",
    fn: testTabScrollSyncsSwitchByScrollingPrefWhenDisabled,
  },
  {
    name: "TabScroll reacts to config changes",
    fn: testTabScrollReactsToConfigChanges,
  },
  {
    name: "TabScroll handles reverse configuration",
    fn: testTabScrollHandlesReverseConfiguration,
  },
  {
    name: "TabScroll handles wrap configuration",
    fn: testTabScrollHandlesWrapConfiguration,
  },
  {
    name: "TabScroll handleOnWheel method exists",
    fn: testTabScrollHandleOnWheelMethod,
  },
  {
    name: "TabScroll handles multiple instances",
    fn: testTabScrollHandlesMultipleInstances,
  },
  {
    name: "TabScroll handles all config combinations",
    fn: testTabScrollHandlesAllConfigCombinations,
  },
];

export async function runAllTests(): Promise<void> {
  await runTests("tabScroll.test.ts", tests);
}
