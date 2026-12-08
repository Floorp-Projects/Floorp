// SPDX-License-Identifier: MPL-2.0

const start = "\n// BEGIN qa-drive generated preferences\n";
const end = "\n// END qa-drive generated preferences\n";

/** Replace only the block written by qa-drive, keeping the other preferences. */
export function mergeLaunchPreferences(
  previous: Uint8Array | undefined,
  prefs: readonly string[],
): string {
  // Keep any UTF-8 BOM and refuse an unreadable file before it can be replaced.
  let existing = previous
    ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      previous,
    )
    : "";
  const blockStart = existing.indexOf(start);
  if (blockStart !== -1) {
    const blockEnd = existing.indexOf(end, blockStart + start.length);
    if (blockEnd === -1) {
      throw new Error("user.js has an incomplete qa-drive preferences block");
    }
    const before = existing.slice(0, blockStart);
    const after = existing.slice(blockEnd + end.length);
    const separator = before && after && !before.endsWith("\n") ? "\n" : "";
    existing = before + separator + after;
  }
  // Gecko takes the last definition. The current launch controls any duplicates.
  return existing + start + prefs.join("\n") + end;
}
