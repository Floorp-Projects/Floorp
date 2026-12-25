// SPDX-License-Identifier: MPL-2.0

export type PopupWindow = Window & {
  delayedStartupPromise?: Promise<void>;
  gBrowserInit?: { delayedStartupFinished?: boolean };
  SidebarController?: { promiseInitialized?: Promise<void> };
  gBrowser?: { selectedBrowser?: XULBrowserElement };
};
