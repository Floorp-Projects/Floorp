// SPDX-License-Identifier: MPL-2.0

// SessionStore experiment only. No observer, startup hook or Feature access.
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

  function eligible(tab: XULElement): boolean {
    const win = tab.ownerDocument?.defaultView;
    return !!win && !win.closed && tab.isConnected &&
      !(tab as XULElement & { closing?: boolean }).closing &&
      !PrivateBrowsingUtils.isWindowPrivate(win);
  }

  function lookup(tab: XULElement): string | null {
    const id = assigned.get(tab);
    return id && read(tab) === id && assigned.get(tab) === id ? id : null;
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
    const duplicates = new Set(copies);
    const next = new WeakMap<XULElement, string>();
    const entries = new Map<XULElement, string | null>();
    const owners = new Map<string, XULElement>();
    for (const win of orderedWindows) {
      if (win.closed || PrivateBrowsingUtils.isWindowPrivate(win)) continue;
      for (const tab of win.gBrowser.tabs) {
        if (!eligible(tab) || entries.has(tab)) continue;
        const known = assigned.get(tab);
        if (duplicates.has(tab) && !known && !needsRekey.has(tab)) {
          needsRekey.set(tab, null);
        }
        const id = read(tab);
        if (id === undefined) {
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
    }
    for (const [tab, prior] of entries) {
      if (prior && owners.get(prior) === tab) {
        next.set(tab, prior);
        continue;
      }
      // Remember implicit conflicts as well as reported copies.
      if (prior) needsRekey.set(tab, prior);
      try {
        const id = Services.uuid.generateUUID().toString().slice(1, -1);
        if (
          !uuid.test(id) || prior === id || owners.has(id) ||
          read(tab) !== prior
        ) continue;
        SessionStore.setCustomTabValue(tab, key, "v1:" + id);
        if (read(tab) === id) {
          owners.set(id, tab);
          next.set(tab, id);
          needsRekey.delete(tab);
        }
      } catch {
        // Setting a custom value schedules a save. Only an actual restart
        // can establish durability. Keep the tab and other metadata intact.
      }
    }
    assigned = next;
  }
  return Object.freeze({ reconcile, lookup });
}
