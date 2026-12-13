// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";
import type { WorkspacesService } from "../workspacesService.ts";
import {
  WORKSPACE_DATA_PREF_NAME,
  WORKSPACE_LAST_SHOW_ID,
  WORKSPACE_TAB_ATTRIBUTION_ID as membership,
  WORKSPACES_CHANGED_OBSERVER_TOPIC,
} from "../utils/workspaces-static-names.ts";
import type { TestWindow } from "./workspace-last-tab-test-types.ts";
import { waitFor, withWindows } from "./workspace-last-tab-test-utils.ts";
import type { WorkspaceSyncMenuItem } from "./workspace-sync-menu-test-types.ts";

function api(win: TestWindow) {
  return win.workspacesFuncs as unknown as Pick<
    WorkspacesService,
    | "createNoNameWorkspace"
    | "changeWorkspace"
    | "changeWorkspaceToNext"
    | "changeWorkspaceToPrevious"
    | "getSelectedWorkspaceID"
    | "isWorkspaceID"
    | "archiveWorkspace"
    | "listArchivedWorkspaces"
    | "deleteArchivedWorkspace"
  >;
}

function history(tab: XULElement) {
  const state = JSON.parse(globalThis.SessionStore.getTabState(tab)) as {
    entries: { url: string }[];
    index?: number;
  };
  return {
    urls: state.entries.map((entry) => entry.url),
    index: state.index ?? state.entries.length,
  };
}

async function checkMenu(
  win: TestWindow,
  workspace: string,
  missing: string,
  blockedBy: "shared" | "no-fallback" | "mixed-split" | null,
  beforeDelete?: () => void,
) {
  const doc = win.document as Document & { popupNode?: Element | null };
  const popup = doc.getElementById("workspaces-toolbar-item-context-menu");
  assert(popup, "real workspace context popup is installed");
  assert(!api(win).isWorkspaceID(missing), "second target has no workspace");
  const previous = doc.popupNode;
  const hadPopupNode = "popupNode" in doc;
  const host = doc.createXULElement("vbox");
  host.setAttribute("hidden", "true");
  const target = doc.createXULElement("toolbarbutton");
  const invalid = doc.createXULElement("toolbarbutton");
  target.id = "workspace-" + workspace;
  invalid.id = "workspace-" + missing;
  host.append(target, invalid);
  const dispatch = async (type: string) => {
    popup.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
    await Promise.resolve();
  };
  const item = (key: string) =>
    popup.querySelector<WorkspaceSyncMenuItem>(
      '[data-floorp-context-menu-key="floorp.workspaces.' + key + '"]',
    );
  doc.documentElement.appendChild(host);
  try {
    doc.popupNode = target;
    await dispatch("popupshowing");
    for (const key of ["delete", "archive", "manage"]) {
      const command = item(key);
      assert(
        command && command.localName === "menuitem" &&
          command.getAttribute("hidden") !== "true",
        key + " command is present",
      );
      const disabled = blockedBy !== null && key !== "manage";
      assertEquals(command.disabled, disabled, key + " native availability");
      assertEquals(
        command.getAttribute("disabled"),
        disabled ? "true" : null,
        key + " XUL disabled attribute",
      );
    }
    const noFallback = item("no-fallback");
    if (blockedBy === "no-fallback") {
      assert(
        noFallback?.disabled && noFallback.getAttribute("hidden") !== "true",
        "a protected destination is explained",
      );
      const message = noFallback.getAttribute("label");
      assert(
        message ===
            "Can't delete or archive because no tab is available in the destination workspace." ||
          message ===
            "切り替え先に表示できるタブがないため、削除とアーカイブはできません。",
        "a fixed reason without identifiers",
      );
    } else {
      assert(
        !noFallback || noFallback.getAttribute("hidden") === "true",
        "a shared workspace and a protected destination have distinct reasons",
      );
    }
    const reason = item("shared");
    if (blockedBy === "shared") {
      assert(
        reason?.disabled && reason.getAttribute("hidden") !== "true",
        "a visible non-actionable item explains the restriction",
      );
      const label = reason.getAttribute("label");
      assert(
        label ===
            "Can't delete or archive while another window may still use this workspace." ||
          label ===
            "他のウィンドウで使用中の可能性があるため、削除とアーカイブはできません。",
        "the sharing explanation includes no workspace, tab or window identifiers",
      );
    } else {
      assert(
        !reason || reason.getAttribute("hidden") === "true",
        "the sharing explanation disappears when the other window closes",
      );
    }

    const mixed = item("mixed-split");
    if (blockedBy === "mixed-split") {
      assert(
        mixed?.disabled && mixed.getAttribute("hidden") !== "true",
        "a split spanning workspaces is explained",
      );
      const label = mixed.getAttribute("label");
      assert(
        label ===
            "Separate tabs from different workspaces before deleting or archiving." ||
          label ===
            "削除やアーカイブの前に、複数のワークスペースにまたがる分割表示を解除してください。",
        "the split warning names no tabs or workspaces",
      );
    } else {
      assert(
        !mixed || mixed.getAttribute("hidden") === "true",
        "no split warning",
      );
    }
    if (beforeDelete) {
      const command = item("delete");
      assert(
        command && !command.disabled,
        "a real delete command is available",
      );
      beforeDelete();
      command.dispatchEvent(new Event("command"));
    }

    // A new, unrecognized target must not inherit these commands.
    await dispatch("popuphiding");
    doc.popupNode = invalid;
    await dispatch("popupshowing");
    assert(
      !popup.querySelector(
        '[data-floorp-context-menu-key^="floorp.workspaces."]',
      ),
      "an unknown popup target exposes no previous workspace commands",
    );
  } finally {
    try {
      await dispatch("popuphiding");
    } finally {
      if (hadPopupNode) doc.popupNode = previous;
      else Reflect.deleteProperty(doc, "popupNode");
      host.remove();
    }
  }
}

