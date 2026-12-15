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
import { WorkspaceManageModal } from "./workspace-modal.tsx";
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
    type SessionModule =
      typeof import("#modules/modules/feature-host/WorkspaceTabSession.sys.mts");
    let session:
      | Awaited<ReturnType<SessionModule["admitWorkspaceTabs"]>>
      | undefined;
    void startWorkspacesAfterRestore(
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
            const key of [WORKSPACE_DATA_PREF_NAME, WORKSPACED_CONFIG_PREF_NAME]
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
        ctx.syncController = new WorkspacesSyncController(ctx, session?.signal);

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
            Services.obs.addObserver(observer, WORKSPACES_INIT_OBSERVER_TOPIC),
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

        new WorkspaceManageModal(ctx, iconCtx);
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
    ).catch(() => {
      logWorkspace(
        "error",
        "[Workspaces] Startup failed, preserving the session",
      );
    });
  }
}
