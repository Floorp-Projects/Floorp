// SPDX-License-Identifier: MPL-2.0

// Core owns this switch. Never import a package, its catalog, or its journal
// here. A broken host must not take down the next-start control.
const BLOCK_PREF = "nora.featureHost.disableOnStartup";

function readBlocked(): boolean {
  try {
    return Services.prefs.getBoolPref(BLOCK_PREF, false);
  } catch {
    return true;
  }
}

type Status =
  | "active"
  | "disabled"
  | "starting"
  | "failed"
  | "quarantined"
  | "stopping"
  | "stopped"
  | "manual";

interface ManagedHost {
  readonly recoveryStatus: Status;
  readonly diagnostics: { readonly stateRevision: number };
  disable(txId: string, revision: number): Promise<{ status: string }>;
  shutdown(): Promise<{ errors: readonly string[]; timedOut: boolean }>;
}

interface Entry {
  status: Status;
  host?: ManagedHost;
}

const entries = new Map<string, Entry>();
const blocked = Services.appinfo.inSafeMode || readBlocked();

export const featureRecovery = Object.freeze({
  // Immutable for this process, including modules loaded by a later window.
  blocked,
  get blockedOnStartup() {
    return readBlocked();
  },
  setBlockedOnStartup(value: boolean) {
    const prefs = Services.prefs;
    const previous = prefs.prefHasUserValue(BLOCK_PREF)
      ? prefs.getBoolPref(BLOCK_PREF)
      : undefined;
    prefs.setBoolPref(BLOCK_PREF, value);
    try {
      if (prefs.getBoolPref(BLOCK_PREF) !== value) {
        throw new Error("FeatureHost startup preference unavailable");
      }
      prefs.savePrefFile(null as unknown as nsIFile);
    } catch (error) {
      // The checkbox reads the live pref. Do not report a failed save
      // as successful or overwrite an intervening change.
      if (prefs.getBoolPref(BLOCK_PREF) === value) {
        if (previous === undefined) prefs.clearUserPref(BLOCK_PREF);
        else prefs.setBoolPref(BLOCK_PREF, previous);
      }
      throw error;
    }
  },

  start(id: string, open: () => Promise<ManagedHost> | "manual" | null) {
    if (entries.has(id)) return;
    if (blocked) {
      entries.set(id, { status: "stopped" });
      return;
    }
    const entry: Entry = { status: "starting" };
    entries.set(id, entry);
    const failed = () => {
      entry.status = "failed";
      console.error("[FeatureHost] startup failed", id);
    };
    try {
      const opening = open();
      if (opening === null || opening === "manual") {
        entry.status = opening ?? "disabled";
        return;
      }
      void opening.then((host) => {
        entry.host = host;
      }, failed);
    } catch {
      failed();
    }
  },

  snapshot() {
    return Array.from(entries, ([id, entry]) => ({
      id,
      status: entry.host?.recoveryStatus ?? entry.status,
    }));
  },

  async disable(id: string) {
    const entry = entries.get(id);
    const host = entry?.host;
    const initialStatus = host?.recoveryStatus;
    if (!entry || !host || initialStatus !== "active") {
      throw new Error("Feature not active");
    }
    entry.host = undefined;
    entry.status = "stopping";
    let quarantined = false;
    try {
      const result = await host.disable(
        Services.uuid.generateUUID().toString().slice(1, -1),
        host.diagnostics.stateRevision,
      );
      if (result.status === "succeeded") {
        entry.host = host;
        return;
      }
      quarantined = result.status === "failed_quarantined";
    } catch {
      // A rejected transaction cannot establish durable disable intent.
    }
    // Even a full queue or an unwritable journal must not leave the live
    // generation authorized. Shutdown revokes before it drains the queue.
    entry.status = "quarantined";
    const report = await host.shutdown();
    // Shutdown may have nothing left to dispose after a failed cleanup.
    if (
      !quarantined && host.recoveryStatus !== "quarantined" &&
      !report.timedOut && !report.errors.length
    ) entry.status = "stopped";
    throw new Error("Feature disable not confirmed");
  },
});
