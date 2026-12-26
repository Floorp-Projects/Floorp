/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */
import { logWorkspace } from "./utils/workspace-log.ts";
import { createEffect, onCleanup } from "solid-js";
import {
  selectedWorkspaceID,
  workspaceDataReady,
  workspacesDataStore,
} from "./data/data.ts";
import type {
  PanelMultiViewParentElement,
  TWorkspaceID,
} from "./utils/type.ts";
import { zWorkspaceID } from "./utils/type.ts";
import { workspaceTabs } from "./utils/workspace-snapshot.ts";
import { workspaceVisibility } from "./utils/workspace-visibility.ts";
import {
  WORKSPACE_LAST_SHOW_ID,
  WORKSPACE_PENDING_EXIT_PREF_NAME,
  WORKSPACE_TAB_ATTRIBUTION_ID,
  WORKSPACE_TAB_MOVED_EVENT,
} from "./utils/workspaces-static-names.ts";
import { configStore, enabled, workspaceConfigReady } from "./data/config.ts";
import type { WorkspaceIcons } from "./utils/workspace-icons.ts";
import type { WorkspacesDataManager } from "./workspacesDataManagerBase.tsx";
import { isRight } from "fp-ts/Either";
import {
  excludeTrackedReplacement,
  FirefoxTabReplacementTracker,
  hasOriginUserContextId,
} from "./utils/tab-replacement-lifecycle.ts";

interface TabEvent extends Event {
  target: XULElement;
  forUnsplit?: boolean;
}

type WorkspaceSession = Awaited<
  ReturnType<
    typeof import("#modules/modules/feature-host/WorkspaceTabSession.sys.mts").admitWorkspaceTabs
  >
>;

export class WorkspacesTabManager {
  dataManagerCtx: WorkspacesDataManager;
  iconCtx: WorkspaceIcons;
  // When true, handleTabClose skips its workspace-empty logic. Used during
  // bulk tab removal (workspace deletion) so that closing tabs one-by-one
  // does not interfere with the deletion flow (fixes #2247).
  private suppressTabCloseHandling = false;
  private readonly firefoxReplacementTracker = new FirefoxTabReplacementTracker<
    XULElement
  >();

  constructor(
    iconCtx: WorkspaceIcons,
    dataManagerCtx: WorkspacesDataManager,
    private readonly session?: WorkspaceSession,
  ) {
    this.iconCtx = iconCtx;
    this.dataManagerCtx = dataManagerCtx;
    this.boundHandleTabClose = this.handleTabClose.bind(this);
    this.boundHandleTabOpen = this.handleTabOpen.bind(this);

    const stop = () => this.cleanup();
    onCleanup(stop);
    if (session) {
      this.bindTabListener(
        () => session.signal.addEventListener("abort", stop, { once: true }),
        () => session.signal.removeEventListener("abort", stop),
      );
      if (session.signal.aborted) stop();
    }
  }

  private active = false;
  private releases: Array<() => void> | undefined = [];

  // The window and the legacy service can outlive Core's visibility lease.
  // A synchronous retirement can even finish inside a native registration.
  public onTabSessionEnd(release: () => void) {
    if (this.releases) this.releases.push(release);
    else release();
  }

  public bindTabListener(attach: () => void, detach: () => void) {
    if (!this.releases) throw new Error("Workspaces tab session ended");
    try {
      attach();
    } finally {
      // A native add can throw after installation. Wait for it to finish
      // before removing, even if it synchronously closed this session.
      this.onTabSessionEnd(detach);
    }
  }

  public get restoreEpoch() {
    return this.session?.restoreEpoch;
  }

  // Explicit reset can repair invalid preferences, but it must still come
  // from the live controller for this window.
  public hasCurrentWindow(): boolean {
    return this.active && !globalThis.closed && enabled() &&
      (!this.session || this.session.current);
  }

  /** Unreadable settings leave a stale in-memory map. It cannot own visibility. */
  public ownsTabVisibility(tab?: XULElement): boolean {
    const ready = this.hasCurrentWindow() &&
      workspaceDataReady() && workspaceConfigReady() &&
      workspacesDataStore.data.size !== 0;
    return ready &&
      (!tab?.hasAttribute(WORKSPACE_TAB_ATTRIBUTION_ID) ||
        this.getWorkspaceIdFromAttribute(tab) !== null);
  }

  public initializeWorkspace() {
    // Selection, visibility and chrome registration can synchronously revoke
    // a managed window. Propagate failure to startWorkspacesAfterRestore so
    // it disposes this partial activation before the service is published.
    const requireSession = () => {
      if (!this.releases || (this.session && !this.session.current)) {
        throw new Error("Workspaces startup lost its tab session");
      }
    };
    requireSession();
    // Adopt SessionStore's selection. A user-initiated switch can create a
    // replacement tab or select a different last-shown tab, neither is safe here.
    let selected = this.getWorkspaceIdFromAttribute(
      globalThis.gBrowser.selectedTab,
    );
    requireSession();
    if (selected === null) {
      selected = this.getMaybeSelectedWorkspacebyVisibleTabs();
      requireSession();
    }
    if (selected === null) {
      selected = this.dataManagerCtx.getDefaultWorkspaceID();
      requireSession();
    }
    const startupSelectedTab = globalThis.gBrowser.selectedTab;
    if (
      startupSelectedTab &&
      !startupSelectedTab.hasAttribute(WORKSPACE_TAB_ATTRIBUTION_ID) &&
      !this.assignMissingWorkspaceMembership(startupSelectedTab, selected)
    ) {
      throw new Error("Workspaces startup could not preserve the selected tab");
    }
    requireSession();
    this.dataManagerCtx.setCurrentWorkspaceID(selected);
    requireSession();
    this.active = true;
    this.updateTabsVisibility();
    requireSession();

    const close = this.boundHandleTabClose as EventListener;
    this.bindTabListener(
      () => globalThis.addEventListener("TabClose", close),
      () => globalThis.removeEventListener("TabClose", close),
    );
    requireSession();
    this.bindTabListener(
      () => globalThis.addEventListener("TabOpen", this.boundHandleTabOpen),
      () => globalThis.removeEventListener("TabOpen", this.boundHandleTabOpen),
    );
    requireSession();
    this.bindTabListener(
      () => globalThis.addEventListener("TabShow", this.handleTabShow),
      () => globalThis.removeEventListener("TabShow", this.handleTabShow),
    );
    requireSession();
    if (this.session) {
      let queued = false;
      const refresh = () => {
        if (queued || !this.active) return;
        queued = true;
        queueMicrotask(() => {
          // Ready can be followed by Busy before the snapshot is read.
          // Keep the next Ready eligible even if this refresh must skip.
          queued = false;
          if (this.ownsTabVisibility()) this.updateTabsVisibility();
        });
      };
      this.bindTabListener(
        () => globalThis.addEventListener("SSWindowStateReady", refresh),
        () => globalThis.removeEventListener("SSWindowStateReady", refresh),
      );
      requireSession();
    }
    createEffect(() => {
      if (selectedWorkspaceID()) this.updateTabsVisibility();
    });
    requireSession();

    // A pending exit identifies no particular tab. Even identical blank or
    // home URLs can be distinct restored user tabs, including lazy tabs.
    if (Services.prefs.getBoolPref(WORKSPACE_PENDING_EXIT_PREF_NAME, false)) {
      requireSession();
      Services.prefs.setBoolPref(WORKSPACE_PENDING_EXIT_PREF_NAME, false);
    }
    requireSession();
  }

  private boundHandleTabClose: (event: TabEvent) => void;
  private boundHandleTabOpen: (event: Event) => void;

  public cleanup() {
    const releases = this.releases;
    if (!releases) return;
    this.releases = undefined;
    this.active = false;
    releases.push(
      () => {
        if (this.session && !this.session.signal.aborted) this.session.close();
      },
      () => this.cancelPendingExit?.(),
    );
    let failed = false;
    for (const release of releases.reverse()) {
      try {
        release();
      } catch {
        failed = true;
      }
    }
    if (failed) logWorkspace("error", "[Workspaces] Tab cleanup incomplete");
  }

