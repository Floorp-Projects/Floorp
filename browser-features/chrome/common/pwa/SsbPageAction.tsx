/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createSignal, onCleanup } from "solid-js";
import type { JSX } from "solid-js";
import { render } from "@nora/solid-xul";
import type { PwaService } from "./pwaService.ts";
import type {
  Browser,
  TabsProgressBrowser,
  TabsProgressListener,
} from "./type.ts";
import {
  getUserContextIdForBrowser,
  isContainerExperimentEnabled,
} from "./containerUtils.ts";
import { SsbContainerSelect } from "./SsbContainerSelect.tsx";
import i18next from "i18next";
import { addI18nObserver } from "#i18n/config-browser-chrome.ts";
import { iconUrlParser } from "#features-chrome/utils/iconUrlParser.ts";
import style from "./style.css?inline";
import PWAINSTALL_SVG from "./icons/pwa-install.svg?inline";
import PWALAUNCH_SVG from "./icons/pwa-launch.svg?inline";
import INSTALLING_GIF from "./icons/installing.gif?inline";

export class SsbPageAction {
  private disposed = false;
  private manifestCheckGeneration = 0;
  private popupHideFrame: number | null = null;
  private isInstalling = createSignal(false);
  private icon = createSignal("");
  private title = createSignal("");
  private description = createSignal("");
  private canBeInstallAsPwa = createSignal(false);
  private isInstalled = createSignal(false);
  private panelIsInstalled = createSignal(false);
  private selectedContainerId = createSignal(0);
  private shouldShowPageAction = createSignal(false);
  private containerSelectionInitialized = false;
  private translations = createSignal({
    title: i18next.t("ssb.page-action.title"),
    install: i18next.t("ssb.page-action.install"),
    open: i18next.t("ssb.page-action.open"),
    cancel: i18next.t("ssb.page-action.cancel"),
    siteIcon: i18next.t("ssb.page-action.site-icon"),
  });

  constructor(private pwaService: PwaService) {
    if (window.closed) return;
    const starButtonBox = document?.getElementById("star-button-box");
    const ssbPageAction = document?.getElementById("page-action-buttons");
    if (!starButtonBox || !ssbPageAction) return;

    const tabContainer = globalThis.gBrowser.tabContainer;
    let manifestObserverRegistered = false;
    const onManifestCheck = () => {
      void this.onCheckPageHasManifest().catch((error) => {
        if (!this.disposed && !window.closed) {
          const detail = error instanceof Error
            ? error.stack ?? error.message
            : String(error);
          console.error("[SsbPageAction] Manifest check failed:", detail);
        }
      });
    };
    const onManifestNotification = (subject: nsISupports | null) => {
      // The observer service is process-wide. A background tab or another
      // window loading a page must not refetch this window's selected manifest.
      if (subject === globalThis.gBrowser.selectedBrowser) onManifestCheck();
    };
    const tabBrowser = globalThis.gBrowser as unknown as TabsProgressBrowser;
    const SAME_DOCUMENT = Ci.nsIWebProgressListener
      .LOCATION_CHANGE_SAME_DOCUMENT as number;
    const progressListener: TabsProgressListener = {
      onLocationChange: (browser, webProgress, _request, _location, flags) => {
        if (
          browser !== tabBrowser.selectedBrowser || !webProgress.isTopLevel ||
          flags & SAME_DOCUMENT
        ) return;
        // Non-web documents never send the manifest notification, so the
        // previous document's state must not survive the navigation.
        this.resetPageActionState();
      },
    };
    onCleanup(() => {
      this.disposed = true;
      this.manifestCheckGeneration++;
      if (manifestObserverRegistered) {
        manifestObserverRegistered = false;
        Services.obs.removeObserver(
          onManifestNotification,
          "nora-pwa-check-page-has-manifest",
        );
      }
      tabContainer.removeEventListener("TabSelect", onManifestCheck);
      tabBrowser.removeTabsProgressListener(progressListener);
      if (this.popupHideFrame !== null) {
        globalThis.cancelAnimationFrame(this.popupHideFrame);
        this.popupHideFrame = null;
      }
    });

    render(() => this.Render(), ssbPageAction, {
      marker: starButtonBox,
    });

    render(() => this.Style(), document?.head);

    Services.obs.addObserver(
      onManifestNotification,
      "nora-pwa-check-page-has-manifest",
    );
    manifestObserverRegistered = true;
    tabContainer.addEventListener("TabSelect", onManifestCheck);
    tabBrowser.addTabsProgressListener(progressListener);

    addI18nObserver(() => {
      this.translations[1]({
        title: i18next.t("ssb.page-action.title"),
        install: i18next.t("ssb.page-action.install"),
        open: i18next.t("ssb.page-action.open"),
        cancel: i18next.t("ssb.page-action.cancel"),
        siteIcon: i18next.t("ssb.page-action.site-icon"),
      });
    });

    onManifestCheck();
  }

