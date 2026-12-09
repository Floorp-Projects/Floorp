// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { upsertTabbarPositionStyle } from "../index.ts";
import {
  getTabbarPositionCSS,
  TABBAR_MODIFY_CSS_ELEMENT_ID,
} from "../tabbbar-style/tabbar-style-element.tsx";
import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../../test/utils/test_harness.ts";

function createTestDocument(): Document {
  return new DOMParser().parseFromString(
    "<html><head></head><body></body></html>",
    "text/html",
  );
}

function testHidePositionCss(): void {
  const css = getTabbarPositionCSS("hide-horizontal-tabbar");
  assert(css !== null, "hide position should provide css");
  assert(
    css.includes("#TabsToolbar-customization-target"),
    "hide css should target the horizontal tab strip",
  );
  assert(css.includes("display: none"), "hide css should hide the tab strip");
}

function testVerticalPositionKeepsMovedWindowControlsVisible(): void {
  const css = getTabbarPositionCSS("optimise-to-vertical-tabbar");
  assert(css !== null, "vertical position should provide css");
  assert(
    css.includes("#nav-bar > #floorp-tabbar-window-manage-container"),
    "vertical css should use a navbar-scoped selector for moved window controls",
  );
  assert(
    css.includes("display: flex !important"),
    "vertical css should keep moved window controls visible",
  );
}

function testDefaultPositionCss(): void {
  assertEquals(
    getTabbarPositionCSS("default"),
    null,
    "default position should not inject positional css",
  );
}

function testAllNonDefaultPositionsHaveCss(): void {
  for (
    const position of [
      "optimise-to-vertical-tabbar",
      "bottom-of-navigation-toolbar",
      "bottom-of-window",
    ] as const
  ) {
    assert(
      getTabbarPositionCSS(position) !== null,
      `${position} should provide css`,
    );
  }
}

function testUpsertCreatesSingleStyleElement(): void {
  const testDocument = createTestDocument();
  upsertTabbarPositionStyle("/* first */", testDocument);
  upsertTabbarPositionStyle("/* first */", testDocument);

  assertEquals(
    testDocument.querySelectorAll(`#${TABBAR_MODIFY_CSS_ELEMENT_ID}`).length,
    1,
    "upsert should be idempotent",
  );
  assertEquals(
    testDocument.head.querySelector(`#${TABBAR_MODIFY_CSS_ELEMENT_ID}`)
      ?.textContent,
    "/* first */",
    "style element should contain the requested css",
  );
}

function testUpsertReplacesExistingCss(): void {
  const testDocument = createTestDocument();
  upsertTabbarPositionStyle("/* first */", testDocument);
  upsertTabbarPositionStyle("/* second */", testDocument);

  assertEquals(
    testDocument.querySelector(`#${TABBAR_MODIFY_CSS_ELEMENT_ID}`)?.textContent,
    "/* second */",
    "upsert should replace stale css",
  );
}

function testUpsertRemovesStyleForNullCss(): void {
  const testDocument = createTestDocument();
  upsertTabbarPositionStyle("/* first */", testDocument);
  upsertTabbarPositionStyle(null, testDocument);

  assertEquals(
    testDocument.querySelector(`#${TABBAR_MODIFY_CSS_ELEMENT_ID}`),
    null,
    "null css should remove the positional style element",
  );
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    { name: "hide position css", fn: testHidePositionCss },
    {
      name: "vertical position keeps moved window controls visible",
      fn: testVerticalPositionKeepsMovedWindowControlsVisible,
    },
    { name: "default position css", fn: testDefaultPositionCss },
    {
      name: "all non-default positions have css",
      fn: testAllNonDefaultPositionsHaveCss,
    },
    {
      name: "upsert creates one style element",
      fn: testUpsertCreatesSingleStyleElement,
    },
    { name: "upsert replaces css", fn: testUpsertReplacesExistingCss },
    { name: "upsert removes null css", fn: testUpsertRemovesStyleForNullCss },
  ];

  await runTests("tabbar-position-css.test.ts", tests);
}
