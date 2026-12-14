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
  withWindows,
} from "./workspace-last-tab-test-utils.ts";
import {
  WORKSPACE_ENABLED_PREF_NAME,
  WORKSPACE_PENDING_EXIT_PREF_NAME,
  WORKSPACE_TAB_ATTRIBUTION_ID,
} from "../utils/workspaces-static-names.ts";

export async function runAllTests(): Promise<void> {
  await runTests("workspaceDeferredExit.test.ts", [
    ...[
      "disable",
      "background tab",
      "switch workspace",
      "pin replacement",
      "type address",
      "marker observer",
    ].map((action) => ({
      name: "pending last-tab exit loses authority after " + action,
      fn: () =>
        withWindows(true, true, async (open) => {
          const win = await open();
          const hidden = addHiddenWorkspace(win);
          const other = hidden.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID);
          assert(other && win.workspacesFuncs, "second workspace is live");
          const closing = win.gBrowser.selectedTab;
          win.gBrowser.removeTab(closing, { animate: false });
          assert(!win.closed, "native closure is deferred");
          assert(!win.gBrowser.tabs.includes(closing), "old tab is gone");

          // Change the decision before the next task. A background tab does
          // not change the selected replacement or the current workspace.
          let added: XULElement | undefined;
          const replacement = win.gBrowser.selectedTab;
          const newBackgroundTab = () => {
            added = win.gBrowser.addTab("about:robots", {
              triggeringPrincipal: Services.scriptSecurityManager
                .getSystemPrincipal(),
              inBackground: true,
            });
          };
          const onMarker = () => {
            if (
              Services.prefs.getBoolPref(
                WORKSPACE_PENDING_EXIT_PREF_NAME,
                false,
              )
            ) {
              newBackgroundTab();
            }
          };
          if (action === "disable") {
            Services.prefs.setBoolPref(WORKSPACE_ENABLED_PREF_NAME, false);
          } else if (action === "background tab") {
            newBackgroundTab();
          } else if (action === "pin replacement") {
            win.gBrowser.pinTab(replacement);
            assert(replacement.hasAttribute("pinned"), "replacement pinned");
          } else if (action === "type address") {
            const browser = win.gBrowser.getBrowserForTab(replacement);
            browser.userTypedValue = "https://example.invalid/new";
            assertEquals(
              browser.userTypedValue,
              "https://example.invalid/new",
              "input pending",
            );
          } else if (action === "marker observer") {
            Services.prefs.addObserver(
              WORKSPACE_PENDING_EXIT_PREF_NAME,
              onMarker,
            );
          } else {
            win.workspacesFuncs.changeWorkspace(other);
          }
          try {
            await settle();
          } finally {
            if (action === "marker observer") {
              Services.prefs.removeObserver(
                WORKSPACE_PENDING_EXIT_PREF_NAME,
                onMarker,
              );
            }
          }
          if (action === "marker observer" || action === "background tab") {
            assert(added, "background tab created");
          }
          assert(!win.closed, "a stale close cannot terminate the window");
          assert(win.gBrowser.tabs.includes(hidden), "other work survives");
          if (added) {
            assert(win.gBrowser.tabs.includes(added), "new tab survives");
          }
          if (action === "switch workspace") {
            assertEquals(
              win.gBrowser.selectedTab,
              hidden,
              "selection survives",
            );
          }
          assertEquals(
            Services.prefs.getBoolPref(WORKSPACE_PENDING_EXIT_PREF_NAME, false),
            false,
            "a cancelled exit sets no startup marker",
          );
        }),
    })),
  ]);
}
