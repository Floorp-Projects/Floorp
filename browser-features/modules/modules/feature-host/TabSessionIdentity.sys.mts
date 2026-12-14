// SPDX-License-Identifier: MPL-2.0

// Synthetic QA and the explicitly enabled trial never share storage keys.
export const TAB_SESSION_IDENTITY_TEST_KEY = "floorp-qa-core-tab-id";
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function assertSyntheticProfile(nonce: string): void {
  if (
    (import.meta.env.MODE !== "test" && import.meta.env.MODE !== "dev") ||
    Services.prefs.getStringPref("nora.startup.mode", "") !== "test" ||
    typeof nonce !== "string" || !uuid.test(nonce)
  ) throw new Error("tab identity requires a synthetic QA profile");
  const profile = Services.dirsvc.get("ProfD", Components.interfaces.nsIFile);
  const parent = profile.parent?.leafName;
  if (
    !/^profile(?:-[0-9]+)?$/.test(profile.leafName) ||
    !parent?.startsWith("feature-") || !parent.endsWith("-" + nonce)
  ) throw new Error("tab identity requires a synthetic QA profile");
}

export function createTabSessionIdentityForTests(nonce: string) {
  assertSyntheticProfile(nonce);
  const { reconcile, lookup, watchCopies } = createIdentity(
    TAB_SESSION_IDENTITY_TEST_KEY,
    () => assertSyntheticProfile(nonce),
  );
  return Object.freeze({ reconcile, lookup, watchCopies });
}

