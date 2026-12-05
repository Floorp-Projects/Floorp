/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createEffect, createRoot, getOwner, runWithOwner } from "solid-js";
import {
  isFloating,
  isFloatingDragging,
  isPanelSidebarEnabled,
  isPanelSidebarVisible,
  panelSidebarConfig,
  selectedPanelId,
  setIsFloatingDragging,
  setPanelSidebarConfig,
  setSelectedPanelId,
} from "../data/data.ts";
import { STATIC_PANEL_DATA } from "../data/static-panels.ts";
import { isResizeCooldown } from "./floating-splitter.tsx";
import { PanelNavigator } from "../panel-navigator.ts";

const { AppConstants } = ChromeUtils.importESModule(
  "resource://gre/modules/AppConstants.sys.mjs",
);

const FLOATING_DEFAULT_TOP = 100;
const FLOATING_BOTTOM_MARGIN = 20;

/**
 * Calculates the automatic floating height for a browser area height.
 */
export function getFloatingAutoHeight(browserHeight: number): number {
  return Math.max(
    200,
    Math.min(
      browserHeight - FLOATING_DEFAULT_TOP - FLOATING_BOTTOM_MARGIN,
      browserHeight * 0.9,
    ),
  );
}

export class PanelSidebarFloating {
  private static instance: PanelSidebarFloating;
  public static getInstance() {
    if (!PanelSidebarFloating.instance) {
      PanelSidebarFloating.instance = new PanelSidebarFloating();
    }
    return PanelSidebarFloating.instance;
  }

  private resizeObserver: ResizeObserver | null = null;
  private parentHeightTargetId = "browser";
  private userResizedHeight = false;
  private isDraggingHeader = false;
  private floatingSetupFrame: number | undefined;

  constructor() {
    const owner = getOwner();
    const exec1 = () => {
      createEffect(() => {
        const floating = isFloating();
        const enabled = isPanelSidebarEnabled();
        if (floating && enabled) {
          this.scheduleFloatingSetup();
        } else {
          this.teardownFloatingState();
        }
      });
    };

    const exec2 = () => {
      createEffect(() => {
        const position = panelSidebarConfig().position_start;
        if (position) {
          document
            ?.getElementById("panel-sidebar-box")
            ?.setAttribute("data-floating-splitter-side", "start");
        } else {
          document
            ?.getElementById("panel-sidebar-box")
            ?.setAttribute("data-floating-splitter-side", "end");
        }
      });
    };

    const exec3 = () => {
      createEffect(() => {
        const panelId = selectedPanelId();
        if (!panelId || !isFloating() || !isPanelSidebarEnabled()) return;
        requestAnimationFrame(() => {
          if (
            selectedPanelId() === panelId && isFloating() &&
            isPanelSidebarEnabled()
          ) {
            if (!this.userResizedHeight) {
              this.applyHeightToSidebarBox();
            }
            this.applyStoredPositionToSidebarBox();
          }
        });
      });
    };

    if (owner) {
      runWithOwner(owner, exec1);
      runWithOwner(owner, exec2);
      runWithOwner(owner, exec3);
    } else {
      createRoot(exec1);
      createRoot(exec2);
      createRoot(exec3);
    }
  }

  private scheduleFloatingSetup() {
    if (this.floatingSetupFrame !== undefined) {
      cancelAnimationFrame(this.floatingSetupFrame);
    }
    this.floatingSetupFrame = requestAnimationFrame(() => {
      this.floatingSetupFrame = undefined;
      if (!isFloating() || !isPanelSidebarEnabled()) return;
      if (!document?.getElementById("panel-sidebar-box")) return;
      if (!this.userResizedHeight) {
        this.applyHeightToSidebarBox();
      }
      this.resizeObserver?.disconnect();
      this.initResizeObserver();
      this.initDragHeader();
      this.applyStoredPositionToSidebarBox();
      document.removeEventListener("mousedown", this.handleOutsideClick, true);
      document.addEventListener("mousedown", this.handleOutsideClick, true);
    });
  }

