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
import type { WorkspacesService } from "../workspacesService.ts";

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
      fn: async () => {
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
          });
        } finally {
          await Promise.resolve(
            ContextualIdentityService.remove(userContextId),
          );
        }
      },
    },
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