function assertSwitchIgnored(
  win: TestWindow,
  invoke: () => void,
  label: string,
) {
  const gb = win.gBrowser;
  const tabs = Array.from(gb.tabs);
  const selected = gb.selectedTab;
  const current = api(win).getSelectedWorkspaceID();
  const raw = Services.prefs.getStringPref(WORKSPACE_DATA_PREF_NAME);
  // Also catch transient writes (e.g. removing and replacing a last-show
  // marker with the same value before discovering the destination is gone).
  const observer = new MutationObserver(() => {});
  for (const tab of tabs) {
    observer.observe(tab, {
      attributes: true,
      attributeFilter: [membership, WORKSPACE_LAST_SHOW_ID, "hidden"],
    });
  }
  let opens = 0, changes = 0;
  const onOpen = () => opens++;
  const onChange = () => changes++;
  gb.tabContainer.addEventListener("TabOpen", onOpen);
  Services.obs.addObserver(onChange, WORKSPACES_CHANGED_OBSERVER_TOPIC);
  try {
    invoke();
    assertEquals(opens, 0, label + " does not open a tab");
    assertEquals(
      observer.takeRecords().length,
      0,
      label + " leaves tab attributes untouched",
    );
    assertEquals(changes, 0, label + " does not publish a workspace switch");
    assert(
      gb.selectedTab === selected && gb.tabs.length === tabs.length &&
        tabs.every((tab, index) => gb.tabs[index] === tab) &&
        api(win).getSelectedWorkspaceID() === current,
      label + " preserves selection, tab identity and order",
    );
    assertEquals(
      Services.prefs.getStringPref(WORKSPACE_DATA_PREF_NAME),
      raw,
      label + " preserves stored bytes",
    );
  } finally {
    Services.obs.removeObserver(onChange, WORKSPACES_CHANGED_OBSERVER_TOPIC);
    gb.tabContainer.removeEventListener("TabOpen", onOpen);
    observer.disconnect();
  }
}

