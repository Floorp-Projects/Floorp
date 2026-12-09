/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { ContextMenuUtils } from "#features-chrome/utils/context-menu.tsx";
import { PrivateContainer } from "./PrivateContainer.ts";
import { createRootHMR } from "@nora/solid-xul";
import { onCleanup } from "solid-js";
import { getLiveTabIndex } from "#features-chrome/utils/tab-identity.ts";
import {
  getWorkspaceMenuAccessKey,
  observeMenuAccessKeySiblingChanges,
} from "#features-chrome/common/workspaces/utils/menu-accesskey.ts";

export class FloorpPrivateContainer {
  private get privateContainerMenuItem() {
    return document?.querySelector(
      "#open_in_private_container",
    ) as XULElement | null;
  }
  private get openLinkMenuItem() {
    return document?.querySelector("#context-openlink") as XULElement | null;
  }
  private accessKeySiblingObserver: MutationObserver | null = null;

  private updateContextMenuItemVisibilityAndAccessKey(): void {
    const item = this.privateContainerMenuItem;
    const openLink = this.openLinkMenuItem;
    if (!item || !openLink) return;
    if (item.hidden !== openLink.hidden) {
      item.hidden = openLink.hidden;
    }
    const accessKey = getWorkspaceMenuAccessKey(item, "v", [
      "C",
      "a",
      "t",
      "q",
    ]);
    if (accessKey) {
      if (item.getAttribute("accesskey") !== accessKey) {
        item.setAttribute("accesskey", accessKey);
      }
    } else if (item.hasAttribute("accesskey")) {
      item.removeAttribute("accesskey");
    }
  }

  private updateContextMenuItemAfterGecko(): void {
    this.updateContextMenuItemVisibilityAndAccessKey();
    // Gecko can assign WebExtension access keys in the system group
    // after this normal popupshowing listener; reconcile afterward.
    queueMicrotask(() => this.updateContextMenuItemVisibilityAndAccessKey());
  }

  constructor() {
    // Create a private container.
    PrivateContainer.StartupCreatePrivateContainer();
    PrivateContainer.removePrivateContainerData();

    const tabContainer = globalThis.gBrowser?.tabContainer;
    if (!tabContainer) {
      console.error(
        "[FloorpPrivateContainer] Tab container is unavailable; skip listener registration.",
      );
      return;
    }

    tabContainer.addEventListener(
      "TabClose",
      FloorpPrivateContainer.removeDataIfPrivateContainerTabNotExist,
    );

    tabContainer.addEventListener(
      "TabOpen",
      FloorpPrivateContainer.handleTabModifications,
    );

    FloorpPrivateContainer.handleTabModifications();

    const sessionInitialized = globalThis.SessionStore?.promiseInitialized;
    sessionInitialized?.catch((error: Error) => {
      console.error(
        "[FloorpPrivateContainer] SessionStore initialization failure detected",
        error,
      );
    });

    createRootHMR(() => {
      // add URL link a context menu to open in private container.
      ContextMenuUtils.addContextBox(
        "open_in_private_container",
        "privateContainer.openInPrivateContainer",
        "context-openlink",
        () => {
          const linkURL = globalThis.gContextMenu?.linkURL;
          if (linkURL == null) return;
          FloorpPrivateContainer.openWithPrivateContainer(
            Services.io.newURI(linkURL),
          );
        },
        "context-openlink",
        () => this.updateContextMenuItemAfterGecko(),
        "floorp.private-container.open-link",
      );

      const item = this.privateContainerMenuItem;
      if (item) {
        this.accessKeySiblingObserver = observeMenuAccessKeySiblingChanges(
          item,
          () => this.updateContextMenuItemVisibilityAndAccessKey(),
        );
        onCleanup(() => {
          this.accessKeySiblingObserver?.disconnect();
          this.accessKeySiblingObserver = null;
        });
      }
    }, import.meta.hot);
  }

  public static checkPrivateContainerTabExist() {
    const privateContainer = PrivateContainer.getPrivateContainer();
    if (!privateContainer || !privateContainer.userContextId) {
      return false;
    }
    return globalThis.gBrowser.tabs.some(
      (tab: XULElement) =>
        (tab as unknown as { userContextId: number }).userContextId ===
          privateContainer.userContextId,
    );
  }

  private static removeDataIfPrivateContainerTabNotExist() {
    const privateContainerUserContextID = PrivateContainer
      .getPrivateContainerUserContextId();
    setTimeout(() => {
      if (!FloorpPrivateContainer.checkPrivateContainerTabExist()) {
        PrivateContainer.removePrivateContainerData();
      }

      return globalThis.gBrowser.tabs.filter(
        (tab: XULElement) =>
          (tab as unknown as { userContextId: number }).userContextId ===
            privateContainerUserContextID,
      );
    }, 400);
  }

