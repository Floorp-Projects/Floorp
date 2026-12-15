// SPDX-License-Identifier: MPL-2.0

import { watchTabRestore } from "./TabRestore.ts";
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
const LAST_SHOWN = "floorpWorkspaceLastShowId";

// Trial limits match the per-document visibility candidates and the
// isolated hosts' window and aggregate attachment budgets. Stop, lease
// release and Core recovery never need a readiness slot.
const PENDING_PER_DOCUMENT = 16;
const PENDING_PER_FEATURE = 128;
const PENDING_TOTAL = 12 * PENDING_PER_FEATURE;
const documentWaits = new WeakMap<Document, number>();
const featureWaits = new Map<string, number>();
let totalWaits = 0;

function reserveReadiness(doc: Document, featureId: string) {
  const inDocument = documentWaits.get(doc) ?? 0;
  const forFeature = featureWaits.get(featureId) ?? 0;
  if (
    inDocument >= PENDING_PER_DOCUMENT || forFeature >= PENDING_PER_FEATURE ||
    totalWaits >= PENDING_TOTAL
  ) throw new Error("QUOTA_EXCEEDED");
  documentWaits.set(doc, inDocument + 1);
  featureWaits.set(featureId, forFeature + 1);
  totalWaits++;
  return () => {
    const left = documentWaits.get(doc)! - 1;
    if (left) documentWaits.set(doc, left);
    else documentWaits.delete(doc);
    const next = featureWaits.get(featureId)! - 1;
    if (next) featureWaits.set(featureId, next);
    else featureWaits.delete(featureId);
    totalWaits--;
  };
}

// A Promise.race per admission leaves a reaction on an unresolved
// SessionStore promise even after cancellation. Share one reaction and
// detach each waiter separately, without retaining a caller or document.
type StartupListener = (ready: boolean) => void;
const startup = new WeakMap<object, Set<StartupListener>>();
function startupListeners(promise: PromiseLike<unknown>) {
  const current = startup.get(promise);
  if (current) return current;
  const listeners = new Set<StartupListener>();
  startup.set(promise, listeners);
  const deliver = (ready: boolean) => {
    startup.delete(promise);
    for (const notify of listeners) notify(ready);
    listeners.clear();
  };
  // Normalize cross-realm thenables without synchronously calling a
  // custom then method before the first listener is attached.
  void Promise.resolve().then(() => promise).then(
    () => deliver(true),
    () => deliver(false),
  );
  return listeners;
}

function readStartup(win: Window) {
  try {
    const store = win.SessionStore;
    const milestones = [
      win.delayedStartupPromise,
      store.promiseInitialized,
      store.promiseAllWindowsRestored,
    ] as const;
    if (milestones.every((p) => typeof p?.then === "function")) {
      return { store, milestones };
    }
  } catch {
    // The window may have lost its SessionStore during startup.
  }
  throw new Error("NOT_READY");
}

// Only the trial installer may admit sessions. Passive Core recovery
// observation must not enable the API on a blocked startup.
const restores = new WeakMap<Document, {
  state: ReturnType<typeof watchTabRestore>;
  identified: WeakSet<XULElement>;
}>();

export function isTabRestoreReady(win: Window): boolean {
  const state = restores.get(win.document)?.state;
  return state?.registered === true && state.phase === "ready";
}

