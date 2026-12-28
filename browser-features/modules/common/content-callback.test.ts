// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { callContentCallback } from "./content-callback.ts";
import {
  assert,
  assertEquals,
  assertThrows,
  runTests,
  type TestCase,
} from "../../chrome/test/utils/test_harness.ts";

function liveWindow(): { closed: boolean } {
  return { closed: false };
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "delivers to a live content window",
      fn: () => {
        const calls: Array<[string, number]> = [];
        callContentCallback(
          liveWindow(),
          (name: string, count: number) => calls.push([name, count]),
          "fr",
          2,
        );
        assertEquals(calls.length, 1, "callback is invoked once");
        assertEquals(calls[0][0], "fr", "first argument is passed through");
        assertEquals(calls[0][1], 2, "second argument is passed through");
      },
    },
    {
      name: "skips unavailable and closed content windows",
      fn: () => {
        for (
          const contentWindow of [
            null,
            undefined,
            { closed: true },
          ] as unknown[]
        ) {
          let calls = 0;
          callContentCallback(contentWindow, () => calls++);
          assertEquals(
            calls,
            0,
            "callback is not invoked for a dead or missing window",
          );
        }
      },
    },
    {
      name: "swallows teardown NotSupportedError",
      fn: () => {
        // Gecko throws this when the content global loses script execution
        // between the alive check and the call.
        callContentCallback(liveWindow(), () => {
          throw new DOMException(
            "Refusing to execute function from global in which script is disabled.",
            "NotSupportedError",
          );
        });
        callContentCallback(liveWindow(), () => {
          throw {
            message:
              "Refusing to execute function from global in which script is disabled.",
          };
        });
      },
    },
    {
      name: "rethrows unexpected callback errors",
      fn: () => {
        const error = assertThrows(
          () =>
            callContentCallback(liveWindow(), () => {
              throw new Error("listener exploded");
            }),
          "unexpected callback error must reach the caller",
        );
        assert(
          error instanceof Error && error.message === "listener exploded",
          "the original callback error is preserved",
        );
      },
    },
    {
      name: "rethrows an unrelated NotSupportedError from a live page",
      fn: () => {
        // Only the teardown refusal message is expected; a live page can
        // throw NotSupportedError for its own failing DOM operation and that
        // failure must stay visible instead of looking like a dead document.
        const original = new DOMException(
          "unsupported operation",
          "NotSupportedError",
        );
        let caught: unknown = null;
        try {
          callContentCallback(liveWindow(), () => {
            throw original;
          });
        } catch (error) {
          caught = error;
        }
        assert(
          caught === original,
          "an unrelated NotSupportedError is rethrown unchanged",
        );
        assertEquals(
          (caught as DOMException).name,
          "NotSupportedError",
          "the original exception name is preserved",
        );
        assertEquals(
          (caught as DOMException).message,
          "unsupported operation",
          "the original exception message is preserved",
        );
      },
    },
  ];

  await runTests("content-callback.test.ts", tests);
}
