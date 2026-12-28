/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * True while the content window can still be called into. A window wrapper is
 * dead once the document is destroyed, and `closed` flips before teardown
 * finishes for real windows; both mean a callback held from that page is stale.
 */
function isContentWindowAlive(contentWindow: unknown): boolean {
  if (!contentWindow) {
    return false;
  }
  try {
    if ((contentWindow as { closed?: boolean }).closed === true) {
      return false;
    }
    return !Cu.isDeadWrapper(contentWindow);
  } catch {
    return false;
  }
}

/**
 * Teardown call failures carry no information: the consumer document is gone,
 * so there is nobody left to receive the result. Everything else is a real
 * exception from the callback and must stay visible to the caller's own error
 * handling (for example the NRI18nChild listener log).
 */
function isContentTeardownError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const { message } = error as { message?: unknown };
  // Gecko's teardown refusal is identified by its message, not by the
  // NotSupportedError name: a live content callback can raise an unrelated
  // NotSupportedError (for example a failing DOM operation), and swallowing
  // that would hide a real page failure from the caller's error logging.
  return typeof message === "string" &&
    message.includes("Refusing to execute function from global");
}

/**
 * Invoke a callback that was handed to chrome by a content page.
 *
 * Parent replies are asynchronous, so a page can close or navigate while its
 * request is still in flight. Gecko then refuses to run the content callable
 * and throws NotSupportedError ("Refusing to execute function from global in
 * which script is disabled") out of whichever chrome task called it. That
 * surfaced as uncaught exceptions during window teardown, one per pending
 * reply. When the consumer is gone there is nobody left to receive the result,
 * so dropping the delivery is the only correct outcome. Unexpected callback
 * exceptions are rethrown so they keep reaching the existing error logging.
 */
export function callContentCallback<TArgs extends unknown[]>(
  contentWindow: unknown,
  callback: ((...args: TArgs) => void) | null | undefined,
  ...args: TArgs
): void {
  if (typeof callback !== "function" || !isContentWindowAlive(contentWindow)) {
    return;
  }
  try {
    callback(...args);
  } catch (error) {
    if (isContentTeardownError(error)) {
      // Expected when script execution is disabled on the content global
      // (document destroyed / window closing after the reply was queued).
      return;
    }
    throw error;
  }
}
