// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../../chrome/test/utils/test_harness.ts";

const { I18nUtils } = ChromeUtils.importESModule(
  "resource://noraneko/modules/i18n/I18n-Utils.sys.mjs",
);
const topic = "noraneko-i18n-initialized";

export async function runAllTests(): Promise<void> {
  await runTests("TranslationLifetime.test.mts", [
    {
      name: "providers follow live owners even when windows close out of order",
      fn() {
        const original = I18nUtils.getTranslationProvider();
        const older = new AbortController();
        const newer = new AbortController();
        const first = { t: () => "older" };
        const second = { t: () => "newer" };
        try {
          I18nUtils.registerTranslationProvider(first, older.signal);
          assert(
            I18nUtils.getTranslationProvider() === first,
            "first registered",
          );
          I18nUtils.registerTranslationProvider(second, newer.signal);
          older.abort();
          assert(
            I18nUtils.getTranslationProvider() === second,
            "newer still active",
          );
          I18nUtils.registerTranslationProvider(first, older.signal);
          assert(
            I18nUtils.getTranslationProvider() === second,
            "closed owner cannot register again",
          );
        } finally {
          older.abort();
          newer.abort();
        }
        assert(
          I18nUtils.getTranslationProvider() === original,
          "return to the last live provider",
        );
      },
    },
    {
      name:
        "deferred provider readiness cannot notify after replacement or unload",
      async fn() {
        const original = I18nUtils.getTranslationProvider();
        const owner = new AbortController();
        const late = Promise.withResolvers<void>();
        const pending = Promise.withResolvers<void>();
        const active = Promise.withResolvers<void>();
        let count = 0;
        const notified = () => {
          count++;
        };
        Services.obs.addObserver(notified, topic);
        try {
          for (const init of [late, active]) {
            I18nUtils.registerTranslationProvider({
              isInitializedPromise: init.promise,
            }, owner.signal);
          }
          late.resolve();
          await late.promise;
          assertEquals(count, 0, "superseded provider");
          active.resolve();
          await active.promise;
          assertEquals(count, 1, "active provider");
          I18nUtils.registerTranslationProvider({
            isInitializedPromise: pending.promise,
          }, owner.signal);
          owner.abort();
          pending.resolve();
          await pending.promise;
          assertEquals(count, 1, "disposed provider");
          assert(
            I18nUtils.getTranslationProvider() === original,
            "no stale provider left from reinitialization",
          );
        } finally {
          Services.obs.removeObserver(notified, topic);
          owner.abort();
        }
      },
    },
  ]);
}
