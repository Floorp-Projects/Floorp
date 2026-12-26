// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../../test/utils/test_harness.ts";
import {
  ensureVerticalTabScrollbarNoDrag,
  VERTICAL_TAB_SCROLLBAR_NO_DRAG_CSS,
  VERTICAL_TAB_SCROLLBAR_NO_DRAG_STYLE_URI,
} from "../tabbbar-style/scrollbar-no-drag.ts";

function testUsesBareScrollbarSelector(): void {
  assert(
    /^\s*scrollbar\s*\{/m.test(VERTICAL_TAB_SCROLLBAR_NO_DRAG_CSS),
    "native anonymous scrollbars require the intentional document-wide bare selector",
  );
  assert(
    !VERTICAL_TAB_SCROLLBAR_NO_DRAG_CSS.includes("#vertical-tabs scrollbar"),
    "descendant selectors do not match the native anonymous scrollbar",
  );
}

function testDeclaresNoDragImportant(): void {
  assert(
    /-moz-window-dragging\s*:\s*no-drag\s*!important\s*;/.test(
      VERTICAL_TAB_SCROLLBAR_NO_DRAG_CSS,
    ),
    "scrollbar must be excluded from window dragging regions",
  );
}

function testStyleUriRoundTripsCss(): void {
  const prefix = "data:text/css;charset=utf-8,";
  assert(
    VERTICAL_TAB_SCROLLBAR_NO_DRAG_STYLE_URI.startsWith(prefix),
    "stylesheet should use a UTF-8 data URI",
  );
  assertEquals(
    decodeURIComponent(
      VERTICAL_TAB_SCROLLBAR_NO_DRAG_STYLE_URI.slice(prefix.length),
    ),
    VERTICAL_TAB_SCROLLBAR_NO_DRAG_CSS,
    "stylesheet URI should decode back to the source CSS",
  );
}

function testApplySucceedsAndIsIdempotent(): void {
  assert(
    ensureVerticalTabScrollbarNoDrag(),
    "first application should succeed or already be applied",
  );
  assert(
    ensureVerticalTabScrollbarNoDrag(),
    "repeat application should remain successful",
  );
}

function testApplicationRegistersOneAgentSheet(): void {
  assert(
    ensureVerticalTabScrollbarNoDrag(),
    "application should succeed before inspection",
  );
  const sheets = Array.from(InspectorUtils.getAllStyleSheets(document, false))
    .filter((sheet) => sheet.href === VERTICAL_TAB_SCROLLBAR_NO_DRAG_STYLE_URI);
  assertEquals(
    sheets.length,
    1,
    "document should contain exactly one registered no-drag agent sheet",
  );
  assert(
    ensureVerticalTabScrollbarNoDrag(),
    "repeat application should remain successful before reinspection",
  );
  assertEquals(
    Array.from(InspectorUtils.getAllStyleSheets(document, false))
      .filter((sheet) =>
        sheet.href === VERTICAL_TAB_SCROLLBAR_NO_DRAG_STYLE_URI
      )
      .length,
    1,
    "repeat application must not duplicate the agent sheet",
  );
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "uses bare scrollbar selector",
      fn: testUsesBareScrollbarSelector,
    },
    {
      name: "declares no-drag with important",
      fn: testDeclaresNoDragImportant,
    },
    {
      name: "style URI round-trips CSS",
      fn: testStyleUriRoundTripsCss,
    },
    {
      name: "application succeeds and is idempotent",
      fn: testApplySucceedsAndIsIdempotent,
    },
    {
      name: "application registers one agent sheet",
      fn: testApplicationRegistersOneAgentSheet,
    },
  ];
  await runTests("tabbarScrollbarNoDrag.test.ts", tests);
}
