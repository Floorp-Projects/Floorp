// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser
// QA group g4 (H-*): contents of tabs after an additive restore.
//
// workspaces.reopen-layout exercises whole, contiguous, unpinned groups and
// two-pane splits in tabs mode. Retain only eligible tabs after filtering.
// If a member is filtered out, do not serialize a partial group or its label.
// Noncontiguous, pinned, mixed, nested or invalidly labelled containers have
// no layout record. Eligible tabs still reopen individually. Legacy backups
// without layout metadata have the same behavior. Neither counts as a
// failed layout operation. Workspace mode does not capture layout metadata.
//
// A recorded container that cannot be rebuilt must instead produce
// restore-partial-failure with layoutFailures, without losing the count of
// live tabs. Reject malformed records before starting an additive restore.
// The packaged manual case must still verify visible order and interaction.
import {
  assert,
  assertEquals,
  assertStringArrayEqual,
  runTests,
} from "../../../test/utils/test_harness.ts";
import {
  settle,
  waitFor,
  withWindows,
} from "./workspace-last-tab-test-utils.ts";
import { WORKSPACE_TAB_ATTRIBUTION_ID } from "../utils/workspaces-static-names.ts";
import {
  restoreTabsIntoWindow,
  type RestoreTargetBrowser,
} from "../utils/workspace-snapshot.ts";
import { formatBackupFileName } from "../utils/workspaces-backup-helpers.ts";
import type { WorkspacesBackupFuncs } from "../utils/workspaces-backup-controller.ts";
import type { RestoreBackupResult } from "../utils/workspaces-backup-service.ts";
import type {
  WorkspaceBackupFile,
  WorkspaceBackupTab,
  WorkspaceBackupWindow,
} from "../utils/backup-types.ts";
import type { TestWindow } from "./workspace-last-tab-test-types.ts";

type QaWindow = TestWindow & { workspacesBackupFuncs?: WorkspacesBackupFuncs };

interface QaPrincipal {
  isSystemPrincipal: boolean;
  isNullPrincipal: boolean;
  isContentPrincipal: boolean;
}

interface QaBrowser {
  currentURI: { spec: string };
  contentTitle: string;
  webNavigation: { canGoBack: boolean; canGoForward: boolean; goBack(): void };
  loadURI(
    uri: { spec: string },
    options: { triggeringPrincipal: QaPrincipal },
  ): void;
}

interface QaGBrowser {
  tabs: XULElement[];
  selectedTab: XULElement;
  getBrowserForTab(tab: XULElement): QaBrowser;
  getIcon(tab: XULElement): string | null;
  addTab(url: string, options: Record<string, unknown>): XULElement;
  addTabGroup?(
    tabs: XULElement[],
    options?: Record<string, unknown>,
  ): XULElement;
  addTabSplitView?(
    tabs: XULElement[],
    options?: Record<string, unknown>,
  ): XULElement;
  removeTab(tab: XULElement): void;
}

interface SessionEntry {
  url?: string;
  triggeringPrincipal_base64?: string;
  principalToInherit_base64?: string;
  resultPrincipalURI?: string;
  originalURI?: string;
}

interface SessionTabState {
  entries?: SessionEntry[];
  index?: number;
  userTypedValue?: string;
}

const { SessionStore } = ChromeUtils.importESModule(
  "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
) as { SessionStore: { getTabState(tab: XULElement): string } };
const { TabStateFlusher } = ChromeUtils.importESModule(
  "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs",
) as { TabStateFlusher: { flush(browser: QaBrowser): Promise<unknown> } };
const { E10SUtils } = ChromeUtils.importESModule(
  "resource://gre/modules/E10SUtils.sys.mjs",
) as {
  E10SUtils: {
    serializePrincipal(p: unknown): string;
    deserializePrincipal(s: string): QaPrincipal | null;
  };
};

const PREFIX = `https://example.com/floorp-qa-g4-content/${Date.now()}`;
const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const gb = (win: QaWindow): QaGBrowser => win.gBrowser as unknown as QaGBrowser;

function backupDir(): string {
  return PathUtils.join(PathUtils.profileDir, "workspaces", "backup");
}

async function writeBackup(file: WorkspaceBackupFile): Promise<string> {
  const fileName = formatBackupFileName(
    file.capturedAt,
    crypto.randomUUID().replace(/-/g, "").slice(0, 8),
  );
  await IOUtils.makeDirectory(backupDir(), { createAncestors: true });
  await IOUtils.write(
    PathUtils.join(backupDir(), fileName),
    new TextEncoder().encode(JSON.stringify(file)),
    { compress: true },
  );
  return fileName;
}

async function readBackup(fileName: string): Promise<WorkspaceBackupFile> {
  const bytes = await IOUtils.read(PathUtils.join(backupDir(), fileName), {
    decompress: true,
  });
  return JSON.parse(new TextDecoder().decode(bytes)) as WorkspaceBackupFile;
}

function tabsFile(windows: WorkspaceBackupWindow[]): WorkspaceBackupFile {
  return {
    version: 2,
    kind: "manual",
    mode: "tabs",
    capturedAt: Date.now() - 60_000,
    windows,
  };
}

function tab(
  url: string | null,
  extra: Partial<WorkspaceBackupTab> = {},
): WorkspaceBackupTab {
  return {
    state: url ? { entries: [{ url, title: url }], index: 1 } : null,
    title: url,
    url,
    pinned: false,
    isSelected: false,
    userContextId: 0,
    lastShownWorkspaceId: null,
    ...extra,
  };
}

function tabState(t: XULElement): SessionTabState {
  return JSON.parse(SessionStore.getTabState(t)) as SessionTabState;
}

function tabUrls(win: QaWindow, t: XULElement): string[] {
  const state = tabState(t);
  const urls = (state.entries ?? []).map((e) => e.url ?? "");
  if (state.userTypedValue) urls.push(state.userTypedValue);
  urls.push(gb(win).getBrowserForTab(t).currentURI.spec);
  return urls;
}

function findTab(win: QaWindow, url: string): XULElement | undefined {
  return gb(win).tabs.find((t) => tabUrls(win, t).includes(url));
}

function newTabs(win: QaWindow, before: XULElement[]): XULElement[] {
  return gb(win).tabs.filter((t) => !before.includes(t));
}

function browserWindows(): QaWindow[] {
  const windows: QaWindow[] = [];
  const enumerator = Services.wm.getEnumerator("navigator:browser");
  while (enumerator.hasMoreElements()) {
    const win = enumerator.getNext() as QaWindow;
    if (!win.closed) windows.push(win);
  }
  return windows;
}

/**
 * Records observations of current behaviour. Set QA_G4_NOTES to a file path to
 * collect them outside the console.
 */
async function note(id: string, value: unknown): Promise<void> {
  const line = `[QA-G4] ${id} ${JSON.stringify(value)}`;
  console.log(line);
  const path = Services.env.get("QA_G4_NOTES");
  if (path) {
    await IOUtils.writeUTF8(path, `${line}\n`, { mode: "appendOrCreate" });
  }
}

