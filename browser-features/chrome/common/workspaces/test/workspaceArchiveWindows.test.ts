// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";
import type { WorkspacesService } from "../workspacesService.ts";
import { WORKSPACE_TAB_ATTRIBUTION_ID as membership } from "../utils/workspaces-static-names.ts";
import type { TestWindow } from "./workspace-last-tab-test-types.ts";
import { waitFor, withWindows } from "./workspace-last-tab-test-utils.ts";
import type { WorkspaceSyncMenuItem } from "./workspace-sync-menu-test-types.ts";

function api(win: TestWindow) {
  return win.workspacesFuncs as unknown as Pick<
    WorkspacesService,
    | "createNoNameWorkspace"
    | "changeWorkspace"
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
  shared: boolean,
  blockedFallback = false,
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
      const disabled = (shared || blockedFallback) && key !== "manage";
      assertEquals(command.disabled, disabled, key + " native availability");
      assertEquals(
        command.getAttribute("disabled"),
        disabled ? "true" : null,
        key + " XUL disabled attribute",
      );
    }
    const noFallback = item("no-fallback");
    if (blockedFallback) {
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
    if (shared) {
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

    // The previous workspace is still valid. A new, unrecognized target
    // must not inherit its now-enabled or disabled commands.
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
      await checkMenu(a, x, marker, true);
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
      await checkMenu(a, x, marker, false);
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
        await checkMenu(a, x, marker, false, true);
      } finally {
        assert(
          "deleteCustomTabValue" in ss &&
            typeof ss.deleteCustomTabValue === "function",
          "can release the visibility owner",
        );
        ss.deleteCustomTabValue(aFallback, "hiddenBy");
      }
      await checkMenu(a, x, marker, false);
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

export async function runAllTests(): Promise<void> {
  await runTests("workspaceArchiveWindows.test.ts", [{
    name:
      "a second normal window with hidden members prevents a partial workspace archive",
    fn: sharedWorkspace,
  }]);
}
