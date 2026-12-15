// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import enUS from "../../../src/lib/i18n/locales/en-US.json" with {
  type: "json",
};
import jaJP from "../../../src/lib/i18n/locales/ja-JP.json" with {
  type: "json",
};
import {
  assert,
  assertEquals,
  assertStringArrayEqual,
  runTests,
  type TestCase,
} from "../../../../chrome/test/utils/test_harness.ts";
import type { FirefoxKeyEntry } from "../../../../modules/common/NRKeySyncTypes.ts";
import type { ShortcutConfig } from "../../../src/types/pref.ts";
import {
  buildUnifiedShortcutRows,
  filterActionsForFirefoxPriority,
  filterUnifiedShortcutRows,
  getFirefoxKeyActionId,
  getFloorpCanonicalCode,
  groupActionsByCategory,
  groupUnifiedShortcutRows,
  isLayoutDependentConflictCandidate,
  keyBodiesAreLayoutDependent,
  resolveEditedShortcutIndex,
} from "../../../src/app/keyboard-shortcut/shortcutDisplay.ts";

function createShortcut(
  key: string,
  modifiers: Partial<ShortcutConfig["modifiers"]> = {},
): ShortcutConfig {
  return {
    key,
    modifiers: {
      alt: false,
      ctrl: true,
      meta: false,
      shift: false,
      ...modifiers,
    },
    action: "gecko-back",
  };
}

function createFirefoxKey(
  canonicalCode: string | null,
  overrides: Partial<FirefoxKeyEntry> = {},
): FirefoxKeyEntry {
  return {
    id: "key_test",
    keysetKind: "main",
    modifiers: "accel",
    key: "T",
    keycode: "",
    command: "",
    internal: false,
    reserved: false,
    customized: false,
    systemAssigned: false,
    label: "Test",
    shortcutText: "Ctrl+T",
    canonicalCode,
    ...overrides,
  };
}

function testFirefoxKeyMappingUsesStableIdsAndCommands(): void {
  assertEquals(
    getFirefoxKeyActionId(
      createFirefoxKey("alt+ArrowLeft", {
        id: "key_back",
        command: "Unexpected:Command",
      }),
    ),
    "gecko-back",
    "Firefox key ID should have mapping priority",
  );
  assertEquals(
    getFirefoxKeyActionId(
      createFirefoxKey("ctrl+KeyR", {
        id: "key_custom_reload",
        command: "Browser:Reload",
      }),
    ),
    "gecko-reload",
    "stable Firefox command IDs should provide a fallback mapping",
  );
  assertEquals(
    getFirefoxKeyActionId(
      createFirefoxKey("ctrl+KeyX", {
        id: "key_unknown",
        command: "Browser:Unknown",
      }),
    ),
    null,
    "unknown Firefox keys should remain Firefox-specific",
  );
  assertEquals(
    getFirefoxKeyActionId(
      createFirefoxKey("alt+Home", { id: "goHome", command: "" }),
    ),
    "gecko-open-home-page",
    "the current Firefox Home key id should map even without a command",
  );
  assertEquals(
    getFirefoxKeyActionId(
      createFirefoxKey("ctrl+shift+KeyA", {
        id: "key_openAddons",
        command: "Tools:Addons",
      }),
    ),
    "gecko-open-addons-manager",
    "the current Firefox Add-ons key should map to the add-ons action",
  );
  assertEquals(
    getFirefoxKeyActionId(
      createFirefoxKey("ctrl+shift+KeyT", {
        id: "key_custom_undo",
        command: "History:UndoCloseTab",
      }),
    ),
    "gecko-restore-last-tab",
    "the current Undo Close Tab command should provide a fallback mapping",
  );
  assertEquals(
    getFirefoxKeyActionId(
      createFirefoxKey("ctrl+KeyD", {
        id: "key_custom_duplicate",
        command: "Browser:DuplicateTab",
      }),
    ),
    "gecko-duplicate-tab",
    "the current Duplicate Tab command should provide a fallback mapping",
  );
}

