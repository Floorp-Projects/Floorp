// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser
import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";
import { formatBackupFileName } from "../utils/workspaces-backup-helpers.ts";
import type { WorkspacesBackupFuncs } from "../utils/workspaces-backup-controller.ts";
import type { TestWindow } from "./workspace-last-tab-test-types.ts";
import {
  settle,
  waitFor,
  withWindows,
} from "./workspace-last-tab-test-utils.ts";

const group = { kind: "group", start: 0, count: 2, label: "QA Pair" };
const split = { kind: "split", start: 2, count: 2 };

// Send real compressed v2 files through the public reader, including layouts
// that cannot be constructed through the validated TypeScript model.
async function withFile(
  layout: unknown[],
  pinned: boolean,
  check: (name: string) => Promise<void>,
  separateWindow = false,
) {
  const capturedAt = Date.now();
  const name = formatBackupFileName(
    capturedAt,
    crypto.randomUUID().slice(0, 8),
  );
  const directory = PathUtils.join(
    PathUtils.profileDir,
    "workspaces",
    "backup",
  );
  const path = PathUtils.join(directory, name);
  const tabs = Array.from({ length: 4 }, (_, i) => {
    const url = "https://example.com/layout/" + name + "/" + i;
    return {
      url,
      title: url,
      state: { entries: [{ url }], index: 1 },
      pinned: pinned && i === 1,
      userContextId: 0,
      isSelected: false,
      lastShownWorkspaceId: null,
    };
  });
  const file = {
    version: 2,
    kind: "manual",
    mode: "tabs",
    capturedAt,
    // Put the focused window last to exercise reordering. Only the new
    // window carries a layout, so its failure cannot come from the caller.
    windows: separateWindow
      ? [
        { tabs, isFocused: false, layout },
        {
          tabs: [{
            ...tabs[0],
            state: null,
            url: "https://example.com/layout/focused",
          }],
          isFocused: true,
        },
      ]
      : [{ tabs, isFocused: true, layout }],
  };
  await IOUtils.makeDirectory(directory, { createAncestors: true });
  await IOUtils.write(path, new TextEncoder().encode(JSON.stringify(file)), {
    compress: true,
    mode: "create",
  });
  try {
    await check(name);
  } finally {
    await IOUtils.remove(path);
  }
}

