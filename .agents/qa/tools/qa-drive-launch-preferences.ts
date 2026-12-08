// SPDX-License-Identifier: MPL-2.0

const start = "\n// BEGIN qa-drive generated preferences\n";
const end = "\n// END qa-drive generated preferences\n";
const startLine =
  /(^|\r?\n)\/\/ BEGIN qa-drive generated preferences(?=\r?\n|$)/;
const endLine = /\r?\n\/\/ END qa-drive generated preferences(?:\r?\n|$)/;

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
  for (
    let open = startLine.exec(existing);
    open;
    open = startLine.exec(existing)
  ) {
    const rest = existing.slice(open.index + open[0].length);
    const close = endLine.exec(rest);
    const nested = startLine.exec(rest);
    if (!close || (nested && nested.index < close.index)) {
      throw new Error("user.js has an incomplete qa-drive preferences block");
    }
    const before = existing.slice(0, open.index);
    const after = rest.slice(close.index + close[0].length);
    const separator = before && after && !before.endsWith("\n") &&
        !/^\r?\n/.test(after)
      ? open[1]
      : "";
    existing = before + separator + after;
  }
  // Gecko takes the last definition. The current launch controls any duplicates.
  return existing + start + prefs.join("\n") + end;
}
