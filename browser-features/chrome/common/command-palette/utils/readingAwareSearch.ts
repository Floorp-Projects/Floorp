// SPDX-License-Identifier: MPL-2.0

import { fuzzyScore } from "../fuzzy.ts";
import type { PaletteCommand } from "../types.ts";
import { warmJapaneseReadings } from "./sudachiReadings.ts";

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))];
}

function mergeCommands(commands: readonly PaletteCommand[]): PaletteCommand[] {
  const merged = new Map<string, PaletteCommand>();
  for (const command of commands) {
    const existing = merged.get(command.id);
    if (!existing) {
      merged.set(command.id, { ...command, keywords: [...command.keywords] });
      continue;
    }
    merged.set(command.id, {
      ...existing,
      keywords: uniqueStrings([...existing.keywords, ...command.keywords]),
    });
  }
  return [...merged.values()];
}

function collectReadingTexts(commands: readonly PaletteCommand[]): string[] {
  const texts: string[] = [];
  for (const command of commands) {
    texts.push(command.label, command.description, ...command.keywords);
  }
  return texts;
}

/**
 * Ranks reading-aware Places candidates without dropping direct Places hits.
 * Direct hits whose encoded URL/title cannot be scored locally receive the
 * lowest positive score, so they remain present but do not crowd out stronger
 * reading matches.
 */
export async function searchReadingAwareCommands(
  query: string,
  directResults: readonly PaletteCommand[],
  readingCandidates: readonly PaletteCommand[],
  limit: number,
): Promise<PaletteCommand[]> {
  const merged = mergeCommands([...directResults, ...readingCandidates]);
  await warmJapaneseReadings(collectReadingTexts(merged));

  const directIds = new Set(directResults.map((command) => command.id));
  const scored: Array<{ command: PaletteCommand; score: number }> = [];
  for (const command of merged) {
    const score = fuzzyScore(query, command);
    if (score > 0) {
      scored.push({ command, score });
    } else if (directIds.has(command.id)) {
      scored.push({ command, score: 1 });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(({ command }) => command);
}
