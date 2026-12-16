// Synthetic Steward integration trial only. Do not merge.
export function restore(saved, fallback) { return saved ?? fallback; }

import { strictEqual } from "node:assert";

for (const value of [false, 0, "", true, 12, "open"]) {
  strictEqual(restore(value, "default"), value);
}
strictEqual(restore(null, "default"), "default");
strictEqual(restore(undefined, "default"), "default");
