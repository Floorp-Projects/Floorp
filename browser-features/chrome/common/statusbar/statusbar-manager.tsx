/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isUnloadDisposalInProgress } from "@nora/solid-xul";
import { createEffect, createSignal, onCleanup } from "solid-js";
import type {} from "solid-styled-jsx";

type StatusBarGlobals = typeof globalThis & {
  FirefoxViewHandler?: {
    openToolbarMouseEvent?: (event: MouseEvent) => void;
  };
  gTabsPanel?: {
    showAllTabsPanel?: (event: MouseEvent, anchorId: string) => void;
  };
  DownloadsIndicatorView?: {
    onCommand?: (event: MouseEvent) => void;
  };
  PanelUI?: {
    showSubView?: (viewId: string, anchor: Element) => void;
  };
};

export class StatusBarManager {
  _showStatusBar = createSignal(
    Services.prefs.getBoolPref("noraneko.statusbar.enable", false),
  );
  showStatusBar = this._showStatusBar[0];
  setShowStatusBar = this._showStatusBar[1];
  constructor() {
    //? this effect will not called when pref is changed to same value.
    Services.prefs.addObserver(
      "noraneko.statusbar.enable",
      this.observerStatusbarPref,
    );
    onCleanup(() => {
      Services.prefs.removeObserver(
        "noraneko.statusbar.enable",
        this.observerStatusbarPref,
      );
    });
    createEffect(() => {
      Services.prefs.setBoolPref(
        "noraneko.statusbar.enable",
        this.showStatusBar(),
      );
    });

    if (!globalThis.gFloorp) {
      globalThis.gFloorp = {};
    }
    globalThis.gFloorp.statusBar = {
      setShow: this.setShowStatusBar,
    };
    onCleanup(() => {
      // CustomizableUI releases this window's toolbar itself on native close.
      // The area and placements belong to the process and surviving windows.
      if (isUnloadDisposalInProgress(window) || window.closed) return;
      globalThis.CustomizableUI.unregisterArea("nora-statusbar", true);
    });
  }

  init() {
    const customizableUI = globalThis.CustomizableUI;
    customizableUI.registerArea("nora-statusbar", {
      type: customizableUI.TYPE_TOOLBAR,
      // The shared area keeps these placements after this window closes.
      defaultPlacements: Cu.cloneInto(
        ["screenshot-button", "fullscreen-button"],
        Cu.getGlobalForObject(customizableUI),
      ),
    });

    const statusbarNode = document?.getElementById("nora-statusbar");
    if (!statusbarNode) {
      console.error(
        "[StatusBarManager] #nora-statusbar element not found; status bar initialization aborted.",
      );
      return;
    }

    customizableUI.registerToolbarNode(statusbarNode);

    // Move elem to bottom of window. Firefox 162 removed #appcontent;
    // the content row is now #browser, whose parent is the window body
    // column that stacks full-width toolbars at the bottom. Appending
    // to #browser itself would wrongly make the bar a column in that
    // row, so fall back to #browser's parent instead of giving up.
    const bottomHost = document?.querySelector("#appcontent") ??
      document?.getElementById("browser")?.parentElement ??
      null;
    if (!bottomHost) {
      console.warn(
        "[StatusBarManager] No bottom container (#appcontent or #browser parent) found; status bar will not be moved to bottom.",
      );
    } else {
      bottomHost.appendChild(statusbarNode);
    }

    // Set up button press handler
    statusbarNode.addEventListener("mousedown", (event: MouseEvent) => {
      if (!event.target) {
        // Event target is null
        return;
      }

      const target = event.target as Element;
      const toolbarButton = target.closest("toolbarbutton");

      if (!toolbarButton) {
        // No button pressed
        return;
      }

      try {
        const gThis = globalThis as StatusBarGlobals;
        switch (toolbarButton.id) {
          case "firefox-view-button":
            gThis.FirefoxViewHandler?.openToolbarMouseEvent?.(event);
            break;
          case "alltabs-button":
            gThis.gTabsPanel?.showAllTabsPanel?.(event, "alltabs-button");
            break;
          case "downloads-button":
            gThis.DownloadsIndicatorView?.onCommand?.(event);
            break;
          case "library-button":
            gThis.PanelUI?.showSubView?.("appMenu-libraryView", toolbarButton);
            break;
        }
      } catch (e) {
        console.error("[StatusBarManager] Error handling button press:", e);
      }
    });

    createEffect(() => {
      const statuspanelLabel = document?.querySelector("#statuspanel-label");
      const statuspanel = document?.querySelector<XULElement>("#statuspanel") ??
        null;
      const statusText = document?.querySelector<XULElement>("#status-text") ??
        null;

      if (!statuspanelLabel) {
        console.warn(
          "[StatusBarManager] #statuspanel-label not found; skip status text injection.",
        );
        return;
      }

      if (!statuspanel && !statusText) {
        console.warn(
          "[StatusBarManager] Neither #statuspanel nor #status-text found; skip status text handling.",
        );
        return;
      }

      const observer = new MutationObserver(() => {
        if (!statuspanel) {
          observer.disconnect();
          return;
        }
        const isInactive = statuspanel.getAttribute("inactive") === "true";
        if (isInactive) {
          statusText?.setAttribute("hidden", "true");
        } else {
          statusText?.removeAttribute("hidden");
        }
      });
      onCleanup(() => observer.disconnect());
      if (this.showStatusBar()) {
        if (statusText) {
          statusText.appendChild(statuspanelLabel);
        } else {
          statuspanel?.appendChild(statuspanelLabel);
        }
        if (statuspanel) {
          observer.observe(statuspanel, { attributes: true });
        }
      } else {
        statuspanel?.appendChild(statuspanelLabel);
        observer.disconnect();
      }
    });
  }

  //if we use just method, `this` will be broken
  private observerStatusbarPref = () => {
    this.setShowStatusBar((_prev) => {
      return Services.prefs.getBoolPref("noraneko.statusbar.enable");
    });
  };
}
