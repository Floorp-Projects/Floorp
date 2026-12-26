// SPDX-License-Identifier: MPL-2.0

export interface AppearanceTestBrowser extends GBrowser {
  addTabGroup(tabs: XULElement[], options: { label: string }): XULElement;
}

export interface TitlebarTestBrowser extends GBrowser {
  tabContainer: XULElement;
  unpinTab(tab: XULElement): void;
  removeTab(tab: XULElement, options?: { animate: boolean }): void;
}

export type MenuIconPopup = Element & {
  state: string;
  openPopup(
    anchor: Element | null,
    position: string,
    x: number,
    y: number,
    isContextMenu: boolean,
    attributesOverride: boolean,
  ): void;
  hidePopup(): void;
};

export type RgbTuple = readonly [number, number, number];

export type InfobarTestAddon = {
  id: string;
  enable(): Promise<void>;
};

export type InfobarTestAddonManager = {
  getAddonByID(id: string): Promise<InfobarTestAddon | null>;
};

export type InfobarTestNotification = HTMLElement;

export interface InfobarTestBrowser extends GBrowser {
  getNotificationBox(): InfobarTestNotificationBox;
}

export type InfobarTestNotificationBox = {
  PRIORITY_INFO_HIGH: number;
  appendNotification(
    type: string,
    notification: { label: string; priority: number },
    buttons: null,
    disableClickJackingDelay: boolean,
  ): Promise<InfobarTestNotification>;
  removeNotification(
    item: InfobarTestNotification,
    skipAnimation: boolean,
  ): void;
};
