// SPDX-License-Identifier: MPL-2.0

import type {
  SudachiTokenizerInitData,
  SudachiTokenizerTokenizeResult,
} from "#modules/common/NRSudachiTokenizerTypes.ts";

const { E10SUtils } = ChromeUtils.importESModule(
  "resource://gre/modules/E10SUtils.sys.mjs",
) as {
  E10SUtils: { PRIVILEGEDABOUT_REMOTE_TYPE: string };
};

const SUDACHI_DICTIONARY_URL =
  "https://github.com/f3liz-casa/sudachi.rs/releases/download/v0.1.7/system_small.xdic";
const SUDACHI_DICTIONARY_SHA256 =
  "0a06c9b7bdd8022e8b86f6945bfa20163d7a10383f5c72afd89d70d80fa0efc6";
const SUDACHI_DICTIONARY_SIZE = 40_491_362;
const SUDACHI_INIT_RETRY_DELAY_MS = 60_000;
const MAX_TEXT_LENGTH_FOR_TOKENIZE = 1_000;
const SUDACHI_WASM_SCRIPT_URL = "resource://noraneko/assets/sudachi_wasm.js";
const SUDACHI_WASM_BINARY_URL =
  "resource://noraneko/assets/sudachi_wasm_bg.wasm";

const KANJI_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3005\u3007]/;
const HIRAGANA_RE = /[\u3041-\u3096\u309D-\u309F]/;
const KATAKANA_RE = /[\u30A1-\u30FA\u30FD-\u30FF\u31F0-\u31FF\uFF66-\uFF9D]/;
const PUNCTUATION_OR_SYMBOL_RE = /[\p{P}\p{S}\s]+/gu;
const MAX_READING_SEQUENCE_VARIANTS = 32;

// Some heteronymous words need both readings even when the selected Sudachi
// dictionary only contains one of them.
const AMBIGUOUS_TOKEN_READINGS: ReadonlyMap<string, readonly string[]> =
  new Map([
    ["一度", ["ヒトタビ", "イチド"]],
  ]);

export interface SudachiTokenLike {
  surface: string;
  reading: string;
  pos: string;
}

export type SudachiTokenizeFn = (
  text: string,
) => readonly SudachiTokenLike[];

export function katakanaToHiragana(text: string): string {
  return text.replace(
    /[\u30A1-\u30F6]/g,
    (char) => String.fromCharCode(char.charCodeAt(0) - 0x60),
  );
}

export function normalizeJapaneseSearchText(text: string): string {
  return katakanaToHiragana(text.normalize("NFKC").toLowerCase()).replace(
    /\s+/g,
    "",
  );
}

export function containsJapaneseKana(text: string): boolean {
  const normalized = text.normalize("NFKC");
  return HIRAGANA_RE.test(normalized) || KATAKANA_RE.test(normalized);
}

function containsJapaneseScript(text: string): boolean {
  const normalized = text.normalize("NFKC");
  return (
    KANJI_RE.test(normalized) ||
    HIRAGANA_RE.test(normalized) ||
    KATAKANA_RE.test(normalized)
  );
}

function requiresSudachi(text: string): boolean {
  return KANJI_RE.test(text.normalize("NFKC"));
}

function addVariant(variants: Set<string>, value: string): void {
  const normalized = normalizeJapaneseSearchText(value);
  if (!normalized) return;
  variants.add(normalized);

  const compact = normalized.replace(PUNCTUATION_OR_SYMBOL_RE, "");
  if (compact && compact !== normalized) {
    variants.add(compact);
  }
}

function isPunctuationOrSymbolSurface(surface: string): boolean {
  return /^[\p{P}\p{S}\s]+$/u.test(surface);
}

function normalizeTokenSurface(surface: string, reading: string): string {
  if (isPunctuationOrSymbolSurface(surface) && reading === "キゴウ") {
    return surface;
  }
  return reading || surface;
}

function readingsForToken(token: SudachiTokenLike): string[] {
  const reading = normalizeTokenSurface(token.surface, token.reading);
  const alternatives = AMBIGUOUS_TOKEN_READINGS.get(token.surface);
  if (!alternatives) return [reading];
  return [...new Set([reading, ...alternatives])];
}

