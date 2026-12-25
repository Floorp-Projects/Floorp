// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { isValidSsbId, isValidUserContextId } from "./pwaManagerValidation.ts";
import {
  assertEquals,
  runTests,
  type TestCase,
} from "../../chrome/test/utils/test_harness.ts";

const tests: TestCase[] = [
  {
    name: "SSB container validation accepts valid ids and user context ids",
    fn() {
      assertEquals(isValidSsbId("ssb-id"), true, "string app id is valid");
      assertEquals(isValidUserContextId(0), true, "default context is valid");
      assertEquals(isValidUserContextId(7), true, "container id is valid");
    },
  },
  {
    name: "SSB container validation rejects malformed user context ids",
    fn() {
      for (
        const userContextId of [
          Number.NaN,
          1.5,
          -1,
          Number.MAX_SAFE_INTEGER + 1,
          "1",
        ]
      ) {
        assertEquals(
          isValidUserContextId(userContextId),
          false,
          `userContextId ${String(userContextId)} must be rejected`,
        );
      }
    },
  },
  {
    name: "SSB container validation rejects malformed app ids",
    fn() {
      for (const id of [undefined, null, 1, {}]) {
        assertEquals(
          isValidSsbId(id),
          false,
          "non-string app ids must be rejected",
        );
      }
    },
  },
];

export async function runAllTests(): Promise<void> {
  await runTests("pwaManagerValidation.test.ts", tests);
}
