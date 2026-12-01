// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { assert, runTests } from "../../../test/utils/test_harness.ts";
import type {
  InfobarTestAddonManager,
  InfobarTestBrowser,
  InfobarTestNotification,
  InfobarTestNotificationBox,
  RgbTuple,
} from "./types.ts";

const DARK_THEME_ID = "firefox-compact-dark@mozilla.org";
const LIGHT_THEME_ID = "firefox-compact-light@mozilla.org";
const ALPENGLOW_THEME_ID = "firefox-alpenglow@mozilla.org";
const DEFAULT_THEME_ID = "default-theme@mozilla.org";
const MINIMUM_NORMAL_TEXT_CONTRAST = 4.5;

const { AddonManager } = ChromeUtils.importESModule(
  "resource://gre/modules/AddonManager.sys.mjs",
) as { AddonManager: InfobarTestAddonManager };

/** Parse Gecko's computed rgb/rgba color into opaque RGB channels. */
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

/** Calculate the WCAG relative luminance of an RGB color. */
function relativeLuminance([r, g, b]: RgbTuple): number {
  const channel = (value: number): number => {
    const normalized = value / 255;
    return normalized <= 0.03928
      ? normalized / 12.92
      : Math.pow((normalized + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** Calculate the WCAG contrast ratio between foreground and background. */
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

/** Wait for theme and style changes to reach the painted frame. */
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

/** Enable a bundled theme and wait until Gecko reports it as effective. */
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

/** Return the selected tab notification box with its test-specific API type. */
function notificationBox(): InfobarTestNotificationBox {
  return (gBrowser as InfobarTestBrowser).getNotificationBox();
}

/** Return a non-null computed style or fail the test. */
function requiredStyle(element: Element): CSSStyleDeclaration {
  const style = getComputedStyle(element);
  assert(style, "element has computed style");
  return style;
}

/** Append a temporary infobar for the callback and always remove it. */
async function withInfobar(
  check: (notification: InfobarTestNotification) => void | Promise<void>,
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

/** Run a theme-dependent check and restore the originally effective theme. */
async function withThemeState(
  check: () => Promise<void>,
): Promise<void> {
  const forcedColors = typeof window.matchMedia === "function"
    ? window.matchMedia("(forced-colors: active)")
    : null;
  if (forcedColors?.matches) return;
  const originalThemeId = document.documentElement.getAttribute(
    "theme-effective-id",
  );
  try {
    await check();
  } finally {
    const restoreThemeId = originalThemeId || DEFAULT_THEME_ID;
    try {
      await activateTheme(restoreThemeId);
    } catch (error) {
      console.error("[infobar-contrast] failed to restore theme", error);
    }
    await settle();
  }
}

/** Read the infobar colors and compute their contrast ratio. */
function readInfobarContrast(notification: InfobarTestNotification): {
  color: RgbTuple;
  background: RgbTuple;
  ratio: number;
} {
  const style = requiredStyle(notification);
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

/** Assert that an infobar satisfies normal-text contrast. */
function assertReadableInfobar(
  notification: InfobarTestNotification,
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
    await withInfobar((notification) => {
      assert(
        requiredStyle(document.documentElement).getPropertyValue(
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
    await withInfobar((notification) => {
      assert(
        requiredStyle(document.documentElement).getPropertyValue(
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
    await withInfobar((notification) => {
      const lwtColor = parseRgbColor(
        requiredStyle(document.documentElement).getPropertyValue(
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
