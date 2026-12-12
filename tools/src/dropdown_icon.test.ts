// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals } from "@std/assert";
import { dropdownIconPng } from "../../browser-features/pages-modal-child/src/dropdownIcon.ts";

const pngPrefix = "data:image/png;base64,";
const onePixelPng =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

Deno.test("The modal icon decoder preserves Firefox's PNG ImageData URL", async () => {
  const png = dropdownIconPng(pngPrefix + onePixelPng);
  assert(png);
  assertEquals(png.type, "image/png");
  const original = Uint8Array.from(
    atob(onePixelPng),
    (unit) => unit.charCodeAt(0),
  );
  assertEquals(new Uint8Array(await png.arrayBuffer()), original);
});

Deno.test("The modal icon decoder rejects network URLs, non-PNG data and oversized images", () => {
  const binary = atob(onePixelPng);
  const oversized = btoa(
    binary.slice(0, 16) + "\x00\x00\x04\x01" + binary.slice(20),
  );
  for (
    const invalid of [
      "https://example.invalid/icon.png",
      "data:image/svg+xml;base64,PHN2Zy8+",
      pngPrefix + "PHN2Zy8+",
      pngPrefix + "not+valid!",
      pngPrefix + oversized,
    ]
  ) {
    assertEquals(dropdownIconPng(invalid), undefined);
  }
});
