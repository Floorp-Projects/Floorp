// SPDX-License-Identifier: MPL-2.0

import { ContextMenuUtils } from "#features-chrome/utils/context-menu.tsx";
import type { CPanelSidebar } from "../components/panel-sidebar.tsx";
import { isPanelSidebarEnabled } from "../data/data.ts";
import { temporaryWebPanelConfig } from "./config.ts";
import { isHttpOrHttpsURLSpec } from "./input.ts";

const LINK_ITEM_ID = "floorp-open-link-in-temporary-webpanel";
const PLAIN_LINK_ITEM_ID = "floorp-open-selected-url-in-temporary-webpanel";
const SEARCH_ITEM_ID = "floorp-search-selection-in-temporary-webpanel";

interface ContentContextMenuLike {
  linkURL?: string;
  selectedText?: string;
  isTextSelected?: boolean;
  onPlainTextLink?: boolean;
  browser?: {
    getAttribute?: (name: string) => string | null;
  };
}

function contentContextMenu(): ContentContextMenuLike | undefined {
  return globalThis.gContextMenu as unknown as
    | ContentContextMenuLike
    | undefined;
}

function menuItem(id: string): XULElement | null {
  return document?.getElementById(id) as XULElement | null;
}

function nativeItem(id: string): XULElement | null {
  return document?.getElementById(id) as XULElement | null;
}

function contextUserContextId(): number {
  const browser = contentContextMenu()?.browser;
  if (browser) {
    return Number(browser.getAttribute?.("usercontextid") ?? 0);
  }
  return Number(
    globalThis.gBrowser?.selectedTab?.getAttribute?.("usercontextid") ?? 0,
  );
}

function openContextLink(ctx: CPanelSidebar): void {
  const linkURL = contentContextMenu()?.linkURL;
  if (linkURL) {
    void ctx.openTemporaryPanelFromUrl(
      linkURL,
      "link",
      contextUserContextId(),
    );
  }
}

function openPlainTextLink(ctx: CPanelSidebar): void {
  const linkURL = contentContextMenu()?.linkURL;
  if (linkURL) {
    void ctx.openTemporaryPanelFromUrl(
      linkURL,
      "selection-url",
      contextUserContextId(),
    );
  }
}

function searchSelection(ctx: CPanelSidebar): void {
  const selectedText = contentContextMenu()?.selectedText;
  if (selectedText) {
    void ctx.openTemporaryPanelFromText(
      selectedText,
      contextUserContextId(),
    );
  }
}

function setMenuItemHidden(item: XULElement, hidden: boolean): void {
  if (item.hidden !== hidden) {
    item.hidden = hidden;
  }
}

function updateVisibility(): void {
  const enabled = temporaryWebPanelConfig().enabled && isPanelSidebarEnabled();
  const onPlainTextLink = !!contentContextMenu()?.onPlainTextLink;
  const openLinkInTab = nativeItem("context-openlinkintab");
  const openLinkInContainerTab = nativeItem("context-openlinkincontainertab");
  const openPlainLink = nativeItem("context-openlinkincurrent");
  const searchSelect = nativeItem("context-searchselect");
  const linkURL = contentContextMenu()?.linkURL;
  const linkTargetsHttpURL = !!linkURL && isHttpOrHttpsURLSpec(linkURL);
  const nativeLinkItemVisible = !!(openLinkInTab && !openLinkInTab.hidden) ||
    !!(openLinkInContainerTab && !openLinkInContainerTab.hidden);

  const linkItem = menuItem(LINK_ITEM_ID);
  if (linkItem) {
    setMenuItemHidden(
      linkItem,
      !enabled || !linkTargetsHttpURL || !nativeLinkItemVisible ||
        onPlainTextLink,
    );
  }
  const plainLinkItem = menuItem(PLAIN_LINK_ITEM_ID);
  if (plainLinkItem) {
    setMenuItemHidden(
      plainLinkItem,
      !enabled || !openPlainLink || openPlainLink.hidden ||
        !linkTargetsHttpURL,
    );
  }
  const searchItem = menuItem(SEARCH_ITEM_ID);
  if (searchItem) {
    setMenuItemHidden(
      searchItem,
      !enabled || !searchSelect || searchSelect.hidden || onPlainTextLink ||
        !contentContextMenu()?.isTextSelected,
    );
  }
}

let visibilityUpdateScheduled = false;

function updateVisibilityAfterGecko(): void {
  if (visibilityUpdateScheduled) return;
  visibilityUpdateScheduled = true;
  queueMicrotask(() => {
    visibilityUpdateScheduled = false;
    updateVisibility();
  });
  updateVisibility();
}

export function installTemporaryWebPanelContentContextMenu(
  ctx: CPanelSidebar,
): void {
  ContextMenuUtils.addContextBox(
    LINK_ITEM_ID,
    "panelSidebar.temporary.openLink",
    "context-openlink",
    () => openContextLink(ctx),
    "context-openlink",
    updateVisibilityAfterGecko,
    "floorp.temporary-webpanel.open-link",
  );
  ContextMenuUtils.addContextBox(
    PLAIN_LINK_ITEM_ID,
    "panelSidebar.temporary.openSelectedUrl",
    "context-openlink",
    () => openPlainTextLink(ctx),
    "context-openlinkincurrent",
    updateVisibilityAfterGecko,
    "floorp.temporary-webpanel.open-selected-url",
  );
  ContextMenuUtils.addContextBox(
    SEARCH_ITEM_ID,
    "panelSidebar.temporary.searchSelection",
    "context-translate-selection",
    () => searchSelection(ctx),
    "context-searchselect",
    updateVisibilityAfterGecko,
    "floorp.temporary-webpanel.search-selection",
  );
}
