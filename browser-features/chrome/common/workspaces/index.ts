/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */
import {
  noraComponent,
  NoraComponentBase,
} from "#features-chrome/utils/base.ts";
import { WorkspacesTabManager } from "./workspacesTabManager.tsx";
import { WorkspaceIcons } from "./utils/workspace-icons.ts";
import { WorkspacesService } from "./workspacesService.ts";
import { WorkspacesToolbarButton } from "./toolbar/toolbar-element.tsx";
import { WorkspacesPopupContextMenu } from "./contextMenu/popupSet.tsx";
import { WorkspacesDataManager } from "./workspacesDataManagerBase.tsx";
import { enabled, workspaceConfigReady } from "./data/config.ts";
import { workspaceDataReady, workspacesDataStore } from "./data/data.ts";
import { WorkspacesTabContextMenu } from "./tabContextMenu.tsx";
import { migrateWorkspacesData } from "./data/migrate/migration.ts";
import { createRoot, onCleanup } from "solid-js";
import { startWorkspacesAfterRestore } from "./utils/workspace-startup.ts";
import type { WorkspaceStartupWindow } from "./utils/type.ts";
import {
  WORKSPACE_DATA_PREF_NAME,
  WORKSPACED_CONFIG_PREF_NAME,
  WORKSPACES_INIT_OBSERVER_TOPIC,
} from "./utils/workspaces-static-names.ts";
import { WorkspacesLinkContextMenu } from "./link-context-menu.tsx";
import { WorkspacesSyncController } from "./workspacesSync.ts";
import { logWorkspace } from "./utils/workspace-log.ts";
import { ordinaryWorkspaceWindow } from "./data/window-scope.ts";
import {
  WorkspacesBackupController,
  type WorkspacesBackupFuncs,
} from "./utils/workspaces-backup-controller.ts";
import {
  canInitializeWorkspace,
  waitForWorkspaceWindow,
} from "./window-ready.ts";

@noraComponent(import.meta.hot)
export default class Workspaces extends NoraComponentBase {
  static windowWorkspacesMap: WeakMap<Window, WorkspacesService> =
    new WeakMap();

  static getCtx(targetWindow?: Window): WorkspacesService | null {
    const requestedWindow = targetWindow ??
      (typeof window !== "undefined" ? window : null);
    if (
      !requestedWindow || !enabled() ||
      !ordinaryWorkspaceWindow(requestedWindow)
    ) {
      return null;
    }
    return this.windowWorkspacesMap.get(requestedWindow) || null;
  }