async function staleWorkspaceOrder() {
  await withWindows(false, false, async (open) => {
    const win = await open();
    const ws = api(win);
    const a = ws.getSelectedWorkspaceID(), first = win.gBrowser.selectedTab;
    const b = ws.createNoNameWorkspace(), second = win.gBrowser.selectedTab;
    ws.changeWorkspace(a);
    const missing = Services.uuid.generateUUID().toString().replace(
      /[{}]/g,
      "",
    );
    assert(
      !ws.isWorkspaceID(missing) && first !== second &&
        win.gBrowser.selectedTab === first,
      "two live workspaces and one absent record",
    );
    const store = JSON.parse(
      Services.prefs.getStringPref(WORKSPACE_DATA_PREF_NAME),
    );
    const order = (...ids: string[]) => {
      const raw = JSON.stringify({ ...store, order: ids }, null, 2);
      Services.prefs.setStringPref(WORKSPACE_DATA_PREF_NAME, raw);
      assertEquals(
        Services.prefs.getStringPref(WORKSPACE_DATA_PREF_NAME),
        raw,
        "retain the supplied order",
      );
    };
    order(a, missing, b);
    assertSwitchIgnored(win, ws.changeWorkspaceToNext, "missing next target");
    order(a, b, missing);
    assertSwitchIgnored(
      win,
      ws.changeWorkspaceToPrevious,
      "missing previous target",
    );
    for (const ids of [[], [b]]) {
      order(...ids);
      assertSwitchIgnored(win, ws.changeWorkspaceToNext, "no next position");
      assertSwitchIgnored(
        win,
        ws.changeWorkspaceToPrevious,
        "no previous position",
      );
    }
    order();
    ws.changeWorkspace(b);
    assertEquals(
      win.gBrowser.selectedTab,
      second,
      "explicit selection still accepts a real unlisted record",
    );
    order(a, b);
    ws.changeWorkspaceToNext();
    assertEquals(
      win.gBrowser.selectedTab,
      first,
      "valid next wraps to the first workspace",
    );
    ws.changeWorkspaceToPrevious();
    assertEquals(
      win.gBrowser.selectedTab,
      second,
      "valid previous restores the second workspace",
    );
    assertEquals(
      win.gBrowser.tabs.length,
      2,
      "valid switches reuse the original tabs",
    );
  });
}

async function staleWorkspaceCommand() {
  await withWindows(false, false, async (open) => {
    const a = await open(), b = await open();
    const left = api(a), right = api(b);
    const x = left.createNoNameWorkspace();
    await waitFor(() => right.isWorkspaceID(x), "B sees X before deletion");
    // Keep the command and its original ID, as a popup opened in B would.
    const selectX = () => right.changeWorkspace(x);
    const missing = Services.uuid.generateUUID().toString().replace(
      /[{}]/g,
      "",
    );
    await checkMenu(a, x, missing, null, () => {});
    await waitFor(
      () => !left.isWorkspaceID(x) && !right.isWorkspaceID(x),
      "A's delete reaches B",
    );
    assertSwitchIgnored(b, selectX, "command for deleted X");
    const y = left.createNoNameWorkspace();
    await waitFor(() => right.isWorkspaceID(y), "B sees the new workspace");
    right.changeWorkspace(y);
    assert(
      right.getSelectedWorkspaceID() === y && b.gBrowser.tabs.length === 2 &&
        b.gBrowser.selectedTab.getAttribute(membership) === y,
      "a valid remote workspace still creates a local member",
    );
  });
}

