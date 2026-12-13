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
import { workspaceDataReady } from "./data/data.ts";
import { WorkspacesTabContextMenu } from "./tabContextMenu.tsx";
import { migrateWorkspacesData } from "./data/migrate/migration.ts";
import { onCleanup } from "solid-js";
import { startWorkspacesAfterRestore } from "./utils/workspace-startup.ts";
import type { WorkspaceStartupWindow } from "./utils/type.ts";
import { WORKSPACES_INIT_OBSERVER_TOPIC } from "./utils/workspaces-static-names.ts";
import { WorkspacesLinkContextMenu } from "./link-context-menu.tsx";
import { WorkspacesSyncController } from "./workspacesSync.ts";

@noraComponent(import.meta.hot)
export default class Workspaces extends NoraComponentBase {
  static windowWorkspacesMap: WeakMap<Window, WorkspacesService> =
    new WeakMap();

  static getCtx(targetWindow?: Window): WorkspacesService | null {
    const requestedWindow = targetWindow ??
      (typeof window !== "undefined" ? window : null);
    if (!requestedWindow || !enabled()) {
      return null;
    }
    return this.windowWorkspacesMap.get(requestedWindow) || null;
  }

  init(): void {
    void startWorkspacesAfterRestore(
      globalThis as unknown as WorkspaceStartupWindow,
      () => enabled() && workspaceDataReady() && workspaceConfigReady(),
      migrateWorkspacesData,
      () => {
        const iconCtx = new WorkspaceIcons();
        const dataManagerCtx = new WorkspacesDataManager();
        const tabCtx = new WorkspacesTabManager(iconCtx, dataManagerCtx);
        const ctx = new WorkspacesService(tabCtx, iconCtx, dataManagerCtx);
        Workspaces.windowWorkspacesMap.set(window, ctx);
        onCleanup(() => {
          if (Workspaces.windowWorkspacesMap.get(window) === ctx) {
            Workspaces.windowWorkspacesMap.delete(window);
          }
        });
        ctx.syncController = new WorkspacesSyncController(ctx);

        const observer = {
          observe: (_subject: unknown, topic: string) => {
            if (topic !== WORKSPACES_INIT_OBSERVER_TOPIC) {
              return;
            }
            try {
              ctx.resetWorkspaces();
            } catch (error) {
              console.error("Workspaces: failed to reset workspaces", error);
            }
          },
        };

        Services.obs.addObserver(observer, WORKSPACES_INIT_OBSERVER_TOPIC);

        onCleanup(() => {
          try {
            Services.obs.removeObserver(
              observer,
              WORKSPACES_INIT_OBSERVER_TOPIC,
            );
          } catch (error) {
            console.debug(
              "Workspaces: failed to remove initialization observer",
              error,
            );
          }
        });

        new WorkspaceManageModal(ctx, iconCtx);
        new WorkspacesToolbarButton(ctx);
        new WorkspacesPopupContextMenu(ctx);
        new WorkspacesTabContextMenu(ctx);
        new WorkspacesLinkContextMenu(ctx);
      },
    ).catch(() => {
      console.error("[Workspaces] Startup failed, preserving the session");
    });
  }
}
