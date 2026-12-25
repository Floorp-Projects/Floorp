// SPDX-License-Identifier: MPL-2.0

export type PopupWindow = Window & {
  floorpWebPanelWindow?: boolean;
  floorpWebPanelInitialization?: Promise<"ready" | "rejected">;
  floorpWebPanelContentBrowser?: XULBrowserElement;
  delayedStartupPromise?: Promise<void>;
  gFloorpPanelSidebarCurrentPanel?: string | null;
  gBrowserInit?: { delayedStartupFinished?: boolean };
  SidebarController?: { promiseInitialized?: Promise<void> };
  gBrowser?: { selectedBrowser?: XULBrowserElement };
};
