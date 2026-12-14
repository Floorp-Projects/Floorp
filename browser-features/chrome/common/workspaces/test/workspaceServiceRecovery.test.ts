// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";
import { workspaceConfigReady } from "../data/config.ts";
import {
  selectedWorkspaceID,
  setSelectedWorkspaceID,
  workspaceDataReady,
  workspacesDataStore,
} from "../data/data.ts";
import { WorkspacesArchiveService } from "../utils/workspaces-archive-service.ts";
import {
  WORKSPACE_DATA_PREF_NAME,
  WORKSPACED_CONFIG_PREF_NAME,
} from "../utils/workspaces-static-names.ts";
import { WorkspacesDataManager } from "../workspacesDataManagerBase.tsx";
import { waitFor, withWindows } from "./workspace-last-tab-test-utils.ts";
import { WorkspacesService } from "../workspacesService.ts";

async function protectWorkspace(key: string) {
  const prefs = Services.prefs;
  const originalData = prefs.getStringPref(WORKSPACE_DATA_PREF_NAME);
  const originalConfig = prefs.getStringPref(WORKSPACED_CONFIG_PREF_NAME);
  const originalSelection = selectedWorkspaceID();
  const manager = new WorkspacesDataManager();
  const effects: string[] = [];
  try {
    const id = manager.createWorkspace("Archive fixture");
    if (workspacesDataStore.data.size === 1) {
      manager.setDefaultWorkspace(manager.createWorkspace("Fallback"));
    }
    assert(manager.isWorkspaceID(id), "a real workspace exists before failure");
    const data = prefs.getStringPref(WORKSPACE_DATA_PREF_NAME);
    const snapshot = {
      capturedAt: 1,
      workspace: {
        workspaceId: id,
        name: "Archive fixture",
        userContextId: 0,
        icon: null,
      },
      tabs: [],
    };
    // Use real preference observers and the service methods without registering
    // a second set of window listeners or touching real tabs, Sync or files.
    let interrupt = "";
    const record = (step: string) => {
      effects.push(step);
      if (interrupt === step) prefs.setStringPref(key, "{");
    };
    const service = Object.assign(Object.create(WorkspacesService.prototype), {
      archiveLifetime: new AbortController(),
      dataManagerCtx: manager,
      tabManagerCtx: {
        ownsTabVisibility: () => true,
        canLeaveForDeletion: () => true,
        removeTabByWorkspaceId: () => {
          record("close");
          return true;
        },
      },
      syncController: {
        deleteWorkspace: () => Promise.resolve(record("sync")),
      },
      // Interrupt raw collection before either the guard or export projection.
      collectWorkspaceSnapshot: () => {
        record("capture");
        return Promise.resolve(snapshot);
      },
      archiveService: {
        saveSnapshot: () => {
          record("save");
          return Promise.resolve("archive");
        },
        loadSnapshot: () => {
          record("load");
          return Promise.resolve(snapshot);
        },
        removeSnapshot: (_id: string, canRemove: () => boolean) => {
          record("remove");
          return Promise.resolve(canRemove());
        },
      },
      restoreTabsFromSnapshot: () => {
        record("restore");
        return Promise.resolve([]);
      },
      changeWorkspace: () => record("select"),
    }) as WorkspacesService;

    for (interrupt of ["entry", "sync", "capture", "save", "load", "restore"]) {
      effects.length = 0;
      assert(workspaceDataReady() && workspaceConfigReady(), "valid control");
      if (interrupt === "entry") {
        prefs.setStringPref(key, "{");
        service.deleteWorkspace(id);
        assertEquals(await service.archiveWorkspace(id), null, "no archive");
        assertEquals(
          await service.restoreArchivedWorkspace("archive"),
          null,
          "no restore",
        );
        assertEquals(effects.length, 0, "no stale command starts");
      } else if (interrupt === "sync") {
        service.deleteWorkspace(id);
        assertEquals(
          effects.join(),
          "sync",
          "reentrant changes prevent tab closure",
        );
      } else if (interrupt === "capture" || interrupt === "save") {
        assertEquals(
          await service.archiveWorkspace(id),
          null,
          "archive interrupted",
        );
        assertEquals(
          effects.join(),
          interrupt === "capture" ? "capture" : "capture,save",
          "no tab or Sync removal",
        );
      } else {
        assertEquals(
          await service.restoreArchivedWorkspace("archive"),
          null,
          "restore interrupted",
        );
        assertEquals(
          effects.join(),
          interrupt === "load" ? "load" : "load,restore",
          "archive retained",
        );
      }
      assert(manager.isWorkspaceID(id), "the original workspace remains");
      assertEquals(prefs.getStringPref(key), "{", "unreadable bytes remain");
      prefs.setStringPref(WORKSPACE_DATA_PREF_NAME, data);
      prefs.setStringPref(WORKSPACED_CONFIG_PREF_NAME, originalConfig);
    }

    interrupt = "";
    effects.length = 0;
    assertEquals(
      await service.archiveWorkspace(id),
      "archive",
      "archive after repair",
    );
    assert(!manager.isWorkspaceID(id), "healthy archive removes the workspace");
    assert(
      await service.restoreArchivedWorkspace("archive"),
      "restore after repair",
    );
    assertEquals(
      effects.join(),
      "capture,save,sync,close,load,restore,remove,select",
      "healthy path",
    );
  } finally {
    prefs.setStringPref(WORKSPACE_DATA_PREF_NAME, originalData);
    prefs.setStringPref(WORKSPACED_CONFIG_PREF_NAME, originalConfig);
    setSelectedWorkspaceID(originalSelection);
  }
}

