// SPDX-License-Identifier: MPL-2.0

import type { PaletteCommand } from "./types.ts";
import type { ChromeWindow, PlacesUtilsModule } from "./types.ts";
import { fuzzySearch } from "./fuzzy.ts";
import {
  containsJapaneseKana,
  warmJapaneseReadings,
} from "./utils/sudachiReadings.ts";

const HISTORY_COMMAND_PREFIX = "__history__";
const HISTORY_READING_CANDIDATE_LIMIT = 500;

function navigateToUrl(win: Window, url: string): void {
  try {
    const { gBrowser } = win as ChromeWindow;
    const principal = gBrowser?.selectedBrowser?.contentPrincipal;
    gBrowser?.loadURI?.(Services.io.newURI(url), {
      triggeringPrincipal: principal,
    });
  } catch (e) {
    console.error("[command-palette] History navigation failed", e);
  }
}

function executeHistoryQuery(
  query: string,
  limit: number,
  fullRange: boolean,
): PaletteCommand[] {
  const { PlacesUtils } = ChromeUtils.importESModule(
    "resource://gre/modules/PlacesUtils.sys.mjs",
  ) as PlacesUtilsModule;

  const historyQuery = PlacesUtils.history.getNewQuery();
  historyQuery.searchTerms = query;
  historyQuery.beginTime = fullRange
    ? 0
    : (Date.now() - 7 * 24 * 60 * 60 * 1000) * 1000;
  historyQuery.endTime = Date.now() * 1000;

  const options = PlacesUtils.history.getNewQueryOptions();
  options.sortingMode = Ci.nsINavHistoryQueryOptions.SORT_BY_DATE_DESCENDING ??
    1;
  options.maxResults = limit;

  const result = PlacesUtils.history.executeQuery(historyQuery, options);
  const root = result.root;

  const commands: PaletteCommand[] = [];
  root.containerOpen = true;
  try {
    for (let i = 0; i < root.childCount; i++) {
      const node = root.getChild(i);
      const title = node.title || node.uri;
      commands.push({
        id: `${HISTORY_COMMAND_PREFIX}${encodeURIComponent(node.uri)}`,
        label: title,
        description: node.uri,
        category: "history-suggestions",
        keywords: [node.uri, node.title].filter((k): k is string => !!k),
        fn: (win) => navigateToUrl(win, node.uri),
      });
    }
  } finally {
    root.containerOpen = false;
  }
  return commands;
}

function mergeCommands(commands: readonly PaletteCommand[]): PaletteCommand[] {
  const merged = new Map<string, PaletteCommand>();
  for (const command of commands) {
    if (!merged.has(command.id)) merged.set(command.id, command);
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

export async function searchHistory(
  query: string,
  limit: number = 10,
): Promise<PaletteCommand[]> {
  try {
    const directResults = executeHistoryQuery(query, limit, false);
    if (!query.trim() || !containsJapaneseKana(query)) {
      return directResults;
    }

    // Places cannot look up a kanji title by its hiragana reading. For kana
    // queries, scan a bounded recent-history candidate set locally after Sudachi
    // has produced reading variants for those titles.
    const readingCandidates = executeHistoryQuery(
      "",
      Math.max(HISTORY_READING_CANDIDATE_LIMIT, limit * 10),
      true,
    );
    const merged = mergeCommands([...directResults, ...readingCandidates]);
    await warmJapaneseReadings(collectReadingTexts(merged));
    const readingMatches = fuzzySearch(query, readingCandidates, limit);
    return mergeCommands([...directResults, ...readingMatches]).slice(0, limit);
  } catch (e) {
    console.error("[command-palette] History search failed", e);
    return [];
  }
}

export function isHistoryCommand(id: string): boolean {
  return id.startsWith(HISTORY_COMMAND_PREFIX);
}
