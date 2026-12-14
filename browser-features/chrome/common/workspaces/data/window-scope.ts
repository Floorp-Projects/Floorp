// SPDX-License-Identifier: MPL-2.0

// The legacy controller and its archives share the normal profile. Do not
// create it or subscribe to profile data without a confirmed normal window.
export function ordinaryWorkspaceWindow(win: Window): boolean {
  try {
    const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
      "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
    );
    return !win.closed && PrivateBrowsingUtils.isWindowPrivate(win) === false;
  } catch {
    return false;
  }
}