function createIdentity(
  key: string,
  requireAccess: (release?: XULElement) => void,
  permitted?: (tab: XULElement, unclaimed: boolean) => boolean,
  scheduleCopy?: () => void,
) {
  const { SessionStore } = ChromeUtils.importESModule(
    "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
  );
  const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
    "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  );
  let assigned = new WeakMap<XULElement, string>();
  // A duplication notification is one-shot. If the metadata cannot be
  // read or the new ID cannot be written, retry even after the source closes.
  const needsRekey = new WeakMap<XULElement, string | null>();
  const awaitingCopy = new WeakSet<XULElement>();
  // An unknown format is neither a free slot nor a usable ID. Keep just
  // that distinction for local recovery, never the unrecognised content.
  const unknownFormat = Symbol();

  // getCustomTabValue alone conflates missing and empty. On this Runtime
  // getInternalObjectState(tab) returns its custom values without collecting
  // URLs or history. Only the absence of our key permits a new assignment.
  function inspect(
    tab: XULElement,
    unclaimed = false,
  ): string | null | typeof unknownFormat | undefined {
    try {
      // A retained reader must obey the same trial gate as reconciliation.
      // Either SessionStore getter can synchronously retire the document.
      requireAccess(unclaimed ? tab : undefined);
      if (!eligible(tab, unclaimed)) return undefined;
      const values: unknown = SessionStore.getInternalObjectState(tab);
      requireAccess(unclaimed ? tab : undefined);
      if (!eligible(tab, unclaimed)) return undefined;
      if (values === undefined) return null;
      if (!values || typeof values !== "object" || Array.isArray(values)) {
        return undefined;
      }
      // For the final comparison, sample both fields from the same native
      // custom-values record. A second SessionStore call could itself finish
      // a restore. Do not invoke accessors or infer ownership on malformed data.
      if (
        unclaimed && "hiddenBy" in values &&
        Object.getOwnPropertyDescriptor(values, "hiddenBy")?.value !== ""
      ) return undefined;
      if (!Object.hasOwn(values, key)) return null;
      let raw: unknown;
      if (unclaimed) {
        raw = Object.getOwnPropertyDescriptor(values, key)?.value;
      } else {
        raw = SessionStore.getCustomTabValue(tab, key);
        requireAccess();
        if (!eligible(tab)) return undefined;
      }
      if (
        typeof raw === "string" && raw.startsWith("v1:") &&
        uuid.test(raw.slice(3))
      ) return raw.slice(3);
      if (typeof raw === "string") return unknownFormat;
    } catch {
      // A read failure is not an empty record.
    }
    return undefined;
  }

  function read(tab: XULElement, unclaimed = false): string | null | undefined {
    const id = inspect(tab, unclaimed);
    return id === unknownFormat ? undefined : id;
  }

  function ordinaryWindow(win: Window): boolean {
    if (win.closed) return false;
    const isPrivate = PrivateBrowsingUtils.isWindowPrivate(win);
    if (typeof isPrivate !== "boolean") {
      throw new Error("Unknown window privacy");
    }
    return !isPrivate;
  }

  function eligible(tab: XULElement, unclaimed = false): boolean {
    const win = tab.ownerDocument?.defaultView;
    return !!win && ordinaryWindow(win) && tab.isConnected &&
      !(tab as XULElement & { closing?: boolean }).closing &&
      !tab.hasAttribute("floorp-disablehistory") &&
      (!permitted || permitted(tab, unclaimed));
  }

  function lookup(tab: XULElement, unclaimed = false): string | null {
    const id = assigned.get(tab);
    return id && read(tab, unclaimed) === id && assigned.get(tab) === id
      ? id
      : null;
  }

  // TabOpen precedes the source flush. The copy is not an empty record
  // during that interval. Never identify it by URL, order or selection.
  function watchCopies(
    win: Window,
    windows: () => readonly Window[],
    signal: AbortSignal,
  ): void {
    requireAccess();
    if (signal.aborted || !ordinaryWindow(win)) return;
    const doc = win.document;
    const pending = new WeakSet<XULElement>();
    const accepts = (tab: XULElement) =>
      !signal.aborted && win.document === doc &&
      tab.ownerDocument.defaultView === win && eligible(tab) &&
      win.gBrowser.tabs.includes(tab);
    const open = (event: Event) => {
      const tab = event.target as XULElement;
      try {
        if ((event as CustomEvent).detail?.floorpSessionDuplicate !== true) {
          return;
        }
        requireAccess();
        if (!accepts(tab) || assigned.has(tab)) return;
        pending.add(tab);
        awaitingCopy.add(tab);
      } catch {
        // A closing window cannot grant access to SessionStore.
      }
    };
    const restore = (event: Event) => {
      const tab = event.target as XULElement;
      if (!pending.delete(tab)) return;
      try {
        requireAccess();
        if (scheduleCopy) {
          if (!accepts(tab)) return;
          awaitingCopy.delete(tab);
          needsRekey.set(tab, null);
          scheduleCopy();
          return;
        }
        const ordered = windows();
        if (!accepts(tab) || !ordered.includes(win)) return;
        awaitingCopy.delete(tab);
        reconcile(ordered, [tab]);
      } catch {
        // Never fall back to treating an unconfirmed copy as an original.
        awaitingCopy.add(tab);
      }
    };
    const options = { signal, capture: true };
    win.addEventListener("SSTabRestoring", restore, options);
    try {
      win.addEventListener("TabOpen", open, options);
    } catch (error) {
      win.removeEventListener("SSTabRestoring", restore, true);
      throw error;
    }
  }

  // Called explicitly with the complete restore order after SessionStore has
  // applied tab metadata. A known live owner wins even if a duplicate moved
  // before it. Otherwise the first restored window and tab retain the ID.
  // A caller that observed a duplication can identify its result even when
  // the source closed before this pass. Leave that source's ID for undo.
  function reconcile(
    orderedWindows: readonly Window[],
    copies: readonly XULElement[] = [],
  ): void {
    // Explicit synthetic QA uses the same rules in one synchronous call.
    const pass = reconcileSteps(orderedWindows, copies);
    while (!pass.next().done) { /* drain */ }
  }
  function* reconcileSteps(
    orderedWindows: readonly Window[],
    copies: readonly XULElement[] = [],
  ): Generator<void> {
    requireAccess();
    // A SessionStore callback can finish another restore synchronously.
    // Each completed pass replaces the entire map, so its identity fences
    // both later writes and the final publication of this older snapshot.
    const initial = assigned;
    const next = new WeakMap<XULElement, string>();
    const entries = new Map<XULElement, string | null>();
    const owners = new Map<string, XULElement>();
    try {
      // A scan may be interrupted before it reaches the copy's window.
      // Remember the one-shot notification independently of enumeration.
      for (const tab of copies) {
        if (!eligible(tab)) continue;
        if (assigned !== initial) return;
        if (!initial.has(tab) && !needsRekey.has(tab)) {
          needsRekey.set(tab, null);
        }
      }
      for (const win of orderedWindows) {
        if (!ordinaryWindow(win)) continue;
        for (const tab of win.gBrowser.tabs) {
          yield;
          if (!awaitingCopy.has(tab) && eligible(tab)) entries.set(tab, null);
        }
      }
    } catch {
      // A missing window may still own an ID. Keep the previous map and
      // defer all assignments until the complete restore order is available.
      return;
    }
    if (assigned !== initial) return;
    for (const tab of entries.keys()) {
      yield;
      const known = initial.get(tab);
      const id = read(tab);
      if (assigned !== initial) return;
      if (id === undefined) {
        entries.delete(tab);
        // Never expose an unavailable value. Still reserve the identity
        // of a live owner against duplicates in other windows.
        if (known) {
          owners.set(known, tab);
          next.set(tab, known);
        }
        continue;
      }
      // The write may have succeeded despite a failed read-back, or the
      // record may have been repaired independently. Never rewrite a new ID.
      const pending = needsRekey.get(tab);
      if (pending && pending !== id) needsRekey.delete(tab);
      entries.set(tab, id);
      if (
        id && !needsRekey.has(tab) && (known === id || !owners.has(id))
      ) {
        owners.set(id, tab);
      }
    }
    for (const [tab, prior] of entries) {
      yield;
      if (assigned !== initial) return;
      if (prior && owners.get(prior) === tab) {
        next.set(tab, prior);
        continue;
      }
      try {
        const id = Services.uuid.generateUUID().toString().slice(1, -1);
        const current = read(tab);
        if (assigned !== initial) return;
        // Only the pass that still owns the restore order can decide
        // that a conflicting ID must be reassigned, even on a later retry.
        if (prior) needsRekey.set(tab, prior);
        if (
          !uuid.test(id) || prior === id || owners.has(id) ||
          current !== prior
        ) continue;
        requireAccess();
        SessionStore.setCustomTabValue(tab, key, "v1:" + id);
        if (assigned !== initial) return;
        const confirmed = read(tab);
        if (assigned !== initial) return;
        if (confirmed === id) {
          owners.set(id, tab);
          next.set(tab, id);
          needsRekey.delete(tab);
        }
      } catch {
        // Setting a custom value schedules a save. Only an actual restart
        // can establish durability. Keep the tab and other metadata intact.
        if (prior && assigned === initial) needsRekey.set(tab, prior);
      }
    }
    try {
      requireAccess();
    } catch {
      // Revoked while reading. Never publish an incomplete owner map.
      return;
    }
    if (assigned === initial) assigned = next;
  }
  return Object.freeze({
    reconcile,
    lookup,
    inspect,
    assigned: (tab: XULElement) => assigned.has(tab),
    watchCopies,
    reconcileSteps,
  });
}

