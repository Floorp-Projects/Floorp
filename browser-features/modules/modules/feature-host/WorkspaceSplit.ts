// SPDX-License-Identifier: MPL-2.0

export const WORKSPACE_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Pane = XULElement & {
  splitview?: XULElement & { tabs: Pane[] };
  pinned?: boolean;
  closing?: boolean;
  group?: unknown;
  linkedBrowser?: { _sharingState?: { webRTC?: { sharing?: unknown } } };
};

interface SplitWindow {
  document: Document;
  gBrowser?: {
    readonly tabs: readonly XULElement[];
    readonly selectedTab?: XULElement;
    floorpShowSplitPane?(
      tab: XULElement,
      wrapper: XULElement,
      canApply?: () => boolean,
    ): void;
    floorpRevealSplitWrapper?(
      wrapper: XULElement,
      canApply?: () => boolean,
    ): void;
  };
  SessionStore?: {
    getCustomTabValue(tab: XULElement, key: string): string;
    getInternalObjectState?(tab: XULElement): unknown;
  };
  FirefoxViewHandler?: { tab?: XULElement };
}

// Bind both panes before consulting a controller or sending TabShow. Neither
// a new owner nor a new wrapper may inherit an earlier decision to reveal.
export function workspaceSplit(
  win: SplitWindow,
  tab: Pane,
  firstIndex?: number,
) {
  const { document: doc, gBrowser: browser, SessionStore: store } = win;
  const wrapper = tab.splitview;
  if (
    !browser?.floorpShowSplitPane || !browser.floorpRevealSplitWrapper ||
    !store || !wrapper
  ) return;
  const selected = browser.selectedTab;
  const panes = Array.from(wrapper.tabs);
  if (
    !selected || panes.length !== 2 || !panes.includes(tab) ||
    panes.includes(selected) || panes[0] === panes[1]
  ) return;
  // The menu is already walking the tab strip. Consider only the first
  // pane in that pass and never search the whole list again for each pair.
  if (firstIndex !== undefined && tab !== panes[0]) return;
  const start = firstIndex ?? browser.tabs.indexOf(panes[0]);
  const members = panes.map((pane) => pane.getAttribute("floorpWorkspaceId"));
  const membership = members[0]?.replace(/^\{(.+)\}$/, "$1");
  if (
    start < 0 || !membership || !WORKSPACE_ID.test(membership) ||
    members[1]?.replace(/^\{(.+)\}$/, "$1") !== membership
  ) return;

  const hidden = panes.map((pane) => pane.hidden);
  const samePair = (selection: XULElement) =>
    win.document === doc && win.gBrowser === browser &&
    win.SessionStore === store && browser.selectedTab === selection &&
    wrapper.isConnected && wrapper.ownerDocument === doc &&
    wrapper.tabs.length === 2 && panes.every((pane, i) =>
      wrapper.tabs[i] === pane && pane.splitview === wrapper &&
      browser.tabs[start + i] === pane && pane.hidden === hidden[i] &&
      pane.getAttribute("floorpWorkspaceId") === members[i] &&
      pane.isConnected && pane.ownerDocument === doc && !pane.closing &&
      !pane.pinned && !pane.group &&
      !pane.hasAttribute("floorp-disablehistory") &&
      pane !== win.FirefoxViewHandler?.tab &&
      !pane.linkedBrowser?._sharingState?.webRTC?.sharing
    );
  const matches = (selection: XULElement) =>
    samePair(selection) &&
    panes.every((pane) => store.getCustomTabValue(pane, "hiddenBy") === "");
  const current = () => matches(selected);
  if (!current()) return;

  // A custom-value or identity read on the second pane can change the
  // first one without a tab event. Inspect both live custom-value records
  // after those reads, then recheck the native pair. Never invoke a
  // hiddenBy accessor or retain a SessionStore record across selection.
  const unclaimed = () => {
    if (!store.getInternalObjectState) {
      return panes.every((pane) =>
        store.getCustomTabValue(pane, "hiddenBy") === ""
      );
    }
    const records = panes.map((pane) => store.getInternalObjectState!(pane));
    return records.every((record) =>
      record === undefined ||
      (!!record && typeof record === "object" && !Array.isArray(record) &&
        (!("hiddenBy" in record) ||
          Object.getOwnPropertyDescriptor(record, "hiddenBy")?.value === ""))
    );
  };

  return {
    wrapper,
    panes,
    membership,
    start,
    current,
    confirmSelection(applied: boolean, identities: () => boolean) {
      const expected = applied ? tab : selected;
      return matches(expected) && identities() && unclaimed() &&
        samePair(expected) && !wrapper.hidden &&
        (!applied || ("activeSplitView" in browser &&
          browser.activeSplitView === wrapper));
    },
    reveal(
      authorized: (pending?: Pane) => boolean,
      beforeShow?: (pane: Pane) => void,
    ) {
      // SessionStore reads in current() can synchronously retire the
      // caller. Fence each native reveal, including the wrapper itself.
      const canReveal = (pending?: Pane) =>
        authorized(pending) && current() && authorized(pending);
      if (!canReveal()) return false;
      for (const [i, pane] of panes.entries()) {
        if (!hidden[i]) continue;
        // Normal Gecko showTab would clear a new hiddenBy and recursively
        // reveal a sibling added during synchronous notification.
        beforeShow?.(pane);
        browser.floorpShowSplitPane?.(pane, wrapper, () => canReveal(pane));
        hidden[i] = false;
        if (!canReveal()) return false;
      }
      browser.floorpRevealSplitWrapper?.(wrapper, () => canReveal());
      return canReveal() && !wrapper.hidden;
    },
  };
}
