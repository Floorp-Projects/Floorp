// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";
import { hasOriginUserContextId } from "../utils/tab-replacement-lifecycle.ts";
import { WorkspacesArchiveService } from "../utils/workspaces-archive-service.ts";
import { WORKSPACE_TAB_ATTRIBUTION_ID } from "../utils/workspaces-static-names.ts";
import type { WorkspacesService } from "../workspacesService.ts";
import { waitFor, withWindows } from "./workspace-last-tab-test-utils.ts";

async function expectArchivePartialFailure(
  promise: Promise<unknown>,
  message: string,
): Promise<void> {
  let error: unknown;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  assert(
    typeof error === "object" && error !== null &&
      (error as Error).message === "archive-restore-partial-failure",
    message,
  );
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

async function roundTrip(managed = false) {
  const { ContextualIdentityService } = ChromeUtils.importESModule(
    "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs",
  );
  const { TabStateFlusher } = ChromeUtils.importESModule(
    "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs",
  );
  const marker = Services.uuid.generateUUID().toString().replace(/[{}]/g, "");
  const identity = ContextualIdentityService.create(
    "Archive " + marker,
    "fingerprint",
    "blue",
  );
  try {
    await withWindows(false, false, async (open) => {
      const win = await open();
      const api = win.workspacesFuncs as unknown as Pick<
        WorkspacesService,
        | "createNoNameWorkspace"
        | "getSelectedWorkspaceID"
        | "isWorkspaceID"
        | "archiveWorkspace"
        | "restoreArchivedWorkspace"
        | "listArchivedWorkspaces"
        | "deleteArchivedWorkspace"
      >;
      const browser = win.gBrowser;
      const fallback = browser.selectedTab;
      const workspace = api.createNoNameWorkspace();
      const first = browser.selectedTab;
      assert(
        first !== fallback && api.isWorkspaceID(workspace),
        "new workspace in the test window",
      );
      const principal = Services.scriptSecurityManager.getSystemPrincipal();
      const start = "about:robots#start-" + marker;
      const current = "about:mozilla#current-" + marker;
      const containerPage = "about:robots#container-" + marker;
      const loaded = async (tab: XULElement, url: string, phase: string) => {
        const linked = browser.getBrowserForTab(tab);
        await waitFor(
          () => linked.currentURI?.spec === url && !tab.hasAttribute("busy"),
          phase + " local page loaded",
        );
        await TabStateFlusher.flush(linked);
        try {
          await waitFor(() => {
            const { urls, index } = history(tab);
            return urls[index - 1] === url;
          }, phase + " SessionStore current entry");
        } catch {
          const { urls, index } = history(tab);
          throw new Error(
            phase + " SessionStore mismatch, entries=" + urls.length +
              " index=" + index + " expectedAt=" + (urls.indexOf(url) + 1) +
              " blank=" + (urls[index - 1] === "about:blank"),
          );
        }
      };
      for (const url of [start, current]) {
        browser.getBrowserForTab(first).loadURI(Services.io.newURI(url), {
          triggeringPrincipal: principal,
        });
        await loaded(
          first,
          url,
          url === start ? "seed first" : "seed navigation",
        );
      }
      const second = browser.addTab(containerPage, {
        triggeringPrincipal: principal,
        userContextId: identity.userContextId,
        skipAnimation: true,
        inBackground: true,
      });
      browser.selectedTab = second;
      await loaded(second, containerPage, "seed container");
      const tabs = [first, second];
      const contexts = [0, identity.userContextId];
      // Gecko can publish the page title after the navigation and history.
      // A label change during the archive write must still cancel deletion.
      await waitFor(
        () =>
          tabs.every((tab) => {
            const linked = browser.getBrowserForTab(tab) as
              & ReturnType<GBrowser["getBrowserForTab"]>
              & { contentTitle?: string };
            return !!linked.contentTitle &&
              tab.getAttribute("label") === linked.contentTitle;
          }),
        "both page titles reached the tab strip before capture",
      );
      const titles = tabs.map((tab) => tab.getAttribute("label"));
      for (const [i, tab] of tabs.entries()) {
        assertEquals(
          tab.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID),
          workspace,
          "source membership",
        );
        assert(
          hasOriginUserContextId(browser.getBrowserForTab(tab), contexts[i]),
          "source browser container",
        );
        globalThis.SessionStore.setCustomTabValue(tab, marker, String(i));
      }
      const histories = tabs.map(history);
      assert(
        histories[0].urls.at(-2) === start,
        "seed first tab has navigable history",
      );
      const ownedArchives = async () =>
        (await api.listArchivedWorkspaces()).filter((item) =>
          item.workspaceId === workspace
        );
      try {
        const id = await api.archiveWorkspace(workspace);
        assert(
          id && !api.isWorkspaceID(workspace),
          "saved archive replaces the live workspace",
        );
        await waitFor(
          () => tabs.every((tab) => !tab.isConnected),
          "both archived tabs closed",
        );
        assertEquals(
          browser.selectedTab,
          fallback,
          "the original fallback tab is selected",
        );
        const [archive] = await ownedArchives();
        assertEquals(archive?.archiveId, id, "own archive on disk");
        assertEquals(archive.tabCount, 2, "both tabs archived");
        const bytes = await IOUtils.readUTF8(archive.filePath);
        const saved = JSON.parse(bytes);
        assertEquals(
          saved.snapshot.tabs.length,
          titles.length,
          "saved tab count",
        );
        for (const [i, title] of titles.entries()) {
          assertEquals(
            saved.snapshot.tabs[i].title,
            title,
            "visible title saved at index " + i,
          );
        }

        // Damage only this test's own archive. Neither an array-like object
        // nor an unusable second history should even open the first tab.
        for (const damage of ["collection", "history"]) {
          const file = JSON.parse(bytes);
          if (damage === "collection") file.snapshot.tabs = { length: 0 };
          else file.snapshot.tabs[1].state.entries = [];
          const broken = JSON.stringify(file);
          await IOUtils.writeUTF8(archive.filePath, broken);
          try {
            assertEquals(
              await api.restoreArchivedWorkspace(id),
              null,
              damage + " damage prevents restore",
            );
            assert(
              await IOUtils.readUTF8(archive.filePath) === broken &&
                browser.tabs.length === 1 && browser.selectedTab === fallback,
              "damaged archive and original tabs remain intact",
            );
          } finally {
            await IOUtils.writeUTF8(archive.filePath, bytes);
          }
        }

        // Only interrupt creation of this fixture's second tab in this window.
        // The first tab, its restored SessionStore values and the file are real.
        const descriptor = Object.getOwnPropertyDescriptor(browser, "addTab");
        const add = browser.addTab.bind(browser);
        let interrupted = false;
        Object.defineProperty(browser, "addTab", {
          configurable: true,
          value: (url: string, options: Parameters<GBrowser["addTab"]>[1]) => {
            if (options?.userContextId === identity.userContextId) {
              interrupted = true;
              throw new Error("interrupted archive restore");
            }
            return add(url, options);
          },
        });
        try {
          await expectArchivePartialFailure(
            api.restoreArchivedWorkspace(id),
            "partial restoration reports failure",
          );
        } finally {
          if (descriptor) Object.defineProperty(browser, "addTab", descriptor);
          else Reflect.deleteProperty(browser, "addTab");
        }
        assert(interrupted, "the second tab creation was reached");
        assert(
          await IOUtils.readUTF8(archive.filePath) === bytes,
          "interrupted restore keeps the entire archive",
        );
        const partial = browser.tabs.filter((tab) => tab !== fallback);
        assertEquals(partial.length, 0, "partial work is rolled back");

        // TabOpen listeners can claim the newly created target before
        // SessionStore replaces its custom values. The retry must keep
        // both that claim and the archive, even with the right container.
        const claimed: XULElement[] = [];
        const owner = "archive-owner@example.invalid";
        Object.defineProperty(browser, "addTab", {
          configurable: true,
          value: (url: string, options: Parameters<GBrowser["addTab"]>[1]) => {
            const tab = add(url, options);
            if (options?.userContextId === identity.userContextId) {
              claimed.push(tab);
              browser.hideTab(tab, owner);
              assert(
                tab.hidden &&
                  globalThis.SessionStore.getCustomTabValue(tab, "hiddenBy") ===
                    owner,
                "the new destination acquired an external owner",
              );
            }
            return tab;
          },
        });
        try {
          assertEquals(
            await api.restoreArchivedWorkspace(id),
            null,
            "an independently claimed destination cannot receive the archived state",
          );
        } finally {
          if (descriptor) Object.defineProperty(browser, "addTab", descriptor);
          else Reflect.deleteProperty(browser, "addTab");
        }
        assert(
          claimed.length === 1 && claimed[0].isConnected &&
            claimed[0].hidden && browser.selectedTab === fallback &&
            globalThis.SessionStore.getCustomTabValue(
                claimed[0],
                "hiddenBy",
              ) === owner &&
            globalThis.SessionStore.getCustomTabValue(claimed[0], marker) ===
              "",
          "claim survives and no saved custom value was written to that target",
        );
        assert(
          await IOUtils.readUTF8(archive.filePath) === bytes,
          "the original archive is retryable without losing its contents",
        );

        // The URI can still be about:blank when a newer native load has
        // already been queued. It must never receive the archived history.
        const navigating: XULElement[] = [];
        const newer = "about:robots#newer-" + marker;
        Object.defineProperty(browser, "addTab", {
          configurable: true,
          value: (url: string, options: Parameters<GBrowser["addTab"]>[1]) => {
            const tab = add(url, options);
            if (options?.userContextId === identity.userContextId) {
              navigating.push(tab);
              browser.getBrowserForTab(tab).loadURI(Services.io.newURI(newer), {
                triggeringPrincipal: principal,
              });
            }
            return tab;
          },
        });
        try {
          assertEquals(
            await api.restoreArchivedWorkspace(id),
            null,
            "a competing navigation must interrupt archive restoration",
          );
        } finally {
          if (descriptor) Object.defineProperty(browser, "addTab", descriptor);
          else Reflect.deleteProperty(browser, "addTab");
        }
        assert(
          navigating.length === 1 && navigating[0].isConnected &&
            browser.selectedTab === fallback &&
            globalThis.SessionStore.getCustomTabValue(navigating[0], marker) ===
              "" &&
            navigating[0].getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID) ===
              fallback.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID),
          "the competing tab keeps its original membership and data",
        );
        await loaded(navigating[0], newer, "competing navigation");
        assert(
          await IOUtils.readUTF8(archive.filePath) === bytes,
          "the archive remains retryable after a competing load",
        );

        if (managed) {
          assert(
            Components.utils.isESModuleLoaded(
              "resource://noraneko/modules/feature-host/WorkspaceTabSession.sys.mjs",
            ),
            "managed workspace session loaded",
          );
          const moved: XULElement[] = [];
          const reorder = (event: Event) => {
            const tab = event.target as XULElement;
            if (
              globalThis.SessionStore.getCustomTabValue(tab, marker) !== "1"
            ) return;
            moved.push(tab);
            browser.moveTabTo(tab, { tabIndex: 0 });
          };
          browser.tabContainer.addEventListener("TabSelect", reorder, true);
          try {
            const interrupted = await api.restoreArchivedWorkspace(id);
            assertEquals(
              moved.length,
              1,
              "one native selection before reordering",
            );
            assert(
              browser.selectedTab === moved[0] &&
                moved[0] === browser.tabs[0] && moved[0].isConnected,
              "a reentrant move and selection are left in place",
            );
            assertEquals(
              interrupted,
              null,
              "an uncertain selection cannot complete the archive",
            );
          } finally {
            browser.tabContainer.removeEventListener(
              "TabSelect",
              reorder,
              true,
            );
          }
          assert(
            await IOUtils.readUTF8(archive.filePath) === bytes,
            "the interrupted archive can still be retried",
          );
          browser.selectedTab = fallback;
        }
        const restored = await api.restoreArchivedWorkspace(id);
        assert(
          restored && restored !== workspace,
          "retry restores a new workspace",
        );
        assertEquals(
          api.getSelectedWorkspaceID(),
          restored,
          "restored workspace selected",
        );
        const members = browser.tabs.filter((tab) =>
          tab.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID) === restored
        );
        assertEquals(
          members.length,
          2,
          "exactly two tabs belong to the restored workspace",
        );
        assertEquals(
          browser.selectedTab,
          members[1],
          "previously selected tab is selected",
        );
        await loaded(members[1], containerPage, "restored container");
        browser.selectedTab = members[0];
        await loaded(members[0], current, "restored first");
        for (const [i, tab] of members.entries()) {
          assert(
            JSON.stringify(history(tab)) === JSON.stringify(histories[i]),
            "restored tab " + i +
              " preserves history and current entry in tab order",
          );
          assertEquals(
            globalThis.SessionStore.getCustomTabValue(tab, marker),
            String(i),
            "custom tab value survives",
          );
          assert(
            hasOriginUserContextId(browser.getBrowserForTab(tab), contexts[i]),
            "restored browser container",
          );
          assert(!tab.hasAttribute("hidden"), "restored member is visible");
        }
        // Exercise Gecko's actual history, including a lazy background tab.
        const restoredBrowser = browser.getBrowserForTab(members[0]) as
          & ReturnType<GBrowser["getBrowserForTab"]>
          & { canGoBack: boolean; goBack(): void };
        await waitFor(
          () => restoredBrowser.canGoBack,
          "restored history is navigable",
        );
        restoredBrowser.goBack();
        await loaded(members[0], start, "back navigation");
        assert(
          fallback.isConnected && claimed[0].isConnected &&
            navigating[0].isConnected,
          "retry leaves other tabs intact",
        );
        assert(
          !await IOUtils.exists(archive.filePath),
          "successful restore releases the source file",
        );
        assertEquals(
          (await ownedArchives()).length,
          0,
          "no duplicate archive remains",
        );
        // The request was made before the tab choice. Even switching back
        // to the initiating tab is a newer decision while archive I/O waits.
        for (const back of [false, true]) {
          const source = browser.selectedTab;
          const user = members.find((tab) => tab !== source)!;
          const copy = await new WorkspacesArchiveService().saveSnapshot(
            saved.snapshot,
          );
          const pending = api.restoreArchivedWorkspace(copy);
          browser.selectedTab = user;
          if (back) browser.selectedTab = source;
          const chosen = back ? source : user;
          assert(
            browser.selectedTab === chosen,
            "new selection during archive I/O",
          );
          const seen: EventTarget[] = [];
          const observe = (event: Event) => {
            if (event.target) seen.push(event.target);
          };
          browser.tabContainer.addEventListener("TabSelect", observe, true);
          let next;
          try {
            next = await pending;
          } finally {
            browser.tabContainer.removeEventListener(
              "TabSelect",
              observe,
              true,
            );
          }
          assert(
            next && next !== restored && api.isWorkspaceID(next),
            "background restore completed in its own workspace",
          );
          assertEquals(
            browser.tabs.filter((t) =>
              t.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID) === next
            ).length,
            2,
            "both background members survived",
          );
          assertEquals(
            seen.length,
            0,
            "archive completion must not select another tab",
          );
          assert(
            browser.selectedTab === chosen && !chosen.hidden &&
              api.getSelectedWorkspaceID() === restored,
            "newer choice still visible after restore",
          );
          assertEquals(
            (await ownedArchives()).length,
            0,
            "verified background copy completed",
          );
        }
        if (managed) {
          const pinned = structuredClone(saved.snapshot);
          assert(
            pinned.tabs[1].isSelected,
            "test archive includes selected container",
          );
          pinned.tabs[1].pinned = true;
          pinned.tabs[1].state.pinned = true;
          const copy = await new WorkspacesArchiveService().saveSnapshot(
            pinned,
          );
          const next = await api.restoreArchivedWorkspace(copy);
          const active = browser.selectedTab;
          assert(
            next && api.getSelectedWorkspaceID() === next &&
              active.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID) === next &&
              active.hasAttribute("pinned") && !active.hidden &&
              globalThis.SessionStore.getCustomTabValue(active, marker) ===
                "1" &&
              hasOriginUserContextId(
                browser.getBrowserForTab(active),
                identity.userContextId,
              ),
            "saved pin is selected with the original container and custom data",
          );
          assertEquals(
            (await ownedArchives()).length,
            0,
            "complete pinned copy released",
          );
        }
      } finally {
        // A failed post-save guard may leave a copy without returning its ID.
        for (const item of await ownedArchives()) {
          await api.deleteArchivedWorkspace(item.archiveId);
        }
      }
    });
  } finally {
    assert(
      ContextualIdentityService.remove(identity.userContextId),
      "release the test container after closing the window",
    );
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("workspaceArchiveRoundTrip.test.ts", [{
    name:
      "real workspace archive survives interrupted restoration and restores history on retry",
    fn: () => roundTrip(),
  }, {
    name:
      "managed restoration keeps the archive across a reentrant move and retries once",
    fn: async () => {
      const pref = "nora.dev.workspace_tab_session";
      const had = Services.prefs.prefHasUserValue(pref);
      const previous = Services.prefs.getBoolPref(pref, false);
      try {
        Services.prefs.setBoolPref(pref, true);
        await roundTrip(true);
      } finally {
        if (had) Services.prefs.setBoolPref(pref, previous);
        else Services.prefs.clearUserPref(pref);
      }
    },
  }]);
}
