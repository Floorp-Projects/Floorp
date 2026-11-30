// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { assert, runTests } from "../../../test/utils/test_harness.ts";

type RgbTuple = readonly [number, number, number];

type TestAddon = {
  id: string;
  enable(): Promise<void>;
};

type TestAddonManager = {
  getAddonByID(id: string): Promise<TestAddon | null>;
};

type TestNotification = HTMLElement;

type TestNotificationBox = {
  PRIORITY_INFO_HIGH: number;
  appendNotification(
    type: string,
    notification: { label: string; priority: number },
    buttons: null,
    disableClickJackingDelay: boolean,
  ): Promise<TestNotification>;
  removeNotification(item: TestNotification, skipAnimation: boolean): void;
};

const DARK_THEME_ID = "firefox-compact-dark@mozilla.org";
const LIGHT_THEME_ID = "firefox-compact-light@mozilla.org";
const ALPENGLOW_THEME_ID = "firefox-alpenglow@mozilla.org";
const DEFAULT_THEME_ID = "default-theme@mozilla.org";
const NOVA_PREF = "browser.nova.enabled";
const MINIMUM_NORMAL_TEXT_CONTRAST = 4.5;

const { AddonManager } = ChromeUtils.importESModule(
  "resource://gre/modules/AddonManager.sys.mjs",
) as { AddonManager: TestAddonManager };

function parseRgbColor(raw: string): RgbTuple | null {
  const value = raw.trim().toLowerCase();
  if (value === "" || value === "transparent" || value === "rgba(0, 0, 0, 0)") {
    return null;
  }
  const match = value.match(
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/,
  );
  if (!match) return null;
  const alpha = match[4] === undefined ? 1 : parseFloat(match[4]);
  if (alpha <= 0) return null;
  const channels: RgbTuple = [
    Math.round(parseFloat(match[1])),
    Math.round(parseFloat(match[2])),
    Math.round(parseFloat(match[3])),
  ];
  if (alpha >= 1) return channels;
  return [
    Math.round(channels[0] * alpha + 255 * (1 - alpha)),
    Math.round(channels[1] * alpha + 255 * (1 - alpha)),
    Math.round(channels[2] * alpha + 255 * (1 - alpha)),
  ];
}