async function withCleanup(
  check: (track: (fileName: string) => void) => Promise<void>,
): Promise<void> {
  const harnessWindows = browserWindows();
  const attributions = new Map<XULElement, string | null>();
  for (const win of harnessWindows) {
    for (const t of gb(win).tabs) {
      attributions.set(t, t.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID));
    }
  }
  const funcs = harnessWindows[0]?.workspacesBackupFuncs;
  assert(funcs, "harness window exposes the backup API");
  const before = new Set((await funcs.listBackups()).map((b) => b.fileName));
  const tracked = new Set<string>();
  try {
    await check((fileName) => tracked.add(fileName));
  } finally {
    for (const win of browserWindows()) {
      if (!harnessWindows.includes(win)) win.close();
    }
    for (const backup of await funcs.listBackups()) {
      if (!before.has(backup.fileName)) tracked.add(backup.fileName);
    }
    for (const fileName of tracked) await funcs.deleteBackup(fileName);
    for (const [t, value] of attributions) {
      if (!t.isConnected) continue;
      if (value === null) t.removeAttribute(WORKSPACE_TAB_ATTRIBUTION_ID);
      else t.setAttribute(WORKSPACE_TAB_ATTRIBUTION_ID, value);
    }
  }
}

/** Opens a workspaces-disabled window, restores `file` there and checks it. */
async function restoreCrafted(
  file: WorkspaceBackupFile,
  check: (
    win: QaWindow,
    result: RestoreBackupResult,
    before: XULElement[],
  ) => Promise<void> | void,
  beforeRestore?: (win: QaWindow) => void,
): Promise<void> {
  await withCleanup(async (track) => {
    await withWindows(false, false, async (open) => {
      const win = (await open()) as QaWindow;
      const backup = win.workspacesBackupFuncs;
      assert(backup, "backup API");
      const fileName = await writeBackup(file);
      track(fileName);
      const before = [...gb(win).tabs];
      beforeRestore?.(win);
      const result = await backup.restoreBackup(fileName);
      await settle();
      await check(win, result, before);
    }, false);
  });
}

function principalOf(entry: SessionEntry | undefined): QaPrincipal | null {
  if (!entry?.triggeringPrincipal_base64) return null;
  return E10SUtils.deserializePrincipal(entry.triggeringPrincipal_base64);
}

// H-01 / H-02 / H-05
async function testHistoryPinsSelection(): Promise<void> {
  const p1 = `${PREFIX}/pin-1`;
  const p2 = `${PREFIX}/pin-2`;
  const h = [`${PREFIX}/h-a`, `${PREFIX}/h-b`, `${PREFIX}/h-c`];
  await restoreCrafted(
    tabsFile([{
      isFocused: true,
      tabs: [
        tab(p1, { pinned: true }),
        tab(p2, { pinned: true }),
        tab(h[1], {
          isSelected: true,
          state: { entries: h.map((url) => ({ url, title: url })), index: 2 },
        }),
      ],
    }]),
    (win, result) => {
      assert(result.success, "restore succeeds");
      const pin1 = findTab(win, p1);
      const pin2 = findTab(win, p2);
      assert(pin1 && pin2, "pinned tabs restored");
      assert(pin1.pinned && pin2.pinned, "H-02 both pinned");
      const tabs = gb(win).tabs;
      assert(tabs.indexOf(pin1) < tabs.indexOf(pin2), "H-02 pinned order kept");
      const hist = findTab(win, h[0]);
      assert(hist, "history tab restored");
      const state = tabState(hist);
      assertEquals(
        (state.entries ?? []).map((e) => e.url).join(","),
        h.join(","),
        "H-01 entries",
      );
      assertEquals(state.index, 2, "H-01 index");
      assertEquals(gb(win).selectedTab, hist, "H-05 selected tab restored");
    },
  );
}

async function withLocalHistoryPages(
  check: (start: string, end: string) => Promise<void>,
): Promise<void> {
  const { HttpServer } = ChromeUtils.importESModule(
    "chrome://remote/content/server/httpd.sys.mjs",
  ) as {
    HttpServer: new () => {
      start(port: number): void;
      stop(): Promise<void>;
      identity: { primaryPort: number };
      registerPathHandler(
        path: string,
        handler: (
          request: unknown,
          response: {
            write(html: string): void;
            setHeader(name: string, value: string, merge: boolean): void;
          },
        ) => void,
      ): void;
    };
  };
  const server = new HttpServer();
  for (const name of ["first", "last"]) {
    server.registerPathHandler("/" + name, (_, response) => {
      response.setHeader("Content-Type", "text/html; charset=utf-8", false);
      response.write(`<!doctype html><title>${name}</title>`);
    });
  }
  server.start(-1);
  try {
    const base = `http://127.0.0.1:${server.identity.primaryPort}`;
    await check(base + "/first", base + "/last");
  } finally {
    await server.stop();
  }
}

// H-24: a manual backup taken before SessionStore's periodic history update.
async function testRecentNavigation(): Promise<void> {
  await withLocalHistoryPages(async (start, end) => {
    await withCleanup(async (track) => {
      await withWindows(false, false, async (open) => {
        const win = (await open()) as QaWindow;
        const backup = win.workspacesBackupFuncs;
        assert(backup, "backup API");
        const tabs = gb(win);
        const settings = tabs.selectedTab;
        const triggeringPrincipal = Services.scriptSecurityManager
          .getSystemPrincipal();
        const active = tabs.addTab(start, { triggeringPrincipal });
        tabs.selectedTab = active;
        const browser = tabs.getBrowserForTab(active);
        await waitFor(
          () =>
            browser.currentURI.spec === start &&
            browser.contentTitle === "first",
          "first page",
        );
        // Only the first navigation has reached the parent when the user
        // follows a link, switches to Settings and clicks Back up now.
        await TabStateFlusher.flush(browser);
        assertEquals(
          tabState(active).entries?.at(-1)?.url,
          start,
          "first entry",
        );
        browser.loadURI(Services.io.newURI(end), { triggeringPrincipal });
        await waitFor(
          () =>
            browser.currentURI.spec === end &&
            browser.contentTitle === "last" && browser.webNavigation.canGoBack,
          "second page with a back entry",
        );
        tabs.selectedTab = settings;
        const saved = await backup.backupNow();
        track(saved.fileName);
        const file = await readBackup(saved.fileName);
        const records = file.windows.flatMap((w) => w.tabs).filter((t) =>
          t.url === end
        );
        assertEquals(records.length, 1, "H-24 current URL saved exactly once");
        const state = records[0].state as SessionTabState | null;
        assertEquals(
          state?.entries?.map((entry) => entry.url).join(","),
          [start, end].join(","),
          "H-24 saved history includes the most recent navigation",
        );
        assertEquals(state?.index, 2, "H-24 saved current history index");
        tabs.removeTab(active);
        const result = await backup.restoreBackup(saved.fileName);
        assert(result.success, "H-24 restore succeeds");
        const restored = findTab(win, end);
        assert(restored, "H-24 restored tab");
        const history = tabState(restored);
        assertEquals(history.entries?.[0]?.url, start, "H-24 back entry");
        assertEquals(history.index, 2, "H-24 restored current history index");
        tabs.selectedTab = restored;
        await waitFor(
          () => {
            const page = tabs.getBrowserForTab(restored);
            return page.currentURI.spec === end &&
              page.contentTitle === "last" && page.webNavigation.canGoBack;
          },
          "H-24 reopened page is the second one",
        );
      }, false);
    });
  });
}

