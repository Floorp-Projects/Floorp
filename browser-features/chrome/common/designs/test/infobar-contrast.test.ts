// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { assert, runTests } from "../../../test/utils/test_harness.ts";
import { colorsApproxEqual, parseRgbColor } from "./color-helpers.ts";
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
const THEME_TEXT_COLOR = "--lwt-text-color";

const { AddonManager } = ChromeUtils.importESModule(
  "resource://gre/modules/AddonManager.sys.mjs",
) as { AddonManager: InfobarTestAddonManager };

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

/** Nova infobars are transparent and paint over the browser chrome. */
function readInfobarBackground(
  notification: InfobarTestNotification,
): RgbTuple {
  const probe = document.createElement("span");
  probe.style.cssText = "position: absolute; visibility: hidden; color: Canvas";
  probe.style.colorScheme = requiredStyle(notification).colorScheme;
  document.documentElement.append(probe);
  let canvas: RgbTuple | null;
  try {
    const color = requiredStyle(probe).color;
    canvas = parseRgbColor(color);
    assert(canvas, `the infobar's system canvas color is parseable: ${color}`);
  } finally {
    probe.remove();
  }

  const layers: string[] = [];
  for (
    let layer: Element | null = notification;
    layer;
    layer = layer.parentElement
  ) {
    layers.push(requiredStyle(layer).backgroundColor);
  }
  return layers.reverse().reduce(
    (backdrop, layer) => parseRgbColor(layer, backdrop) ?? backdrop,
    canvas,
  );
}

/** Read the infobar colors and compute their contrast ratio. */
function readInfobarContrast(notification: InfobarTestNotification): {
  color: RgbTuple;
  background: RgbTuple;
  ratio: number;
} {
  const style = requiredStyle(notification);
  const background = readInfobarBackground(notification);
  const color = parseRgbColor(style.color, background);
  assert(color, `infobar text color is parseable: ${style.color}`);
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

/** Exercise the fallback regardless of the active design's theme overrides. */
function withFallbackTextColor(check: () => void): void {
  const root = document.documentElement;
  const originalValue = root.style.getPropertyValue(THEME_TEXT_COLOR);
  const originalPriority = root.style.getPropertyPriority(THEME_TEXT_COLOR);
  root.style.setProperty(THEME_TEXT_COLOR, "initial", "important");
  try {
    assert(
      requiredStyle(root).getPropertyValue(THEME_TEXT_COLOR).trim() === "",
      "lightweight theme text color is unset for the fallback check",
    );
    check();
  } finally {
    if (originalValue) {
      root.style.setProperty(THEME_TEXT_COLOR, originalValue, originalPriority);
    } else {
      root.style.removeProperty(THEME_TEXT_COLOR);
    }
  }
}

async function testDarkThemeFallbackContrast(): Promise<void> {
  await withThemeState(async () => {
    await activateTheme(DARK_THEME_ID);
    await withInfobar((notification) => {
      assertReadableInfobar(notification, "compact dark");
      withFallbackTextColor(() => {
        const reading = assertReadableInfobar(
          notification,
          "compact dark fallback",
        );
        assert(
          !colorsApproxEqual(reading.color, [34, 34, 34], 1),
          "compact dark must not fall back to the old #222 text color",
        );
      });
    });
  });
}

async function testLightThemeFallbackContrast(): Promise<void> {
  await withThemeState(async () => {
    await activateTheme(LIGHT_THEME_ID);
    await withInfobar((notification) => {
      assertReadableInfobar(notification, "compact light");
      withFallbackTextColor(() => {
        assertReadableInfobar(notification, "compact light fallback");
      });
    });
  });
}

async function testAlpenglowKeepsThemeTextColor(): Promise<void> {
  await withThemeState(async () => {
    await activateTheme(ALPENGLOW_THEME_ID);
    await withInfobar((notification) => {
      const reading = assertReadableInfobar(notification, "Alpenglow");
      const lwtColor = parseRgbColor(
        requiredStyle(document.documentElement).getPropertyValue(
          THEME_TEXT_COLOR,
        ),
        reading.background,
      );
      assert(lwtColor, "Alpenglow provides --lwt-text-color");
      assert(
        colorsApproxEqual(reading.color, lwtColor, 1),
        `Alpenglow infobar text should keep the lightweight theme color ` +
          `(theme ${lwtColor.join(",")}, infobar ${reading.color.join(",")})`,
      );
    });
  });
}

export async function runAllTests(): Promise<void> {
  await runTests("infobar-contrast", [
    {
      name: "compact dark and its fallback meet normal-text contrast",
      fn: testDarkThemeFallbackContrast,
    },
    {
      name: "compact light and its fallback meet normal-text contrast",
      fn: testLightThemeFallbackContrast,
    },
    {
      name: "Alpenglow keeps the lightweight theme text color",
      fn: testAlpenglowKeepsThemeTextColor,
    },
  ]);
}