  private handleTabClose = (event: TabEvent) => {
    const tab = event.target as XULElement;
    // Consume the transaction before any close logic can synchronously create
    // another tab. This also runs for suppressed closes so their transaction
    // cannot be revived by a reentrant TabOpen.
    const trackedReplacement = this.firefoxReplacementTracker.finishTabClose(
      tab,
    );

    // Skip workspace-empty logic when bulk-removing tabs (e.g. workspace deletion)
    if (this.suppressTabCloseHandling || !this.ownsTabVisibility(tab)) return;

    const epoch = this.session?.restoreEpoch;
    let workspaceId = this.getWorkspaceIdFromAttribute(tab);

    // If the tab has no workspace attribute, assign it to the current workspace
    // so that the "last tab close" logic can still fire correctly (fixes #2201).
    if (!workspaceId) {
      const currentId = this.dataManagerCtx.getSelectedWorkspaceID();
      if (currentId) {
        workspaceId = currentId;
      } else {
        return;
      }
    }
    if (!workspaceId) return;
    const closingWorkspaceId = workspaceId;

    const currentWorkspaceId = this.dataManagerCtx.getSelectedWorkspaceID();
    const isCurrentWorkspace = closingWorkspaceId === currentWorkspaceId;
    const allTabs = globalThis.gBrowser.tabs as XULElement[];
    const remainingTabs = allTabs.filter((t) => t !== tab);
    const replacementTab = trackedReplacement !== null &&
        remainingTabs.includes(trackedReplacement)
      ? trackedReplacement
      : null;
    // TabOpen listeners can adopt the keep-alive tab before TabClose.
    // The native correlation identifies its origin, not its current owner.
    if (
      replacementTab &&
      !this.unclaimedReplacement(replacementTab, closingWorkspaceId)
    ) return;
    const remainingUserTabs = excludeTrackedReplacement(
      remainingTabs,
      replacementTab,
    );

    // The Runtime defers last-visible-tab closure when this window has hidden
    // tabs, so Workspace can preserve them. Never overwrite the user's native
    // preference or bypass an explicit request to keep the window open.
    const exitOnLastTabClose = configStore.exitOnLastTabClose &&
      Services.prefs.getBoolPref("browser.tabs.closeWindowWithLastTab", true);

    // Classify each survivor once. A second partition can contradict the
    // first and incorrectly turn someone else's tab into a replacement.
    let becomingEmpty = isCurrentWorkspace;
    let firstOtherId: TWorkspaceID | null = null;
    if (isCurrentWorkspace) {
      for (const survivor of remainingUserTabs) {
        const owner = this.getWorkspaceIdFromAttribute(survivor);
        if (!owner || owner === closingWorkspaceId) {
          becomingEmpty = false;
          break;
        }
        firstOtherId ??= owner;
      }
    }

    if (becomingEmpty) {
      if (firstOtherId) {
        if (!exitOnLastTabClose) {
          if (
            replacementTab && !this.reuseOrReplaceTrackedReplacement(
              replacementTab,
              closingWorkspaceId,
              false,
            )
          ) return;

          // Correcting a native replacement can dispatch tab events.
          // A stale close must not move the user to another workspace.
          const first = remainingUserTabs[0];
          if (
            first.ownerDocument === document && first.isConnected &&
            !first.hasAttribute("closing") &&
            globalThis.gBrowser.tabs.includes(first) &&
            this.getWorkspaceIdFromAttribute(first) === firstOtherId &&
            this.dataManagerCtx.getSelectedWorkspaceID() ===
              closingWorkspaceId &&
            this.canRefresh(epoch)
          ) this.changeWorkspace(firstOtherId);
          return;
        }

        // Reuse only the exact TabOpen object Firefox created for this close,
        // and only when its browsing context is in the workspace container.
        const replacement = this.reuseOrReplaceTrackedReplacement(
          replacementTab,
          closingWorkspaceId,
          true,
        );

        if (!replacement) return;
        if (this.session) {
          // Never clear the previous marker on the departing tab. It can
          // still belong to the browser's undo-close record during TabClose.
          const current = () =>
            this.dataManagerCtx.getSelectedWorkspaceID() ===
              closingWorkspaceId &&
            globalThis.gBrowser.selectedTab === replacement &&
            this.canRefresh(epoch);
          if (
            !current() || !this.rememberSelectedTab(
              replacement,
              closingWorkspaceId,
              current,
              "replacement",
            ) || !current()
          ) return;
        } else {
          replacement.setAttribute(WORKSPACE_LAST_SHOW_ID, closingWorkspaceId);
        }
        this.dataManagerCtx.setCurrentWorkspaceID(closingWorkspaceId);
        this.updateTabsVisibility();

        this.deferExit(
          tab,
          closingWorkspaceId,
          replacement,
          remainingUserTabs,
        );
      } else {
        // If no other workspace tabs exist, this is the last tab in the window.
        // Check if exitOnLastTabClose is enabled - if not, create a new tab
        // instead of closing the window.
        if (!exitOnLastTabClose) {
          if (
            !this.reuseOrReplaceTrackedReplacement(
              replacementTab,
              closingWorkspaceId,
              true,
            )
          ) return;
          this.updateTabsVisibility();
          return;
        }

        // exitOnLastTabClose is true. Only the exact replacement for this
        // transaction is disposable; Floorp Start, user newtabs, and stale
        // blank tabs all keep the window alive (#2509).
        const replacement = replacementTab
          ? this.reuseOrReplaceTrackedReplacement(
            replacementTab,
            closingWorkspaceId,
            true,
          )
          : null;
        if (replacementTab && !replacement) return;
        this.deferExit(tab, closingWorkspaceId, replacement, []);
      }
    } else if (replacementTab) {
      // A Firefox replacement should normally imply the current workspace is
      // becoming empty. If visibility or attribution state says otherwise,
      // still fail closed rather than leaving an unvalidated native tab alive.
      if (
        !this.reuseOrReplaceTrackedReplacement(
          replacementTab,
          closingWorkspaceId,
          false,
        )
      ) return;
      this.updateTabsVisibility();
    }
  };

  private cancelPendingExit?: () => void;

  private unclaimedReplacement(
    tab: XULElement,
    workspaceId: TWorkspaceID,
    originalInput: string | null = globalThis.BROWSER_NEW_TAB_URL,
  ) {
    if (
      !this.canRestoreTab(tab, workspaceId) ||
      tab.hasAttribute("pinned") || tab.hidden ||
      ("splitview" in tab && tab.splitview) || ("group" in tab && tab.group)
    ) return false;
    // Gecko seeds userTypedValue while loading a custom new-tab page.
    // A different value belongs to an intervening edit.
    const typed = globalThis.gBrowser.getBrowserForTab(tab).userTypedValue;
    return !typed ||
      (typed === originalInput && typed === globalThis.BROWSER_NEW_TAB_URL);
  }

  // TabClose fires before Gecko finishes its selection and removal. A new
  // background tab, a workspace switch or a stopped owner invalidates the
  // original decision even when the replacement is still selected.
  private deferExit(
    closing: XULElement,
    workspaceId: TWorkspaceID,
    replacement: XULElement | null,
    otherTabs: XULElement[],
  ) {
    this.cancelPendingExit?.();
    const epoch = this.session?.restoreEpoch;
    if (!this.canRefresh(epoch)) return;
    const expected = new Set(otherTabs);
    if (replacement) expected.add(replacement);
    // A chrome load can already be queued while both currentURI and
    // userTypedValue still describe the initial new-tab page. Older
    // Runtimes only have the selection and input checks below.
    const pendingLoad = replacement &&
      globalThis.gBrowser.floorpTabLoadToken?.(replacement);
    if (replacement && pendingLoad === null) return;
    const original = replacement &&
      globalThis.gBrowser.getBrowserForTab(replacement).userTypedValue;
    // A restore can start and finish with exactly the same tabs. Keep the
    // cancellation live through synchronous observers of the exit marker,
    // including in legacy windows without a Core session.
    const cancel = () => {
      if (this.cancelPendingExit !== cancel) return;
      this.cancelPendingExit = undefined;
      clearTimeout(timer);
      globalThis.removeEventListener("SSWindowStateBusy", cancel, true);
    };
    const current = () =>
      this.canRefresh(epoch) && this.cancelPendingExit === cancel &&
      (!replacement ||
        globalThis.gBrowser.floorpTabLoadToken?.(replacement) === pendingLoad);
    const canExit = () => {
      if (
        !current() ||
        !configStore.exitOnLastTabClose ||
        !Services.prefs.getBoolPref(
          "browser.tabs.closeWindowWithLastTab",
          true,
        ) ||
        this.dataManagerCtx.getSelectedWorkspaceID() !== workspaceId
      ) return false;
      const browser = globalThis.gBrowser;
      const remaining = browser.tabs.filter((tab) => tab !== closing);
      return remaining.length === expected.size &&
        remaining.every((tab) => expected.has(tab)) &&
        (!replacement || (browser.selectedTab === replacement &&
          this.unclaimedReplacement(
            replacement,
            workspaceId,
            original ?? null,
          ))) &&
        otherTabs.every((tab) => {
          const owner = this.getWorkspaceIdFromAttribute(tab);
          return tab.hasAttribute("hidden") && owner && owner !== workspaceId;
        }) && current();
    };
    const timer = setTimeout(() => {
      try {
        if (!canExit()) return;
        const marker = WORKSPACE_PENDING_EXIT_PREF_NAME;
        if (!Services.prefs.getBoolPref(marker, false)) {
          const hadValue = Services.prefs.prefHasUserValue(marker);
          Services.prefs.setBoolPref(marker, true);
          // Preference observers can synchronously stop the owner or create
          // more work. Only withdraw a marker we just wrote.
          if (!Services.prefs.getBoolPref(marker, false)) return;
          if (!canExit()) {
            if (hadValue) Services.prefs.setBoolPref(marker, false);
            else Services.prefs.clearUserPref(marker);
            return;
          }
        }
        globalThis.close();
      } finally {
        cancel();
      }
    }, 0);
    this.cancelPendingExit = cancel;
    globalThis.addEventListener("SSWindowStateBusy", cancel, true);
  }

