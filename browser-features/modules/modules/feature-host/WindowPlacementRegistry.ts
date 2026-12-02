// SPDX-License-Identifier: MPL-2.0

import { isEligibleFeatureWindow } from "./WindowIdentity.sys.mts";

type Listener<P extends string> = (value: P | null) => void;

interface WindowPlacement<P extends string> {
  value: P | null;
  notifying: boolean;
  listeners: Set<Listener<P>>;
}

interface PlacementState<P extends string> {
  readonly enabled: boolean;
  readonly windows: WeakMap<Window, WindowPlacement<P>>;
}

function readExperimentEnabled(pref: string): boolean {
  if (import.meta.env.MODE !== "dev" && import.meta.env.MODE !== "test") {
    return false;
  }
  const mode = Services.prefs.getStringPref("nora.startup.mode", "");
  return (mode === "dev" || mode === "test") &&
    Services.prefs.getBoolPref(pref, false);
}

function notify<P extends string>(entry: WindowPlacement<P>): unknown[] {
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

export function createWindowPlacementRegistry<const P extends string>(
  stateKey: symbol,
  pref: string,
  name: string,
  allowed: readonly P[],
  field: "placement" | "visibility" = "placement",
) {
  const label = `${name} ${field}`;
  // The canonical system module and bundled startup share each feature's
  // initial gate and window ownership, including when loaded independently.
  const registryGlobal = globalThis as typeof globalThis & {
    [key: symbol]: PlacementState<P> | undefined;
  };
  if (!registryGlobal[stateKey]) {
    Object.defineProperty(registryGlobal, stateKey, {
      value: { enabled: readExperimentEnabled(pref), windows: new WeakMap() },
    });
  }
  const state = registryGlobal[stateKey]!;

  function windowPlacement(window: Window): WindowPlacement<P> {
    let entry = state.windows.get(window);
    if (!entry) {
      entry = { value: null, notifying: false, listeners: new Set() };
      state.windows.set(window, entry);
    }
    return entry;
  }

  function isPlacement(value: unknown): value is P {
    return allowed.some((placement) => value === placement);
  }

  // Explicit test hosts also use this registry. Opt-in is applied at startup
  // and by the chrome subscriber, independently of publication.
  function publish(window: Window, placement: P): () => void {
    if (!isEligibleFeatureWindow(window)) {
      throw new Error(`ineligible ${name} window`);
    }
    if (!isPlacement(placement)) throw new Error(`invalid ${label}`);
    const entry = windowPlacement(window);
    if (entry.value !== null || entry.notifying) {
      throw new Error(`${label} already owned`);
    }
    entry.notifying = true;
    entry.value = placement;
    try {
      const errors = notify(entry);
      if (errors.length) {
        entry.value = null;
        errors.push(...notify(entry));
        throw new AggregateError(
          errors,
          `${label} publication failed`,
        );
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
          throw new AggregateError(errors, `${label} removal failed`);
        }
      } finally {
        entry.notifying = false;
      }
    };
  }

  function observe(window: Window, callback: Listener<P>): () => void {
    if (!isEligibleFeatureWindow(window)) {
      callback(null);
      return () => {};
    }
    const entry = windowPlacement(window);
    // Each subscription has its own release, including duplicate callbacks.
    const listener: Listener<P> = (value) => callback(value);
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

  return {
    experimentEnabled: () => state.enabled,
    usesHosted: (window: Window) =>
      state.enabled && isEligibleFeatureWindow(window),
    isPlacement,
    publish,
    observe,
  };
}
