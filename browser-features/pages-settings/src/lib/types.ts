// SPDX-License-Identifier: MPL-2.0

export type BrowserPageClickEvent = Pick<
  MouseEvent,
  "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "preventDefault"
>;
