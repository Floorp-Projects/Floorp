// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";
import {
  WORKSPACE_TAB_ATTRIBUTION_ID as membership,
  WORKSPACE_TAB_MOVED_EVENT,
} from "../utils/workspaces-static-names.ts";
import type {
  WorkspaceFlowPopup,
  WorkspaceFlowWindow,
} from "./workspace-development-flow-types.ts";
import { withMenuCleanup } from "./workspace-development-menu-cleanup.ts";
import { waitFor, withWindows } from "./workspace-last-tab-test-utils.ts";

const trial = "nora.dev.workspace_tab_session";
const otherOwner = "workspace-move-test@example.invalid";

async function exercise(
  scenario:
    | "move"
    | "other-owner"
    | "retired"
    | "retargeted"
    | "refresh"
    | "alternate"
    | "switch"
    | "split",
  managed = true,
) {
  const prefs = Services.prefs;
  const hadTrial = prefs.prefHasUserValue(trial);
  const previous = prefs.getBoolPref(trial, false);
  const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
    "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  );
  try {
    prefs.setBoolPref(trial, managed);
    await withWindows(false, false, async (open) => {
      const win = await open() as WorkspaceFlowWindow;
      const gb = win.gBrowser;
      const api = win.workspacesFuncs as typeof win.workspacesFuncs & {
        ownsTabVisibility(): boolean;
      };
      assert(
        !PrivateBrowsingUtils.isWindowPrivate(win) && api?.ownsTabVisibility(),
        "the additional normal window owns visibility",
      );
      const a = api.getSelectedWorkspaceID();
      const fallback = gb.selectedTab as XULElement;
      const moving = gb.addTab("about:blank", {
        triggeringPrincipal: Services.scriptSecurityManager
          .getSystemPrincipal(),
        inBackground: true,
      }) as XULElement;
      gb.selectedTab = moving;
      const b = api.createNoNameWorkspace();
      const destination = gb.selectedTab as XULElement;
      api.changeWorkspace(a);
      await waitFor(
        () =>
          gb.selectedTab === moving && !moving.hidden && !fallback.hidden &&
          destination.hidden && api.getSelectedWorkspaceID() === a,
        "A has two visible tabs and B is hidden",
      );
      const tabs = Array.from(gb.tabs);
      assert(
        tabs.length === 3 && a !== b && moving.getAttribute(membership) === a &&
          fallback.getAttribute(membership) === a &&
          destination.getAttribute(membership) === b,
        "the selection has exactly one possible fallback in A",
      );
      const ss = globalThis.SessionStore;
      if (scenario === "alternate") {
        api.changeWorkspace(b);
        assert(
          gb.selectedTab === destination && moving.hidden && fallback.hidden,
          "A has two hidden members",
        );
        ss.setCustomTabValue(moving, "hiddenBy", otherOwner);
        const shows: Event[] = [];
        moving.addEventListener("TabShow", (event) => shows.push(event));
        api.changeWorkspace(a);
        assert(
          gb.selectedTab === fallback && !fallback.hidden &&
            destination.hidden &&
            api.getSelectedWorkspaceID() === a && shows.length === 0 &&
            moving.hidden &&
            ss.getCustomTabValue(moving, "hiddenBy") === otherOwner &&
            gb.tabs.length === tabs.length,
          "a safe member remains accessible when the last selection is claimed",
        );
        return;
      }
      if (scenario === "refresh") {
        gb.hideTab(fallback, otherOwner);
        const shows: Event[] = [];
        fallback.addEventListener("TabShow", (event) => shows.push(event));
        for (const id of [a, b, a]) {
          api.changeWorkspace(id);
          assert(
            api.getSelectedWorkspaceID() === id &&
              gb.selectedTab === (id === a ? moving : destination) &&
              !gb.selectedTab.hidden,
            "refresh and round trip preserve the ordinary selection",
          );
          assert(
            shows.length === 0 && fallback.hidden &&
              ss.getCustomTabValue(fallback, "hiddenBy") === otherOwner &&
              fallback.getAttribute(membership) === a,
            "a background tab stays with its owner even during a refresh",
          );
        }
        return;
      }
      if (scenario === "switch" || scenario === "split") {
        const split = scenario === "split";
        if (split) {
          assert(
            "addTabSplitView" in gb && typeof gb.addTabSplitView === "function",
            "native split view is available",
          );
          gb.addTabSplitView([fallback, moving], { insertBefore: fallback });
          gb.selectedTab = moving;
          api.changeWorkspace(b);
          assert(
            fallback.hidden && moving.hidden && gb.selectedTab === destination,
            "both panes are hidden in the other workspace",
          );
        }
        const protectedTab = split ? fallback : destination;
        const target = split ? a : b;
        const current = split ? destination : moving;
        const shows: Event[] = [];
        const ready: Event[] = [];
        protectedTab.addEventListener("TabShow", (event) => shows.push(event));
        win.addEventListener(
          "floorp-workspace-container-ready",
          (event) => ready.push(event),
        );
        ss.setCustomTabValue(protectedTab, "hiddenBy", otherOwner);
        api.changeWorkspace(target);
        assert(
          gb.selectedTab === current && !current.hidden &&
            protectedTab.hidden &&
            api.getSelectedWorkspaceID() === (split ? b : a) &&
            shows.length === 0 && ready.length === 0 &&
            ss.getCustomTabValue(protectedTab, "hiddenBy") === otherOwner,
          "a refused switch neither reveals nor takes ownership of the tab",
        );
        assert(
          "deleteCustomTabValue" in ss &&
            typeof ss.deleteCustomTabValue === "function",
          "native SessionStore can release the claim",
        );
        ss.deleteCustomTabValue(protectedTab, "hiddenBy");
        api.changeWorkspace(target);
        assert(
          gb.selectedTab === (split ? moving : destination) &&
            !protectedTab.hidden && api.getSelectedWorkspaceID() === target &&
            gb.tabs.length === tabs.length,
          "release permits a normal switch without creating another tab",
        );
        assertEquals(ready.length, 1, "one successful switch");
        assertEquals(shows.length, 1, "one native reveal after release");
        return;
      }
      const root = win.document.getElementById("tabContextMenu") as
        | WorkspaceFlowPopup
        | null;
      const menu = win.document.getElementById(
        "context_MoveTabToOtherWorkspace",
      );
      const popup = win.document.getElementById("WorkspacesTabContextMenu") as
        | WorkspaceFlowPopup
        | null;
      assert(root && menu && popup, "native workspace menu is installed");
      let moves = 0;
      const count = () => moves++;
      win.addEventListener(WORKSPACE_TAB_MOVED_EVENT, count);
      await withMenuCleanup(async () => {
        root.openPopup(moving, "after_start", 0, 0, true, false);
        await waitFor(() => root.state === "open", "tab context menu opens");
        assert(win.TabContextMenu.contextTab === moving, "native target is a");
        popup.openPopup(menu, "end_before", 0, 0, false, false);
        await waitFor(() => popup.state === "open", "workspace submenu opens");
        const key = "floorp.workspaces.tab.target." + encodeURIComponent(b);
        const item = Array.from(popup.children).find((child) =>
          child.getAttribute("data-floorp-context-menu-key") === key
        );
        assert(item && !item.hasAttribute("disabled"), "B is available");

        // Change the window only after the native command has been offered.
        if (scenario === "move") {
          popup.activateItem(item);
          await waitFor(() => moves === 1, "the native move event fires");
          assert(
            gb.selectedTab === fallback && !fallback.hidden && moving.hidden &&
              moving.getAttribute(membership) === b && destination.hidden,
            "moving to B selects the ordinary fallback in A",
          );
        } else {
          if (scenario === "other-owner") {
            gb.hideTab(fallback, otherOwner);
            assert(
              fallback.hidden &&
                globalThis.SessionStore.getCustomTabValue(
                    fallback,
                    "hiddenBy",
                  ) === otherOwner,
              "another owner hid the only fallback",
            );
          } else if (scenario === "retired") {
            prefs.setBoolPref(trial, false);
            assert(
              !api.ownsTabVisibility() && !destination.hidden,
              "Core retired the controller and released B",
            );
            prefs.setBoolPref(trial, true);
            assert(
              !api.ownsTabVisibility(),
              "reenabling cannot revive the old controller",
            );
          } else {
            win.TabContextMenu.contextTab = fallback;
            assert(
              win.TabContextMenu.contextTab === fallback,
              "context changed",
            );
          }
          // Exercise the original listener even if the UI disabled the item.
          item.dispatchEvent(new Event("command"));
          if (scenario === "other-owner") {
            assert(
              fallback.hidden &&
                globalThis.SessionStore.getCustomTabValue(
                    fallback,
                    "hiddenBy",
                  ) === otherOwner,
              "a refused move cannot show the other owner's tab or erase hiddenBy",
            );
          } else assert(!fallback.hidden, "the other tab remains visible");
          assertEquals(moves, 0, "a refused move emits no membership event");
          assert(
            gb.selectedTab === moving && !moving.hidden &&
              moving.getAttribute(membership) === a &&
              destination.hidden === (scenario !== "retired"),
            "a refused move preserves the selection, membership and visibility",
          );
        }
        assert(
          api.getSelectedWorkspaceID() === a &&
            fallback.getAttribute(membership) === a &&
            destination.getAttribute(membership) === b &&
            gb.tabs.length === tabs.length &&
            tabs.every((tab, index) => gb.tabs[index] === tab),
          "workspace, remaining memberships and exact tab order are preserved",
        );
        if (scenario !== "retired") {
          assert(
            api.ownsTabVisibility(),
            "the active controller is still usable",
          );
          if (!managed) return;
          prefs.setBoolPref(trial, false);
          assert(
            !api.ownsTabVisibility() && !destination.hidden && !moving.hidden,
            "this window used the managed session and releases its own tabs",
          );
        }
      }, async () => {
        win.removeEventListener(WORKSPACE_TAB_MOVED_EVENT, count);
        if (
          scenario === "retargeted" &&
          win.TabContextMenu.contextTab === fallback
        ) {
          win.TabContextMenu.contextTab = moving;
        }
        popup.hidePopup();
        root.hidePopup();
        await waitFor(
          () => popup.state === "closed" && root.state === "closed",
          "native menus close",
        );
      });
    });
  } finally {
    if (hadTrial) prefs.setBoolPref(trial, previous);
    else prefs.clearUserPref(trial);
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("workspaceManagedMove.test.ts", [
    { name: "managed native move to B", fn: () => exercise("move") },
    {
      name: "refuse a move with no safe fallback",
      fn: () => exercise("other-owner"),
    },
    {
      name: "refuse a move after session retirement",
      fn: () => exercise("retired"),
    },
    {
      name: "refuse a move after the context tab changes",
      fn: () => exercise("retargeted"),
    },
    {
      name: "legacy refresh and round trip preserve a background owner",
      fn: () => exercise("refresh", false),
    },
    {
      name: "legacy switch waits for another owner's release",
      fn: () => exercise("switch", false),
    },
    {
      name: "legacy switch can still reach an unclaimed member",
      fn: () => exercise("alternate", false),
    },
    {
      name: "legacy switch respects the other native split pane's owner",
      fn: () => exercise("split", false),
    },
    { name: "legacy native move to B", fn: () => exercise("move", false) },
    {
      name: "legacy move refuses an externally hidden fallback",
      fn: () => exercise("other-owner", false),
    },
  ]);
}