async function sharedWorkspace() {
  const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
    "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  );
  const { TabStateFlusher } = ChromeUtils.importESModule(
    "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs",
  );
  const marker = Services.uuid.generateUUID().toString().replace(/[{}]/g, "");
  const directory = PathUtils.join(
    PathUtils.profileDir,
    "workspaces",
    "archive",
  );
  const files = async () =>
    await IOUtils.exists(directory)
      ? (await IOUtils.getChildren(directory)).sort()
      : [];

  await withWindows(false, false, async (open) => {
    const a = await open();
    const b = await open();
    assert(
      a !== b && !PrivateBrowsingUtils.isWindowPrivate(a) &&
        !PrivateBrowsingUtils.isWindowPrivate(b),
      "two distinct normal windows",
    );
    const left = api(a);
    const right = api(b);
    const aFallback = a.gBrowser.selectedTab;
    const bFallback = b.gBrowser.selectedTab;
    const aInitial = left.getSelectedWorkspaceID();
    const y = right.getSelectedWorkspaceID();
    const x = left.createNoNameWorkspace();
    await waitFor(
      () => right.isWorkspaceID(x),
      "B sees the record created by A",
    );
    right.changeWorkspace(x);
    const aTab = a.gBrowser.selectedTab;
    const bTab = b.gBrowser.selectedTab;
    assert(
      aTab !== aFallback && bTab !== bFallback,
      "X owns a separate tab in each window",
    );

    // Put distinct, navigable history and independent extension data into X.
    const watch = async (win: TestWindow, tab: XULElement, side: string) => {
      assert(
        api(win).getSelectedWorkspaceID() === x &&
          tab.getAttribute(membership) === x,
        side + " selected a real X member",
      );
      const start = "about:robots#" + side + marker;
      const current = "about:mozilla#" + side + marker;
      for (const url of [start, current]) {
        const browser = win.gBrowser.getBrowserForTab(tab);
        browser.loadURI(Services.io.newURI(url), {
          triggeringPrincipal: Services.scriptSecurityManager
            .getSystemPrincipal(),
        });
        await waitFor(
          () => browser.currentURI?.spec === url && !tab.hasAttribute("busy"),
          side + " local navigation completed",
        );
        await TabStateFlusher.flush(browser);
        await waitFor(() => {
          const { urls, index } = history(tab);
          return urls[index - 1] === url;
        }, side + " session history updated");
      }
      globalThis.SessionStore.setCustomTabValue(tab, marker, side);
      const saved = history(tab);
      assert(
        saved.urls[saved.index - 2] === start,
        side + " has a previous history entry",
      );
      return () => {
        assert(
          win.gBrowser.tabs.length === 2 && win.gBrowser.tabs.includes(tab) &&
            tab.isConnected && tab.getAttribute(membership) === x,
          side + " original member retained",
        );
        assert(
          JSON.stringify(history(tab)) === JSON.stringify(saved) &&
            globalThis.SessionStore.getCustomTabValue(tab, marker) === side,
          side + " history and tab metadata retained",
        );
      };
    };
    const verifyA = await watch(a, aTab, "A");
    const verifyB = await watch(b, bTab, "B");
    right.changeWorkspace(y);
    await waitFor(() =>
      b.gBrowser.selectedTab === bFallback &&
      bTab.hasAttribute("hidden"), "B shows Y and hides X");
    const initialFiles = await files();
    const ownArchives = async () =>
      (await left.listArchivedWorkspaces()).filter((item) =>
        item.workspaceId === x && !initialFiles.includes(item.filePath)
      );
    try {
      await checkMenu(a, x, marker, "shared");
      assertEquals(
        await left.archiveWorkspace(x),
        null,
        "a hidden member in B prevents archive in A",
      );
      assert(
        JSON.stringify(await files()) === JSON.stringify(initialFiles),
        "no file added or removed on refusal",
      );
      assert(
        left.isWorkspaceID(x) && right.isWorkspaceID(x),
        "X remains available in both windows",
      );
      assert(
        left.getSelectedWorkspaceID() === x &&
          a.gBrowser.selectedTab === aTab &&
          !aTab.hasAttribute("hidden"),
        "A selection is preserved",
      );
      assert(
        right.getSelectedWorkspaceID() === y &&
          b.gBrowser.selectedTab === bFallback &&
          bFallback.getAttribute(membership) === y &&
          bTab.hasAttribute("hidden"),
        "B selection and hidden membership are preserved",
      );
      verifyA();
      verifyB();

      left.changeWorkspace(aInitial);
      assertEquals(a.gBrowser.selectedTab, aFallback, "A can leave X");
      left.changeWorkspace(x);
      right.changeWorkspace(x);
      assert(
        a.gBrowser.selectedTab === aTab && b.gBrowser.selectedTab === bTab &&
          !aTab.hasAttribute("hidden") && !bTab.hasAttribute("hidden"),
        "both windows return to their own X tab",
      );
      verifyA();
      verifyB();
      right.changeWorkspace(y);
      b.close();
      await waitFor(() => b.closed, "B closes before retry");
      verifyA();
      await checkMenu(a, x, marker, null);
      const ss = globalThis.SessionStore;
      const owner = "workspace-fallback@example.invalid";
      assert(aFallback.hidden, "the default member starts hidden");
      ss.setCustomTabValue(aFallback, "hiddenBy", owner);
      try {
        assertEquals(
          await left.archiveWorkspace(x),
          null,
          "a fallback claimed by another feature prevents archive",
        );
        assert(
          left.isWorkspaceID(x) && a.gBrowser.selectedTab === aTab &&
            left.getSelectedWorkspaceID() === x && aFallback.hidden &&
            ss.getCustomTabValue(aFallback, "hiddenBy") === owner,
          "no fallback selection or loss of the existing visibility owner",
        );
        verifyA();
        assertEquals((await ownArchives()).length, 0, "no archive was written");
        await checkMenu(a, x, marker, "no-fallback");
      } finally {
        assert(
          "deleteCustomTabValue" in ss &&
            typeof ss.deleteCustomTabValue === "function",
          "can release the visibility owner",
        );
        ss.deleteCustomTabValue(aFallback, "hiddenBy");
      }
      await checkMenu(a, x, marker, null);
      const id = await left.archiveWorkspace(x);
      assert(
        id && !left.isWorkspaceID(x),
        "archive succeeds when A is the only live owner",
      );
      await waitFor(() => !aTab.isConnected, "archived A member closed");
      assertEquals(
        a.gBrowser.selectedTab,
        aFallback,
        "A retains its fallback tab",
      );
      const own = await ownArchives();
      assert(
        own.length === 1 && own[0].archiveId === id && own[0].tabCount === 1,
        "only the remaining window's tab is archived",
      );
    } finally {
      for (const item of await ownArchives()) {
        await left.deleteArchivedWorkspace(item.archiveId);
      }
    }
  });
}

