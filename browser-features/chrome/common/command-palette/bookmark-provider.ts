// SPDX-License-Identifier: MPL-2.0

import type { PaletteCommand } from "./types.ts";
import type {
  BookmarkItem,
  BookmarkTreeNode,
  PlacesUtilsModule,
  UrlLike,
} from "./types.ts";
import { fuzzySearch } from "./fuzzy.ts";
import {
  containsJapaneseKana,
  warmJapaneseReadings,
} from "./utils/sudachiReadings.ts";

const BOOKMARK_COMMAND_PREFIX = "__bookmark__";
const BOOKMARK_TREE_CACHE_TTL_MS = 30_000;
const MAX_BOOKMARK_READING_CANDIDATES = 5_000;

interface ChromeWindow extends Window {
  gBrowser?: {
    selectedBrowser?: { contentPrincipal?: unknown };
    loadURI?(uri: nsIURI, options: { triggeringPrincipal?: unknown }): void;
  };
}

function navigateToUrl(win: Window, url: string): void {
  try {
    const { gBrowser } = win as ChromeWindow;
    const principal = gBrowser?.selectedBrowser?.contentPrincipal;
    gBrowser?.loadURI?.(Services.io.newURI(url), {
      triggeringPrincipal: principal,
    });
  } catch (e) {
    console.error("[command-palette] Bookmark navigation failed", e);
  }
}

function toUrlString(url: UrlLike | null): string {
  if (!url) return "";
  if (typeof url === "string") return url;
  if ("href" in url) return url.href;
  if ("spec" in url) return url.spec;
  return String(url);
}

function createBookmarkCommand(title: string, url: string): PaletteCommand {
  return {
    id: `${BOOKMARK_COMMAND_PREFIX}${encodeURIComponent(url)}`,
    label: title || url,
    description: url,
    category: "bookmark-suggestions",
    keywords: [url, title].filter((keyword): keyword is string => !!keyword),
    fn: (win) => navigateToUrl(win, url),
  };
}

function commandsFromBookmarkItems(
  items: readonly BookmarkItem[],
  limit: number,
  typeBookmark: number,
): PaletteCommand[] {
  const seenUrls = new Set<string>();
  const commands: PaletteCommand[] = [];

  for (const item of items) {
    if (item.type !== typeBookmark) continue;
    const urlString = toUrlString(item.url);
    if (!urlString || seenUrls.has(urlString)) continue;
    seenUrls.add(urlString);

    commands.push(createBookmarkCommand(item.title || urlString, urlString));
    if (commands.length >= limit) break;
  }
  return commands;
}

function flattenBookmarkTree(
  node: BookmarkTreeNode,
  commands: PaletteCommand[],
  seenUrls: Set<string>,
): void {
  if (commands.length >= MAX_BOOKMARK_READING_CANDIDATES) return;

  if (node.uri && !seenUrls.has(node.uri)) {
    seenUrls.add(node.uri);
    commands.push(createBookmarkCommand(node.title || node.uri, node.uri));
  }
  for (const child of node.children ?? []) {
    flattenBookmarkTree(child, commands, seenUrls);
    if (commands.length >= MAX_BOOKMARK_READING_CANDIDATES) return;
  }
}

let bookmarkReadingCandidatesCache: {
  createdAt: number;
  commands: PaletteCommand[];
} | null = null;

async function loadBookmarkReadingCandidates(
  PlacesUtils: PlacesUtilsModule["PlacesUtils"],
): Promise<PaletteCommand[]> {
  const now = Date.now();
  if (
    bookmarkReadingCandidatesCache &&
    now - bookmarkReadingCandidatesCache.createdAt < BOOKMARK_TREE_CACHE_TTL_MS
  ) {
    return bookmarkReadingCandidatesCache.commands;
  }
  if (typeof PlacesUtils.promiseBookmarksTree !== "function") return [];

  const tree = await PlacesUtils.promiseBookmarksTree(
    PlacesUtils.bookmarks.rootGuid,
  );
  if (!tree) return [];

  const commands: PaletteCommand[] = [];
  flattenBookmarkTree(tree, commands, new Set<string>());
  bookmarkReadingCandidatesCache = { createdAt: now, commands };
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

export async function searchBookmarks(
  query: string,
  limit: number = 10,
): Promise<PaletteCommand[]> {
  try {
    const { PlacesUtils } = ChromeUtils.importESModule(
      "resource://gre/modules/PlacesUtils.sys.mjs",
    ) as PlacesUtilsModule;

    // An empty query means "list recent bookmarks" (used by the @b command
    // palette mode when only the "@b " prefix is typed). PlacesUtils.bookmarks
    // .search throws on an empty/absent query ("Query object is required"), so
    // fall back to getRecent, which returns the most recent bookmarks capped
    // by the caller's limit.
    const results = query
      ? await PlacesUtils.bookmarks.search(query)
      // getRecent counts folders/separators toward its limit; over-fetch so
      // the TYPE_BOOKMARK filter below still yields `limit` real bookmarks.
      : await PlacesUtils.bookmarks.getRecent(Math.max(limit * 4, limit + 10));

    // Use TYPE_BOOKMARK constant if available, otherwise fall back to value 1
    const TYPE_BOOKMARK = PlacesUtils.bookmarks?.TYPE_BOOKMARK ?? 1;
    const directResults = commandsFromBookmarkItems(
      results,
      limit,
      TYPE_BOOKMARK,
    );

    if (!query.trim() || !containsJapaneseKana(query)) {
      return directResults;
    }

    try {
      // Places cannot look up a kanji bookmark title by its hiragana reading.
      // Scan the bookmark tree locally and let fuzzySearch use Sudachi readings.
      const readingCandidates = await loadBookmarkReadingCandidates(
        PlacesUtils,
      );
      const merged = mergeCommands([...directResults, ...readingCandidates]);
      await warmJapaneseReadings(collectReadingTexts(merged));
      const readingMatches = fuzzySearch(query, readingCandidates, limit);
      return mergeCommands([...directResults, ...readingMatches]).slice(
        0,
        limit,
      );
    } catch (error) {
      console.error(
        "[command-palette] Reading-aware bookmark search failed",
        error,
      );
      return directResults;
    }
  } catch (e) {
    console.error("[command-palette] Bookmark search failed", e);
    return [];
  }
}

export function isBookmarkCommand(id: string): boolean {
  return id.startsWith(BOOKMARK_COMMAND_PREFIX);
}
