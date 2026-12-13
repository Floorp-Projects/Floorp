/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { CPanelSidebar } from "./panel-sidebar.tsx";
import { createSignal, Show } from "solid-js";
import type { Panel } from "../utils/type.ts";
import { ContextMenuUtils } from "#features-chrome/utils/context-menu.tsx";
import { createRoot, getOwner, type Owner, runWithOwner } from "solid-js";
import i18next from "i18next";
import { addI18nObserver } from "#i18n/config-browser-chrome.ts";
import { temporaryWebPanelConfig } from "../temporary/config.ts";
import {
  classifyClipboardText,
  readClipboardText,
} from "../temporary/input.ts";

const translationKeys = {
  unload: "panelSidebar.contextMenu.unload",
  mute: "panelSidebar.contextMenu.mute",
  changeZoom: "panelSidebar.contextMenu.changeZoom",
  zoomIn: "panelSidebar.contextMenu.zoomIn",
  zoomOut: "panelSidebar.contextMenu.zoomOut",
  resetZoom: "panelSidebar.contextMenu.resetZoom",
  changeUA: "panelSidebar.contextMenu.changeUA",
  delete: "panelSidebar.contextMenu.delete",
  openCurrentPage: "panelSidebar.temporary.openCurrentPage",
  openClipboard: "panelSidebar.temporary.openClipboard",
};

const getTranslations = () => ({
  unload: i18next.t(translationKeys.unload),
  mute: i18next.t(translationKeys.mute),
  changeZoom: i18next.t(translationKeys.changeZoom),
  zoomIn: i18next.t(translationKeys.zoomIn),
  zoomOut: i18next.t(translationKeys.zoomOut),
  resetZoom: i18next.t(translationKeys.resetZoom),
  changeUA: i18next.t(translationKeys.changeUA),
  delete: i18next.t(translationKeys.delete),
  openCurrentPage: i18next.t(translationKeys.openCurrentPage),
  openClipboard: i18next.t(translationKeys.openClipboard),
});

export const [contextPanel, setContextPanel] = createSignal<Panel | null>(null);

export class SidebarContextMenuElem {
  ctx: CPanelSidebar;
  constructor(ctx: CPanelSidebar) {
    this.ctx = ctx;
    const owner: Owner | null = getOwner();
    const exec = () =>
      ContextMenuUtils.addToolbarContentMenuPopupSet(() =>
        this.sidebarContextMenu()
      );
    if (owner) runWithOwner(owner, exec);
    else createRoot(exec);
  }

  public contextPanelId: string | null = null;

  private getPanelByOriginalTarget(target: XULElement | null) {
    if (!target) {
      return;
    }

    let currentElement: Element | null = target as unknown as Element;
    let panelId: string | undefined;

    for (let i = 0; i < 10 && currentElement && !panelId; i++) {
      panelId = currentElement.getAttribute("data-panel-id") || undefined;

      if (!panelId && currentElement.parentElement) {
        currentElement = currentElement.parentElement;
      }
    }

    if (!panelId) {
      return;
    }

    const gPanelSidebar = this.ctx;
    return gPanelSidebar.getPanelData(panelId);
  }

  private handlePopupShowing(e: Event) {
    if (!e.explicitOriginalTarget) {
      return;
    }

    const panel = this.getPanelByOriginalTarget(
      e.explicitOriginalTarget as XULElement,
    ) ?? contextPanel();

    if (!panel) {
      return;
    }

    setContextPanel(panel);
    const unloadMenu = document.getElementById(
      "unloadWebpanelMenu",
    ) as XULElement | null;
    if (unloadMenu) {
      unloadMenu.hidden = this.ctx.isTemporaryPanel(panel.id);
    }
    const mediaSeparator = document.querySelector(
      '[data-floorp-context-menu-key="floorp.webpanel.separator-media"]',
    ) as XULElement | null;
    if (mediaSeparator) {
      mediaSeparator.hidden = this.ctx.isTemporaryPanel(panel.id);
    }
  }

  private handlePopupHiding() {
    setTimeout(() => {
      setContextPanel(null);
    }, 0);
  }

  private safeExecuteCommand(callback: () => void) {
    try {
      callback();
    } catch (error) {
      console.error("Command execution error:", error);
    } finally {
      if (typeof document !== "undefined" && document) {
        const contextMenu = document.getElementById("webpanel-context");
        if (contextMenu) {
          // @ts-expect-error - Fix type error
          contextMenu.hidePopup();
        }
      }
    }
  }

  private handleUnloadCommand() {
    const gPanelSidebar = this.ctx;
    const panelId = contextPanel()?.id;
    if (panelId) {
      this.safeExecuteCommand(() => {
        if (gPanelSidebar.isTemporaryPanel(panelId)) {
          gPanelSidebar.deletePanel(panelId);
        } else {
          gPanelSidebar.unloadPanel(panelId);
        }
      });
    }
  }

  private handleDeleteCommand() {
    const gPanelSidebar = this.ctx;
    const panelId = contextPanel()?.id;
    if (panelId) {
      this.safeExecuteCommand(() => {
        gPanelSidebar.deletePanel(panelId);
      });
    }
  }

  private handleMuteCommand() {
    const gPanelSidebar = this.ctx;
    const panelId = contextPanel()?.id;
    if (panelId) {
      this.safeExecuteCommand(() => {
        gPanelSidebar.mutePanel(panelId);
      });
    }
  }