export async function runAllTests() {
  await runTests("public backup layout restore", [
    {
      name: "Reject malformed layouts before opening any tabs",
      fn: () =>
        withWindows(false, false, async (open) => {
          const win = await open();
          const api = (win as { workspacesBackupFuncs?: WorkspacesBackupFuncs })
            .workspacesBackupFuncs;
          assert(api, "public backup API");
          const browser = win.gBrowser;
          const original = browser.selectedTab;
          for (
            const [why, layout] of [
              ["overlap", [group, { ...split, start: 1 }]],
              ["pinned", [group, split]],
              ["label", [{ ...group, label: "line\nbreak" }, split]],
              ["split length", [group, { ...split, count: 1 }]],
            ] as const
          ) {
            await withFile([...layout], why === "pinned", async (name) => {
              assert(
                !(await api.listBackups()).some((b) => b.fileName === name),
                why + " hidden from list",
              );
              const result = await api.restoreBackup(name);
              assert(
                !result.success && result.error === "backup-not-found",
                why + " rejected",
              );
              assertEquals(browser.tabs.length, 1, why + " no partial restore");
              assertEquals(
                browser.selectedTab,
                original,
                why + " original tab unchanged",
              );
            });
          }
        }, false),
    },
    {
      name:
        "Report one native failure after attachment without losing live tabs or later split",
      fn: () =>
        withWindows(false, false, async (open) => {
          const win = await open();
          const api = (win as { workspacesBackupFuncs?: WorkspacesBackupFuncs })
            .workspacesBackupFuncs;
          assert(api, "public backup API");
          const browser = win.gBrowser;
          const original = browser.selectedTab;
          await withFile([group, split], false, async (name) => {
            assert(
              (await api.listBackups()).some((b) => b.fileName === name),
              "valid positive control listed",
            );
            const own = Object.getOwnPropertyDescriptor(browser, "addTabGroup");
            const add = browser.addTabGroup;
            let attached = 0;
            Object.defineProperty(browser, "addTabGroup", {
              configurable: true,
              value(...args: unknown[]) {
                Reflect.apply(add, browser, args);
                attached++;
                throw new Error("QA: interrupted after native attachment");
              },
            });
            try {
              const result = await api.restoreBackup(name);
              assert(!result.success, "incomplete layout cannot pass");
              assertEquals(
                result.error,
                "restore-partial-failure",
                "failure classification",
              );
              assertEquals(
                result.layoutFailures,
                1,
                "one container failed, not two tabs",
              );
              assertEquals(result.skippedCount, 0, "no skipped tab");
            } finally {
              if (own) Object.defineProperty(browser, "addTabGroup", own);
              else Reflect.deleteProperty(browser, "addTabGroup");
            }
            await settle();
            assertEquals(attached, 1, "native mutation occurred once");
            assertEquals(browser.selectedTab, original, "focus retained");
            const fresh = [...browser.tabs].filter((t) =>
              t !== original
            ) as Array<XULElement & { group?: unknown; splitview?: unknown }>;
            assertEquals(fresh.length, 4, "all restored tabs remain open");
            assertEquals(
              fresh.filter((t) => t.group).length,
              2,
              "attached group still live",
            );
            const pair = fresh.filter((t) => t.splitview);
            assert(
              pair.length === 2 && pair[0].splitview === pair[1].splitview,
              "later split still restored",
            );
          });
        }, false),
    },
    {
      name:
        "Nonfocused restore reports a layout failure and removes only the new window placeholder",
      fn: () =>
        withWindows(false, false, async (open) => {
          const win = await open();
          const api = (win as { workspacesBackupFuncs?: WorkspacesBackupFuncs })
            .workspacesBackupFuncs;
          assert(api, "public backup API");
          const original = win.gBrowser.selectedTab;
          await withFile([group, split], false, async (name) => {
            // Scope the injection and cleanup to the exact window opened by
            // this service, even if another browser starts at the same time.
            const host = win as unknown as {
              OpenBrowserWindow(options: object): TestWindow;
            };
            const openWindow = host.OpenBrowserWindow;
            const opened: TestWindow[] = [];
            const initial = new Set<XULElement>();
            const reset: Array<() => void> = [];
            let attempts = 0;
            const observer = (subject: nsISupports | null) => {
              const child = subject as unknown as TestWindow;
              if (!opened.includes(child)) return;
              for (const tab of child.gBrowser.tabs) {
                initial.add(tab as XULElement);
              }
              const browser = child.gBrowser;
              const own = Object.getOwnPropertyDescriptor(
                browser,
                "addTabGroup",
              );
              Object.defineProperty(browser, "addTabGroup", {
                configurable: true,
                value() {
                  attempts++;
                  throw new Error(
                    "QA: group unavailable in additional restore window",
                  );
                },
              });
              reset.push(() => {
                if (own) Object.defineProperty(browser, "addTabGroup", own);
                else Reflect.deleteProperty(browser, "addTabGroup");
              });
            };
            const topic = "browser-delayed-startup-finished";
            Services.obs.addObserver(observer, topic);
            try {
              host.OpenBrowserWindow = function (options) {
                const child = openWindow.call(host, options);
                opened.push(child);
                return child;
              };
              const result = await api.restoreBackup(name);
              await settle();
              assert(
                !result.success,
                "second-window layout failure must reach caller",
              );
              assertEquals(
                result.error,
                "restore-partial-failure",
                "failure propagated",
              );
              assertEquals(
                result.layoutFailures,
                1,
                "one failed group in new window",
              );
              assertEquals(result.skippedCount, 0, "no tabs skipped");
              assertEquals(opened.length, 1, "one additional window");
              assertEquals(attempts, 1, "attempted group in nonfocused window");
              assertEquals(
                win.gBrowser.tabs.length,
                2,
                "original plus focused record",
              );
              assertEquals(
                win.gBrowser.selectedTab,
                original,
                "caller selection retained",
              );
              const child = opened[0];
              assert(
                !child.closed && initial.size > 0,
                "live child and observed placeholder",
              );
              const tabs = [...child.gBrowser.tabs] as Array<
                XULElement & { group?: unknown; splitview?: unknown }
              >;
              assertEquals(tabs.length, 4, "all four restored tabs remain");
              assert(
                tabs.every((tab) => !initial.has(tab) && !tab.group),
                "no placeholder or failed group",
              );
              const pair = tabs.filter((tab) => tab.splitview);
              assert(
                pair.length === 2 && pair[0].splitview === pair[1].splitview,
                "later split retained in child",
              );
            } finally {
              Services.obs.removeObserver(observer, topic);
              try {
                host.OpenBrowserWindow = openWindow;
                for (const restore of reset) restore();
              } finally {
                for (const child of opened) if (!child.closed) child.close();
                await waitFor(
                  () => opened.every((child) => child.closed),
                  "additional restore windows closed",
                );
              }
            }
          }, true);
        }, false),
    },
  ]);
}
