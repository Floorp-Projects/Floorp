/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this file,
 * You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Input types that never receive typed characters. */
const NON_TEXT_INPUT_TYPES: ReadonlySet<string> = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

type TextEntryCandidate = {
  localName?: string;
  type?: unknown;
  getAttribute?: (name: string) => string | null;
};

/**
 * Whether an `<input>` or `<textarea>` accepts typed text. Checkboxes,
 * buttons and other non-text controls must not hold back shortcuts.
 */
export function isTextEntryElement(element: TextEntryCandidate): boolean {
  const localName = element.localName?.toLowerCase() ?? "";
  if (localName === "textarea") {
    return true;
  }
  if (localName !== "input") {
    return false;
  }
  const type = typeof element.type === "string"
    ? element.type
    : element.getAttribute?.("type") ?? "text";
  return !NON_TEXT_INPUT_TYPES.has(type.toLowerCase());
}
