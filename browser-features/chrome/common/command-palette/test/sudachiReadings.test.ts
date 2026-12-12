// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../../test/utils/test_harness.ts";
import { fuzzyScore } from "../fuzzy.ts";
import {
  buildReadingVariantsFromTokens,
  containsJapaneseKana,
  extractJapaneseReadingVariants,
  getJapaneseSearchVariants,
  normalizeJapaneseSearchText,
  type SudachiTokenLike,
} from "../utils/sudachiReadings.ts";

function makeTarget(label: string, keywords: string[] = []) {
  return {
    id: label,
    label,
    description: "",
    category: "test",
    keywords,
  };
}

const CLOSE_TAB_TOKENS: readonly SudachiTokenLike[] = [
  { surface: "タブ", reading: "タブ", pos: "名詞" },
  { surface: "を", reading: "ヲ", pos: "助詞" },
  { surface: "閉じる", reading: "トジル", pos: "動詞" },
];

function testKatakanaAndHalfwidthNormalization(): void {
  assertEquals(
    normalizeJapaneseSearchText("ﾀﾌﾞ を"),
    "たぶを",
    "halfwidth katakana should normalize to hiragana without whitespace",
  );
  assertEquals(
    normalizeJapaneseSearchText("トウキョウ 都"),
    "とうきょう都",
    "fullwidth katakana should normalize to hiragana",
  );
}

function testReadingVariantsIncludeOrthographicAndPronouncedParticles(): void {
  const variants = buildReadingVariantsFromTokens(CLOSE_TAB_TOKENS);
  assert(
    variants.includes("たぶを閉じる"),
    `surface variant missing: ${variants.join(",")}`,
  );
  assert(
    variants.includes("たぶをとじる"),
    `orthographic reading missing: ${variants.join(",")}`,
  );
  assert(
    variants.includes("たぶおとじる"),
    `pronounced particle reading missing: ${variants.join(",")}`,
  );
}

function testExtractReadingVariantsUsesTokenizer(): void {
  const variants = extractJapaneseReadingVariants(
    "タブを閉じる",
    (text) => {
      assertEquals(
        text,
        "タブを閉じる",
        "tokenizer should receive source text",
      );
      return CLOSE_TAB_TOKENS;
    },
  );
  assert(
    variants.includes("たぶをとじる"),
    "extracted variants should include Sudachi reading",
  );
}

function testPunctuationCompactVariant(): void {
  const variants = buildReadingVariantsFromTokens([
    { surface: "保存", reading: "ホゾン", pos: "動詞" },
    { surface: "（", reading: "（", pos: "補助記号" },
    { surface: "PDF", reading: "PDF", pos: "名詞" },
    { surface: "）", reading: "）", pos: "補助記号" },
  ]);
  assert(
    variants.includes("ほぞんpdf"),
    `compact reading should omit punctuation: ${variants.join(",")}`,
  );
}

function testWhitespaceAndPlaceholderPunctuationDoNotBecomeKigou(): void {
  const variants = buildReadingVariantsFromTokens([
    { surface: "保存", reading: "ホゾン", pos: "動詞" },
    { surface: " ", reading: "キゴウ", pos: "空白" },
    { surface: "}", reading: "キゴウ", pos: "補助記号" },
  ]);
  assert(
    variants.includes("ほぞん"),
    `symbol token readings should not add きごう: ${variants.join(",")}`,
  );
  assert(
    !variants.some((variant) => variant.includes("きごう")),
    `variants should not contain きごう: ${variants.join(",")}`,
  );
}

function testMeaningfulSymbolReadingHasIncludedAndOmittedVariants(): void {
  const variants = buildReadingVariantsFromTokens([
    { surface: "東京", reading: "トウキョウ", pos: "名詞" },
    { surface: "&", reading: "アンド", pos: "補助記号" },
    { surface: "大阪", reading: "オオサカ", pos: "名詞" },
  ]);
  assert(
    variants.includes("とうきょうあんどおおさか"),
    `symbol reading variant missing: ${variants.join(",")}`,
  );
  assert(
    variants.includes("とうきょうおおさか"),
    `symbol-omitted reading variant missing: ${variants.join(",")}`,
  );
}

function testIchidouIsIncludedWhenSmallDictionaryReadsHitotabi(): void {
  const variants = buildReadingVariantsFromTokens([
    { surface: "もう", reading: "モウ", pos: "副詞" },
    { surface: "一度", reading: "ヒトタビ", pos: "名詞" },
    { surface: "試す", reading: "タメス", pos: "動詞" },
  ]);
  assert(
    variants.includes("もうひとたびためす"),
    `dictionary reading missing: ${variants.join(",")}`,
  );
  assert(
    variants.includes("もういちどためす"),
    `alternative いちど reading missing: ${variants.join(",")}`,
  );
}

function testJapaneseSearchVariants(): void {
  const variants = getJapaneseSearchVariants("新しいタブ");
  assert(
    variants.includes("新しいタブ".toLowerCase()),
    "variants should include lowercase source",
  );
  assert(
    variants.includes("新しいたぶ"),
    "variants should include hiragana-normalized surface",
  );
}

function testKanaDetection(): void {
  assert(containsJapaneseKana("たぶ"), "hiragana should be detected");
  assert(containsJapaneseKana("ﾀﾌﾞ"), "halfwidth katakana should be detected");
  assert(!containsJapaneseKana("東京"), "kanji alone should not be kana");
  assert(!containsJapaneseKana("tab"), "ascii should not be kana");
}

function testFuzzySurfaceKanaMatchWithoutSudachi(): void {
  const score = fuzzyScore("たぶ", makeTarget("タブを閉じる"));
  assert(score > 0, `surface kana should score without tokenizer: ${score}`);
}

function testFuzzyFullReadingDoesNotAppearWithoutSudachiCache(): void {
  const score = fuzzyScore("たぶをとじる", makeTarget("タブを閉じる"));
  assertEquals(
    score,
    0,
    "full kanji reading should require Sudachi or an explicit reading keyword",
  );
}

const rawTests: TestCase[] = [
  {
    name: "katakana and halfwidth normalization",
    fn: testKatakanaAndHalfwidthNormalization,
  },
  {
    name: "reading variants include orthographic and pronounced particles",
    fn: testReadingVariantsIncludeOrthographicAndPronouncedParticles,
  },
  {
    name: "extractReadingVariants uses tokenizer",
    fn: testExtractReadingVariantsUsesTokenizer,
  },
  {
    name: "punctuation compact variant",
    fn: testPunctuationCompactVariant,
  },
  {
    name: "whitespace and placeholder punctuation do not become kigou",
    fn: testWhitespaceAndPlaceholderPunctuationDoNotBecomeKigou,
  },
  {
    name: "meaningful symbol reading has included and omitted variants",
    fn: testMeaningfulSymbolReadingHasIncludedAndOmittedVariants,
  },
  {
    name: "ichidou is included when small dictionary reads hitotabi",
    fn: testIchidouIsIncludedWhenSmallDictionaryReadsHitotabi,
  },
  {
    name: "Japanese search variants",
    fn: testJapaneseSearchVariants,
  },
  {
    name: "kana detection",
    fn: testKanaDetection,
  },
  {
    name: "fuzzy surface kana match without Sudachi",
    fn: testFuzzySurfaceKanaMatchWithoutSudachi,
  },
  {
    name: "fuzzy full reading does not appear without Sudachi cache",
    fn: testFuzzyFullReadingDoesNotAppearWithoutSudachiCache,
  },
];

export async function runAllTests(): Promise<void> {
  await runTests("sudachiReadings.test.ts", rawTests);
}
