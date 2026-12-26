// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";
import {
  addHiddenWorkspace,
  settle,
  waitFor,
  withWindows,
} from "./workspace-last-tab-test-utils.ts";
import {
  WORKSPACE_DATA_PREF_NAME,
  WORKSPACE_TAB_ATTRIBUTION_ID,
} from "../utils/workspaces-static-names.ts";
import { getOriginUserContextId } from "../utils/tab-replacement-lifecycle.ts";
import type { TestWindow } from "./workspace-last-tab-test-types.ts";
import type { WorkspacesService } from "../workspacesService.ts";

async function withContainer(
  exercise: (win: TestWindow, id: number) => Promise<void>,
) {
  const { ContextualIdentityService } = ChromeUtils.importESModule(
    "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs",
  );
  const { userContextId } = ContextualIdentityService.create(
    "Workspace " + Services.uuid.generateUUID().toString(),
    "fingerprint",
    "blue",
  );
  try {
    await withWindows(false, false, async (open) => {
      const win = await open();
      const api = win.workspacesFuncs as unknown as Pick<
        WorkspacesService,
        "getSelectedWorkspaceID" | "getCurrentWorkspaceUserContextId"
      >;
      const workspace = api.getSelectedWorkspaceID();
      const data = JSON.parse(
        Services.prefs.getStringPref(WORKSPACE_DATA_PREF_NAME),
      ) as { data: [string, { userContextId: number }][] };
      const entry = data.data.find(([id]) => id === workspace);
      assert(entry, "workspace present");
      entry[1].userContextId = userContextId;
      Services.prefs.setStringPref(
        WORKSPACE_DATA_PREF_NAME,
        JSON.stringify(data),
      );
      await waitFor(
        () => api.getCurrentWorkspaceUserContextId() === userContextId,
        "container selected",
      );
      await exercise(win, userContextId);
    });
  } finally {
    await Promise.resolve(
      ContextualIdentityService.remove(userContextId),
    );
  }
}

const trial = "nora.dev.workspace_tab_session";
const owner = "replacement-owner@example.invalid";
const interruptions = [
  "claim",
  "hide",
  "select-claim",
  "restore",
  "navigate-native",
  "navigate-selected",
] as const;