// H-25: a cancelled flush cannot certify the previous cached entry.
async function testCancelledHistoryFlush(): Promise<void> {
  await withCleanup(async () => {
    await withWindows(false, false, async (open) => {
      const win = (await open()) as QaWindow;
      const backup = win.workspacesBackupFuncs;
      assert(backup, "backup API");
      const tabs = gb(win);
      const covered = tabs.getBrowserForTab(tabs.selectedTab);
      const omitted = tabs.addTab("about:blank", {
        triggeringPrincipal: Services.scriptSecurityManager
          .getSystemPrincipal(),
        inBackground: true,
      });
      omitted.setAttribute("floorp-disablehistory", "true");
      const excluded = tabs.getBrowserForTab(omitted);
      const manual = async () =>
        (await backup.listBackups()).filter((b) => b.kind === "manual").length;
      const before = await manual();
      let excludedFlushed = false;
      let failure: unknown;
      const flush = TabStateFlusher.flush;
      TabStateFlusher.flush = (browser) => {
        if (browser === excluded) excludedFlushed = true;
        if (browser === covered) return Promise.resolve(false);
        return flush.call(TabStateFlusher, browser);
      };
      try {
        await backup.backupNow();
      } catch (error) {
        // The backup service belongs to a different window's global.
        failure = (error as { message?: unknown } | null)?.message;
      } finally {
        TabStateFlusher.flush = flush;
      }
      assertEquals(failure, "tab-history-flush-failed", "H-25 capture aborted");
      assert(!excludedFlushed, "H-25 no-history tab skipped before flushing");
      assertEquals(await manual(), before, "H-25 no incomplete file written");
    }, false);
  });
}

// A closed owner can no longer run its timeout or promise continuations.
// The surviving window must release its listener before the flush resolves.
async function testFlushOwnerClosed(start: string): Promise<void> {
  await withCleanup(async (track) => {
    await withWindows(false, false, async (open) => {
      const survivor = (await open()) as QaWindow;
      const owner = (await open()) as QaWindow;
      const backup = owner.workspacesBackupFuncs;
      assert(backup, "owner exposes the backup API");
      const tabs = gb(survivor) as QaGBrowser & {
        addTabsProgressListener(listener: unknown): void;
        removeTabsProgressListener(listener: unknown): void;
      };
      const survivingBackup = survivor.workspacesBackupFuncs;
      assert(survivingBackup, "survivor exposes the backup API");
      const active = tabs.addTab(start, {
        triggeringPrincipal: Services.scriptSecurityManager
          .getSystemPrincipal(),
      });
      tabs.selectedTab = active;
      const held = tabs.getBrowserForTab(active);
      await waitFor(
        () => held.contentTitle === "first",
        "survivor page loaded",
      );
      const manualFiles = async () =>
        (await survivingBackup.listBackups())
          .filter((entry) => entry.kind === "manual")
          .map((entry) => entry.fileName)
          .sort();
      const before = await manualFiles();
      // listBackups skips invalid records. Check disk too, so a truncated
      // result or abandoned temporary file cannot masquerade as no output.
      const files = async () =>
        (await IOUtils.exists(backupDir()))
          ? (await IOUtils.getChildren(backupDir())).sort()
          : [];
      const priorFiles = await files();
      const hold = Promise.withResolvers<boolean>();
      const flush = TabStateFlusher.flush;
      const add = tabs.addTabsProgressListener;
      const remove = tabs.removeTabsProgressListener;
      let registration: unknown;
      let observed: unknown;
      const removed = new Set<unknown>();
      tabs.addTabsProgressListener = function (listener) {
        add.call(this, listener);
        registration = listener;
      };
      tabs.removeTabsProgressListener = function (listener) {
        remove.call(this, listener);
        removed.add(listener);
      };
      TabStateFlusher.flush = (browser) => {
        if (browser !== held) return flush.call(TabStateFlusher, browser);
        observed = registration;
        return hold.promise;
      };
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const capture = backup.backupNow().then(
          () => "published",
          (error: Error) => error.message,
        );
        await waitFor(() => !!observed, "survivor is being flushed");
        assert(!removed.has(observed), "listener remains during the flush");
        owner.close();
        await waitFor(
          () => owner.closed && removed.has(observed),
          "closing owner removes listener from surviving window",
          5000,
        );
        const outcome = await Promise.race([
          capture,
          new Promise<string>((resolve) => {
            timeout = setTimeout(() => resolve("pending"), 5000);
          }),
        ]);
        assertEquals(
          outcome,
          "tab-history-flush-interrupted",
          "capture aborted while still held",
        );
        assertStringArrayEqual(
          await manualFiles(),
          before,
          "no aborted backup published",
        );
      } finally {
        clearTimeout(timeout);
        hold.resolve(true);
        TabStateFlusher.flush = flush;
        tabs.addTabsProgressListener = add;
        tabs.removeTabsProgressListener = remove;
      }
      await settle();
      assertStringArrayEqual(
        await files(),
        priorFiles,
        "no file left after releasing the flush",
      );
      assertEquals(tabs.selectedTab, active, "survivor selection unchanged");
      assertEquals(held.currentURI.spec, start, "survivor page unchanged");

      const retry = await survivingBackup.backupNow();
      track(retry.fileName);
      assert(!before.includes(retry.fileName), "retry uses a new file");
      assertStringArrayEqual(
        await manualFiles(),
        [...before, retry.fileName].sort(),
        "only the successful retry publishes a backup",
      );
      assertStringArrayEqual(
        await files(),
        [...priorFiles, PathUtils.join(backupDir(), retry.fileName)].sort(),
        "retry leaves exactly one new file and no delayed aborted output",
      );
      const saved = await readBackup(retry.fileName);
      assertEquals(saved.kind, "manual", "retry writes a manual record");
      assertEquals(saved.mode, "tabs", "retry remains in tabs mode");
      const copies = saved.windows.flatMap((w) => w.tabs).filter((t) =>
        t.url === start
      );
      assertEquals(
        copies.length,
        1,
        "retry captures the surviving page exactly once",
      );
      assert(copies[0].isSelected, "retry preserves the selected page");
      const state = copies[0].state as SessionTabState;
      assertEquals(state.index, 1, "retry preserves the history index");
      assertEquals(
        state.entries?.map((entry) => entry.url).join(","),
        start,
        "retry preserves the exact history",
      );
    }, false);
  });
}

