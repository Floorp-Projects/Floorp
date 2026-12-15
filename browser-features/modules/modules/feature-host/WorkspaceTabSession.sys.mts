// SPDX-License-Identifier: MPL-2.0

import { featureRecovery } from "../FeatureRecovery.sys.mts";
import { isEligibleFeatureWindow } from "./WindowIdentity.sys.mts";
import { detachTabListeners, openTabSession } from "./TabSession.sys.mts";

const TRIAL = "nora.dev.workspace_tab_session";
const ENABLED = "floorp.workspaces.enabled";
const MODE = "nora.startup.mode";
const uuid = () => Services.uuid.generateUUID().toString();
const admissions = new WeakMap<
  Document,
  { generation: number; active: boolean }
>();
// Every managed window sees the same profile archives. Never retain a
// window, a snapshot or a feature callback in this shared index.
const archiveRestores = new Map<string, symbol>();
// Trial limits. One stalled window cannot exhaust the profile budget.
// Generated archive IDs are UUIDs, but existing file names may be longer.
const RESTORES_PER_WINDOW = 4;
const RESTORES_PER_PROFILE = 8;
const MAX_ARCHIVE_ID_LENGTH = 1024;

// These two callers can outlive the window. Even if native removal fails,
// a retained listener must no longer reach the session or read preferences.
function admissionListeners(
  callbacks: {
    stop(): void;
    changed(): void;
  } | undefined,
) {
  return {
    abort: () => callbacks?.stop(),
    changed: () => callbacks?.changed(),
    disconnect() {
      callbacks = undefined;
    },
  };
}

