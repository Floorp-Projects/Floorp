// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assertEquals,
  runTests,
} from "../../../../chrome/test/utils/test_harness.ts";

const { I18nUtils } = ChromeUtils.importESModule(
  "resource://noraneko/modules/i18n/I18n-Utils.sys.mjs",
) as {
  I18nUtils: {
    registerTranslationProvider(provider: object): () => void;
    getTranslationProvider(): object | null;
  };
};

function testUnregisterOnlyRemovesMatchingProvider(): void {
  const originalProvider = I18nUtils.getTranslationProvider();
  const firstProvider = { name: "first" };
  const secondProvider = { name: "second" };
  const unregisterFirst = I18nUtils.registerTranslationProvider(firstProvider);
  const unregisterSecond = I18nUtils.registerTranslationProvider(
    secondProvider,
  );

  try {
    unregisterFirst();
    assertEquals(
      I18nUtils.getTranslationProvider(),
      secondProvider,
      "closing an older window must not remove a newer window's provider",
    );

    unregisterSecond();
    assertEquals(
      I18nUtils.getTranslationProvider(),
      originalProvider,
      "removing both providers restores the previous provider",
    );

    const reRegisterFirst = I18nUtils.registerTranslationProvider(
      firstProvider,
    );
    const reRegisterSecond = I18nUtils.registerTranslationProvider(
      secondProvider,
    );
    reRegisterSecond();
    assertEquals(
      I18nUtils.getTranslationProvider(),
      firstProvider,
      "closing the newest window falls back to the previous live provider",
    );
    reRegisterFirst();
    assertEquals(
      I18nUtils.getTranslationProvider(),
      originalProvider,
      "removing the re-registered providers restores the previous provider",
    );
  } finally {
    unregisterFirst();
    unregisterSecond();
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("I18nUtilsLifecycle.test.mts", [
    {
      name:
        "translation provider unregister only removes the matching provider",
      fn: testUnregisterOnlyRemovesMatchingProvider,
    },
  ]);
}
