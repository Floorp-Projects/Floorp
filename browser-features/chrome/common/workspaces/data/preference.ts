// SPDX-License-Identifier: MPL-2.0

import { ordinaryWorkspaceWindow } from "./window-scope.ts";
import { trackStore } from "@solid-primitives/deep";
import { batch, createEffect, onCleanup } from "solid-js";
import { createStore, reconcile, unwrap } from "solid-js/store";

function serialize(value: object): string {
  return JSON.stringify(
    value,
    (_key, item) => item instanceof Map ? [...item] : item,
  );
}

/**
 * Only an absent preference allows first-run initialization. Keep an unreadable
 * preference intact, including when another window replaces a previously valid
 * value. A valid external replacement becomes the new source of truth.
 */
export function createWorkspacePreference<T extends object>(
  key: string,
  initial: T,
  decode: (input: unknown, current?: T) => T | null,
) {
  // Other legacy UI can statically import these modules without starting
  // the controller. Keep its local defaults inert even in that case.
  if (!ordinaryWorkspaceWindow(window)) {
    const [store] = createStore<T>(initial);
    return [store, () => {}, () => false] as const;
  }
  const prefs = Services.prefs;
  function currentBytes(): string | null {
    return prefs.getPrefType(key) === prefs.PREF_INVALID
      ? null
      : prefs.getStringPref(key);
  }

  // undefined blocks writes. null permits creation only at first load.
  let observed: string | null | undefined;
  function read(current?: T): T | null {
    try {
      const raw = currentBytes();
      if (raw === null) {
        // An external clear must not be undone by a stale window.
        observed = current === undefined ? null : undefined;
        return null;
      }
      const value = decode(JSON.parse(raw), current);
      if (value !== null) {
        observed = raw;
        return value;
      }
    } catch {
      // Never log pref contents or parse errors that might include them.
    }
    observed = undefined;
    console.error("[Workspaces] Unreadable preference, preserving", key);
    return null;
  }

  function isCurrent(): boolean {
    try {
      return observed !== undefined && observed === currentBytes();
    } catch {
      return false;
    }
  }

  const [store, setStore] = createStore<T>(read() ?? initial);
  let previous = observed === null ? null : serialize(unwrap(store));
  createEffect(() => {
    trackStore(store);
    if (!isCurrent()) return;
    const value = serialize(unwrap(store));
    if (previous === value) return;
    prefs.setStringPref(key, value);
  });

  const observer = () => {
    const value = read(unwrap(store));
    if (value === null) return;
    // One preference change must never publish a mix of old and new fields.
    batch(() => {
      setStore(reconcile(value));
      previous = serialize(unwrap(store));
    });
  };
  prefs.addObserver(key, observer);
  onCleanup(() => prefs.removeObserver(key, observer));
  return [store, setStore, isCurrent] as const;
}