  private async onCheckPageHasManifest() {
    if (this.disposed || window.closed) return;
    const generation = ++this.manifestCheckGeneration;
    const browser = globalThis.gBrowser.selectedBrowser as Browser;

    const canBeInstallAsPwa = await this.pwaService
      .checkBrowserCanBeInstallAsPwa(browser);
    if (
      this.disposed || window.closed ||
      generation !== this.manifestCheckGeneration
    ) return;
    this.canBeInstallAsPwa[1](canBeInstallAsPwa);

    const isInstalled = await this.pwaService.checkCurrentPageIsInstalled(
      browser,
    );
    if (
      this.disposed || window.closed ||
      generation !== this.manifestCheckGeneration
    ) return;
    this.isInstalled[1](isInstalled);
    this.shouldShowPageAction[1](canBeInstallAsPwa || isInstalled);
    this.pwaService.updateUIElements(isInstalled);
  }

  private resetPageActionState() {
    if (this.disposed || window.closed) return;
    this.manifestCheckGeneration++;
    this.canBeInstallAsPwa[1](false);
    this.isInstalled[1](false);
    this.shouldShowPageAction[1](false);
  }

  private async updatePanelInstallState(
    browser: Browser,
    userContextId: number,
  ) {
    if (this.disposed || window.closed) return;
    const installed = await this.pwaService.checkPageIsInstalledForContainer(
      browser,
      userContextId,
    );
    if (this.disposed || window.closed) return;
    this.panelIsInstalled[1](installed);
  }

  private onContainerSelect = (userContextId: number) => {
    if (this.disposed || window.closed) return;
    this.selectedContainerId[1](userContextId);
    const browser = globalThis.gBrowser.selectedBrowser as Browser;
    void this.updatePanelInstallState(browser, userContextId);
  };

  private onCommand = () => {
    if (this.disposed || window.closed) return;
    const selectedContainerId = this.selectedContainerId[0]();
    console.debug("[PWA:install-launch] SsbPageAction onCommand", {
      selectedContainerId,
      pageUrl: globalThis.gBrowser.selectedBrowser?.currentURI?.spec,
    });
    this.pwaService.installOrRunCurrentPageAsSsb(
      globalThis.gBrowser.selectedBrowser as Browser,
      true,
      selectedContainerId,
    );
    this.isInstalling[1](true);
  };

  private onPopupShowing = async () => {
    if (this.disposed || window.closed) return;
    const selectedBrowser = globalThis.gBrowser.selectedBrowser as Browser;

    if (!this.containerSelectionInitialized) {
      this.containerSelectionInitialized = true;
      const tabContainerId = getUserContextIdForBrowser(selectedBrowser);
      this.selectedContainerId[1](tabContainerId);
      void this.updatePanelInstallState(selectedBrowser, tabContainerId);
    }

    const icon = await this.pwaService.getIcon(selectedBrowser as Browser);
    if (this.disposed || window.closed) return;
    this.icon[1](icon);

    const manifest = await this.pwaService.getManifest(
      selectedBrowser as Browser,
    );
    if (this.disposed || window.closed) return;
    this.title[1](
      manifest?.name ?? selectedBrowser.currentURI?.spec ?? "",
    );
    this.description[1](selectedBrowser.currentURI?.host ?? "");
  };

  private onPopupHiding = (event: Event) => {
    if (this.disposed || window.closed) return;
    const panel = event.currentTarget as XULElement;
    if (panel.id !== "ssb-panel") {
      return;
    }

    if (this.popupHideFrame !== null) {
      globalThis.cancelAnimationFrame(this.popupHideFrame);
    }
    this.popupHideFrame = globalThis.requestAnimationFrame(() => {
      this.popupHideFrame = null;
      if (this.disposed || window.closed) return;
      const ssbPanel = document?.getElementById("ssb-panel") as
        | (XULElement & { state?: string })
        | null;
      const panelState = ssbPanel?.state;
      if (panelState === "open" || panelState === "showing") {
        return;
      }

      this.resetPanelUiState();
    });
  };

