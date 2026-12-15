/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */
import { logWorkspace } from "./utils/workspace-log.ts";
import { batch, onCleanup } from "solid-js";
import { workspaceConfigReady } from "./data/config";
import {
  selectedWorkspaceID,
  setWorkspacesDataStore,
  workspaceDataReady,
  workspacesDataStore,
} from "./data/data";
import type {
  TWorkspace,
  TWorkspaceID,
  TWorkspacesStoreData,
} from "./utils/type";
import type {
  WorkspacesDataManager,
  WorkspacesDataManagerBase,
} from "./workspacesDataManagerBase";
import type { WorkspacesTabManager } from "./workspacesTabManager";
import type { WorkspaceIcons } from "./utils/workspace-icons";
import {
  applyWorkspaceModalResult,
  WorkspaceManageModal,
} from "./workspace-modal";
import i18next from "i18next";
import {
  archiveGuard,
  canRestoreSnapshot,
  createWorkspaceSnapshot,
  ensureSessionStore,
  restoredTabMatches,
  workspaceSnapshotForExport,
  workspaceTabs,
} from "./utils/workspace-snapshot";
import { WorkspacesArchiveService } from "./utils/workspaces-archive-service";
import type { TWorkspaceSnapshot, TWorkspaceSnapshotTab } from "./utils/type";
import type {
  WorkspaceArchiveOperation,
  WorkspaceArchiveSummary,
} from "./utils/archive-types";
import {
  WORKSPACE_EMPTY_DEFAULT_ID,
  WORKSPACE_ENABLED_PREF_NAME,
  WORKSPACE_LAST_SHOW_ID,
  WORKSPACE_TAB_ATTRIBUTION_ID,
  WORKSPACES_CHANGED_OBSERVER_TOPIC,
} from "./utils/workspaces-static-names";
import { canCreateInitialWorkspace } from "./utils/workspace-startup.ts";
import { ExplicitTabUserContextOperations } from "./utils/explicit-tab-user-context.ts";
import { hasOriginUserContextId } from "./utils/tab-replacement-lifecycle.ts";
import type { WorkspacesSyncController } from "./workspacesSync.ts";

// A failed external read leaves the last good workspace map in memory. Its
// entries alone cannot authorize closing tabs or discarding an archive.
function workspacePreferencesReady(): boolean {
  return workspaceDataReady() && workspaceConfigReady();
}

export class WorkspacesService implements WorkspacesDataManagerBase {
  dataManagerCtx: WorkspacesDataManager;
  tabManagerCtx: WorkspacesTabManager;
  iconCtx: WorkspaceIcons;
  modalCtx: WorkspaceManageModal;
  archiveService: WorkspacesArchiveService;
  syncController?: WorkspacesSyncController;

  private explicitTabUserContextOperations =
    new ExplicitTabUserContextOperations();
  private readonly archiveLifetime = new AbortController();
  private releaseRestoreFocus?: () => void;

  /**
   * Opens one tab without replacing an explicitly selected container with the
   * current workspace's default container. gBrowser.addTab dispatches TabOpen
   * synchronously, so this operation only exists for the duration of openTab.
   */
  withExplicitTabUserContext<T>(
    userContextId: number,
    openTab: () => T,
  ): T {
    return this.explicitTabUserContextOperations.run(userContextId, openTab);
  }

  private cloneWorkspaceMap(source: unknown): Map<TWorkspaceID, TWorkspace> {
    if (source instanceof Map) {
      return new Map(source as Map<TWorkspaceID, TWorkspace>);
    }
    if (source && typeof source === "object") {
      const entries = Object.entries(source as Record<string, TWorkspace>);
      return new Map(
        entries.map(([key, value]) => [key as TWorkspaceID, value]),
      );
    }
    return new Map<TWorkspaceID, TWorkspace>();
  }

  private getWorkspaceCount(): number {
    const data = workspacesDataStore.data;
    if (data instanceof Map) {
      return (data as Map<TWorkspaceID, TWorkspace>).size;
    }
    return 0;
  }

  private findFallbackWorkspaceID(
    excludeId: TWorkspaceID,
  ): TWorkspaceID | null {
    const fromOrder = workspacesDataStore.order.find((id) => id !== excludeId);
    if (fromOrder && this.isWorkspaceID(fromOrder)) {
      return fromOrder;
    }

    for (
      const id of (
        workspacesDataStore.data as unknown as Map<TWorkspaceID, TWorkspace>
      ).keys()
    ) {
      if (id !== excludeId) {
        return id;
      }
    }

    return null;
  }

