// SPDX-License-Identifier: MPL-2.0

import { WORKSPACE_ID, workspaceSplit } from "./WorkspaceSplit.ts";
import { TabVisibilityLease } from "./TabVisibilityLease.ts";
import type {
  TabVisibilityClaim,
  TabVisibilityOwner,
} from "./TabVisibilityLease.types.ts";

// Per-document trial bounds. Missing events invalidate the observation.
const MAX_EVENTS = 64;
const MAX_AGE = 30000;
const MAX_TABS = 4096;
// SessionStore's startup promises stay resolved across later restores. A
// session opened by a Busy listener has already missed that notification.
// Core records only readiness, never a serialized window or its tab data.
interface RestoreState {
  registered: boolean;
  phase: "ready" | "restoring" | "busy";
  epoch: number;
  retirement: AbortController;
  identified: WeakSet<XULElement>;
}
const restores = new WeakMap<Document, RestoreState>();

export function isTabRestoreReady(win: Window): boolean {
  const state = restores.get(win.document);
  return state?.registered === true && state.phase === "ready";
}

export function trackTabRestore(win: Window) {
  const doc = win.document;
  if (restores.has(doc)) return;
  // Window registration can re-enter through another startup notification.
  // Reserve the document first, without granting observation or visibility.
  const state: RestoreState = {
    registered: false,
    phase: "ready",
    epoch: 0,
    retirement: new AbortController(),
    identified: new WeakSet<XULElement>(),
  };
  restores.set(doc, state);
  let detached = false;
  let watchingHide = false;
  const update = (event: Event) => {
    if (detached || event.target !== win || win.document !== doc) return;
    if (event.type === "SSWindowRestoring") {
      // Gecko announces a full replacement before Busy. Close admission
      // in capture, before an earlier listener can reuse the old cursor.
      // Nested work within Busy gets no second Busy, only the outer Ready.
      if (state.phase === "ready") {
        state.phase = "restoring";
        state.epoch++;
      }
    } else if (event.type === "SSWindowStateBusy") {
      // A lazy tab may send Busy directly. Count a full restore only once.
      if (state.phase !== "restoring") state.epoch++;
      state.phase = "busy";
    } else if (state.phase === "busy") {
      state.phase = "ready";
    }
  };
  const onHide = (event: Event) => {
    // The same outer window can host a replacement chrome document.
    // Ignore content navigation and notifications from other documents.
    if (event.isTrusted && event.target === doc) detach();
  };
  const detach = () => {
    if (detached) return;
    detached = true;
    state.registered = false;
    // Release owned hides while the departing tab strip still exists.
    // Cancel pending sessions too, even if startup never finishes.
    state.retirement.abort();
    // A failed registration may have missed Busy or left a listener behind.
    // Keep this document unavailable. A replacement gets its own tracker.
    for (
      const remove of [
        () => win.removeEventListener("SSWindowStateBusy", update, true),
        () => win.removeEventListener("SSWindowRestoring", update, true),
        () => win.removeEventListener("SSWindowStateReady", update, true),
        () => win.removeEventListener("unload", detach),
        () => {
          if (watchingHide) win.removeEventListener("pagehide", onHide, true);
        },
      ]
    ) {
      try {
        remove();
      } catch {
        // Invalidate before removal so even a surviving Ready is inert.
      }
    }
  };
  try {
    win.addEventListener("SSWindowStateBusy", update, true);
    win.addEventListener("SSWindowRestoring", update, true);
    win.addEventListener("SSWindowStateReady", update, true);
    win.addEventListener("unload", detach, { once: true });
    if (!detached) {
      watchingHide = true;
      win.addEventListener("pagehide", onHide, true);
    }
    if (win.closed || win.document !== doc) detach();
    if (!detached) state.registered = true;
  } catch (error) {
    detach();
    throw error;
  }
}

export function installTabRestoreTracking() {
  if (import.meta.env.MODE !== "dev" && import.meta.env.MODE !== "test") return;
  const { isCandidateFeatureWindow } = ChromeUtils.importESModule(
    "resource://noraneko/modules/feature-host/WindowIdentity.sys.mjs",
  ) as typeof import("./WindowIdentity.sys.mts");
  function reportUnavailable() {
    try {
      console.error("[FeatureHost] window restore tracking unavailable");
    } catch {
      // Diagnostics for one window cannot interrupt the remaining windows.
    }
  }
  const watch = (win: Window) => {
    try {
      if (isCandidateFeatureWindow(win)) trackTabRestore(win);
    } catch {
      reportUnavailable();
    }
  };
  Services.obs.addObserver((subject) => {
    if (!subject) return;
    const win = subject as unknown as Window;
    let listening = true;
    const loaded = () => {
      if (listening) watch(win);
    };
    try {
      if (win.closed) return;
      win.addEventListener("load", loaded, { once: true });
    } catch {
      listening = false;
      try {
        win.removeEventListener("load", loaded);
      } catch {
        // A closing window may retain a partially registered listener.
      }
      reportUnavailable();
    }
  }, "domwindowopened");
  Services.obs.addObserver((subject) => {
    if (subject) watch(subject as unknown as Window);
  }, "browser-delayed-startup-finished");
  const windows = Services.wm.getEnumerator("navigator:browser");
  while (windows.hasMoreElements()) {
    watch(windows.getNext() as unknown as Window);
  }
}

