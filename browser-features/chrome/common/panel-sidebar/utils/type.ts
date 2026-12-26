/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import * as t from "io-ts";

/* io-ts codecs */
export const zPanel = t.intersection([
  t.type({
    id: t.string,
    type: t.union([
      t.literal("web"),
      t.literal("static"),
      t.literal("extension"),
    ]),
    width: t.number,
    url: t.union([t.string, t.null, t.undefined]),
    icon: t.union([t.string, t.null, t.undefined]),
    userContextId: t.union([t.number, t.null, t.undefined]),
    zoomLevel: t.union([t.number, t.null, t.undefined]),
    userAgent: t.union([t.boolean, t.null, t.undefined]),
    extensionId: t.union([t.string, t.null, t.undefined]),
  }),
  t.partial({
    loadAtStartupForBadges: t.boolean,
    badgeStartupIdentity: t.string,
  }),
]);

export const zPanels = t.array(zPanel);

export const zWindowPanelSidebarState = t.type({
  panels: zPanels,
  currentPanelId: t.union([t.string, t.null, t.undefined]),
});

export const zPanelSidebarConfig = t.intersection([
  t.type({
    globalWidth: t.number,
    autoUnload: t.boolean,
    position_start: t.boolean,
    displayed: t.boolean,
    webExtensionRunningEnabled: t.boolean,
  }),
  t.partial({
    overlay: t.boolean,
    openOnHover: t.boolean,
    floatingWidth: t.number,
    floatingHeight: t.number,
    floatingPositionLeft: t.number,
    floatingPositionTop: t.number,
  }),
]);

export const zPanelSidebarData = t.type({
  data: zPanels,
});

/* Export as types */
export type Panel = t.TypeOf<typeof zPanel>;
export type Panels = t.TypeOf<typeof zPanels>;
export type WindowPanelSidebarState = t.TypeOf<typeof zWindowPanelSidebarState>;
export type PanelSidebarConfig = t.TypeOf<typeof zPanelSidebarConfig>;
export type PanelSidebarData = t.TypeOf<typeof zPanelSidebarData>;

export type Sidebar = {
  title: string;
  extensionId: string;
  url: string;
  menuId: string;
  keyId: string;
  menuL10nId: string;
  revampL10nId: string;
  iconUrl: string;
  disabled: boolean;
};

export type MapSidebars = [string, Sidebar][];

export type WebPanelLoad = Panel & { startupOnly?: boolean };

/** Native media API used by Firefox's own tab mute action. */
export type WebPanelMediaController = {
  mute(): void;
  unmute(): void;
};

export type StaticPanelTranslate = (
  key: string,
  options: { defaultValue: string },
) => string;