  init(): void {
    if (!ordinaryWorkspaceWindow(window)) return;

    // Backup must keep working while workspaces are disabled. Publish the
    // window API before the feature gate; the controller delegates to the
    // real service after startup and otherwise owns a detached backup host.
    const backupController = new WorkspacesBackupController(() =>
      Workspaces.windowWorkspacesMap.get(window) ?? null
    );
    const backupFuncsHost = globalThis as typeof globalThis & {
      workspacesBackupFuncs?: WorkspacesBackupFuncs;
    };
    backupFuncsHost.workspacesBackupFuncs = {
      backupNow: () => backupController.backupNow(),
      listBackups: () => backupController.listBackups(),
      restoreBackup: (fileName: string) =>
        backupController.restoreBackup(fileName),
      deleteBackup: (fileName: string) =>
        backupController.deleteBackup(fileName),
      deleteAllBackups: () => backupController.deleteAllBackups(),
      isRestoreInFlight: () => backupController.isRestoreInFlight(),
    };
    onCleanup(() => backupController.dispose());

    if (!enabled()) {
      backupController.ensureStarted();
      return;
    }

    type SessionModule =
      typeof import("#modules/modules/feature-host/WorkspaceTabSession.sys.mts");
    let session:
      | Awaited<ReturnType<SessionModule["admitWorkspaceTabs"]>>
      | undefined;
    const startup = new AbortController();
    onCleanup(() => startup.abort());

    void (async () => {
      // SessionStore readiness is shared, but chrome ownership belongs to
      // this window. Confirm its document, popup set, tab container and
      // selection before even opening a legacy migration input.
      const ready = await waitForWorkspaceWindow(
        window,
        Services.obs,
        startup.signal,
      );
      if (!canInitializeWorkspace(ready, window, startup.signal)) {
        if (!ready && !startup.signal.aborted && !window.closed) {
          logWorkspace(
            "error",
            "[Workspaces] Window startup finished without required browser chrome",
          );
        }
        return;
      }

      await startWorkspacesAfterRestore(
        globalThis as unknown as WorkspaceStartupWindow,
        () =>
          enabled() && workspaceDataReady() && workspaceConfigReady() &&
          (!session || session.current),
        async (canStart, signal) => {
          // Importing PF11 publishes data and can remove the source file.
          // A managed startup must own a live session before even opening it.
          if (
            Services.prefs.getBoolPref("nora.dev.workspace_tab_session", false)
          ) {
            const mode = Services.prefs.getStringPref("nora.startup.mode", "");
            if (mode === "dev" || mode === "test") {
              const broker = ChromeUtils.importESModule(
                "resource://noraneko/modules/feature-host/WorkspaceTabSession.sys.mjs",
              ) as SessionModule;
              session = await broker.admitWorkspaceTabs(window, signal);
            }
          }
          // The same check runs again at commit. The startup signal releases
          // an acquired session on interruption or failure to activate.
          if (canStart()) {
            await migrateWorkspacesData(canStart, () => {
              const size = workspacesDataStore.data.size;
              return typeof size === "number" && size > 0;
            });
          }
        },
        () => {
          const iconCtx = new WorkspaceIcons();
          const dataManagerCtx = new WorkspacesDataManager();
          const tabCtx = new WorkspacesTabManager(
            iconCtx,
            dataManagerCtx,
            session,
          );
          const ctx = new WorkspacesService(
            tabCtx,
            iconCtx,
            dataManagerCtx,
            session?.reserveArchiveRestore,
          );
          if (session) {
            // A pref observer may run before the store has applied new bytes.
            // Check after this notification has reached both stores.
            const changed = () =>
              queueMicrotask(() => {
                if (!workspaceDataReady() || !workspaceConfigReady()) {
                  session?.close();
                }
              });
            for (
              const key of [
                WORKSPACE_DATA_PREF_NAME,
                WORKSPACED_CONFIG_PREF_NAME,
              ]
            ) {
              tabCtx.bindTabListener(
                () => Services.prefs.addObserver(key, changed),
                () => Services.prefs.removeObserver(key, changed),
              );
            }
          }
          Workspaces.windowWorkspacesMap.set(window, ctx);
          onCleanup(() => {
            if (Workspaces.windowWorkspacesMap.get(window) === ctx) {
              Workspaces.windowWorkspacesMap.delete(window);
            }
          });
          // A Hub request that arrived before migration finished may have
          // started a detached backup service; hand over to the real one now
          // so two schedulers and observers do not run in this window.
          backupController.ensureStarted();
          ctx.syncController = new WorkspacesSyncController(
            ctx,
            session?.signal,
          );

          const observer = {
            observe: (_subject: unknown, topic: string) => {
              if (topic !== WORKSPACES_INIT_OBSERVER_TOPIC) {
                return;
              }
              try {
                ctx.resetWorkspaces();
              } catch {
                logWorkspace("error", "Workspaces: failed to reset workspaces");
              }
            },
          };

          tabCtx.bindTabListener(
            () =>
              Services.obs.addObserver(
                observer,
                WORKSPACES_INIT_OBSERVER_TOPIC,
              ),
            () => {
              try {
                Services.obs.removeObserver(
                  observer,
                  WORKSPACES_INIT_OBSERVER_TOPIC,
                );
              } catch {
                logWorkspace(
                  "debug",
                  "Workspaces: failed to remove initialization observer",
                );
              }
            },
          );

          // A local stop retires the tab session without unloading the window.
          // Give these menus, observers and locale effects the same lifetime.
          createRoot((dispose) => {
            try {
              new WorkspacesToolbarButton(ctx);
              new WorkspacesPopupContextMenu(ctx);
              new WorkspacesTabContextMenu(ctx);
              new WorkspacesLinkContextMenu(ctx);
            } finally {
              // Native registration can itself trigger retirement.
              tabCtx.onTabSessionEnd(dispose);
            }
          });
        },
      );
    })().catch(() => {
      if (!startup.signal.aborted && !window.closed) {
        logWorkspace(
          "error",
          "[Workspaces] Startup failed, preserving the session",
        );
      }
    });
  }
}
