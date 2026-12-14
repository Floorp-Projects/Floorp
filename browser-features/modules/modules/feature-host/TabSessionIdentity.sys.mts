// SPDX-License-Identifier: MPL-2.0

// SessionStore experiment only. No startup hook or Feature access.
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
  const { SessionStore } = ChromeUtils.importESModule(
    "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
  );
  const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
    "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  );
  const key = TAB_SESSION_IDENTITY_TEST_KEY;
  let assigned = new WeakMap<XULElement, string>();
  // A duplication notification is one-shot. If the metadata cannot be
  // read or the new ID cannot be written, retry even after the source closes.
  const needsRekey = new WeakMap<XULElement, string | null>();
  const awaitingCopy = new WeakSet<XULElement>();

  // getCustomTabValue alone conflates missing and empty. On this Runtime
  // getInternalObjectState(tab) returns its custom values without collecting
  // URLs or history. Only the absence of our key permits a new assignment.
  function read(tab: XULElement): string | null | undefined {
    try {
      // A retained reader must obey the same trial gate as reconciliation.
      // Either SessionStore getter can synchronously retire the document.
      assertSyntheticProfile(nonce);
      if (!eligible(tab)) return undefined;
      const values: unknown = SessionStore.getInternalObjectState(tab);
      assertSyntheticProfile(nonce);
      if (!eligible(tab)) return undefined;
      if (values === undefined) return null;
      if (!values || typeof values !== "object" || Array.isArray(values)) {
        return undefined;
      }
      if (!Object.hasOwn(values, key)) return null;
      const raw: unknown = SessionStore.getCustomTabValue(tab, key);
      assertSyntheticProfile(nonce);
      if (!eligible(tab)) return undefined;
      if (
        typeof raw === "string" && raw.startsWith("v1:") &&
        uuid.test(raw.slice(3))
      ) return raw.slice(3);
    } catch {
      // A read failure is not an empty record.
    }
    return undefined;
  }

  function ordinaryWindow(win: Window): boolean {
    if (win.closed) return false;
    const isPrivate = PrivateBrowsingUtils.isWindowPrivate(win);
    if (typeof isPrivate !== "boolean") {
      throw new Error("Unknown window privacy");
    }
    return !isPrivate;
  }

  function eligible(tab: XULElement): boolean {
    const win = tab.ownerDocument?.defaultView;
    return !!win && ordinaryWindow(win) && tab.isConnected &&
      !(tab as XULElement & { closing?: boolean }).closing &&
      !tab.hasAttribute("floorp-disablehistory");
  }

  function lookup(tab: XULElement): string | null {
    const id = assigned.get(tab);
    return id && read(tab) === id && assigned.get(tab) === id ? id : null;
  }

  // TabOpen precedes the source flush. The copy is not an empty record
  // during that interval. Never identify it by URL, order or selection.
  function watchCopies(
    win: Window,
    windows: () => readonly Window[],
    signal: AbortSignal,
  ): void {
    assertSyntheticProfile(nonce);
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
        assertSyntheticProfile(nonce);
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
        assertSyntheticProfile(nonce);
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
    assertSyntheticProfile(nonce);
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
    if (assigned === initial) assigned = next;
  }
  return Object.freeze({ reconcile, lookup, watchCopies });
}