  private handleTabOpen = (event: Event) => {
    try {
      const tab = (event as CustomEvent).target as XULElement;
      if (!this.ownsTabVisibility(tab)) return;
      this.firefoxReplacementTracker.observeTabOpen(
        tab,
        globalThis.gBrowser.tabs as XULElement[],
        (event as CustomEvent<unknown>).detail,
      );
    } catch {
      // A missing replacement transaction cannot authorize later reuse.
    }
  };

  // Only the earlier tab-container listener may assign membership. The
  // window listener above must never retry a rejection or uncertain write.
  public assignOpenedTab(event: Event, tab: XULElement) {
    try {
      const epoch = this.session?.restoreEpoch;
      if (!tab.hasAttribute(WORKSPACE_TAB_ATTRIBUTION_ID)) {
        // Resolving an invalid selected workspace can run other effects.
        const id = this.dataManagerCtx.getSelectedWorkspaceID();
        if (this.session) {
          if (this.dataManagerCtx.isWorkspaceID(id) && this.canRefresh(epoch)) {
            this.session.assignOpenedMember(event, id);
          }
          return;
        }
        if (
          this.canRefresh(epoch) && tab.ownerDocument === document &&
          tab.isConnected && !tab.hasAttribute("closing") &&
          globalThis.gBrowser.tabs.includes(tab) &&
          !tab.hasAttribute(WORKSPACE_TAB_ATTRIBUTION_ID)
        ) this.setWorkspaceIdToAttribute(tab, id);
      }
    } catch {
      logWorkspace("error", "[Workspaces] Could not assign an opened tab");
    }
  }

  private everyPane(
    tab: XULElement,
    accepts: (member: XULElement) => boolean,
  ): boolean {
    try {
      const split = "splitview" in tab ? tab.splitview : null;
      if (!split) return accepts(tab);
      if (typeof split !== "object" || !("tabs" in split)) return false;
      const panes = split.tabs;
      return Array.isArray(panes) && panes.includes(tab) &&
        panes.every(accepts);
    } catch {
      // Unknown ownership protects just this tab or split, not the window.
      return false;
    }
  }

  // Native showTab clears hiddenBy and both showTab and hideTab recurse
  // through the entire split view. An unclaimed pane is not sufficient.
  private visibilityUnclaimed(tab: XULElement): boolean {
    return this.everyPane(
      tab,
      (member) =>
        globalThis.SessionStore.getCustomTabValue(member, "hiddenBy") === "",
    );
  }

  // Restoring SessionStore data can replace an extension's hiddenBy
  // value even before a later select or pin would reveal the tab.
  public canRestoreTab(tab: XULElement, workspaceId?: TWorkspaceID) {
    return this.ownsTabVisibility(tab) && tab.isConnected &&
      !tab.hasAttribute("closing") && globalThis.gBrowser.tabs.includes(tab) &&
      (workspaceId === undefined ||
        this.getWorkspaceIdFromAttribute(tab) === workspaceId) &&
      this.visibilityUnclaimed(tab);
  }

  // Preserve the archive's exact selected member. A pin may be selected
  // only if already visible. Never substitute another tab on refusal.
  public selectRestoredTab(
    tab: XULElement,
    workspaceId: TWorkspaceID,
    pinned: boolean,
    current: () => boolean,
  ) {
    const browser = globalThis.gBrowser;
    if (!current()) return false;
    const session = this.session;
    if (!session) {
      browser.selectedTab = tab;
      return true;
    }
    const epoch = session.restoreEpoch;
    const offered = session.captureMove();
    if (
      !current() || !this.canRefresh(epoch) ||
      (!pinned && !this.revealBeforeSelection(tab, workspaceId))
    ) return false;
    const view = offered();
    const index = browser.tabs.indexOf(tab);
    const row = view.tabs[index];
    const isPinned = () =>
      tab.hasAttribute("pinned") || ("pinned" in tab && !!tab.pinned);
    if (
      !row || row.hidden || row.membership !== workspaceId ||
      !this.canRestoreTab(tab, workspaceId) || !this.canRefresh(epoch) ||
      !current() || browser.tabs[index] !== tab || isPinned() !== pinned ||
      (pinned ? row.mutable : !row.mutable)
    ) return false;
    return !!session.selectMember(
      view.cursor,
      index,
      row.ref,
      pinned ? "restored-pin" : "member",
    ) &&
      browser.selectedTab === tab && isPinned() === pinned && !tab.hidden &&
      this.canRestoreTab(tab, workspaceId);
  }

  private canRefresh(epoch: number | undefined) {
    return this.ownsTabVisibility() && this.session?.restoreEpoch === epoch;
  }

  // A query or any one of the attribute writes can run chrome that
  // changes the selection or retires this window. Never continue the old
  // switch on behalf of the new owner, even to put the same value back.
  private rememberSelectedTab(
    tab: XULElement,
    id: TWorkspaceID,
    current: () => boolean,
    operation: "refresh" | "switch" | "replacement",
  ) {
    const previous = operation === "replacement"
      ? undefined
      : document?.querySelectorAll(
        `[${WORKSPACE_LAST_SHOW_ID}="${id}"]`,
      );
    if (this.session) {
      // Use one observation for the whole switch. Core only accepts a
      // previous marker for this selection or the selected member itself.
      // A refusal never grants permission to retry through a direct write.
      try {
        if (!current()) return false;
        const view = this.session.observe();
        const tabs = Array.from(globalThis.gBrowser.tabs);
        const index = tabs.indexOf(tab);
        const selected = view.tabs[index];
        if (!selected?.selected || tabs.length !== view.tabs.length) {
          return false;
        }
        if (previous?.length) {
          const positions = new Map(tabs.map((entry, i) => [entry, i]));
          for (const other of previous) {
            if (other === tab) continue;
            const i = positions.get(other as XULElement);
            if (i === undefined) continue;
            // This member matched the earlier query. A different hint now
            // supersedes the entire switch, including any later selection.
            if (
              other.getAttribute(WORKSPACE_LAST_SHOW_ID) !== id ||
              !current() || !this.session.recordLastShown(
                view.cursor,
                i,
                view.tabs[i].ref,
                id,
                "forget",
              )
            ) return false;
          }
        }
        return current() && !!this.session.recordLastShown(
          view.cursor,
          index,
          selected.ref,
          id,
          operation === "replacement" ? "switch" : operation,
        ) && view;
      } catch {
        // The result can be unknown if a native setter was interrupted.
        // Do not undo a more recent choice or continue with a stale view.
        logWorkspace("debug", "[Workspaces] Last-show update interrupted");
        return false;
      }
    }
    if (previous) {
      for (const other of previous) {
        if (other.getAttribute(WORKSPACE_LAST_SHOW_ID) !== id) continue;
        if (!current()) return false;
        other.removeAttribute(WORKSPACE_LAST_SHOW_ID);
      }
    }
    if (!current()) return false;
    tab.setAttribute(WORKSPACE_LAST_SHOW_ID, id);
    return true;
  }