function testGotoHistoryDoesNotHideHistorySearchRow(): void {
  const actions = [
    { id: "gecko-search-history", name: "Search History" },
    { id: "gecko-show-history-sidebar", name: "Show History Sidebar" },
  ];
  const historySidebarKey = createFirefoxKey("ctrl+KeyH", {
    id: "key_gotoHistory",
    key: "H",
    label: "History sidebar",
    shortcutText: "Ctrl+H",
  });

  assertEquals(
    getFirefoxKeyActionId(historySidebarKey),
    "gecko-show-history-sidebar",
    "key_gotoHistory should map to the history sidebar rather than history search",
  );

  const result = buildUnifiedShortcutRows(actions, {}, [historySidebarKey]);
  const searchAddRow = result.rows.find((row) =>
    row.actionId === "gecko-search-history" && row.isAddRow === true
  );
  const historySidebarFirefoxRow = result.rows.find((row) =>
    row.source === "firefox" && row.firefoxKey?.id === "key_gotoHistory"
  );

  assert(searchAddRow, "the history search add row should remain visible");
  assert(
    historySidebarFirefoxRow,
    "the Firefox history sidebar row should remain visible",
  );
  assertEquals(
    historySidebarFirefoxRow?.actionId,
    "gecko-show-history-sidebar",
    "the Firefox row should use the sidebar action identity",
  );
  assertEquals(
    result.rows.some((row) =>
      row.source === "firefox" && row.actionId === "gecko-search-history"
    ),
    false,
    "no Firefox row should be labeled as history search",
  );
}

function testUnifiedRowsUseOneCanonicalNamePerSource(): void {
  const actions = [
    { id: "gecko-back", name: "Go Back" },
    { id: "gecko-reload", name: "Reload" },
  ];
  const firefoxKey = createFirefoxKey("alt+ArrowLeft", {
    id: "key_back",
    command: "Browser:Back",
    label: "Back",
  });

  const result = buildUnifiedShortcutRows(actions, {}, [firefoxKey]);

  assertStringArrayEqual(
    result.rows.map((row) => `${row.source}:${row.name}`),
    [
      "firefox:Go Back",
      "floorp:Reload",
    ],
    "a mapped Firefox key should replace an unconfigured Floorp add row",
  );
}

function testMultipleFloorpBindingsRenderPerBindingRows(): void {
  const actions = [{ id: "gecko-back", name: "Go Back" }];
  const shortcuts = {
    "gecko-back": [
      createShortcut("KeyB"),
      createShortcut("ArrowLeft", { ctrl: false, alt: true }),
    ],
  };
  const firefoxKey = createFirefoxKey("alt+ArrowLeft", {
    id: "key_back",
    command: "Browser:Back",
    label: "Back",
  });

  const result = buildUnifiedShortcutRows(actions, shortcuts, [firefoxKey]);
  const floorpRows = result.rows.filter((row) => row.source === "floorp");

  assertEquals(
    result.hiddenActionCount,
    0,
    "conflicting Floorp bindings should remain visible",
  );
  assertEquals(
    floorpRows.length,
    3,
    "all bindings and one add row should remain",
  );
  assertEquals(
    floorpRows[0].shortcut?.key,
    "KeyB",
    "non-conflicting binding should remain",
  );
  assertEquals(floorpRows[0].shortcutIndex, 0, "binding index is preserved");
  assertEquals(
    floorpRows[1].shortcut?.key,
    "ArrowLeft",
    "conflicting binding is preserved",
  );
  assert(floorpRows[1].hasFirefoxConflict, "conflicting binding is flagged");
  assertEquals(floorpRows[2].shortcut, undefined, "add row has no binding");
  assertEquals(floorpRows[2].key, "floorp-add:gecko-back", "add row is stable");
}

