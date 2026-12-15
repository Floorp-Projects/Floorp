/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { render } from "@nora/solid-xul";
import {
  type Accessor,
  batch,
  createEffect,
  createRoot,
  createSignal,
  getOwner,
  onCleanup,
  type Owner,
  runWithOwner,
} from "solid-js";
import { ChromeSiteBrowser } from "../browsers/chrome-site-browser.tsx";
import { ExtensionSiteBrowser } from "../browsers/extension-site-browser.tsx";
import { WebSiteBrowser } from "../browsers/web-site-browser.tsx";
import {
  isFloating,
  isPanelSidebarEnabled,
  isPanelSidebarHoverPreview,
  isPanelSidebarVisible,
  panelSidebarConfig,
  panelSidebarData,
  selectedPanelId,
  setIsPanelSidebarHoverOpen,
  setIsPanelSidebarHoverPreview,
  setPanelSidebarData,
  setSelectedPanelId,
} from "../data/data.ts";
import type { Panel } from "../utils/type.ts";
import { getExtensionSidebarAction } from "../extension-panels.ts";
import { WebsitePanel } from "../website-panel-window-parent.ts";
import type { TemporaryWebPanelInstance } from "#modules/common/temporary-web-panel-types.ts";
import { temporaryWebPanelConfig } from "../temporary/config.ts";
import { isHttpOrHttpsURLSpec } from "../temporary/input.ts";
import { getTemporaryWebPanelRegistry } from "../temporary/runtime.ts";
import { resolveSearchTarget } from "../temporary/search.ts";
import { applyUrlTemplate } from "../temporary/template.ts";
import { createFormPostDataStream } from "../utils/web-panel-browser.ts";
import { isPanelSidebarVisibilitySuppressed } from "../utils/visibility-suppression.ts";

function canOpenTemporaryPanel(): boolean {
  return temporaryWebPanelConfig().enabled && isPanelSidebarEnabled() &&
    !isPanelSidebarVisibilitySuppressed();
}

export class CPanelSidebar {
  private panelDisposers: Map<string, () => void> = new Map();
  private temporaryPanelSignal = createSignal<TemporaryWebPanelInstance | null>(
    null,
  );
  private temporaryOpenSequence = 0;
  private wasPanelSidebarVisible = false;

  public get temporaryPanelInstance(): Accessor<
    TemporaryWebPanelInstance | null
  > {
    return this.temporaryPanelSignal[0];
  }

