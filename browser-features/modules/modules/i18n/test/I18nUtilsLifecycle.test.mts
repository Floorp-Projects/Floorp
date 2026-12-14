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
    registerTranslationProvider(provider: object): void;
    unregisterTranslationProvider(provider: object): void;
    getTranslationProvider(): object | null;
  };
};

function testUnregisterOnlyRemovesMatchingProvider(): void {
  const originalProvider = I18nUtils.getTranslationProvider();
  const firstProvider = { name: "first" };
  const secondProvider = { name: "second" };

  try {
    if (originalProvider) {
      I18nUtils.unregisterTranslationProvider(originalProvider);
    }

    I18nUtils.registerTranslationProvider(firstProvider);
    I18nUtils.registerTranslationProvider(secondProvider);
    I18nUtils.unregisterTranslationProvider(firstProvider);
    assertEquals(
      I18nUtils.getTranslationProvider(),
      secondProvider,
      "closing an older window must not remove a newer window's provider",
    );

    I18nUtils.unregisterTranslationProvider(secondProvider);
    assertEquals(
      I18nUtils.getTranslationProvider(),
      null,
      "matching provider is removed",
    );

    I18nUtils.registerTranslationProvider(firstProvider);
    I18nUtils.registerTranslationProvider(secondProvider);
    I18nUtils.unregisterTranslationProvider(secondProvider);
    assertEquals(
      I18nUtils.getTranslationProvider(),
      firstProvider,
      "closing the newest window falls back to the previous live provider",
    );
    I18nUtils.unregisterTranslationProvider(firstProvider);
  } finally {
    I18nUtils.unregisterTranslationProvider(firstProvider);
    I18nUtils.unregisterTranslationProvider(secondProvider);
    if (originalProvider) {
      I18nUtils.registerTranslationProvider(originalProvider);
    }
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