function testUnifiedRowsKeepFirefoxPriorityBehavior(): void {
  const actions = [
    { id: "gecko-back", name: "Go Back" },
    { id: "gecko-forward", name: "Go Forward" },
  ];
  const shortcuts = {
    "gecko-back": [createShortcut("KeyT")],
    "gecko-forward": [createShortcut("KeyR")],
  };
  const firefoxKey = createFirefoxKey("ctrl+KeyT", {
    id: "key_back",
    command: "Browser:Back",
    label: "Back",
  });

  const result = buildUnifiedShortcutRows(actions, shortcuts, [firefoxKey]);
  const backRows = result.rows.filter((row) => row.actionId === "gecko-back");

  assertEquals(
    result.hiddenActionCount,
    0,
    "configured Floorp actions should not be hidden by conflicts",
  );
  assertStringArrayEqual(
    backRows.map((row) => row.source),
    ["floorp", "firefox", "floorp"],
    "the conflicting binding, Firefox key and add row should remain visible",
  );
  assert(
    backRows[0].hasFirefoxConflict,
    "the retained Floorp binding should be flagged as conflicting",
  );
  assert(
    result.rows.some((row) =>
      row.source === "floorp" && row.actionId === "gecko-forward"
    ),
    "non-conflicting Floorp actions should stay visible",
  );
}

function testInternalFirefoxRowsStayVisible(): void {
  const actions = [{ id: "gecko-back", name: "Go Back" }];
  const internalKey = createFirefoxKey("ctrl+KeyT", {
    id: "key_idless_internal",
    command: "",
    internal: true,
  });

  const result = buildUnifiedShortcutRows(actions, {}, [internalKey]);

  assertEquals(
    result.rows.length,
    2,
    "internal Firefox shortcuts should remain visible",
  );
  assertStringArrayEqual(
    result.rows.map((row) => row.source),
    ["floorp", "firefox"],
    "the internal Firefox row should coexist with its add row",
  );
  const firefoxRow = result.rows.find((row) => row.source === "firefox");
  assert(firefoxRow?.firefoxKey?.internal, "the row should be internal");
}

function testFloorpCanonicalCodeNormalizesSimpleKeys(): void {
  assertEquals(
    getFloorpCanonicalCode(createShortcut("T")),
    "ctrl+KeyT",
    "letters should be normalized into event.code space",
  );
  assertEquals(
    getFloorpCanonicalCode(createShortcut("KeyT")),
    "ctrl+KeyT",
    "already normalized keys should be preserved",
  );
}

function testFirefoxPriorityHidesConfiguredAndEquivalentDuplicates(): void {
  const actions = [
    { id: "gecko-back", name: "Back" },
    { id: "gecko-open-new-tab", name: "New Tab" },
    { id: "gecko-forward", name: "Forward" },
    { id: "gecko-reload", name: "Reload" },
  ];
  const shortcuts = {
    "gecko-back": [createShortcut("KeyT")],
    "gecko-forward": [createShortcut("KeyR")],
  };
  const result = filterActionsForFirefoxPriority(actions, shortcuts, [
    createFirefoxKey("ctrl+KeyT"),
    createFirefoxKey(null, {
      id: "key_newNavigatorTab",
      command: "cmd_newNavigatorTab",
      shortcutText: "",
    }),
  ]);

  assertStringArrayEqual(
    result.visibleActions.map((action) => action.id),
    ["gecko-back", "gecko-forward", "gecko-reload"],
    "configured Floorp actions remain visible despite Firefox conflicts",
  );
  assertEquals(
    result.hiddenActionCount,
    1,
    "only an unconfigured Firefox-mapped action should be counted",
  );
  assertEquals(
    result.visibleBindingsByAction["gecko-back"].length,
    1,
    "conflicting binding should remain visible",
  );
  assertEquals(
    result.visibleBindingsByAction["gecko-forward"].length,
    1,
    "non-conflicting binding should be visible",
  );
}