const EVENTS = [
  "TabOpen",
  "TabClose",
  "TabMove",
  "TabSelect",
  "TabHide",
  "TabShow",
  "TabPinned",
  "TabUnpinned",
  "SSTabRestoring",
  "SSTabRestored",
];

// Core-only QA entry point. Neither a tab session nor a feature can choose
// the owner. Assignments never leave the current normal document.
export function configureTabVisibilityForTests(
  win: Window,
  candidates: readonly string[],
  preferred: string | null,
  expectedRevision: number,
) {
  if (import.meta.env.MODE !== "dev" && import.meta.env.MODE !== "test") {
    throw new Error("UNAVAILABLE");
  }
  const mode = Services.prefs.getStringPref("nora.startup.mode", "");
  if (mode !== "dev" && mode !== "test") throw new Error("UNAVAILABLE");
  const { isEligibleFeatureWindow } = ChromeUtils.importESModule(
    "resource://noraneko/modules/feature-host/WindowIdentity.sys.mjs",
  ) as typeof import("./WindowIdentity.sys.mts");
  const { featureRecovery } = ChromeUtils.importESModule(
    "resource://noraneko/modules/FeatureRecovery.sys.mjs",
  ) as typeof import("../FeatureRecovery.sys.mts");
  if (featureRecovery.blocked || !isEligibleFeatureWindow(win)) {
    throw new Error("UNAVAILABLE");
  }
  return TabVisibilityLease.forDocument(win.document).configure(
    candidates,
    preferred,
    expectedRevision,
  );
}

type Tab = XULElement & {
  closing?: boolean;
  pinned?: boolean;
  splitview?: XULElement & { tabs: Tab[] };
  group?: unknown;
  linkedBrowser?: { _sharingState?: { webRTC?: { sharing?: unknown } } };
};
interface Admission {
  eligible(): boolean;
  uuid(): string;
  now(): number;
  signal: AbortSignal;
  onClose?(): void;
  initialVisibilityCandidates?: readonly string[];
  allowWorkspaceMoves?: boolean;
  waitForRestore?: boolean;
  deadline?: number;
  lookup?: {
    (tab: XULElement, unclaimed?: boolean): string | null;
    active?(): boolean;
    assigned?(tab: XULElement): boolean;
    captureHide?(
      tab: XULElement,
      token: string,
    ): (current: string | null) => boolean;
  };
}

interface Change {
  event: string;
  revision: number;
  origin: string;
  time: number;
}