  // Hidden restored tabs can be revealed before Workspaces has assigned
  // membership. Core owns that first write when a session is active; legacy
  // windows use the direct attribute path. Invalid existing metadata is never
  // overwritten here.
  private assignMissingWorkspaceMembership(
    tab: XULElement,
    workspaceId: TWorkspaceID,
  ): boolean {
    if (tab.hasAttribute(WORKSPACE_TAB_ATTRIBUTION_ID)) return false;
    if (!this.session) {
      this.setWorkspaceIdToAttribute(tab, workspaceId);
      return tab.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID) === workspaceId;
    }
    try {
      const view = this.session.observe();
      const tabs = Array.from(globalThis.gBrowser.tabs);
      const index = tabs.indexOf(tab);
      const row = view.tabs[index];
      if (
        !row || tabs.length !== view.tabs.length ||
        row.membership !== null ||
        !this.dataManagerCtx.isWorkspaceID(workspaceId)
      ) return false;
      return !!this.session.assignMissingMember(
        view.cursor,
        index,
        row.ref,
        workspaceId,
      ) && tab.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID) === workspaceId;
    } catch {
      return false;
    }
  }

  private handleTabShow = (event: Event) => {
    const tab = event.target as XULElement;
    if (!enabled() || tab.hasAttribute(WORKSPACE_TAB_ATTRIBUTION_ID)) {
      return;
    }
    if (this.ownsTabVisibility()) {
      this.assignMissingWorkspaceMembership(
        tab,
        this.dataManagerCtx.getSelectedWorkspaceID(),
      );
    }

    // Firefox has revealed the tab. Clear workspace visibility overrides on
    // its containers so native group and split visibility can apply.
    tab.closest<HTMLElement>("tab-group")?.style.removeProperty("display");
    tab.closest<HTMLElement>("tab-split-view-wrapper")?.style.removeProperty(
      "display",
    );
  };

  public updateTabsVisibility() {
    const epoch = this.session?.restoreEpoch;
    if (!this.ownsTabVisibility()) return;
    const currentWorkspaceId = this.dataManagerCtx.getSelectedWorkspaceID();
    const selectedTab = globalThis.gBrowser.selectedTab;
    const currentWorkspace = () =>
      this.dataManagerCtx.getSelectedWorkspaceID() === currentWorkspaceId &&
      this.canRefresh(epoch);
    if (!currentWorkspace()) return;
    let observation: ReturnType<WorkspaceSession["observe"]> | undefined;
    if (
      selectedTab &&
      !selectedTab.hasAttribute(WORKSPACE_LAST_SHOW_ID) &&
      selectedTab.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID) ===
        currentWorkspaceId
    ) {
      const currentSelection = () =>
        selectedTab.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID) ===
          currentWorkspaceId &&
        !selectedTab.hasAttribute(WORKSPACE_LAST_SHOW_ID) &&
        globalThis.gBrowser.selectedTab === selectedTab && currentWorkspace();
      const remembered = this.rememberSelectedTab(
        selectedTab,
        currentWorkspaceId,
        currentSelection,
        "refresh",
      );
      if (!remembered) return;
      if (remembered !== true) observation = remembered;
    }

    if (this.session) {
      // This trial handles ordinary tabs only. Leave pinned, grouped, split
      // and externally hidden tabs to their respective native owners.
      try {
        if (!currentWorkspace()) return;
        let view = observation ?? this.session.observe();
        let assigned = false;
        for (const [index, row] of view.tabs.entries()) {
          if (!row.mutable || row.membership !== null || row.hidden) continue;
          if (
            !this.dataManagerCtx.isWorkspaceID(currentWorkspaceId) ||
            !currentWorkspace()
          ) return;
          // Core distinguishes absence from an unreadable attribute and
          // rechecks the original record. Refusal is never a direct write.
          if (
            this.session.assignMissingMember(
              view.cursor,
              index,
              row.ref,
              currentWorkspaceId,
            )
          ) {
            assigned = true;
          }
        }
        if (assigned) {
          if (!currentWorkspace()) return;
          // The annotation advances the revision without a native tab event.
          view = this.session.observe();
        }
        const hide: string[] = [];
        const show: string[] = [];
        for (const row of view.tabs) {
          if (!row.mutable || !row.membership) continue;
          const id = row.membership.replace(/[{}]/g, "");
          const membership = !this.dataManagerCtx.isWorkspaceID(id)
            ? "unavailable"
            : id === currentWorkspaceId
            ? "current"
            : "other";
          const { selected, hidden, hiddenByOwner } = row;
          const action = workspaceVisibility(membership, {
            selected,
            hidden,
            hiddenByOwner,
          });
          if (action === "show") show.push(row.ref);
          if (action === "hide") hide.push(row.ref);
        }
        if (!currentWorkspace()) return;
        this.session.apply(view.cursor, hide, show);
      } catch (error) {
        // A lazy restore invalidates the observation, not the admission.
        // The next Ready refreshes it. Core handles retirement if a write
        // was already underway.
        if (this.session.restoreEpoch !== epoch) return;
        // Even reading a rejected value can throw. Do not let diagnostics
        // delay release or include an exception, tab or workspace identifier.
        this.session.close();
        let reason = "UNKNOWN";
        try {
          const code: unknown = (error as Error)?.message;
          if (
            typeof code === "string" && [
              "STALE",
              "BUSY",
              "DENIED",
              "INVALID",
              "APPLY_FAILED",
              "RESOURCE_CONFLICT",
              "RETIRED",
              "RESYNC_REQUIRED",
            ].includes(code)
          ) reason = code;
        } catch {
          // Keep the fixed category.
        }
        logWorkspace(
          "error",
          "[Workspaces] Visibility session unavailable",
          reason,
        );
      }
      return;
    }

    // Check Tabs visibility
    const tabs = globalThis.gBrowser.tabs as Array<
      XULElement | undefined | null
    >;
    for (const [index, tab] of tabs.entries()) {
      if (!tab) continue;
      if (!this.visibilityUnclaimed(tab)) continue;
      // Missing membership can be assigned. Unknown membership is still
      // user data and may become readable after repair or a later version.
      const workspaceId = this.getWorkspaceIdFromAttribute(tab);
      if (!workspaceId) {
        if (!this.canRefresh(epoch)) return;
        if (
          !tab.isConnected || tab.ownerDocument !== document ||
          tab.hasAttribute("closing") || globalThis.gBrowser.tabs[index] !== tab
        ) continue;
        if (tab.hasAttribute(WORKSPACE_TAB_ATTRIBUTION_ID)) continue;
        if (tab.hasAttribute("hidden")) continue;
        this.setWorkspaceIdToAttribute(tab, currentWorkspaceId);
      }

      if (!workspaceId || workspaceId === currentWorkspaceId) {
        globalThis.gBrowser.showTab(tab);
      } else {
        globalThis.gBrowser.hideTab(tab);
      }
    }

    // Do not hide a wrapper around a recovered orphan tab.
    const visible = (tab: XULElement) => {
      const id = this.getWorkspaceIdFromAttribute(tab);
      return id ? id === currentWorkspaceId : !tab.hidden;
    };
    const tabGroups = globalThis.gBrowser.tabGroups;
    for (const group of tabGroups) {
      const hasVisibleTabInGroup = (group.tabs as Array<XULElement>)
        .some(visible);
      group.style.display = hasVisibleTabInGroup ? "" : "none";
    }

    // Hide split view wrappers that have no visible tabs, show those that do
    const splitViewWrappers = document.querySelectorAll(
      "tab-split-view-wrapper",
    );
    for (const wrapper of splitViewWrappers) {
      const children = Array.from(wrapper.children) as Element[];
      const hasVisibleTabInWrapper = children.some(
        (child) => {
          if (child.tagName !== "tab") return false;
          return visible(child as XULElement);
        },
      );
      (wrapper as HTMLElement).style.display = hasVisibleTabInWrapper
        ? ""
        : "none";
    }
  }

  /**
   * Get workspaceId from tab attribute.
   * @param tab The tab.
   * @returns The workspace id.
   */
  getWorkspaceIdFromAttribute(tab: XULElement): TWorkspaceID | null {
    const raw = tab.getAttribute(WORKSPACE_TAB_ATTRIBUTION_ID);
    if (!raw) {
      return null;
    }
    const clean = raw.replace(/[{}]/g, "");
    const parseResult = zWorkspaceID.decode(clean);
    if (!isRight(parseResult)) {
      logWorkspace(
        "warn",
        "WorkspacesTabManager: invalid workspace id format",
      );
      return null;
    }
    const wsId = parseResult.right;
    if (!this.dataManagerCtx.isWorkspaceID(wsId)) {
      logWorkspace(
        "warn",
        "WorkspacesTabManager: workspace id not found in store",
      );
      return null;
    }
    return wsId;
  }

  /**
   * Set workspaceId to tab attribute.
   * @param tab The tab.
   * @param workspaceId The workspace id.
   */
  setWorkspaceIdToAttribute(tab: XULElement, workspaceId: TWorkspaceID) {
    tab.setAttribute(WORKSPACE_TAB_ATTRIBUTION_ID, workspaceId);
  }

  /**
   * Reuse a tracked native replacement only when its authoritative browsing
   * context matches the workspace. A replacement with missing or mismatched
   * origin attributes is replaced before it is removed, so Firefox never sees
   * an empty window and creates another keep-alive tab during this handler.
   */
  private reuseOrReplaceTrackedReplacement(
    replacement: XULElement | null,
    workspaceId: TWorkspaceID,
    select: boolean,
  ): XULElement | null {
    const epoch = this.session?.restoreEpoch;
    const browser = globalThis.gBrowser;
    const opener = browser.selectedTab;
    // Opening the correction may synchronously navigate the native tab.
    // Its URL and userTypedValue need not reflect that request yet.
    const nativeLoad = replacement && browser.floorpTabLoadToken?.(replacement);
    const nativeCurrent = () =>
      !replacement || (nativeLoad !== null &&
        browser.floorpTabLoadToken?.(replacement) === nativeLoad);
    const container = () =>
      this.dataManagerCtx.getRawWorkspace(workspaceId)?.userContextId ?? 0;
    const expected = container();
    const current = () =>
      this.dataManagerCtx.getSelectedWorkspaceID() === workspaceId &&
      container() === expected && this.canRefresh(epoch);
    if (!current() || !nativeCurrent()) return null;
    // Only the TabOpen listener may assign the original membership. Opening
    // in the background prevents Gecko selecting an independently claimed
    // tab on the way back from TabOpen.
    const workspaceTab =
      replacement && this.tabHasOriginUserContextId(replacement, expected)
        ? replacement
        : this.openWorkspaceTab(workspaceId, opener).tab;
    const initialLoad = browser.floorpTabLoadToken?.(workspaceTab);
    const sameLoad = () =>
      initialLoad !== null &&
      browser.floorpTabLoadToken?.(workspaceTab) === initialLoad;
    const usable = () =>
      this.unclaimedReplacement(workspaceTab, workspaceId) &&
      this.tabHasOriginUserContextId(workspaceTab, expected) && current() &&
      sameLoad();
    if (!usable() || !nativeCurrent() || browser.selectedTab !== opener) {
      return null;
    }
    if (select) {
      if (
        !this.selectForEmptyWorkspace(
          workspaceTab,
          opener,
          workspaceId,
          workspaceId,
          workspaceId,
          epoch,
        )
      ) return null;
    } else if (
      this.resolveSwitchTab(workspaceTab, workspaceId) !== workspaceTab
    ) {
      return null;
    }
    // Recheck both sides after selection and any intervening ownership reads.
    const discard = replacement && replacement !== workspaceTab &&
      this.unclaimedReplacement(replacement, workspaceId);
    const valid = () =>
      usable() && (!select || browser.selectedTab === workspaceTab);
    if (!valid() || !nativeCurrent()) return null;
    // The final read of the corrected tab may itself have allowed an
    // independent owner to pin, hide or reassign the native one.
    const stillDisposable = discard &&
      this.unclaimedReplacement(replacement, workspaceId);
    if (
      !this.canRefresh(epoch) || !sameLoad() || !nativeCurrent() ||
      (select && browser.selectedTab !== workspaceTab)
    ) return null;
    if (!stillDisposable) return workspaceTab;

    const wasSuppressingTabClose = this.suppressTabCloseHandling;
    this.suppressTabCloseHandling = true;
    try {
      globalThis.gBrowser.removeTab(replacement);
    } finally {
      this.suppressTabCloseHandling = wasSuppressingTabClose;
    }
    return valid() ? workspaceTab : null;
  }

  private tabHasOriginUserContextId(
    tab: XULElement,
    expectedUserContextId: number,
  ): boolean {
    try {
      const browser = globalThis.gBrowser.getBrowserForTab(tab);
      return hasOriginUserContextId(browser, expectedUserContextId);
    } catch {
      logWorkspace(
        "error",
        "[WorkspacesTabManager] Failed to inspect tab origin attributes",
      );
      return false;
    }
  }

  // Resolving a destination must not show a tab, create a replacement,
  // or change the default. A populated but protected workspace is not empty.
  private deletionDestination(
    workspaceId: TWorkspaceID,
    fallbackWorkspaceId?: TWorkspaceID,
  ) {
    const defaultId = this.dataManagerCtx.getDefaultWorkspaceID();
    const target = defaultId === workspaceId ? fallbackWorkspaceId : defaultId;
    if (
      !target || target === workspaceId ||
      !this.dataManagerCtx.isWorkspaceID(target)
    ) return null;
    const first = globalThis.gBrowser.tabs.find((tab) =>
      this.getWorkspaceIdFromAttribute(tab) === target
    );
    if (!first) return { target, tab: null };
    const tab = this.resolveSwitchTab(first, target, "alternate");
    return tab ? { target, tab } : null;
  }

  // Gecko can unsplit and close the other pane (about:opentabs) after
  // removing one member. Never extend a delete to another workspace.
  public hasMixedSplit(workspaceId: TWorkspaceID) {
    const members = new Set(workspaceTabs(workspaceId));
    for (const tab of members) {
      if (!this.everyPane(tab, (pane) => members.has(pane))) return true;
    }
    return false;
  }

  public canLeaveForDeletion(
    workspaceId: TWorkspaceID,
    fallbackWorkspaceId?: TWorkspaceID,
  ) {
    return !this.hasMixedSplit(workspaceId) &&
      (this.dataManagerCtx.getSelectedWorkspaceID() !== workspaceId ||
        this.deletionDestination(workspaceId, fallbackWorkspaceId) !== null);
  }

  /**
   * Runs `fn` with the workspace-empty tab-close logic suppressed.
   *
   * Closing the last tab of the current workspace normally creates a
   * replacement tab or closes the window. Restore and cleanup paths remove tabs
   * in bulk and must not trigger that.
   */
  public runWithTabCloseSuppressed<T>(fn: () => T): T {
    const wasSuppressing = this.suppressTabCloseHandling;
    this.suppressTabCloseHandling = true;
    try {
      return fn();
    } finally {
      this.suppressTabCloseHandling = wasSuppressing;
    }
  }

  /**
   * Remove tab by workspace id.
   * @param workspaceId The workspace id.
   * @param fallbackWorkspaceId Optional fallback workspace id used when
   * deleting the current/default workspace.
   */
  public removeTabByWorkspaceId(
    workspaceId: TWorkspaceID,
    fallbackWorkspaceId?: TWorkspaceID,
    canClose?: (tab: XULElement, index: number) => boolean,
  ): boolean {
    if (!this.ownsTabVisibility()) return false;
    const browser = globalThis.gBrowser;
    const session = this.session;
    const tabs = browser.tabs;
    let selection = browser.selectedTab;
    let epoch = session?.restoreEpoch;
    const stillSelected = () =>
      !session ||
      (this.canRefresh(epoch) && browser.selectedTab === selection);
    const tabsToRemove = [];

    for (const tab of tabs) {
      const tabWorkspaceId = this.getWorkspaceIdFromAttribute(tab);
      if (tabWorkspaceId === workspaceId) {
        tabsToRemove.push(tab);
      }
    }

    if (tabsToRemove.length === 0) return true;

    // Suppress handleTabClose workspace-empty logic so that closing tabs
    // during workspace deletion does not create spurious replacement tabs
    // or switch workspaces unexpectedly (fixes #2247).
    this.suppressTabCloseHandling = true;
    try {
      const currentWorkspaceId = this.dataManagerCtx.getSelectedWorkspaceID();
      if (workspaceId === currentWorkspaceId) {
        let offered;
        try {
          offered = session?.captureMove();
        } catch {
          return false;
        }
        const destination = this.deletionDestination(
          workspaceId,
          fallbackWorkspaceId,
        );
        if (!destination || !this.ownsTabVisibility() || !stillSelected()) {
          return false;
        }
        const { target, tab } = destination;
        // A viable destination at menu time can be claimed by a native
        // TabOpen or TabShow listener. Leave the source tabs untouched
        // unless the same workspace still owns the final selection.
        if (!tab && !this.selectNewWorkspaceTab(target)) return false;
        const next = tab ?? browser.selectedTab;
        if (!tab) selection = next;
        const current = () =>
          this.dataManagerCtx.getSelectedWorkspaceID() === workspaceId &&
          this.ownsTabVisibility() && stillSelected();
        if (
          !current() || this.resolveSwitchTab(next, target) !== next ||
          !current() || !this.revealBeforeSelection(next, target) || !current()
        ) return false;
        if (tab) {
          if (session) {
            if (!this.selectObservedMember(tab, target, offered, current)) {
              return false;
            }
            // A completed lazy selection can advance the restore epoch.
            epoch = session.restoreEpoch;
          } else {
            browser.selectedTab = next;
          }
          selection = next;
        }
        if (
          !current() || browser.selectedTab !== next ||
          this.resolveSwitchTab(next, target) !== next || !stillSelected()
        ) return false;
        this.dataManagerCtx.setCurrentWorkspaceID(target);
        this.updateTabsVisibility();
      }

      // TabSelect can move a member synchronously. Validate the whole
      // original set before the first irreversible close, then each split
      // again after any callbacks from the preceding close.
      const members = new Set(tabsToRemove);
      const safeToClose = (tab: XULElement) =>
        this.everyPane(
          tab,
          (pane) =>
            members.has(pane) && pane.isConnected &&
            pane.ownerDocument === document &&
            this.getWorkspaceIdFromAttribute(pane) === workspaceId,
        );
      if (!tabsToRemove.every(safeToClose)) return false;
      for (let i = tabsToRemove.length - 1; i >= 0; i--) {
        const tab = tabsToRemove[i];
        // Selection, TabClose and unload handlers can synchronously revoke
        // this owner, move a tab, or change what was saved for the next tab.
        if (
          !this.ownsTabVisibility() || !tab.isConnected ||
          this.getWorkspaceIdFromAttribute(tab) !== workspaceId ||
          (canClose && !canClose(tab, i)) ||
          !safeToClose(tab) || !stillSelected() ||
          (session && tab === selection)
        ) return false;
        try {
          globalThis.gBrowser.removeTab(tab);
          if (
            tab.isConnected && !tab.hasAttribute("closing") &&
            globalThis.gBrowser.tabs.includes(tab)
          ) return false;
        } catch {
          logWorkspace("error", "Error removing tab");
          return false;
        }
      }
      // A cancelled close or a new tab must not be orphaned by deletion.
      return this.ownsTabVisibility() &&
        !globalThis.gBrowser.tabs.some((tab) =>
          !tab.hasAttribute("closing") &&
          this.getWorkspaceIdFromAttribute(tab) === workspaceId
        );
    } finally {
      this.suppressTabCloseHandling = false;
    }
  }

  // addTab dispatches TabOpen synchronously. Observe the initial browser
  // before a listener can queue a different load, even if currentURI still
  // reports about:blank. Recheck this admission immediately before the
  // caller supplies its first navigation or archived history.
  public openBlankMember(
    workspaceId: TWorkspaceID,
    userContextId: number,
    open: () => XULElement,
    allowed: () => boolean,
  ) {
    const browser = globalThis.gBrowser;
    const opener = browser.selectedTab;
    const from = this.dataManagerCtx.getSelectedWorkspaceID();
    const session = this.session;
    const epoch = session?.restoreEpoch;
    const current = () =>
      allowed() && this.dataManagerCtx.getSelectedWorkspaceID() === from &&
      browser === globalThis.gBrowser && browser.selectedTab === opener &&
      this.canRefresh(epoch);
    if (!current()) return;

    const loads = new WeakMap<XULElement, object | undefined>();
    const opening = (event: Event) => {
      if (!event.isTrusted || !event.target) return;
      const tab = event.target as XULElement;
      const token = browser.floorpTabLoadToken?.(tab);
      if (token !== null) loads.set(tab, token);
    };
    let tab: XULElement;
    try {
      globalThis.addEventListener("TabOpen", opening, true);
      if (!current()) return;
      tab = open();
    } finally {
      globalThis.removeEventListener("TabOpen", opening, true);
    }
    if (!tab || !loads.has(tab) || !current()) return;
    const usable = (id: TWorkspaceID) =>
      this.unclaimedReplacement(tab, id, null) &&
      this.tabHasOriginUserContextId(tab, userContextId) &&
      browser.getBrowserForTab(tab).currentURI?.spec === "about:blank" &&
      current() && browser.floorpTabLoadToken?.(tab) === loads.get(tab);
    // Never retry an unconfirmed initial assignment from the TabOpen handler.
    if (!usable(from)) return;
    if (session) {
      const view = session.observe();
      const index = browser.tabs.indexOf(tab);
      const row = view.tabs[index];
      if (
        !row?.mutable || row.membership?.replace(/[{}]/g, "") !== from ||
        !usable(from) || browser.tabs[index] !== tab
      ) return;
      const accepted = from === workspaceId
        ? session.canMoveMember(view.cursor, index, row.ref)
        : session.moveMember(view.cursor, index, row.ref, workspaceId);
      if (!accepted) return;
    } else if (from !== workspaceId) {
      this.setWorkspaceIdToAttribute(tab, workspaceId);
    }
    if (usable(workspaceId)) {
      return { tab, current: () => usable(workspaceId) };
    }
  }

  private openWorkspaceTab(
    workspaceId: TWorkspaceID,
    opener: XULElement,
    url?: string,
  ) {
    const targetURL = url ??
      Services.prefs.getStringPref("browser.startup.homepage");

    // Look up workspace's container to create the tab in the correct context.
    // Without this, replacement tabs for container workspaces are created in
    // the default container, causing proxy/VPN tabs to stop working (#2193).
    const workspace = this.dataManagerCtx.getRawWorkspace(workspaceId);
    const userContextId = workspace?.userContextId ?? 0;

    const tab = globalThis.gBrowser.addTab(targetURL, {
      skipAnimation: true,
      inBackground: true,
      ownerTab: opener,
      userContextId: userContextId > 0 ? userContextId : undefined,
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    });
    return { tab, userContextId };
  }

  private selectNewWorkspaceTab(
    workspaceId: TWorkspaceID,
    url?: string,
  ): boolean {
    const epoch = this.session?.restoreEpoch;
    const browser = globalThis.gBrowser;
    const opener = browser.selectedTab;
    const from = this.dataManagerCtx.getSelectedWorkspaceID();
    // Foreground addTab would select after TabOpen even if a listener
    // hid the new tab. Preserve its opener but defer selection until the
    // tab and the original command can both be revalidated.
    const { tab, userContextId } = this.openWorkspaceTab(
      workspaceId,
      opener,
      url,
    );
    const inherited = tab.hasAttribute(WORKSPACE_TAB_ATTRIBUTION_ID)
      ? from
      : null;
    if (
      !this.selectForEmptyWorkspace(
        tab,
        opener,
        from,
        workspaceId,
        inherited,
        epoch,
      )
    ) return false;
    if (userContextId > 0) {
      tab.setAttribute("usercontextid", String(userContextId));
    }
    return true;
  }

  // Native selection may synchronously restore a different record under the
  // same tab. Bind the original admission and compare again after TabSelect.
  private selectForEmptyWorkspace(
    tab: XULElement,
    opener: XULElement,
    from: TWorkspaceID,
    to: TWorkspaceID,
    inherited: TWorkspaceID | null,
    epoch: number | undefined,
  ): boolean {
    const browser = globalThis.gBrowser;
    const current = (selected: XULElement) =>
      this.dataManagerCtx.getSelectedWorkspaceID() === from &&
      !!this.dataManagerCtx.getRawWorkspace(to) && this.canRefresh(epoch) &&
      browser.selectedTab === selected && browser.tabs.includes(tab) &&
      !tab.hidden;
    if (!current(opener)) return false;
    const session = this.session;
    try {
      const capture = session?.captureMove();
      if (session && tab !== opener) {
        // The command can change both selection and membership. Keep the
        // one-use capture for the independent post-TabSelect assignment.
        if (
          !this.selectObservedMember(
            tab,
            inherited,
            () => session.observe(),
            () => current(opener),
          )
        ) return false;
      } else {
        if (this.resolveSwitchTab(tab, inherited) !== tab || !current(opener)) {
          return false;
        }
        if (!session) browser.selectedTab = tab;
      }
      if (!current(tab)) return false;
      if (!session) {
        if (this.resolveSwitchTab(tab, inherited) !== tab || !current(tab)) {
          return false;
        }
        if (inherited !== to) this.setWorkspaceIdToAttribute(tab, to);
        return true;
      }
      if (!capture) return false;
      const view = capture();
      const index = browser.tabs.indexOf(tab);
      const row = view.tabs[index];
      if (
        !row?.mutable ||
        (row.membership?.replace(/[{}]/g, "") ?? null) !== inherited ||
        !current(tab) || browser.tabs[index] !== tab
      ) return false;
      if (inherited === to) {
        return session.canMoveMember(view.cursor, index, row.ref);
      }
      return !!(inherited === null
        ? session.assignMissingMember(view.cursor, index, row.ref, to)
        : session.moveMember(view.cursor, index, row.ref, to));
    } catch (error) {
      if (!session) throw error;
      // A changed observation is not a reason to create a second tab,
      // retry an uncertain write, or revoke the entire window's session.
      logWorkspace("error", "[Workspaces] Could not assign the selected tab");
      return false;
    }
  }

  // Selecting a tab can itself show it, clear hiddenBy, and expose a split
  // sibling. Check the actual candidate after resolving last-show metadata.
  private resolveSwitchTab(
    tab: XULElement,
    expected: TWorkspaceID | null,
    mode: "exact" | "alternate" | "switch" = "exact",
  ): XULElement | undefined {
    const browser = globalThis.gBrowser;
    if (!this.session) {
      const eligible = (candidate: XULElement) =>
        candidate.isConnected && !candidate.hasAttribute("closing") &&
        (expected === null
          ? !candidate.hasAttribute(WORKSPACE_TAB_ATTRIBUTION_ID)
          : this.getWorkspaceIdFromAttribute(candidate) === expected) &&
        this.visibilityUnclaimed(candidate);
      if (eligible(tab)) return tab;
      if (mode === "exact" || expected === null) return;
      return browser.tabs.find((other) => other !== tab && eligible(other));
    }
    try {
      const index = browser.tabs.indexOf(tab);
      const view = this.session.observe();
      const row = view.tabs[index];
      if (!row || browser.tabs[index] !== tab) return;
      if (expected === null) {
        return row.mutable && !tab.hasAttribute(WORKSPACE_TAB_ATTRIBUTION_ID)
          ? tab
          : undefined;
      }
      const member = (candidate: typeof row) =>
        candidate.membership?.replace(/[{}]/g, "") === expected;
      if (!member(row) || !this.dataManagerCtx.isWorkspaceID(expected)) return;
      // A remembered split pane or an externally claimed tab can coexist
      // with ordinary members. Resolve against one snapshot and recheck the
      // chosen member's live identity and ownership before native selection.
      if (!row.mutable && mode === "exact") return;
      const next = row.mutable
        ? index
        : view.tabs.findIndex((other) => other.mutable && member(other));
      if (next < 0) {
        // A deletion fallback must never expose native panes. Only an
        // explicit switch with no ordinary candidate can request a reveal.
        if (
          mode === "switch" &&
          this.session.revealSplit(view.cursor, index, row.ref) &&
          this.ownsTabVisibility(tab) && browser.tabs[index] === tab &&
          this.getWorkspaceIdFromAttribute(tab) === expected
        ) return tab;
        return;
      }
      if (!this.session.canMoveMember(view.cursor, next, view.tabs[next].ref)) {
        return;
      }
      return browser.tabs[next];
    } catch {
      return;
    }
  }

  // Native selection normally clears hiddenBy *after* TabShow returns.
  // Reveal an admitted ordinary tab first so a listener's new claim can
  // survive, then revalidate before moving selection. Split panes have a
  // separate reveal contract, and older Runtimes lack the single-tab path.
  private revealBeforeSelection(tab: XULElement, member: TWorkspaceID | null) {
    const browser = globalThis.gBrowser;
    if (
      !tab.hidden || !browser.floorpSingleTabVisibility ||
      ("group" in tab && tab.group) || ("splitview" in tab && tab.splitview)
    ) return true;
    const previous = browser.selectedTab;
    try {
      if (this.session && member) {
        const index = browser.tabs.indexOf(tab);
        const view = this.session.observe();
        const row = view.tabs[index];
        if (
          !row?.mutable || !row.hidden || browser.tabs[index] !== tab ||
          row.membership?.replace(/[{}]/g, "") !== member
        ) return false;
        this.session.apply(view.cursor, [], [row.ref]);
      } else {
        // An unassigned tab cannot participate in a workspace visibility
        // batch. Only the Runtime's guarded, non-recursive reveal is needed.
        browser.showTab(tab, { floorpSingleTab: true });
      }
      return !tab.hidden && this.resolveSwitchTab(tab, member) === tab &&
        browser.selectedTab === previous;
    } catch {
      return false;
    }
  }

  // Reveal invalidates the previous cursor. Preserve the original
  // identity table across that event, then let Core check and perform
  // the actual selection against a fresh observation.
  private selectObservedMember(
    tab: XULElement,
    workspaceId: TWorkspaceID | null,
    offered: ReturnType<WorkspaceSession["captureMove"]> | undefined,
    current: () => boolean,
    split?: unknown,
  ) {
    const session = this.session;
    if (!session || !offered) return false;
    try {
      const view = offered();
      const browser = globalThis.gBrowser;
      const index = browser.tabs.indexOf(tab);
      const row = view.tabs[index];
      if (!row || row.hidden) return false;
      if (split) {
        if (!workspaceId || !("splitview" in tab) || tab.splitview !== split) {
          return false;
        }
      } else if (!row.mutable) return false;
      return (
        (workspaceId === null
          ? row.membership === null &&
            !tab.hasAttribute(WORKSPACE_TAB_ATTRIBUTION_ID)
          : row.membership?.replace(/[{}]/g, "") === workspaceId &&
            this.dataManagerCtx.isWorkspaceID(workspaceId)) &&
        current() && browser.tabs[index] === tab &&
        !!session.selectMember(
          view.cursor,
          index,
          row.ref,
          split ? "split" : workspaceId === null ? "unassigned" : "member",
        )
      );
    } catch {
      // A refusal or an uncertain native effect cannot justify a second
      // selection, a new tab, or stopping the whole window.
      return false;
    }
  }

  // A hidden tab chosen by the user is an exact target. Never replace it
  // with a remembered member or a new tab, even if ownership has changed.
  public get selectHiddenTab() {
    if (!this.session) return undefined;
    return (tab: XULElement) => {
      const original = globalThis.gBrowser.selectedTab;
      const epoch = this.session?.restoreEpoch;
      if (!tab.hidden || !this.ownsTabVisibility(tab)) return;
      const workspaceId = this.getWorkspaceIdFromAttribute(tab);
      if (
        !workspaceId || this.resolveSwitchTab(tab, workspaceId) !== tab ||
        !this.canRefresh(epoch) || globalThis.gBrowser.selectedTab !== original
      ) return;
      this.changeWorkspace(workspaceId, tab);
    };
  }

  public changeWorkspace(workspaceId: TWorkspaceID, exactTab?: XULElement) {
    // Even reading a destination or resolving the last-show marker can
    // dispatch another command. Only our own selection may advance this
    // switch, and it must not cross a SessionStore restore.
    const browser = globalThis.gBrowser;
    const original = browser.selectedTab;
    let epoch = this.session?.restoreEpoch;
    const current = (expected = original) =>
      this.ownsTabVisibility() &&
      !!this.dataManagerCtx.getRawWorkspace(workspaceId) &&
      this.canRefresh(epoch) && browser.selectedTab === expected;
    if (!current()) return;
    if (
      configStore.closePopupAfterClick &&
      this.targetToolbarItem?.hasAttribute("open")
    ) {
      this.panelUITargetElement?.hidePopup();
      // Closing chrome can synchronously retire the destination. Check
      // before touching even the previous workspace's last-show marker.
      if (!current()) return;
    }

    // Persist the currently selected tab as the last-shown for the
    // previously selected workspace before switching. This ensures we can
    // restore focus when returning to that workspace instead of creating
    // a new tab each time.
    //
    // The marker must be unique per workspace: stale markers accumulate when
    // the user switches tabs within the workspace without switching
    // workspaces (the marker is only refreshed on workspace changes), which
    // made the restored selection history-dependent and seemingly random
    // (Floorp issue #2616). Remove stale markers before persisting the new
    // one, mirroring the remove-then-set pattern in updateTabsVisibility().
    try {
      const prevWorkspaceId = this.dataManagerCtx.getSelectedWorkspaceID();
      const currentlySelectedTab = globalThis.gBrowser
        .selectedTab as XULElement | null;
      if (
        currentlySelectedTab &&
        this.getWorkspaceIdFromAttribute(currentlySelectedTab) ===
          prevWorkspaceId
      ) {
        const stillSelected = () =>
          currentlySelectedTab === original &&
          this.getWorkspaceIdFromAttribute(currentlySelectedTab) ===
            prevWorkspaceId &&
          this.dataManagerCtx.getSelectedWorkspaceID() === prevWorkspaceId &&
          current();
        if (
          !stillSelected() || !this.rememberSelectedTab(
            currentlySelectedTab,
            prevWorkspaceId,
            stillSelected,
            "switch",
          )
        ) return;
      }
    } catch {
      logWorkspace(
        "debug",
        "WorkspacesTabManager: failed to persist previous workspace last-show",
      );
      if (this.session) return;
    }

    if (!current()) return;
    let expected = original;
    const session = this.session;
    let offered: ReturnType<WorkspaceSession["captureMove"]> | undefined;
    const select = (tab: XULElement, split?: unknown) => {
      const lazy = this.session && tab.hasAttribute("pending");
      if (!current()) return false;
      expected = tab;
      if (session) {
        if (
          !this.selectObservedMember(tab, workspaceId, offered, current, split)
        ) {
          return false;
        }
        // Core verified both panes, including any synchronous insertion
        // of a lazy browser for each pane, against the same wrapper.
        if (split) epoch = session.restoreEpoch;
      } else {
        browser.selectedTab = tab;
      }
      // Gecko inserts a lazy browser synchronously between TabShow and
      // TabSelect. Accept one completed Busy/Ready only across that setter.
      // A full window restore retires the session independently.
      if (
        !split && lazy && epoch !== undefined &&
        this.session?.restoreEpoch === epoch + 1 && !tab.hasAttribute("pending")
      ) epoch++;
      return current(tab);
    };
    try {
      // Priority 1: If the currently selected tab already belongs to the
      // target workspace, keep it.  This preserves SessionStore's correct
      // startup selection and avoids overriding it with the first tab in
      // DOM order (which is a pinned tab after restore, causing #2053).
      const currentTab = globalThis.gBrowser.selectedTab as XULElement | null;
      const currentTabInTargetWorkspace = currentTab &&
        this.getWorkspaceIdFromAttribute(currentTab) === workspaceId;

      if (session && (exactTab || !currentTabInTargetWorkspace)) {
        try {
          offered = session.captureMove();
        } catch {
          return;
        }
        if (!current()) return;
      }
      if (exactTab) {
        // Hiding the popup and saving the previous marker may have
        // synchronously invalidated this document, tab or visibility lease.
        if (
          !this.session || !current() || !exactTab.hidden ||
          this.resolveSwitchTab(exactTab, workspaceId) !== exactTab ||
          !current() || !this.revealBeforeSelection(exactTab, workspaceId) ||
          !select(exactTab) ||
          this.resolveSwitchTab(exactTab, workspaceId) !== exactTab
        ) return;
      } else if (currentTabInTargetWorkspace) {
        // Keep the existing selection — SessionStore (or a previous switch)
        // already chose the correct tab for this workspace.
      } else {
        // Priority 2: Use the last-shown tab for this workspace.
        // The persist step above guarantees at most one marker per
        // workspace, so this normally matches the user's last-selected tab.
        // If duplicate markers from older versions remain, pick the last
        // one in DOM order as a deterministic fallback rather than the
        // first (which made the selection history-dependent — Floorp issue
        // #2616). Note: DOM order reflects tab position, not write order;
        // it is only a deterministic fallback for legacy duplicates.
        // A restored marker may belong to a tab that has since moved.
        // Resolve only among current members, including brace-wrapped IDs
        // from older sessions. A protected member still counts as present.
        const members = workspaceTabs(workspaceId);
        const remembered = members.findLast((tab) =>
          tab.getAttribute(WORKSPACE_LAST_SHOW_ID) === workspaceId
        );
        // Priority 3: Fall back to the first tab in this workspace.
        const candidate = remembered ?? members[0];
        if (!current()) return;
        if (candidate) {
          const split = session && "splitview" in candidate
            ? candidate.splitview
            : undefined;
          const next = this.resolveSwitchTab(candidate, workspaceId, "switch");
          if (
            !next || !current() ||
            !this.revealBeforeSelection(next, workspaceId) ||
            !select(next, next === candidate ? split : undefined) ||
            this.getWorkspaceIdFromAttribute(next) !== workspaceId ||
            !this.visibilityUnclaimed(next)
          ) return;
        } else {
          // Priority 4: Claim an unattributed tab or create a new one.
          const nonWorkspaceTab = this.isThereNoWorkspaceTabs();
          if (!current()) return;
          if (nonWorkspaceTab !== true) {
            const tab = nonWorkspaceTab as XULElement;
            const from = this.dataManagerCtx.getSelectedWorkspaceID();
            if (
              !currentTab || this.resolveSwitchTab(tab, null) !== tab ||
              !current() || !this.revealBeforeSelection(tab, null) || !current()
            ) return;
            if (
              !this.selectForEmptyWorkspace(
                tab,
                currentTab,
                from,
                workspaceId,
                null,
                epoch,
              )
            ) return;
            expected = tab;
          } else {
            if (!this.selectNewWorkspaceTab(workspaceId)) return;
            expected = browser.selectedTab;
          }
        }
      }
      if (!current(expected)) return;
      this.dataManagerCtx.setCurrentWorkspaceID(workspaceId);
      this.updateTabsVisibility();
    } catch {
      if (this.session) {
        this.session.close();
        logWorkspace(
          "error",
          "[Workspaces] Could not apply workspace switch",
        );
        return;
      }
      if (!current()) return;
      logWorkspace("error", "Failed to change workspace");

      // A fallback is still a new-tab request. TabOpen and TabSelect may
      // give it another owner, hide it or focus a different tab. Do not
      // retry a refusal as an exception or assign membership unconditionally.
      let fallback: TWorkspaceID | undefined;
      try {
        if (!current()) return;
        fallback = this.dataManagerCtx.getDefaultWorkspaceID();
        if (!current() || !this.selectNewWorkspaceTab(fallback)) return;
      } catch {
        logWorkspace("error", "Critical error handling workspace change");
        try {
          if (!current()) return;
          logWorkspace("debug", "gBrowser.addTab called in changeWorkspace");
          fallback ??= this.dataManagerCtx.getSelectedWorkspaceID();
          if (
            !current() || !this.selectNewWorkspaceTab(fallback, "about:newtab")
          ) return;
        } catch {
          logWorkspace("error", "Fatal error creating new tab");
          return;
        }
      }
      // Once a tab exists, a refresh failure is not a reason to open another.
      try {
        if (
          !this.ownsTabVisibility() ||
          !this.dataManagerCtx.getRawWorkspace(fallback)
        ) return;
        this.dataManagerCtx.setCurrentWorkspaceID(fallback);
        this.updateTabsVisibility();
      } catch {
        logWorkspace("error", "Could not refresh fallback workspace");
      }
    }
  }

  /**
   * Check if there is no workspace tabs.
   * @returns true if there is no workspace tabs if false, return tab.
   */
  public isThereNoWorkspaceTabs() {
    for (
      const tab of globalThis.gBrowser.tabs as Array<
        XULElement | undefined | null
      >
    ) {
      if (!tab) continue;
      if (
        !tab.hasAttribute("hidden") &&
        !tab.hasAttribute(WORKSPACE_TAB_ATTRIBUTION_ID)
      ) {
        return tab;
      }
    }
    return true;
  }

  private moveMembers(
    workspaceId: TWorkspaceID,
    from: TWorkspaceID,
    tabs: XULElement[],
    offered?: ReturnType<WorkspaceSession["captureMove"]>,
  ) {
    const browser = globalThis.gBrowser;
    const valid = () =>
      this.ownsTabVisibility() &&
      this.dataManagerCtx.isWorkspaceID(workspaceId);
    if (from === workspaceId || !valid() || !tabs.length) return false;
    const session = this.session;
    let view;
    try {
      view = offered ? offered() : session?.observe();
    } catch {
      return false;
    }
    const observed = view;
    const indices = new Map(browser.tabs.map((tab, index) => [tab, index]));
    const canMove = (tab: XULElement) => {
      const index = indices.get(tab);
      if (
        index === undefined || browser.tabs[index] !== tab ||
        !tab.isConnected || tab.hasAttribute("closing") ||
        ("closing" in tab && tab.closing) || !this.ownsTabVisibility(tab) ||
        this.getWorkspaceIdFromAttribute(tab) !== from
      ) return false;
      if (!session) return this.visibilityUnclaimed(tab);
      const row = observed?.tabs[index];
      try {
        return !!observed && !!row &&
          row.membership?.replace(/[{}]/g, "") === from &&
          session.canMoveMember(observed.cursor, index, row.ref);
      } catch {
        return false;
      }
    };
    if (!tabs.every(canMove)) return false;

    // Native selection implicitly shows a tab. Find an eligible replacement
    // outside the entire move before modifying even the first membership.
    const selected = browser.selectedTab;
    const moving = new Set(tabs);
    const replace = moving.has(selected);
    let replacement: XULElement | undefined;
    if (replace) {
      const remaining = browser.tabs.filter((tab) =>
        !moving.has(tab) && this.getWorkspaceIdFromAttribute(tab) === from
      );
      // The selection capability never implicitly reveals a hidden tab.
      // Reject before moving anything if no visible replacement remains.
      replacement = remaining.find((tab) =>
        (!session || !tab.hidden) && canMove(tab)
      );
      if (remaining.length && !replacement) return false;
    }

    for (const tab of tabs) {
      // A move event can synchronously retire the owner or close another tab.
      if (!valid() || !canMove(tab)) return false;
      if (session) {
        const index = indices.get(tab);
        if (!observed || index === undefined) return false;
        try {
          if (
            !session.moveMember(
              observed.cursor,
              index,
              observed.tabs[index].ref,
              workspaceId,
            )
          ) return false;
        } catch {
          return false;
        }
      } else {
        this.setWorkspaceIdToAttribute(tab, workspaceId);
      }
      globalThis.dispatchEvent(
        new CustomEvent(WORKSPACE_TAB_MOVED_EVENT, {
          detail: { tab, fromWorkspaceId: from },
        }),
      );
    }
    if (!valid() || browser.selectedTab !== selected) return false;
    if (!replace) return true;
    if (replacement) {
      if (!canMove(replacement)) return false;
      if (session) {
        // Keep the cursor from before the first move. Only an untouched
        // member of that observation can replace the old selection.
        const index = indices.get(replacement);
        if (!observed || index === undefined) return false;
        try {
          return !!session.selectMember(
            observed.cursor,
            index,
            observed.tabs[index].ref,
          );
        } catch {
          // Earlier membership writes may already be committed. Neither
          // repeat them nor force another selection on an unknown result.
          return false;
        }
      }
      browser.selectedTab = replacement;
    } else {
      this.changeWorkspace(this.dataManagerCtx.getDefaultWorkspaceID());
    }
    return true;
  }

  moveTabToWorkspace(workspaceId: TWorkspaceID, tab: XULElement) {
    if (!this.ownsTabVisibility(tab)) return;
    const from = this.getWorkspaceIdFromAttribute(tab);
    if (from) this.moveMembers(workspaceId, from, [tab]);
  }

  // A submenu can outlive both the context tab and its controller. Do not
  // retain closed tabs through dormant menu nodes or retarget a stale command.
  public captureTabContextMove() {
    const context = globalThis.TabContextMenu.contextTab;
    if (!context || !this.ownsTabVisibility(context)) return null;
    const from = this.getWorkspaceIdFromAttribute(context);
    if (!from) return null;
    const target = new WeakRef(context);
    const multi = context.multiselected;
    const original = (multi ? globalThis.gBrowser.selectedTabs : [context])
      .map((tab) => new WeakRef(tab));
    // Restoration can replace a member or its fallback in place while the
    // menu is open. Core checks the original identities against a fresh
    // observation so unrelated visibility refreshes don't stale the command.
    let offered;
    try {
      offered = this.session?.captureMove();
    } catch {
      return null;
    }
    let used = false;
    return (workspaceId: TWorkspaceID) => {
      if (used || !this.ownsTabVisibility()) return;
      used = true;
      const current = globalThis.TabContextMenu.contextTab;
      if (
        !current || current !== target.deref() ||
        current.multiselected !== multi
      ) return;
      const tabs = multi ? [...globalThis.gBrowser.selectedTabs] : [current];
      if (
        !tabs.includes(current) || tabs.length !== original.length ||
        !tabs.every((tab, i) => tab === original[i].deref())
      ) return;
      if (
        this.moveMembers(workspaceId, from, tabs, offered) &&
        this.ownsTabVisibility()
      ) {
        this.updateTabsVisibility();
      }
    };
  }

  /**
   * Returns target toolbar item.
   * @returns The target toolbar item.
   */
  private get targetToolbarItem(): XULElement | undefined | null {
    return document?.querySelector("#workspaces-toolbar-button") as
      | XULElement
      | null
      | undefined;
  }

  /**
   * Returns panel UI target element.
   * @returns The panel UI target element.
   */
  private get panelUITargetElement():
    | PanelMultiViewParentElement
    | undefined
    | null {
    return document?.querySelector("#customizationui-widget-panel") as
      | PanelMultiViewParentElement
      | null
      | undefined;
  }

  private getMaybeSelectedWorkspacebyVisibleTabs(): TWorkspaceID | null {
    const tabs = (globalThis.gBrowser.visibleTabs as XULElement[]).slice(0, 10);
    const workspaceIdCounts = new Map<TWorkspaceID, number>();

    for (const tab of tabs) {
      const workspaceId = this.getWorkspaceIdFromAttribute(tab);
      if (workspaceId) {
        workspaceIdCounts.set(
          workspaceId,
          (workspaceIdCounts.get(workspaceId) || 0) + 1,
        );
      }
    }

    let mostFrequentId: TWorkspaceID | null = null;
    let maxCount = 0;

    workspaceIdCounts.forEach((count, id) => {
      if (count > maxCount) {
        maxCount = count;
        mostFrequentId = id;
      }
    });

    return mostFrequentId;
  }
}