function pronounceParticle(token: SudachiTokenLike, reading: string): string {
  if (!token.pos.includes("助詞")) return reading;
  if (token.surface === "は") return "ワ";
  if (token.surface === "へ") return "エ";
  if (token.surface === "を") return "オ";
  return reading;
}

function buildReadingSequences(
  tokens: readonly SudachiTokenLike[],
  options: { pronounced: boolean; omitSymbols: boolean },
): string[] {
  let sequences = [""];
  for (const token of tokens) {
    if (options.omitSymbols && isPunctuationOrSymbolSurface(token.surface)) {
      continue;
    }
    const readings = readingsForToken(token).map((reading) =>
      options.pronounced ? pronounceParticle(token, reading) : reading
    );
    const next: string[] = [];
    for (const sequence of sequences) {
      for (const reading of readings) {
        if (next.length < MAX_READING_SEQUENCE_VARIANTS) {
          next.push(sequence + reading);
        }
      }
    }
    sequences = next;
  }
  return sequences;
}

/**
 * Builds hiragana search variants from Sudachi tokens.
 *
 * Sudachi reports readings in katakana and keeps the written particles は/へ/を
 * as ハ/ヘ/ヲ. In addition to that orthographic reading, this emits the common
 * pronounced particle form (わ/え/お), because users typing in hiragana usually
 * input pronunciation rather than historical kana orthography.
 */
export function buildReadingVariantsFromTokens(
  tokens: readonly SudachiTokenLike[],
): string[] {
  if (tokens.length === 0) return [];

  const variants = new Set<string>();
  addVariant(variants, tokens.map((token) => token.surface).join(""));
  for (const omitSymbols of [false, true]) {
    for (const pronounced of [false, true]) {
      for (
        const sequence of buildReadingSequences(tokens, {
          pronounced,
          omitSymbols,
        })
      ) {
        addVariant(variants, sequence);
      }
    }
  }
  return [...variants];
}

export function extractJapaneseReadingVariants(
  text: string,
  tokenizeText: SudachiTokenizeFn,
): string[] {
  return buildReadingVariantsFromTokens(tokenizeText(text));
}

function dictionaryCacheDirectory(): string {
  return PathUtils.join(
    PathUtils.profileDir,
    "command-palette",
    "sudachi",
  );
}