  private handleChangeZoomLevelCommand(type: "in" | "out" | "reset") {
    const gPanelSidebar = this.ctx;
    const panelId = contextPanel()?.id;
    if (panelId) {
      this.safeExecuteCommand(() => {
        gPanelSidebar.changeZoomLevel(panelId, type);
      });
    }
  }

  private handleChangeUserAgentCommand() {
    const gPanelSidebar = this.ctx;
    const panelId = contextPanel()?.id;
    if (panelId) {
      this.safeExecuteCommand(() => {
        gPanelSidebar.changeUserAgent(panelId);
      });
    }
  }

  private selectedTabUserContextId(): number {
    return Number(
      globalThis.gBrowser?.selectedTab?.getAttribute?.("usercontextid") ?? 0,
    );
  }

  private async openCurrentPageInTemporaryPanel(): Promise<void> {
    const url = globalThis.gBrowser?.currentURI?.spec;
    if (!url || !temporaryWebPanelConfig().enabled) {
      return;
    }
    await this.ctx.openTemporaryPanelFromUrl(
      url,
      "current-page",
      this.selectedTabUserContextId(),
    );
  }

  private async openClipboardInTemporaryPanel(): Promise<void> {
    if (!temporaryWebPanelConfig().enabled) {
      return;
    }
    const input = classifyClipboardText(readClipboardText());
    if (input.kind === "url") {
      await this.ctx.openTemporaryPanelFromUrl(
        input.value,
        "clipboard-url",
      );
    } else if (input.kind === "text") {
      await this.ctx.openTemporaryPanelFromText(input.value);
    }
  }

  private sidebarContextMenu() {
    const [texts, setTexts] = createSignal(getTranslations());

    addI18nObserver(() => {
      setTexts(getTranslations());
    });

    return (
      <xul:popupset>
        <xul:menupopup
          id="webpanel-context"
          onPopupShowing={(e) => this.handlePopupShowing(e)}
          onPopupHiding={() => this.handlePopupHiding()}
        >
          <xul:menuitem
            id="unloadWebpanelMenu"
            data-floorp-context-menu-key="floorp.webpanel.unload"
            class="needLoadedWebpanel"
            label={texts().unload}
            accesskey="U"
            onCommand={() => this.handleUnloadCommand()}
          />
          <Show when={contextPanel()?.type === "web"}>
            <xul:menuseparator
              data-floorp-context-menu-key="floorp.webpanel.separator-media"
              class="context-webpanel-separator"
            />
            <xul:menuitem
              id="muteMenu"
              data-floorp-context-menu-key="floorp.webpanel.mute"
              class="needLoadedWebpanel"
              label={texts().mute}
              accesskey="M"
              onCommand={() => this.handleMuteCommand()}
            />
            <xul:menu
              id="changeZoomLevelMenu"
              data-floorp-context-menu-key="floorp.webpanel.zoom"
              class="needLoadedWebpanel needRunningExtensionsPanel"
              label={texts().changeZoom}
              accesskey="Z"
            >
              <xul:menupopup id="changeZoomLevelPopup">
                <xul:menuitem
                  id="zoomInMenu"
                  data-floorp-context-menu-key="floorp.webpanel.zoom-in"
                  label={texts().zoomIn}
                  accesskey="I"
                  onCommand={() => this.handleChangeZoomLevelCommand("in")}
                />
                <xul:menuitem
                  id="zoomOutMenu"
                  data-floorp-context-menu-key="floorp.webpanel.zoom-out"
                  label={texts().zoomOut}
                  accesskey="O"
                  onCommand={() => this.handleChangeZoomLevelCommand("out")}
                />
                <xul:menuitem
                  id="resetZoomMenu"
                  data-floorp-context-menu-key="floorp.webpanel.zoom-reset"
                  label={texts().resetZoom}
                  accesskey="R"
                  onCommand={() => this.handleChangeZoomLevelCommand("reset")}
                />
              </xul:menupopup>
            </xul:menu>
            <xul:menuitem
              id="changeUAWebpanelMenu"
              data-floorp-context-menu-key="floorp.webpanel.change-user-agent"
              label={texts().changeUA}
              accesskey="R"
              onCommand={() => this.handleChangeUserAgentCommand()}
            />
          </Show>
          <xul:menuseparator
            data-floorp-context-menu-key="floorp.webpanel.separator-delete"
            class="context-webpanel-separator"
          />
          <xul:menuitem
            id="deleteWebpanelMenu"
            data-floorp-context-menu-key="floorp.webpanel.delete"
            label={texts().delete}
            accesskey="D"
            onCommand={() => this.handleDeleteCommand()}
          />
        </xul:menupopup>
        <xul:menupopup id="temporary-webpanel-launcher-context">
          <xul:menuitem
            id="temporaryWebpanelOpenCurrentPageMenu"
            label={texts().openCurrentPage}
            onCommand={() => void this.openCurrentPageInTemporaryPanel()}
          />
          <xul:menuitem
            id="temporaryWebpanelOpenClipboardMenu"
            label={texts().openClipboard}
            onCommand={() => void this.openClipboardInTemporaryPanel()}
          />
        </xul:menupopup>
      </xul:popupset>
    );
  }
}
