/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { CPanelSidebar } from "./panel-sidebar.tsx";
import { createSignal, Show } from "solid-js";
import { setPanelSidebarData } from "../data/data.ts";
import {
  applyPanelStartupChoice,
  hasBadgeStartupConsent,
  samePanelTarget,
} from "../utils/panel-load.ts";
import { supportsUnreadBadge } from "../utils/unread-badge.ts";
import type { Panel } from "../utils/type.ts";
import { ContextMenuUtils } from "#features-chrome/utils/context-menu.tsx";
import { createRoot, getOwner, type Owner, runWithOwner } from "solid-js";
import i18next from "i18next";
import { addI18nObserver } from "#i18n/config-browser-chrome.ts";

const translationKeys = {
  loadAtStartup: "panelSidebar.contextMenu.loadAtStartupForBadges",
  clearBadge: "panelSidebar.contextMenu.clearBadge",
  clearBadgeHint: "panelSidebar.contextMenu.clearBadgeHint",
  unload: "panelSidebar.contextMenu.unload",
  mute: "panelSidebar.contextMenu.mute",
  changeZoom: "panelSidebar.contextMenu.changeZoom",
  zoomIn: "panelSidebar.contextMenu.zoomIn",
  zoomOut: "panelSidebar.contextMenu.zoomOut",
  resetZoom: "panelSidebar.contextMenu.resetZoom",
  changeUA: "panelSidebar.contextMenu.changeUA",
  delete: "panelSidebar.contextMenu.delete",
};

const getTranslations = () => ({
  loadAtStartup: i18next.t(translationKeys.loadAtStartup),
  clearBadge: i18next.t(translationKeys.clearBadge),
  clearBadgeHint: i18next.t(translationKeys.clearBadgeHint),
  unload: i18next.t(translationKeys.unload),
  mute: i18next.t(translationKeys.mute),
  changeZoom: i18next.t(translationKeys.changeZoom),
  zoomIn: i18next.t(translationKeys.zoomIn),
  zoomOut: i18next.t(translationKeys.zoomOut),
  resetZoom: i18next.t(translationKeys.resetZoom),
  changeUA: i18next.t(translationKeys.changeUA),
  delete: i18next.t(translationKeys.delete),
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
    );

    if (!panel) {
      return;
    }

    setContextPanel(panel);
  }

  private handlePopupHiding() {
    setTimeout(() => {
      setContextPanel(null);
    }, 0);
  }

  private safeExecuteCommand(callback: () => void) {
    try {
      const target = contextPanel();
      const current = target && this.ctx.getPanelData(target.id);
      if (!target || !current || !samePanelTarget(target, current)) return;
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
        gPanelSidebar.unloadPanel(panelId);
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

  /** Build the panel menu from the current panel and its current badge controls. */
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
          <Show
            when={contextPanel()?.type === "web" &&
              supportsUnreadBadge(contextPanel()?.url ?? "")}
          >
            <xul:menuitem
              type="checkbox"
              autocheck="false"
              data-floorp-context-menu-key="floorp.webpanel.load-at-startup-for-badges"
              label={texts().loadAtStartup}
              checked={hasBadgeStartupConsent(contextPanel() ?? undefined)
                ? true
                : undefined}
              onCommand={() =>
                this.safeExecuteCommand(() => {
                  const target = contextPanel();
                  if (!target) return;
                  const enabled = !hasBadgeStartupConsent(target);
                  setPanelSidebarData((panels) =>
                    applyPanelStartupChoice(panels, target, enabled)
                  );
                })}
            />
          </Show>
          <Show
            when={this.ctx.unreadBadgeControls().get(contextPanel()?.id ?? "")}
          >
            {(controls) => (
              <Show when={controls().visible()}>
                <xul:menuitem
                  data-floorp-context-menu-key="floorp.webpanel.clear-badge"
                  label={texts().clearBadge}
                  tooltiptext={texts().clearBadgeHint}
                  onCommand={() =>
                    this.safeExecuteCommand(() => controls()?.clear())}
                />
              </Show>
            )}
          </Show>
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
      </xul:popupset>
    );
  }
}
