// SPDX-License-Identifier: MPL-2.0

import { isCJKLocale, segmentJapaneseText } from "./utils/budouxSegmenter.ts";
import { getJapaneseSearchVariants } from "./utils/sudachiReadings.ts";

export interface FuzzyTarget {
  id: string;
  label: string;
  description: string;
  category: string;
  keywords: string[];
}

export interface ScoredResult<T extends FuzzyTarget> {
  item: T;
  score: number;
}

function scoreTextVariants(
  queryVariants: readonly string[],
  textVariants: readonly string[],
): number {
  let best = 0;
  for (const q of queryVariants) {
    if (!q) continue;
    for (const text of textVariants) {
      if (!text) continue;
      if (text.startsWith(q)) {
        best = Math.max(best, 100 + q.length);
        continue;
      }

      const words = text.split(/\s+/);
      if (words.some((word) => word.startsWith(q))) {
        best = Math.max(best, 80 + q.length);
        continue;
      }

      if (text.includes(q)) {
        best = Math.max(best, 60 + q.length);
      }
    }
  }
  return best;
}

function scoreSubsequenceVariants(
  queryVariants: readonly string[],
  textVariants: readonly string[],
): number {
  let best = 0;
  for (const q of queryVariants) {
    if (!q) continue;
    for (const text of textVariants) {
      let score = 0;
      let qi = 0;
      for (let i = 0; i < text.length && qi < q.length; i++) {
        if (text[i] === q[qi]) {
          score += 1;
          qi++;
        }
      }
      if (qi === q.length) {
        best = Math.max(best, score);
      }
    }
  }
  return best;
}

function scoreKeywordVariants(
  queryVariants: readonly string[],
  keywords: readonly string[],
): number {
  let best = 0;
  for (const q of queryVariants) {
    if (!q) continue;
    const matches = keywords.some((keyword) =>
      getJapaneseSearchVariants(keyword).some((variant) => variant.includes(q))
    );
    if (matches) best = Math.max(best, 50 + q.length);
  }
  return best;
}

function scoreDescriptionVariants(
  queryVariants: readonly string[],
  descriptionVariants: readonly string[],
): number {
  let best = 0;
  for (const q of queryVariants) {
    if (!q) continue;
    if (descriptionVariants.some((variant) => variant.includes(q))) {
      best = Math.max(best, 30 + q.length);
    }
  }
  return best;
}

function singleWordScore(query: string, target: FuzzyTarget): number {
  const queryVariants = getJapaneseSearchVariants(query);
  const labelScore = scoreTextVariants(
    queryVariants,
    getJapaneseSearchVariants(target.label),
  );
  if (labelScore > 0) return labelScore;

  const keywordScore = scoreKeywordVariants(queryVariants, target.keywords);
  if (keywordScore > 0) return keywordScore;

  const descriptionScore = scoreDescriptionVariants(
    queryVariants,
    getJapaneseSearchVariants(target.description),
  );
  if (descriptionScore > 0) return descriptionScore;

  return scoreSubsequenceVariants(
    queryVariants,
    getJapaneseSearchVariants(target.label),
  );
}

/**
 * Splits a query into search terms. For CJK/Thai locales,
 * uses Budoux segmentation to handle text without spaces.
 * Falls back to whitespace splitting for other locales.
 */
function segmentQuery(query: string): string[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [];

  if (isCJKLocale()) {
    try {
      const segments = segmentJapaneseText(trimmed);
      if (segments.length > 1) return segments;
    } catch (error) {
      console.error("[CommandPalette]", error);
    }
  }

  return trimmed.split(/\s+/).filter(Boolean);
}

export function hasMultipleSearchTerms(query: string): boolean {
  return segmentQuery(query).length > 1;
}

export function fuzzyScore(query: string, target: FuzzyTarget): number {
  const words = segmentQuery(query);

  if (words.length <= 1) {
    return singleWordScore(query.trim(), target);
  }

  let totalScore = 0;
  for (const word of words) {
    const wordScore = singleWordScore(word, target);
    if (wordScore === 0) return 0;
    totalScore += wordScore;
  }
  return totalScore;
}

export function fuzzySearch<T extends FuzzyTarget>(
  query: string,
  items: T[],
  limit = 50,
): T[] {
  const normalizedQuery = query.trim();
  if (!normalizedQuery) return items;

  const results: ScoredResult<T>[] = [];
  for (const item of items) {
    const score = fuzzyScore(normalizedQuery, item);
    if (score > 0) {
      results.push({ item, score });
    }
  }

  results.sort((a, b) => b.score - a.score);
  return results.slice(0, limit).map((r) => r.item);
}
