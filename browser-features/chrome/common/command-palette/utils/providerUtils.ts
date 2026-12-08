// SPDX-License-Identifier: MPL-2.0

import type { ChromeWindow, PaletteCommand } from "../types.ts";

export function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))];
}

export function collectReadingTexts(
  commands: readonly PaletteCommand[],
): string[] {
  const texts: string[] = [];
  for (const command of commands) {
    texts.push(command.label, command.description, ...command.keywords);
  }
  return texts;
}

export function navigateToUrl(win: Window, url: string): void {
  try {
    const { gBrowser } = win as ChromeWindow;
    const principal = gBrowser?.selectedBrowser?.contentPrincipal;
    gBrowser?.loadURI?.(Services.io.newURI(url), {
      triggeringPrincipal: principal,
    });
  } catch (error) {
    console.error("[command-palette] Navigation failed", error);
  }
}
