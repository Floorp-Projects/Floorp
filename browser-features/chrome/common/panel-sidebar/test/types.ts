// SPDX-License-Identifier: MPL-2.0

export type PopupWindow = Window & {
  floorpWebPanelWindow?: boolean;
  floorpBmsUserAgent?: boolean | null;
  floorpWebPanelInitialization?: Promise<"ready" | "rejected">;
  floorpWebPanelContentBrowser?: XULBrowserElement;
  delayedStartupPromise?: Promise<void>;
  gFloorpPanelSidebarCurrentPanel?: string | null;
  gBrowserInit?: { delayedStartupFinished?: boolean };
  SidebarController?: { promiseInitialized?: Promise<void> };
  gBrowser?: { selectedBrowser?: XULBrowserElement };
};

export type TemporarySidebarAddon = { uninstall(): Promise<void> };
export type TemporarySidebarAddonManager = {
  installTemporaryAddon(file: nsIFile): Promise<TemporarySidebarAddon>;
};
export type SidebarAddonFixtures = {
  ids: [string, string];
  urls: [string, string];
  cleanup(): Promise<void>;
};

export type SidebarFixturePolicyLookup = {
  WebExtensionPolicy: {
    getByID(id: string): { getURL(path: string): string } | null;
  };
};

type FixtureTab = { linkedBrowser: XULBrowserElement };
export type PanelSessionOwner = PopupWindow & {
  gBrowser: {
    addTrustedTab(url: string): FixtureTab;
    removeTab(tab: FixtureTab, options: { animate: boolean }): void;
    tabs: FixtureTab[];
    selectedTab: FixtureTab;
    tabContainer: { verticalMode: boolean };
  };
  SessionStore: {
    getClosedTabDataForWindow(
      owner: PopupWindow,
    ): Array<{ closedId: number; state: { entries: Array<{ url: string }> } }>;
  };
};