// Keep a second live tab outstanding after the first tab has flushed.
async function testInterruptedCapture(
  hung: boolean,
  back = false,
  safety = false,
  change: "navigate" | "open" | "close" | "activate" | "identity" | "restore" =
    "navigate",
): Promise<void> {
  await withLocalHistoryPages(async (start, end) => {
    await withCleanup(async (track) => {
      await withWindows(false, false, async (open) => {
        const win = (await open()) as QaWindow;
        const backup = win.workspacesBackupFuncs;
        assert(backup, "backup API");
        const tabs = gb(win);
        const slow = tabs.getBrowserForTab(tabs.selectedTab);
        const triggeringPrincipal = Services.scriptSecurityManager
          .getSystemPrincipal();
        const active = tabs.addTab(start, { triggeringPrincipal });
        tabs.selectedTab = active;
        const fast = tabs.getBrowserForTab(active);
        await waitFor(() => fast.contentTitle === "first", "First loaded");
        const extraWindow = change === "close" || change === "restore"
          ? await open()
          : null;
        const otherBackup = (extraWindow as QaWindow | null)
          ?.workspacesBackupFuncs;
        const restoreDescriptor = otherBackup &&
          Object.getOwnPropertyDescriptor(otherBackup, "isRestoreInFlight");
        const lazy = change === "activate"
          ? tabs.addTab(end, {
            triggeringPrincipal,
            inBackground: true,
            createLazyBrowser: true,
          })
          : null;
        if (lazy) {
          assert(lazy.hasAttribute("pending"), "lazy tab before capture");
        }
        const source = safety ? await backup.backupNow() : null;
        if (source) track(source.fileName);
        const kind = safety ? "pre-restore" : "manual";
        const before = (await backup.listBackups()).filter((b) =>
          b.kind === kind
        );
        const { ContextualIdentityService: identities } = ChromeUtils
          .importESModule(
            "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs",
          ) as {
            ContextualIdentityService: {
              getPublicIdentities(): {
                userContextId: number;
                floorpPrivateContainer?: boolean;
              }[];
            };
          };
        const original = Object.getOwnPropertyDescriptor(
          identities,
          "getPublicIdentities",
        );
        const flush = TabStateFlusher.flush;
        let identityRechecked = false;
        const first = Promise.withResolvers<void>();
        const hold = Promise.withResolvers<boolean>();
        TabStateFlusher.flush = async (browser) => {
          if (browser === slow) return await hold.promise;
          const result = await flush.call(TabStateFlusher, browser);
          if (browser === fast) first.resolve();
          return result;
        };
        try {
          const capture = source
            ? backup.restoreBackup(source.fileName).then(
              (result) => result.success ? "unexpected restore" : result.error,
            )
            : backup.backupNow().then(
              (file) => {
                track(file.fileName);
                return "unexpected success";
              },
              (error: Error) => error.message,
            );
          if (!hung) {
            await Promise.race([first.promise, capture]);
            assertEquals(
              tabState(active).entries?.at(-1)?.url,
              start,
              "First flushed",
            );
            if (change === "identity") {
              const rows = identities.getPublicIdentities();
              const old = rows.find((row) => row.floorpPrivateContainer)
                ?.userContextId;
              const next = rows.find((row) =>
                row.userContextId > 0 && row.userContextId !== old
              );
              assert(next, "alternate synthetic identity available");
              Object.defineProperty(identities, "getPublicIdentities", {
                configurable: true,
                writable: true,
                value: () => {
                  identityRechecked = true;
                  return rows.map((row) => ({
                    ...row,
                    floorpPrivateContainer: row === next,
                  }));
                },
              });
            } else if (change === "restore") {
              assert(otherBackup, "second window backup controller");
              Object.defineProperty(otherBackup, "isRestoreInFlight", {
                configurable: true,
                value: () => true,
              });
            } else if (extraWindow) {
              extraWindow.close();
              await waitFor(
                () => extraWindow.closed,
                "secondary window closed",
              );
            } else if (lazy) {
              tabs.selectedTab = lazy;
              await waitFor(
                () =>
                  !lazy.hasAttribute("pending") &&
                  tabs.getBrowserForTab(lazy).contentTitle === "last",
                "materialized pending tab",
              );
            } else if (change === "open") {
              tabs.addTab("about:blank", { triggeringPrincipal });
            } else {
              fast.loadURI(Services.io.newURI(end), { triggeringPrincipal });
              await waitFor(
                () => fast.contentTitle === "last",
                "Last loaded during capture",
              );
              if (back) {
                fast.webNavigation.goBack();
                await waitFor(
                  () =>
                    fast.currentURI.spec === start &&
                    fast.webNavigation.canGoForward,
                  "First has Forward",
                );
              }
            }
            hold.resolve(true);
          }
          const failure = await capture;
          if (change === "identity") {
            // captureAllWorkspaces compares captureContainerId() again after
            // flushing. H-34 reports private-container-detection-failed;
            // H-35 wraps that failure as pre-restore-failed before replacement.
            assert(
              identityRechecked,
              "private container rechecked after flush",
            );
            assertEquals(
              tabs.selectedTab,
              active,
              "selection survived identity change",
            );
            assertEquals(
              fast.currentURI.spec,
              start,
              "original page still visible",
            );
          }
          assertEquals(
            failure,
            safety
              ? "pre-restore-failed"
              : hung
              ? "tab-history-flush-timeout"
              : change === "restore"
              ? "restore-in-progress"
              : change === "identity"
              ? "private-container-detection-failed"
              : "tab-navigated-during-flush",
            "capture aborted",
          );
        } finally {
          hold.resolve(true);
          TabStateFlusher.flush = flush;
          if (change === "restore" && otherBackup) {
            if (restoreDescriptor) {
              Object.defineProperty(
                otherBackup,
                "isRestoreInFlight",
                restoreDescriptor,
              );
            } else Reflect.deleteProperty(otherBackup, "isRestoreInFlight");
          }
          if (change === "identity") {
            if (original) {
              Object.defineProperty(
                identities,
                "getPublicIdentities",
                original,
              );
            } else Reflect.deleteProperty(identities, "getPublicIdentities");
          }
        }
        const after = (await backup.listBackups()).filter((b) =>
          b.kind === kind
        );
        assertEquals(
          after.length,
          before.length,
          "no failed capture published",
        );
        assert(
          active.isConnected,
          "interrupted capture preserved the live tab",
        );
        if (back) {
          assert(fast.webNavigation.canGoForward, "live Forward survived");
        }
        const retry = await backup.backupNow();
        track(retry.fileName);
        const file = await readBackup(retry.fileName);
        const saved = file.windows.flatMap((w) => w.tabs).find((t) =>
          t.url === (hung || back || change !== "navigate" ? start : end)
        );
        assert(saved, "subsequent backup saved the current tab");
        if (hung || change !== "navigate") {
          const state = saved.state as SessionTabState;
          assertEquals(state.index, 1, "retry first index");
          assertEquals(
            state.entries?.map((e) => e.url).join(","),
            start,
            "retry first history",
          );
        } else {
          const state = saved.state as SessionTabState;
          assertEquals(state.index, back ? 1 : 2, "retry index");
          assertEquals(
            state.entries?.map((e) => e.url).join(","),
            [start, end].join(","),
            "retry history",
          );
        }
      }, safety);
    });
  });
}

// H-03 / H-04
async function testContainers(): Promise<void> {
  const personal = `${PREFIX}/container-1`;
  const missing = `${PREFIX}/container-missing`;
  await restoreCrafted(
    tabsFile([{
      isFocused: true,
      tabs: [
        tab(personal, { userContextId: 1 }),
        tab(missing, { userContextId: 4242 }),
      ],
    }]),
    async (win, result, before) => {
      assert(
        result.success,
        `H-04 restore with deleted container succeeds ${
          JSON.stringify(result)
        }`,
      );
      const a = findTab(win, personal);
      const b = findTab(win, missing);
      assert(a && b, "both tabs restored");
      assertEquals(a.getAttribute("usercontextid"), "1", "H-03 container kept");
      const added = newTabs(win, before);
      assertEquals(added.length, 2, "H-04 exactly two restored tabs");
      assert(
        a !== b && added.includes(a) && added.includes(b),
        "H-04 restore both distinct URLs into the target window",
      );
      assertEquals(
        b.getAttribute("usercontextid"),
        "0",
        "H-04 deleted container falls back to the default container",
      );
      assertEquals(
        (b as unknown as { userContextId: number }).userContextId,
        0,
        "H-04 restored tab has no orphan cookie jar",
      );
      await note("H-04 usercontextid", {
        attribute: b.getAttribute("usercontextid"),
        identity: (b as unknown as { userContextId?: number }).userContextId,
      });
    },
  );
}

