// SPDX-License-Identifier: MPL-2.0

import { isEligibleFeatureWindow } from "./WindowIdentity.sys.mts";
export { FINDBAR_PLACEMENT_DEFINITION } from "../../../packages/findbar-placement/catalog.ts";

export type FindbarPlacement = "top" | "browser-default";
export type FindbarPlacementListener = (value: FindbarPlacement | null) => void;

interface WindowPlacement {
  value: FindbarPlacement | null;
  notifying: boolean;
  listeners: Set<FindbarPlacementListener>;
}

function readExperimentEnabled(): boolean {
  if (import.meta.env.MODE !== "dev" && import.meta.env.MODE !== "test") {
    return false;
  }
  const mode = Services.prefs.getStringPref("nora.startup.mode", "");
  return (mode === "dev" || mode === "test") &&
    Services.prefs.getBoolPref("nora.dev.findbar_placement_feature", false);
}

interface FindbarState {
  readonly enabled: boolean;
  readonly windows: WeakMap<Window, WindowPlacement>;
}

// Bundled entry points and the canonical system module share one startup
// decision and one ownership record for each browser window.
const stateKey = Symbol.for("floorp.featureHost.findbarPlacement");
const registryGlobal = globalThis as typeof globalThis & {
  [stateKey]?: FindbarState;
};
if (!registryGlobal[stateKey]) {
  Object.defineProperty(registryGlobal, stateKey, {
    value: { enabled: readExperimentEnabled(), windows: new WeakMap() },
  });
}
const state = registryGlobal[stateKey]!;

export function findbarPlacementExperimentEnabled(): boolean {
  return state.enabled;
}

export function usesHostedFindbarPlacement(window: Window): boolean {
  return state.enabled && isEligibleFeatureWindow(window);
}

function windowPlacement(window: Window): WindowPlacement {
  let entry = state.windows.get(window);
  if (!entry) {
    entry = { value: null, notifying: false, listeners: new Set() };
    state.windows.set(window, entry);
  }
  return entry;
}

function notify(entry: WindowPlacement): unknown[] {
  const errors: unknown[] = [];
  for (const listener of Array.from(entry.listeners)) {
    if (!entry.listeners.has(listener)) continue;
    try {
      listener(entry.value);
    } catch (error) {
      errors.push(error);
    }
  }
  return errors;
}

// The trusted registry also serves explicitly opened test hosts. Only startup
// and the regular chrome subscriber select the experiment from preferences.
export function publishFindbarPlacement(
  window: Window,
  placement: FindbarPlacement,
): () => void {
  if (!isEligibleFeatureWindow(window)) {
    throw new Error("ineligible findbar window");
  }
  if (placement !== "top" && placement !== "browser-default") {
    throw new Error("invalid findbar placement");
  }
  const entry = windowPlacement(window);
  if (entry.value !== null || entry.notifying) {
    throw new Error("findbar placement already owned");
  }
  entry.notifying = true;
  entry.value = placement;
  try {
    const errors = notify(entry);
    if (errors.length) {
      entry.value = null;
      errors.push(...notify(entry));
      throw new AggregateError(errors, "findbar placement publication failed");
    }
  } finally {
    entry.notifying = false;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.notifying = true;
    entry.value = null;
    try {
      const errors = notify(entry);
      if (errors.length) {
        throw new AggregateError(errors, "findbar placement removal failed");
      }
    } finally {
      entry.notifying = false;
    }
  };
}

export function observeFindbarPlacement(
  window: Window,
  callback: FindbarPlacementListener,
): () => void {
  if (!isEligibleFeatureWindow(window)) {
    callback(null);
    return () => {};
  }
  const entry = windowPlacement(window);
  // A callback may subscribe twice. Each registration owns its own release.
  const listener: FindbarPlacementListener = (value) => callback(value);
  entry.listeners.add(listener);
  try {
    listener(entry.value);
  } catch (error) {
    entry.listeners.delete(listener);
    throw error;
  }
  return () => {
    entry.listeners.delete(listener);
  };
}
