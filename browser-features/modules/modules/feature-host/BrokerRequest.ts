// SPDX-License-Identifier: MPL-2.0

const MAX_REQUEST_BYTES = 8_192;

export function decodeBrokerRequest(json: unknown): Record<string, unknown> {
  if (typeof json !== "string") throw new Error("invalid broker request");
  // UTF-8 needs at least one byte per UTF-16 code unit. Bound the encoder's
  // input before allocating bytes, then enforce the exact wire limit.
  if (
    json.length > MAX_REQUEST_BYTES ||
    new TextEncoder().encode(json).byteLength > MAX_REQUEST_BYTES
  ) {
    throw new Error("broker request too large");
  }
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error("invalid broker JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("invalid broker request");
  }
  return value as Record<string, unknown>;
}
