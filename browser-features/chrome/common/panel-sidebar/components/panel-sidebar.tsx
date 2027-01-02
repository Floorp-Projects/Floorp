/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { render } from "@nora/solid-xul";
import { createRoot, getOwner, type Owner, runWithOwner } from "solid-js";
import { ChromeSiteBrowser } from "../browsers/chrome-site-browser.tsx";
import { ExtensionSiteBrowser } from "../browsers/extension-site-browser.tsx";
import { WebSiteBrowser } from "../browsers/web-site-browser.tsx";
import {
  isFloating,
  isPanelSidebarEnabled,
  isPanelSidebarHoverPreview,
  panelSidebarConfig,
  panelSidebarData,
  selectedPanelId,
  setIsPanelSidebarHoverOpen,
  setIsPanelSidebarHoverPreview,
  setPanelSidebarData,
  setSelectedPanelId,
} from "../data/data.ts";
import type { Panel } from "../utils/type.ts";
import {
  hasBadgeStartupConsent,
  panelLoadIdentity,
  updatePanelLoadIntent,
} from "../utils/panel-load.ts";
import { createEffect, createSignal } from "solid-js";
import { getExtensionSidebarAction } from "../extension-panels.ts";
import { getWebPanelChromeWindow } from "../utils/web-panel-browser.ts";
import {
  isSupportedUnreadBadgeDocument,
  supportsUnreadBadge,
} from "../utils/unread-badge.ts";
import { WebsitePanel } from "../website-panel-window-parent.ts";

/** Check whether the panel can remain loaded for badge updates. */
function shouldLoadPanelForBadges(panel: Panel | undefined): boolean {
  if (
    panel?.type !== "web" || !hasBadgeStartupConsent(panel) ||
    !supportsUnreadBadge(panel.url ?? "")
  ) return false;

  const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
    "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  );
  return !PrivateBrowsingUtils.isWindowPrivate(window);
}

export class CPanelSidebar {
  private readonly badgeControlsSignal = createSignal(
    new Map<string, {
      visible: () => boolean;
      clear: () => void;
    }>(),
  );
  public readonly unreadBadgeControls = this.badgeControlsSignal[0];
  public readonly setUnreadBadgeControls = this.badgeControlsSignal[1];
  private panelLoads = new Map<
    string,
    { identity: string; startupOnly: boolean; explicitlyOpened: boolean }
  >();
  private panelDisposers: Map<string, () => void> = new Map();
  private get parentElement() {
    return document?.getElementById("panel-sidebar-browser-box") as unknown as
      | XULElement
      | undefined;
  }

  private get sidebarElement() {
    return document?.getElementById("panel-sidebar-box") as unknown as
      | XULElement
      | undefined;
  }

  private get browsers() {
    return document?.querySelectorAll(".sidebar-panel-browser") as
      | NodeListOf<XULElement>
      | undefined;
  }

  constructor() {
    this.owner = getOwner();
    const exec = () => {
      createEffect(() => {
        const panels = panelSidebarData();
        const enabled = isPanelSidebarEnabled();
        // Stop deleted, replaced, and no-longer-authorized background hosts in
        // every owning window, including children still initializing.
        for (const [id, load] of this.panelLoads) {
          const panel = panels.find((item) => item.id === id);
          if (
            !panel || panelLoadIdentity(panel) !== load.identity ||
            (load.startupOnly && (!enabled || !shouldLoadPanelForBadges(panel)))
          ) {
            const reopen = load.explicitlyOpened && !load.startupOnly &&
              !!panel && enabled &&
              selectedPanelId() === id;
            this.unloadPanel(id);
            // An explicit settings edit refreshes the foreground destination
            // without dismissing the user's open sidebar.
            if (reopen) this.openPanel(id);
          }
        }
      });
      createEffect(() => {
        // Only clear selection marker from sidebar panels (not workspaces).
        const currentCheckedPanels = Array.from(
          document?.querySelectorAll(
            ".panel-sidebar-panel[data-checked][data-panel-id]",
          ) ?? [],
        );
        // Use forEach instead of map to avoid type error
        (currentCheckedPanels as XULElement[]).forEach((panel) => {
          panel.removeAttribute("data-checked");
        });

        const currentPanel = this.getPanelData(selectedPanelId() ?? "");
        if (currentPanel) {
          document
            // Select by data-panel-id to avoid touching workspace entries.
            ?.querySelector(
              `.panel-sidebar-panel[data-panel-id="${currentPanel.id}"]`,
            )
            ?.setAttribute("data-checked", "true");
        }
      });
    };
    if (this.owner) runWithOwner(this.owner, exec);
    else createRoot(exec);
  }

  private owner: Owner | null = null;

  public getBrowserElement(id: string) {
    return document?.getElementById(`sidebar-panel-${id}`) as unknown as
      | (XULElement & {
        contentWindow: Window;
        goBack: () => void;
        goForward: () => void;
        goIndex: () => void;
        reload: () => void;
        toggleMute: () => void;
      })
      | undefined;
  }

