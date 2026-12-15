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
  WORKSPACE_ENABLED_PREF_NAME,
  WORKSPACE_LAST_SHOW_ID,
  WORKSPACE_PENDING_EXIT_PREF_NAME,
  WORKSPACE_TAB_ATTRIBUTION_ID,
} from "../utils/workspaces-static-names.ts";

async function interveneDuringExit(
  managed: boolean,
  when: "before" | "during" | "control",
  action: "restore" | "navigation" = "restore",
) {
  const trial = "nora.dev.workspace_tab_session";
  const prefs = Services.prefs;
  const had = prefs.prefHasUserValue(trial);
  const previous = prefs.getBoolPref(trial, false);
  const marker = WORKSPACE_PENDING_EXIT_PREF_NAME;
  try {
    prefs.setBoolPref(trial, managed);
    await withWindows(true, true, async (open) => {
      const win = await open();
      const hidden = addHiddenWorkspace(win);
      const browser = win.gBrowser;
      const closing = browser.selectedTab;
      let intervened = false;
      const intervene = () => {
        if (action === "navigation") {
          browser.getBrowserForTab(replacement).loadURI(
            Services.io.newURI("about:robots#exit"),
            {
              triggeringPrincipal: Services.scriptSecurityManager
                .getSystemPrincipal(),
            },
          );
        } else {
          win.dispatchEvent(new Event("SSWindowStateBusy"));
          win.dispatchEvent(new Event("SSWindowStateReady"));
        }
        intervened = true;
      };
      const onMarker = () => {
        if (prefs.getBoolPref(marker, false)) intervene();
      };
      browser.removeTab(closing, { animate: false });
      assert(
        !win.closed && !browser.tabs.includes(closing),
        "deferred native close",
      );
      if (when === "control") {
        await waitFor(() => win.closed, "uninterrupted window exit");
        assert(
          prefs.getBoolPref(marker, false),
          "uninterrupted exit sets the marker",
        );
        return;
      }
      const replacement = browser.selectedTab;
      if (when === "before") intervene();
      else prefs.addObserver(marker, onMarker);
      try {
        await settle();
      } finally {
        if (when === "during") prefs.removeObserver(marker, onMarker);
      }
      assert(intervened, action + " intervened " + when + " marker write");
      assert(!win.closed, "old exit cannot close the window after " + action);
      if (action === "navigation") {
        await waitFor(
          () =>
            browser.getBrowserForTab(replacement).currentURI?.spec ===
              "about:robots#exit",
          "navigation in the replacement survives",
        );
      }
      assert(
        !prefs.getBoolPref(marker, false),
        "cancelled exit leaves no marker",
      );
      assert(
        browser.tabs.includes(hidden) && browser.tabs.includes(replacement) &&
          browser.selectedTab === replacement,
        "same tabs and selection survive " + action,
      );
    });
  } finally {
    if (had) prefs.setBoolPref(trial, previous);
    else prefs.clearUserPref(trial);
  }
}

async function replacementMarker() {
  const trial = "nora.dev.workspace_tab_session";
  const prefs = Services.prefs;
  const prior = prefs.prefHasUserValue(trial) ? prefs.getBoolPref(trial) : null;
  try {
    prefs.setBoolPref(trial, true);
    await withWindows(true, true, async (open) => {
      const win = await open();
      const background = addHiddenWorkspace(win);
      const gb = win.gBrowser;
      const closing = gb.selectedTab;
      const closingMarker = closing.getAttribute(WORKSPACE_LAST_SHOW_ID);
      assertEquals(
        closingMarker,
        closing.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID),
        "the departing tab has a last-show marker",
      );
      let delivered = 0;
      const mutations = new MutationObserver((events) => {
        delivered += events.length;
      });
      mutations.observe(closing, {
        attributes: true,
        attributeFilter: [WORKSPACE_LAST_SHOW_ID],
      });
      const original = closing.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID);
      assert(
        original && background.hidden,
        "a selected member and another hidden workspace",
      );
      const recorded: boolean[] = [];
      const restore: Array<() => void> = [];
      const watch = (event: Event) => {
        const tab = event.target as XULElement;
        const own = Object.getOwnPropertyDescriptor(tab, "setAttribute");
        const set = tab.setAttribute;
        Object.defineProperty(tab, "setAttribute", {
          configurable: true,
          value(name: string, value: string) {
            if (name === WORKSPACE_LAST_SHOW_ID) {
              recorded.push(
                gb.selectedTab === tab && value === original &&
                  (Components.stack.caller?.filename ?? "").includes(
                    "/TabSession.sys",
                  ),
              );
            }
            set.call(this, name, value);
          },
        });
        restore.push(() => {
          if (own) Object.defineProperty(tab, "setAttribute", own);
          else Reflect.deleteProperty(tab, "setAttribute");
        });
      };
      gb.tabContainer.addEventListener("TabOpen", watch, true);
      try {
        gb.removeTab(closing, { animate: false });
        const replacement = gb.selectedTab;
        assert(
          !win.closed && !gb.tabs.includes(closing) &&
            replacement !== background,
          "Gecko made a new replacement and deferred exit",
        );
        assertEquals(
          replacement.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID),
          original,
          "same workspace",
        );
        assertEquals(
          replacement.getAttribute(WORKSPACE_LAST_SHOW_ID),
          original,
          "replacement remembered",
        );
        assertEquals(recorded.length, 1, "one last-show update");
        assert(recorded[0], "only Core marks the selected replacement");
        assertEquals(
          delivered + mutations.takeRecords().length,
          0,
          "no writes to the closing tab",
        );
        assertEquals(
          closing.getAttribute(WORKSPACE_LAST_SHOW_ID),
          closingMarker,
          "old annotation is untouched",
        );
      } finally {
        mutations.disconnect();
        gb.tabContainer.removeEventListener("TabOpen", watch, true);
        for (const undo of restore) undo();
        if (!win.closed) {
          win.dispatchEvent(new Event("SSWindowStateBusy"));
          win.dispatchEvent(new Event("SSWindowStateReady"));
        }
      }
      await settle();
      assert(
        !win.closed && gb.tabs.includes(background) && gb.tabs.length === 2,
        "cancelling the pending exit retains both workspaces",
      );
    });
  } finally {
    if (prior === null) prefs.clearUserPref(trial);
    else prefs.setBoolPref(trial, prior);
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("workspaceDeferredExit.test.ts", [
    {
      name: "only Core marks a managed last-tab replacement",
      fn: replacementMarker,
    },
    ...[false, true].flatMap((managed) =>
      (["control", "before", "during"] as const).map((when) => ({
        name: (managed ? "managed" : "legacy") + " restore at exit " + when,
        fn: () => interveneDuringExit(managed, when),
      }))
    ),
    ...[false, true].flatMap((managed) =>
      (["before", "during"] as const).map((when) => ({
        name: (managed ? "managed" : "legacy") + " navigation at exit " + when,
        fn: () => interveneDuringExit(managed, when, "navigation"),
      }))
    ),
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