  constructor(
    tabManagerCtx: WorkspacesTabManager,
    iconCtx: WorkspaceIcons,
    dataManagerCtx: WorkspacesDataManager,
    private readonly reserveArchiveRestore?: (
      id: string,
    ) => (() => void) | null,
  ) {
    tabManagerCtx.onTabSessionEnd(() => this.archiveLifetime.abort());
    this.tabManagerCtx = tabManagerCtx;
    this.iconCtx = iconCtx;
    this.dataManagerCtx = dataManagerCtx;
    this.modalCtx = new WorkspaceManageModal(this, this.iconCtx);
    this.archiveService = new WorkspacesArchiveService();
    if (workspacesDataStore.data.size === 0) {
      const tabs = globalThis.gBrowser.tabs;
      if (
        !canCreateInitialWorkspace(
          workspacesDataStore.defaultID,
          workspacesDataStore.order,
          tabs,
        )
      ) {
        // Existing associations are evidence that this is not first run.
        throw new Error("Missing workspace records for restored tabs");
      }
      const id = this.createWorkspaceRecord(this.defaultWorkspaceName(), () => {
        if (this.archiveLifetime.signal.aborted || globalThis.closed) {
          throw new Error("Workspaces unavailable");
        }
      });
      this.dataManagerCtx.setDefaultWorkspace(id);
      for (const tab of tabs) {
        if (
          tab.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID) ===
            WORKSPACE_EMPTY_DEFAULT_ID
        ) {
          this.tabManagerCtx.setWorkspaceIdToAttribute(tab, id);
        }
      }
    }
    this.tabManagerCtx.initializeWorkspace();

    const funcs = {
      selectHiddenTab: this.tabManagerCtx.selectHiddenTab,
      ownsTabVisibility: this.tabManagerCtx.ownsTabVisibility.bind(
        this.tabManagerCtx,
      ),
      createNoNameWorkspace: this.createNoNameWorkspace.bind(this),
      changeWorkspaceToNext: this.changeWorkspaceToNext.bind(this),
      changeWorkspaceToPrevious: this.changeWorkspaceToPrevious.bind(this),
      captureWorkspaceSnapshot: this.captureWorkspaceSnapshot.bind(this),
      archiveWorkspace: this.archiveWorkspace.bind(this),
      listArchivedWorkspaces: () => this.listArchivedWorkspaces(),
      restoreArchivedWorkspace: this.restoreArchivedWorkspace.bind(this),
      deleteArchivedWorkspace: this.deleteArchivedWorkspace.bind(this),
      resetWorkspaces: this.resetWorkspaces.bind(this),
      getSelectedWorkspaceID: this.getSelectedWorkspaceID.bind(this),
      getCurrentWorkspaceUserContextId: this.getCurrentWorkspaceUserContextId
        .bind(this),
      canOpenWorkspaceTab: this.canOpenWorkspaceTab.bind(this),
      changeWorkspace: this.changeWorkspace.bind(this),
      isWorkspaceID: this.isWorkspaceID.bind(this),
    };

    const chrome = globalThis as unknown as { workspacesFuncs?: typeof funcs };
    chrome.workspacesFuncs = funcs;
    onCleanup(() => {
      if (chrome.workspacesFuncs === funcs) delete chrome.workspacesFuncs;
    });

    // Older runtimes may still support registration. Current Floorp patches
    // tab collection and restoration directly (TabState.sys and tabbrowser).
    try {
      globalThis.SessionStore.persistTabAttribute?.(
        WORKSPACE_TAB_ATTRIBUTION_ID,
      );
      globalThis.SessionStore.persistTabAttribute?.(WORKSPACE_LAST_SHOW_ID);
    } catch {
      logWorkspace(
        "error",
        "[Workspaces] Could not register persisted tab attributes",
      );
    }