  public getPanelData(id: string): Panel | undefined {
    return panelSidebarData().find((panel) => panel.id === id);
  }

  private createBrowserComponent(panel: Panel, startupOnly: boolean) {
    if (panel.type === "web") {
      return <WebSiteBrowser {...panel} startupOnly={startupOnly} />;
    }
    const components = {
      web: WebSiteBrowser,
      extension: ExtensionSiteBrowser,
      static: ChromeSiteBrowser,
    };

    const BrowserComponent = components[panel.type];
    if (!BrowserComponent) {
      throw new Error(`Unsupported panel type: ${panel.type}`);
    }

    return <BrowserComponent {...panel} />;
  }

  private resetBrowsersFlex(): void {
    if (this.browsers) {
      for (const browser of this.browsers as Iterable<XULElement>) {
        (browser as XULElement).removeAttribute("flex");
      }
    }
  }

  private renderBrowserComponent(
    panel: Panel,
    startupOnly = false,
    explicitlyOpened = !startupOnly,
  ): void {
    this.panelLoads.set(panel.id, {
      identity: panelLoadIdentity(panel),
      startupOnly,
      explicitlyOpened,
    });
    if (!this.parentElement) {
      throw new Error("Parent element not found");
    }

    // Dispose previous root for this panel if it exists (safety for re-renders)
    const prevDispose = this.panelDisposers.get(panel.id);
    if (prevDispose) {
      try {
        prevDispose();
      } catch (e) {
        console.warn("panel dispose failed", e);
      }
      this.panelDisposers.delete(panel.id);
    }

    const exec = () => {
      const dispose = render(
        () => this.createBrowserComponent(panel, startupOnly),
        this.parentElement as XULElement,
        {
          hotCtx: import.meta.hot,
        },
      );
      if (typeof dispose === "function") {
        this.panelDisposers.set(panel.id, dispose);
      }
    };
    if (this.owner) runWithOwner(this.owner, exec);
    else createRoot(exec);

    this.initBrowser(panel);
  }

  private initBrowser(panel: Panel) {
    if (panel.type === "extension") {
      const browser = this.getBrowserElement(panel.id) as XULElement & {
        contentWindow: Window;
      };

      if (!browser) {
        throw new Error("Browser element not found");
      }

      if (!panel.extensionId) {
        throw new Error("Extension ID not found");
      }

      const sidebarAction = getExtensionSidebarAction(panel.extensionId);

      browser.addEventListener("DOMContentLoaded", () => {
        browser.contentWindow.loadPanel(
          panel.extensionId,
          sidebarAction.default_panel,
          "sidebar",
        );
      });
    }
  }

  public changePanel(panelId: string): void {
    const wasPreview = isPanelSidebarHoverPreview();
    setIsPanelSidebarHoverPreview(false);
    setIsPanelSidebarHoverOpen(false);
    // Clicking a preview pins it, including a preview that has retracted.
    if (wasPreview && panelId === selectedPanelId()) {
      this.openPanel(panelId);
      return;
    }
    if (panelId === selectedPanelId()) {
      this.closePanel();
      return;
    }

    this.openPanel(panelId);
  }

  /** Hide the selected panel, unloading it when required. */
  public closePanel(): void {
    const panelId = selectedPanelId();
    setIsPanelSidebarHoverPreview(false);
    setIsPanelSidebarHoverOpen(false);
    setSelectedPanelId(null);
    if (!panelId || !panelSidebarConfig().autoUnload) return;
    const panel = this.getPanelData(panelId);
    if (!panel?.url || !shouldLoadPanelForBadges(panel)) {
      this.unloadPanel(panelId);
      return;
    }
    // Approval for a panel does not follow it to unrelated documents.
    const browser = getWebPanelChromeWindow(panelId)
      ?.floorpWebPanelContentBrowser;
    const page = browser?.browsingContext?.currentWindowGlobal;
    const uri = page?.documentURI;
    const principal = page?.documentPrincipal;
    if (
      !uri || page?.isClosed || !principal?.isContentPrincipal ||
      principal.userContextId !== (panel.userContextId ?? 0) ||
      !principal.isSameOrigin(uri) ||
      !isSupportedUnreadBadgeDocument(panel.url, uri.spec) ||
      !isSupportedUnreadBadgeDocument(
        panel.url,
        browser?.currentURI?.spec ?? "",
      )
    ) {
      const pending = !uri || uri.spec === "about:blank" ||
        uri.spec.startsWith("about:neterror");
      this.unloadPanel(panelId);
      // Close during initialization: start only the approved URL in a clean host.
      if (pending) this.preloadBadgePanel(panel);
      return;
    }
    const load = this.panelLoads.get(panelId);
    if (load) load.startupOnly = true;
    this.getBrowserElement(panelId)?.setAttribute(
      "data-panel-background-only",
      "true",
    );
  }

