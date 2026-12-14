// SPDX-License-Identifier: MPL-2.0

import { featureRecovery } from "../FeatureRecovery.sys.mts";
import {
  isCandidateFeatureWindow,
  isClosingFeatureDocument,
  isEligibleFeatureWindow,
} from "./WindowIdentity.sys.mts";
import type {
  Listener,
  PlacementState,
  WindowPlacement,
  WindowPolicyLease,
} from "./WindowPlacementRegistry.types.ts";

// Bound synchronous fan-out during publication, preview and shutdown.
// Each trial policy has an independent registry in each normal window.
const MAX_LISTENERS_PER_WINDOW = 128;

function readExperimentEnabled(pref: string): boolean {
  if (featureRecovery.blocked) return false;
  if (import.meta.env.MODE !== "dev" && import.meta.env.MODE !== "test") {
    return false;
  }
  const mode = Services.prefs.getStringPref("nora.startup.mode", "");
  return (mode === "dev" || mode === "test") &&
    Services.prefs.getBoolPref(pref, false);
}

// A chrome WindowProxy can outlive its document. Only withdrawal may
// reach the same normal document after its toolbar has been hidden.
function policyDocument(window: Window, withdrawing = false) {
  try {
    const document = window.document;
    const eligible = withdrawing
      ? isCandidateFeatureWindow(window)
      : isEligibleFeatureWindow(window);
    if (eligible && window.document === document) return document;
  } catch {
    // Closing windows can already have lost their document or docshell.
  }
}

function deliver<P extends string>(
  state: PlacementState<P>,
  entry: WindowPlacement<P> | undefined,
  listener: Listener<P>,
  placement: P | null,
) {
  // TypeScript permits async callbacks for void listeners. Even a
  // successful withdrawal cannot undo an effect that may run after it.
  const result: unknown = listener(placement);
  if (
    !result || (typeof result !== "object" && typeof result !== "function")
  ) return;
  try {
    if (!("then" in result)) return;
    void Promise.resolve(result).catch(() => {});
  } catch {
    // A return value we cannot inspect cannot prove completion either.
  }
  if (entry) {
    entry.asyncNotification = true;
    state.unconfirmed.add(entry.document);
  }
  throw new Error("window policy notifications must be synchronous");
}

function notify<P extends string>(
  state: PlacementState<P>,
  window: Window,
  entry: WindowPlacement<P>,
  closedDocument?: Document,
): unknown[] {
  const errors: unknown[] = [];
  const placement = entry.value;
  for (const listener of Array.from(entry.listeners)) {
    // A preview listener may retire its own lease. The nested removal
    // has already notified every remaining listener in this window.
    const current = closedDocument
      ? placement === null && closedDocument === entry.document &&
        isClosingFeatureDocument(window, closedDocument)
      : policyDocument(window, placement === null || entry.muted) ===
        entry.document;
    if (
      !current ||
      state.windows.get(window) !== entry || entry.value !== placement
    ) {
      // Do not send a withdrawal into a private or replaced document.
      // If the old document returns, a missed removal is still unproven.
      if (placement === null) state.unconfirmed.add(entry.document);
      break;
    }
    if (!entry.listeners.has(listener)) continue;
    try {
      // The preceding listener may have shut down the host. The lease still
      // reserves this slot until cleanup, which must reach every subscriber.
      if (placement !== null && entry.current?.() === false) break;
      deliver(state, entry, listener, entry.muted ? null : placement);
    } catch (error) {
      // Publication may still be compensated, and muting for a preview
      // is reversible. Only a failed removal fences the next owner.
      if (placement === null) state.unconfirmed.add(entry.document);
      errors.push(error);
    }
  }
  // A previous preview or initial subscription might have returned
  // before its effect completed. Still withdraw every other listener.
  if (entry.asyncNotification && !errors.length) {
    errors.push(new Error("window policy cleanup unconfirmed"));
  }
  return errors;
}