// H-26: an eager container tab must not start a second, default navigation
// when SessionStore owns the history. An intentional blank entry must stay.
// The archive caller passes trustedSource, bypassing backup state reconstruction.
async function testArchiveHistory(): Promise<void> {
  await withLocalHistoryPages(async (start, end) => {
    await withWindows(false, false, async (open) => {
      const win = (await open()) as QaWindow;
      const tabs = gb(win);
      const urls = [start, end];
      const entries = urls.map((url) => ({
        url,
        triggeringPrincipal_base64: E10SUtils.serializePrincipal(
          Services.scriptSecurityManager.createContentPrincipal(
            Services.io.newURI(url),
            {},
          ),
        ),
      }));
      const before = tabs.tabs.length;
      const [result] = await restoreTabsIntoWindow(
        [tab(end, { isSelected: true, state: { entries, index: 2 } })],
        {
          gBrowser: tabs as unknown as RestoreTargetBrowser,
          trustedSource: true,
          resolveWorkspaceId: () => null,
        },
      );
      assert(result.ok && result.tab, "archive restore completed");
      assertEquals(tabs.tabs.length, before + 1, "one archive tab");
      assertEquals(tabs.selectedTab, result.tab, "archive selection");
      const browser = tabs.getBrowserForTab(result.tab);
      await waitFor(
        () =>
          browser.contentTitle === "last" && browser.webNavigation.canGoBack,
        "archive current page",
      );
      assert(
        (await TabStateFlusher.flush(browser)) !== false,
        "archive history flushed",
      );
      const state = tabState(result.tab);
      assertStringArrayEqual(
        (state.entries ?? []).map((e) => e.url ?? ""),
        urls,
        "archive exact history",
      );
      assertEquals(state.index, 2, "archive index");
      assert(!browser.webNavigation.canGoForward, "no archive placeholder");
      browser.webNavigation.goBack();
      await waitFor(
        () =>
          browser.contentTitle === "first" &&
          browser.webNavigation.canGoForward,
        "archive Back",
      );
    }, false);
  });
}

async function testRuntimeTabSchema(): Promise<void> {
  const { JsonSchema } = ChromeUtils.importESModule(
    "resource://gre/modules/JsonSchema.sys.mjs",
  ) as {
    JsonSchema: {
      validate(data: unknown, schema: unknown): { valid: boolean };
    };
  };
  const schema: unknown = await (await fetch(
    "moz-src:///browser/components/sessionstore/session.schema.json",
  )).json();
  assert(
    schema && typeof schema === "object" && "$schema" in schema &&
      "definitions" in schema,
    "Runtime schema definitions",
  );
  // Keep all definitions so nested references resolve exactly as in SessionStore.
  const tabSchema = {
    $schema: schema.$schema,
    definitions: schema.definitions,
    $ref: "#/definitions/tab",
  };
  for (
    const [disallow, valid] of [["Images,Subframes", true], ["", true], [
      "UnknownCapability",
      false,
    ], [1, false]] as const
  ) {
    const state = { entries: [], disallow };
    assertEquals(
      JsonSchema.validate(state, tabSchema).valid,
      valid,
      "Runtime tab capabilities: " + disallow,
    );
  }
}

async function testContainerHistoryPlaceholder(): Promise<void> {
  await withLocalHistoryPages(async (start, end) => {
    const urls = ["about:blank", start, end];
    const opened = new Map<XULElement, boolean>();
    await restoreCrafted(
      tabsFile([{
        isFocused: true,
        tabs: [tab(urls[2], {
          isSelected: true,
          userContextId: 1,
          state: {
            entries: urls.map((url) => ({ url, title: url })),
            index: 3,
            userContextId: 1,
          },
        })],
      }]),
      async (win, result, before) => {
        assert(result.success, "H-26 restore succeeds");
        const added = newTabs(win, before);
        assertEquals(added.length, 1, "H-26 exactly one tab");
        const restored = added[0];
        assertEquals(gb(win).selectedTab, restored, "H-26 selected tab");
        assertEquals(
          restored.getAttribute("usercontextid"),
          "1",
          "H-26 container",
        );
        const browser = gb(win).getBrowserForTab(restored);
        await waitFor(
          () =>
            browser.currentURI.spec === end &&
            browser.contentTitle === "last" &&
            browser.webNavigation.canGoBack,
          "H-26 restored current page",
        );
        assert(
          (await TabStateFlusher.flush(browser)) !== false,
          "H-26 restored history flush completed",
        );
        const state = tabState(restored);
        assertStringArrayEqual(
          (state.entries ?? []).map((entry) => entry.url ?? ""),
          urls,
          "H-26 exact history",
        );
        assertEquals(state.index, 3, "H-26 current history index");
        assertEquals(
          browser.webNavigation.canGoForward,
          false,
          "H-26 no extra Forward entry",
        );
        assert(opened.has(restored), "H-26 observed the eager tab at creation");
        assert(
          opened.get(restored),
          "H-26 no default blank document before SessionStore",
        );
      },
      (win) => {
        win.addEventListener("TabOpen", (event) => {
          const t = event.target as XULElement;
          const browser =
            (t as unknown as { linkedBrowser?: Element }).linkedBrowser;
          if (browser) {
            opened.set(t, browser.getAttribute("nodefaultsrc") === "true");
          }
        }, true);
      },
    );
  });
}

// H-06 / H-07 / H-20
async function testLazyTitlesIcons(): Promise<void> {
  const urls = [0, 1, 2, 3, 4].map((i) => `${PREFIX}/lazy-${i}`);
  await restoreCrafted(
    tabsFile([{
      isFocused: true,
      tabs: urls.map((url, i) =>
        tab(url, {
          isSelected: i === 0,
          title: `QA saved title ${i}`,
          state: {
            entries: [{ url, title: `QA saved title ${i}` }],
            index: 1,
            image: PNG,
          },
        })
      ),
    }]),
    (win, result) => {
      assert(result.success, "restore succeeds");
      for (const [i, url] of urls.entries()) {
        const t = findTab(win, url);
        assert(t, `${url} restored`);
        if (i === 0) {
          assertEquals(gb(win).selectedTab, t, "selected tab");
          continue;
        }
        assert(t.hasAttribute("pending"), `H-07 tab ${i} stays pending`);
        assertEquals(
          t.getAttribute("label"),
          `QA saved title ${i}`,
          "H-06 saved title on pending tab",
        );
        assertEquals(gb(win).getIcon(t), PNG, "H-20 data: icon restored");
      }
    },
  );
}

