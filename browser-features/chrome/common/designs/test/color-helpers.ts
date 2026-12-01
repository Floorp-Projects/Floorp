// SPDX-License-Identifier: MPL-2.0

import type { RgbTuple } from "./types.ts";

/**
 * Parse a CSS color string into an `[r, g, b]` tuple. Supports `rgb(...)`,
 * `rgba(...)` (alpha composited over an opaque white background), and
 * `#rgb` / `#rrggbb` hex, and Gecko's computed `color(srgb ...)`.
 * Returns `null` for transparent / unparseable.
 */
export function parseRgbColor(raw: string): RgbTuple | null {
  const value = raw.trim().toLowerCase();
  if (value === "" || value === "transparent" || value === "rgba(0, 0, 0, 0)") {
    return null;
  }

  // #rrggbb or #rgb
  const hexMatch = value.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/);
  if (hexMatch) {
    const digits = hexMatch[1];
    let r: number, g: number, b: number;
    if (digits.length === 3) {
      r = parseInt(digits[0] + digits[0], 16);
      g = parseInt(digits[1] + digits[1], 16);
      b = parseInt(digits[2] + digits[2], 16);
    } else {
      r = parseInt(digits.slice(0, 2), 16);
      g = parseInt(digits.slice(2, 4), 16);
      b = parseInt(digits.slice(4, 6), 16);
    }
    return [r, g, b];
  }

  // rgb(r, g, b) / rgba(r, g, b, a) — also tolerate space-separated form
  const rgbMatch = value.match(
    /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*(?:[,/]\s*([\d.]+)\s*)?\)$/,
  );
  if (rgbMatch) {
    const r = Math.round(parseFloat(rgbMatch[1]));
    const g = Math.round(parseFloat(rgbMatch[2]));
    const b = Math.round(parseFloat(rgbMatch[3]));
    const a = rgbMatch[4] !== undefined ? parseFloat(rgbMatch[4]) : 1;
    if (a <= 0) return null;
    if (a >= 1) return [r, g, b];
    // Composite over opaque white to get a comparable opaque color.
    return [
      Math.round(r * a + 255 * (1 - a)),
      Math.round(g * a + 255 * (1 - a)),
      Math.round(b * a + 255 * (1 - a)),
    ];
  }

  // Gecko can serialize computed colors as color(srgb r g b).
  // Components are unit-interval numbers, unlike rgb()'s 0..255 channels.
  const srgbMatch = value.match(
    /^color\(\s*srgb\s+([+-]?[\d.]+)\s+([+-]?[\d.]+)\s+([+-]?[\d.]+)(?:\s*\/\s*([\d.]+))?\s*\)$/,
  );
  if (srgbMatch) {
    const channel = (index: number) =>
      Math.round(Math.min(1, Math.max(0, parseFloat(srgbMatch[index]))) * 255);
    const a = srgbMatch[4] === undefined ? 1 : parseFloat(srgbMatch[4]);
    if (a <= 0) return null;
    const r = channel(1), g = channel(2), b = channel(3);
    if (a >= 1) return [r, g, b];
    return [
      Math.round(r * a + 255 * (1 - a)),
      Math.round(g * a + 255 * (1 - a)),
      Math.round(b * a + 255 * (1 - a)),
    ];
  }

  return null;
}

/** True when each channel of `a` and `b` is within `tolerance`. */
export function colorsApproxEqual(
  a: RgbTuple,
  b: RgbTuple,
  tolerance: number,
): boolean {
  return (
    Math.abs(a[0] - b[0]) <= tolerance &&
    Math.abs(a[1] - b[1]) <= tolerance &&
    Math.abs(a[2] - b[2]) <= tolerance
  );
}
