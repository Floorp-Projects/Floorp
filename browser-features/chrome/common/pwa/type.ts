/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import * as t from "io-ts";

export type Manifest = {
  id: string;
  name: string;
  short_name?: string;
  start_url: string;
  icon: string;
  icons?: Icon[];
  scope?: string;
  display?: string;
  theme_color?: string;
  background_color?: string;
  pinPromptShown?: boolean;
  userContextId?: number;
};

export type Icon = {
  base64?: string;
  iconURL?: string;
  type?: string;
  src: string;
  purpose?: string[];
  sizes: string[];
};

export type IconData = {
  iconURL: string;
};

export type Browser = {
  currentURI: nsIURI;
  manifest: Manifest;
  contentTitle: string;
  icons: Icon[];
  browsingContext: Window;
  scope: string;
};

export type LegacyPWAEntry = {
  id: string;
  name: string;
  startURI: string;
  manifest: {
    dir: string;
    start_url: string;
    display: string;
    name: string;
    short_name: string;
    theme_color: string;
    background_color: string;
    scope: string;
    id: string;
    icons: {
      src: { src: string; sizes: string[] }[];
    };
  };
  scope: string;
  config: {
    needsUpdate: boolean;
    persisted: boolean;
  };
};

export const zPwaConfig = t.type({
  showToolbar: t.boolean,
});

export type TPwaConfig = t.TypeOf<typeof zPwaConfig>;

export type SsbSupport = {
  install(manifest: Manifest): Promise<void>;
  uninstall(manifest: Manifest): Promise<void>;
};

export interface CustomTitlebarAPI {
  allowedBy(condition: string, allow: boolean): void;
  __floorpSsbPatched?: boolean;
}

export type FloorpChromeWindow = Window & {
  CustomTitlebar?: CustomTitlebarAPI;
};

export type ViewSourceArgs = {
  browser?: XULBrowserElement;
  URL?: string;
  outerWindowID?: number;
};

export interface ViewSourceTabBrowser {
  addTab(url: string, options?: Record<string, unknown>): XULElement;
  getBrowserForTab(tab: XULElement): XULBrowserElement;
  hideTab(tab: XULElement): void;
  replaceTabsWithWindow(tab: XULElement): void;
}

export interface ViewSourceUtils {
  viewPartialSourceInBrowser(
    browsingContext: BrowsingContext,
    getBrowser: () => Promise<XULBrowserElement>,
  ): Promise<void>;
  __floorpSsbPatched?: boolean;
}

export type ViewSourceWindow = Window & {
  BrowserCommands: {
    viewSourceOfDocument(args: ViewSourceArgs): Promise<void>;
  };
  gViewSourceUtils: ViewSourceUtils;
  gBrowser: ViewSourceTabBrowser;
};

export interface TabsProgressListener {
  onLocationChange(
    browser: unknown,
    webProgress: nsIWebProgress,
    request: nsIRequest | null,
    location: nsIURI,
    flags: number,
  ): void;
}

export interface TabsProgressBrowser {
  selectedBrowser: unknown;
  addTabsProgressListener(listener: TabsProgressListener): void;
  removeTabsProgressListener(listener: TabsProgressListener): void;
}
