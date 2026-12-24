/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { onCleanup } from "solid-js";
import {
  PRODUCTION_NOTES_URL,
  STATIC_PANEL_DATA,
} from "../data/static-panels.ts";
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

const EDIT_COMMAND_IDS = new Set([
  "cmd_undo",
  "cmd_redo",
  "cmd_cut",
  "cmd_copy",
  "cmd_paste",
  "cmd_pasteNoFormatting",
  "cmd_delete",
  "cmd_selectAll",
]);

export function isNotesPanel(url: string | null | undefined): boolean {
  return url === "floorp//notes";
}

export function isProductionNotesPanel(
  url: string | null | undefined,
  panelUrl: string | null | undefined,
): boolean {
  return isNotesPanel(url) &&
    panelUrl === PRODUCTION_NOTES_URL;
}

type EditCommandController = {
  doCommand(command: string): void;
};

type PanelBrowserWithControllers = XULElement & {
  isRemoteBrowser?: boolean;
  browsingContext?: {
    currentWindowGlobal?: {
      getActor(name: "Controllers"): EditCommandController | null;
    };
  };
};

function getControllersActor(
  browser: PanelBrowserWithControllers,
): EditCommandController | null {
  try {
    return browser.browsingContext?.currentWindowGlobal?.getActor(
      "Controllers",
    ) ?? null;
  } catch {
    return null;
  }
}

export function handlePanelBrowserEditCommand(
  panelId: string,
  event: Event,
): void {
  const target = event.target as XULElement | null;
  if (!target || !EDIT_COMMAND_IDS.has(target.id)) return;

  const contextMenu = globalThis.gContextMenu as
    | { browser?: unknown }
    | undefined;
  const browser = contextMenu?.browser as
    | PanelBrowserWithControllers
    | undefined;
  if (browser?.id !== `sidebar-panel-${panelId}`) return;

  if (browser.isRemoteBrowser) {
    const controller = getControllersActor(browser);
    if (!controller) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    controller.doCommand(target.id);
    return;
  }

  (browser as unknown as HTMLElement).focus();
}

// Native edit commands normally resolve through chrome focus, which stays on
// the main browser while the Notes context menu is open. Remote panel browsers
// also need command forwarding because focus restoration happens too late.
export function installContextMenuEditCommandBridge(panelId: string): void {
  const onCommand = (event: Event) =>
    handlePanelBrowserEditCommand(panelId, event);
  document.addEventListener("command", onCommand, true);
  onCleanup(() => document.removeEventListener("command", onCommand, true));
}

export function ChromeSiteBrowser({ id, url, zoomLevel }: Panel) {
  const panel = STATIC_PANEL_DATA[url as keyof typeof STATIC_PANEL_DATA];
  const zoom = zoomLevel ?? panel.defaultFullZoom;
  const isProductionNotes = isProductionNotesPanel(url, panel.url);
  if (isNotesPanel(url)) {
    installContextMenuEditCommandBridge(id);
  }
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
        : isProductionNotes
        ? { type: "content" }
        : {})}
      src={panel.url}
    />
  );
}
