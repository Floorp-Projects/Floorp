// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import panelSidebarStyles from "../components/style.css?inline";
import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";

const DOCKED_BOX_SELECTOR =
  '#panel-sidebar-box:not([data-overlay="true"]):not([data-floating="true"])';
const OVERLAID_BOX_SELECTOR =
  '#panel-sidebar-box:is([data-overlay="true"], [data-floating="true"])';

function styleRules(): CSSStyleRule[] {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(panelSidebarStyles);
  return Array.from(sheet.cssRules).filter((rule) =>
    rule instanceof CSSStyleRule
  );
}

function requireRule(selector: string): CSSStyleRule {
  const rule = styleRules().find((candidate) =>
    candidate.selectorText === selector
  );
  assert(rule, `${selector} rule should exist`);
  return rule;
}

function assertTransparentBackground(rule: CSSStyleRule, label: string): void {
  assertEquals(
    rule.style.getPropertyValue("background-color"),
    "transparent",
    `${label} must use a transparent background color`,
  );
  assertEquals(
    rule.style.getPropertyValue("background-image"),
    "none",
    `${label} must not repaint lightweight theme artwork locally`,
  );
}

function testAlwaysTransparentSurfaces(): void {
  assertTransparentBackground(
    requireRule("#panel-sidebar-select-box"),
    "panel sidebar rail",
  );
  assertTransparentBackground(
    requireRule("#panel-sidebar-header"),
    "panel sidebar header",
  );
}

function testDockedPanelBoxUsesTransparentBackground(): void {
  assertTransparentBackground(
    requireRule(DOCKED_BOX_SELECTOR),
    "docked panel box",
  );
}

function testOverlaidAndFloatingBoxesUseOpaqueThemeBacking(): void {
  const overlaidRule = requireRule(OVERLAID_BOX_SELECTOR);
  assert(
    overlaidRule.style.getPropertyValue("background-color").includes(
      "light-dark",
    ),
    "overlay and floating panels need an opaque color-scheme backing",
  );

  const backgroundImage = overlaidRule.style.getPropertyValue(
    "background-image",
  );
  assert(
    !backgroundImage.includes("--toolbox-background-image"),
    "overlay and floating panels should not repaint lightweight theme artwork",
  );
  assert(
    backgroundImage.includes("linear-gradient(") &&
      backgroundImage.includes("--sidebar-background-color"),
    "overlay and floating panels should use the sidebar surface color above the opaque backing",
  );

  const rules = styleRules();
  const baseIndex = rules.findIndex((rule) =>
    rule.selectorText === "#panel-sidebar-box"
  );
  const overlaidIndex = rules.findIndex((rule) =>
    rule.selectorText === OVERLAID_BOX_SELECTOR
  );
  assert(
    baseIndex >= 0 && overlaidIndex > baseIndex,
    "the opaque overlay/floating background must follow the base panel background",
  );
}

export async function runAllTests(): Promise<void> {
  await runTests("panelSidebarBackground.test.ts", [
    {
      name: "rail and header use transparent backgrounds",
      fn: testAlwaysTransparentSurfaces,
    },
    {
      name: "docked panel box uses a transparent background",
      fn: testDockedPanelBoxUsesTransparentBackground,
    },
    {
      name: "overlay and floating panel boxes use opaque theme backing",
      fn: testOverlaidAndFloatingBoxesUseOpaqueThemeBacking,
    },
  ]);
}