  private static tabIsSaveHistory(tab: {
    getAttribute: (arg0: string) => string;
  }) {
    return tab.getAttribute("historydisabled") === "true";
  }

  private static applyDoNotSaveHistoryToTab(tab: {
    linkedBrowser: { setAttribute: (arg0: string, arg1: string) => void };
    setAttribute: (arg0: string, arg1: string) => void;
  }) {
    tab.linkedBrowser.setAttribute("disablehistory", "true");
    tab.linkedBrowser.setAttribute("disableglobalhistory", "true");
    tab.setAttribute("historydisabled", "true");
    tab.setAttribute("floorp-disablehistory", "true");

    const linkedBrowser = tab.linkedBrowser as unknown as {
      disableGlobalHistory?: () => void;
      docShell?: { useGlobalHistory: boolean };
      browsingContext?: { useGlobalHistory: boolean };
    };

    linkedBrowser.disableGlobalHistory?.();
    if (linkedBrowser.docShell) {
      linkedBrowser.docShell.useGlobalHistory = false;
    }
    if (linkedBrowser.browsingContext) {
      linkedBrowser.browsingContext.useGlobalHistory = false;
    }
  }

  private static handleTabModifications(event?: Event) {
    const target = event?.target as
      | (XULElement & { userContextId?: unknown })
      | null
      | undefined;
    const tabs = target && typeof target.userContextId === "number"
      ? [target]
      : globalThis.gBrowser.tabs;
    let privateContainerUserContextID: number | null | undefined;

    for (const tab of tabs) {
      const userContextId = (tab as unknown as { userContextId?: unknown })
        .userContextId;
      if (typeof userContextId !== "number" || userContextId <= 0) {
        continue;
      }
      if (privateContainerUserContextID === undefined) {
        privateContainerUserContextID = PrivateContainer
          .getPrivateContainerUserContextId();
      }
      if (
        userContextId !== privateContainerUserContextID ||
        FloorpPrivateContainer.tabIsSaveHistory(
          tab as unknown as { getAttribute: (arg0: string) => string },
        )
      ) {
        continue;
      }
      FloorpPrivateContainer.applyDoNotSaveHistoryToTab(
        tab as unknown as {
          linkedBrowser: {
            setAttribute: (arg0: string, arg1: string) => void;
          };
          setAttribute: (arg0: string, arg1: string) => void;
        },
      );
    }
  }

  public static openWithPrivateContainer(url: URI) {
    let relatedToCurrent = false; //"relatedToCurrent" decide where to open the new tab. Default work as last tab (right side). Floorp use this.
    const _OPEN_NEW_TAB_POSITION_PREF = Services.prefs.getIntPref(
      "floorp.browser.tabs.openNewTabPosition",
      -1,
    );
    switch (_OPEN_NEW_TAB_POSITION_PREF) {
      case 0:
        // Open the new tab as unrelated to the current tab.
        relatedToCurrent = false;
        break;
      case 1:
        // Open the new tab as related to the current tab.
        relatedToCurrent = true;
        break;
    }
    const privateContainerUserContextID = PrivateContainer
      .getPrivateContainerUserContextId();
    if (!privateContainerUserContextID) {
      console.error(
        "[FloorpPrivateContainer] Failed to resolve private container userContextId",
      );
      return;
    }

    console.info(
      "[FloorpPrivateContainer] Opening URL in private container tab",
      {
        url: String(url),
      },
    );

    const triggeringPrincipal = Services.scriptSecurityManager
      .createNullPrincipal({
        userContextId: privateContainerUserContextID,
      }) as nsIPrincipal;

    const newTab = globalThis.gBrowser.addTrustedTab("about:blank", {
      relatedToCurrent,
      userContextId: privateContainerUserContextID,
      triggeringPrincipal,
    });

    if (!newTab?.linkedBrowser) {
      console.error(
        "[FloorpPrivateContainer] Failed to create browser element for private container tab",
      );
      return;
    }

    const uri = typeof url === "string" ? Services.io.newURI(url) : url;

    try {
      FloorpPrivateContainer.applyDoNotSaveHistoryToTab(
        newTab as unknown as {
          linkedBrowser: { setAttribute: (arg0: string, arg1: string) => void };
          setAttribute: (arg0: string, arg1: string) => void;
        },
      );

      Services.obs.notifyObservers(
        {
          wrappedJSObject: Promise.resolve(newTab.linkedBrowser),
        } as nsISupports,
        "browser-open-newtab-start",
      );

      (newTab.linkedBrowser as unknown as {
        loadURI: (
          uri: nsIURI,
          opts: { triggeringPrincipal: nsIPrincipal; loadFlags: number },
        ) => void;
      }).loadURI(uri, {
        triggeringPrincipal,
        loadFlags: Ci.nsIWebNavigation
          .LOAD_FLAGS_ALLOW_THIRD_PARTY_FIXUP as number,
      });
    } catch (error) {
      console.error(
        "[FloorpPrivateContainer] Failed to load URL in private container tab",
        error,
      );
    }
  }

