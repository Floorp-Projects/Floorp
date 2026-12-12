// SPDX-License-Identifier: MPL-2.0

import { defineConfig } from "tsdown";
import { genJarmnPlugin } from "#libs/vite-plugin-gen-jarmn/plugin.ts";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

interface EmitAssetContext {
  emitFile(asset: {
    type: "asset";
    fileName: string;
    source: Uint8Array;
  }): string;
}

function copySudachiWasmAssets() {
  const packageRoot = new URL(
    "../../node_modules/@f3liz/sudachi-wasm/pkg/no-modules/",
    import.meta.url,
  );
  return {
    name: "copy-sudachi-wasm-assets",
    generateBundle(this: EmitAssetContext) {
      for (const fileName of ["sudachi_wasm.js", "sudachi_wasm_bg.wasm"]) {
        this.emitFile({
          type: "asset",
          fileName: `assets/${fileName}`,
          source: fs.readFileSync(
            fileURLToPath(new URL(fileName, packageRoot)),
          ),
        });
      }
    },
  };
}

export default defineConfig({
  entry: ["link-modules/**/*.mts"],
  outDir: "_dist",
  format: "esm",
  target: "esnext",
  external: /^resource:\/\/|^chrome:\/\//,
  plugins: [
    copySudachiWasmAssets(),
    genJarmnPlugin("resource", "noraneko", "resource"),
  ],
});
