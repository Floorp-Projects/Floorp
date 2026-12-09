// SPDX-License-Identifier: MPL-2.0

import { defineConfig, Rolldown } from "tsdown";
import { genJarmnPlugin } from "#libs/vite-plugin-gen-jarmn/plugin.ts";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

interface EmitAssetContext {
  emitFile(asset: {
    type: "asset";
    fileName: string;
    source: string | Uint8Array;
  }): string;
}

async function bundleSudachiSandboxScript(entryPath: string): Promise<string> {
  const bundle = await Rolldown.rolldown({
    input: entryPath,
    platform: "browser",
    onLog(level, log, defaultHandler) {
      // The sandbox always initializes wasm from explicit bytes, so the
      // wasm-bindgen import.meta fallback is unused.
      if (log.code === "EMPTY_IMPORT_META") return;
      defaultHandler(level, log);
    },
  });
  try {
    const { output } = await bundle.generate({
      format: "iife",
      name: "SudachiWasm",
      exports: "named",
    });
    if (output.length !== 1 || output[0].type !== "chunk") {
      throw new Error("Unexpected Sudachi sandbox bundle shape");
    }
    return `${output[0].code}\n;SudachiWasm;\n`;
  } finally {
    await bundle.close();
  }
}

function emitSudachiWasmAssets() {
  const packageRoot = new URL(
    "../../node_modules/@f3liz/sudachi-wasm/pkg/",
    import.meta.url,
  );
  const sandboxEntryPath = fileURLToPath(
    new URL("./sudachi-wasm-sandbox-entry.ts", import.meta.url),
  );
  return {
    name: "emit-sudachi-wasm-assets",
    async generateBundle(this: EmitAssetContext) {
      this.emitFile({
        type: "asset",
        fileName: "assets/sudachi_wasm_bg.wasm",
        source: fs.readFileSync(
          fileURLToPath(new URL("sudachi_wasm_bg.wasm", packageRoot)),
        ),
      });
      this.emitFile({
        type: "asset",
        fileName: "assets/sudachi_wasm.js",
        source: await bundleSudachiSandboxScript(sandboxEntryPath),
      });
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
    emitSudachiWasmAssets(),
    genJarmnPlugin("resource", "noraneko", "resource"),
  ],
});
