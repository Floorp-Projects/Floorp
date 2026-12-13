// SPDX-License-Identifier: MPL-2.0

// Read-only compatibility checks for synthetic records. No profile or host access.
import { FINDBAR_PLACEMENT_DEFINITION as definition } from "../../../packages/findbar-placement/catalog.ts";
import type {
  PlacementRead,
  PlacementValue,
} from "./test/FindbarDataExperiment.types.ts";

export const MAX_BYTES = 512;
export const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Synthetic compatibility declarations keyed by exact catalog bytes.
export function supports(digest: string | null, schema: number) {
  return (digest === definition.fixtures.v1.digest && schema === 1) ||
    (digest === definition.fixtures.v2.digest &&
      (schema === 1 || schema === 2));
}

// Scalar schemas bound size and depth without walking caller-owned objects.
export function valid(schema: number, value: unknown): value is PlacementValue {
  return value === null ||
    (schema === 1
      ? typeof value === "boolean"
      : value === "top" || value === "browser-default");
}

export function decode(
  bytes: Uint8Array,
  digest: string | null,
): PlacementRead {
  const corrupt = { status: "error", code: "CORRUPT_DATA" } as const;
  let record: unknown;
  try {
    // A Core reader can be in a different Gecko global.
    if (
      !ArrayBuffer.isView(bytes) || bytes.byteLength > MAX_BYTES ||
      Object.prototype.toString.call(bytes) !== "[object Uint8Array]"
    ) return corrupt;
    record = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    return corrupt;
  }
  if (
    !record || typeof record !== "object" || !("schemaVersion" in record) ||
    typeof record.schemaVersion !== "number" ||
    !Number.isSafeInteger(record.schemaVersion) ||
    record.schemaVersion < 1
  ) return corrupt;
  const { schemaVersion } = record;
  if (!supports(digest, schemaVersion)) {
    return { status: "error", code: "INCOMPATIBLE_SCHEMA", schemaVersion };
  }
  if (
    Object.keys(record).length !== 3 ||
    !("revision" in record) || typeof record.revision !== "string" ||
    !UUID.test(record.revision) ||
    !("value" in record) || !valid(schemaVersion, record.value)
  ) return { ...corrupt, schemaVersion };
  return {
    status: "present",
    schemaVersion,
    revision: record.revision,
    value: record.value,
  };
}
