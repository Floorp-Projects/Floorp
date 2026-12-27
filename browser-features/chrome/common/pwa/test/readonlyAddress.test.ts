// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { configurePwaAddress } from "../readonlyAddress.ts";
import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";

export async function runAllTests(): Promise<void> {
  await runTests("readonlyAddress.test.ts", [{
    name:
      "PWA Copy selects a collapsed address before the menu and preserves a partial selection",
    fn() {
      const input = document.createElementNS(
        "http://www.w3.org/1999/xhtml",
        "input",
      );
      assert(input instanceof HTMLInputElement, "expected an HTML URL field");
      input.value = "https://example.invalid/app";
      const menu = () =>
        input.dispatchEvent(
          new MouseEvent("contextmenu", { cancelable: true }),
        );
      const selected = () =>
        input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0);
      const oldFocus = document.activeElement;
      document.documentElement.appendChild(input);
      try {
        let seen = "";
        input.addEventListener("contextmenu", () => {
          seen = selected();
        });
        configurePwaAddress(input);
        configurePwaAddress(input);
        assert(input.readOnly, "address is read-only");
        assertEquals(
          input.getAttribute("aria-readonly"),
          "true",
          "accessible read-only flag",
        );
        // Match the restarted Web App fixture. The menu's later listener
        // must see a full selection created by the product capture handler.
        input.setSelectionRange(0, 0);
        assertEquals(selected(), "", "nothing selected at restart");
        assert(menu(), "right-click can open Copy after restart");
        assertEquals(seen, input.value, "full URL at restarted menu opening");
        input.setSelectionRange(4, 4);
        assert(menu(), "the native menu stays enabled");
        assertEquals(seen, input.value, "full URL before menu handling");
        for (const direction of ["forward", "backward"] as const) {
          input.setSelectionRange(8, 15, direction);
          assert(menu(), "partial Copy stays available");
          assertEquals(seen, "example", "existing selection retained");
          assertEquals(input.selectionStart, 8, "selection start retained");
          assertEquals(input.selectionEnd, 15, "selection end retained");
          assertEquals(input.selectionDirection, direction, "drag direction");
        }
        input.readOnly = false;
        input.setSelectionRange(4, 4);
        menu();
        assertEquals(seen, "", "editable input is untouched");
      } finally {
        input.remove();
        if (oldFocus instanceof HTMLElement) oldFocus.focus();
      }
    },
  }]);
}
