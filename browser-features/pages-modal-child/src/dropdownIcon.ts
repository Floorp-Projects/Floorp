// SPDX-License-Identifier: MPL-2.0

const pngDataUrlPrefix = "data:image/png;base64,";
const maxIconBytes = 1024 * 1024;
const maxIconDimension = 1024;
const pngSignatureAndHeader = "\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";

export function dropdownIconPng(icon: string): Blob | undefined {
  if (!icon.startsWith(pngDataUrlPrefix)) return;

  const encoded = icon.slice(pngDataUrlPrefix.length);
  if (encoded.length > Math.ceil(maxIconBytes / 3) * 4) return;

  let binary: string;
  try {
    binary = atob(encoded);
  } catch {
    return;
  }
  if (
    binary.length < 24 || binary.length > maxIconBytes ||
    !binary.startsWith(pngSignatureAndHeader)
  ) return;

  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const header = new DataView(bytes.buffer);
  const width = header.getUint32(16);
  const height = header.getUint32(20);
  if (
    width === 0 || height === 0 || width > maxIconDimension ||
    height > maxIconDimension
  ) return;

  return new Blob([bytes], { type: "image/png" });
}
