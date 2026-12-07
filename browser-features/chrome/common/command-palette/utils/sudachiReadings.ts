// SPDX-License-Identifier: MPL-2.0

import initSudachiUntyped, {
  loadDictionary,
  tokenize,
} from "@f3liz/sudachi-wasm";
import sudachiWasmUrl from "@f3liz/sudachi-wasm/pkg/sudachi_wasm_bg.wasm?url";

type InitSudachi = (input: { module_or_path: string }) => Promise<unknown>;
const initSudachi = initSudachiUntyped as unknown as InitSudachi;

function resolveSudachiWasmUrl(url: string): string {
  try {
    return new URL(url, import.meta.url).href;
  } catch {
    return url;
  }
}

const SUDACHI_DICTIONARY_URL =
  "https://github.com/f3liz-casa/sudachi.rs/releases/download/v0.1.7/system_core.xdic";
const SUDACHI_DICTIONARY_SHA256 =
  "60cbb3c206e9df365acc8cf590038d1e178ac32a4bf73f1cb6ae32843791c424";
const SUDACHI_DICTIONARY_SIZE = 74_559_720;
const SUDACHI_INIT_RETRY_DELAY_MS = 60_000;
const MAX_TEXT_LENGTH_FOR_TOKENIZE = 1_000;

const KANJI_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3005\u3007]/;
const HIRAGANA_RE = /[\u3041-\u3096\u309D-\u309F]/;
const KATAKANA_RE = /[\u30A1-\u30FA\u30FD-\u30FF\u31F0-\u31FF\uFF66-\uFF9D]/;
const PUNCTUATION_OR_SYMBOL_RE = /[\p{P}\p{S}\s]+/gu;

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

function normalizeTokenSurface(surface: string, reading: string): string {
  return reading || surface;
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

  const surfaceParts: string[] = [];
  const orthographicParts: string[] = [];
  const pronouncedParts: string[] = [];

  for (const token of tokens) {
    const surface = token.surface;
    const reading = normalizeTokenSurface(surface, token.reading);
    surfaceParts.push(surface);
    orthographicParts.push(reading);

    let pronounced = reading;
    if (token.pos.includes("助詞")) {
      if (surface === "は") pronounced = "ワ";
      else if (surface === "へ") pronounced = "エ";
      else if (surface === "を") pronounced = "オ";
    }
    pronouncedParts.push(pronounced);
  }

  const variants = new Set<string>();
  addVariant(variants, surfaceParts.join(""));
  addVariant(variants, orthographicParts.join(""));
  addVariant(variants, pronouncedParts.join(""));
  return [...variants];
}

export function extractJapaneseReadingVariants(
  text: string,
  tokenizeText: SudachiTokenizeFn,
): string[] {
  return buildReadingVariantsFromTokens(tokenizeText(text));
}

function tokenizeWithSudachi(
  handle: number,
  text: string,
): readonly SudachiTokenLike[] {
  const rawTokens = tokenize(handle, text, 0) as unknown;
  if (!Array.isArray(rawTokens)) return [];

  return (rawTokens as readonly unknown[]).map((raw) => {
    const token = raw as {
      surface?: unknown;
      reading?: unknown;
      pos?: unknown;
    };
    return {
      surface: typeof token.surface === "string" ? token.surface : "",
      reading: typeof token.reading === "string" ? token.reading : "",
      pos: typeof token.pos === "string" ? token.pos : "",
    };
  });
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
    `system_core-${SUDACHI_DICTIONARY_SHA256.slice(0, 16)}.xdic`,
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

let dictionaryHandle: number | null = null;
let tokenizerInitPromise: Promise<boolean> | null = null;
let lastInitFailureAt = 0;

function ensureSudachiTokenizer(): Promise<boolean> {
  if (dictionaryHandle !== null) return Promise.resolve(true);
  if (tokenizerInitPromise) return tokenizerInitPromise;
  if (Date.now() - lastInitFailureAt < SUDACHI_INIT_RETRY_DELAY_MS) {
    return Promise.resolve(false);
  }

  tokenizerInitPromise = (async () => {
    try {
      await initSudachi({
        module_or_path: resolveSudachiWasmUrl(sudachiWasmUrl),
      });
      const dictionaryBytes = await loadDictionaryBytes();
      dictionaryHandle = loadDictionary(dictionaryBytes);
      return true;
    } catch (error) {
      lastInitFailureAt = Date.now();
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

/**
 * Tokenizes and caches readings for Japanese texts that contain kanji.
 * Returns the number of entries newly added to the reading cache. Initialization
 * is lazy because the Sudachi system dictionary is large and is downloaded only
 * when a kana query needs reading-aware search.
 */
export async function warmJapaneseReadings(
  texts: readonly string[],
): Promise<number> {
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
  if (targets.size === 0) return 0;
  if (!(await ensureSudachiTokenizer())) return 0;

  const handle = dictionaryHandle;
  if (handle === null) return 0;

  let warmed = 0;
  for (const text of targets) {
    if (readingCache.has(text)) continue;
    try {
      readingCache.set(
        text,
        extractJapaneseReadingVariants(
          text,
          (value) => tokenizeWithSudachi(handle, value),
        ),
      );
      warmed++;
    } catch (error) {
      console.error("[CommandPalette] Sudachi tokenization failed", error);
    }
  }
  return warmed;
}