  private resetPanelUiState() {
    this.containerSelectionInitialized = false;
    this.isInstalling[1](false);
    this.icon[1]("");
    this.title[1]("");
    this.description[1]("");
  }

  private closePopup = () => {
    if (this.disposed || window.closed) return;
    const panel = document?.getElementById("ssb-panel") as unknown as
      & XULElement
      & {
        hidePopup: () => void;
      };
    if (panel) {
      panel.hidePopup();
    }
    this.isInstalling[1](false);
  };

  private Render(): JSX.Element {
    const [isInstalling] = this.isInstalling;
    const [icon] = this.icon;
    const [title] = this.title;
    const [description] = this.description;
    const [isInstalled] = this.isInstalled;
    const [panelIsInstalled] = this.panelIsInstalled;
    const [selectedContainerId] = this.selectedContainerId;
    const [shouldShowPageAction] = this.shouldShowPageAction;
    const [translations] = this.translations;

    return (
      <>
        {shouldShowPageAction() && (
          <xul:hbox
            id="ssbPageAction"
            class="urlbar-page-action"
            popup="ssb-panel"
          >
            <xul:image
              id="ssbPageAction-image"
              class={`urlbar-icon${isInstalled() ? " open-ssb" : ""}`}
            />
            <xul:panel
              id="ssb-panel"
              type="arrow"
              position="bottomright topright"
              noautofocus
              onPopupShowing={this.onPopupShowing}
              onPopupHiding={this.onPopupHiding}
            >
              <xul:vbox id="ssb-box">
                <xul:vbox class="panel-header">
                  <h1>
                    {panelIsInstalled()
                      ? translations().open
                      : translations().install}
                  </h1>
                </xul:vbox>
                <xul:toolbarseparator />
                <xul:hbox id="ssb-content-hbox">
                  <xul:vbox id="ssb-content-icon-vbox">
                    <img
                      id="ssb-content-icon"
                      width="48"
                      height="48"
                      alt={translations().siteIcon}
                      src={icon()}
                    />
                  </xul:vbox>
                  <xul:vbox id="ssb-content-label-vbox">
                    <xul:label id="ssb-content-label">
                      {title()}
                    </xul:label>
                    <xul:description id="ssb-content-description">
                      {description()}
                    </xul:description>
                  </xul:vbox>
                </xul:hbox>
                {!isInstalling() && isContainerExperimentEnabled() && (
                  <SsbContainerSelect
                    selectedId={selectedContainerId}
                    onSelect={this.onContainerSelect}
                    menuPopupLevel="parent"
                  />
                )}
                <xul:hbox id="ssb-button-hbox">
                  {isInstalling() && (
                    <xul:vbox id="ssb-installing-vbox">
                      <img
                        id="ssb-installing-icon"
                        src={iconUrlParser(INSTALLING_GIF)}
                        width="48"
                        height="48"
                      />
                    </xul:vbox>
                  )}
                  {!isInstalling() && (
                    <>
                      <xul:button
                        id="ssb-app-install-button"
                        class="panel-button ssb-install-buttons footer-button primary"
                        onClick={this.onCommand}
                        label={panelIsInstalled()
                          ? translations().open
                          : translations().install}
                      />
                      <xul:button
                        id="ssb-app-cancel-button"
                        class="panel-button ssb-install-buttons footer-button"
                        onClick={this.closePopup}
                        label={translations().cancel}
                      />
                    </>
                  )}
                </xul:hbox>
              </xul:vbox>
            </xul:panel>
          </xul:hbox>
        )}
      </>
    );
  }

  private Style(): JSX.Element {
    return (
      <>
        <style>{style}</style>
        <style>
          {`
        #ssbPageAction-image {
          list-style-image: url("${iconUrlParser(PWAINSTALL_SVG)}");
        }

        #ssbPageAction-image[open-ssb="true"] {
          list-style-image: url("${iconUrlParser(PWALAUNCH_SVG)}");
        }
      `}
        </style>
      </>
    );
  }
}