const trial = "nora.dev.tab_session_identity";
const MAX_LIVE_TABS = 4096;
// Bound each main-thread turn, including eligibility checks and reads.
// The explicit QA reader drains the same iterator synchronously.
const MAX_STEPS_PER_TURN = 32;
const mode = "nora.startup.mode";
let installed = false;
let trialIdentity: ReturnType<typeof createIdentity> | undefined;

// For a single Core admission only. Compare the installed trial's records
// without handing a stable cross-session or cross-window key to its caller.
export function createTabIdentityReader() {
  const identity = trialIdentity;
  if (!identity) return;
  const known = new WeakMap<XULElement, { id: string; token: string }>();
  let sequence = 0;
  const read = (tab: XULElement, unclaimed = false): string | null => {
    if (identity !== trialIdentity) return null;
    const id = identity.lookup(tab, unclaimed);
    if (!id || identity !== trialIdentity) {
      known.delete(tab);
      return null;
    }
    const prior = known.get(tab);
    if (prior?.id === id) return prior.token;
    const token = "local-" + ++sequence;
    known.set(tab, { id, token });
    return token;
  };
  return Object.assign(read, {
    active: () => identity === trialIdentity,
    // Absence of a token can also mean the published record no longer
    // matches. Distinguish this locally without another SessionStore read.
    assigned: (tab: XULElement) =>
      identity === trialIdentity && identity.assigned(tab),
    // A local user command may reveal an unclaimed hidden tab while a
    // replacement record is awaiting reconciliation. Compare that exact
    // record and element without publishing an assignment or a handle.
    captureRecovery(tab: XULElement) {
      if (identity !== trialIdentity) return;
      const expected = identity.inspect(tab);
      if (expected === undefined || identity !== trialIdentity) return;
      const original = new WeakRef(tab);
      return (current: XULElement, unclaimed = false) =>
        original.deref() === current && identity === trialIdentity &&
        identity.inspect(current, unclaimed) === expected &&
        identity === trialIdentity;
    },
    // A failed read invalidates observation tokens. An already installed
    // hide can still be released if a fresh read proves the original record.
    // Only Core keeps this comparator, never the workspace controller.
    captureHide(tab: XULElement, token: string) {
      const entry = known.get(tab);
      if (!entry || entry.token !== token) return () => false;
      return (current: string | null) => {
        const latest = known.get(tab);
        return identity === trialIdentity && latest?.token === current &&
          latest.id === entry.id;
      };
    },
  });
}

