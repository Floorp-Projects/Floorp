// SPDX-License-Identifier: MPL-2.0

export function isValidSsbId(id: unknown): id is string {
  return typeof id === "string";
}

export function isValidUserContextId(
  userContextId: unknown,
): userContextId is number {
  return typeof userContextId === "number" &&
    Number.isSafeInteger(userContextId) &&
    userContextId >= 0;
}