export function createWindowPlacementRegistry<const P extends string>(
  stateKey: symbol,
  pref: string,
  name: string,
  allowed: readonly P[],
  field: "placement" | "visibility" | "mode" = "placement",
) {
  const label = `${name} ${field}`;
  // The canonical system module and bundled startup share each feature's
  // initial gate and window ownership, including when loaded independently.
  const registryGlobal = globalThis as typeof globalThis & {
    [key: symbol]: PlacementState<P> | undefined;
  };
  if (!registryGlobal[stateKey]) {
    Object.defineProperty(registryGlobal, stateKey, {
      value: {
        enabled: readExperimentEnabled(pref),
        windows: new WeakMap(),
        unconfirmed: new WeakSet(),
      },
    });
  }
  const state = registryGlobal[stateKey]!;

  function windowPlacement(window: Window): WindowPlacement<P> | undefined {
    const document = policyDocument(window);
    if (!document) return;
    let entry = state.windows.get(window);
    if (entry?.document !== document) {
      entry?.listeners.clear();
      entry = {
        document,
        value: null,
        muted: false,
        notifying: false,
        asyncNotification: false,
        listeners: new Set(),
      };
      state.windows.set(window, entry);
    }
    return entry;
  }

  function isPlacement(value: unknown): value is P {
    return allowed.some((placement) => value === placement);
  }

  // Explicit test hosts also use this registry. Opt-in is applied at startup
  // and by the chrome subscriber, independently of publication.
  function publish(
    window: Window,
    placement: P,
    onFailedUndo?: () => void,
    current?: () => boolean,
  ): WindowPolicyLease {
    if (!isPlacement(placement)) throw new Error(`invalid ${label}`);
    const entry = windowPlacement(window);
    if (!entry) throw new Error(`ineligible ${name} window`);
    if (state.unconfirmed.has(entry.document)) {
      throw new Error(`${label} cleanup unconfirmed`);
    }
    if (entry.value !== null || entry.notifying) {
      throw new Error(`${label} already owned`);
    }
    entry.notifying = true;
    entry.value = placement;
    entry.current = current;
    try {
      const errors = notify(state, window, entry);
      if (errors.length) {
        entry.value = null;
        entry.current = undefined;
        errors.push(...notify(state, window, entry));
        // No lease will be returned to the resource scope. Report only
        // uncertainty, never the contents of a chrome listener's error.
        if (state.unconfirmed.has(entry.document)) onFailedUndo?.();
        throw new AggregateError(
          errors,
          `${label} publication failed`,
        );
      }
    } finally {
      entry.notifying = false;
    }
    let released = false;
    const release = (closedDocument?: Document) => {
      if (released) return;
      released = true;
      entry.muted = false;
      const notifying = entry.notifying;
      entry.notifying = true;
      entry.value = null;
      entry.current = undefined;
      try {
        const errors = notify(state, window, entry, closedDocument);
        if (errors.length) {
          throw new AggregateError(errors, `${label} removal failed`);
        }
      } finally {
        // Keep the slot reserved until the outer preview callback returns.
        entry.notifying = notifying;
      }
    };
    return Object.assign(release, {
      include(enabled: boolean) {
        if (
          entry.notifying || entry.asyncNotification ||
          policyDocument(window) !== entry.document ||
          state.windows.get(window) !== entry || released ||
          entry.current?.() === false
        ) {
          throw new Error("stale window policy");
        }
        if (entry.muted === !enabled) return;
        entry.notifying = true;
        entry.muted = !enabled;
        try {
          const errors = notify(state, window, entry);
          if (errors.length) {
            throw new AggregateError(errors, "policy preview failed");
          }
        } finally {
          entry.notifying = false;
        }
      },
    });
  }

  function observe(window: Window, callback: Listener<P>): () => void {
    const entry = windowPlacement(window);
    if (!entry) {
      deliver(state, entry, callback, null);
      return () => {};
    }
    // Each subscription has its own release, including duplicate callbacks.
    if (entry.listeners.size >= MAX_LISTENERS_PER_WINDOW) {
      throw new Error("window policy listener limit");
    }
    const listener: Listener<P> = (value) => callback(value);
    entry.listeners.add(listener);
    try {
      const snapshot = entry.muted || entry.current?.() === false
        ? null
        : entry.value;
      deliver(state, entry, listener, snapshot);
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
    usesHosted: (window: Window) => state.enabled && !!policyDocument(window),
    isPlacement,
    publish,
    observe,
  };
}
