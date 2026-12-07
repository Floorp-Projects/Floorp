// SPDX-License-Identifier: MPL-2.0

import type {
  SudachiTokenizerInitData,
  SudachiTokenizerTokenizeResult,
} from "../common/NRSudachiTokenizerTypes.ts";

export class NRSudachiTokenizerParent extends JSProcessActorParent {
  private initializePromise: Promise<boolean> | null = null;
  private initialized = false;
  private destroyed = false;

  didDestroy(): void {
    this.destroyed = true;
    this.initialized = false;
    this.initializePromise = null;
  }

  isTokenizerInitialized(): boolean {
    return this.initialized;
  }

  isTokenizerProcessUsable(): boolean {
    try {
      return !this.destroyed && this.manager?.canSend !== false;
    } catch {
      return false;
    }
  }

  initializeTokenizer(data: SudachiTokenizerInitData): Promise<boolean> {
    if (this.initialized) return Promise.resolve(true);
    if (!this.initializePromise) {
      this.initializePromise = (this.sendQuery("sudachi:init", data) as Promise<
        unknown
      >).then((result) => {
        this.initialized = result === true;
        if (!this.initialized) this.initializePromise = null;
        return this.initialized;
      }).catch((error) => {
        this.initializePromise = null;
        throw error;
      });
    }
    return this.initializePromise;
  }

  async tokenizeTexts(
    texts: readonly string[],
  ): Promise<SudachiTokenizerTokenizeResult> {
    if (!this.initialized) {
      throw new Error("Sudachi tokenizer is not initialized");
    }
    return await this.sendQuery("sudachi:tokenize", { texts }) as Promise<
      SudachiTokenizerTokenizeResult
    >;
  }
}