// Core constructs Admission. Neither the window nor this factory is a
// capability exported to a feature process. The bridge carries opaque refs.
export async function openTabSession(
  win: Window,
  owner: TabVisibilityOwner,
  admission: Admission,
) {
  const doc = win.document;
  const { signal, deadline = 10000 } = admission;
  const budget = Math.min(deadline, 15000);
  const started = admission.now();
  const epoch = admission.uuid();
  const workspaceMoves = owner.featureId === "workspaces" &&
    admission.allowWorkspaceMoves === true;
  let retired = false;
  let restoringTab = false;
  let claim: TabVisibilityClaim | undefined;
  const owned = new Map<Tab, {
    membership: string;
    matches?: (current: string | null) => boolean;
  }>();
  let cleanupFailed = false;
  const changes: Change[] = [];
  let revision = 0;
  let lost = false;
  let applying = false;
  let observing = false;
  let expected: { tab: Tab; type: "TabShow" | "TabHide" } | undefined;
  let cursor = "";
  let refs = new WeakMap<Tab, string>();
  let observedSplits = new WeakMap<Tab, Tab["splitview"]>();
  // At most one opening can be used by the native Workspaces listener.
  // The event key must not keep a tab alive if bubbling stops early.
  let opening: WeakMap<Event, ReturnType<typeof describe>> | undefined;
  const cancelled = Promise.withResolvers<never>();
  const eligible = () =>
    win.document === doc && !win.closed && admission.eligible() &&
    win.document === doc && !win.closed;
  if (
    !eligible() || signal.aborted || !Number.isSafeInteger(deadline) ||
    deadline <= 0 || !Number.isFinite(started)
  ) {
    throw new Error("UNAVAILABLE");
  }

  // Fence a request made before a new allocation even if delayed startup
  // finishes only after the change.
  const restore = restores.get(doc);
  if (
    !restore?.registered ||
    (restore.phase !== "ready" && !admission.waitForRestore)
  ) {
    throw new Error("NOT_READY");
  }
  const restoreEpoch = () => restore.epoch;
  const restoreReady = () =>
    restore.registered && restore.phase === "ready" && !restoringTab;
  // A previously verified tab cannot fall back to DOM-only authority on
  // a failed read, even across admissions. Keep no ID or token here.
  const identified = restore.identified;
  // An explicitly ended trial supplies no more comparisons. Existing
  // ID-bound commands still fail their token check. A new observation
  // may then use the ordinary, document-local Workspaces contract.
  const comparable = (tab: XULElement, id: string | null) =>
    id !== null || !identified.has(tab) || !admission.lookup ||
    admission.lookup.active?.() === false;
  const registry = TabVisibilityLease.forDocument(doc);
  if (!registry.revision && admission.initialVisibilityCandidates) {
    registry.configure(admission.initialVisibilityCandidates, null, 0);
  }
  const assignment = registry.revision;

  // Keep the original target even if Gecko replaces its tab container.
  const detach: Array<() => void> = [];
  let waiting: PromiseWithResolvers<void> | undefined;
  function listen(
    target: EventTarget,
    type: string,
    listener: (event: Event) => void,
    options?: AddEventListenerOptions,
  ) {
    if (retired) throw new Error("RETIRED");
    detach.push(() => target.removeEventListener(type, listener));
    target.addEventListener(type, listener, options);
  }

  function close() {
    if (retired) return;
    opening = undefined;
    retired = true;
    waiting?.resolve();
    for (const remove of detach.splice(0)) {
      try {
        remove();
      } catch {
        // A detached target cannot prevent releasing the remaining resources.
      }
    }
    cancelled.reject(new Error("RETIRED"));
    try {
      if (claim) {
        changes.length = 0;
        snapshot = [];
        claim.release();
      }
    } finally {
      admission.onClose?.();
    }
  }

  // Gecko also issues Busy/Ready when inserting a single lazy browser.
  // Drop the old observation, but keep the admission for the same document.
  // SSWindowRestoring is the separate start of a full window replacement.
  function pause() {
    opening = undefined;
    if (!claim && admission.waitForRestore) {
      restoringTab = true;
      return;
    }
    if (!claim || applying) return close();
    restoringTab = true;
    lost = true;
    changes.length = 0;
    try {
      claim.pause();
    } catch {
      // The registry has already withdrawn this owner and recorded the
      // failed cleanup. Retire the remaining window and restore listeners.
      close();
    }
  }
  function resume() {
    restoringTab = false;
    waiting?.resolve();
  }

  // Install cancellation before reading the sticky native milestones.
  // Promise continuations can run before an overdue timer. In particular,
  // even a losing claim could synchronously revoke a healthy visibility owner.
  function remaining() {
    const elapsed = admission.now() - started;
    if (
      retired || signal.aborted || !(elapsed >= 0 && elapsed < budget)
    ) throw new Error("RETIRED");
    return Math.ceil(budget - elapsed);
  }
  let timer: number | undefined;
  let expire: (() => void) | undefined = close;
  try {
    listen(restore.retirement.signal, "abort", close, { once: true });
    if (restore.retirement.signal.aborted) throw new Error("RETIRED");
    listen(win, "unload", close, { once: true });
    listen(win, "SSWindowRestoring", close, { once: true });
    listen(win, "SSWindowStateBusy", pause);
    listen(win, "SSWindowStateReady", resume);
    listen(signal, "abort", close, { once: true });
    timer = win.setTimeout(() => expire?.(), remaining());
    const milestones = [
      win.delayedStartupPromise,
      win.SessionStore.promiseInitialized,
      win.SessionStore.promiseAllWindowsRestored,
    ];
    if (milestones.some((p) => typeof p?.then !== "function")) {
      throw new Error("NOT_READY");
    }
    await Promise.race([Promise.all(milestones), cancelled.promise]);
    // Only initial admission can wait. Keep the original timer, assignment
    // revision and cancellation listeners. Ready may be followed immediately
    // by another Busy, before the resumed task can acquire a lease.
    while (
      !retired && admission.waitForRestore && restore.registered &&
      !restoreReady()
    ) {
      remaining();
      waiting = Promise.withResolvers<void>();
      await waiting.promise;
      waiting = undefined;
    }
    if (retired) throw new Error("RETIRED");
    if (
      !eligible() || !restoreReady() || !win.gBrowser?.selectedTab ||
      !win.gBrowser.tabs.includes(win.gBrowser.selectedTab)
    ) throw new Error("NOT_READY");
  } catch (error) {
    void cancelled.promise.catch(() => {});
    close();
    throw error;
  } finally {
    // Only this timer loses its authority. An abort or Busy notification
    // during cancellation still applies, as does the clock check before claim.
    expire = undefined;
    if (timer !== undefined) {
      try {
        win.clearTimeout(timer);
      } catch {
        // A late callback is inert. Preserve the actual admission outcome.
      }
    }
  }
  const browser = win.gBrowser;

  function onEvent(event: Event) {
    if (retired) return;
    // Native listeners can dispatch other events before hideTab/showTab
    // returns. Attribute only the first matching notification to this owner.
    const own = expected?.tab === event.target && expected?.type === event.type;
    if (own) expected = undefined;
    // A failed show can return silently or notify without revealing the
    // tab. Keep the previous hide for Core cleanup until it is released.
    if (
      event.type === "TabClose" ||
      (event.type === "TabShow" && !(event.target as Tab).hidden)
    ) {
      owned.delete(event.target as Tab);
    }
    revision++;
    opening = undefined;
    if (cursor && !lost) {
      if (changes.length >= MAX_EVENTS) {
        lost = true;
        changes.length = 0;
      } else {
        changes.push({
          event: event.type,
          revision,
          time: admission.now(),
          origin: own ? owner.featureId : "core",
        });
      }
    }
    if (
      !workspaceMoves || event.type !== "TabOpen" || !event.isTrusted ||
      applying || observing || !restoreReady() || browser.tabs.length > MAX_TABS
    ) return;
    const tab = event.target as Tab;
    const version = revision, epoch = restoreEpoch();
    try {
      if (!ordinary(tab) || tab.hasAttribute("floorpWorkspaceId")) return;
      const row = describe(tab);
      if (
        row.mutable && row.unassigned && revision === version &&
        !retired && epoch === restoreEpoch() && restoreReady()
      ) opening = new WeakMap([[event, row]]);
    } catch {
      // A later full observation can reconsider an unreadable new tab.
    }
  }

  function ordinary(tab: Tab) {
    return tab.isConnected && tab.ownerDocument === doc && !tab.closing &&
      !tab.pinned && !tab.group && !tab.splitview &&
      !tab.hasAttribute("floorp-disablehistory") &&
      tab !== win.FirefoxViewHandler?.tab;
  }

  function mutable(tab: Tab) {
    if (!ordinary(tab)) return false;
    // A lazy restore can change exclusions during the ownership read.
    // A native refusal after that change is not a failed Core cleanup.
    const store = win.SessionStore;
    return store.getCustomTabValue(tab, "hiddenBy") === "" &&
      win.SessionStore === store && ordinary(tab);
  }

  function releaseHide(tab: Tab) {
    // Capture before a TabShow listener can synchronously hide the tab
    // again. During close the session's normal listeners are already gone.
    const container = browser.tabContainer;
    const store = win.SessionStore;
    let shown = false;
    const onShow = (event: Event) => {
      if (event.isTrusted && event.target === tab && !tab.hidden) shown = true;
    };
    try {
      container.addEventListener("TabShow", onShow, true);
      browser.showTab(tab, { floorpSingleTab: true });
    } finally {
      container.removeEventListener("TabShow", onShow, true);
    }
    if (!tab.hidden) return true;
    // A new hiddenBy alone cannot prove the old hide was ever released.
    if (
      !shown || !tab.isConnected || tab.ownerDocument !== doc ||
      win.document !== doc || win.gBrowser !== browser ||
      win.SessionStore !== store
    ) return false;
    const owner = store.getCustomTabValue(tab, "hiddenBy");
    return typeof owner === "string" && owner.length > 0;
  }

  function releaseEffects() {
    // A second pass over an emptied map cannot prove a failed reveal.
    for (const [tab, hide] of owned) {
      try {
        if (
          eligible() && win.gBrowser === browser && tab.hidden &&
          mutable(tab) && eligible() && win.gBrowser === browser &&
          (!hide.matches ||
            (hide.matches(admission.lookup?.(tab, true) ?? null) &&
              ordinary(tab) && eligible() && win.gBrowser === browser)) &&
          tab.hidden && owned.get(tab) === hide &&
          tab.getAttribute("floorpWorkspaceId") === hide.membership
        ) {
          if (!releaseHide(tab)) cleanupFailed = true;
        }
      } catch {
        cleanupFailed = true;
      }
    }
    owned.clear();
    if (cleanupFailed) throw new Error("VISIBILITY_CLEANUP_FAILED");
  }

  function live() {
    // Window access can dispatch a stop or begin a new restore. Consult
    // Core's authority after the last call out to the browser.
    return !retired && eligible() && win.gBrowser === browser &&
      !retired && !signal.aborted;
  }

  function ensureCurrent() {
    if (!live()) {
      close();
      throw new Error("RETIRED");
    }
    if (!restoreReady()) throw new Error("NOT_READY");
    if (!claim?.current) throw new Error("RESOURCE_CONFLICT");
  }

  // Gecko refuses to hide tabs sharing camera, microphone or screen.
  // Core must still be able to reveal a previously owned hidden tab.
  function canChange(tab: Tab, id: string | null) {
    return comparable(tab, id) && mutable(tab) &&
      !tab.linkedBrowser?._sharingState?.webRTC?.sharing;
  }

  function workspaceMembership(membership: string | null) {
    return membership && membership.length <= 38 &&
        WORKSPACE_ID.test(membership.replace(/^\{(.+)\}$/, "$1"))
      ? membership
      : null;
  }

  function describe(tab: Tab) {
    let ref = refs.get(tab);
    if (!ref) {
      ref = admission.uuid();
      refs.set(tab, ref);
    }
    // Identity lookup can install a foreign hiddenBy claim. Both that
    // lookup and the SessionStore ownership read can change workspace
    // membership without a tab event. Sample native state after them.
    const persistentId = admission.lookup?.(tab) ?? null;
    if (retired || signal.aborted) throw new Error("RETIRED");
    if (persistentId !== null || admission.lookup?.assigned?.(tab)) {
      identified.add(tab);
    }
    const mutable = canChange(tab, persistentId);
    const raw = tab.getAttribute("floorpWorkspaceId");
    return {
      ref,
      selected: browser.selectedTab === tab,
      hidden: !!tab.hidden,
      mutable,
      membership: workspaceMembership(raw),
      // Invalid and empty annotations are data. Only actual absence
      // authorizes an initial assignment, never a normal move.
      unassigned: raw === null,
      persistentId,
    };
  }
  let snapshot: ReturnType<typeof describe>[] = [];
  function ownedHide(tab: Tab, row: typeof snapshot[number]) {
    const hide = owned.get(tab);
    return hide && hide.membership === row.membership &&
        (!hide.matches || hide.matches(row.persistentId))
      ? hide
      : undefined;
  }
  // Restore can replace SessionStore data without replacing the DOM node
  // or sending a tab event. A TabRef alone cannot fence such a change.
  function sameIdentity(tab: Tab, index: number, unclaimed = false) {
    const expected = snapshot[index].persistentId;
    return !admission.lookup ||
      admission.lookup(tab, unclaimed) === expected;
  }
  // An ownership read can finish restoring the record under this node.
  // For tracked, mutable rows, compare the ID and owner in one record
  // before trusting the result. Leave the optional trial out of startup.
  function currentRecord(tab: Tab, row: typeof snapshot[number]) {
    if (retired || signal.aborted) throw new Error("RETIRED");
    return row.persistentId === null ||
      (admission.lookup?.(tab, row.mutable) === row.persistentId &&
        (!row.mutable ||
          (ordinary(tab) &&
            !tab.linkedBrowser?._sharingState?.webRTC?.sharing)));
  }
  let baseline = 0;
  let selectedRef: string | undefined;
  // One native command may move several tabs. Only its untouched members
  // can still use the observation. Any intervening native event invalidates
  // the remaining moves, even if the DOM later returns to its old shape.
  const moved = new Set<number>();
  function verifyCursor(value: string) {
    ensureCurrent();
    if (
      !cursor || cursor !== value || lost ||
      (changes.length && admission.now() - changes[0].time > MAX_AGE)
    ) {
      throw new Error("RESYNC_REQUIRED");
    }
  }

  function observe() {
    // A nested identity or SessionStore read cannot reset a pending
    // observation's cursor, baseline, or loss signal.
    if (observing) throw new Error("BUSY");
    observing = true;
    try {
      return readSnapshot();
    } finally {
      observing = false;
    }
  }

  function snapshotMatches(ordered: Tab[]) {
    if (
      ordered.length !== snapshot.length ||
      ordered.some((tab, i) => refs.get(tab) !== snapshot[i].ref)
    ) return false;
    ensureCurrent();
    if (admission.lookup && ordered.some((tab, i) => !sameIdentity(tab, i))) {
      return false;
    }
    ensureCurrent();
    // A later identity or ownership read can change an earlier tab without
    // an event. Finish all SessionStore reads before the final DOM check.
    const ownershipChanged = ordered.some((tab, i) =>
      lost || retired ||
      snapshot[i].mutable !== canChange(tab, snapshot[i].persistentId) ||
      !currentRecord(tab, snapshot[i])
    );
    ensureCurrent();
    const current = browser.tabs;
    const selected = browser.selectedTab;
    return !(
      ownershipChanged || current.length !== ordered.length ||
      !ordered.includes(selected) ||
      ordered.some((tab, i) => {
        const row = snapshot[i];
        const raw = tab.getAttribute("floorpWorkspaceId");
        return current[i] !== tab || !tab.isConnected ||
          tab.ownerDocument !== doc || row.selected !== (tab === selected) ||
          row.hidden !== !!tab.hidden ||
          (tab.splitview ?? undefined) !== observedSplits.get(tab) ||
          row.unassigned !== (raw === null) ||
          row.membership !== workspaceMembership(raw);
      })
    );
  }

  function readSnapshot() {
    ensureCurrent();
    if (applying || browser.tabs.length > MAX_TABS) throw new Error("BUSY");
    refs = new WeakMap();
    cursor = admission.uuid();
    lost = false;
    changes.length = 0;
    baseline = revision;
    moved.clear();
    const ordered = Array.from(browser.tabs as Tab[]);
    observedSplits = new WeakMap();
    for (const tab of ordered) {
      if (tab.splitview) observedSplits.set(tab, tab.splitview);
    }
    snapshot = ordered.map(describe);
    if (!snapshotMatches(ordered) || lost || baseline !== revision) {
      lost = true;
      throw new Error("RESYNC_REQUIRED");
    }
    selectedRef = snapshot.find((row) => row.selected)?.ref;
    return {
      epoch,
      cursor,
      revision,
      tabs: snapshot.map(({ unassigned: _unassigned, ...tab }, i) => ({
        ...tab,
        // Only this lease's original membership can justify undoing a
        // hide when its workspace disappears from the current store.
        hiddenByOwner: tab.hidden && tab.mutable && tab.membership !== null &&
          !!ownedHide(ordered[i], snapshot[i]),
      })),
    };
  }

  // Old Workspaces sessions can contain only a hidden native split in
  // the requested workspace. Reveal that existing pair on a switch only.
  // Never give either pane ordinary move, hide or close authority.
  function revealSplit(value: string, index: number, ref: string) {
    verifyCursor(value);
    const row = snapshot[index];
    const tab = browser.tabs[index] as Tab;
    const split = observedSplits.get(tab);
    if (
      applying || observing || owner.featureId !== "workspaces" ||
      !Number.isSafeInteger(index) ||
      !row?.membership || row.ref !== ref || refs.get(tab) !== ref ||
      !split || !browser.floorpShowSplitPane
    ) return false;
    const target = workspaceSplit(win, tab);
    if (
      !target || target.wrapper !== split ||
      target.membership !== row.membership.replace(/[{}]/g, "") ||
      snapshot.some((other) =>
        other.mutable &&
        other.membership?.replace(/[{}]/g, "") === target.membership
      )
    ) return false;
    const selected = snapshot.findIndex((item) => item.selected);
    if (
      browser.tabs[selected] !== browser.selectedTab ||
      refs.get(browser.selectedTab) !== snapshot[selected].ref ||
      !comparable(browser.selectedTab, snapshot[selected].persistentId) ||
      !target.panes.every((pane, i) => {
        const saved = snapshot[target.start + i];
        return saved && comparable(pane, saved.persistentId) &&
          observedSplits.get(pane) === split &&
          refs.get(pane) === saved.ref && pane.hidden === saved.hidden &&
          pane.getAttribute("floorpWorkspaceId") === saved.membership;
      })
    ) return false;

    let expectedRevision = baseline;
    applying = true;
    try {
      return target.reveal(() => {
        verifyCursor(value);
        if (admission.lookup) {
          // A native pane operation checks its own target only. Compare
          // the identity and hiddenBy of both records together before
          // revealing either sibling or the wrapper.
          const current = sameIdentity(browser.selectedTab, selected) &&
            target.panes.every((pane, i) =>
              sameIdentity(pane, target.start + i, true)
            );
          verifyCursor(value);
          if (!current) return false;
        }
        return browser.tabs.length === snapshot.length && !expected &&
          revision === expectedRevision;
      }, (pane) => {
        expected = { tab: pane, type: "TabShow" };
        expectedRevision++;
      });
    } finally {
      expected = undefined;
      applying = false;
    }
  }

  // Commit a bounded set of desired changes against the exact observed
  // topology. Do not show omitted tabs, unknown memberships or another owner's
  // hidden tabs. Native notifications can re-enter and invalidate admission.
  function apply(
    value: string,
    hide: readonly string[],
    show: readonly string[] = [],
  ) {
    verifyCursor(value);
    if (applying || observing) throw new Error("BUSY");
    if (baseline !== revision || snapshot.length !== browser.tabs.length) {
      throw new Error("STALE");
    }
    if (
      !Array.isArray(hide) || !Array.isArray(show) ||
      hide.length + show.length > snapshot.length
    ) throw new Error("INVALID");
    const hidden = new Set(hide);
    const shown = new Set(show);
    const keys = new Set([...hide, ...show]);
    if (keys.size !== hide.length + show.length) throw new Error("INVALID");
    const targets: { tab: Tab; row: typeof snapshot[number]; hide: boolean }[] =
      [];
    for (const [index, tab] of Array.from(browser.tabs as Tab[]).entries()) {
      const row = snapshot[index];
      if (JSON.stringify(describe(tab)) !== JSON.stringify(row)) {
        throw new Error("STALE");
      }
      if (!keys.delete(row.ref)) continue;
      const conceal = hidden.has(row.ref);
      if (
        (!conceal && !shown.has(row.ref)) || !row.mutable || !row.membership ||
        (conceal && row.selected)
      ) throw new Error("DENIED");
      targets.push({ tab, row, hide: conceal });
    }
    if (keys.size) throw new Error("DENIED");
    // Reading identity and SessionStore can finish a lazy restore or
    // replace the observation without changing the tab order or revision.
    verifyCursor(value);
    if (baseline !== revision) throw new Error("STALE");
    let expectedRevision = baseline;
    applying = true;
    try {
      for (const { tab, row, hide: conceal } of targets) {
        ensureCurrent();
        if (
          JSON.stringify(describe(tab)) !== JSON.stringify(row) ||
          !currentRecord(tab, row)
        ) {
          throw new Error("STALE");
        }
        // SessionStore and identity reads can synchronously retire this
        // session or dispatch native events. A post-write check is too late:
        // cleanup may already have run before this tab joins the lease.
        ensureCurrent();
        if (
          revision !== expectedRevision || row.hidden !== !!tab.hidden ||
          row.selected !== (browser.selectedTab === tab) ||
          tab.getAttribute("floorpWorkspaceId") !== row.membership
        ) throw new Error("STALE");
        if (row.hidden !== conceal) {
          expected = { tab, type: conceal ? "TabHide" : "TabShow" };
          expectedRevision++;
        }
        if (conceal) {
          // A restored hidden tab joins the lease only on a verified
          // Workspaces hide request for its current, known membership.
          if (!row.membership) throw new Error("DENIED");
          const token = row.persistentId;
          const matches = token === null
            ? undefined
            : admission.lookup?.captureHide?.(tab, token) ??
              ((current: string | null) => current === token);
          owned.set(tab, { membership: row.membership, matches });
          if (!row.hidden) {
            browser.hideTab(tab, undefined, { floorpSingleTab: true });
            if (!tab.hidden) owned.delete(tab);
          }
        } else if (row.hidden) {
          browser.showTab(tab, { floorpSingleTab: true });
        }
        ensureCurrent();
        if (expected || revision !== expectedRevision) throw new Error("STALE");
        if (!!tab.hidden !== conceal) throw new Error("APPLY_FAILED");
      }
      // A later callback can change an earlier tab's membership or ownership
      // without dispatching a tab event. Revalidate once across the window.
      if (snapshot.length !== browser.tabs.length) throw new Error("STALE");
      for (const [index, tab] of Array.from(browser.tabs as Tab[]).entries()) {
        const row = snapshot[index];
        const after = hidden.has(row.ref) ||
          (row.hidden && !shown.has(row.ref));
        if (
          JSON.stringify(describe(tab)) !==
            JSON.stringify({ ...row, hidden: after })
        ) {
          throw new Error("STALE");
        }
      }
      ensureCurrent();
      if (revision !== expectedRevision) throw new Error("STALE");
    } catch (error) {
      close();
      throw error;
    } finally {
      expected = undefined;
      applying = false;
    }
    return { revision, durability: "memory" as const };
  }

  function movable(value: string, index: number, ref: string, initial = false) {
    verifyCursor(value);
    if (
      applying || observing || revision !== baseline + moved.size ||
      !Number.isSafeInteger(index) || moved.has(index) ||
      index < 0 || index >= snapshot.length ||
      browser.tabs.length !== snapshot.length
    ) return;
    const row = snapshot[index];
    const tab = browser.tabs[index] as Tab;
    if (
      !tab || !row.mutable || row.ref !== ref ||
      (initial ? !row.unassigned : !row.membership) ||
      refs.get(tab) !== ref || !sameIdentity(tab, index) ||
      !canChange(tab, row.persistentId) ||
      !currentRecord(tab, row) ||
      tab.getAttribute("floorpWorkspaceId") !== row.membership
    ) return;
    verifyCursor(value);
    if (
      !applying && !observing && !moved.has(index) &&
      revision === baseline + moved.size && browser.tabs[index] === tab &&
      browser.tabs.length === snapshot.length && row.hidden === !!tab.hidden &&
      selectedRef && refs.get(browser.selectedTab) === selectedRef &&
      tab.getAttribute("floorpWorkspaceId") === row.membership
    ) return tab;
  }

  function validDestination(to: string) {
    return workspaceMoves && typeof to === "string" && to.length === 36 &&
      WORKSPACE_ID.test(to);
  }

  // A normal TabOpen must not trigger a full snapshot of the other tabs.
  // The native listener may consume its original event once, synchronously.
  function assignOpenedMember(event: Event, to: string) {
    const row = opening?.get(event);
    if (!row) return false;
    opening = undefined;
    if (
      !validDestination(to) || !event.currentTarget || observing || applying
    ) return false;
    const tab = event.target as Tab;
    const version = revision, epoch = restoreEpoch();
    ensureCurrent();
    if (
      refs.get(tab) !== row.ref || !canChange(tab, row.persistentId) ||
      (admission.lookup?.(tab, true) ?? null) !== row.persistentId
    ) return false;
    ensureCurrent();
    if (
      !ordinary(tab) || tab.hidden !== row.hidden ||
      row.selected !== (browser.selectedTab === tab) ||
      tab.linkedBrowser?._sharingState?.webRTC?.sharing ||
      !browser.tabs.includes(tab) || tab.hasAttribute("floorpWorkspaceId") ||
      epoch !== restoreEpoch() || version !== revision || retired ||
      signal.aborted
    ) return false;
    applying = true;
    lost = true;
    changes.length = 0;
    try {
      tab.setAttribute("floorpWorkspaceId", to);
      ensureCurrent();
      if (
        revision !== version || epoch !== restoreEpoch() ||
        tab.getAttribute("floorpWorkspaceId") !== to ||
        !browser.tabs.includes(tab)
      ) throw new Error("STALE");
      return { revision: ++revision, durability: "memory" as const };
    } catch {
      throw new Error("WRITE_OUTCOME_UNKNOWN");
    } finally {
      applying = false;
    }
  }

  // This is the legacy membership attribute only. The controller decides
  // the destination. Core owns the write and any existing visibility lease.
  function writeMembership(
    value: string,
    index: number,
    ref: string,
    to: string,
    initial: boolean,
  ) {
    if (!validDestination(to)) return false;
    const tab = movable(value, index, ref, initial);
    if (!tab) return false;
    const from = snapshot[index].membership;
    if (from?.replace(/[{}]/g, "") === to) return false;
    const carryHide = from !== null && tab.hidden &&
      ownedHide(tab, snapshot[index]);
    applying = true;
    try {
      // A synchronous stop during setAttribute must see the new membership
      // when it releases a hide. Never adopt an unowned, already hidden tab.
      if (carryHide) carryHide.membership = to;
      tab.setAttribute("floorpWorkspaceId", to);
      verifyCursor(value);
      if (
        browser.tabs[index] !== tab || revision !== baseline + moved.size ||
        tab.getAttribute("floorpWorkspaceId") !== to
      ) throw new Error("STALE");
      moved.add(index);
      revision++;
      return { revision, durability: "memory" as const };
    } catch {
      lost = true;
      if (
        carryHide && from !== null && owned.get(tab) === carryHide &&
        tab.getAttribute("floorpWorkspaceId") === from
      ) carryHide.membership = from;
      // A write may have reached native state. Do not replay it or restore
      // a previous attribute over a later user action.
      throw new Error("WRITE_OUTCOME_UNKNOWN");
    } finally {
      applying = false;
    }
  }

  try {
    remaining();
    if (!restoreReady()) throw new Error("NOT_READY");
    claim = registry.claim(
      owner,
      () => {
        try {
          releaseEffects();
        } finally {
          if (registry.revision !== assignment) close();
        }
      },
      assignment,
      owned,
    );
    if (!claim.acquire()) throw new Error("RESOURCE_CONFLICT");
    for (const name of EVENTS) {
      listen(browser.tabContainer, name, onEvent);
    }
    remaining();
    ensureCurrent();
  } catch (error) {
    close();
    throw error;
  }
  return Object.freeze({
    observe,
    revealSplit,
    apply,
    close,
    get current() {
      return live() && restoreReady() && claim?.current === true;
    },
    get restoreEpoch() {
      return restoreEpoch();
    },
    moveMember(value: string, index: number, ref: string, to: string) {
      return writeMembership(value, index, ref, to, false);
    },
    assignMissingMember(value: string, index: number, ref: string, to: string) {
      return writeMembership(value, index, ref, to, true);
    },
    assignOpenedMember,
    canMoveMember(value: string, index: number, ref: string) {
      return !!movable(value, index, ref);
    },
    changes(value: string) {
      if (observing) throw new Error("BUSY");
      verifyCursor(value);
      // Native tab events do not describe workspace annotation changes.
      // An empty delta could silently retain the old membership.
      if (moved.size) {
        lost = true;
        throw new Error("RESYNC_REQUIRED");
      }
      // Native events are invalidations, not complete row deltas. Before
      // returning no events, prove that the same snapshot is still usable.
      // SessionStore can change an ID, hiddenBy or membership silently.
      // A reentrant read inside hideTab/showTab still sees the last
      // committed queue until the expected notification. The caller
      // retires the session if the native operation never delivers it.
      if (!changes.length && !expected) {
        observing = true;
        try {
          if (
            browser.tabs.length !== snapshot.length ||
            !snapshotMatches(Array.from(browser.tabs as Tab[]))
          ) lost = true;
        } catch {
          // Never certify an unreadable record, even after a later repair.
          lost = true;
        } finally {
          observing = false;
        }
        verifyCursor(value);
      }
      return changes.map(({ event, revision, origin }) => ({
        event,
        revision,
        origin,
      }));
    },
  });
}
