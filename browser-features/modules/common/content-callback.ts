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
 * Invoke a callback that was handed to chrome by a content page.
 *
 * Parent replies are asynchronous, so a page can close or navigate while its
 * request is still in flight. Gecko then refuses to run the content callable
 * and throws NotSupportedError ("Refusing to execute function from global in
 * which script is disabled") out of whichever chrome task called it. That
 * surfaced as uncaught exceptions during window teardown, one per pending
 * reply. When the consumer is gone there is nobody left to receive the result,
 * so dropping the delivery is the only correct outcome.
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
  } catch {
    // Expected when script execution is disabled on the content global
    // (document destroyed / window closing after the reply was queued).
  }
}
