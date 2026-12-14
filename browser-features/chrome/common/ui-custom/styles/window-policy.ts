// SPDX-License-Identifier: MPL-2.0

import { createSignal, onCleanup } from "solid-js";

/** Resolve and subscribe independently for each style in the shared UI root. */
export function followWindowPolicy<P extends string>(
  name: string,
  legacy: P,
  resolve: () =>
    | ((listener: (value: P | null) => void) => () => void)
    | undefined,
) {
  let active = true;
  let release: (() => void) | undefined;
  const inactive = { hosted: true, value: () => null };
  function stop() {
    active = false;
    const detach = release;
    release = undefined;
    try {
      detach?.();
    } catch {
      console.error("[UICustomization] Failed to release policy", name);
    }
  }
  // The initial notification can dispose the root before subscribe returns.
  onCleanup(stop);
  try {
    const observe = resolve();
    if (!active) return inactive;
    if (observe === undefined) return { hosted: false, value: () => legacy };
    const [value, setValue] = createSignal<P | null>(null);
    const detach = observe((policy) => {
      if (active) setValue(() => policy);
    });
    if (typeof detach !== "function") {
      throw new Error("Invalid policy subscription");
    }
    release = detach;
    if (!active) {
      stop();
      return inactive;
    }
    return { hosted: true, value };
  } catch {
    // A failed lookup cannot establish that legacy handling is allowed.
    // Discard even an initial publication made before subscribe threw.
    stop();
    console.error("[UICustomization] Failed to observe policy", name);
    return inactive;
  }
}
