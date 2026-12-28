// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { NRI18nChild } from "../NRI18nChild.sys.mts";
import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../../chrome/test/utils/test_harness.ts";

type LocaleMessage = {
  name: string;
  data: string;
};

function makeChild(contentWindow: unknown): NRI18nChild {
  const child = Object.create(NRI18nChild.prototype) as NRI18nChild;
  // The native contentWindow getter has no window slotted on a prototype-only
  // actor; give the synthetic child its own value for the helper to check.
  Object.defineProperty(child, "contentWindow", {
    value: contentWindow,
    configurable: true,
  });
  child._localeListeners = new Set();
  return child;
}

function deliverLocale(child: NRI18nChild, locale: string): void {
  child.receiveMessage(
    { name: "I18n:LocaleChanged", data: locale } as unknown as Parameters<
      NRI18nChild["receiveMessage"]
    >[0],
  );
}

function captureConsoleError(run: () => void): unknown[][] {
  const original = console.error;
  const calls: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    calls.push(args);
  };
  try {
    run();
  } finally {
    console.error = original;
  }
  return calls;
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "logs listener failures and keeps notifying later listeners",
      fn: () => {
        const child = makeChild({ closed: false });
        const laterLocales: string[] = [];
        child._localeListeners.add(() => {
          throw new Error("listener exploded");
        });
        child._localeListeners.add((locale: string) => {
          laterLocales.push(locale);
        });

        const logged = captureConsoleError(() => deliverLocale(child, "fr"));

        assertEquals(logged.length, 1, "throwing listener is logged once");
        assert(
          logged[0].some((value) =>
            value instanceof Error && value.message === "listener exploded"
          ),
          "the original listener error reaches the log",
        );
        assertEquals(
          JSON.stringify(laterLocales),
          JSON.stringify(["fr"]),
          "later listeners still receive the locale",
        );
      },
    },
    {
      name: "silently drops teardown NotSupportedError from listeners",
      fn: () => {
        const child = makeChild({ closed: false });
        const laterLocales: string[] = [];
        child._localeListeners.add(() => {
          // The race between the alive check and the call happens before the
          // caller's try/catch would ever see it; teardown errors stay quiet.
          throw new DOMException(
            "Refusing to execute function from global in which script is disabled.",
            "NotSupportedError",
          );
        });
        child._localeListeners.add((locale: string) => {
          laterLocales.push(locale);
        });

        const logged = captureConsoleError(() => deliverLocale(child, "de"));

        assertEquals(logged.length, 0, "expected teardown failure is silent");
        assertEquals(
          JSON.stringify(laterLocales),
          JSON.stringify(["de"]),
          "subsequent listeners still receive the locale",
        );
      },
    },
    {
      name: "skips listeners for a closed content window",
      fn: () => {
        const child = makeChild({ closed: true });
        let calls = 0;
        child._localeListeners.add(() => calls++);

        const logged = captureConsoleError(() => deliverLocale(child, "ja"));

        assertEquals(calls, 0, "closed page receives no locale callback");
        assertEquals(logged.length, 0, "closed page teardown is silent");
      },
    },
  ];

  await runTests("NRI18nLocaleListener.test.mts", tests);
}