  public static reopenInPrivateContainer() {
    const gBrowser = globalThis.gBrowser;
    const contextTab = globalThis.TabContextMenu.contextTab;
    if (!gBrowser || !contextTab) return;
    const privateContainerUserContextId = PrivateContainer
      .getPrivateContainerUserContextId();
    if (privateContainerUserContextId == null) {
      console.error(
        "[FloorpPrivateContainer] Private container is unavailable; cannot reopen tabs.",
      );
      return;
    }
    let userContextId: number = privateContainerUserContextId;
    const reopenedTabs = contextTab.multiselected
      ? Array.from(gBrowser.selectedTabs)
      : [contextTab];

    for (const tab of reopenedTabs) {
      if (getLiveTabIndex(gBrowser.tabs, tab) < 0) continue;
      /* Create a triggering principal that is able to load the new tab
           For content principals that are about: chrome: or resource: we need system to load them.
           Anything other than system principal needs to have the new userContextId.
        */
      let triggeringPrincipal: nsIPrincipal;

      if ((tab as unknown as { linkedPanel?: unknown }).linkedPanel) {
        triggeringPrincipal =
          (tab.linkedBrowser as unknown as { contentPrincipal: nsIPrincipal })
            .contentPrincipal;
      } else {
        // For lazy tab browsers, get the original principal
        // from SessionStore
        const tabState = JSON.parse(
          globalThis.SessionStore.getTabState(tab),
        ) as Record<string, unknown>;
        try {
          triggeringPrincipal = globalThis.E10SUtils.deserializePrincipal(
            tabState.triggeringPrincipal_base64,
          ) as nsIPrincipal;
        } catch (error) {
          console.error(
            "[FloorpPrivateContainer] Failed to deserialize tab principal",
            error,
          );
          continue;
        }
      }

      if (!triggeringPrincipal || triggeringPrincipal.isNullPrincipal) {
        // Ensure that we have a null principal if we couldn't
        // deserialize it (for lazy tab browsers) ...
        // This won't always work however is safe to use.
        triggeringPrincipal = Services.scriptSecurityManager
          .createNullPrincipal({
            userContextId,
          }) as nsIPrincipal;
      } else if (triggeringPrincipal.isContentPrincipal) {
        triggeringPrincipal = Services.scriptSecurityManager.principalWithOA(
          triggeringPrincipal,
          {
            userContextId,
          },
        );
      }

      const currentTabUserContextId = Number.parseInt(
        tab.getAttribute("usercontextid") ?? "",
      );

      if (currentTabUserContextId === userContextId) {
        userContextId = 0;
      }

      const tabLinkedBrowser = tab.linkedBrowser as unknown as {
        currentURI?: { spec: string };
      };
      const tabPinned = (tab as unknown as { pinned?: boolean }).pinned;
      const tabIndex = getLiveTabIndex(gBrowser.tabs, tab);
      if (tabIndex < 0) continue;
      const newTab = gBrowser.addTab(
        tabLinkedBrowser.currentURI?.spec ?? "about:blank",
        {
          userContextId,
          pinned: tabPinned,
          tabIndex: tabIndex + 1,
          triggeringPrincipal,
        },
      );

      // Defense-in-depth: the createBrowser override handles disableglobalhistory
      // during element creation, but also apply tab-level attributes here.
      if (
        userContextId ===
          PrivateContainer.getPrivateContainerUserContextId() &&
        newTab?.linkedBrowser
      ) {
        try {
          FloorpPrivateContainer.applyDoNotSaveHistoryToTab(
            newTab as unknown as {
              linkedBrowser: {
                setAttribute: (arg0: string, arg1: string) => void;
              };
              setAttribute: (arg0: string, arg1: string) => void;
            },
          );
        } catch (e) {
          console.error(
            "[FloorpPrivateContainer] Failed to apply history disabling to reopened tab:",
            e,
          );
        }
      }

      if (gBrowser.selectedTab === tab) {
        gBrowser.selectedTab = newTab;
      }
      const tabMuted = (tab as unknown as { muted?: boolean }).muted;
      const newTabMuted = (newTab as unknown as { muted?: boolean }).muted;
      const toggleFn =
        (newTab as unknown as { toggleMuteAudio?: (reason?: unknown) => void })
          .toggleMuteAudio;
      if (tabMuted && !newTabMuted && toggleFn) {
        toggleFn(
          (tab as unknown as { muteReason?: unknown }).muteReason as string,
        );
      }

      gBrowser.removeTab(tab);
    }
  }
}
