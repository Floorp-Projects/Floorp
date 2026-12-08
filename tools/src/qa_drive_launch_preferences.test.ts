// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertThrows } from "@std/assert";
import { mergeLaunchPreferences } from "../../.agents/qa/tools/qa-drive-launch-preferences.ts";

Deno.test("QA launch prefs preserve custom lines and replace the previous launch block", () => {
  const encoder = new TextEncoder();
  const original = '\uFEFF// user preferences\r\nuser_pref("qa.keep", 1);';
  const firstPref = 'user_pref("qa.override", "first");';
  const secondPref = 'user_pref("qa.override", "second");';
  const first = mergeLaunchPreferences(encoder.encode(original), [firstPref]);
  assert(first.startsWith(original));
  assert(first.includes(firstPref));

  const appended = 'user_pref("qa.late", true);\n';
  const second = mergeLaunchPreferences(encoder.encode(first + appended), [
    secondPref,
  ]);
  assert(second.startsWith(original + "\n" + appended));
  assert(!second.includes(firstPref));
  assert(
    second.endsWith(secondPref + "\n// END qa-drive generated preferences\n"),
  );
  assertEquals(
    mergeLaunchPreferences(encoder.encode(second), [secondPref]),
    second,
  );
});

Deno.test("QA launch prefs drop omitted overrides after a CRLF save", () => {
  const encoder = new TextEncoder();
  const original = '// Tester settings\nuser_pref("qa.keep", true);';
  const override = 'user_pref("qa.keep", false);';
  const saved = mergeLaunchPreferences(encoder.encode(original), [override])
    .replaceAll("\n", "\r\n");
  const appended = 'user_pref("qa.late", 1);\r\n';
  const next = mergeLaunchPreferences(encoder.encode(saved + appended), [
    'user_pref("qa.next", 2);',
  ]);

  assert(!next.includes(override), "the omitted override must be removed");
  assert(
    next.startsWith(original.replaceAll("\n", "\r\n") + "\r\n" + appended),
    "keep the tester's preference bytes and line endings",
  );
});

Deno.test("QA launch prefs remove duplicate generated blocks with mixed line endings", () => {
  const encoder = new TextEncoder();
  const original = 'user_pref("qa.keep", true);';
  const first = mergeLaunchPreferences(encoder.encode(original), [
    'user_pref("qa.keep", false);',
  ]).replaceAll("\n", "\r\n");
  const second = mergeLaunchPreferences(undefined, [
    'user_pref("qa.other", false);',
  ]);

  assertEquals(
    mergeLaunchPreferences(encoder.encode(first + second), []),
    mergeLaunchPreferences(encoder.encode(original), []),
  );
});

Deno.test("QA launch prefs refuse an incomplete block or malformed UTF-8", () => {
  const encoder = new TextEncoder();
  assertThrows(
    () =>
      mergeLaunchPreferences(
        encoder.encode("\n// BEGIN qa-drive generated preferences\n"),
        [],
      ),
    Error,
    "incomplete qa-drive preferences block",
  );
  assertThrows(
    () => mergeLaunchPreferences(new Uint8Array([255]), []),
    TypeError,
  );
});
