// SPDX-License-Identifier: MPL-2.0

const MAX_REQUEST_BYTES = 8_192;

// These Core refusals require a corrected request or observed capacity
// release. Only the rolling broker budget can promise a retry time.
export function rejectRequest(
  code:
    | "INVALID_ARGUMENT"
    | "PERMISSION_DENIED"
    | "QUOTA_EXCEEDED"
    | "RATE_LIMITED",
  message: string,
): never {
  throw Object.assign(new Error(message), { code, retryable: false } as const);
}

export function decodeBrokerRequest(
  json: unknown,
  sourceWindowId: string | null = null,
): Record<string, unknown> {
  if (typeof json !== "string") {
    rejectRequest("INVALID_ARGUMENT", "invalid broker request");
  }
  // UTF-8 needs at least one byte per UTF-16 code unit. Bound the encoder's
  // input before allocating bytes, then enforce the exact wire limit.
  if (
    json.length > MAX_REQUEST_BYTES ||
    new TextEncoder().encode(json).byteLength > MAX_REQUEST_BYTES
  ) {
    rejectRequest("QUOTA_EXCEEDED", "broker request too large");
  }
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    rejectRequest("INVALID_ARGUMENT", "invalid broker JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    rejectRequest("INVALID_ARGUMENT", "invalid broker request");
  }
  const request = value as Record<string, unknown>;
  // Markers belong to the exact attached window. Registrations belong to
  // the generation, not to a particular (possibly short-lived) attachment.
  if (
    request.type === "marker"
      ? !sourceWindowId || request.windowId !== sourceWindowId
      : sourceWindowId !== null
  ) rejectRequest("PERMISSION_DENIED", "broker scope mismatch");
  return request;
}
