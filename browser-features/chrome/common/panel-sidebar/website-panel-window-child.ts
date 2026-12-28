/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { approvedPanelLoad } from "./utils/panel-load.ts";
import type { Panels } from "./utils/type.ts";
import {
  isWebPanelChildUrl,
  WEB_PANEL_URL_PARAM,
} from "./utils/web-panel-context.ts";
import {
  applySavedZoomLevel,
  loadUriInWebPanelBrowser,
  type WebPanelBrowserElement,
} from "./utils/web-panel-browser.ts";
import { observePanelData } from "./utils/panel-zoom-observer.ts";

import { WebPanelPopupNotifications } from "./utils/web-panel-popup-notifications.ts";
import {
  registerWebPanelBrowserId,
  unregisterWebPanelBrowserId,
} from "./utils/web-panel-browser-registry.ts";

const PANEL_SIDEBAR_DATA_PREF_NAME = "floorp.panelSidebar.data";

interface WebPanelTabBrowser {
  selectedTab: XULElement;
  readonly selectedBrowser: WebPanelBrowserElement;
  addTab(
    url: string,
    options: {
      userContextId: number;
      triggeringPrincipal: nsIPrincipal;
      skipAnimation: boolean;
    },
  ): XULElement;
  removeTab(tab: XULElement): void;
}

export function prepareWebPanelTab(
  tabBrowser: WebPanelTabBrowser,
  userContextId: number,
): WebPanelBrowserElement {
  const initialTab = tabBrowser.selectedTab;
  const initialUserContextId = Number(
    initialTab.getAttribute("usercontextid") || 0,
  );

  if (initialUserContextId !== userContextId) {
    const triggeringPrincipal = Services.scriptSecurityManager
      .createNullPrincipal({ userContextId });
    const replacementTab = tabBrowser.addTab("about:blank", {
      userContextId,
      triggeringPrincipal,
      skipAnimation: true,
    });
    tabBrowser.selectedTab = replacementTab;
    tabBrowser.removeTab(initialTab);
  }

  tabBrowser.selectedTab.setAttribute("BMS-webpanel-tab", "true");
  return tabBrowser.selectedBrowser;
}

export class WebsitePanelWindowChild {
  private static instance: WebsitePanelWindowChild;
  private removeZoomPreferenceObserver: (() => void) | null = null;
  static getInstance() {
    if (!WebsitePanelWindowChild.instance) {
      WebsitePanelWindowChild.instance = new WebsitePanelWindowChild();
    }
    return WebsitePanelWindowChild.instance;
  }

  currentURL = new URL(globalThis.location.href);

  get panelSidebarData(): Panels {
    try {
      const parsed = JSON.parse(
        Services.prefs.getStringPref(PANEL_SIDEBAR_DATA_PREF_NAME, "{}"),
      ) as { data?: Panels };
      return parsed.data ?? [];
    } catch (error) {
      console.error(
        "[WebsitePanelWindowChild] Failed to read panel data:",
        error,
      );
      return [];
    }
  }

  get mainWindow() {
    return document?.getElementById("main-window") as HTMLDivElement | null;
  }

  get loadURL() {
    return this.webpanelData?.url ?? "";
  }

  get webpanelId() {
    return this.currentURL.searchParams.get(WEB_PANEL_URL_PARAM);
  }

  get userContextId() {
    return this.webpanelData?.userContextId ?? 0;
  }

  get userAgent() {
    return this.webpanelData?.userAgent;
  }

  get webpanelData() {
    const id = this.webpanelId;
    if (!id) {
      return null;
    }
    return this.panelSidebarData.find((panel) => panel.id === id) ?? null;
  }

