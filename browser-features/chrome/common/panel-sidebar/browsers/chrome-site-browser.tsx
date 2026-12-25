/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { STATIC_PANEL_DATA } from "../data/static-panels.ts";
import type { Panel } from "../utils/type.ts";
import type { ChromePanelBrowser } from "./types.ts";

/**
 * Applies zoom after the Gecko browser element exposes its zoom API.
 * The API can be unavailable briefly while the underlying browsing context is initialized.
 */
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

  const applyOnLoad = () => {
    if (apply()) {
      browser.removeEventListener("load", applyOnLoad);
    }
  };
  browser.addEventListener("load", applyOnLoad);
  let attempts = 0;
  const retry = () => {
    attempts++;
    if (!browser.isConnected || apply()) {
      browser.removeEventListener("load", applyOnLoad);
      return;
    }
    if (attempts < 60) {
      globalThis.requestAnimationFrame(retry);
    }
  };
  globalThis.requestAnimationFrame(retry);
}

/**
 * Waits for the panel browser element to be inserted, then initializes its zoom.
 */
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