async function preserveArchiveAcrossFileCheck() {
  const key = WORKSPACE_DATA_PREF_NAME;
  const original = Services.prefs.getStringPref(key);
  const archive = new WorkspacesArchiveService();
  const id = await archive.saveSnapshot({
    capturedAt: 1,
    workspace: {
      workspaceId: workspacesDataStore.defaultID,
      name: "File check",
      userContextId: 0,
    },
    tabs: [],
  });
  try {
    assert(workspaceDataReady(), "readable before archive file lookup");
    const pending = archive.removeSnapshot(id, workspaceDataReady);
    Services.prefs.setStringPref(key, "{");
    assertEquals(await pending, false, "file removal cancelled after lookup");
    assert(await archive.loadSnapshot(id), "the archive can still be read");
    await archive.removeSnapshot(id);
    assertEquals(
      await archive.loadSnapshot(id),
      null,
      "explicit deletion still works",
    );
  } finally {
    Services.prefs.setStringPref(key, original);
    await archive.removeSnapshot(id);
  }
}

async function retiredWindowCommands() {
  await withWindows(false, false, async (open) => {
    const win = await open();
    const commands = win.workspacesFuncs as unknown as Pick<
      WorkspacesService,
      | "resetWorkspaces"
      | "createNoNameWorkspace"
      | "getSelectedWorkspaceID"
      | "isWorkspaceID"
    >;
    const original = win.gBrowser.selectedTab;
    const previous = commands.getSelectedWorkspaceID();
    const reset = commands.resetWorkspaces();
    assert(
      reset !== previous && commands.isWorkspaceID(reset) &&
        commands.getSelectedWorkspaceID() === reset &&
        original.isConnected &&
        original.getAttribute("floorpWorkspaceId") === reset,
      "explicit live reset recreates a usable workspace and retains the original tab",
    );
    const created = commands.createNoNameWorkspace();
    assert(
      created !== reset && commands.isWorkspaceID(created),
      "live creation works",
    );
    win.close();
    await waitFor(() => win.closed, "old window closed");
    const prefs = Services.prefs;
    const saved = prefs.getStringPref(WORKSPACE_DATA_PREF_NAME);
    for (
      const op of [commands.resetWorkspaces, commands.createNoNameWorkspace]
    ) {
      let rejected = false;
      try {
        op();
      } catch (error) {
        rejected = (error as Error).message === "Workspaces unavailable";
      }
      assert(rejected, "closed window can no longer change workspace data");
      assert(
        prefs.getStringPref(WORKSPACE_DATA_PREF_NAME) === saved,
        "stored bytes unchanged",
      );
    }
  });
}

export async function runAllTests(): Promise<void> {
  await runTests("workspaceServiceRecovery.test.ts", [
    {
      name: "preserve tabs and archives after data corruption",
      fn: () => protectWorkspace(WORKSPACE_DATA_PREF_NAME),
    },
    {
      name: "preserve tabs and archives after config corruption",
      fn: () => protectWorkspace(WORKSPACED_CONFIG_PREF_NAME),
    },
    {
      name: "explicit reset and stale window commands",
      fn: retiredWindowCommands,
    },
    {
      name: "recheck readiness after file lookup",
      fn: preserveArchiveAcrossFileCheck,
    },
  ]);
}