    // Workspaces starts after session restore. Register and dispose against
    // the same browser, without leaving asynchronous registrations behind.
    const open = this.handleTabOpen.bind(this);
    const browser = globalThis.gBrowser;
    tabManagerCtx.bindTabListener(
      () => browser.addTabsProgressListener(this.listener),
      () => browser.removeTabsProgressListener(this.listener),
    );
    tabManagerCtx.bindTabListener(
      () => browser.tabContainer.addEventListener("TabOpen", open),
      () => browser.tabContainer.removeEventListener("TabOpen", open),
    );
  }
  setCurrentWorkspaceID(id: TWorkspaceID): void {
    if (!this.workspaceActive()) return;
    this.dataManagerCtx.setCurrentWorkspaceID(id);
    globalThis.dispatchEvent(new Event("floorp-workspace-container-ready"));
  }
  setDefaultWorkspace(id: TWorkspaceID): void {
    if (!this.workspaceActive()) return;
    this.dataManagerCtx.setDefaultWorkspace(id);
  }
  isWorkspaceID(id: string): id is TWorkspaceID {
    return this.dataManagerCtx.isWorkspaceID(id);
  }
  getRawWorkspace(id: TWorkspaceID): TWorkspace | undefined {
    return this.dataManagerCtx.getRawWorkspace(id);
  }
  getSelectedWorkspaceID(): TWorkspaceID {
    return this.dataManagerCtx.getSelectedWorkspaceID();
  }
  getDefaultWorkspaceID(): TWorkspaceID {
    return this.dataManagerCtx.getDefaultWorkspaceID();
  }
  // for override
  getCurrentWorkspaceUserContextId(): number {
    const id = this.getSelectedWorkspaceID();
    return this.getRawWorkspace(id)?.userContextId ?? 0;
  }

  /** Guard only implicit default selection; explicit none/other containers remain valid. */
  canOpenWorkspaceTab(workspaceId = this.getSelectedWorkspaceID()): boolean {
    if (!Services.prefs.getBoolPref(WORKSPACE_ENABLED_PREF_NAME, true)) {
      return true;
    }
    const controller = this.syncController;
    return Boolean(
      controller && !controller.defaultContainerPending(workspaceId),
    );
  }

  // A workspace record is profile-wide, while its archive and tab closure
  // cover just this window. Check membership only, including hidden/lazy tabs.
  // Never inspect another window's history, nor a private window's tabs.
  public hasExclusiveMembership(id: TWorkspaceID): boolean {
    try {
      const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
        "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
      );
      for (const candidate of Services.wm.getEnumerator("navigator:browser")) {
        const win = candidate as unknown as Window & {
          gBrowserInit?: { delayedStartupFinished: boolean };
          gBrowser?: GBrowser;
        };
        if (
          win === window || win.closed ||
          PrivateBrowsingUtils.isWindowPrivate(win)
        ) {
          continue;
        }
        if (!win.gBrowserInit?.delayedStartupFinished) return false;
        const browser = win.gBrowser;
        if (!browser || !browser.tabs.includes(browser.selectedTab)) {
          return false;
        }
        for (const tab of browser.tabs) {
          if (
            tab.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID)?.replace(
              /[{}]/g,
              "",
            ) === id
          ) return false;
        }
      }
      return true;
    } catch {
      // An unavailable window list cannot establish exclusive ownership.
      return false;
    }
  }

  deleteWorkspace(workspaceID: TWorkspaceID): void {
    this.deleteCurrentWorkspace(workspaceID);
  }

  private workspaceActive() {
    return !this.archiveLifetime.signal.aborted &&
      workspacePreferencesReady() &&
      this.tabManagerCtx.ownsTabVisibility();
  }

  public canLeaveForDeletion(id: TWorkspaceID) {
    return this.tabManagerCtx.canLeaveForDeletion(
      id,
      this.findFallbackWorkspaceID(id) ?? undefined,
    );
  }

  private deleteCurrentWorkspace(
    workspaceID: TWorkspaceID,
    archive?: ReturnType<typeof archiveGuard>,
  ): boolean {
    const exclusive = () =>
      this.workspaceActive() && this.isWorkspaceID(workspaceID) &&
      this.getWorkspaceCount() > 1 && this.hasExclusiveMembership(workspaceID);
    const current = () =>
      exclusive() && (!archive || archive.current() && exclusive()) &&
      this.canLeaveForDeletion(workspaceID);
    if (!current()) return false;

    // Sync captures the account epoch before any reentrant callbacks. Its
    // queued tombstones must be cancelled if this synchronous edit fails.
    const pending = new AbortController();
    let committed = false;
    try {
      this.syncController?.deleteWorkspace(workspaceID, pending.signal).catch(
        () => {
          logWorkspace(
            "error",
            "[WorkspacesSync] Could not sync workspace deletion",
          );
        },
      );

      if (!current()) return false;
      const fallbackWorkspaceID = this.findFallbackWorkspaceID(workspaceID);
      const defaultWorkspaceID = this.getDefaultWorkspaceID();
      if (
        defaultWorkspaceID === workspaceID &&
        fallbackWorkspaceID &&
        fallbackWorkspaceID !== workspaceID
      ) {
        this.setDefaultWorkspace(fallbackWorkspaceID);
      }

      // Sync and default changes can invoke preference observers synchronously.
      if (!current()) return false;
      const closed = this.tabManagerCtx.removeTabByWorkspaceId(
        workspaceID,
        fallbackWorkspaceID ?? undefined,
        (tab, index) =>
          (!archive || archive.canClose(tab, index)) && exclusive(),
      );
      if (!closed || !exclusive()) return false;
      setWorkspacesDataStore(
        "order",
        (prev) => prev.filter((v) => v !== workspaceID),
      );
      if (!exclusive()) return false;
      this.dataManagerCtx.deleteWorkspace(workspaceID);
      committed = this.getRawWorkspace(workspaceID) === undefined;
      return committed;
    } finally {
      if (!committed) pending.abort();
    }
  }

  /**
   * Returns new workspace object with default name.
   * @returns The new workspace id.
   */
  public createNoNameWorkspace(): TWorkspaceID {
    return this.createWorkspace(this.defaultWorkspaceName());
  }

  private defaultWorkspaceName(): string {
    const count = this.getWorkspaceCount();
    return i18next.t("workspaces.service.new-workspace", {
      count,
    } as Record<string, unknown>) as string;
  }

  // During first run the tab manager is not active yet. Explicit reset can
  // also start with no valid records, but still has a live window owner.
  private createWorkspaceRecord(
    name: string,
    requireCurrent: () => void,
    restoredFrom?: TWorkspaceSnapshot["workspace"],
  ): TWorkspaceID {
    requireCurrent();
    // Preference observers in sibling windows must never see a workspace
    // without its position or with a temporary default container.
    const id = batch(() => {
      const created = this.dataManagerCtx.createWorkspace(
        name,
        requireCurrent,
        restoredFrom,
      );
      requireCurrent();
      setWorkspacesDataStore("order", (prev) => [...prev, created]);
      return created;
    });
    requireCurrent();
    return id;
  }

  /**
   * @deprecated Use WorkspacesServices.createWorkspace instead.
   */
  createWorkspace(name: string): TWorkspaceID {
    const id = this.createWorkspaceRecord(name, () => {
      if (!this.workspaceActive()) throw new Error("Workspaces unavailable");
    });
    this.changeWorkspace(id);
    return id;
  }

  changeWorkspaceToNext(): void {
    this.changeAdjacentWorkspace(1);
  }

  changeWorkspaceToPrevious(): void {
    this.changeAdjacentWorkspace(-1);
  }

  private changeAdjacentWorkspace(direction: 1 | -1): void {
    if (!this.workspaceActive()) return;
    // The recovery getter can synthesize a selection. A relative command
    // needs an actual starting position in this window's current order.
    const current = selectedWorkspaceID();
    if (!current || !this.getRawWorkspace(current)) return;
    const order = workspacesDataStore.order;
    const index = order.indexOf(current);
    if (index < 0) return;
    this.changeWorkspace(
      order[(index + direction + order.length) % order.length],
    );
  }

  reorderWorkspaceUp(id: TWorkspaceID): void {
    if (!this.workspaceActive()) return;
    setWorkspacesDataStore("order", (prev) => {
      const index = prev.indexOf(id);
      if (index === -1) return prev;
      if (index > 0) {
        [prev[index - 1], prev[index]] = [prev[index], prev[index - 1]];
      }
      return [...prev];
    });
  }

  reorderWorkspaceDown(id: TWorkspaceID): void {
    if (!this.workspaceActive()) return;
    setWorkspacesDataStore("order", (prev) => {
      const index = prev.indexOf(id);
      if (index === -1) return prev;
      if (index < prev.length - 1) {
        [prev[index], prev[index + 1]] = [prev[index + 1], prev[index]];
      }
      return [...prev];
    });
  }

  /**
   * Move workspace to a specific index position.
   * This method allows moving workspaces freely via drag & drop,
   * including the default workspace.
   * @param id The workspace ID to move.
   * @param targetIndex The target index position (0-based).
   */
  reorderWorkspaceTo(id: TWorkspaceID, targetIndex: number): void {
    if (!this.workspaceActive() || !Number.isSafeInteger(targetIndex)) return;
    setWorkspacesDataStore("order", (prev) => {
      const currentIndex = prev.indexOf(id);
      if (
        currentIndex === -1 ||
        targetIndex < 0 ||
        targetIndex >= prev.length
      ) {
        return prev;
      }
      if (currentIndex === targetIndex) {
        return prev;
      }
      const newOrder = [...prev];
      newOrder.splice(currentIndex, 1);
      newOrder.splice(targetIndex, 0, id);
      return newOrder;
    });
  }

  private clearEditConflict?: () => void;
  private editConflictPending = false;

  private async reportEditConflict(
    reason: "VERSION_CONFLICT" | "RESOURCE_CONFLICT" = "VERSION_CONFLICT",
  ) {
    logWorkspace("warn", "Workspaces: edit rejected", reason);
    if (this.editConflictPending) return;
    this.editConflictPending = true;
    try {
      const box = (window as unknown as {
        gNotificationBox?: {
          PRIORITY_WARNING_MEDIUM: number;
          getNotificationWithValue(key: string): Element | null;
          appendNotification(
            key: string,
            options: { label: string; priority: number },
          ): Promise<Element>;
          removeNotification(node: Element, immediate: boolean): void;
        };
      }).gNotificationBox;
      const occupied = reason === "RESOURCE_CONFLICT";
      const key = occupied
        ? "floorp-workspace-editor-occupied"
        : "floorp-workspace-edit-conflict";
      if (
        !box || box.getNotificationWithValue(key) || !this.workspaceActive()
      ) return;
      const signal = this.archiveLifetime.signal;
      let notice: Element | undefined;
      const clear = () => {
        signal.removeEventListener("abort", clear);
        if (this.clearEditConflict === clear) {
          this.clearEditConflict = undefined;
        }
        try {
          if (notice?.isConnected) box.removeNotification(notice, true);
        } catch {
          logWorkspace(
            "warn",
            "Workspaces: edit notification cleanup unavailable",
          );
        }
      };
      this.clearEditConflict?.();
      this.clearEditConflict = clear;
      signal.addEventListener("abort", clear, { once: true });
      try {
        notice = await box.appendNotification(key, {
          label: occupied
            ? i18next.t("workspaces.modal.editor-occupied")
            : i18next.t("workspaces.modal.edit-conflict"),
          priority: box.PRIORITY_WARNING_MEDIUM,
        });
      } finally {
        if (
          !notice || this.clearEditConflict !== clear || !this.workspaceActive()
        ) clear();
      }
    } catch {
      // A closing window may have already destroyed the notification box.
      logWorkspace("warn", "Workspaces: edit notification unavailable");
    } finally {
      this.editConflictPending = false;
    }
  }

  /**
   * Open manage workspace dialog. This function should not be called directly on Preferences page.
   * @param workspaceId If workspaceId is provided, the dialog will select the workspace for editing.
   */
  public async manageWorkspaceFromDialog(id?: TWorkspaceID) {
    if (!this.workspaceActive()) return;
    const targetWorkspaceID = id ?? this.getSelectedWorkspaceID();
    const initial = this.getRawWorkspace(targetWorkspaceID);
    if (!initial) return;
    const { name, userContextId } = initial;
    const result = await this.modalCtx.showWorkspacesModal(
      targetWorkspaceID,
      this.archiveLifetime.signal,
      this.tabManagerCtx.restoreEpoch === undefined
        ? undefined
        : () => void this.reportEditConflict("RESOURCE_CONFLICT"),
    ).catch(() => {
      logWorkspace("error", "Workspaces: could not open the workspace editor");
      return null;
    });
    if (result === null || !this.workspaceActive()) return;
    let conflict = false;
    let didApply = false;
    setWorkspacesDataStore("data", (prev) => {
      const temp = this.cloneWorkspaceMap(prev);
      const latestWorkspace = temp.get(targetWorkspaceID);
      if (!latestWorkspace || !this.workspaceActive()) return prev;
      const newWorkspace = applyWorkspaceModalResult(latestWorkspace, result);
      if (!newWorkspace) return prev;
      // The modal posts the whole name and container even if untouched.
      // An icon has a separate explicit selection / no-change contract.
      if (
        (latestWorkspace.name !== name &&
          latestWorkspace.name !== newWorkspace.name) ||
        (latestWorkspace.userContextId !== userContextId &&
          latestWorkspace.userContextId !== newWorkspace.userContextId)
      ) {
        conflict = true;
        return prev;
      }
      temp.set(targetWorkspaceID, newWorkspace);
      didApply = true;
      return temp as unknown as TWorkspacesStoreData["data"];
    });
    if (conflict) {
      void this.reportEditConflict();
      return;
    }
    if (!didApply || !this.workspaceActive()) return;
    this.clearEditConflict?.();
    if (!this.workspaceActive()) return;
    this.tabManagerCtx.updateTabsVisibility();
    return result;
  }

  public changeWorkspace(id: TWorkspaceID) {
    // Both a popup command and a stored order entry can outlive the record
    // in another window. A valid record need not appear in the order.
    if (!this.workspaceActive() || !this.getRawWorkspace(id)) return;
    this.tabManagerCtx.changeWorkspace(id);
    if (
      !this.workspaceActive() || !this.getRawWorkspace(id) ||
      selectedWorkspaceID() !== id
    ) return;
    globalThis.dispatchEvent(new Event("floorp-workspace-container-ready"));
    Services.obs.notifyObservers(
      null as unknown as nsISupports,
      WORKSPACES_CHANGED_OBSERVER_TOPIC,
      id,
    );
  }

  // A completed Busy/Ready pair is indistinguishable from uninterrupted
  // readiness unless the archive operation remembers its starting epoch.
  private archiveOperation(): WorkspaceArchiveOperation {
    let epoch = this.tabManagerCtx.restoreEpoch;
    const current = () =>
      this.workspaceActive() && this.tabManagerCtx.restoreEpoch === epoch;
    return {
      current,
      applyTabState: (commit) => {
        if (!current()) throw new Error("Stale archive restoration");
        // SessionStore.setTabState synchronously performs one tab restore.
        // Only accept that transition inside this call, never across I/O.
        commit();
        if (
          epoch !== undefined && this.tabManagerCtx.restoreEpoch === epoch + 1
        ) epoch++;
        if (!current()) throw new Error("Interrupted archive restoration");
      },
    };
  }

  public async captureWorkspaceSnapshot(id?: TWorkspaceID) {
    const { current } = this.archiveOperation();
    const snapshot = await this.collectWorkspaceSnapshot(id, current);
    return snapshot && current() ? workspaceSnapshotForExport(snapshot) : null;
  }

  private async collectWorkspaceSnapshot(
    id: TWorkspaceID | undefined,
    current: () => boolean,
  ) {
    if (!current()) return null;
    const snapshot = await createWorkspaceSnapshot(
      id ?? this.getSelectedWorkspaceID(),
      this.dataManagerCtx,
      current,
    );
    return current() ? snapshot : null;
  }

  public async archiveWorkspace(id?: TWorkspaceID) {
    const { current } = this.archiveOperation();
    if (!current()) return null;
    const targetWorkspaceId = id ?? this.getSelectedWorkspaceID();
    if (!this.isWorkspaceID(targetWorkspaceId)) {
      return null;
    }

    if (this.getWorkspaceCount() <= 1) {
      logWorkspace(
        "warn",
        "WorkspacesService: cannot archive the last remaining workspace",
      );
      return null;
    }

    if (
      !this.hasExclusiveMembership(targetWorkspaceId) ||
      !this.canLeaveForDeletion(targetWorkspaceId)
    ) return null;
    const members = workspaceTabs(targetWorkspaceId);
    const snapshot = await this.collectWorkspaceSnapshot(
      targetWorkspaceId,
      current,
    );
    if (!snapshot || !current()) {
      return null;
    }
    const guard = archiveGuard(snapshot, members, this.dataManagerCtx);
    if (
      !guard.current() || !this.hasExclusiveMembership(targetWorkspaceId) ||
      !this.canLeaveForDeletion(targetWorkspaceId) || !current()
    ) {
      return null;
    }
    const archiveId = await this.archiveService.saveSnapshot(
      workspaceSnapshotForExport(snapshot),
      current,
    );
    if (archiveId === null || !current()) return null;
    // Preserve the saved copy and the live workspace if either changed.
    return this.deleteCurrentWorkspace(targetWorkspaceId, {
        current: () => current() && guard.current() && current(),
        canClose: guard.canClose,
      })
      ? archiveId
      : null;
  }

  public async listArchivedWorkspaces(
    currentView?: () => boolean,
  ): Promise<WorkspaceArchiveSummary[]> {
    const { current } = this.archiveOperation();
    const active = () => (!currentView || currentView()) && current();
    if (!active()) return [];
    const summaries = await this.archiveService.listSnapshots(active);
    return active() ? summaries : [];
  }

  public async deleteArchivedWorkspace(archiveId: string): Promise<boolean> {
    const { current } = this.archiveOperation();
    if (!current()) return false;
    try {
      return await this.archiveService.removeSnapshot(
        archiveId,
        current,
      );
    } catch {
      logWorkspace(
        "error",
        "WorkspacesService: failed to delete archived workspace",
      );
      return false;
    }
  }

  public async restoreArchivedWorkspace(archiveId: string) {
    const operation = this.archiveOperation();
    if (!operation.current()) return null;
    // Reject a duplicate before changing the initiating window's focus
    // guard, reading the file or allocating a second workspace.
    const release = this.reserveArchiveRestore?.(archiveId);
    if (release === null) return null;
    try {
      return await this.restoreWithFocus(archiveId, operation);
    } finally {
      release?.();
    }
  }

  private async restoreWithFocus(
    archiveId: string,
    operation: WorkspaceArchiveOperation,
  ) {
    if (!operation.current()) return null;
    // Loading, navigating and removing an archive can all finish after a
    // different tab choice. Keep the restored work, but do not take focus
    // back, even if the user has already returned to the initiating tab.
    this.releaseRestoreFocus?.();
    const browser = globalThis.gBrowser;
    const container = browser.tabContainer;
    let expected = browser.selectedTab;
    const source = this.getSelectedWorkspaceID();
    const changed = (event: Event) => {
      if (event.target !== expected) release();
    };
    const release = () => {
      container.removeEventListener("TabSelect", changed, true);
      if (this.releaseRestoreFocus === release) {
        this.releaseRestoreFocus = undefined;
      }
    };
    const current = (tab = expected) =>
      operation.current() && source === this.getSelectedWorkspaceID() &&
      browser === globalThis.gBrowser && browser.selectedTab === tab &&
      this.releaseRestoreFocus === release;
    this.releaseRestoreFocus = release;
    try {
      container.addEventListener("TabSelect", changed, {
        capture: true,
        signal: this.archiveLifetime.signal,
      });
      return await this.restoreArchive(
        archiveId,
        operation,
        current,
        (tab, workspaceId, pinned) => {
          if (!current()) return;
          const previous = expected;
          expected = tab;
          if (
            !this.tabManagerCtx.selectRestoredTab(
              tab,
              workspaceId,
              pinned,
              () => current(previous),
            )
          ) {
            throw new Error("Workspace restore selection unavailable");
          }
        },
      );
    } finally {
      release();
    }
  }

  private async restoreArchive(
    archiveId: string,
    operation: WorkspaceArchiveOperation,
    current: () => boolean,
    select: (tab: XULElement, id: TWorkspaceID, pinned: boolean) => void,
  ) {
    if (!operation.current()) return null;
    const snapshot = await this.archiveService.loadSnapshot(archiveId);
    if (!operation.current()) return null;
    if (!snapshot) {
      logWorkspace("warn", "WorkspacesService: no snapshot found for archive");
      return null;
    }
    if (!canRestoreSnapshot(snapshot) || !operation.current()) return null;

    let restoredWorkspaceId: TWorkspaceID;
    try {
      restoredWorkspaceId = this.createWorkspaceRecord(
        snapshot.workspace.name,
        () => {
          if (!operation.current()) {
            throw new Error("Stale archive restoration");
          }
        },
        snapshot.workspace,
      );
    } catch {
      // Leave the archive intact if no fresh identity can be committed.
      return null;
    }
    // Keep partial work available, and keep the original archive for recovery.
    let restored: XULElement[];
    try {
      restored = await this.restoreTabsFromSnapshot(
        restoredWorkspaceId,
        snapshot.tabs,
        select,
        operation,
      );
    } catch {
      return null;
    }
    const complete = () =>
      operation.current() && this.isWorkspaceID(restoredWorkspaceId) &&
      restored.length === snapshot.tabs.length &&
      restored.every((tab, i) =>
        tab.isConnected && !tab.hasAttribute("closing") &&
        tab.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID) ===
          restoredWorkspaceId &&
        globalThis.gBrowser.tabs.includes(tab) &&
        hasOriginUserContextId(
          globalThis.gBrowser.getBrowserForTab(tab),
          snapshot.tabs[i].userContextId ?? 0,
        ) &&
        restoredTabMatches(tab, snapshot.tabs[i], this.dataManagerCtx)
      ) && operation.current();
    if (!complete()) return null;
    const removed = await this.archiveService.removeSnapshot(
      archiveId,
      complete,
      snapshot,
    );
    if (!removed || !complete()) return null;

    if (current()) this.changeWorkspace(restoredWorkspaceId);
    return restoredWorkspaceId;
  }

  /**
   * Reset the workspace store to its default state and assign all tabs to the new workspace.
   * @returns The newly created workspace id.
   */
  public resetWorkspaces(): TWorkspaceID {
    const requireWindow = () => {
      if (
        this.archiveLifetime.signal.aborted ||
        !this.tabManagerCtx.hasCurrentWindow()
      ) {
        throw new Error("Workspaces unavailable");
      }
    };
    requireWindow();
    logWorkspace(
      "info",
      "WorkspacesService: resetting workspace data to defaults",
    );

    setWorkspacesDataStore(
      "data",
      () =>
        new Map<
          TWorkspaceID,
          TWorkspace
        >() as unknown as TWorkspacesStoreData["data"],
    );
    requireWindow();
    setWorkspacesDataStore("order", () => [] as TWorkspacesStoreData["order"]);

    // This explicit reset owns an empty store until it creates the first record.
    const newWorkspaceId = this.createWorkspaceRecord(
      this.defaultWorkspaceName(),
      requireWindow,
    );
    this.changeWorkspace(newWorkspaceId);
    requireWindow();
    this.dataManagerCtx.setDefaultWorkspace(newWorkspaceId);
    requireWindow();
    this.dataManagerCtx.setCurrentWorkspaceID(newWorkspaceId);
    globalThis.dispatchEvent(new Event("floorp-workspace-container-ready"));
    requireWindow();

    try {
      const gBrowser = globalThis.gBrowser as
        | {
          tabs: XULElement[];
          showTab: (tab: XULElement) => void;
        }
        | undefined;

      if (gBrowser?.tabs) {
        for (const tab of gBrowser.tabs) {
          if (!tab) continue;
          requireWindow();
          this.tabManagerCtx.setWorkspaceIdToAttribute(tab, newWorkspaceId);
          tab.removeAttribute(WORKSPACE_LAST_SHOW_ID);
        }
        this.tabManagerCtx.updateTabsVisibility();
      }
    } catch {
      logWorkspace(
        "error",
        "WorkspacesService: failed to reassign tabs on reset",
      );
    }

    return newWorkspaceId;
  }

  // Legacy records have no SessionStore history. Load once, tracking only
  // this tab's top-level commit. An unconfirmed load must keep the archive.
  private async restoreLegacyURL(
    tab: XULElement,
    url: string,
    current: () => boolean,
  ) {
    const browser = globalThis.gBrowser;
    const target = browser.getBrowserForTab(tab);
    const uri = Services.io.newURI(url);
    if (!current()) throw new Error("Workspace restore target changed");
    if (uri.spec === "about:blank" && target.currentURI?.spec === uri.spec) {
      return;
    }
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const listener = {
      // addTabsProgressListener prepends the browser to the native arguments.
      onLocationChange(...args: unknown[]) {
        const [source, progress, , location, flags] = args;
        if (source !== target || !(progress as nsIWebProgress).isTopLevel) {
          return;
        }
        const errorPage = Ci.nsIWebProgressListener.LOCATION_CHANGE_ERROR_PAGE;
        resolve(
          (location as nsIURI).spec === uri.spec &&
            !(Number(flags) & Number(errorPage)),
        );
      },
    };
    const signal = this.archiveLifetime.signal;
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      resolve(false);
      signal.removeEventListener("abort", dispose);
      globalThis.clearTimeout(timer);
      browser.removeTabsProgressListener(listener);
    };
    const timer = globalThis.setTimeout(dispose, 15_000);
    try {
      browser.addTabsProgressListener(listener);
      signal.addEventListener("abort", dispose, { once: true });
      const triggeringPrincipal = Services.scriptSecurityManager
        .getSystemPrincipal();
      if (!current()) throw new Error("Workspace restore target changed");
      target.loadURI(uri, { triggeringPrincipal });
      if (!await promise || target.currentURI?.spec !== uri.spec) {
        throw new Error("Workspace URL not restored");
      }
    } finally {
      dispose();
    }
  }

  private async restoreTabsFromSnapshot(
    workspaceId: TWorkspaceID,
    tabs: TWorkspaceSnapshotTab[],
    select: (tab: XULElement, id: TWorkspaceID, pinned: boolean) => void,
    operation: WorkspaceArchiveOperation,
  ) {
    const restored: XULElement[] = [];
    if (!tabs.length) return restored;

    const sessionStore = await ensureSessionStore();
    let target: { tab: XULElement; pinned: boolean } | undefined;
    const requireTarget = (tab: XULElement) => {
      if (
        !operation.current() ||
        !this.tabManagerCtx.canRestoreTab(tab, workspaceId)
      ) {
        throw new Error("Workspace restore target unavailable");
      }
    };

    for (const tabSnapshot of tabs) {
      if (!operation.current() || (!tabSnapshot.state && !tabSnapshot.url)) {
        throw new Error("Incomplete workspace restoration");
      }
      const userContextId = tabSnapshot.userContextId ?? 0;
      if (
        tabSnapshot.state?.userContextId !== undefined &&
        tabSnapshot.state.userContextId !== userContextId
      ) throw new Error("Inconsistent workspace container");
      // Do not load a URL or history until Gecko has actually created the
      // saved origin context. A mirrored tab attribute is not authoritative.
      const opened = this.tabManagerCtx.openBlankMember(
        workspaceId,
        userContextId,
        () =>
          this.withExplicitTabUserContext(
            userContextId,
            () =>
              globalThis.gBrowser.addTab("about:blank", {
                // Match SessionStore. A default blank document can finish loading
                // after setTabState and append an extra entry to restored history.
                skipLoad: true,
                skipAnimation: true,
                inBackground: true,
                userContextId,
                triggeringPrincipal: Services.scriptSecurityManager
                  .getSystemPrincipal(),
              }),
          ),
        () => operation.current() && this.isWorkspaceID(workspaceId),
      );
      if (!opened) throw new Error("New workspace tab unavailable");
      const { tab, current } = opened;
      tab.setAttribute("usercontextid", String(userContextId));

      if (!current()) throw new Error("Workspace restore target changed");
      if (tabSnapshot.lastShownWorkspaceId) {
        tab.setAttribute(
          WORKSPACE_LAST_SHOW_ID,
          tabSnapshot.lastShownWorkspaceId,
        );
      } else {
        tab.removeAttribute(WORKSPACE_LAST_SHOW_ID);
      }

      requireTarget(tab);
      if (tabSnapshot.state) {
        const clonedState = structuredClone(tabSnapshot.state);
        // Current Floorp Runtime also reads membership at the top level.
        // Rewrite only the clone supplied to Gecko, never the saved bytes.
        if ("floorpWorkspaceId" in clonedState) {
          clonedState.floorpWorkspaceId = workspaceId;
        }
        const attributes =
          (clonedState.attributes as Record<string, unknown> | undefined) ??
            {};
        attributes[WORKSPACE_TAB_ATTRIBUTION_ID] = workspaceId;
        if (tabSnapshot.lastShownWorkspaceId) {
          attributes[WORKSPACE_LAST_SHOW_ID] = tabSnapshot.lastShownWorkspaceId;
        } else if (WORKSPACE_LAST_SHOW_ID in attributes) {
          delete attributes[WORKSPACE_LAST_SHOW_ID];
        }
        clonedState.attributes = attributes;
        const state = JSON.stringify(clonedState);
        if (!current()) throw new Error("Workspace restore target changed");
        operation.applyTabState(() => sessionStore.setTabState(tab, state));
      } else if (tabSnapshot.url) {
        await this.restoreLegacyURL(tab, tabSnapshot.url, current);
      }

      if (!operation.current()) throw new Error("Workspace retired");
      if (tabSnapshot.pinned) {
        requireTarget(tab);
        globalThis.gBrowser.pinTab(tab);
      }

      restored.push(tab);
      if (tabSnapshot.isSelected) {
        target = { tab, pinned: !!tabSnapshot.pinned };
      }
    }

    if (!operation.current()) throw new Error("Workspace retired");
    if (target) {
      requireTarget(target.tab);
      select(target.tab, workspaceId, target.pinned);
    }

    this.tabManagerCtx.updateTabsVisibility();
    return restored;
  }

  /**
   * Location Change Listener.
   */
  private listener = {
    /**
     * Listener for location change. This function will monitor the location change and check the tabs visibility.
     * @returns void
     */
    onLocationChange: () => {
      this.tabManagerCtx.updateTabsVisibility();
    },
  };

  /**
   * Attribute a new tab to its workspace. Its container must already have
   * been selected by the creation path, before constructing the browser.
   */
  private handleTabOpen = (event: Event) => {
    const tabEvent = event as CustomEvent;
    const tab = (tabEvent.target || tabEvent.detail) as XULElement;
    if (!tab || !this.tabManagerCtx.ownsTabVisibility(tab)) return;
    this.tabManagerCtx.assignOpenedTab(event, tab);

    const explicitUserContextId = this.explicitTabUserContextOperations
      .consumeNext();
    if (explicitUserContextId !== null) {
      const openedTabUserContextId = Number.parseInt(
        tab.getAttribute("usercontextid") || "0",
        10,
      );
      if (openedTabUserContextId !== explicitUserContextId) {
        logWorkspace(
          "error",
          "WorkspacesService: Explicit tab container did not match TabOpen",
        );
      }
      return;
    }
  };
}
