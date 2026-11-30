/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { STATIC_PANEL_DATA } from "../data/static-panels.ts";
import type { Panel } from "../utils/type.ts";

type ChromePanelBrowser = XULElement & { fullZoom?: number };

function applyZoomWhenReady(
  browser: ChromePanelBrowser,
  zoom: number,
): void {
  const apply = () => {
    try {
      if (typeof browser.fullZoom !== "number") {
        return false;
      }
      browser.fullZoom = zoom;
      return true;
    } catch {
      return false;
    }
  };
  if (apply()) {
    return;
  }

  browser.addEventListener("load", () => apply(), { once: true });
  let attempts = 0;
  const retry = () => {
    attempts++;
    if (!browser.isConnected || apply() || attempts >= 60) {
      return;
    }
    globalThis.requestAnimationFrame(retry);
  };
  globalThis.requestAnimationFrame(retry);
}

function applyPanelZoomWhenReady(panelId: string, zoom: number): void {
  let attempts = 0;
  const applyWhenReady = () => {
    attempts++;
    const browser = document.getElementById(
      `sidebar-panel-${panelId}`,
    ) as unknown as
      | ChromePanelBrowser
      | null;
    if (browser) {
      applyZoomWhenReady(browser, zoom);
    } else if (attempts < 60) {
      globalThis.requestAnimationFrame(applyWhenReady);
    }
  };
  globalThis.requestAnimationFrame(applyWhenReady);
}

export function ChromeSiteBrowser({ id, url, zoomLevel }: Panel) {
  const panel = STATIC_PANEL_DATA[url as keyof typeof STATIC_PANEL_DATA];
  const zoom = zoomLevel ?? panel.defaultFullZoom;
  if (zoom) {
    applyPanelZoomWhenReady(id, zoom);
  }
  return (
    <xul:browser
      id={`sidebar-panel-${id}`}
      class="sidebar-panel-browser"
      flex="1"
      xmlns="http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul"
      disablehistory="true"
      disablefullscreen="true"
      tooltip="aHTMLTooltip"
      autoscroll="false"
      disableglobalhistory="true"
      messagemanagergroup="browsers"
      autocompletepopup="PopupAutoComplete"
      {...(panel.url?.startsWith("http")
        ? {
          type: "content",
          remote: "true",
          maychangeremoteness: "true",
        }
        : {})}
      src={panel.url}
    />
  );
}
