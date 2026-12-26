/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { onCleanup } from "solid-js";
import type { Panels } from "./utils/type.ts";
import { observeWindowPreference } from "../../utils/window-preference.ts";
import {
  isWebPanelChildUrl,
  WEB_PANEL_URL_PARAM,
} from "./utils/web-panel-context.ts";
import {
  applySavedZoomLevel,
  loadUriInWebPanelBrowser,
  type WebPanelBrowserElement,
} from "./utils/web-panel-browser.ts";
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

// A web-panel child skips normal browser delayed startup. The tabbrowser
// is installed during DOMContentLoaded and can acquire its selection later.
export function watchWebPanelStartup(
  owner: EventTarget & {
    readonly document: Document;
    readonly closed: boolean;
    readonly gBrowser?: { readonly selectedBrowser?: unknown };
  },
  mount: () => void | (() => void),
): () => void {
  if (owner.closed) return () => {};
  const doc = owner.document;
  const events = ["DOMContentLoaded", "TabBrowserInserted", "TabSelect"];
  const observer = new MutationObserver(check);
  let waiting = true;
  let disposed = false;
  let release: (() => void) | void;

  function unwatch() {
    waiting = false;
    observer.disconnect();
    for (const event of events) doc.removeEventListener(event, check, true);
    owner.removeEventListener("load", check);
  }
  function stop() {
    if (disposed) return;
    disposed = true;
    unwatch();
    owner.removeEventListener("unload", unload);
    release?.();
  }
  function unload(event: Event) {
    if (event.target === doc || event.target === owner) stop();
  }
  function check() {
    if (!waiting) return;
    if (owner.closed || owner.document !== doc) return stop();
    if (
      doc.readyState === "loading" || !doc.getElementById("main-window") ||
      !doc.getElementById("browser") || !owner.gBrowser?.selectedBrowser
    ) return;
    // A selectedBrowser getter can dispatch TabSelect and finish mounting.
    if (!waiting) return;
    if (owner.closed || owner.document !== doc) return stop();
    unwatch();
    try {
      release = mount();
      if (disposed) release?.();
    } catch (error) {
      stop();
      console.error("[WebsitePanelWindowChild] Failed to initialize:", error);
    }
  }

  try {
    owner.addEventListener("unload", unload);
    owner.addEventListener("load", check);
    for (const event of events) doc.addEventListener(event, check, true);
    observer.observe(doc, { childList: true, subtree: true });
    check();
  } catch (error) {
    stop();
    throw error;
  }
  return stop;
}

export class WebsitePanelWindowChild {
  private static instance: WebsitePanelWindowChild | undefined;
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

  get isBmsWindow() {
    return isWebPanelChildUrl(this.currentURL.href);
  }

  constructor() {
    if (!this.webpanelId) {
      return;
    }

    globalThis.floorpWebPanelWindow = true;
    document?.documentElement?.setAttribute("taskbartab", this.webpanelId);

    const stop = watchWebPanelStartup(
      window,
      () => this.createWebpanelWindow(),
    );
    onCleanup(() => {
      if (WebsitePanelWindowChild.instance === this) {
        WebsitePanelWindowChild.instance = undefined;
      }
      stop();
    });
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

  private getContentBrowser(): WebPanelBrowserElement {
    const browser = prepareWebPanelTab(
      globalThis.gBrowser as unknown as WebPanelTabBrowser,
      this.userContextId,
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

  createWebpanelWindow() {
    const panelId = this.webpanelId;
    const loadURL = this.loadURL;
    const mainWindow = this.mainWindow;

    if (!loadURL || !panelId || !mainWindow) {
      throw new Error("Web panel prerequisites are missing");
    }

    globalThis.floorpBmsUserAgent = this.userAgent;
    globalThis.bmsLoadedURI = loadURL;

    this.hideChromeUi();
    mainWindow.setAttribute("windowtype", "navigator:webpanel");
    mainWindow.setAttribute(
      "chromehidden",
      "toolbar menubar directories extrachrome",
    );

    const browser = this.getContentBrowser();
    this.setUpContentBrowser(browser);

    const doc = document;
    const stopZoom = observeWindowPreference(
      window,
      Services.prefs,
      PANEL_SIDEBAR_DATA_PREF_NAME,
      () => this.setZoomLevel(browser),
    );
    let active = true;
    let frame: number;
    try {
      frame = globalThis.requestAnimationFrame(() => {
        if (!active || window.closed || window.document !== doc) return;
        loadUriInWebPanelBrowser(browser, loadURL);
        if (active && !window.closed && window.document === doc) {
          this.setZoomLevel(browser);
        }
      });
    } catch (error) {
      stopZoom();
      throw error;
    }
    return () => {
      active = false;
      try {
        globalThis.cancelAnimationFrame(frame);
      } finally {
        stopZoom();
      }
    };
  }
}