function testActionsAreGroupedWithoutEmptyCategories(): void {
  const actions = [
    { id: "gecko-open-new-tab", name: "New tab" },
    { id: "gecko-open-new-window", name: "New window" },
    { id: "floorp-toggle-zen-mode", name: "Zen mode" },
  ];
  const categories = groupActionsByCategory(actions);

  assertStringArrayEqual(
    categories.map((category) => category.id),
    ["tabs", "windows", "floorp"],
    "empty categories should not be rendered",
  );
  assertEquals(
    categories[0].actions[0].id,
    "gecko-open-new-tab",
    "category contents should preserve source order",
  );
}

function testShortcutRowsMatchNamesAndShortcutSeparators(): void {
  const categories = groupUnifiedShortcutRows([
    {
      key: "floorp:gecko-back:0",
      source: "floorp",
      actionId: "gecko-back",
      name: "Go Back",
      category: "page",
      shortcut: createShortcut("KeyT"),
    },
  ]);
  const translate = (key: string): string =>
    key === "keyboardShortcut.categories.page" ? "Page" : key;

  assertStringArrayEqual(
    filterUnifiedShortcutRows(categories, "go back", translate).flatMap(
      (category) => category.actions.map((row) => row.name),
    ),
    ["Go Back"],
    "action names should be searchable",
  );
  assertStringArrayEqual(
    filterUnifiedShortcutRows(categories, "ctrl t", translate).flatMap(
      (category) => category.actions.map((row) => row.name),
    ),
    ["Go Back"],
    "modifier words should be searchable",
  );
  assertStringArrayEqual(
    filterUnifiedShortcutRows(categories, "ctrl+t", translate).flatMap(
      (category) => category.actions.map((row) => row.name),
    ),
    ["Go Back"],
    "+ in shortcut queries should behave like whitespace",
  );
  assertEquals(
    filterUnifiedShortcutRows(categories, "bookmark", translate).length,
    0,
    "non-matching queries should remove empty categories",
  );
}

function testResolveEditedShortcutIndexUsesCurrentObjectIdentity(): void {
  const first = createShortcut("KeyA");
  const second = createShortcut("KeyB");
  const third = createShortcut("KeyC");

  assertEquals(
    resolveEditedShortcutIndex([first, second, third], second),
    1,
    "the unchanged object resolves to its current index",
  );
  assertEquals(
    resolveEditedShortcutIndex([first, third], second),
    -1,
    "a binding removed while editing is rejected instead of using a stale index",
  );
  assertEquals(
    resolveEditedShortcutIndex([first, { ...second }, third], second),
    -1,
    "a replaced binding object is not treated as the original edit target",
  );
}

function testLayoutDependentConflictCandidates(): void {
  const printableFirefoxKey = createFirefoxKey("ctrl+KeyA", {
    key: "A",
    keycode: "",
    modifiers: "accel",
  });
  const printableFloorpShortcut = createShortcut("KeyQ");

  assert(
    keyBodiesAreLayoutDependent(
      printableFirefoxKey,
      printableFloorpShortcut,
    ),
    "printable Firefox and Floorp keys should be layout-dependent",
  );
  assert(
    isLayoutDependentConflictCandidate(
      printableFirefoxKey,
      printableFloorpShortcut,
      false,
    ),
    "same-modifier printable keys should be comparison candidates even when their US-layout codes differ",
  );
  assert(
    !isLayoutDependentConflictCandidate(
      printableFirefoxKey,
      createShortcut("KeyQ", { shift: true }),
      false,
    ),
    "different modifiers should not be comparison candidates",
  );
  assert(
    !keyBodiesAreLayoutDependent(
      createFirefoxKey("ctrl+F5", {
        key: "",
        keycode: "VK_F5",
      }),
      createShortcut("F5"),
    ),
    "keycode-backed keys should remain layout-independent",
  );
}