function dictionaryCachePath(): string {
  return PathUtils.join(
    dictionaryCacheDirectory(),
    `system_small-${SUDACHI_DICTIONARY_SHA256.slice(0, 16)}.xdic`,
  );
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const exactBytes =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes
      : bytes.slice();
  const digest = await crypto.subtle.digest(
    "SHA-256",
    exactBytes.buffer as ArrayBuffer,
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function readCachedDictionary(): Promise<Uint8Array | null> {
  const path = dictionaryCachePath();
  try {
    if (!(await IOUtils.exists(path))) return null;
    const stat = await IOUtils.stat(path);
    if (stat.size !== SUDACHI_DICTIONARY_SIZE) {
      await IOUtils.remove(path, { ignoreAbsent: true }).catch(() => {});
      return null;
    }
    const bytes = await IOUtils.read(path);
    if ((await sha256Hex(bytes)) !== SUDACHI_DICTIONARY_SHA256) {
      await IOUtils.remove(path, { ignoreAbsent: true }).catch(() => {});
      return null;
    }
    return bytes;
  } catch (error) {
    console.error(
      "[CommandPalette] Failed to read Sudachi dictionary cache",
      error,
    );
    return null;
  }
}

async function downloadDictionary(): Promise<Uint8Array> {
  const response = await fetch(SUDACHI_DICTIONARY_URL, { credentials: "omit" });
  if (!response.ok) {
    throw new Error(
      `Sudachi dictionary download failed: HTTP ${response.status}`,
    );
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength !== SUDACHI_DICTIONARY_SIZE) {
    throw new Error(
      `Sudachi dictionary size mismatch: expected ${SUDACHI_DICTIONARY_SIZE}, got ${bytes.byteLength}`,
    );
  }
  const hash = await sha256Hex(bytes);
  if (hash !== SUDACHI_DICTIONARY_SHA256) {
    throw new Error("Sudachi dictionary SHA-256 mismatch");
  }
  return bytes;
}

async function writeCachedDictionary(bytes: Uint8Array): Promise<void> {
  try {
    await IOUtils.makeDirectory(dictionaryCacheDirectory(), {
      createAncestors: true,
      ignoreExisting: true,
    });
    const path = dictionaryCachePath();
    await IOUtils.write(path, bytes, {
      tmpPath: `${path}.tmp`,
      flush: true,
    });
  } catch (error) {
    console.error("[CommandPalette] Failed to cache Sudachi dictionary", error);
  }
}

async function loadDictionaryBytes(): Promise<Uint8Array> {
  const cached = await readCachedDictionary();
  if (cached) return cached;

  const downloaded = await downloadDictionary();
  await writeCachedDictionary(downloaded);
  return downloaded;
}

interface SudachiTokenizerActor {
  isTokenizerInitialized(): boolean;
  isTokenizerProcessUsable(): boolean;
  initializeTokenizer(data: SudachiTokenizerInitData): Promise<boolean>;
  tokenizeTexts(
    texts: readonly string[],
  ): Promise<SudachiTokenizerTokenizeResult>;
}

interface SudachiRuntimeAssets {
  script: string;
  wasmBytes: Uint8Array;
}

let runtimeAssetsPromise: Promise<SudachiRuntimeAssets> | null = null;
let cachedTokenizerActor: SudachiTokenizerActor | null = null;
let tokenizerProcessKeepAlive: nsIContentParentKeepAlive | null = null;
let tokenizerInitPromise: Promise<boolean> | null = null;
let lastInitFailureAt = 0;

function loadSudachiRuntimeAssets(): Promise<SudachiRuntimeAssets> {
  runtimeAssetsPromise ??= (async () => {
    const [scriptResponse, wasmResponse] = await Promise.all([
      fetch(SUDACHI_WASM_SCRIPT_URL, { credentials: "omit" }),
      fetch(SUDACHI_WASM_BINARY_URL, { credentials: "omit" }),
    ]);
    if (!scriptResponse.ok || !wasmResponse.ok) {
      throw new Error("Sudachi runtime assets could not be loaded");
    }
    return {
      script: await scriptResponse.text(),
      wasmBytes: new Uint8Array(await wasmResponse.arrayBuffer()),
    };
  })().catch((error) => {
    runtimeAssetsPromise = null;
    throw error;
  });
  return runtimeAssetsPromise;
}

function actorFromDomProcess(
  domProcess: nsIDOMProcessParent | null,
): SudachiTokenizerActor | null {
  try {
    if (!domProcess?.canSend) return null;
    const actor = domProcess.getActor("NRSudachiTokenizer") as unknown;
    if (
      typeof actor !== "object" || actor === null ||
      typeof (actor as Partial<SudachiTokenizerActor>).initializeTokenizer !==
        "function" ||
      typeof (actor as Partial<SudachiTokenizerActor>).tokenizeTexts !==
        "function"
    ) {
      return null;
    }
    return actor as SudachiTokenizerActor;
  } catch {
    return null;
  }
}

function usableTokenizerActor(
  actor: SudachiTokenizerActor | null,
): actor is SudachiTokenizerActor {
  if (!actor) return false;
  try {
    return actor.isTokenizerProcessUsable();
  } catch {
    return false;
  }
}

async function findTokenizerActor(): Promise<SudachiTokenizerActor | null> {
  if (usableTokenizerActor(cachedTokenizerActor)) {
    return cachedTokenizerActor;
  }
  cachedTokenizerActor = null;
  try {
    tokenizerProcessKeepAlive = await ChromeUtils.ensureHeadlessContentProcess(
      E10SUtils.PRIVILEGEDABOUT_REMOTE_TYPE,
    );
    const actor = actorFromDomProcess(
      tokenizerProcessKeepAlive?.domProcess ?? null,
    );
    if (usableTokenizerActor(actor)) {
      cachedTokenizerActor = actor;
      return actor;
    }
  } catch {
    return null;
  }
  return null;
}

function invalidateTokenizerActor(actor: SudachiTokenizerActor): void {
  if (cachedTokenizerActor === actor) cachedTokenizerActor = null;
}

function ensureSudachiTokenizer(): Promise<boolean> {
  if (tokenizerInitPromise) return tokenizerInitPromise;
  if (Date.now() - lastInitFailureAt < SUDACHI_INIT_RETRY_DELAY_MS) {
    return Promise.resolve(false);
  }

  tokenizerInitPromise = (async () => {
    const existingActor = await findTokenizerActor();
    if (!existingActor) return false;
    if (existingActor.isTokenizerInitialized()) return true;

    try {
      const [assets, dictionaryBytes] = await Promise.all([
        loadSudachiRuntimeAssets(),
        loadDictionaryBytes(),
      ]);
      const initialized = await existingActor.initializeTokenizer({
        script: assets.script,
        wasmBytes: assets.wasmBytes,
        dictionaryBytes,
      });
      if (!initialized) {
        throw new Error("Sudachi child process rejected initialization");
      }
      return true;
    } catch (error) {
      invalidateTokenizerActor(existingActor);
      if (usableTokenizerActor(existingActor)) {
        lastInitFailureAt = Date.now();
      }
      console.error("[CommandPalette] Sudachi initialization failed", error);
      return false;
    } finally {
      tokenizerInitPromise = null;
    }
  })();

  return tokenizerInitPromise;
}

const readingCache = new Map<string, readonly string[]>();

/**
 * Returns every normalized search form currently known for text.
 * The original lowercase form is always first. Japanese text additionally gets
 * a whitespace-insensitive hiragana form, plus Sudachi readings once the lazy
 * tokenizer has warmed the text.
 */
export function getJapaneseSearchVariants(text: string): string[] {
  const variants = new Set<string>();
  const lowercase = text.toLowerCase();
  if (lowercase) variants.add(lowercase);

  if (containsJapaneseScript(text)) {
    addVariant(variants, text);
    for (const reading of readingCache.get(text) ?? []) {
      addVariant(variants, reading);
    }
  }

  return [...variants];
}

export interface JapaneseReadingWarmResult {
  /** Japanese texts that were not cached when this warm operation started. */
  targetCount: number;
  /** Entries newly added to the reading cache by this operation. */
  warmedCount: number;
}

/**
 * Tokenizes and caches readings for Japanese texts that contain kanji.
 * Initialization is lazy because the Sudachi system dictionary is large and is
 * downloaded only when a kana query needs reading-aware search.
 */
export async function warmJapaneseReadings(
  texts: readonly string[],
): Promise<JapaneseReadingWarmResult> {
  const targets = new Set<string>();
  for (const text of texts) {
    if (
      text &&
      text.length <= MAX_TEXT_LENGTH_FOR_TOKENIZE &&
      requiresSudachi(text) &&
      !readingCache.has(text)
    ) {
      targets.add(text);
    }
  }
  const result = { targetCount: targets.size, warmedCount: 0 };
  if (targets.size === 0) return result;
  if (!(await ensureSudachiTokenizer())) return result;

  const actor = await findTokenizerActor();
  if (!actor?.isTokenizerInitialized()) return result;

  let tokenized: SudachiTokenizerTokenizeResult;
  try {
    tokenized = await actor.tokenizeTexts([...targets]);
  } catch (error) {
    invalidateTokenizerActor(actor);
    console.error("[CommandPalette] Sudachi tokenization failed", error);
    return result;
  }

  for (const text of targets) {
    if (readingCache.has(text)) continue;
    const tokens = tokenized[text];
    if (!tokens) continue;
    readingCache.set(text, buildReadingVariantsFromTokens(tokens));
    result.warmedCount++;
  }
  return result;
}