async function protectCorrection(
  managed: boolean,
  action: typeof interruptions[number],
) {
  const prefs = Services.prefs;
  const had = prefs.prefHasUserValue(trial);
  const before = prefs.getBoolPref(trial, false);
  try {
    prefs.setBoolPref(trial, managed);
    await withContainer(async (win, expected) => {
      const api = win.workspacesFuncs as unknown as Pick<
        WorkspacesService,
        "getSelectedWorkspaceID" | "isWorkspaceID"
      >;
      const current = api.getSelectedWorkspaceID();
      const destination = Services.uuid.generateUUID().toString().replace(
        /[{}]/g,
        "",
      );
      const data = JSON.parse(prefs.getStringPref(WORKSPACE_DATA_PREF_NAME));
      data.data.push([destination, {
        name: "Destination",
        userContextId: expected,
      }]);
      data.order.push(destination);
      prefs.setStringPref(WORKSPACE_DATA_PREF_NAME, JSON.stringify(data));
      await waitFor(
        () => api.isWorkspaceID(destination),
        "independent workspace ready",
      );
      const gb = win.gBrowser;
      const closing = gb.selectedTab;
      const native: XULElement[] = [];
      const corrected: XULElement[] = [];
      let interrupted = false;
      const onOpen = (event: Event) => {
        const tab = event.target as XULElement;
        if (
          (event as CustomEvent).detail?.floorpReplacementForTab === closing
        ) {
          native.push(tab);
        } else if (native.length) {
          corrected.push(tab);
          if (action === "navigate-native" || action === "navigate-selected") {
            const navigate = (target: XULElement) => {
              gb.getBrowserForTab(target).loadURI(
                Services.io.newURI("about:robots#keep"),
                {
                  triggeringPrincipal: Services.scriptSecurityManager
                    .getSystemPrincipal(),
                },
              );
              interrupted = true;
            };
            if (action === "navigate-native") navigate(native[0]);
            else {tab.addEventListener("TabSelect", () => navigate(tab), {
                once: true,
              });}
          } else if (action === "restore") {
            win.dispatchEvent(new Event("SSWindowStateBusy"));
            win.dispatchEvent(new Event("SSWindowStateReady"));
            interrupted = true;
          } else if (action === "hide") {
            gb.hideTab(tab, owner);
            interrupted = tab.hidden &&
              globalThis.SessionStore.getCustomTabValue(tab, "hiddenBy") ===
                owner;
          } else {
            const claim = () => {
              tab.setAttribute(WORKSPACE_TAB_ATTRIBUTION_ID, destination);
              interrupted = true;
            };
            if (action === "claim") claim();
            else tab.addEventListener("TabSelect", claim, { once: true });
          }
        }
      };
      gb.tabContainer.addEventListener("TabOpen", onOpen);
      try {
        gb.removeTab(closing, { animate: false });
      } finally {
        gb.tabContainer.removeEventListener("TabOpen", onOpen);
      }
      await settle();
      assertEquals(native.length, 1, "one native keep-alive tab");
      assertEquals(corrected.length, 1, "one corrected tab");
      const tab = corrected[0];
      assert(interrupted, "correction interrupted at " + action);
      assert(
        !win.closed && tab.isConnected && !closing.isConnected,
        "live correction, original close completed",
      );
      assertEquals(
        getOriginUserContextId(gb.getBrowserForTab(tab)),
        expected,
        "corrected container is genuine",
      );
      if (action === "hide") {
        assert(
          tab.hidden && gb.selectedTab !== tab,
          "no selection of the hidden correction",
        );
        assertEquals(
          globalThis.SessionStore.getCustomTabValue(tab, "hiddenBy"),
          owner,
          "independent visibility owner preserved",
        );
      } else if (
        action === "navigate-native" || action === "navigate-selected"
      ) {
        const target = action === "navigate-native" ? native[0] : tab;
        assert(
          gb.tabs.includes(target),
          "the new navigation still has its tab",
        );
        await waitFor(
          () =>
            gb.getBrowserForTab(target).currentURI?.spec ===
              "about:robots#keep",
          "the requested page loaded in the same tab",
        );
        assertEquals(
          tab.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID),
          current,
          "correction keeps its membership",
        );
      } else if (action !== "restore") {
        assertEquals(
          tab.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID),
          destination,
          "other workspace keeps its assignment",
        );
      }
      assert(
        gb.tabs.includes(native[0]),
        "interrupted correction does not discard the native tab",
      );
      assertEquals(
        native[0].getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID),
        current,
        "native membership is retained",
      );
    });
  } finally {
    if (had) prefs.setBoolPref(trial, before);
    else prefs.clearUserPref(trial);
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("workspaceLastTabPreservation.test.ts", [
    {
      name: "a replacement reassigned during TabOpen keeps its new membership",
      fn: () =>
        withWindows(false, false, async (open) => {
          const win = await open();
          const hidden = addHiddenWorkspace(win);
          const destination = hidden.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID);
          assert(destination, "second workspace is live");
          const browser = win.gBrowser;
          const closing = browser.selectedTab;
          const captured: XULElement[] = [];
          const redirect = (event: Event) => {
            if (
              (event as CustomEvent).detail?.floorpReplacementForTab !== closing
            ) return;
            const tab = event.target as XULElement;
            captured.push(tab);
            tab.setAttribute(WORKSPACE_TAB_ATTRIBUTION_ID, destination);
          };
          browser.tabContainer.addEventListener("TabOpen", redirect);
          try {
            browser.removeTab(closing, { animate: false });
          } finally {
            browser.tabContainer.removeEventListener("TabOpen", redirect);
          }
          await settle();
          assertEquals(captured.length, 1, "one native replacement");
          assert(
            !win.closed && browser.tabs.includes(hidden),
            "other work survives",
          );
          assert(browser.tabs.includes(captured[0]), "redirected tab survives");
          assertEquals(
            captured[0].getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID),
            destination,
            "TabOpen assignment survives TabClose",
          );
        }),
    },
    {
      name:
        "a native replacement pinned during container correction is no longer disposable",
      fn: () =>
        withContainer(async (win, userContextId) => {
          const browser = win.gBrowser;
          const closing = browser.selectedTab;
          const native: XULElement[] = [];
          let pinned = false;
          let original: number | null = null;
          const retain = (event: Event) => {
            if (
              (event as CustomEvent).detail?.floorpReplacementForTab ===
                closing
            ) {
              native.push(event.target as XULElement);
              original = getOriginUserContextId(
                browser.getBrowserForTab(native[0]),
              );
            } else if (native.length && !pinned) {
              browser.pinTab(native[0]);
              pinned = native[0].hasAttribute("pinned");
            }
          };
          browser.tabContainer.addEventListener("TabOpen", retain);
          try {
            browser.removeTab(closing, { animate: false });
          } finally {
            browser.tabContainer.removeEventListener("TabOpen", retain);
          }
          await settle();
          assertEquals(native.length, 1, "one native replacement");
          assertEquals(original, 0, "native replacement needs correction");
          assert(pinned, "native tab pinned by the second TabOpen");
          assert(
            !win.closed && browser.tabs.includes(native[0]),
            "pinned tab survives correction",
          );
          assert(native[0].hasAttribute("pinned"), "retains pin");
          assert(
            browser.selectedTab !== native[0],
            "native tab not reused in the wrong container",
          );
          assertEquals(
            getOriginUserContextId(
              browser.getBrowserForTab(browser.selectedTab),
            ),
            userContextId,
            "selected replacement uses workspace container",
          );
        }),
    },
    ...[false, true].flatMap((managed) =>
      interruptions.filter((action) => managed || action !== "restore").map(
        (action) => ({
          name: (managed ? "managed" : "legacy") + " container correction " +
            action,
          fn: () => protectCorrection(managed, action),
        }),
      )
    ),
    ...[
      { closeWithLastTab: false, exitWorkspace: false },
      { closeWithLastTab: false, exitWorkspace: true },
      { closeWithLastTab: true, exitWorkspace: false },
    ].map(({ closeWithLastTab, exitWorkspace }) => ({
      name:
        `last visible tab switches to preserved workspace (native ${closeWithLastTab}, workspace exit ${exitWorkspace})`,
      fn: () =>
        withWindows(closeWithLastTab, exitWorkspace, async (open) => {
          const win = await open();
          const hidden = addHiddenWorkspace(win);
          win.gBrowser.removeTab(win.gBrowser.selectedTab, { animate: false });
          await settle();
          assert(
            !win.closed,
            "native false or workspace exit false prevents closure",
          );
          assert(
            win.gBrowser.tabs.includes(hidden),
            "hidden user tab survives",
          );
          assertEquals(
            win.gBrowser.selectedTab,
            hidden,
            "remaining workspace becomes selected",
          );
          assert(
            !hidden.hasAttribute("hidden"),
            "remaining workspace becomes visible",
          );
        }),
    })),
    {
      name: "revealing a hidden tab keeps it in the active workspace",
      fn: () =>
        withWindows(false, false, async (open) => {
          const win = await open();
          const workspaces = win.workspacesFuncs!;
          const firstWorkspace = workspaces.getSelectedWorkspaceID();
          const secondWorkspaceTab = addHiddenWorkspace(win);
          const secondWorkspace = secondWorkspaceTab.getAttribute(
            WORKSPACE_TAB_ATTRIBUTION_ID,
          )!;
          const selectedTab = win.gBrowser.selectedTab;
          const restoredTab = win.gBrowser.addTab("about:blank", {
            triggeringPrincipal: Services.scriptSecurityManager
              .getSystemPrincipal(),
            inBackground: true,
          }) as XULElement;
          win.gBrowser.hideTab(restoredTab);
          restoredTab.removeAttribute(WORKSPACE_TAB_ATTRIBUTION_ID);

          win.gBrowser.showTab(restoredTab);
          assertEquals(
            win.gBrowser.selectedTab,
            selectedTab,
            "revealing a background tab keeps the selected tab",
          );
          workspaces.changeWorkspace(secondWorkspace);

          assertEquals(
            restoredTab.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID),
            firstWorkspace,
            "the revealed tab belongs to the workspace where it was shown",
          );
          assert(
            restoredTab.hasAttribute("hidden"),
            "the revealed tab is hidden when a different workspace is active",
          );
        }),
    },
    {
      name: "revealing an unattributed split view restores its tab strip",
      fn: () =>
        withWindows(false, false, async (open) => {
          const win = await open();
          const workspaces = win.workspacesFuncs!;
          const browser = win.gBrowser as typeof win.gBrowser & {
            addTabSplitView(tabs: XULElement[]): XULElement | null;
          };
          const tabs = Array.from({ length: 2 }, () =>
            browser.addTab("about:blank", {
              triggeringPrincipal: Services.scriptSecurityManager
                .getSystemPrincipal(),
              inBackground: true,
            }) as XULElement);
          const splitView = browser.addTabSplitView(tabs);
          assert(splitView, "native split view was created");
          browser.hideTab(tabs[0]);
          for (const tab of tabs) {
            assert(tab.hasAttribute("hidden"), "both split tabs are hidden");
            tab.removeAttribute(WORKSPACE_TAB_ATTRIBUTION_ID);
          }
          workspaces.changeWorkspace(workspaces.getSelectedWorkspaceID());

          browser.showTab(tabs[0]);

          assert(
            tabs.every((tab) =>
              !tab.hasAttribute("hidden")
            ),
            "Firefox reveals both split tabs",
          );
          const splitStyle = win.getComputedStyle(splitView);
          assert(splitStyle, "the split view has a computed style");
          assert(
            splitStyle.display !== "none",
            "the split view is visible in the tab strip",
          );
        }),
    },
    {
      name:
        "workspace exit preserves hidden tabs in the closed window's session",
      fn: () =>
        withWindows(true, true, async (open) => {
          const win = await open();
          const hidden = addHiddenWorkspace(win);
          const hiddenWorkspace = hidden.getAttribute(
            WORKSPACE_TAB_ATTRIBUTION_ID,
          );
          assert(hiddenWorkspace, "hidden tab belongs to a workspace");
          // Blank-only windows are intentionally omitted from closed-window data.
          win.gBrowser.getBrowserForTab(hidden).loadURI(
            Services.io.newURI("about:robots"),
            {
              triggeringPrincipal: Services.scriptSecurityManager
                .getSystemPrincipal(),
            },
          );
          await waitFor(
            () =>
              win.gBrowser.getBrowserForTab(hidden).currentURI?.spec ===
                "about:robots",
            "hidden tab has restorable content",
          );
          await settle();
          win.gBrowser.removeTab(win.gBrowser.selectedTab, { animate: false });
          await waitFor(() => win.closed, "workspace exit closes the window");
          const sessionStore = (globalThis as unknown as {
            SessionStore: {
              getClosedWindowData(): {
                tabs: {
                  floorpWorkspaceId?: string;
                  entries?: { url?: string }[];
                }[];
              }[];
            };
          }).SessionStore;
          await waitFor(
            () =>
              sessionStore.getClosedWindowData().some((closed) =>
                closed.tabs.some((tab) =>
                  tab.floorpWorkspaceId === hiddenWorkspace &&
                  tab.entries?.some((entry) => entry.url === "about:robots")
                )
              ),
            "hidden tab URL and workspace are included in the closed-window session",
          );
        }),
    },
  ]);
}