function relativeLuminance([r, g, b]: RgbTuple): number {
  const channel = (value: number): number => {
    const normalized = value / 255;
    return normalized <= 0.03928
      ? normalized / 12.92
      : Math.pow((normalized + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(foreground: RgbTuple, background: RgbTuple): number {
  const foregroundLuminance = relativeLuminance(foreground);
  const backgroundLuminance = relativeLuminance(background);
  const lighter = Math.max(foregroundLuminance, backgroundLuminance);
  const darker = Math.min(foregroundLuminance, backgroundLuminance);
  return (lighter + 0.05) / (darker + 0.05);
}

function colorsClose(
  actual: RgbTuple,
  expected: RgbTuple,
  tolerance: number,
): boolean {
  return actual.every((channel, index) =>
    Math.abs(channel - expected[index]!) <= tolerance
  );
}

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 250));
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

async function waitFor(
  condition: () => boolean,
  message: string,
): Promise<void> {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt > 5000) {
      throw new Error(message);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
}

async function activateTheme(themeId: string): Promise<void> {
  const addon = await AddonManager.getAddonByID(themeId);
  assert(addon, `theme ${themeId} is available`);
  await addon.enable();
  await waitFor(
    () =>
      document.documentElement.getAttribute("theme-effective-id") === themeId,
    `theme ${themeId} did not become effective`,
  );
  await settle();
}

function notificationBox(): TestNotificationBox {
  return gBrowser.getNotificationBox() as unknown as TestNotificationBox;
}

async function withInfobar(
  check: (notification: TestNotification) => Promise<void>,
): Promise<void> {
  const box = notificationBox();
  const notification = await box.appendNotification(
    "floorp-infobar-contrast-test",
    {
      label: "Infobar contrast regression test",
      priority: box.PRIORITY_INFO_HIGH,
    },
    null,
    true,
  );
  try {
    await settle();
    await check(notification);
  } finally {
    box.removeNotification(notification, true);
    await settle();
  }
}

async function withThemeState(
  check: () => Promise<void>,
): Promise<void> {
  const originalThemeId = document.documentElement.getAttribute(
    "theme-effective-id",
  );
  const hadNovaPref = Services.prefs.prefHasUserValue(NOVA_PREF);
  const originalNovaPref = Services.prefs.getBoolPref(NOVA_PREF, false);
  try {
    Services.prefs.setBoolPref(NOVA_PREF, false);
    await settle();
    await check();
  } finally {
    if (hadNovaPref) Services.prefs.setBoolPref(NOVA_PREF, originalNovaPref);
    else Services.prefs.clearUserPref(NOVA_PREF);
    const restoreThemeId = originalThemeId || DEFAULT_THEME_ID;
    try {
      await activateTheme(restoreThemeId);
    } catch (error) {
      console.error("[infobar-contrast] failed to restore theme", error);
    }
    await settle();
  }
}

function readInfobarContrast(notification: TestNotification): {
  color: RgbTuple;
  background: RgbTuple;
  ratio: number;
} {
  const style = getComputedStyle(notification);
  const color = parseRgbColor(style.color);
  const background = parseRgbColor(style.backgroundColor);
  assert(color, `infobar text color is parseable: ${style.color}`);
  assert(
    background,
    `infobar background color is parseable: ${style.backgroundColor}`,
  );
  return {
    color,
    background,
    ratio: contrastRatio(color, background),
  };
}

function assertReadableInfobar(
  notification: TestNotification,
  label: string,
): { color: RgbTuple; background: RgbTuple; ratio: number } {
  const reading = readInfobarContrast(notification);
  assert(
    reading.ratio >= MINIMUM_NORMAL_TEXT_CONTRAST,
    `${label}: infobar contrast ${
      reading.ratio.toFixed(2)
    }:1 is below ${MINIMUM_NORMAL_TEXT_CONTRAST}:1 ` +
      `(color ${reading.color.join(",")}, background ${
        reading.background.join(",")
      })`,
  );
  return reading;
}

async function testDarkThemeFallbackContrast(): Promise<void> {
  await withThemeState(async () => {
    await activateTheme(DARK_THEME_ID);
    await withInfobar(async (notification) => {
      assert(
        getComputedStyle(document.documentElement).getPropertyValue(
          "--lwt-text-color",
        ).trim() === "",
        "compact dark does not provide --lwt-text-color, so the fallback is exercised",
      );
      const reading = assertReadableInfobar(notification, "compact dark");
      assert(
        !colorsClose(reading.color, [34, 34, 34], 1),
        "compact dark must not fall back to the old #222 text color",
      );
    });
  });
}

async function testLightThemeFallbackContrast(): Promise<void> {
  await withThemeState(async () => {
    await activateTheme(LIGHT_THEME_ID);
    await withInfobar(async (notification) => {
      assert(
        getComputedStyle(document.documentElement).getPropertyValue(
          "--lwt-text-color",
        ).trim() === "",
        "compact light does not provide --lwt-text-color, so the fallback is exercised",
      );
      assertReadableInfobar(notification, "compact light");
    });
  });
}

async function testAlpenglowKeepsThemeTextColor(): Promise<void> {
  await withThemeState(async () => {
    await activateTheme(ALPENGLOW_THEME_ID);
    await withInfobar(async (notification) => {
      const lwtColor = parseRgbColor(
        getComputedStyle(document.documentElement).getPropertyValue(
          "--lwt-text-color",
        ),
      );
      assert(lwtColor, "Alpenglow provides --lwt-text-color");
      const reading = assertReadableInfobar(notification, "Alpenglow");
      assert(
        colorsClose(reading.color, lwtColor, 1),
        `Alpenglow infobar text should keep the lightweight theme color ` +
          `(theme ${lwtColor.join(",")}, infobar ${reading.color.join(",")})`,
      );
    });
  });
}

export async function runAllTests(): Promise<void> {
  await runTests("infobar-contrast", [
    {
      name: "compact dark fallback meets normal-text contrast",
      fn: testDarkThemeFallbackContrast,
    },
    {
      name: "compact light fallback meets normal-text contrast",
      fn: testLightThemeFallbackContrast,
    },
    {
      name: "Alpenglow keeps the lightweight theme text color",
      fn: testAlpenglowKeepsThemeTextColor,
    },
  ]);
}