// H-08 / H-18 / H-19: tabs without a session state load from their URL.
async function testStatelessTabs(): Promise<void> {
  const loads: { spec: string; principal: QaPrincipal }[] = [];
  const url = `${PREFIX}/stateless`;
  await restoreCrafted(
    tabsFile([{
      isFocused: true,
      tabs: [
        tab(url, { state: null }),
        tab(null, { state: null, title: "QA null url" }),
      ],
    }]),
    async (win, result, before) => {
      assert(result.success, `restore succeeds ${JSON.stringify(result)}`);
      const added = newTabs(win, before);
      assertEquals(added.length, 2, `two tabs added ${JSON.stringify(result)}`);
      const load = loads.find((l) => l.spec === url);
      assert(load, "H-18 state=null tab loads its URL");
      assert(
        !load.principal.isSystemPrincipal,
        "H-08 web URL not loaded with system principal",
      );
      await note("H-08 principal", { isNull: load.principal.isNullPrincipal });
      const blank = added.find((t) => !tabUrls(win, t).includes(url));
      assert(blank, "H-19 url=null tab exists");
      assertEquals(
        gb(win).getBrowserForTab(blank).currentURI.spec,
        "about:blank",
        "H-19 about:blank",
      );
    },
    (win) => {
      const g = gb(win);
      const original = g.getBrowserForTab;
      // Spy on loads triggered by the restore; dropped with the window.
      g.getBrowserForTab = (t: XULElement): QaBrowser => {
        const browser = original.call(g, t);
        const load = browser.loadURI;
        browser.loadURI = (uri, options) => {
          loads.push({
            spec: uri.spec,
            principal: options.triggeringPrincipal,
          });
          browser.loadURI = load;
          return load.call(browser, uri, options);
        };
        return browser;
      };
    },
  );
}

// A-13: reader view tabs restore the article page instead of an empty tab.
async function testReaderTabs(): Promise<void> {
  const article = `${PREFIX}/reader-article`;
  const reader = `about:reader?url=${encodeURIComponent(article)}`;
  const unsafe = `about:reader?url=${encodeURIComponent("file:///etc/passwd")}`;
  await restoreCrafted(
    tabsFile([{
      isFocused: true,
      tabs: [tab(reader), tab(unsafe, { state: null })],
    }]),
    (win, result, before) => {
      assert(result.success, `restore succeeds ${JSON.stringify(result)}`);
      const added = newTabs(win, before);
      assertEquals(
        added.length + (result.skippedCount ?? 0),
        2,
        `each reader tab is restored or skipped ${JSON.stringify(result)}`,
      );
      assert(
        added.some((t) => tabUrls(win, t).includes(article)),
        "A-13 reader tab restores the article URL",
      );
      assert(
        added.every((t) =>
          tabUrls(win, t).every((url) => !url.startsWith("file:"))
        ),
        "A-13 a reader wrapping an unsafe URL is not unwrapped",
      );
    },
  );
}

// H-09 / H-15: internal page and tampered principals.
async function testPrincipals(): Promise<void> {
  const tampered = `${PREFIX}/tampered`;
  const system = E10SUtils.serializePrincipal(
    Services.scriptSecurityManager.getSystemPrincipal(),
  );
  await restoreCrafted(
    tabsFile([{
      isFocused: true,
      tabs: [
        tab("about:newtab"),
        tab(tampered, {
          state: {
            entries: [{
              url: tampered,
              title: "t",
              triggeringPrincipal_base64: system,
              principalToInherit_base64: system,
              resultPrincipalURI: "about:config",
              originalURI: "file:///etc/passwd",
            }],
            index: 1,
          },
        }),
      ],
    }]),
    (win, result, before) => {
      assert(result.success, "restore succeeds");
      const added = newTabs(win, before);
      const newtab = added.find((t) =>
        tabUrls(win, t).includes("about:newtab")
      );
      assert(newtab, "H-09 about:newtab restored");
      assert(
        principalOf(tabState(newtab).entries?.[0])?.isSystemPrincipal,
        "H-09 internal page uses system principal",
      );
      const t = findTab(win, tampered);
      assert(t, "tampered tab restored");
      const entry = tabState(t).entries?.[0];
      const principal = principalOf(entry);
      assert(
        !principal?.isSystemPrincipal,
        "H-15 file-provided system principal ignored",
      );
      assert(
        entry?.resultPrincipalURI !== "about:config",
        "H-15 resultPrincipalURI dropped",
      );
      assert(
        entry?.originalURI !== "file:///etc/passwd",
        "H-15 originalURI dropped",
      );
      assert(
        !entry?.principalToInherit_base64 ||
          !E10SUtils.deserializePrincipal(entry.principalToInherit_base64)
            ?.isSystemPrincipal,
        "H-15 principalToInherit dropped",
      );
    },
  );
}

// H-12 / H-13 / H-14 / H-17 (counts only)
async function testUnsafeUrls(): Promise<void> {
  const ok = `${PREFIX}/safe`;
  const hist = [`${PREFIX}/hist-a`, "file:///etc/passwd", `${PREFIX}/hist-b`];
  const unsafe = [
    "javascript:alert(1)",
    "data:text/html,<b>x</b>",
    "file:///etc/passwd",
    "about:config",
  ];
  await restoreCrafted(
    tabsFile([{
      isFocused: true,
      tabs: [
        ...unsafe.map((u) => tab(u)),
        tab(ok),
        tab(hist[2], {
          state: {
            entries: hist.map((url) => ({ url, title: url })),
            index: 3,
          },
        }),
      ],
    }]),
    (win, result, before) => {
      assert(result.success, `restore succeeds ${JSON.stringify(result)}`);
      assertEquals(
        result.success && result.skippedCount,
        4,
        "H-12/H-13 four tabs skipped",
      );
      const added = newTabs(win, before);
      assertEquals(added.length, 2, "only safe tabs added");
      for (const t of added) {
        for (const u of tabUrls(win, t)) {
          assert(!unsafe.includes(u), `H-12/H-13 ${u} not opened`);
        }
      }
      const h = findTab(win, hist[0]);
      assert(h, "history tab restored");
      const state = tabState(h);
      assertEquals(
        (state.entries ?? []).map((e) => e.url).join(","),
        `${hist[0]},${hist[2]}`,
        "H-14 file: entry dropped",
      );
      assertEquals(state.index, 2, "H-14 index remapped");
    },
  );
}

