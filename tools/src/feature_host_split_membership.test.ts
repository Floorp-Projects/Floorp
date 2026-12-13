// SPDX-License-Identifier: MPL-2.0

import { assertEquals } from "@std/assert";
import { sameTabWorkspace } from "../../browser-features/chrome/utils/tab-workspace.ts";

Deno.test("split restoration compares existing memberships without assigning or repairing them", () => {
  const a = "11111111-1111-4111-8111-111111111111";
  const b = "22222222-2222-4222-8222-222222222222";
  for (
    const [left, right, allowed] of [
      [null, null, true],
      [a, a, true],
      [a, "{" + a + "}", true],
      [a, b, false],
      [a, null, false],
      ["{" + a, a, false],
      ["{" + a + "}", b, false],
    ] as const
  ) {
    assertEquals(sameTabWorkspace(left, right), allowed);
    assertEquals(sameTabWorkspace(right, left), allowed);
  }
});
