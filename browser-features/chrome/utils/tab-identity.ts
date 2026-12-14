// SPDX-License-Identifier: MPL-2.0

const tabIdentities = new WeakMap<XULElement, string>();
let nextTabIdentity = 0;

export function getTabIdentity(tab: XULElement): string {
  let identity = tabIdentities.get(tab);
  if (identity === undefined) {
    identity = `tab-${++nextTabIdentity}`;
    tabIdentities.set(tab, identity);
  }
  return identity;
}

export function getLiveTabIndex(
  tabs: readonly XULElement[],
  tab: XULElement,
): number {
  return isTabOpen(tab) ? tabs.indexOf(tab) : -1;
}

export function isTabOpen(tab: XULElement): boolean {
  return tab.isConnected &&
    (tab as XULElement & { closing?: boolean }).closing !== true;
}

// Native selection implicitly shows a hidden tab and can clear hiddenBy.
// If this window has a visibility controller, only it can authorize that
// transition. A refused selection must never fall through to Gecko.
export function selectLiveTab(win: Window, tab: XULElement): void {
  const window = win as Window & {
    gBrowser?: GBrowser;
    workspacesFuncs?: { selectHiddenTab?(target: XULElement): void };
  };
  const browser = window.gBrowser;
  if (!browser?.tabs || getLiveTabIndex(browser.tabs, tab) < 0) return;
  if (tab.hidden) {
    const controller = window.workspacesFuncs;
    if (controller?.selectHiddenTab) {
      controller.selectHiddenTab(tab);
      return;
    }
  }
  browser.selectedTab = tab;
}