// Only BrowserGlue starts this Core-owned trial. No Feature receives an ID,
// a tab object, a storage key, or a way to request writes.
export function installTabSessionIdentityTrial(): void {
  if (
    installed ||
    (import.meta.env.MODE !== "dev" && import.meta.env.MODE !== "test")
  ) return;
  function allowed() {
    try {
      const runtime = Services.prefs.getStringPref(mode, "");
      return (runtime === "dev" || runtime === "test") &&
        Services.prefs.prefHasUserValue(trial) === true &&
        Services.prefs.getBoolPref(trial, false) === true;
    } catch {
      return false;
    }
  }
  if (!allowed()) return;
  const { featureRecovery } = ChromeUtils.importESModule(
    "resource://noraneko/modules/FeatureRecovery.sys.mjs",
  ) as typeof import("../FeatureRecovery.sys.mts");
  if (featureRecovery.blocked) return;
  installed = true;
  const { isEligibleFeatureWindow } = ChromeUtils.importESModule(
    "resource://noraneko/modules/feature-host/WindowIdentity.sys.mjs",
  ) as typeof import("./WindowIdentity.sys.mts");
  const { isTabRestoreReady } = ChromeUtils.importESModule(
    "resource://noraneko/modules/feature-host/TabSession.sys.mjs",
  ) as typeof import("./TabSession.sys.mts");
  const watches = new WeakMap<Document, AbortController>();
  const waiting = new WeakSet<Document>();
  const ready = new WeakSet<Document>();
  const controllers = new Set<AbortController>();
  const detach: (() => void)[] = [];
  let stopped = false, queued = false, revision = 0;
  let counting = false, overLimit = false;
  let scanning: number | undefined;
  let pending: Generator<void> | undefined;
  function stop() {
    if (stopped) return;
    stopped = true;
    pending = undefined;
    trialIdentity = undefined;
    for (const controller of controllers) controller.abort();
    controllers.clear();
    for (const remove of detach.splice(0)) {
      try {
        remove();
      } catch { /* Retained callbacks are inert. */ }
    }
  }
  function changed() {
    if (!allowed()) stop();
  }
  function requireAccess(release?: XULElement) {
    if (!stopped) changed();
    // A nested cleanup checks the previously published identity, not the
    // interrupted scan. Never exempt reconciliation or a revoked trial.
    if (
      stopped || (scanning !== undefined && scanning !== revision &&
        !(release && watches.get(release.ownerDocument)?.signal.aborted))
    ) {
      throw new Error("tab identity unavailable");
    }
  }
  function permitted(tab: XULElement, unclaimed: boolean) {
    const doc = tab.ownerDocument;
    const win = doc.defaultView;
    // The restore tracker can release a hide later in the very same
    // pagehide dispatch. Only Core's final, read-only comparison of the
    // unclaimed record is still needed in that order. Never assign an ID.
    const watch = watches.get(doc);
    if (
      !win || !watch || (watch.signal.aborted && !unclaimed) ||
      win.document !== tab.ownerDocument ||
      !isEligibleFeatureWindow(win) ||
      tab.hasAttribute("historydisabled")
    ) return false;
    const candidate = tab as XULElement & {
      userContextId: number;
      linkedBrowser?: XULElement;
      closing?: boolean;
    };
    const { userContextId, linkedBrowser } = candidate;
    if (
      linkedBrowser?.hasAttribute("disablehistory") ||
      linkedBrowser?.hasAttribute("disableglobalhistory")
    ) return false;
    if (userContextId !== 0) {
      // Container tabs can precede the legacy TabOpen listener that sets
      // floorp-disablehistory. Never create a container just to classify one.
      if (!Number.isSafeInteger(userContextId) || userContextId < 0) {
        return false;
      }
      const { ContextualIdentityService } = ChromeUtils.importESModule(
        "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs",
      );
      const identity = ContextualIdentityService.getPublicIdentityFromId(
        userContextId,
      );
      if (!identity || identity.floorpPrivateContainer) return false;
    }
    requireAccess(unclaimed ? tab : undefined);
    // Looking up a container can synchronously load its identities and
    // notify observers. Do not rely on the earlier classification afterwards.
    return isEligibleFeatureWindow(win) && win.document === doc &&
      tab.ownerDocument === doc && tab.isConnected && !candidate.closing &&
      candidate.userContextId === userContextId &&
      candidate.linkedBrowser === linkedBrowser &&
      !linkedBrowser?.hasAttribute("disablehistory") &&
      !linkedBrowser?.hasAttribute("disableglobalhistory") &&
      !tab.hasAttribute("historydisabled") &&
      !tab.hasAttribute("floorp-disablehistory") &&
      (unclaimed || !watch.signal.aborted);
  }
  const identity = createIdentity(
    "floorp-core-tab-id",
    requireAccess,
    permitted,
    schedule,
  );

  // Wait for native state transitions, including the rest of the TabOpen
  // dispatch. Coalesce a burst into a single complete pass over all windows.
  function schedule() {
    if (stopped) return;
    revision++;
    // Never resume across a changed restore order. A replacement pass
    // reads back any writes already committed to SessionStore.
    pending = undefined;
    enqueue();
  }
  function enqueue() {
    if (queued) return;
    queued = true;
    try {
      Services.tm.dispatchToMainThread(scan);
    } catch {
      queued = false;
      pending = undefined;
    }
  }
  function connectRestore(win: Window, signal: AbortSignal) {
    const doc = win.document;
    if (signal.aborted || waiting.has(doc)) return;
    // A window may already expose its tabs while SessionStore is still
    // unavailable. Keep its copy listeners and try on the next native event.
    const milestones = [
      win.delayedStartupPromise,
      win.SessionStore?.promiseInitialized,
      win.SessionStore?.promiseAllWindowsRestored,
    ];
    if (milestones.some((p) => typeof p?.then !== "function")) return;
    waiting.add(doc);
    void Promise.all(milestones).then(() => {
      if (stopped || signal.aborted || win.closed || win.document !== doc) {
        return;
      }
      ready.add(doc);
      schedule();
    }, () => {
      // No writes while the restore failed. A subsequent notification may
      // provide a replacement promise, without spinning on this one.
      waiting.delete(doc);
    });
  }
  function capacityChanged() {
    // A close can invalidate a count before the limit is even known.
    // After a completed pass under the limit no new assignment is needed.
    if (counting || overLimit || pending) schedule();
  }
  function attach(win: Window) {
    const doc = win.document;
    const owner = watches.get(doc);
    if (owner) return connectRestore(win, owner.signal);
    const controller = new AbortController();
    const signal = controller.signal;
    watches.set(doc, controller);
    controllers.add(controller);
    const retire = () => {
      if (signal.aborted) return;
      // Retain the aborted watch for this document. A late startup or
      // Ready must not reattach it while it is still enumerated. A new
      // document on the same window gets its own milestones and listeners.
      ready.delete(doc);
      waiting.delete(doc);
      controllers.delete(controller);
      controller.abort();
      schedule();
    };
    try {
      win.addEventListener("unload", retire, { once: true, signal });
      win.addEventListener("pagehide", (event) => {
        if (event.isTrusted && event.target === doc) retire();
      }, { capture: true, signal });
      identity.watchCopies(win, () => [win], signal);
      win.addEventListener("TabClose", capacityChanged, {
        capture: true,
        signal,
      });
      for (
        const type of [
          "TabOpen",
          "SSTabRestoring",
          "SSWindowStateBusy",
          "SSWindowStateReady",
        ]
      ) {
        win.addEventListener(type, schedule, { capture: true, signal });
      }
    } catch (error) {
      controllers.delete(controller);
      controller.abort();
      // Do not treat a failed registration as a document with no copies.
      throw error;
    }
    connectRestore(win, signal);
  }
  function scan() {
    queued = false;
    if (stopped) return;
    try {
      requireAccess();
      if (pending) return advance(pending);
      const start = revision;
      counting = true;
      const windows = Services.wm.getEnumerator("navigator:browser");
      const ordered: Window[] = [];
      let complete = true, count = 0;
      while (windows.hasMoreElements()) {
        const win = windows.getNext() as unknown as Window;
        if (!isEligibleFeatureWindow(win)) continue;
        attach(win);
        if (!ready.has(win.document) || !isTabRestoreReady(win)) {
          complete = false;
        } else {
          // Gecko dispatches TabClose before teardown. An animated tab can
          // remain in allTabs after its final removal has been committed.
          for (const tab of win.gBrowser.tabs) {
            if ((tab as XULElement & { closing?: boolean }).closing) continue;
            if (++count > MAX_LIVE_TABS) {
              overLimit = true;
              return;
            }
          }
        }
        ordered.push(win);
      }
      // A later window can re-enter startup or start another restore in
      // one already counted. Only the queued replacement may use that order.
      counting = false;
      if (revision !== start || !complete || !ordered.length) return;
      overLimit = false;
      advance(identity.reconcileSteps(ordered));
    } catch {
      pending = undefined;
      // An incomplete enumeration must not reassign an existing owner's ID.
    } finally {
      counting = false;
      scanning = undefined;
    }
  }
  function advance(pass: Generator<void>) {
    scanning = revision;
    pending = pass;
    for (let i = 0; i < MAX_STEPS_PER_TURN; i++) {
      const { done } = pass.next();
      if (pending !== pass) return;
      if (done) {
        pending = undefined;
        return;
      }
    }
    enqueue();
  }
  function opened(subject: unknown) {
    if (stopped || !subject) return;
    const win = subject as Window;
    try {
      win.addEventListener("load", schedule, { once: true });
    } catch {
      /* The delayed startup notification can still schedule a scan. */
    }
  }
  try {
    for (const key of [trial, mode]) {
      detach.push(() => Services.prefs.removeObserver(key, changed));
      Services.prefs.addObserver(key, changed);
    }
    for (
      const [topic, observer] of [
        ["domwindowopened", opened],
        ["browser-delayed-startup-finished", schedule],
        ["domwindowclosed", schedule],
        ["quit-application-granted", stop],
      ] as const
    ) {
      detach.push(() => Services.obs.removeObserver(observer, topic));
      Services.obs.addObserver(observer, topic);
    }
    requireAccess();
    trialIdentity = identity;
    schedule();
  } catch (error) {
    stop();
    throw error;
  }
}