function testArrowShortcutSearchUsesDisplayKeyName(): void {
  const categories = groupUnifiedShortcutRows([
    {
      key: "floorp:gecko-back:0",
      source: "floorp",
      actionId: "gecko-back",
      name: "Go Back",
      category: "page",
      shortcut: createShortcut("ArrowLeft"),
    },
  ]);
  const translate = (key: string): string =>
    key === "keyboardShortcut.categories.page" ? "Page" : key;

  assertStringArrayEqual(
    filterUnifiedShortcutRows(categories, "ctrl left", translate).flatMap(
      (category) => category.actions.map((row) => row.name),
    ),
    ["Go Back"],
    "Arrow-prefixed keys should be searchable without the Arrow prefix",
  );
}

function testShortcutDisplayLocales(): void {
  const categoryKeys = [
    "tabs",
    "windows",
    "page",
    "bookmarksAndHistory",
    "appearance",
    "scrolling",
    "floorp",
    "tools",
    "other",
  ] as const;

  for (
    const [localeName, locale] of [
      ["en-US", enUS],
      ["ja-JP", jaJP],
    ] as const
  ) {
    for (const key of categoryKeys) {
      assert(
        typeof locale.keyboardShortcut.categories[key] === "string",
        `${localeName} should define category ${key}`,
      );
    }
    assert(
      locale.keyboardShortcut.hiddenByFirefox.includes(
        "{{replacementCount}}",
      ),
      `${localeName} should include the hidden count`,
    );
    assertStringArrayEqual(
      [
        locale.keyboardShortcut.source.title,
        locale.keyboardShortcut.source.floorp,
        locale.keyboardShortcut.source.firefox,
      ],
      [
        localeName === "ja-JP" ? "ソース" : "Source",
        "Floorp",
        "Firefox",
      ],
      `${localeName} should define unified-table source labels`,
    );
  }
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "Floorp canonical code normalizes simple keys",
      fn: testFloorpCanonicalCodeNormalizesSimpleKeys,
    },
    {
      name: "Firefox key mapping uses stable IDs and commands",
      fn: testFirefoxKeyMappingUsesStableIdsAndCommands,
    },
    {
      name: "key_gotoHistory does not hide the history search row",
      fn: testGotoHistoryDoesNotHideHistorySearchRow,
    },
    {
      name: "unified rows use one canonical name per function",
      fn: testUnifiedRowsUseOneCanonicalNamePerSource,
    },
    {
      name: "multiple Floorp bindings render per-binding rows",
      fn: testMultipleFloorpBindingsRenderPerBindingRows,
    },
    {
      name: "unified rows keep Firefox priority behavior",
      fn: testUnifiedRowsKeepFirefoxPriorityBehavior,
    },
    {
      name: "internal Firefox rows stay visible",
      fn: testInternalFirefoxRowsStayVisible,
    },
    {
      name: "Firefox priority hides configured and equivalent duplicates",
      fn: testFirefoxPriorityHidesConfiguredAndEquivalentDuplicates,
    },
    {
      name: "shortcut rows match names and shortcut separators",
      fn: testShortcutRowsMatchNamesAndShortcutSeparators,
    },
    {
      name: "edited shortcut index resolves by current object identity",
      fn: testResolveEditedShortcutIndexUsesCurrentObjectIdentity,
    },
    {
      name: "layout-dependent conflict candidates are explicit",
      fn: testLayoutDependentConflictCandidates,
    },
    {
      name: "arrow shortcut search uses the display key name",
      fn: testArrowShortcutSearchUsesDisplayKeyName,
    },
    {
      name: "actions are grouped without empty categories",
      fn: testActionsAreGroupedWithoutEmptyCategories,
    },
    { name: "shortcut display locales", fn: testShortcutDisplayLocales },
  ];
  await runTests("shortcutDisplay.test.ts", tests);
}
