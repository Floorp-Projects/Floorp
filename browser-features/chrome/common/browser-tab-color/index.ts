/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { onCleanup } from "@nora/solid-xul";
import { createEffect } from "solid-js";
import { TabColorManager } from "./tabcolor-manager";
import chroma from "chroma-js";
import { noraComponent, NoraComponentBase } from "#features-chrome/utils/base";
const { ManifestObtainer } = ChromeUtils.importESModule(
  "moz-src:///dom/manifest/ManifestObtainer.sys.mjs",
);

export let manager: TabColorManager;

@noraComponent(import.meta.hot)
export default class BrowserTabColor extends NoraComponentBase {
  init() {
    // Check if gBrowser is available
    const gBrowser = globalThis.gBrowser;
    if (!gBrowser) {
      this.logger!.warn(
        "gBrowser is not available; browser tab color feature will not be initialized.",
      );
      return;
    }

    const _changeTabColor = this.changeTabColor.bind(this);
    const listener = {
      onLocationChange(
        _webProgress: nsIWebProgress,
        _request: nsIRequest,
        _location: nsIURI,
        _flags?: u32,
      ) {
        _changeTabColor();
      },
    } satisfies Pick<nsIWebProgressListener, "onLocationChange">;

    manager = new TabColorManager();
    gBrowser.addTabsProgressListener(listener);
    gBrowser.tabContainer.addEventListener("TabSelect", this.changeTabColor);

    createEffect(() => {
      if (manager.enableTabColor()) {
        this.changeTabColor();
      } else {
        document?.getElementById("floorp-toolbar-bgcolor")?.remove();
      }
    });

    onCleanup(() => {
      if (gBrowser) {
        gBrowser.removeTabsProgressListener(listener);
        gBrowser.tabContainer.removeEventListener(
          "TabSelect",
          this.changeTabColor,
        );
      }
    });
    manager.init();
  }

  changeTabColor() {
    if (!manager.enableTabColor()) return;
    getManifest().then((res) => {
      document?.getElementById("floorp-toolbar-bgcolor")?.remove();
      if (res != null) {
        const textColor = getTextColor(res.theme_color);
        if (!textColor) {
          // Sites ship missing/unparseable theme_color values. That
          // means "no tab tint for this tab", not an error worth a
          // thrown JS error on every TabSelect/location change.
          console.debug(
            "[nora@browser-tab-color] ignoring invalid theme_color in manifest:",
            res.theme_color,
          );
          return;
        }
        const elem = document!.createElement("style");
        const styleSheet = `
          :root {
              --floorp-tab-panel-bg-color: ${res.theme_color};
              --floorp-tab-panel-fg-color: ${textColor};
              --floorp-navigator-toolbox-bg-color: var(--floorp-tab-panel-bg-color);
              --floorp-tab-label-fg-color: var(--floorp-tab-panel-fg-color);
              --floorp-tabs-icons-fg-color: var(--floorp-tab-panel-fg-color);
          }

          #browser #TabsToolbar,
          :root:is(:not([lwtheme]), :not(:-moz-lwtheme)) #navigator-toolbox[id],
          #navigator-toolbox[id] {
            background-color: var(--floorp-navigator-toolbox-bg-color) !important;
          }
          .tab-label:not([selected]) {
            color: var(--floorp-tab-label-fg-color) !important;
          }

          .tab-icon-stack > * , #TabsToolbar-customization-target > *, #tabs-newtab-button, .titlebar-color > * {
            color: var(--floorp-tabs-icons-fg-color) !important;
            fill: var(--floorp-tabs-icons-fg-color) !important;
          }
        `;
        elem.textContent = styleSheet;
        elem.id = "floorp-toolbar-bgcolor";
        document?.head?.appendChild(elem);
      }
    }).catch((error) => {
      // Manifest obtain rejects for error pages, offline tabs, and
      // browsers torn down mid-navigation. All are routine tab churn;
      // leaving the rejection unhandled surfaced it as a JS error.
      console.debug(
        "[nora@browser-tab-color] could not obtain manifest for tab color:",
        error,
      );
    });
  }
}

async function getManifest() {
  const gBrowser = globalThis.gBrowser;
  if (!gBrowser?.selectedBrowser) {
    return null;
  }
  return await ManifestObtainer.browserObtainManifest(gBrowser.selectedBrowser);
}
function getTextColor(backgroundColor: string): string | null {
  // Return null for invalid input instead of throwing: callers run on
  // every tab change, and a site-controlled manifest value must not be
  // able to raise a JS error in chrome code.
  if (chroma.valid(backgroundColor)) {
    return chroma(backgroundColor).luminance() >= 0.5 ? "black" : "white";
  }
  return null;
}
