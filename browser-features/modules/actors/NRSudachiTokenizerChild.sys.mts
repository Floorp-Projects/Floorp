// SPDX-License-Identifier: MPL-2.0

import type {
  SudachiTokenizerInitData,
  SudachiTokenizerToken,
  SudachiTokenizerTokenizeResult,
} from "../common/NRSudachiTokenizerTypes.ts";

interface SudachiSandboxApi {
  init(input: { module_or_path: unknown }): Promise<unknown>;
  loadDictionary(bytes: Uint8Array): number;
  tokenize(
    handle: number,
    text: string,
    mode: number,
  ): readonly unknown[];
}

function sandboxSource(script: string): string {
  const withoutDeclarations = script.replace(
    /^export\s+(class\s|function\s)/gm,
    "$1",
  );
  const withoutModuleSyntax = withoutDeclarations.replace(
    "new URL('sudachi_wasm_bg.wasm', import.meta.url)",
    "'sudachi_wasm_bg.wasm'",
  );
  const withoutExportList = withoutModuleSyntax.replace(
    /\n?export\s*\{[^}]+\}\s*;?\s*$/,
    "",
  );
  if (
    /^export\s/m.test(withoutExportList) ||
    /\bimport\.meta\b/.test(withoutExportList)
  ) {
    throw new Error("Unsupported Sudachi wasm module export shape");
  }
  return `${withoutExportList}\n;({ init: __wbg_init, loadDictionary, tokenize });`;
}

function tokenString(
  token: unknown,
  key: "surface" | "reading" | "pos",
): string {
  if (typeof token !== "object" || token === null) return "";
  const value = (token as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

function freeToken(token: unknown): void {
  if (typeof token !== "object" || token === null) return;
  const free = (token as { free?: unknown }).free;
  if (typeof free !== "function") return;
  try {
    free.call(token);
  } catch {
    // The token may already have been finalized by wasm-bindgen.
  }
}

export class NRSudachiTokenizerChild extends JSProcessActorChild {
  private sandbox: object | null = null;
  private api: SudachiSandboxApi | null = null;
  private dictionaryHandle: number | null = null;
  private initializePromise: Promise<boolean> | null = null;

  private createSandboxApi(script: string): SudachiSandboxApi {
    const principal = Services.scriptSecurityManager.createNullPrincipal({});
    this.sandbox = Cu.Sandbox(principal, {
      wantXrays: false,
      wantGlobalProperties: ["TextDecoder", "TextEncoder"],
    });
    // Xrays hide callable properties on the sandbox object. This object graph
    // is created only by the pinned wasm-bindgen script evaluated just above.
    const api = Cu.waiveXrays(
      Cu.evalInSandbox(
        sandboxSource(script),
        this.sandbox,
      ),
    ) as unknown;
    if (
      typeof api !== "object" || api === null ||
      typeof (api as Partial<SudachiSandboxApi>).init !== "function" ||
      typeof (api as Partial<SudachiSandboxApi>).loadDictionary !==
        "function" ||
      typeof (api as Partial<SudachiSandboxApi>).tokenize !== "function"
    ) {
      throw new Error("Sudachi sandbox initialization did not expose its API");
    }
    return api as SudachiSandboxApi;
  }

  private initialize(data: SudachiTokenizerInitData): Promise<boolean> {
    if (this.dictionaryHandle !== null) return Promise.resolve(true);
    if (this.initializePromise) return this.initializePromise;

    this.initializePromise = (async () => {
      try {
        this.api ??= this.createSandboxApi(data.script);
        if (!this.sandbox) {
          throw new Error("Sudachi sandbox is unavailable");
        }
        const sandboxInitInput = Cu.waiveXrays(
          Cu.cloneInto(
            { module_or_path: data.wasmBytes },
            this.sandbox,
          ),
        ) as { module_or_path: Uint8Array };
        const sandboxDictionaryBytes = Cu.waiveXrays(
          Cu.cloneInto(
            data.dictionaryBytes,
            this.sandbox,
          ),
        ) as Uint8Array;

        await this.api.init(sandboxInitInput);
        this.dictionaryHandle = this.api.loadDictionary(sandboxDictionaryBytes);
        return true;
      } catch (error) {
        this.initializePromise = null;
        console.error("[NRSudachiTokenizer] initialization failed", error);
        throw error;
      }
    })();

    return this.initializePromise;
  }

  private tokenizeTexts(
    texts: readonly string[],
  ): SudachiTokenizerTokenizeResult {
    const handle = this.dictionaryHandle;
    const api = this.api;
    if (handle === null || !api) {
      throw new Error("Sudachi tokenizer is not initialized");
    }

    const result: SudachiTokenizerTokenizeResult = {};
    for (const text of texts) {
      try {
        const rawTokens = api.tokenize(handle, text, 0);
        const tokens: SudachiTokenizerToken[] = [];
        for (const rawToken of rawTokens) {
          tokens.push({
            surface: tokenString(rawToken, "surface"),
            reading: tokenString(rawToken, "reading"),
            pos: tokenString(rawToken, "pos"),
          });
          freeToken(rawToken);
        }
        result[text] = tokens;
      } catch (error) {
        console.error("[NRSudachiTokenizer] tokenization failed", error);
        result[text] = null;
      }
    }
    return result;
  }

  async receiveMessage(
    message: { name: string; data?: unknown },
  ): Promise<unknown> {
    const data = message.data as
      | SudachiTokenizerInitData
      | { texts?: unknown }
      | undefined;
    switch (message.name) {
      case "sudachi:init":
        return await this.initialize(data as SudachiTokenizerInitData);
      case "sudachi:tokenize": {
        const texts = Array.isArray((data as { texts?: unknown })?.texts)
          ? ((data as { texts: unknown[] }).texts.filter(
            (text): text is string => typeof text === "string",
          ))
          : [];
        return this.tokenizeTexts(texts);
      }
    }
    return null;
  }
}