// H-10 / H-11
async function testExtensionPages(): Promise<void> {
  const { AddonManager } = ChromeUtils.importESModule(
    "resource://gre/modules/AddonManager.sys.mjs",
  ) as {
    AddonManager: {
      installTemporaryAddon(
        f: nsIFile,
      ): Promise<{ uninstall(): Promise<void> }>;
    };
  };
  const directory = await IOUtils.createUniqueDirectory(
    PathUtils.tempDir,
    "floorp-qa-g4-ext-",
  );
  const id = `floorp-qa-g4-${crypto.randomUUID()}@tests.invalid`;
  let addon: { uninstall(): Promise<void> } | undefined;
  try {
    await IOUtils.writeUTF8(
      PathUtils.join(directory, "manifest.json"),
      JSON.stringify({
        manifest_version: 2,
        name: "QA g4",
        version: "1.0",
        browser_specific_settings: { gecko: { id } },
      }),
    );
    await IOUtils.writeUTF8(
      PathUtils.join(directory, "page.html"),
      "<!doctype html><meta charset=utf-8><title>QA g4 extension page</title>ok",
    );
    const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
    file.initWithPath(directory);
    addon = await AddonManager.installTemporaryAddon(file);
    const policy = (globalThis as unknown as {
      WebExtensionPolicy: {
        getByID(id: string): { mozExtensionHostname: string } | null;
      };
    }).WebExtensionPolicy.getByID(id);
    assert(policy, "extension policy");
    const extUrl = `moz-extension://${policy.mozExtensionHostname}/page.html`;
    const goneUrl = `moz-extension://${crypto.randomUUID()}/page.html`;
    await restoreCrafted(
      tabsFile([{
        isFocused: true,
        tabs: [tab(extUrl, { isSelected: true }), tab(goneUrl)],
      }]),
      async (win, result) => {
        assert(
          result.success,
          `H-11 restore with missing extension succeeds ${
            JSON.stringify(result)
          }`,
        );
        const t = findTab(win, extUrl);
        assert(t, "H-10 extension tab restored");
        assert(findTab(win, goneUrl), "H-11 missing-extension tab created");
        assertEquals(gb(win).selectedTab, t, "extension tab selected");
        const browser = gb(win).getBrowserForTab(t);
        await waitFor(
          () => browser.contentTitle === "QA g4 extension page",
          "H-10 extension page loads",
        );
        const p = principalOf(tabState(t).entries?.[0]);
        await note("H-10 principal", {
          system: p?.isSystemPrincipal,
          content: p?.isContentPrincipal,
        });
      },
    );
  } finally {
    await addon?.uninstall();
    await IOUtils.remove(directory, { recursive: true });
  }
}

// H-16: workspaces enabled, every tab of a workspaces file rejected.
async function testAllUnsafeWorkspacesFile(): Promise<void> {
  await withCleanup(async (track) => {
    await withWindows(false, false, async (open) => {
      const win = (await open()) as QaWindow;
      const backup = win.workspacesBackupFuncs;
      assert(backup, "backup API");
      const summary = await backup.backupNow();
      track(summary.fileName);
      const file = await readBackup(summary.fileName);
      assertEquals(file.mode, "workspaces", "captured in workspaces mode");
      for (const w of file.windows) {
        for (const t of w.tabs) {
          t.url = "file:///etc/passwd";
          t.state = { entries: [{ url: "about:config" }], index: 1 };
        }
      }
      file.capturedAt = Date.now() - 30_000;
      const crafted = await writeBackup(file);
      track(crafted);
      const allTabs = browserWindows().flatMap((w) => gb(w).tabs);
      const dataBefore = Services.prefs.getStringPref(
        "floorp.workspaces.v4.store",
        "",
      );
      const result = await backup.restoreBackup(crafted);
      await settle();
      assert(!result.success, "H-16 restore refused");
      assertEquals(result.error, "empty-backup", "H-16 empty-backup");
      for (const t of allTabs) assert(t.isConnected, "H-16 nothing closed");
      assertEquals(
        Services.prefs.getStringPref("floorp.workspaces.v4.store", ""),
        dataBefore,
        "H-16 workspace store unchanged",
      );
    }, true);
  });
}

// H-21: an SSB (PWA) window is a navigator:browser window too.
async function testSsbWindow(): Promise<void> {
  const url = `${PREFIX}/ssb`;
  await withCleanup(async (track) => {
    await withWindows(false, false, async (open) => {
      const win = (await open()) as QaWindow;
      const backup = win.workspacesBackupFuncs;
      assert(backup, "backup API");
      const { BrowserWindowTracker } = ChromeUtils.importESModule(
        "resource:///modules/BrowserWindowTracker.sys.mjs",
      ) as {
        BrowserWindowTracker: {
          promiseOpenWindow(o: Record<string, unknown>): Promise<QaWindow>;
        };
      };
      const extra = Cc["@mozilla.org/hash-property-bag;1"].createInstance(
        Ci.nsIWritablePropertyBag2,
      );
      extra.setPropertyAsAString("ssbid", "qa-g4-ssb");
      extra.setPropertyAsAString("taskbartab", "qa-g4-ssb");
      const arg = Cc["@mozilla.org/supports-string;1"].createInstance(
        Ci.nsISupportsString,
      );
      arg.data = url;
      const args = Cc["@mozilla.org/array;1"].createInstance(
        Ci.nsIMutableArray,
      );
      args.appendElement(arg);
      args.appendElement(extra);
      const ssb = await BrowserWindowTracker.promiseOpenWindow({
        args,
        all: false,
      });
      try {
        await waitFor(
          () => !!findTab(ssb, url),
          "SSB window shows its start URL",
        );
        assertEquals(
          ssb.document.documentElement.getAttribute("taskbartab"),
          "qa-g4-ssb",
          "H-21 fixture is a taskbar tab window",
        );
        win.focus();
        await waitFor(
          () => Services.wm.getMostRecentWindow("navigator:browser") === win,
          "H-21 focus the normal window before capture",
        );
        const summary = await backup.backupNow();
        track(summary.fileName);
        const file = await readBackup(summary.fileName);
        const captured = file.windows.some((w) =>
          w.tabs.some((t) => t.url === url)
        );
        await note("H-21 ssb captured", {
          captured,
          ssbAttr: ssb.document.documentElement.getAttribute("taskbartab"),
        });
        // Tabs-mode captures non-private browser windows. Each unfocused
        // window restores separately, without replacing the original tabs.
        assertEquals(file.mode, "tabs", "H-21 additive tabs mode");
        const records = file.windows.flatMap((w) =>
          w.tabs.filter((t) => t.url === url).map(() => w)
        );
        assertEquals(records.length, 1, "H-21 capture the SSB URL once");
        assert(!records[0].isFocused, "H-21 SSB is not the restore target");
        const original = findTab(ssb, url);
        assert(original, "H-21 original SSB tab still present");
        const priorWindows = browserWindows();
        const before = [...gb(win).tabs];
        const result = await backup.restoreBackup(summary.fileName);
        await settle();
        assert(
          result.success,
          `H-21 restore succeeds ${JSON.stringify(result)}`,
        );
        const matches = browserWindows().flatMap((owner) =>
          gb(owner).tabs.filter((t) => tabUrls(owner, t).includes(url))
            .map((tab) => ({ owner, tab }))
        );
        assertEquals(matches.length, 2, "H-21 original plus exactly one copy");
        assert(
          matches.some(({ owner, tab }) => owner === ssb && tab === original),
          "H-21 original SSB tab survives",
        );
        const copy = matches.find(({ owner }) => !priorWindows.includes(owner));
        assert(copy, "H-21 restore into a new window, never the caller");
        assert(
          !copy.owner.document.documentElement.getAttribute("taskbartab"),
          "H-21 restored window is a normal browser window",
        );
        await note("H-21 restored", {
          intoCurrentWindow: newTabs(win, before).some((t) =>
            tabUrls(win, t).includes(url)
          ),
          windows: browserWindows().length,
        });
      } finally {
        if (!ssb.closed) ssb.close();
      }
    }, false);
  });
}

