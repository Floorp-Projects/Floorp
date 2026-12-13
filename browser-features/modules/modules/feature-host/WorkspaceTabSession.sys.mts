// SPDX-License-Identifier: MPL-2.0

import { featureRecovery } from "../FeatureRecovery.sys.mts";
import { isEligibleFeatureWindow } from "./WindowIdentity.sys.mts";
import { openTabSession } from "./TabSession.sys.mts";

const TRIAL = "nora.dev.workspace_tab_session";
const ENABLED = "floorp.workspaces.enabled";
const uuid = () => Services.uuid.generateUUID().toString();
const generations = new WeakMap<Document, number>();

// Temporary adapter for the legacy controller. Core constructs the authority
// and owns the pref observers, so a hung or discarded feature need not stop
// cooperatively to recover its hidden tabs.
export async function admitWorkspaceTabs(win: Window, signal: AbortSignal) {
  const mode = Services.prefs.getStringPref("nora.startup.mode", "");
  const allowed = () =>
    Services.prefs.getBoolPref(TRIAL, false) &&
    Services.prefs.getBoolPref(ENABLED, true);
  if (
    (import.meta.env.MODE !== "dev" && import.meta.env.MODE !== "test") ||
    (mode !== "dev" && mode !== "test") || featureRecovery.blocked ||
    !allowed() || !isEligibleFeatureWindow(win) || signal.aborted
  ) throw new Error("Workspaces tab session unavailable");
  const doc = win.document;
  const clock = win.performance;
  if (!clock) throw new Error("Missing workspace clock");
  const generation = (generations.get(doc) ?? 0) + 1;
  generations.set(doc, generation);
  const controller = new AbortController();
  const stop = () => controller.abort();
  const changed = () => {
    if (!allowed()) stop();
  };
  const cleanup = () => {
    signal.removeEventListener("abort", stop);
    win.removeEventListener("unload", stop);
    win.removeEventListener("SSWindowRestoring", stop);
    for (const pref of [TRIAL, ENABLED]) {
      Services.prefs.removeObserver(pref, changed);
    }
  };
  signal.addEventListener("abort", stop, { once: true });
  win.addEventListener("unload", stop, { once: true });
  win.addEventListener("SSWindowRestoring", stop, { once: true });
  for (const pref of [TRIAL, ENABLED]) {
    Services.prefs.addObserver(pref, changed);
  }
  controller.signal.addEventListener("abort", cleanup, { once: true });
  try {
    const session = await openTabSession(win, {
      featureId: "workspaces",
      epoch: uuid(),
      generation,
    }, {
      eligible: () => isEligibleFeatureWindow(win),
      now: () => clock.now(),
      uuid,
      signal: controller.signal,
    });
    if (!session.current || generations.get(doc) !== generation) {
      throw new Error("stale Workspaces tab session");
    }
    return Object.freeze({
      get current() {
        return session.current;
      },
      observe: session.observe,
      apply: session.apply,
      changes: session.changes,
      close: stop,
    });
  } catch (error) {
    stop();
    throw error;
  }
}
