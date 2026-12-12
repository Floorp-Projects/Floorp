// SPDX-License-Identifier: MPL-2.0

export interface SudachiTokenizerToken {
  surface: string;
  reading: string;
  pos: string;
}

export interface SudachiTokenizerInitData {
  script: string;
  wasmBytes: Uint8Array;
  dictionaryBytes: Uint8Array;
}

export type SudachiTokenizerTokenizeResult = Record<
  string,
  readonly SudachiTokenizerToken[] | null
>;