async function mixedSplit(action: "archive" | "delete" | "select") {
  const { TabStateFlusher } = ChromeUtils.importESModule(
    "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs",
  );
  const marker = Services.uuid.generateUUID().toString().replace(/[{}]/g, "");
  const owner = "workspace-split@example.invalid";
  const ss = globalThis.SessionStore;
  await withWindows(false, false, async (open) => {
    const win = await open();
    const ws = api(win);
    const gb = win.gBrowser;
    const fallback = gb.selectedTab;
    const a = ws.getSelectedWorkspaceID();
    const x = ws.createNoNameWorkspace();
    const first = gb.selectedTab;
    const principal = Services.scriptSecurityManager.getSystemPrincipal();
    const add = () =>
      gb.addTab("about:blank", {
        triggeringPrincipal: principal,
        inBackground: true,
        skipAnimation: true,
      });
    const peer = add();
    // Keep an ordinary visible tab for the native about:opentabs picker.
    const ordinary = add();
    assert(
      "addTabSplitView" in gb && typeof gb.addTabSplitView === "function",
      "native split view is available",
    );
    gb.addTabSplitView([first, peer], { insertBefore: first });
    gb.selectedTab = first;
    const wrapper = peer.parentElement;
    assert(
      wrapper?.localName === "tab-split-view-wrapper" &&
        first.parentElement === wrapper && !ordinary.hidden &&
        [first, peer, ordinary].every((t) => t.getAttribute(membership) === x),
      "X initially owns both panes and an ordinary tab",
    );
    const browser = gb.getBrowserForTab(peer);
    const previous = "about:robots#" + marker;
    for (const url of [previous, "about:opentabs"]) {
      browser.loadURI(Services.io.newURI(url), {
        triggeringPrincipal: principal,
      });
      await waitFor(
        () => browser.currentURI?.spec === url && !peer.hasAttribute("busy"),
        "the split pane finished navigation",
      );
      await TabStateFlusher.flush(browser);
      await waitFor(() => {
        const { urls, index } = history(peer);
        return urls[index - 1] === url;
      }, "the split pane has its own history");
    }
    const saved = history(peer);
    assert(
      saved.urls[saved.index - 2] === previous,
      "Back can reach the previous page",
    );
    ss.setCustomTabValue(peer, marker, "retained");
    if (action !== "select") ws.changeWorkspace(a);
    const order = Array.from(gb.tabs);
    const closed: string[] = [];
    for (
      const [name, tab] of [
        ["first", first],
        ["peer", peer],
        ["ordinary", ordinary],
        ["fallback", fallback],
      ] as const
    ) {
      tab.addEventListener("TabClose", () => closed.push(name));
    }
    // Model a late membership update without dismantling the native split.
    // Closing its other pane can cause Gecko to close about:opentabs as well.
    const transfer = () => {
      peer.setAttribute(membership, a);
      if (!peer.hidden) gb.hideTab(peer);
      ss.setCustomTabValue(peer, "hiddenBy", owner);
    };
    const ownArchives = async () =>
      (await ws.listArchivedWorkspaces()).filter((item) =>
        item.workspaceId === x
      );
    try {
      let result: string | null = null;
      if (action === "archive") {
        transfer();
        result = await ws.archiveWorkspace(x);
      } else {
        await checkMenu(win, x, marker, null, () => {
          if (action === "select") {
            fallback.addEventListener("TabSelect", transfer, { once: true });
          } else transfer();
        });
      }
      const archives = await ownArchives();
      assertEquals(closed.join(), "", "no direct or induced tab closure");
      assertEquals(result, null, "no partial archive");
      assertEquals(archives.length, 0, "no file for a mixed split");
      assert(
        ws.isWorkspaceID(x) && gb.selectedTab === fallback &&
          gb.tabs.length === order.length && order.every((tab, i) =>
            gb.tabs[i] === tab
          ) &&
          first.parentElement === wrapper && peer.parentElement === wrapper &&
          first.getAttribute(membership) === x &&
          peer.getAttribute(membership) === a &&
          peer.hidden && ss.getCustomTabValue(peer, "hiddenBy") === owner &&
          ss.getCustomTabValue(peer, marker) === "retained" &&
          JSON.stringify(history(peer)) === JSON.stringify(saved),
        "the foreign pane, its owner, membership, order and history survive",
      );
      await checkMenu(win, x, marker, "mixed-split");
      // Once the split belongs to a single workspace, explicit deletion still works.
      peer.setAttribute(membership, x);
      assert(
        "deleteCustomTabValue" in ss &&
          typeof ss.deleteCustomTabValue === "function",
        "can release the visibility owner",
      );
      ss.deleteCustomTabValue(peer, "hiddenBy");
      await checkMenu(win, x, marker, null, () => {});
      assert(
        !ws.isWorkspaceID(x) && gb.tabs.length === 1 &&
          gb.selectedTab === fallback && !fallback.hidden,
        "same-workspace deletion preserves the other workspace",
      );
    } finally {
      for (const archive of await ownArchives()) {
        await ws.deleteArchivedWorkspace(archive.archiveId);
      }
    }
  });
}

export async function runAllTests(): Promise<void> {
  await runTests("workspaceArchiveWindows.test.ts", [{
    name: "empty and stale orders cannot redirect workspace switches",
    fn: staleWorkspaceOrder,
  }, {
    name:
      "a captured switch cannot recreate a workspace deleted by another window",
    fn: staleWorkspaceCommand,
  }, {
    name:
      "a second normal window with hidden members prevents a partial workspace archive",
    fn: sharedWorkspace,
  }, {
    name: "archive refuses a split with another workspace's hidden pane",
    fn: () => mixedSplit("archive"),
  }, {
    name: "delete rechecks the split after the menu opens",
    fn: () => mixedSplit("delete"),
  }, {
    name: "fallback selection cannot authorize a partial delete",
    fn: () => mixedSplit("select"),
  }]);
}