type LayoutTab = XULElement & {
  group?: { tabs: XULElement[]; label: string; collapsed: boolean };
  splitview?: { tabs: XULElement[] };
};

function assertLayout(tabs: LayoutTab[], stage: string): void {
  const [one, two, left, right] = tabs;
  const group = one.group;
  const split = left.splitview;
  assert(group && group === two.group, stage + " H-23 same tab group");
  assertEquals(group.label, "QA g4", stage + " H-23 original label");
  assert(
    group.tabs.length === 2 && group.tabs[0] === one && group.tabs[1] === two,
    stage + " H-23 exact ordered members",
  );
  assert(!left.group && !right.group, stage + " H-23 split outside group");
  assert(split && split === right.splitview, stage + " H-22 same split");
  assert(
    split.tabs.length === 2 && split.tabs[0] === left &&
      split.tabs[1] === right,
    stage + " H-22 exact left and right panes",
  );
  assert(!one.splitview && !two.splitview, stage + " H-22 group outside split");
}

// H-22 / H-23: split view and tab groups survive a round trip.
async function testSplitViewAndGroups(page: string): Promise<void> {
  const urls = [0, 1, 2, 3].map((i) => `${page}?grp=${i}`);
  await withCleanup(async (track) => {
    await withWindows(false, false, async (open) => {
      const win = (await open()) as QaWindow;
      const backup = win.workspacesBackupFuncs;
      assert(backup, "backup API");
      const g = gb(win);
      const created = urls.map((u) =>
        g.addTab(u, {
          triggeringPrincipal: Services.scriptSecurityManager
            .getSystemPrincipal(),
          inBackground: true,
        })
      );
      await waitFor(
        () =>
          created.every((tab, i) => {
            const browser = g.getBrowserForTab(tab);
            return browser.currentURI.spec === urls[i] &&
              browser.contentTitle === "first";
          }),
        "all four source tabs finish loading before grouping",
      );
      assert(typeof g.addTabGroup === "function", "tab groups supported");
      g.addTabGroup(created.slice(0, 2), { label: "QA g4" });
      let split = false;
      if (typeof g.addTabSplitView === "function") {
        g.addTabSplitView(created.slice(2, 4));
        split = true;
      }
      await settle();
      assertLayout(created, "source");
      const sourceInSplit = created.filter((t) =>
        !!(t as unknown as { splitview?: unknown }).splitview
      ).length;
      const summary = await backup.backupNow();
      track(summary.fileName);
      const before = [...g.tabs];
      const result = await backup.restoreBackup(summary.fileName);
      await settle();
      assert(
        result.success,
        `H-22/H-23 restore succeeds ${JSON.stringify(result)}`,
      );
      await waitFor(
        () =>
          urls.every((url) =>
            newTabs(win, before).some((tab) =>
              tabUrls(win, tab).includes(url)
            )
          ),
        "all four group and split URLs restored",
      );
      const added = newTabs(win, before);
      await note("H-22/H-23", {
        splitApi: split,
        sourceInSplit,
        restoredInGroup: added.filter((t) =>
          !!(t as unknown as { group?: unknown }).group
        ).length,
        restoredInSplit: added.filter((t) =>
          !!(t as unknown as { splitview?: unknown }).splitview
        ).length,
      });
      const restored = urls.map((url) => {
        const matches = added.filter((t) => tabUrls(win, t).includes(url));
        assertEquals(matches.length, 1, `H-22/H-23 one copy of ${url}`);
        return matches[0] as LayoutTab;
      });
      assertEquals(new Set(restored).size, 4, "H-22/H-23 four distinct tabs");
      assertLayout(restored, "restored");
      const group = restored[0].group;
      assert(group, "H-23 restored group");
      g.selectedTab = restored[2];
      group.collapsed = true;
      await waitFor(() => group.collapsed, "H-23 group collapses");
      assertLayout(restored, "collapsed");
      group.collapsed = false;
      await waitFor(() => !group.collapsed, "H-23 group expands");
      assertLayout(restored, "expanded");
    }, false);
  });
}

export async function runAllTests(): Promise<void> {
  await runTests("workspacesBackupQaG4TabContent.test.ts", [
    {
      name: "H-01/02/05 history, pinned order and selection",
      fn: testHistoryPinsSelection,
    },
    { name: "H-03/04 containers including a deleted one", fn: testContainers },
    {
      name: "H-06/07/20 pending tabs keep title and data: icon",
      fn: testLazyTitlesIcons,
    },
    { name: "H-08/18/19 tabs without state", fn: testStatelessTabs },
    { name: "A-13 reader view tabs", fn: testReaderTabs },
    {
      name: "H-09/15 internal page and tampered principals",
      fn: testPrincipals,
    },
    { name: "H-12/13/14 unsafe URLs skipped", fn: testUnsafeUrls },
    { name: "H-10/11 extension pages", fn: testExtensionPages },
    {
      name: "H-16 all-unsafe workspaces file refused",
      fn: testAllUnsafeWorkspacesFile,
    },
    { name: "H-21 SSB window round trip", fn: testSsbWindow },
    {
      name: "H-22/23 split view and tab groups round trip",
      fn: () => withLocalHistoryPages(testSplitViewAndGroups),
    },
    {
      name: "H-24 manual backup immediately after navigation",
      fn: testRecentNavigation,
    },
    {
      name: "H-25 cancelled history flush aborts the backup",
      fn: testCancelledHistoryFlush,
    },
    {
      name: "H-26 eager container history has no placeholder load",
      fn: testContainerHistoryPlaceholder,
    },
    {
      name: "closing the flush owner releases other windows",
      fn: () => withLocalHistoryPages(testFlushOwnerClosed),
    },
    {
      name: "H-27 hung flush aborts and releases the next backup",
      fn: () => testInterruptedCapture(true),
    },
    {
      name: "H-28 navigation during a second flush aborts stale capture",
      fn: () => testInterruptedCapture(false),
    },
    {
      name: "H-29 Back during capture preserves Forward on retry",
      fn: () => testInterruptedCapture(false, true),
    },
    {
      name: "H-30 Back during the safety copy prevents replacement",
      fn: () => testInterruptedCapture(false, true, true),
    },
    {
      name: "H-31 opening a tab during a flush invalidates the snapshot",
      fn: () => testInterruptedCapture(false, false, false, "open"),
    },
    {
      name: "H-34 private identity change aborts manual capture",
      fn: () => testInterruptedCapture(false, false, false, "identity"),
    },
    {
      name:
        "H-35 private identity change aborts a safety copy before replacement",
      fn: () => testInterruptedCapture(false, false, true, "identity"),
    },
    {
      name: "H-36 window close aborts in-flight capture",
      fn: () => testInterruptedCapture(false, false, false, "close"),
    },
    {
      name: "H-37 pending tab activation aborts in-flight capture",
      fn: () => testInterruptedCapture(false, false, false, "activate"),
    },
    {
      name: "H-38 restore starting in another window blocks publication",
      fn: () => testInterruptedCapture(false, false, false, "restore"),
    },
    {
      name: "H-32 archive history has no placeholder navigation",
      fn: testArchiveHistory,
    },
    {
      name: "H-33 packaged Runtime tab schema validates disabled capabilities",
      fn: testRuntimeTabSchema,
    },
  ]);
}