  private get approvedPanel() {
    const backgroundOnly =
      window.frameElement?.getAttribute("data-panel-background-only") ??
        this.currentURL.searchParams.get("floorpWebPanelStartupOnly");
    const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
      "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
    );
    return approvedPanelLoad(
      this.panelSidebarData,
      this.webpanelId ?? "",
      this.currentURL.searchParams.get("floorpWebPanelIdentity"),
      backgroundOnly === "true",
      Services.prefs.getBoolPref("floorp.panelSidebar.enabled", true) &&
        !PrivateBrowsingUtils.isWindowPrivate(window),
    );
  }

  get isBmsWindow() {
    return isWebPanelChildUrl(this.currentURL.href);
  }

  constructor() {
    if (!this.webpanelId) {
      return;
    }

    globalThis.floorpWebPanelWindow = true;
    globalThis.addEventListener(
      "unload",
      () => this.removeZoomPreferenceObserver?.(),
      {
        once: true,
      },
    );
    document?.documentElement?.setAttribute("taskbartab", this.webpanelId);

    const initialization = this.initWhenReady();
    globalThis.floorpWebPanelInitialization = initialization;
    const markForRetry = () => {
      if (
        !window.closed &&
        (window.frameElement as XULBrowserElement | null)?.contentWindow ===
          window
      ) {
        window.frameElement?.setAttribute("data-panel-init-failed", "true");
      }
    };
    // A rejected approval can become valid after a settings repair. Only an
    // explicit open may replace this host and recheck the current approval.
    void initialization.then((result) => {
      if (result === "rejected") markForRetry();
    }, (error: unknown) => {
      markForRetry();
      console.error("[WebsitePanelWindowChild] Failed to initialize:", error);
    });
  }

  private async initWhenReady(): Promise<"ready" | "rejected"> {
    await this.waitForDocumentReady();
    await this.waitForRequiredElements();
    return this.createWebpanelWindow() ? "ready" : "rejected";
  }

  private waitForDocumentReady(): Promise<void> {
    if (document.readyState !== "loading") {
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      document.addEventListener("DOMContentLoaded", () => resolve(), {
        once: true,
      });
    });
  }

  private async waitForRequiredElements(): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (
        document.getElementById("main-window") &&
        document.getElementById("browser") &&
        globalThis.gBrowser?.selectedBrowser
      ) {
        return;
      }
      await new Promise((resolve) => globalThis.setTimeout(resolve, 50));
    }

    throw new Error("The web panel tabbrowser was not initialized");
  }

  private hideChromeUi(): void {
    document
      ?.getElementById("navigator-toolbox")
      ?.setAttribute("hidden", "true");
    document?.getElementById("browser")?.setAttribute("data-is-child", "true");
    document?.getElementById("TabsToolbar")?.setAttribute("hidden", "true");
    document?.getElementById("tabbrowser-tabs")?.setAttribute("hidden", "true");

    (
      document?.getElementById("nav-bar") as HTMLElement | null
    )?.style.setProperty("display", "none");

    document
      ?.querySelector(".titlebar-buttonbox-container[skipintoolbarset]")
      ?.remove();

    this.injectWebPanelStyles();
  }

  private injectWebPanelStyles(): void {
    if (document?.getElementById("floorp-webpanel-styles")) {
      return;
    }

    const style = document!.createElement("style");
    style.id = "floorp-webpanel-styles";
    style.textContent = `
      /* taskbartab windows normally reserve 804px for their toolbar. Web panels
         hide that toolbar and must use the embedded browser's viewport. */
      #main-window {
        min-width: 0 !important;
        min-height: 100%;
      }
      #browser[data-is-child] {
        flex: 1 !important;
        min-height: 100%;
      }
      #browser[data-is-child] > #sidebar-container,
      #browser[data-is-child] > #sidebar-main,
      #browser[data-is-child] > #sidebar-box,
      #browser[data-is-child] > #sidebar-splitter,
      #browser[data-is-child] > #sidebar-launcher-splitter,
      #browser[data-is-child] > #ai-window-splitter,
      #browser[data-is-child] > #ai-window-box {
        display: none !important;
      }
      #browser[data-is-child] #tabbrowser-tabbox,
      #browser[data-is-child] #tabbrowser-tabpanels {
        flex: 1 !important;
        min-height: 100%;
      }
    `;
    document.documentElement?.appendChild(style);
  }

  private getContentBrowser(userContextId: number): WebPanelBrowserElement {
    const browser = prepareWebPanelTab(
      globalThis.gBrowser as unknown as WebPanelTabBrowser,
      userContextId,
    );
    globalThis.floorpWebPanelContentBrowser = browser;
    return browser;
  }

  /**
   * Web panel integrations. A failure in one of them must not keep the panel
   * from loading, so each step is isolated.
   */
  private setUpContentBrowser(browser: WebPanelBrowserElement): void {
    const steps: Array<() => void> = [
      // The outer panel <browser> disables fullscreen, but Gecko checks that
      // only in the parent after the page asked, and never answers the page:
      // its requestFullscreen() stays pending. Deny it in content instead.
      () => browser.setAttribute("disablefullscreen", "true"),
      () => WebPanelPopupNotifications.forwardFromWebPanelWindow(),
      // Lets content-side actors recognize pages loaded in this web panel.
      () => {
        const browserId = browser.browserId;
        registerWebPanelBrowserId(browserId);
        globalThis.addEventListener(
          "unload",
          () => unregisterWebPanelBrowserId(browserId),
          { once: true },
        );
      },
    ];
    for (const step of steps) {
      try {
        step();
      } catch (error) {
        console.error("[WebsitePanelWindowChild]", error);
      }
    }
  }

  setZoomLevel(browser: WebPanelBrowserElement) {
    const panelId = this.webpanelId;
    if (!panelId) {
      return;
    }
    applySavedZoomLevel(browser, panelId);
  }

  /** Initialize the embedded browser and start navigation even when hidden. */
  createWebpanelWindow(): boolean {
    const panelId = this.webpanelId;
    const approved = this.approvedPanel;
    // Preference edits may have revoked or replaced a queued startup host.
    if (!approved) return false;
    const loadURL = approved.url;
    const mainWindow = this.mainWindow;

    if (!loadURL || !panelId || !mainWindow) {
      throw new Error("Web panel prerequisites are missing");
    }

    globalThis.floorpBmsUserAgent = approved.userAgent;
    globalThis.bmsLoadedURI = loadURL;

    this.hideChromeUi();
    mainWindow.setAttribute("windowtype", "navigator:webpanel");
    mainWindow.setAttribute(
      "chromehidden",
      "toolbar menubar directories extrachrome",
    );

    const browser = this.getContentBrowser(approved.userContextId ?? 0);

    this.setUpContentBrowser(browser);

    // Startup panels are hidden and may never receive an animation frame.
    globalThis.setTimeout(() => {
      if (window.closed || !this.approvedPanel) return;
      loadUriInWebPanelBrowser(browser, loadURL);
      this.setZoomLevel(browser);
    }, 0);

    this.removeZoomPreferenceObserver?.();
    this.removeZoomPreferenceObserver = observePanelData(
      Services.prefs,
      PANEL_SIDEBAR_DATA_PREF_NAME,
      () => this.setZoomLevel(browser),
    );
    return true;
  }
}
