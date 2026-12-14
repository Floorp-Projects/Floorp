// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";
import {
  WORKSPACE_LAST_SHOW_ID as lastShow,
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
    | "fill"
    | "busy"
    | "busy-ready"
    | "move"
    | "other-owner"
    | "retired"
    | "retargeted"
    | "refresh"
    | "alternate"
    | "claim"
    | "claim-member"
    | "claim-redirect"
    | "claim-owner"
    | "claim-restore"
    | "show-owner"
    | "show-unassigned"
    | "redirect-member"
    | "braced"
    | "stale-last-show"
    | "delete-alternate"
    | "delete-reveal"
    | "delete-create"
    | "delete-empty"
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
      if (scenario === "fill") {
        const ready = async () => {
          win.dispatchEvent(new Event("SSWindowStateReady"));
          await Promise.resolve();
        };
        fallback.removeAttribute(membership);
        ss.setCustomTabValue(fallback, "hiddenBy", otherOwner);
        try {
          await ready();
          assert(
            !fallback.hasAttribute(membership) &&
              ss.getCustomTabValue(fallback, "hiddenBy") === otherOwner &&
              api.ownsTabVisibility(),
            "refresh cannot assign a tab claimed by another owner",
          );
        } finally {
          assert(
            "deleteCustomTabValue" in ss &&
              typeof ss.deleteCustomTabValue === "function",
            "native SessionStore can release the missing member's claim",
          );
          ss.deleteCustomTabValue(fallback, "hiddenBy");
        }
        for (const raw of ["", "unreadable"]) {
          fallback.setAttribute(membership, raw);
          await ready();
          assert(
            fallback.hasAttribute(membership) &&
              fallback.getAttribute(membership) === raw,
            "present but unknown membership is not an absent annotation",
          );
        }
        fallback.removeAttribute(membership);
        await ready();
        assert(
          fallback.getAttribute(membership) === a && !fallback.hidden &&
            moving.getAttribute(membership) === a &&
            destination.getAttribute(membership) === b &&
            gb.selectedTab === moving && !moving.hidden && destination.hidden &&
            tabs.length === gb.tabs.length && tabs.every((tab, i) =>
              gb.tabs[i] === tab
            ),
          "a fresh refresh can fill an unclaimed ordinary tab and keep the original selection",
        );
        api.changeWorkspace(b);
        assert(
          gb.selectedTab === destination && fallback.hidden && moving.hidden &&
            !destination.hidden && api.getSelectedWorkspaceID() === b,
          "the newly assigned member participates in the next workspace switch",
        );
        return;
      }
      if (scenario === "busy" || scenario === "busy-ready") {
        // Interrupt a Ready refresh after the selection was read. No
        // membership or last-show decision may cross into the next restore.
        fallback.removeAttribute(membership);
        moving.removeAttribute(lastShow);
        const ready = () => win.dispatchEvent(new Event("SSWindowStateReady"));
        const saved = Object.getOwnPropertyDescriptor(moving, "getAttribute");
        const read = moving.getAttribute.bind(moving);
        let interrupted = false, paused = false;
        Object.defineProperty(moving, "getAttribute", {
          configurable: true,
          value: (name: string) => {
            const value = read(name);
            if (name === membership && !interrupted) {
              interrupted = true;
              win.dispatchEvent(new Event("SSWindowStateBusy"));
              paused = !api.ownsTabVisibility();
              if (scenario === "busy-ready") ready();
            }
            return value;
          },
        });
        try {
          ready();
          await Promise.resolve();
          assert(
            interrupted && paused,
            "the original observation lost readiness",
          );
          assert(
            !fallback.hasAttribute(membership) &&
              !moving.hasAttribute(lastShow),
            "the interrupted refresh cannot annotate either tab",
          );
        } finally {
          if (saved) Object.defineProperty(moving, "getAttribute", saved);
          else Reflect.deleteProperty(moving, "getAttribute");
          if (scenario === "busy") ready();
        }
        await waitFor(
          () =>
            api.ownsTabVisibility() && destination.hidden &&
            fallback.getAttribute(membership) === a &&
            moving.getAttribute(lastShow) === a,
          "the subsequent Ready re-observes and applies the correct workspace",
        );
        assert(
          gb.selectedTab === moving && !moving.hidden && !fallback.hidden &&
            destination.getAttribute(membership) === b &&
            gb.tabs.length === tabs.length &&
            tabs.every((tab, i) => gb.tabs[i] === tab),
          "restore keeps all tabs and their selection",
        );
        return;
      }
      if (
        scenario === "show-owner" || scenario === "show-unassigned" ||
        scenario === "redirect-member"
      ) {
        const unassigned = scenario === "show-unassigned";
        const redirect = scenario === "redirect-member";
        if (unassigned) destination.removeAttribute(membership);
        let events = 0, notices = 0;
        win.addEventListener(
          "floorp-workspace-container-ready",
          () => notices++,
        );
        destination.addEventListener(redirect ? "TabSelect" : "TabShow", () => {
          events++;
          if (redirect) gb.selectedTab = fallback;
          else ss.setCustomTabValue(destination, "hiddenBy", otherOwner);
        }, { once: true });
        api.changeWorkspace(b);
        assertEquals(events, 1, "the competing handler ran");
        assertEquals(
          ss.getCustomTabValue(destination, "hiddenBy"),
          redirect ? "" : otherOwner,
          "revealing the tab must not erase a new visibility claim",
        );
        assert(
          gb.selectedTab === (redirect ? fallback : moving) &&
            api.getSelectedWorkspaceID() === a &&
            !moving.hidden && !fallback.hidden && notices === 0 &&
            gb.tabs.length === tabs.length &&
            destination.getAttribute(membership) === (unassigned ? null : b),
          "interrupted selection cannot commit the switch or reassign a tab",
        );
        return;
      }
      if (scenario.startsWith("claim")) {
        // B has no members. During native selection another handler may
        // acquire the only unattributed tab or choose a different one.
        destination.removeAttribute(membership);
        const ready: Event[] = [];
        win.addEventListener(
          "floorp-workspace-container-ready",
          (event) => ready.push(event),
        );
        let selected = false;
        destination.addEventListener("TabSelect", () => {
          selected = true;
          if (scenario === "claim-member") {
            destination.setAttribute(membership, a);
          }
          if (scenario === "claim-redirect") gb.selectedTab = fallback;
          if (scenario === "claim-owner") {
            ss.setCustomTabValue(destination, "hiddenBy", otherOwner);
          }
          if (scenario === "claim-restore") {
            win.dispatchEvent(new Event("SSWindowStateBusy"));
            win.dispatchEvent(new Event("SSWindowStateReady"));
          }
        }, { once: true });
        api.changeWorkspace(b);
        const claimed = scenario === "claim";
        assert(
          selected &&
            gb.selectedTab ===
              (scenario === "claim-redirect" ? fallback : destination),
          scenario + " respects the last native selection",
        );
        assertEquals(
          destination.getAttribute(membership),
          claimed ? b : scenario === "claim-member" ? a : null,
          scenario + " never overwrites an intervening owner",
        );
        assertEquals(
          ss.getCustomTabValue(destination, "hiddenBy"),
          scenario === "claim-owner" ? otherOwner : "",
          scenario + " preserves visibility ownership",
        );
        assert(
          api.getSelectedWorkspaceID() === (claimed ? b : a) &&
            ready.length === (claimed ? 1 : 0) && moving.hidden === claimed &&
            fallback.hidden === claimed && gb.tabs.length === tabs.length &&
            tabs.every((tab, i) => gb.tabs[i] === tab),
          scenario + " switches and hides A only after a successful claim",
        );
        return;
      }
      if (scenario === "braced" || scenario === "stale-last-show") {
        api.changeWorkspace(b);
        assert(
          gb.selectedTab === destination && moving.hidden && fallback.hidden &&
            moving.getAttribute(lastShow) === a,
          "A has two hidden members and remembers the second",
        );
        if (scenario === "braced") {
          for (const tab of [moving, fallback]) {
            tab.setAttribute(membership, "{" + a + "}");
            tab.removeAttribute(lastShow);
          }
        } else {
          // Restored last-show metadata can outlive a membership change.
          moving.setAttribute(membership, b);
        }
        const safe = scenario === "braced" ? moving : fallback;
        const protectedTab = safe === moving ? fallback : moving;
        const history = (tab: XULElement) => {
          const { entries, index } = JSON.parse(ss.getTabState(tab)) as {
            entries: { url: string }[];
            index?: number;
          };
          return JSON.stringify([index, entries.map((entry) => entry.url)]);
        };
        const saved = tabs.map(history);
        const ids = tabs.map((tab) => tab.getAttribute(membership));
        const shows: Event[] = [];
        for (const tab of [moving, fallback]) {
          ss.setCustomTabValue(tab, "hiddenBy", otherOwner);
          tab.addEventListener("TabShow", (event) => shows.push(event));
        }
        api.changeWorkspace(a);
        assert(
          gb.selectedTab === destination &&
            api.getSelectedWorkspaceID() === b &&
            gb.tabs.length === tabs.length && moving.hidden &&
            fallback.hidden &&
            [moving, fallback].every((tab) =>
              ss.getCustomTabValue(tab, "hiddenBy") === otherOwner
            ),
          "a populated but fully claimed workspace is not empty",
        );
        assertEquals(shows.length, 0, "no protected member was revealed");
        assert(
          "deleteCustomTabValue" in ss &&
            typeof ss.deleteCustomTabValue === "function",
          "native SessionStore can release one claim",
        );
        ss.deleteCustomTabValue(safe, "hiddenBy");
        api.changeWorkspace(a);
        assert(
          gb.selectedTab === safe && api.getSelectedWorkspaceID() === a &&
            !safe.hidden && destination.hidden && protectedTab.hidden &&
            ss.getCustomTabValue(protectedTab, "hiddenBy") === otherOwner &&
            shows.length === 1 && shows[0].target === safe,
          "switch reaches only the available member of A",
        );
        assert(
          gb.tabs.length === tabs.length &&
            tabs.every((tab, i) =>
              gb.tabs[i] === tab && tab.getAttribute(membership) === ids[i] &&
              history(tab) === saved[i]
            ),
          "switch preserves exact tab order, raw memberships and histories",
        );
        return;
      }
      if (scenario.startsWith("delete-")) {
        api.changeWorkspace(b);
        assert(
          gb.selectedTab === destination && moving.hidden && fallback.hidden &&
            gb.tabs[0] === fallback && gb.tabs[1] === moving,
          "the first of two hidden A members precedes a safe destination",
        );
        const empty = scenario === "delete-create" ||
          scenario === "delete-empty";
        const interrupted = scenario === "delete-create" ||
          scenario === "delete-reveal";
        const claimed: XULElement[] = [];
        if (empty) {
          // All three tabs now belong to B. Deleting B must first create
          // a safe selection in the empty default workspace A.
          for (const tab of [moving, fallback]) tab.setAttribute(membership, b);
          gb.tabContainer.addEventListener("TabOpen", (event) => {
            const tab = event.target as XULElement;
            claimed.push(tab);
            if (interrupted) gb.hideTab(tab, otherOwner);
          }, { once: true });
        } else {
          ss.setCustomTabValue(fallback, "hiddenBy", otherOwner);
          if (interrupted) {
            moving.addEventListener("TabShow", () => {
              claimed.push(moving);
              ss.setCustomTabValue(moving, "hiddenBy", otherOwner);
            }, { once: true });
          }
        }
        const shows: Event[] = [];
        fallback.addEventListener("TabShow", (event) => shows.push(event));
        const doc = win.document as Document & { popupNode?: Element | null };
        const popup = doc.getElementById(
          "workspaces-toolbar-item-context-menu",
        );
        assert(popup, "real workspace context popup is installed");
        const previous = doc.popupNode;
        const hadPopupNode = "popupNode" in doc;
        const target = doc.createXULElement("toolbarbutton");
        target.id = "workspace-" + b;
        target.setAttribute("hidden", "true");
        doc.documentElement.appendChild(target);
        try {
          doc.popupNode = target;
          popup.dispatchEvent(
            new Event("popupshowing", { bubbles: true, cancelable: true }),
          );
          await Promise.resolve();
          const command = popup.querySelector(
            '[data-floorp-context-menu-key="floorp.workspaces.delete"]',
          );
          assert(
            command && !command.hasAttribute("disabled") &&
              command.getAttribute("hidden") !== "true",
            "the deletion can start with a viable destination",
          );
          const closed: Event[] = [];
          for (const tab of tabs) {
            tab.addEventListener("TabClose", (event) => closed.push(event));
          }
          command.dispatchEvent(new Event("command"));
          if (interrupted) {
            assertEquals(
              claimed.length,
              1,
              scenario + " intervening handler ran",
            );
            assertEquals(
              ss.getCustomTabValue(claimed[0], "hiddenBy"),
              otherOwner,
              scenario + " preserves the intervening claim",
            );
            assert(
              !closed.length && tabs.every((tab) =>
                tab.isConnected && gb.tabs.includes(tab)
              ) &&
                gb.tabs.length === tabs.length + (empty ? 1 : 0) &&
                !destination.hidden &&
                gb.selectedTab === destination &&
                api.getSelectedWorkspaceID() === b &&
                destination.getAttribute(membership) === b &&
                claimed[0].getAttribute(membership) === (empty ? b : a),
              scenario + " does not close any source tab or switch ownership",
            );
            return;
          }
          if (empty) {
            await waitFor(
              () => tabs.every((tab) => !tab.isConnected),
              "all original B tabs close",
            );
            assert(
              claimed.length === 1 && closed.length === 3 &&
                gb.tabs.length === 1 &&
                gb.selectedTab === claimed[0] && !claimed[0].hidden &&
                claimed[0].getAttribute(membership) === a &&
                api.getSelectedWorkspaceID() === a,
              "successful deletion selects exactly the newly created A tab",
            );
            return;
          }
          await waitFor(() => !destination.isConnected, "only B closes");
          assert(
            gb.selectedTab === moving && !moving.hidden && fallback.hidden &&
              api.getSelectedWorkspaceID() === a && shows.length === 0 &&
              ss.getCustomTabValue(fallback, "hiddenBy") === otherOwner &&
              gb.tabs.length === 2 && gb.tabs[0] === fallback &&
              gb.tabs[1] === moving && moving.getAttribute(membership) === a &&
              fallback.getAttribute(membership) === a,
            "deleting B reaches A without revealing or replacing its protected first member",
          );
        } finally {
          popup.dispatchEvent(new Event("popuphiding", { bubbles: true }));
          if (hadPopupNode) doc.popupNode = previous;
          else Reflect.deleteProperty(doc, "popupNode");
          target.remove();
        }
        return;
      }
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
    {
      name:
        "managed empty workspace cannot claim an existing tab across restore",
      fn: () => exercise("claim-restore"),
    },
    {
      name: "only Core can fill an ordinary tab with no existing annotation",
      fn: () => exercise("fill"),
    },
    ...(["busy", "busy-ready"] as const).map((scenario) => ({
      name: "managed refresh interrupted by " + scenario,
      fn: () => exercise(scenario),
    })),
    ...[true, false].flatMap((managed) =>
      (["delete-reveal", "delete-create", "delete-empty"] as const).map(
        (scenario) => ({
          name: (managed ? "managed" : "legacy") + " destination " + scenario,
          fn: () => exercise(scenario, managed),
        }),
      )
    ),
    ...[true, false].flatMap((managed) =>
      (["show-owner", "show-unassigned", "redirect-member"] as const).map((
        scenario,
      ) => ({
        name: (managed ? "managed" : "legacy") + " interrupted switch " +
          scenario,
        fn: () => exercise(scenario, managed),
      }))
    ),
    ...[true, false].flatMap((managed) =>
      (["claim", "claim-member", "claim-redirect", "claim-owner"] as const).map(
        (scenario) => ({
          name: (managed ? "managed" : "legacy") + " empty workspace " +
            scenario,
          fn: () => exercise(scenario, managed),
        }),
      )
    ),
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
      name: "managed switch waits for another owner's release",
      fn: () => exercise("switch"),
    },
    {
      name: "managed switch can still reach an unclaimed member",
      fn: () => exercise("alternate"),
    },
    {
      name: "managed switch finds brace-wrapped restored memberships",
      fn: () => exercise("braced"),
    },
    {
      name: "managed switch ignores a last-show marker on a nonmember",
      fn: () => exercise("stale-last-show"),
    },
    {
      name: "legacy switch finds brace-wrapped restored memberships",
      fn: () => exercise("braced", false),
    },
    {
      name: "managed deletion skips a protected first destination member",
      fn: () => exercise("delete-alternate"),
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