// Temporary adapter for the legacy controller. Core constructs the authority
// and owns the pref observers, so a hung or discarded feature need not stop
// cooperatively to recover its hidden tabs.
export async function admitWorkspaceTabs(win: Window, signal: AbortSignal) {
  function allowed() {
    try {
      const mode = Services.prefs.getStringPref(MODE, "");
      return (mode === "test" || mode === "dev") &&
        Services.prefs.getBoolPref(TRIAL, false) &&
        Services.prefs.getBoolPref(ENABLED, true);
    } catch {
      return false;
    }
  }
  if (
    (import.meta.env.MODE !== "dev" && import.meta.env.MODE !== "test") ||
    featureRecovery.blocked || !allowed() || !isEligibleFeatureWindow(win) ||
    signal.aborted
  ) throw new Error("Workspaces tab session unavailable");
  const doc = win.document;
  const clock = win.performance;
  if (!clock) throw new Error("Missing workspace clock");
  // Reserve this document before installing observers or awaiting Ready.
  // A duplicate must not advance the generation of the pending owner.
  const previous = admissions.get(doc);
  if (previous?.active) throw new Error("Workspaces already admitted");
  const generation = (previous?.generation ?? 0) + 1;
  const controller = new AbortController();
  const admission = { generation, active: true };
  admissions.set(doc, admission);
  const detach: Array<() => void> = [];
  const restoring = new Set<string>();
  const listeners = admissionListeners({ stop, changed });
  let registering = true;
  function release() {
    for (const id of restoring) archiveRestores.delete(id);
    restoring.clear();
    detachTabListeners(detach.splice(0));
    admission.active = false;
  }
  function stop() {
    if (controller.signal.aborted) return;
    listeners.disconnect();
    try {
      controller.abort();
    } finally {
      // Abort authority immediately, but keep the document reserved until
      // the last synchronous registration can actually be removed.
      if (!registering) release();
    }
  }
  function changed() {
    if (signal.aborted || !allowed()) stop();
  }
  function hasAccess() {
    if (!controller.signal.aborted) changed();
    return !controller.signal.aborted;
  }
  function requireAccess() {
    if (!hasAccess()) throw new Error("RETIRED");
  }
  try {
    try {
      detach.push(() => signal.removeEventListener("abort", listeners.abort));
      signal.addEventListener("abort", listeners.abort, { once: true });
      // An abort before addEventListener completes will not be replayed.
      if (signal.aborted) throw new Error("RETIRED");
      for (const pref of [MODE, TRIAL, ENABLED]) {
        if (controller.signal.aborted) throw new Error("RETIRED");
        detach.push(() =>
          Services.prefs.removeObserver(pref, listeners.changed)
        );
        Services.prefs.addObserver(pref, listeners.changed);
      }
    } finally {
      registering = false;
      if (controller.signal.aborted) release();
    }
    requireAccess();
    // A Workspaces admission cannot load or start the optional Core trial.
    const identityModule =
      "resource://noraneko/modules/feature-host/TabSessionIdentity.sys.mjs";
    const lookup = Components.utils.isESModuleLoaded(identityModule)
      ? (ChromeUtils.importESModule(
        identityModule,
      ) as typeof import("./TabSessionIdentity.sys.mts"))
        .createTabIdentityReader()
      : undefined;
    const session = await openTabSession(win, {
      featureId: "workspaces",
      epoch: uuid(),
      generation,
    }, {
      // Cleanup still needs to reveal owned tabs after permission is lost.
      eligible: () => isEligibleFeatureWindow(win),
      authorized: hasAccess,
      now: () => clock.now(),
      uuid,
      lookup,
      signal: controller.signal,
      waitForRestore: true,
      // The sole current hosted visibility capability. Split View manages
      // pane membership, not the visibility of ordinary workspace tabs.
      initialVisibilityCandidates: ["workspaces"],
      allowWorkspaceMoves: true,
      // Core also retires sessions independently on window and apply faults.
      onClose: stop,
    });
    requireAccess();
    if (!session.current || admissions.get(doc) !== admission) {
      throw new Error("stale Workspaces tab session");
    }
    const observeCurrent = (expected?: readonly (string | null)[]) => {
      requireAccess();
      const view = session.observe();
      if (
        expected && (view.tabs.length !== expected.length ||
          view.tabs.some((row, i) => row.persistentId !== expected[i]))
      ) {
        throw new Error("STALE");
      }
      // Neither the identity nor its local comparison token leaves Core.
      if (lookup) {
        for (const tab of view.tabs) tab.persistentId = null;
      }
      return view;
    };
    return Object.freeze({
      // A window can stay open after Core revokes this admission. Local
      // adapters must stop then, independently of the component lifetime.
      signal: controller.signal,
      get current() {
        // A missed pref notification must release existing effects too.
        // Read Core's live claim after any synchronous cancellation.
        return hasAccess() && session.current;
      },
      get restoreEpoch() {
        return session.restoreEpoch;
      },
      observe() {
        return observeCurrent();
      },
      reserveArchiveRestore(id: string) {
        if (
          typeof id !== "string" || !id || id.length > MAX_ARCHIVE_ID_LENGTH ||
          !hasAccess() || !session.current || controller.signal.aborted ||
          restoring.size >= RESTORES_PER_WINDOW ||
          archiveRestores.size >= RESTORES_PER_PROFILE ||
          archiveRestores.has(id)
        ) return null;
        const owner = Symbol();
        archiveRestores.set(id, owner);
        restoring.add(id);
        return () => {
          // A late finally must not unlock a later attempt or generation.
          if (archiveRestores.get(id) !== owner) return;
          archiveRestores.delete(id);
          restoring.delete(id);
        };
      },
      captureMove() {
        requireAccess();
        // Even without an identity reader, a paused owner cannot prepare a
        // move to be redeemed when the document becomes ready again.
        session.ensureCurrent();
        // A location or Ready refresh invalidates the old observation. Keep
        // only comparison tokens, including potential selection fallbacks.
        // Reacquire fully checked references on the actual command.
        const expected = lookup
          ? session.observe().tabs.map((row) => row.persistentId)
          : undefined;
        let used = false;
        return () => {
          if (used) throw new Error("STALE");
          used = true;
          return observeCurrent(expected);
        };
      },
      apply(...args: Parameters<typeof session.apply>) {
        requireAccess();
        return session.apply(...args);
      },
      canMoveMember(...args: Parameters<typeof session.canMoveMember>) {
        requireAccess();
        return session.canMoveMember(...args);
      },
      selectMember(...args: Parameters<typeof session.selectMember>) {
        requireAccess();
        return session.selectMember(...args);
      },
      moveMember(...args: Parameters<typeof session.moveMember>) {
        requireAccess();
        return session.moveMember(...args);
      },
      assignMissingMember(
        ...args: Parameters<typeof session.assignMissingMember>
      ) {
        requireAccess();
        return session.assignMissingMember(...args);
      },
      assignOpenedMember(event: Event, to: string) {
        requireAccess();
        return session.assignOpenedMember(event, to);
      },
      recordLastShown(...args: Parameters<typeof session.recordLastShown>) {
        requireAccess();
        return session.recordLastShown(...args);
      },
      revealSplit(...args: Parameters<typeof session.revealSplit>) {
        requireAccess();
        return session.revealSplit(...args);
      },
      changes(cursor: string) {
        requireAccess();
        return session.changes(cursor);
      },
      close: stop,
    });
  } catch (error) {
    stop();
    throw error;
  }
}
