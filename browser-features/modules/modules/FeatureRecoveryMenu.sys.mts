// SPDX-License-Identifier: MPL-2.0

import { featureRecovery } from "./FeatureRecovery.sys.mts";
import en from "../../../i18n/en-US/browser-chrome.json" with { type: "json" };
import ja from "../../../i18n/ja-JP/browser-chrome.json" with { type: "json" };

const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
  "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
);

const MENU_ID = "floorp-feature-recovery";

interface RecoveryWindow extends Window {
  gBrowser?: {
    readonly tabs: readonly XULElement[];
    showTab(tab: XULElement): void;
  };
  SessionStore?: { getCustomTabValue(tab: XULElement, key: string): string };
  floorpWebPanelWindow?: boolean;
  workspacesFuncs?: { ownsTabVisibility?(tab: XULElement): boolean };
  FirefoxViewHandler?: { tab?: XULElement };
}

function normalWindow(win: RecoveryWindow) {
  return !win.closed && win.toolbar?.visible &&
    win.document.documentElement.getAttribute("windowtype") ===
      "navigator:browser" &&
    !win.floorpWebPanelWindow &&
    !new URL(win.location.href).searchParams.has("floorpWebPanelId") &&
    !PrivateBrowsingUtils.isWindowPrivate(win);
}

// Legacy Workspaces hides ordinary tabs without a hiddenBy owner. Only
// recover one in this window on a user command. Never override an extension,
// reveal a split sibling or change the selected tab or workspace membership.
function recoverableTab(win: RecoveryWindow) {
  try {
    if (!normalWindow(win) || !win.SessionStore) return;
    const store = win.SessionStore;
    for (const tab of win.gBrowser?.tabs ?? []) {
      const state = tab as XULElement & {
        closing?: boolean;
        group?: unknown;
        splitview?: unknown;
      };
      if (
        tab.hidden && tab.isConnected && tab.ownerDocument === win.document &&
        tab.getAttribute("floorpWorkspaceId") && !state.closing &&
        !state.group && !state.splitview &&
        !tab.hasAttribute("floorp-disablehistory") &&
        tab !== win.FirefoxViewHandler?.tab &&
        !store.getCustomTabValue(tab, "hiddenBy") &&
        // An older controller without this signal keeps its existing claim.
        // A failed read releases the claim even if its object is still live.
        (!win.workspacesFuncs ||
          win.workspacesFuncs.ownsTabVisibility?.(tab) === false)
      ) return tab;
    }
  } catch {
    // A missing SessionStore must not block the other recovery controls.
  }
}

function attach(win: RecoveryWindow) {
  if (!normalWindow(win)) return;
  const doc = win.document;
  const tools = doc.getElementById("menu_ToolsPopup");
  if (!tools || doc.getElementById(MENU_ID)) return;

  const strings = (Services.locale.appLocaleAsBCP47.startsWith("ja") ? ja : en)
    .featureRecovery;
  const menu = doc.createXULElement("menu");
  menu.id = MENU_ID;
  menu.setAttribute("label", strings.title);
  const popup = doc.createXULElement("menupopup");
  menu.appendChild(popup);
  tools.appendChild(menu);

  // Read the Core snapshot on each open. No wait for UI extensions, settings
  // pages or host readiness. Windows never share DOM nodes or listeners.
  popup.addEventListener("popupshowing", () => {
    popup.replaceChildren();
    const toggle = doc.createXULElement("menuitem");
    toggle.id = MENU_ID + "-startup";
    toggle.setAttribute("label", strings.skip);
    toggle.setAttribute("type", "checkbox");
    toggle.setAttribute("autocheck", "false");
    toggle.setAttribute("checked", String(featureRecovery.blockedOnStartup));
    toggle.addEventListener("command", () => {
      try {
        featureRecovery.setBlockedOnStartup(!featureRecovery.blockedOnStartup);
      } catch {
        Services.prompt.alert(
          win as unknown as mozIDOMWindowProxy,
          strings.title,
          strings.saveError,
        );
      }
      toggle.setAttribute("checked", String(featureRecovery.blockedOnStartup));
    });
    popup.appendChild(toggle);
    const show = doc.createXULElement("menuitem");
    show.id = MENU_ID + "-show-tab";
    show.setAttribute("label", strings.showTab);
    const target = recoverableTab(win);
    if (target) {
      const membership = target.getAttribute("floorpWorkspaceId");
      show.addEventListener("command", () => {
        if (
          win.document === doc && recoverableTab(win) === target &&
          target.getAttribute("floorpWorkspaceId") === membership
        ) win.gBrowser?.showTab(target);
      });
    } else {
      show.setAttribute("disabled", "true");
    }
    popup.appendChild(show);
    popup.appendChild(doc.createXULElement("menuseparator"));
    for (const { id, status } of featureRecovery.snapshot()) {
      const item = doc.createXULElement("menuitem");
      item.id = MENU_ID + "-" + id;
      item.setAttribute("label", id + " — " + strings[status]);
      if (status === "active") {
        item.addEventListener("command", () => {
          item.setAttribute("disabled", "true");
          void featureRecovery.disable(id).catch(() => {
            if (!win.closed) {
              Services.prompt.alert(
                win as unknown as mozIDOMWindowProxy,
                strings.title,
                strings.disableError,
              );
            }
          });
        });
      } else {
        item.setAttribute("disabled", "true");
      }
      popup.appendChild(item);
    }
  });
}

export function installFeatureRecoveryMenu() {
  if (import.meta.env.MODE !== "dev" && import.meta.env.MODE !== "test") return;
  Services.obs.addObserver((subject) => {
    if (subject) attach(subject as unknown as Window);
  }, "browser-delayed-startup-finished");
  const windows = Services.wm.getEnumerator("navigator:browser");
  while (windows.hasMoreElements()) {
    const win = windows.getNext() as unknown as Window & {
      gBrowserInit?: { delayedStartupFinished?: boolean };
    };
    if (win.gBrowserInit?.delayedStartupFinished) attach(win);
  }
}