  public openPanel(panelId: string, preview = false): void {
    const panel = this.getPanelData(panelId);
    if (!panel) {
      throw new Error(`Panel not found: ${panelId}`);
    }

    // A timed-out background child cannot recover by being made visible.
    // Retry only on an explicit open, never during polling or hover.
    if (
      !preview &&
      this.getBrowserElement(panelId)?.hasAttribute("data-panel-init-failed")
    ) {
      this.unloadPanel(panelId);
    }
    setSelectedPanelId(panelId);
    this.setSidebarWidth(panel);
    this.resetBrowsersFlex();
    this.showPanel(panel, preview);
  }

  /** Reveal the existing browser or create one for the selected panel. */
  public showPanel(panel: Panel, preview = false): void {
    const browser = this.getBrowserElement(panel.id);
    if (browser) {
      const load = this.panelLoads.get(panel.id);
      if (load) updatePanelLoadIntent(load, preview);
      if (!preview) {
        browser.setAttribute("data-panel-background-only", "false");
      }
      browser.removeAttribute("hidden");
      browser.setAttribute("flex", "1");
      return;
    }
    this.renderBrowserComponent(panel, false, !preview);
  }

  /** Start opted-in messaging panels without opening them. */
  public preloadBadgePanels(): void {
    if (!this.parentElement) return;

    for (const panel of panelSidebarData()) {
      if (
        !shouldLoadPanelForBadges(panel) || this.getBrowserElement(panel.id)
      ) {
        continue;
      }
      this.preloadBadgePanel(panel);
    }
  }

  private preloadBadgePanel(panel: Panel): void {
    this.renderBrowserComponent(panel, true);
    const browser = this.getBrowserElement(panel.id);
    browser?.setAttribute("hidden", "true");
    browser?.removeAttribute("flex");
  }

  public saveCurrentSidebarWidth() {
    // Floating dimensions belong to panelSidebarConfig, never to panel.width.
    if (isFloating()) return;
    const panelId = selectedPanelId();
    // Persist the rendered size only after a completed, visible docked resize.
    const currentWidth = this.sidebarElement?.getBoundingClientRect().width;
    if (panelId && currentWidth && Number.isFinite(currentWidth)) {
      const width = Math.round(currentWidth);
      if (this.getPanelData(panelId)?.width === width) {
        return;
      }
      setPanelSidebarData((prev) =>
        prev.map((panel) => panel.id === panelId ? { ...panel, width } : panel)
      );
    }
  }

  public setSidebarWidth(panel: Panel) {
    const config = panelSidebarConfig();
    const dockedWidth = panel.width !== 0 ? panel.width : config.globalWidth;
    const width = isFloating()
      ? config.floatingWidth ?? dockedWidth
      : dockedWidth;
    this.sidebarElement?.style.setProperty(
      "width",
      `${width}px`,
    );
  }

  public openInMainWindow(panelId: string) {
    const url = this.getPanelData(panelId)?.url ?? "";
    const userContextId = this.getPanelData(panelId)?.userContextId ??
      undefined;
    globalThis.gBrowser.addTab(url, {
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
      inBackground: false,
      userContextId: userContextId,
    });
  }

  /** Unload the panel and remove its settings. */
  public deletePanel(panelId: string) {
    this.unloadPanel(panelId);
    setPanelSidebarData((prev) => prev.filter((p) => p.id !== panelId));
  }

  /** Dispose the requested browser and clear selection only if it was selected. */
  public unloadPanel(panelId: string) {
    this.panelLoads.delete(panelId);
    // Cleanup Solid root for this panel if present
    const dispose = this.panelDisposers.get(panelId);
    if (dispose) {
      try {
        dispose();
      } catch (e) {
        console.warn("panel dispose failed", e);
      }
      this.panelDisposers.delete(panelId);
    }

    const browser = this.getBrowserElement(panelId);
    if (browser) {
      browser.remove();
    }

    if (selectedPanelId() === panelId) setSelectedPanelId(null);
  }

  public mutePanel(panelId: string) {
    const gWebsitePanel = WebsitePanel.getInstance();
    gWebsitePanel.toggleMutePanel(panelId);
  }

  public changeZoomLevel(panelId: string, type: "in" | "out" | "reset") {
    const gWebsitePanel = WebsitePanel.getInstance();

    switch (type) {
      case "in":
        gWebsitePanel.zoomInPanel(panelId);
        break;
      case "out":
        gWebsitePanel.zoomOutPanel(panelId);
        break;
      case "reset":
        gWebsitePanel.resetZoomLevelPanel(panelId);
        break;
    }
  }

  public changeUserAgent(panelId: string) {
    const panel = this.getPanelData(panelId);
    if (!panel) {
      throw new Error(`Panel not found: ${panelId}`);
    }

    // Toggle the userAgent property for the specified panel
    setPanelSidebarData((prev) =>
      prev.map((p) => p.id === panelId ? { ...p, userAgent: !p.userAgent } : p)
    );

    // Unload and reload the panel to apply the new user agent
    this.unloadPanel(panelId);
    this.changePanel(panelId);
  }
}