  private get setTemporaryPanelInstance() {
    return this.temporaryPanelSignal[1];
  }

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
      this.setupTemporaryPanelLifecycle();
    };
    if (this.owner) runWithOwner(this.owner, exec);
    else createRoot(exec);
  }

  private owner: Owner | null = null;

  private setupTemporaryPanelLifecycle(): void {
    const registry = getTemporaryWebPanelRegistry();
    const unsubscribeClose = registry.onCloseRequest((panelId) => {
      if (this.temporaryPanelInstance()?.id === panelId) {
        this.destroyTemporaryPanel();
      }
    });
    onCleanup(unsubscribeClose);
    const visibilityObserver = new MutationObserver(() => {
      if (
        isPanelSidebarVisibilitySuppressed() && this.temporaryPanelInstance()
      ) {
        this.destroyTemporaryPanel();
      }
    });
    visibilityObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [
        "inDOMFullscreen",
        "inFullscreen",
        "macOSNativeFullscreen",
        "chromehidden",
        "invisibleBMS",
      ],
    });
    onCleanup(() => visibilityObserver.disconnect());
    onCleanup(() => {
      try {
        this.destroyTemporaryPanel();
      } catch (error) {
        console.warn("[TemporaryWebPanel] Owner cleanup failed", error);
      } finally {
        registry.removeForOwner(this);
      }
    });

    createEffect(() => {
      const enabled = isPanelSidebarEnabled();
      const visible = enabled && isPanelSidebarVisible();
      const instance = this.temporaryPanelInstance();
      if (!instance) {
        this.wasPanelSidebarVisible = visible;
        return;
      }
      if (
        !temporaryWebPanelConfig().enabled ||
        (this.wasPanelSidebarVisible && !visible)
      ) {
        this.destroyTemporaryPanel();
      }
      this.wasPanelSidebarVisible = visible;
    });
  }

  public isTemporaryPanel(panelId: string): boolean {
    return this.temporaryPanelInstance()?.id === panelId;
  }

  private temporaryInstanceAsPanel(
    instance: TemporaryWebPanelInstance,
  ): Panel {
    return {
      id: instance.id,
      type: "web",
      width: instance.width,
      url: instance.url,
      icon: instance.icon,
      userContextId: instance.userContextId,
      zoomLevel: instance.zoomLevel,
      userAgent: instance.userAgent,
      extensionId: null,
    };
  }

  public openTemporaryPanelFromUrl(
    input: string,
    source: TemporaryWebPanelInstance["source"],
    sourceUserContextId?: number,
  ): boolean {
    const config = temporaryWebPanelConfig();
    if (!canOpenTemporaryPanel() || !input.trim()) {
      return false;
    }

    const sequence = ++this.temporaryOpenSequence;
    let url = input.trim();
    try {
      url = applyUrlTemplate(config.urlTemplate, url);
    } catch (error) {
      console.error("[TemporaryWebPanel] Invalid URL template", error);
      return false;
    }
    if (!isHttpOrHttpsURLSpec(url) || sequence !== this.temporaryOpenSequence) {
      return false;
    }
    return this.openTemporaryPanelTarget({ url }, source, sourceUserContextId);
  }

  public async openTemporaryPanelFromText(
    input: string,
    sourceUserContextId?: number,
  ): Promise<boolean> {
    const config = temporaryWebPanelConfig();
    if (!canOpenTemporaryPanel() || !input.trim()) {
      return false;
    }
    const sequence = ++this.temporaryOpenSequence;
    const target = await resolveSearchTarget(input, config);
    if (!target || sequence !== this.temporaryOpenSequence) {
      return false;
    }
    return this.openTemporaryPanelTarget(target, "text", sourceUserContextId);
  }

  private openTemporaryPanelTarget(
    target: { url: string; postDataBody?: string },
    source: TemporaryWebPanelInstance["source"],
    sourceUserContextId?: number,
  ): boolean {
    const config = temporaryWebPanelConfig();
    if (!canOpenTemporaryPanel()) {
      return false;
    }

    this.destroyTemporaryPanel();

    const container = config.container;
    const userContextId = container.mode === "fixed"
      ? container.userContextId
      : container.mode === "inherit"
      ? sourceUserContextId ?? 0
      : 0;
    const instance: TemporaryWebPanelInstance = {
      id: `floorp-temporary-web-panel-${crypto.randomUUID()}`,
      url: target.url,
      width: config.width,
      icon: config.icon,
      userContextId,
      zoomLevel: config.zoomLevel,
      userAgent: config.userAgent,
      postDataBody: target.postDataBody,
      source,
      createdAt: Date.now(),
    };

    getTemporaryWebPanelRegistry().register(instance, this);
    this.setTemporaryPanelInstance(instance);
    try {
      batch(() => {
        setIsPanelSidebarHoverPreview(false);
        setIsPanelSidebarHoverOpen(false);
        this.openPanel(instance.id);
      });
      return true;
    } catch (error) {
      console.error("[TemporaryWebPanel] Failed to open panel", error);
      this.destroyTemporaryPanel();
      return false;
    }
  }

  public destroyTemporaryPanel(): void {
    const instance = this.temporaryPanelInstance();
    if (!instance) {
      return;
    }
    this.setTemporaryPanelInstance(null);
    this.unloadPanel(instance.id, true);
    getTemporaryWebPanelRegistry().remove(instance.id);
  }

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
    const temporaryPanel = this.temporaryPanelInstance();
    if (temporaryPanel?.id === id) {
      return this.temporaryInstanceAsPanel(temporaryPanel);
    }
    return panelSidebarData().find((panel) => panel.id === id);
  }

  private createBrowserComponent(panel: Panel) {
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

  private renderBrowserComponent(panel: Panel): void {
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
        () => this.createBrowserComponent(panel),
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
    batch(() => {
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
    });
  }

  public closePanel(): void {
    const panelId = selectedPanelId();
    setIsPanelSidebarHoverPreview(false);
    setIsPanelSidebarHoverOpen(false);
    setSelectedPanelId(null);
    if (panelId && panelSidebarConfig().autoUnload) {
      this.unloadPanel(panelId);
    }
  }

  public openPanel(panelId: string): void {
    const panel = this.getPanelData(panelId);
    if (!panel) {
      throw new Error(`Panel not found: ${panelId}`);
    }

    setSelectedPanelId(panelId);
    this.setSidebarWidth(panel);
    this.resetBrowsersFlex();
    this.showPanel(panel);
  }

  public showPanel(panel: Panel): void {
    const browser = this.getBrowserElement(panel.id);
    if (browser) {
      browser.setAttribute("flex", "1");
      return;
    }
    this.renderBrowserComponent(panel);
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
      if (this.isTemporaryPanel(panelId)) {
        const instance = this.temporaryPanelInstance();
        if (instance) {
          instance.width = width;
          getTemporaryWebPanelRegistry().update(panelId, { width });
        }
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
    const postDataBody = this.isTemporaryPanel(panelId)
      ? this.temporaryPanelInstance()?.postDataBody
      : undefined;
    const options: Record<string, unknown> = {
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
      inBackground: false,
      userContextId: userContextId,
    };
    if (postDataBody !== undefined) {
      options.postData = createFormPostDataStream(postDataBody);
    }
    globalThis.gBrowser.addTab(url, options);
  }

  public deletePanel(panelId: string) {
    if (this.isTemporaryPanel(panelId)) {
      this.destroyTemporaryPanel();
      return;
    }
    this.unloadPanel(panelId);
    setPanelSidebarData((prev) => prev.filter((p) => p.id !== panelId));
  }

  public unloadPanel(panelId: string, preserveOtherSelection = false) {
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

    if (!preserveOtherSelection || selectedPanelId() === panelId) {
      setSelectedPanelId(null);
    }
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
    if (this.isTemporaryPanel(panelId)) {
      const instance = this.temporaryPanelInstance();
      if (instance) {
        instance.userAgent = !instance.userAgent;
        getTemporaryWebPanelRegistry().update(panelId, {
          userAgent: instance.userAgent,
        });
      }
    } else {
      setPanelSidebarData((prev) =>
        prev.map((p) =>
          p.id === panelId ? { ...p, userAgent: !p.userAgent } : p
        )
      );
    }

    // Unload and reload the panel to apply the new user agent. Keep this as
    // one reactive transaction so a temporary panel is not treated as closed
    // while its browser is being recreated.
    batch(() => {
      this.unloadPanel(panelId);
      this.changePanel(panelId);
    });
  }
}
