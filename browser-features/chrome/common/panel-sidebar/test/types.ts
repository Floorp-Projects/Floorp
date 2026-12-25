// SPDX-License-Identifier: MPL-2.0

export type PopupWindow = Window & {
  delayedStartupPromise?: Promise<void>;
  gBrowser?: { selectedBrowser?: XULBrowserElement };
};