export function trackTabRestore(win: Window) {
  const doc = win.document;
  if (restores.has(doc)) return;
  const state = watchTabRestore(win);
  if (state.registered && win.document === doc) {
    restores.set(doc, { state, identified: new WeakSet() });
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
  // Recheck the live grant after native reads. Revocation must not prevent
  // Core from withdrawing its own effects from an eligible document.
  authorized?(): boolean;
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

// Only for idempotent removal of exact callbacks. A failed removal must
// not hold up the other listeners or the return of hidden tabs. Never
// replay the visibility operation, even if it throws.
export function detachTabListeners(
  removals: Array<() => void>,
  release?: () => void,
): void {
  const retry: Array<() => void> = [];
  for (const remove of removals) {
    try {
      remove();
    } catch {
      retry.push(remove);
    }
  }
  try {
    release?.();
  } finally {
    for (const remove of retry) {
      try {
        remove();
      } catch {
        // The target can be gone or the registration may never have
        // completed. Its callback has already lost authority.
      }
    }
  }
}

// Keep this outside openTabSession: a native target may retain the
// listener even after both removal attempts. Disconnect its only path
// to the tab snapshot, window admission and registration callbacks.
function tabListener(callback: EventListener | undefined) {
  return {
    notify: (event: Event) => callback?.(event),
    disconnect() {
      callback = undefined;
    },
  };
}

// Core constructs Admission. Neither the window nor this factory is a
// capability exported to a feature process. The bridge carries opaque refs.
export async function openTabSession(
  win: Window,
  requested: TabVisibilityOwner,
  admission: Admission,
) {
  const doc = win.document;
  const owner = TabVisibilityLease.snapshotOwner(requested);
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
  let applying: boolean | "selection" = false;
  let selecting = false;
  let observing = false;
  // A lazy selection can synchronously pause the lease. Keep its cleanup
  // notifications separate from the single expected TabSelect.
  let releasing: Tab | undefined;
  let selectionReleases = 0;
  let expected:
    | { tab: Tab; type: "TabShow" | "TabHide" | "TabSelect" }
    | undefined;
  let cursor = "";
  let refs = new WeakMap<Tab, string>();
  let observedSplits = new WeakMap<Tab, Tab["splitview"]>();
  // At most one opening can be used by the native Workspaces listener.
  // The event key must not keep a tab alive if bubbling stops early.
  let opening: WeakMap<Event, ReturnType<typeof describe>> | undefined;
  const startupReady = Promise.withResolvers<void>();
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
  const tracking = restores.get(doc);
  if (!tracking) throw new Error("NOT_READY");
  const restore = tracking.state;
  if (
    !restore.registered ||
    (restore.phase !== "ready" && !admission.waitForRestore)
  ) {
    throw new Error("NOT_READY");
  }
  const restoreEpoch = () => restore.epoch;
  const restoreReady = () =>
    restore.registered && restore.phase === "ready" && !restoringTab;
  // A previously verified tab cannot fall back to DOM-only authority on
  // a failed read, even across admissions. Keep no ID or token here.
  const identified = tracking.identified;
  // An explicitly ended trial supplies no more comparisons. Existing
  // ID-bound commands still fail their token check. A new observation
  // may then use the ordinary, document-local Workspaces contract.
  const comparable = (tab: XULElement, id: string | null) =>
    id !== null || !identified.has(tab) || !admission.lookup ||
    admission.lookup.active?.() === false;
  const registry = TabVisibilityLease.forDocument(doc);
  let assignment: number;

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
    const handler = tabListener(listener);
    const remove = () => {
      handler.disconnect();
      target.removeEventListener(type, handler.notify);
    };
    try {
      target.addEventListener(type, handler.notify, options);
    } finally {
      // A synchronous abort can drain the other listeners before this
      // registration takes effect. This also covers a throw after adding.
      if (retired) detachTabListeners([remove]);
      else detach.push(remove);
    }
  }

  function close() {
    if (retired) return;
    opening = undefined;
    retired = true;
    waiting?.resolve();
    startupReady.reject(new Error("RETIRED"));
    try {
      detachTabListeners(detach.splice(0), () => {
        if (claim) {
          changes.length = 0;
          snapshot = [];
          claim.release();
        }
      });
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
    if (!claim || (applying && applying !== "selection")) return close();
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
      !(elapsed >= 0 && elapsed < budget) ||
      (admission.authorized && !admission.authorized()) ||
      retired || signal.aborted
    ) throw new Error("RETIRED");
    return Math.ceil(budget - elapsed);
  }
  let timer: number | undefined;
  let expire: (() => void) | undefined = close;
  const subscriptions: Set<StartupListener>[] = [];
  let outstanding = 0;
  const notified: StartupListener = (ready) => {
    if (!ready) startupReady.reject(new Error("NOT_READY"));
    else if (--outstanding === 0) startupReady.resolve();
  };
  let browser: typeof win.gBrowser;
  let container: typeof browser.tabContainer;
  let source: ReturnType<typeof readStartup>;
  const release = reserveReadiness(doc, owner.featureId);
  try {
    const initialEpoch = restoreEpoch();
    const initial = admission.initialVisibilityCandidates;
    if (initial) {
      registry.initialize(initial, () => {
        // Reading Core's plan may synchronously invalidate this admission.
        // Check it before withdrawing any other session's visibility.
        if (!eligible()) throw new Error("RETIRED");
        remaining();
        if (
          !restore.registered || restoreEpoch() !== initialEpoch ||
          (!restoreReady() && !admission.waitForRestore)
        ) throw new Error("NOT_READY");
      });
    }
    assignment = registry.revision;
    listen(restore.signal, "abort", close, { once: true });
    if (restore.signal.aborted) throw new Error("RETIRED");
    listen(win, "unload", close, { once: true });
    listen(win, "SSWindowRestoring", close, { once: true });
    listen(win, "SSWindowStateBusy", pause);
    listen(win, "SSWindowStateReady", resume);
    listen(signal, "abort", close, { once: true });
    timer = win.setTimeout(() => expire?.(), remaining());
    source = readStartup(win);
    const distinct = new Set(source.milestones);
    outstanding = distinct.size;
    for (const promise of distinct) {
      const listeners = startupListeners(promise);
      subscriptions.push(listeners);
      listeners.add(notified);
    }
    await startupReady.promise;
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
    browser = win.gBrowser;
    container = browser?.tabContainer;
    if (
      !container || !browser.selectedTab ||
      !browser.tabs.includes(browser.selectedTab)
    ) throw new Error("NOT_READY");
  } catch (error) {
    void startupReady.promise.catch(() => {});
    close();
    throw error;
  } finally {
    for (const listeners of subscriptions.splice(0)) listeners.delete(notified);
    release();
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

  // A lost stream cannot become valid again after a clock correction.
  // Keep sampling local to its cursor: a callback can replace the snapshot,
  // retire the session or cause a nested native event before it returns.
  let lastTick = -Infinity;
  let sampling: string | undefined;
  function sampleQueue() {
    const key = cursor;
    const version = revision;
    const previous = sampling;
    let tick: number | undefined;
    if (previous !== key) {
      sampling = key;
      try {
        tick = admission.now();
      } catch {
        // An unreadable clock cannot establish the notification lifetime.
      } finally {
        sampling = previous;
      }
    }
    if (retired || key !== cursor || lost) return;
    if (
      tick === undefined || !Number.isFinite(tick) || tick < lastTick ||
      version !== revision ||
      (changes.length && tick - changes[0].time > MAX_AGE)
    ) {
      lost = true;
      changes.length = 0;
      return;
    }
    lastTick = tick;
    return tick;
  }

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
      const tab = event.target as Tab;
      if (
        owned.delete(tab) && event.type === "TabShow" && event.isTrusted &&
        tab === releasing && restoringTab && applying === "selection"
      ) {
        selectionReleases++;
      }
    }
    revision++;
    opening = undefined;
    if (cursor && !lost) {
      if (changes.length >= MAX_EVENTS) {
        lost = true;
        changes.length = 0;
      } else {
        const time = sampleQueue();
        if (time !== undefined) {
          changes.push({
            event: event.type,
            revision,
            time,
            origin: own ? owner.featureId : "core",
          });
        }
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

  function standalone(tab: Tab, pinned: boolean) {
    return tab.isConnected && tab.ownerDocument === doc && !tab.closing &&
      !!tab.pinned === pinned && !tab.group && !tab.splitview &&
      !tab.hasAttribute("floorp-disablehistory") &&
      tab !== win.FirefoxViewHandler?.tab;
  }

  function ordinary(tab: Tab) {
    return standalone(tab, false);
  }

  function mutable(tab: Tab) {
    if (!ordinary(tab)) return false;
    // A lazy restore can change exclusions during the ownership read.
    // A native refusal after that change is not a failed Core cleanup.
    const store = win.SessionStore;
    return store.getCustomTabValue(tab, "hiddenBy") === "" &&
      win.SessionStore === store && ordinary(tab);
  }

  function releaseHide(tab: Tab, stillOwned: () => boolean) {
    // Capture before a TabShow listener can synchronously hide the tab
    // again. During close the session's normal listeners are already gone.
    const container = browser.tabContainer;
    const store = win.SessionStore;
    let shown = false;
    let superseded = false;
    let active = true;
    const onShow = (event: Event) => {
      if (event.isTrusted && event.target === tab && !tab.hidden) shown = true;
    };
    try {
      container.addEventListener("TabShow", onShow, true);
      browser.showTab(tab, {
        floorpSingleTab: true,
        floorpCanApply() {
          // Cleanup runs after retirement. Bind it to the original hide,
          // not the now inactive generation or a new record on this node.
          if (!active) return false;
          if (!stillOwned()) superseded = true;
          if (!superseded && restoringTab && applying === "selection") {
            releasing = tab;
          }
          return !superseded;
        },
      });
    } finally {
      active = false;
      releasing = undefined;
      container.removeEventListener("TabShow", onShow, true);
    }
    if (superseded || !tab.hidden) return true;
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
        // A replaced store can itself cause retirement. Fence the store
        // used by this cleanup, independently of the admission source.
        const store = win.SessionStore;
        const stillOwned = () =>
          eligible() && win.gBrowser === browser &&
          win.SessionStore === store &&
          (!hide.matches ||
            (hide.matches(admission.lookup?.(tab, true) ?? null) &&
              eligible() && win.gBrowser === browser &&
              win.SessionStore === store)) &&
          ordinary(tab) &&
          tab.hidden && owned.get(tab) === hide &&
          tab.getAttribute("floorpWorkspaceId") === hide.membership;
        if (
          eligible() && win.gBrowser === browser && tab.hidden &&
          mutable(tab) && stillOwned()
        ) {
          if (!releaseHide(tab, stillOwned)) cleanupFailed = true;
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
    try {
      return !retired && eligible() && win.gBrowser === browser &&
        win.SessionStore === source.store &&
        // An observer installed against a previous startup cannot
        // account for changes while a replacement is still restoring.
        win.delayedStartupPromise === source.milestones[0] &&
        source.store.promiseInitialized === source.milestones[1] &&
        source.store.promiseAllWindowsRestored === source.milestones[2] &&
        browser.tabContainer === container &&
        (!admission.authorized || admission.authorized()) &&
        !retired && !signal.aborted;
    } catch {
      return false;
    }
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

  function lastShownHint(tab: Tab) {
    if (!workspaceMoves) return null;
    const marker = tab.getAttribute(LAST_SHOWN);
    return marker === null || validDestination(marker) ? marker : undefined;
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
    const lastShown = lastShownHint(tab);
    const raw = tab.getAttribute("floorpWorkspaceId");
    return {
      ref,
      selected: browser.selectedTab === tab,
      hidden: !!tab.hidden,
      pinned: !!tab.pinned,
      mutable,
      lastShown,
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
    if (retired || signal.aborted) throw new Error("RETIRED");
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
  let selectedIndex = -1;
  let selectedRef: string | undefined;
  // One native command may move several tabs. Only its untouched members
  // can still use the observation. Any intervening native event invalidates
  // the remaining moves, even if the DOM later returns to its old shape.
  const moved = new Set<number>();
  const remembered = new Set<number>();
  function verifyCursor(value: string) {
    ensureCurrent();
    if (cursor && cursor === value && !lost && changes.length) {
      sampleQueue();
      ensureCurrent();
    }
    if (!cursor || cursor !== value || lost) {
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
          row.pinned !== !!tab.pinned ||
          (tab.splitview ?? undefined) !== observedSplits.get(tab) ||
          row.unassigned !== (raw === null) ||
          row.membership !== workspaceMembership(raw) ||
          row.lastShown !== lastShownHint(tab);
      })
    );
  }

  function readSnapshot() {
    ensureCurrent();
    if (applying || browser.tabs.length > MAX_TABS) throw new Error("BUSY");
    refs = new WeakMap();
    cursor = admission.uuid();
    lastTick = -Infinity;
    lost = false;
    changes.length = 0;
    baseline = revision;
    moved.clear();
    remembered.clear();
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
    selectedIndex = snapshot.findIndex((row) => row.selected);
    selectedRef = snapshot[selectedIndex]?.ref;
    return {
      epoch,
      cursor,
      revision,
      tabs: snapshot.map((
        {
          unassigned: _unassigned,
          pinned: _pinned,
          lastShown: _lastShown,
          ...tab
        },
        i,
      ) => ({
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
  function observedPair(value: string, index: number, ref: string) {
    verifyCursor(value);
    const row = snapshot[index];
    const tab = browser.tabs[index] as Tab;
    const split = observedSplits.get(tab);
    if (
      applying || observing || owner.featureId !== "workspaces" ||
      !Number.isSafeInteger(index) ||
      !row?.membership || row.ref !== ref || refs.get(tab) !== ref ||
      !split || !browser.floorpShowSplitPane
    ) return;
    const target = workspaceSplit(win, tab);
    if (
      !target || target.wrapper !== split ||
      target.membership !== row.membership.replace(/[{}]/g, "") ||
      snapshot.some((other) =>
        other.mutable &&
        other.membership?.replace(/[{}]/g, "") === target.membership
      )
    ) return;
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
    ) return;

    return { target, selected, tab };
  }

  function revealSplit(value: string, index: number, ref: string) {
    const pair = observedPair(value, index, ref);
    if (!pair) return false;
    const { target, selected } = pair;
    let expectedRevision = baseline;
    applying = true;
    try {
      return target.reveal((pending) => {
        verifyCursor(value);
        if (admission.lookup) {
          // The Runtime checks hiddenBy. Only Core can also check the
          // identities that were bound to this generation's snapshot.
          const current = sameIdentity(browser.selectedTab, selected) &&
            target.panes.every((pane, i) =>
              sameIdentity(pane, target.start + i, true)
            );
          verifyCursor(value);
          if (!current) return false;
        }
        if (browser.tabs.length !== snapshot.length) return false;
        // Before the native write the expected TabShow has not fired.
        // After it returns, require that exact event and revision.
        return pending
          ? expected?.tab === pending && expected.type === "TabShow" &&
            revision + 1 === expectedRevision
          : !expected && revision === expectedRevision;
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
    if (!Array.isArray(hide) || !Array.isArray(show)) {
      throw new Error("INVALID");
    }
    // The legacy adapter can pass live arrays. Bound the combined plan
    // before reading targets and use the same snapshot for every check.
    const hideCount = hide.length, showCount = show.length;
    if (
      !Number.isSafeInteger(hideCount) || hideCount < 0 ||
      !Number.isSafeInteger(showCount) || showCount < 0 ||
      hideCount + showCount > snapshot.length
    ) throw new Error("INVALID");
    const hidden = new Set<string>();
    const shown = new Set<string>();
    const keys = new Set<string>();
    for (let i = 0; i < hideCount + showCount; i++) {
      const conceal = i < hideCount;
      const ref = conceal ? hide[i] : show[i - hideCount];
      if (retired || signal.aborted) throw new Error("RETIRED");
      if (typeof ref !== "string") throw new Error("DENIED");
      if (keys.has(ref)) throw new Error("INVALID");
      keys.add(ref);
      (conceal ? hidden : shown).add(ref);
    }
    verifyCursor(value);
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
        const token = row.persistentId;
        const matches = !conceal || token === null
          ? undefined
          : admission.lookup?.captureHide?.(tab, token) ??
            ((current: string | null) => current === token);
        // The native attribute read or identity capture can stop this
        // generation. Never insert a hide into an already drained ledger.
        ensureCurrent();
        if (revision !== expectedRevision) throw new Error("STALE");
        if (row.hidden !== conceal) {
          expected = { tab, type: conceal ? "TabHide" : "TabShow" };
          expectedRevision++;
        }
        // The Runtime's own SessionStore lookup can dispatch abort or
        // change membership after the last check above. Do not let a
        // retired owner hide a tab after its ledger has been drained.
        const floorpCanApply = () => {
          verifyCursor(value);
          const current = currentRecord(tab, row) && ordinary(tab) &&
            tab.getAttribute("floorpWorkspaceId") === row.membership &&
            !!tab.hidden === row.hidden &&
            (browser.selectedTab === tab) === row.selected;
          verifyCursor(value);
          return current && expected?.tab === tab &&
            revision + 1 === expectedRevision;
        };
        if (conceal) {
          // A restored hidden tab joins the lease only on a verified
          // Workspaces hide request for its current, known membership.
          if (!row.membership) throw new Error("DENIED");
          owned.set(tab, { membership: row.membership, matches });
          if (!row.hidden) {
            browser.hideTab(tab, undefined, {
              floorpSingleTab: true,
              floorpCanApply,
            });
            if (!tab.hidden) owned.delete(tab);
          }
        } else if (row.hidden) {
          browser.showTab(tab, { floorpSingleTab: true, floorpCanApply });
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
    ) {
      // A synchronous stop may already have cleared the snapshot.
      verifyCursor(value);
      if (!moved.has(index) && revision === baseline + moved.size) return tab;
    }
  }

  // Selecting a hidden tab in Gecko implicitly reveals it, including
  // siblings, and may remove another owner's hiddenBy annotation. Only an
  // already visible target may use this path. Reveal is separate.
  function selectMember(
    value: string,
    index: number,
    ref: string,
    kind: "member" | "unassigned" | "split" | "restored-pin" = "member",
  ) {
    if (!workspaceMoves || applying || observing || selecting) return false;
    // An empty workspace can select an unattributed tab before assigning
    // it. The snapshot must prove absence, including at commit time.
    selecting = true;
    try {
      if (kind === "split") return selectSplit(value, index, ref);
      if (kind === "restored-pin") return selectRestoredPin(value, index, ref);
      if (kind !== "member" && kind !== "unassigned") return false;
      const tab = movable(value, index, ref, kind === "unassigned");
      if (!tab) return false;
      const row = snapshot[index];
      if (row.hidden || row.selected) return false;
      const epoch = restoreEpoch();
      const version = revision;
      const lazy = tab.hasAttribute("pending");
      if (
        tab.getAttribute("floorpWorkspaceId") !== row.membership ||
        !canChange(tab, row.persistentId) || !currentRecord(tab, row) ||
        tab.hidden || browser.tabs[index] !== tab ||
        browser.tabs.length !== snapshot.length ||
        refs.get(browser.selectedTab) !== selectedRef
      ) return false;
      verifyCursor(value);
      if (epoch !== restoreEpoch() || version !== revision) return false;

      return commitSelection(
        tab,
        epoch,
        version,
        (cycles) =>
          (cycles === 0 ||
            (lazy && cycles === 1 && !tab.hasAttribute("pending"))) &&
          sameIdentity(tab, index) && canChange(tab, row.persistentId) &&
          currentRecord(tab, row) &&
          tab.getAttribute("floorpWorkspaceId") === row.membership &&
          !tab.hidden && browser.tabs[index] === tab &&
          browser.tabs.length === snapshot.length,
      );
    } finally {
      selecting = false;
    }
  }

  // Archive activation can return to a visible pinned tab. This is never
  // move, reveal or hide authority, even when the pin changes mid-read.
  function selectRestoredPin(value: string, index: number, ref: string) {
    verifyCursor(value);
    const row = snapshot[index];
    const tab = browser.tabs[index] as Tab;
    if (
      !Number.isSafeInteger(index) || !row?.membership || row.ref !== ref ||
      !row.pinned || row.hidden || row.selected || !tab ||
      moved.size || baseline !== revision
    ) return false;
    const version = revision;
    const epoch = restoreEpoch();
    const lazy = tab.hasAttribute("pending");
    const eligible = () =>
      browser.tabs.length === snapshot.length && browser.tabs[index] === tab &&
      refs.get(tab) === ref && standalone(tab, true) && !tab.hidden &&
      !tab.linkedBrowser?._sharingState?.webRTC?.sharing &&
      tab.getAttribute("floorpWorkspaceId") === row.membership;
    const stillPinned = () => {
      const store = win.SessionStore;
      if (
        !eligible() || !comparable(tab, row.persistentId) ||
        store.getCustomTabValue(tab, "hiddenBy") !== ""
      ) return false;
      ensureCurrent();
      return sameIdentity(tab, index, true) && win.SessionStore === store &&
        eligible();
    };
    if (!stillPinned() || refs.get(browser.selectedTab) !== selectedRef) {
      return false;
    }
    verifyCursor(value);
    if (epoch !== restoreEpoch() || version !== revision) return false;
    return commitSelection(
      tab,
      epoch,
      version,
      (cycles) =>
        (cycles === 0 ||
          (lazy && cycles === 1 && !tab.hasAttribute("pending"))) &&
        stillPinned(),
    );
  }

  // Seeing a pair alone never grants permission to select it. The
  // previous reveal must have completed, the original pair must be the
  // only option, and both records must still belong to this observation.
  function selectSplit(value: string, index: number, ref: string) {
    const pair = observedPair(value, index, ref);
    if (!pair || moved.size || revision !== baseline) return false;
    const { target, tab, selected } = pair;
    const original = browser.selectedTab;
    const version = revision;
    const epoch = restoreEpoch();
    const lazy = target.panes.filter((pane) => pane.hasAttribute("pending"));
    const records = () =>
      browser.tabs.length === snapshot.length &&
      browser.tabs[selected] === original &&
      sameIdentity(original, selected) &&
      target.panes.every((pane, i) =>
        sameIdentity(pane, target.start + i, true)
      );
    if (
      target.wrapper.hidden || target.panes.some((pane) => pane.hidden) ||
      !target.confirmSelection(false, records) ||
      target.panes.some((pane) =>
        pane.hasAttribute("pending") !== lazy.includes(pane)
      )
    ) return false;
    verifyCursor(value);
    if (epoch !== restoreEpoch() || version !== revision) return false;
    return commitSelection(tab, epoch, version, (cycles) =>
      // Gecko can insert one lazy browser on each side of TabSelect.
      // Count only the two panes of this wrapper, never a general grace
      // window for a further restore.
      cycles === lazy.length &&
      target.confirmSelection(true, records) &&
      target.panes.every((pane) => !pane.hasAttribute("pending")));
  }

  function commitSelection(
    tab: Tab,
    epoch: number,
    version: number,
    confirmed: (cycles: number) => boolean,
  ) {
    applying = "selection";
    selectionReleases = 0;
    expected = { tab, type: "TabSelect" };
    try {
      browser.selectedTab = tab;
      ensureCurrent();
      // Synchronous lazy insertion invalidates the cursor even if the
      // selection succeeds. A full window restore retires this session.
      const completed = restoreEpoch();
      if (!confirmed(completed - epoch)) throw new Error("STALE");
      ensureCurrent();
      // Every release still advances the revision and invalidates the old
      // observation. Only the exact approved shows can accompany a lazy
      // insertion. An extra event still makes the native outcome uncertain.
      if (
        expected || version + 1 + selectionReleases !== revision ||
        completed !== restoreEpoch() || browser.selectedTab !== tab ||
        (lost && completed === epoch)
      ) throw new Error("STALE");
      return { revision, durability: "memory" as const };
    } catch {
      // TabSelect can synchronously redirect, retire or restore. Never
      // retry, or put the source tab back over a more recent selection.
      lost = true;
      throw new Error("WRITE_OUTCOME_UNKNOWN");
    } finally {
      expected = undefined;
      applying = false;
    }
  }

  function validDestination(to: string) {
    return workspaceMoves && typeof to === "string" && to.length === 36 &&
      WORKSPACE_ID.test(to);
  }

  // The legacy last-show annotation is a hint, not tab membership. A
  // selected split pane or pin can be remembered without granting permission
  // to move, hide or select it. The command accepts no DOM nodes or keys.
  function recordLastShown(
    value: string,
    index: number,
    ref: string,
    id: string,
    operation: "forget" | "refresh" | "switch",
  ) {
    if (
      !validDestination(id) || applying || selecting || observing ||
      !Number.isSafeInteger(index) || index < 0 ||
      (operation !== "forget" && operation !== "refresh" &&
        operation !== "switch")
    ) return false;
    applying = true;
    let writing = false;
    try {
      verifyCursor(value);
      const row = snapshot[index];
      const selection = snapshot[selectedIndex];
      const forget = operation === "forget";
      if (
        !row || row.ref !== ref || !selection?.membership ||
        selection.membership.replace(/[{}]/g, "") !== id ||
        row.selected === forget || moved.size ||
        remembered.has(index) || remembered.has(selectedIndex) ||
        row.lastShown === undefined || selection.lastShown === undefined ||
        (forget && row.lastShown !== id) ||
        (operation === "refresh" && row.lastShown !== null)
      ) return false;
      const tab = browser.tabs[index] as Tab;
      const selected = browser.tabs[selectedIndex] as Tab;
      const unchanged = (marker: string | null) => {
        verifyCursor(value);
        const matches = tab && selected &&
          refs.get(tab) === ref && refs.get(selected) === selection.ref &&
          tab.getAttribute(LAST_SHOWN) === marker &&
          sameIdentity(tab, index) &&
          (tab === selected || sameIdentity(selected, selectedIndex)) &&
          tab.getAttribute("floorpWorkspaceId") === row.membership &&
          selected.getAttribute("floorpWorkspaceId") === selection.membership &&
          // Either hint can change without a tab event during the reads
          // above. Forget depends on the choice of the selected tab too.
          (!forget ||
            selected.getAttribute(LAST_SHOWN) === selection.lastShown) &&
          tab.getAttribute(LAST_SHOWN) === marker &&
          tab.ownerDocument === doc && selected.ownerDocument === doc &&
          tab.isConnected && selected.isConnected && !selected.hidden &&
          browser.selectedTab === selected &&
          browser.tabs[index] === tab &&
          browser.tabs[selectedIndex] === selected &&
          browser.tabs.length === snapshot.length;
        verifyCursor(value);
        return matches && revision === baseline && !moved.size;
      };
      if (!unchanged(row.lastShown)) return false;
      if (forget || row.lastShown !== id) {
        writing = true;
        if (forget) tab.removeAttribute(LAST_SHOWN);
        else tab.setAttribute(LAST_SHOWN, id);
        if (!unchanged(forget ? null : id)) throw new Error("STALE");
        // The hint is private to Core. Only project our confirmed hint
        // into the existing observation. Visibility must still validate
        // every original tab, membership and identity against the DOM.
        row.lastShown = forget ? null : id;
        remembered.add(index);
        baseline++;
        revision++;
      }
      return { revision, durability: "memory" as const };
    } catch (error) {
      if (!writing) throw error;
      // Never undo a newer selection after a partial native write.
      lost = true;
      throw new Error("WRITE_OUTCOME_UNKNOWN");
    } finally {
      applying = false;
    }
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
    const row = snapshot[index];
    const from = row.membership;
    if (from?.replace(/[{}]/g, "") === to) return false;
    const carryHide = from !== null && row.hidden && ownedHide(tab, row);
    if (row.hidden) {
      // A hide comparator is another call into the identity reader.
      verifyCursor(value);
      if (moved.has(index) || revision !== baseline + moved.size) return false;
    }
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
    // The Runtime retains each of these promises. A completed promise
    // cannot admit a replacement source, even during timer cancellation.
    const current = readStartup(win);
    if (
      current.store !== source.store ||
      current.milestones.some((p, i) => p !== source.milestones[i]) ||
      !browser.selectedTab ||
      !browser.tabs.includes(browser.selectedTab) || !live() || !restoreReady()
    ) {
      // A live grant check can synchronously retire this admission.
      // Retrying a readiness wait cannot restore its authority.
      throw new Error(retired || signal.aborted ? "RETIRED" : "NOT_READY");
    }
    remaining();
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
      listen(container, name, onEvent);
    }
    remaining();
    ensureCurrent();
  } catch (error) {
    close();
    throw error;
  }
  return Object.freeze({
    // Core adapters can check a pending command without allocating a new
    // cursor or discarding the current stream of tab events.
    ensureCurrent,
    observe,
    revealSplit,
    apply,
    close,
    get current() {
      // Restoring a detached target later cannot recover missed events.
      if (!live()) {
        close();
        return false;
      }
      return restoreReady() && claim?.current === true;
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
    recordLastShown,
    selectMember,
    canMoveMember(value: string, index: number, ref: string) {
      return !!movable(value, index, ref);
    },
    changes(value: string) {
      if (observing) throw new Error("BUSY");
      verifyCursor(value);
      // Native tab events do not describe workspace annotation changes.
      // An empty delta could silently retain the old membership.
      if (moved.size || remembered.size) {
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
