// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../../chrome/test/utils/test_harness.ts";

const { I18nUtils } = ChromeUtils.importESModule(
  "resource://noraneko/modules/i18n/I18n-Utils.sys.mjs",
) as unknown as typeof import("../I18n-Utils.sys.mts");

export async function runAllTests(): Promise<void> {
  await runTests("TranslationProviderLifetime.test.mts", [
    {
      name: "closing a provider restores the latest live registration",
      fn() {
        const previous = I18nUtils.getTranslationProvider();
        const removeOldest = I18nUtils.registerTranslationProvider({
          t: () => "oldest",
        });
        const removeFirst = I18nUtils.registerTranslationProvider({
          t: () => "first",
        });
        const removeSecond = I18nUtils.registerTranslationProvider({
          t: () => "second",
        });
        try {
          assert(
            typeof removeSecond === "function",
            "registration provides a disposer",
          );
          removeOldest();
          assertEquals(
            I18nUtils.getTranslationProvider()?.t?.("key"),
            "second",
            "closing an older window leaves the active provider intact",
          );
          removeSecond();
          removeSecond();
          assertEquals(
            I18nUtils.getTranslationProvider()?.t?.("key"),
            "first",
            "closing the newest window restores the previous provider",
          );
          removeFirst();
          assertEquals(
            I18nUtils.getTranslationProvider(),
            previous,
            "all test registrations are removed",
          );
        } finally {
          removeSecond?.();
          removeFirst?.();
          removeOldest?.();
        }
      },
    },
    {
      name: "a provider removed before readiness does not notify observers",
      async fn() {
        const topic = "noraneko-i18n-initialized";
        let notifications = 0;
        const observe = () => notifications++;
        const readiness = Promise.withResolvers<void>();
        const remove = I18nUtils.registerTranslationProvider({
          isInitializedPromise: readiness.promise,
        });
        Services.obs.addObserver(observe, topic);
        try {
          assert(
            typeof remove === "function",
            "registration provides a disposer",
          );
          remove();
          readiness.resolve();
          await readiness.promise;
          assertEquals(
            notifications,
            0,
            "disposed providers cannot notify observers",
          );

          const live = Promise.withResolvers<void>();
          const removeLive = I18nUtils.registerTranslationProvider({
            isInitializedPromise: live.promise,
          });
          try {
            live.resolve();
            await live.promise;
            assertEquals(
              notifications,
              1,
              "live providers still notify observers",
            );
          } finally {
            removeLive();
          }
        } finally {
          Services.obs.removeObserver(observe, topic);
          remove?.();
        }
      },
    },
  ]);
}