  private teardownFloatingState() {
    if (this.floatingSetupFrame !== undefined) {
      cancelAnimationFrame(this.floatingSetupFrame);
      this.floatingSetupFrame = undefined;
    }
    this.removeFloatingStyles();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    document?.removeEventListener(
      "mousedown",
      this.handleOutsideClick,
      true,
    );
    this.userResizedHeight = false;
    this.restoreActivePanel();
  }

  private initResizeObserver() {
    const tabbrowserTabboxElem = document?.getElementById(
      this.parentHeightTargetId,
    );
    const sidebarBox = document?.getElementById("panel-sidebar-box");

    if (!tabbrowserTabboxElem || !sidebarBox) {
      return;
    }

    this.resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (
          entry.target.id !== this.parentHeightTargetId || !isFloating() ||
          !isPanelSidebarVisible()
        ) {
          continue;
        }
        if (!this.userResizedHeight) {
          this.applyHeightToSidebarBox();
        }
        if (!isFloatingDragging()) {
          this.applyStoredPositionToSidebarBox();
        }
      }
    });

    this.resizeObserver.observe(tabbrowserTabboxElem);

    sidebarBox.addEventListener("mousedown", (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      const isResizer = target.classList.contains("floating-splitter-side") ||
        target.classList.contains("floating-splitter-vertical") ||
        target.classList.contains("floating-splitter-corner");

      if (isResizer) {
        this.userResizedHeight = true;
        const startLeft = Number.parseInt(
          sidebarBox.style.getPropertyValue("left") || "0",
          10,
        );
        const startTop = Number.parseInt(
          sidebarBox.style.getPropertyValue("top") || "0",
          10,
        );

        const onMouseUp = () => {
          const left = Number.parseInt(
            sidebarBox.style.getPropertyValue("left") || "0",
            10,
          );
          const top = Number.parseInt(
            sidebarBox.style.getPropertyValue("top") || "0",
            10,
          );
          this.saveCurrentSidebarSize({
            left: left !== startLeft,
            top: top !== startTop,
          });
          document?.removeEventListener("mouseup", onMouseUp);
        };

        document?.addEventListener("mouseup", onMouseUp);
      }
    });
  }

  private initDragHeader() {
    const header = document?.getElementById(
      "panel-sidebar-header",
    ) as unknown as XULElement;
    const sidebarBox = document?.getElementById(
      "panel-sidebar-box",
    ) as unknown as XULElement;

    if (!header || !sidebarBox) {
      return;
    }

    header.style.setProperty("cursor", "move");

    header.addEventListener("mousedown", (e: MouseEvent) => {
      if (this.isDraggingHeader) {
        return;
      }

      if (
        (e.target as HTMLElement).tagName === "button" ||
        (e.target as HTMLElement).tagName === "BUTTON" ||
        (e.target as HTMLElement).closest(".panel-sidebar-actions")
      ) {
        return;
      }

      e.preventDefault();
      this.isDraggingHeader = true;
      setIsFloatingDragging(true);
      const docEl = document?.documentElement as unknown as XULElement | null;
      docEl?.style.setProperty("user-select", "none");

      const startX = e.screenX;
      const startY = e.screenY;
      const startLeft =
        Number.parseInt(sidebarBox.style.getPropertyValue("left") || "0", 10) ||
        sidebarBox.getBoundingClientRect().left;
      const startTop =
        Number.parseInt(sidebarBox.style.getPropertyValue("top") || "0", 10) ||
        sidebarBox.getBoundingClientRect().top;

      sidebarBox.style.setProperty("margin", "0");
      sidebarBox.style.setProperty("position", "absolute");
      sidebarBox.style.setProperty("right", "auto");
      sidebarBox.style.setProperty("left", `${startLeft}px`);
      sidebarBox.style.setProperty("top", `${startTop}px`);

      let frameRequested = false;
      let pendingLeft = startLeft;
      let pendingTop = startTop;

      const applyFrame = () => {
        frameRequested = false;
        sidebarBox.style.setProperty("left", `${pendingLeft}px`);
        sidebarBox.style.setProperty("top", `${pendingTop}px`);
      };

      const onMouseMove = (e: MouseEvent) => {
        const deltaX = e.screenX - startX;
        const deltaY = e.screenY - startY;

        const browserW = document?.getElementById("browser")?.clientWidth ??
          globalThis.innerWidth;
        const browserH = document?.getElementById("browser")?.clientHeight ??
          globalThis.innerHeight;
        pendingLeft = Math.max(
          0,
          Math.min(browserW - sidebarBox.clientWidth, startLeft + deltaX),
        );
        pendingTop = Math.max(
          0,
          Math.min(browserH - sidebarBox.clientHeight, startTop + deltaY),
        );

        if (!frameRequested) {
          frameRequested = true;
          document?.defaultView?.requestAnimationFrame(applyFrame);
        }
      };

      const onMouseUp = () => {
        this.isDraggingHeader = false;
        setIsFloatingDragging(false);
        document?.removeEventListener("mousemove", onMouseMove);
        document?.removeEventListener("mouseup", onMouseUp);
        const docEl = document?.documentElement as unknown as XULElement | null;
        docEl?.style.removeProperty("user-select");

        this.savePosition();
      };

      document?.addEventListener("mousemove", onMouseMove);
      document?.addEventListener("mouseup", onMouseUp);
    });
  }

  private savePosition() {
    const sidebarBox = document?.getElementById(
      "panel-sidebar-box",
    ) as unknown as XULElement;
    if (!sidebarBox) {
      return;
    }

    const left = Number.parseInt(
      sidebarBox.style.getPropertyValue("left") || "0",
      10,
    );
    const top = Number.parseInt(
      sidebarBox.style.getPropertyValue("top") || "0",
      10,
    );

    const config = panelSidebarConfig();
    setPanelSidebarConfig({
      ...config,
      floatingPositionLeft: left,
      floatingPositionTop: top,
    });
  }

  private applyHeightToSidebarBox() {
    const el = document?.getElementById("panel-sidebar-box") as unknown as
      | XULElement
      | null;
    if (el) {
      const browserHeight = this.getBrowserHeight();
      el.style.height = `${getFloatingAutoHeight(browserHeight)}px`;
    }
  }

  private removeFloatingStyles() {
    const sidebarBox = document?.getElementById(
      "panel-sidebar-box",
    ) as unknown as XULElement;
    if (!sidebarBox) {
      return;
    }

    sidebarBox.style.removeProperty("height");
    sidebarBox.style.removeProperty("width");
    sidebarBox.style.removeProperty("position");
    sidebarBox.style.removeProperty("left");
    sidebarBox.style.removeProperty("right");
    sidebarBox.style.removeProperty("top");
    sidebarBox.style.removeProperty("margin");

    sidebarBox.style.setProperty("min-width", "225px");
  }

  private removeHeightToSidebarBox() {
    const el = document?.getElementById("panel-sidebar-box") as unknown as
      | XULElement
      | null;
    if (el) {
      el.style.height = "";
    }
  }

  private getBrowserHeight() {
    return (
      document?.getElementById(this.parentHeightTargetId)?.clientHeight ?? 0
    );
  }

  private saveCurrentSidebarSize(
    savePosition: { left: boolean; top: boolean },
  ) {
    const sidebarBox = document?.getElementById(
      "panel-sidebar-box",
    ) as unknown as XULElement;
    if (!sidebarBox) return;

    const config = panelSidebarConfig();

    const width = sidebarBox.getBoundingClientRect().width;
    const height = sidebarBox.getBoundingClientRect().height;
    const left = Number.parseInt(
      sidebarBox.style.getPropertyValue("left") || "0",
      10,
    );
    const top = Number.parseInt(
      sidebarBox.style.getPropertyValue("top") || "0",
      10,
    );

    setPanelSidebarConfig({
      ...config,
      floatingWidth: width,
      floatingHeight: height,
      ...(savePosition.left ? { floatingPositionLeft: left } : {}),
      ...(savePosition.top ? { floatingPositionTop: top } : {}),
    });
  }

  private applyStoredPositionToSidebarBox() {
    const config = panelSidebarConfig();
    const sidebarBox = document?.getElementById(
      "panel-sidebar-box",
    ) as unknown as XULElement;

    if (!sidebarBox) {
      return;
    }

    if (
      config.floatingPositionLeft !== undefined &&
      config.floatingPositionTop !== undefined
    ) {
      sidebarBox.style.setProperty("margin", "0");
      sidebarBox.style.setProperty("position", "absolute");
      sidebarBox.style.setProperty("right", "auto");

      const width = config.floatingWidth ||
        sidebarBox.getBoundingClientRect().width;
      const height = config.floatingHeight ||
        sidebarBox.getBoundingClientRect().height;
      const browserW = document?.getElementById("browser")?.clientWidth ??
        globalThis.innerWidth;
      const browserH = document?.getElementById("browser")?.clientHeight ??
        globalThis.innerHeight;
      const left = Math.max(
        0,
        Math.min(browserW - width, config.floatingPositionLeft),
      );
      const top = Math.max(
        0,
        Math.min(browserH - height, config.floatingPositionTop),
      );

      sidebarBox.style.setProperty("left", `${left}px`);
      sidebarBox.style.setProperty("top", `${top}px`);
    } else {
      // position_start に応じてデフォルトの左右を調整
      const isStart = panelSidebarConfig().position_start;
      const currentWidth = config.floatingWidth ||
        sidebarBox.getBoundingClientRect().width ||
        400;
      const currentHeight = config.floatingHeight ||
        sidebarBox.getBoundingClientRect().height;
      const browserW = document?.getElementById("browser")?.clientWidth ??
        globalThis.innerWidth;
      const browserH = document?.getElementById("browser")?.clientHeight ??
        globalThis.innerHeight;
      const margin = 20;
      const defaultLeft = isStart
        ? margin
        : Math.max(margin, browserW - currentWidth - margin);
      const defaultTop = Math.max(
        0,
        Math.min(browserH - currentHeight, FLOATING_DEFAULT_TOP),
      );
      sidebarBox.style.setProperty("margin", "0");
      sidebarBox.style.setProperty("position", "absolute");
      sidebarBox.style.setProperty("right", "auto");
      sidebarBox.style.setProperty("left", `${defaultLeft}px`);
      sidebarBox.style.setProperty("top", `${defaultTop}px`);
    }

    if (
      config.floatingWidth !== undefined &&
      config.floatingHeight !== undefined
    ) {
      sidebarBox.style.setProperty("width", `${config.floatingWidth}px`);
      sidebarBox.style.setProperty("height", `${config.floatingHeight}px`);
      this.userResizedHeight = true;
    }
  }

  private handleOutsideClick = (event: MouseEvent) => {
    if (!isFloating()) {
      return;
    }

    if (isResizeCooldown() || this.isDraggingHeader) {
      return;
    }

    const sidebarBox = document?.getElementById("panel-sidebar-box");
    const selectBox = document?.getElementById("panel-sidebar-select-box");
    const splitter = document?.getElementById("panel-sidebar-splitter");
    const browsers = sidebarBox?.querySelectorAll(".sidebar-panel-browser");

    const clickedBrowser = (event.target as XULElement).ownerDocument
      ?.activeElement;
    const clickedBrowserIsSidebarBrowser = Array.from(browsers ?? []).some(
      (browser) => browser === clickedBrowser,
    );
    const clickedElementIsChromeSidebar = Object.values(STATIC_PANEL_DATA).some(
      (panel) =>
        panel.url === (clickedBrowser as XULElement).ownerDocument?.documentURI,
    );
    const clickedElementIsWebTypeBrowser = clickedBrowser?.baseURI?.startsWith(
      `${AppConstants.BROWSER_CHROME_URL}?floorpWebPanelId`,
    );
    const insideSidebar = sidebarBox?.contains(event.target as Node) ||
      clickedBrowserIsSidebarBrowser;
    const insideSelectBox = selectBox?.contains(event.target as Node);
    const insideSplitter = splitter?.contains(event.target as Node);

    if (
      !insideSidebar &&
      !insideSelectBox &&
      !insideSplitter &&
      !clickedElementIsChromeSidebar &&
      !clickedElementIsWebTypeBrowser
    ) {
      setSelectedPanelId(null);
    }
  };

  private restoreActivePanel() {
    const controller = PanelNavigator.gPanelSidebar;
    const panel = controller?.getPanelData(selectedPanelId() ?? "");
    if (panel) {
      controller?.setSidebarWidth(panel);
    }
  }
}
