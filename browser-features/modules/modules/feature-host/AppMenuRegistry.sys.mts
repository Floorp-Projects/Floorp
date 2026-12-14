// SPDX-License-Identifier: MPL-2.0

import { isEligibleFeatureWindow } from "./WindowIdentity.sys.mts";
import {
  HUB_PANEL_MENU_BUTTON_ID,
  HUB_PANEL_MENU_COMMAND,
  HUB_PANEL_MENU_FEATURE_ID,
  HUB_PANEL_MENU_LOCALIZATION_KEY,
  HUB_PANEL_MENU_SLOT,
  HUB_PANEL_MENU_TRIGGER_ID,
  HUB_PANEL_MENU_URL,
  openHubTab,
} from "./HubPanelMenuCommand.ts";
import type { HubMenuWindow } from "./HubPanelMenuCommand.types.ts";
export {
  HUB_PANEL_MENU_BUTTON_ID,
  HUB_PANEL_MENU_FEATURE_ID,
  HUB_PANEL_MENU_LOCALIZATION_KEY,
  HUB_PANEL_MENU_SLOT,
  HUB_PANEL_MENU_TRIGGER_ID,
  HUB_PANEL_MENU_URL,
};
const DEFAULT_READY_TIMEOUT_MS = 2_000;
const WAIT_TIMEOUT = "app-menu adapter readiness timed out";
const WAIT_CLEANUP_FAILED = "app-menu readiness cleanup failed";
const { setTimeout, clearTimeout } = ChromeUtils.importESModule(
  "resource://gre/modules/Timer.sys.mjs",
);

function menuNow(): number {
  return (ChromeUtils as typeof ChromeUtils & { now(): number }).now();
}

export interface AppMenuOwner {
  readonly featureId: string;
  readonly hostEpoch: string;
  readonly generation: number;
}

export interface AppMenuDescriptor {
  readonly command: typeof HUB_PANEL_MENU_COMMAND;
}

export interface AppMenuRenderRequest {
  readonly owner: AppMenuOwner;
  readonly descriptor: AppMenuDescriptor;
  readonly buttonId: typeof HUB_PANEL_MENU_BUTTON_ID;
  readonly slot: typeof HUB_PANEL_MENU_SLOT;
  readonly localizationKey: typeof HUB_PANEL_MENU_LOCALIZATION_KEY;
  readonly url: typeof HUB_PANEL_MENU_URL;
  readonly enabled: boolean;
}

export type AppMenuAcknowledgement = "rendered" | "deferred" | null;
export type AppMenuRemovalReason = "replacement" | "remove";
export type AppMenuFailureKind = "render" | "readiness-timeout";
// Recovery of the selected package takes precedence over candidate failures.
// A verified rejection is more specific than a distribution outage.
const fallbackPriority = [
  "recovery-unavailable",
  "verification-failed",
  "distribution-unavailable",
] as const;
export type AppMenuFallbackReason = typeof fallbackPriority[number];

export function createHubPanelMenuSignedFallback(owner: symbol) {
  const registry = getSharedAppMenuRegistry();
  let candidateFallback: AppMenuFallbackReason | null = null;
  return {
    sync(state: {
      healthy: boolean;
      keepStopped: boolean;
      recoveryUnavailable: boolean;
      candidateFailure: "rejected" | "unavailable" | null;
    }): void {
      if (state.healthy || state.keepStopped) candidateFallback = null;
      else if (state.candidateFailure === "rejected") {
        candidateFallback = "verification-failed";
      } else if (state.candidateFailure === "unavailable") {
        candidateFallback = "distribution-unavailable";
      }
      registry.setFallback(
        owner,
        !state.keepStopped && state.recoveryUnavailable
          ? "recovery-unavailable"
          : candidateFallback,
      );
    },
    close(): void {
      registry.setFallback(owner, null);
    },
  };
}

export interface AppMenuAdapter {
  render(request: AppMenuRenderRequest): AppMenuAcknowledgement;
  setEnabled(owner: AppMenuOwner, enabled: boolean): void;
  remove(request: AppMenuRenderRequest, reason: AppMenuRemovalReason): void;
  setFallback?(reason: AppMenuFallbackReason | null): void;
}

export interface AppMenuGenerationLease {
  readonly owner: AppMenuOwner;
  readonly id: string;
}

export interface AppMenuHostClaim {
  readonly featureId: string;
  readonly hostEpoch: string;
  release(): void;
}

export interface AppMenuAdapterConnection {
  readonly id: string;
  notifyReady(): void;
  invoke(owner: AppMenuOwner): boolean;
  reportFailure(owner: AppMenuOwner, error: Error): boolean;
  dispose(): void;
}

interface AdapterEntry {
  readonly window: Window;
  readonly document: Document;
  readonly adapter: AppMenuAdapter;
  readonly connection: AppMenuAdapterConnection;
  disposed: boolean;
  deliveryOwner: AppMenuOwner | null;
  deliveryLease: AppMenuGenerationLease | null;
  disablingLease?: AppMenuGenerationLease;
  deliveredOwner: AppMenuOwner | null;
  deliveredLease: AppMenuGenerationLease | null;
}

interface WindowWaiter {
  readonly lease: AppMenuGenerationLease;
  readonly phase: "staged" | "published";
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly onUnload: EventListener;
  readonly onAbort: () => void;
  readonly expireIfLate: () => boolean;
  settled: boolean;
}

interface LeaseState {
  readonly owner: AppMenuOwner;
  readonly windows: Map<Window, Document>;
  readonly acknowledgements: Map<Window, AppMenuAdapterConnection>;
  readonly waiters: Map<Window, Set<WindowWaiter>>;
  readonly expired: WeakSet<Window>;
  waitCleanupFailed: boolean;
  readonly isCurrent: () => boolean;
  readonly onFailure: (
    owner: AppMenuOwner,
    connectionId: string,
    error: Error,
    kind: AppMenuFailureKind,
  ) => void;
  descriptor: AppMenuDescriptor | null;
  staged: boolean;
  published: boolean;
  enabled: boolean;
  revoked: boolean;
  failure: Error | null;
}

// Do not coerce or retain a rejection from a window. Even reading its
// message can run adapter code before Core revokes the acknowledgement.
function renderFailure(value: unknown): Error {
  try {
    if (
      Error.isError(value) &&
      Object.getOwnPropertyDescriptor(value, "message")?.value ===
        "invalid HUB menu label"
    ) return new Error("invalid HUB menu label");
  } catch {
    // The window's compartment may already have gone away.
  }
  return new Error("app-menu adapter render failed");
}

function sameOwner(left: AppMenuOwner | null, right: AppMenuOwner): boolean {
  return left?.featureId === right.featureId &&
    left.hostEpoch === right.hostEpoch && left.generation === right.generation;
}

export class AppMenuRegistry {
  readonly #leases = new Map<AppMenuGenerationLease, LeaseState>();
  readonly #connections = new WeakMap<Window, AdapterEntry>();
  readonly #entries = new Set<AdapterEntry>();
  #staged: AppMenuGenerationLease | null = null;
  #active: AppMenuGenerationLease | null = null;
  readonly #claims = new Map<string, AppMenuHostClaim>();
  #onAdapterReady?: (window: Window) => void;
  readonly #highestGeneration = new WeakMap<AppMenuHostClaim, number>();
  // Multiple signed test roots can report failures before claiming the menu.
  // Each root can update or withdraw only its own report.
  readonly #fallbackOwners = new Map(
    fallbackPriority.map((reason) => [reason, new Set<symbol>()] as const),
  );

  get #fallbackReason(): AppMenuFallbackReason | null {
    for (const [reason, owners] of this.#fallbackOwners) {
      if (owners.size) return reason;
    }
    return null;
  }

  setFallback(owner: symbol, reason: AppMenuFallbackReason | null): void {
    const previous = this.#fallbackReason;
    for (const [key, owners] of this.#fallbackOwners) {
      if (key === reason) owners.add(owner);
      else owners.delete(owner);
    }
    if (previous === this.#fallbackReason) return;
    for (const entry of [...this.#entries]) this.#notifyFallback(entry);
  }

  #notifyFallback(entry: AdapterEntry): void {
    if (!this.#currentAdapter(entry)) return;
    try {
      entry.adapter.setFallback?.(this.#fallbackReason);
    } catch {
      console.error("[AppMenuRegistry] HUB fallback rendering failed");
    }
  }

  hasAdapter(window: Window): boolean {
    const entry = this.#connections.get(window);
    return !!entry && this.#currentAdapter(entry);
  }

  #currentAdapter(entry: AdapterEntry): boolean {
    return !entry.disposed && isEligibleFeatureWindow(entry.window) &&
      entry.window.document === entry.document &&
      this.#connections.get(entry.window) === entry;
  }

  // A chrome reload can reuse the WindowProxy, but never the previous
  // document's acknowledgement or an unfinished readiness wait.
  #forgetReplacedDocuments(window: Window, document: Document): void {
    for (const [lease, state] of this.#leases) {
      const previous = state.windows.get(window);
      if (previous && previous !== document) this.forgetWindow(lease, window);
    }
  }

  claimHost(
    featureId: string,
    hostEpoch: string,
    onAdapterReady?: (window: Window) => void,
  ): AppMenuHostClaim {
    if (featureId !== HUB_PANEL_MENU_FEATURE_ID || !hostEpoch) {
      throw new Error("invalid app-menu host claim");
    }
    if (this.#claims.has(featureId)) {
      throw new Error("app-menu feature owner already claimed");
    }
    let released = false;
    const claim: AppMenuHostClaim = Object.freeze({
      featureId,
      hostEpoch,
      release: () => {
        if (released) return;
        released = true;
        this.#releaseHost(claim);
      },
    });
    this.#claims.set(featureId, claim);
    // Only the fixed HUB owner may claim this slot. The callback belongs
    // to that host, not to a generation captured while chrome is loading.
    this.#onAdapterReady = onAdapterReady;
    return claim;
  }

  beginGeneration(
    owner: AppMenuOwner,
    onFailure: LeaseState["onFailure"],
    isCurrent: () => boolean,
  ): AppMenuGenerationLease {
    if (
      owner.featureId !== HUB_PANEL_MENU_FEATURE_ID ||
      !owner.hostEpoch || !Number.isSafeInteger(owner.generation) ||
      owner.generation < 1
    ) throw new Error("app-menu capability denied");
    const claim = this.#claims.get(owner.featureId);
    if (!claim || claim.hostEpoch !== owner.hostEpoch) {
      throw new Error("app-menu host is not claimed");
    }
    const previous = this.#staged ?? this.#active;
    if (previous && !this.#leases.get(previous)?.revoked) {
      throw new Error("app-menu generation is already staged");
    }
    const highestGeneration = this.#highestGeneration.get(claim) ?? 0;
    if (owner.generation <= highestGeneration) {
      throw new Error("app-menu generation is not monotonic");
    }
    this.#highestGeneration.set(claim, owner.generation);
    const stableOwner = Object.freeze({ ...owner });
    const lease = Object.freeze({
      owner: stableOwner,
      id: Services.uuid.generateUUID().toString(),
    });
    this.#leases.set(lease, {
      owner: stableOwner,
      windows: new Map(),
      acknowledgements: new Map(),
      waiters: new Map(),
      expired: new WeakSet(),
      waitCleanupFailed: false,
      isCurrent,
      onFailure,
      descriptor: null,
      staged: false,
      published: false,
      enabled: false,
      revoked: false,
      failure: null,
    });
    this.#staged = lease;
    return lease;
  }

  stageDescriptor(
    lease: AppMenuGenerationLease,
    value: unknown,
  ): void {
    const state = this.#state(lease);
    if (this.#staged !== lease || state.staged || state.revoked) {
      throw new Error("stale app-menu candidate");
    }
    if (
      typeof value !== "object" || value === null ||
      Array.isArray(value) || Object.keys(value).length !== 1 ||
      (value as Record<string, unknown>).command !== HUB_PANEL_MENU_COMMAND
    ) throw new Error("invalid app-menu descriptor");
    state.descriptor = Object.freeze({ command: HUB_PANEL_MENU_COMMAND });
  }

  async stageAndWait(
    lease: AppMenuGenerationLease,
    windows: readonly Window[],
    signal: AbortSignal,
    timeoutMs = DEFAULT_READY_TIMEOUT_MS,
  ): Promise<void> {
    const state = this.#state(lease);
    if (
      this.#staged !== lease || !state.descriptor || state.revoked ||
      state.published
    ) throw new Error("invalid app-menu staging state");
    state.staged = true;
    if (state.failure) throw state.failure;
    return await this.#prepareWindows(
      lease,
      windows,
      "staged",
      signal,
      timeoutMs,
    );
  }

  async publishAndWait(
    lease: AppMenuGenerationLease,
    windows: readonly Window[],
    signal: AbortSignal,
    timeoutMs = DEFAULT_READY_TIMEOUT_MS,
  ): Promise<void> {
    const state = this.#state(lease);
    if (
      this.#staged !== lease || !state.staged || !state.descriptor ||
      state.revoked
    ) throw new Error("invalid app-menu publication state");
    this.#active = lease;
    state.published = true;
    state.enabled = false;
    if (state.failure) throw state.failure;
    return await this.#prepareWindows(
      lease,
      windows,
      "published",
      signal,
      timeoutMs,
    );
  }

  enable(lease: AppMenuGenerationLease): void {
    const state = this.#state(lease);
    if (state.waitCleanupFailed) throw new Error(WAIT_CLEANUP_FAILED);
    if (
      this.#active !== lease || !state.published || state.revoked ||
      !state.descriptor
    ) throw new Error("app-menu generation is not published");
    if (state.failure) throw state.failure;
    for (const [window, document] of state.windows) {
      if (!isEligibleFeatureWindow(window) || window.document !== document) {
        continue;
      }
      const entry = this.#connections.get(window);
      if (
        entry?.document !== document ||
        state.acknowledgements.get(window) !== entry.connection
      ) {
        throw new Error("app-menu adapter readiness was revoked");
      }
    }
    state.enabled = true;
  }

  prepareEnable(
    lease: AppMenuGenerationLease,
    assertCurrent?: () => void,
  ): void {
    const state = this.#state(lease);
    if (state.waitCleanupFailed) throw new Error(WAIT_CLEANUP_FAILED);
    if (
      this.#active !== lease || !state.published || state.revoked ||
      !state.descriptor
    ) throw new Error("app-menu generation is not published");
    if (state.failure) throw state.failure;
    for (const [window, document] of state.windows) {
      if (!isEligibleFeatureWindow(window) || window.document !== document) {
        continue;
      }
      const entry = this.#connections.get(window);
      if (
        entry?.document !== document ||
        state.acknowledgements.get(window) !== entry.connection
      ) {
        throw new Error("app-menu adapter readiness was revoked");
      }
      // One adapter can synchronously retire the child or consume the
      // recovery budget. Command authority is still off during this pass.
      assertCurrent?.();
      try {
        entry.adapter.setEnabled(state.owner, true);
      } catch (error) {
        const failure = renderFailure(error);
        this.#failDelivery(state, entry, lease, failure);
        throw failure;
      }
      assertCurrent?.();
      if (state.revoked || this.#active !== lease) {
        throw new Error("app-menu generation revoked");
      }
      if (state.failure) throw state.failure;
    }
  }

  revoke(
    lease: AppMenuGenerationLease,
    reason: AppMenuRemovalReason = "remove",
  ): readonly Error[] {
    const state = this.#leases.get(lease);
    if (!state || state.revoked) return [];
    state.enabled = false;
    state.revoked = true;
    if (this.#active === lease) this.#active = null;
    if (this.#staged === lease) this.#staged = null;
    this.#rejectWaiters(state, new Error("app-menu generation revoked"));
    const failures: { entry: AdapterEntry; window: Window; error: Error }[] =
      [];
    for (const window of state.windows.keys()) {
      const entry = this.#connections.get(window);
      if (entry) {
        try {
          this.#removeDelivery(entry, lease, state, reason);
        } catch {
          failures.push({
            entry,
            window,
            error: new Error("app-menu adapter removal failed"),
          });
        }
      }
    }
    const errors = failures.map(({ error }) => error);
    if (state.waitCleanupFailed) errors.push(new Error(WAIT_CLEANUP_FAILED));
    if (failures.length && !state.failure) {
      try {
        const failure = failures[0];
        this.#recordFailure(
          state,
          lease,
          failure.window,
          failure.entry.connection.id,
          failure.error,
        );
      } catch {
        errors.push(new Error("app-menu failure callback failed"));
      }
    }
    state.acknowledgements.clear();
    state.windows.clear();
    this.#leases.delete(lease);
    return errors;
  }

  registerAdapter(
    window: Window,
    adapter: AppMenuAdapter,
  ): AppMenuAdapterConnection {
    if (window.closed || !isEligibleFeatureWindow(window)) {
      throw new Error("ineligible app-menu adapter window");
    }
    const document = window.document;
    const previous = this.#connections.get(window);
    // Removing the old readiness listeners can itself register an adapter.
    // Dispose only the connection we saw before invoking any cleanup.
    this.#forgetReplacedDocuments(window, document);
    if (previous) previous.connection.dispose();
    // remove() can synchronously install a replacement. Never overwrite its
    // connection or hand that connection to a different adapter.
    if (this.#connections.has(window)) {
      throw new Error("app-menu adapter replaced during cleanup");
    }
    if (!isEligibleFeatureWindow(window) || window.document !== document) {
      throw new Error("ineligible app-menu adapter window");
    }
    const entry = {} as AdapterEntry;
    const connection: AppMenuAdapterConnection = Object.freeze({
      id: Services.uuid.generateUUID().toString(),
      notifyReady: () => this.#notifyReady(entry),
      invoke: (owner: AppMenuOwner) => this.#invoke(entry, owner),
      reportFailure: (owner: AppMenuOwner, error: Error) =>
        this.#reportFailure(entry, owner, error),
      dispose: () => this.#disconnect(entry),
    });
    Object.assign(entry, {
      window,
      document,
      adapter,
      connection,
      disposed: false,
      deliveryOwner: null,
      deliveryLease: null,
      deliveredOwner: null,
      deliveredLease: null,
    });
    this.#connections.set(window, entry);
    this.#entries.add(entry);
    const lease = this.#leaseForWindow(window);
    if (lease) {
      const state = this.#leases.get(lease);
      if (state && this.#active === lease && state.published) {
        if (state.windows.has(window)) {
          this.#deliver(entry, lease);
        }
      } else {
        this.#deliver(entry, lease);
      }
    }
    this.#notifyFallback(entry);
    if (this.#currentAdapter(entry)) {
      this.#onAdapterReady?.(window);
    }
    return connection;
  }

  async admitWindow(
    lease: AppMenuGenerationLease,
    window: Window,
    signal: AbortSignal,
    timeoutMs = DEFAULT_READY_TIMEOUT_MS,
  ): Promise<void> {
    const state = this.#state(lease);
    if (state.revoked || window.closed) return;
    if (!isEligibleFeatureWindow(window)) {
      throw new Error("ineligible app-menu admission window");
    }
    const document = window.document;
    this.#forgetReplacedDocuments(window, document);
    if (!isEligibleFeatureWindow(window) || window.document !== document) {
      return;
    }
    state.windows.set(window, document);
    await this.#waitForWindow(
      lease,
      window,
      state.published ? "published" : "staged",
      signal,
      timeoutMs,
    );
  }

  forgetWindow(lease: AppMenuGenerationLease, window: Window): void {
    const state = this.#leases.get(lease);
    if (!state) return;
    state.windows.delete(window);
    state.expired.delete(window);
    state.acknowledgements.delete(window);
    for (const waiter of [...(state.waiters.get(window) ?? [])]) {
      waiter.resolve();
    }
  }

  closeWindow(lease: AppMenuGenerationLease | null, window: Window): void {
    const entry = this.#connections.get(window);
    const targetLease = lease ?? entry?.deliveredLease ?? null;
    const state = targetLease ? this.#leases.get(targetLease) : null;
    if (
      lease && (!state ||
        (entry?.deliveredLease && entry.deliveredLease !== lease))
    ) return;
    const errors: Error[] = [];
    if (entry) {
      entry.disposed = true;
      this.#connections.delete(window);
      this.#entries.delete(entry);
      if (state && targetLease) {
        try {
          this.#removeDelivery(entry, targetLease, state, "remove");
        } catch {
          errors.push(new Error("app-menu adapter removal failed"));
        }
      }
    }
    if (targetLease) this.forgetWindow(targetLease, window);
    if (state && errors.length && !state.failure) {
      try {
        this.#recordFailure(
          state,
          targetLease!,
          window,
          entry?.connection.id ?? "window-close",
          errors[0],
        );
      } catch {
        errors.push(new Error("app-menu failure callback failed"));
      }
    }
    if (errors.length) {
      throw new AggregateError(errors, "app-menu window cleanup failed");
    }
  }

  get diagnosticsForTests(): Readonly<{
    connections: number;
    staged: boolean;
    published: boolean;
    enabled: boolean;
    pendingAcknowledgements: number;
  }> {
    const lease = this.#active ?? this.#staged;
    const state = lease ? this.#leases.get(lease) : undefined;
    return Object.freeze({
      connections: this.#entries.size,
      staged: state?.staged ?? false,
      published: state?.published ?? false,
      enabled: state?.enabled ?? false,
      pendingAcknowledgements: state
        ? [...state.waiters.values()].reduce(
          (count, waiters) => count + waiters.size,
          0,
        )
        : 0,
    });
  }

  #state(lease: AppMenuGenerationLease): LeaseState {
    const state = this.#leases.get(lease);
    if (!state) throw new Error("unknown app-menu generation");
    return state;
  }

  #request(state: LeaseState, enabled: boolean): AppMenuRenderRequest {
    if (!state.descriptor) throw new Error("app-menu descriptor missing");
    return Object.freeze({
      owner: state.owner,
      descriptor: state.descriptor,
      buttonId: HUB_PANEL_MENU_BUTTON_ID,
      slot: HUB_PANEL_MENU_SLOT,
      localizationKey: HUB_PANEL_MENU_LOCALIZATION_KEY,
      url: HUB_PANEL_MENU_URL,
      enabled,
    });
  }

  async #prepareWindows(
    lease: AppMenuGenerationLease,
    windows: readonly Window[],
    phase: "staged" | "published",
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<void> {
    const state = this.#state(lease);
    if (signal.aborted) {
      throw new Error("app-menu wait aborted");
    }
    const targets = [...new Set(windows)].filter((window) =>
      isEligibleFeatureWindow(window) &&
      (phase === "staged" || state.windows.get(window) === window.document)
    );
    if (phase === "staged") {
      for (const window of targets) state.windows.set(window, window.document);
    }
    try {
      await Promise.all(
        targets.map((window) =>
          this.#waitForWindow(lease, window, phase, signal, timeoutMs)
        ),
      );
    } catch (error) {
      this.#rejectWaiters(
        state,
        Error.isError(error) ? error : new Error("app-menu readiness failed"),
      );
      throw error;
    }
  }

  #waitForWindow(
    lease: AppMenuGenerationLease,
    window: Window,
    phase: "staged" | "published",
    signal: AbortSignal,
    timeoutMs: number,
    deliverCurrent = true,
  ): Promise<void> {
    const state = this.#state(lease);
    if (window.closed) return Promise.resolve();
    if (state.waitCleanupFailed) {
      return Promise.reject(new Error(WAIT_CLEANUP_FAILED));
    }
    if (state.expired.has(window)) {
      return Promise.reject(new Error(WAIT_TIMEOUT));
    }
    if (signal.aborted) {
      return Promise.reject(
        new Error("app-menu wait aborted"),
      );
    }
    const existing = this.#windowWaiter(state, lease, window, phase);
    if (existing) return existing.promise;
    // Each window keeps its own interval. Synchronous adapter work can
    // consume it before the event loop gets a chance to run the timer.
    const deadline = menuNow() + timeoutMs;
    const entry = this.#connections.get(window);
    if (entry && state.acknowledgements.get(window) === entry.connection) {
      state.acknowledgements.delete(window);
    }
    let resolvePromise!: () => void;
    let rejectPromise!: (error: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    let timer: number | null = null;
    function settle(
      result: "ack" | "close" | "timeout" | "error",
      reason?: Error,
    ): void {
      if (waiter.settled) return;
      waiter.settled = true;
      // A disappearing window can reject listener removal. Do not strand
      // the transaction after cancelling its deadline or hide the failure
      // from the generation's eventual revoke.
      for (
        const cleanup of [
          () => timer !== null && clearTimeout(timer),
          () => window.removeEventListener("unload", waiter.onUnload),
          () => signal.removeEventListener("abort", waiter.onAbort),
        ]
      ) {
        try {
          cleanup();
        } catch {
          state.waitCleanupFailed = true;
        }
      }
      // Keep invocation fenced through the last listener callback.
      const waiters = state.waiters.get(window);
      waiters?.delete(waiter);
      if (waiters?.size === 0) state.waiters.delete(window);
      if (state.waitCleanupFailed) {
        state.enabled = false;
        rejectPromise(new Error(WAIT_CLEANUP_FAILED));
        return;
      }
      if (
        result === "timeout" || (result === "ack" && !(menuNow() < deadline))
      ) {
        // A second notification can arrive before the host handles the rejection.
        state.expired.add(window);
        state.acknowledgements.delete(window);
        rejectPromise(new Error(WAIT_TIMEOUT));
      } else if (result === "error") {
        rejectPromise(reason ?? new Error("app-menu wait aborted"));
      } else resolvePromise();
    }
    const onUnload: EventListener = () => settle("close");
    // The caller's reason may belong to a closed window. Never inspect
    // or retain it after clearing the waiter's deadline.
    const onAbort = () => settle("error");
    const waiter: WindowWaiter = {
      lease,
      phase,
      promise,
      resolve: () => settle(state.windows.has(window) ? "ack" : "close"),
      reject: (error) => settle("error", error),
      expireIfLate() {
        if (!waiter.settled && !(menuNow() < deadline)) settle("timeout");
        return waiter.settled;
      },
      onUnload,
      onAbort,
      settled: false,
    };
    const waiters = state.waiters.get(window) ?? new Set<WindowWaiter>();
    waiters.add(waiter);
    state.waiters.set(window, waiters);
    try {
      window.addEventListener("unload", onUnload, { once: true });
      if (waiter.settled) return promise;
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
      if (waiter.settled) return promise;
      const remaining = deadline - menuNow();
      if (!(remaining > 0)) {
        settle("timeout");
        return promise;
      }
      timer = setTimeout(() => settle("timeout"), Math.ceil(remaining));
    } catch {
      settle("error", new Error("app-menu readiness setup failed"));
      return promise;
    }
    if (deliverCurrent) {
      const current = this.#connections.get(window);
      if (current) this.#deliver(current, lease);
    }
    return promise;
  }

  #canDeliver(
    entry: AdapterEntry,
    lease: AppMenuGenerationLease,
    state: LeaseState,
  ): boolean {
    // Staging and publication render a disabled button before Core grants
    // command authority. Once enabled, the process can lose that authority
    // synchronously, before its scope has finished removing the delivery.
    return this.#currentAdapter(entry) &&
      this.#leases.get(lease) === state && !state.revoked &&
      !state.waitCleanupFailed && !state.failure &&
      state.windows.get(entry.window) === entry.document &&
      !state.expired.has(entry.window) &&
      (state.enabled
        ? this.#active === lease && state.isCurrent()
        : this.#active === lease || this.#staged === lease);
  }

  #deliver(entry: AdapterEntry, lease: AppMenuGenerationLease): void {
    const state = this.#leases.get(lease);
    if (
      !state?.descriptor || entry.deliveryOwner ||
      !this.#canDeliver(entry, lease, state)
    ) return;
    const waiter = this.#windowWaiter(
      state,
      lease,
      entry.window,
      state.published ? "published" : "staged",
    );
    if (waiter?.expireIfLate()) return;
    let acknowledgement: AppMenuAcknowledgement = null;
    let renderFailed = false;
    let renderError: unknown;
    entry.deliveryOwner = state.owner;
    entry.deliveryLease = lease;
    entry.deliveredOwner = state.owner;
    entry.deliveredLease = lease;
    try {
      acknowledgement = entry.adapter.render(
        this.#request(state, state.enabled),
      );
    } catch (error) {
      renderFailed = true;
      renderError = error;
    } finally {
      entry.deliveryOwner = null;
      entry.deliveryLease = null;
    }
    if (!this.#canDeliver(entry, lease, state)) return;
    if (waiter?.expireIfLate()) return;
    if (renderFailed) {
      this.#failDelivery(state, entry, lease, renderFailure(renderError));
      return;
    }
    if (acknowledgement === null) {
      this.#markUnavailable(state, entry, lease);
      return;
    }
    const trigger = entry.document.getElementById(
      HUB_PANEL_MENU_TRIGGER_ID,
    );
    const menuOpen = trigger?.getAttribute("open") === "true";
    if (!this.#canDeliver(entry, lease, state)) return;
    if (!trigger) {
      this.#markUnavailable(state, entry, lease);
      return;
    }
    if (
      (menuOpen && acknowledgement !== "rendered") ||
      (!menuOpen && acknowledgement !== "rendered" &&
        acknowledgement !== "deferred")
    ) {
      this.#failDelivery(
        state,
        entry,
        lease,
        new Error("invalid app-menu render acknowledgement"),
      );
      return;
    }
    state.acknowledgements.set(entry.window, entry.connection);
    this.#settleWaiters(state, entry.window, lease, true);
  }

  #markUnavailable(
    state: LeaseState,
    entry: AdapterEntry,
    lease: AppMenuGenerationLease,
  ): void {
    state.acknowledgements.delete(entry.window);
    if (!state.published || entry.disablingLease === lease) return;
    // A synchronous notification may render successfully. Allow that
    // delivery, but never recurse into disable if the view is still missing.
    entry.disablingLease = lease;
    try {
      entry.adapter.setEnabled(state.owner, false);
    } catch (error) {
      this.#failDelivery(state, entry, lease, renderFailure(error));
      return;
    } finally {
      delete entry.disablingLease;
    }
    if (
      !this.#currentAdapter(entry) ||
      state.acknowledgements.get(entry.window) === entry.connection
    ) return;
    this.#startLateReadinessWait(lease, entry.window, entry.connection.id);
  }

  #startLateReadinessWait(
    lease: AppMenuGenerationLease,
    window: Window,
    connectionId: string,
  ): void {
    const state = this.#leases.get(lease);
    if (
      !state || state.revoked || state.waitCleanupFailed || state.failure ||
      this.#active !== lease ||
      !state.published || !isEligibleFeatureWindow(window) ||
      state.windows.get(window) !== window.document ||
      state.expired.has(window) ||
      this.#windowWaiter(state, lease, window, "published") ||
      (state.enabled && !state.isCurrent())
    ) return;
    const document = state.windows.get(window);
    const promise = this.#waitForWindow(
      lease,
      window,
      "published",
      new AbortController().signal,
      DEFAULT_READY_TIMEOUT_MS,
      false,
    );
    // The rejection runs in a microtask. The same WindowProxy may already
    // have been admitted with a new document. An unproven listener cleanup
    // still applies to the whole generation, even across replacement.
    void promise.catch((error: unknown) => {
      if (!state.waitCleanupFailed) {
        try {
          if (
            window.closed || window.document !== document ||
            state.windows.get(window) !== document
          ) return;
        } catch {
          // The old window may already be a dead wrapper.
          return;
        }
      }
      if (
        state.revoked || this.#leases.get(lease) !== state ||
        this.#active !== lease
      ) return;
      this.#recordFailure(
        state,
        lease,
        window,
        connectionId,
        Error.isError(error) ? error : new Error("app-menu readiness failed"),
        // Only the registry's own expired waiter establishes a timeout.
        state.expired.has(window) && !state.waitCleanupFailed
          ? "readiness-timeout"
          : "render",
      );
    });
  }

  #failDelivery(
    state: LeaseState,
    entry: AdapterEntry,
    lease: AppMenuGenerationLease,
    failure: Error,
  ): void {
    this.#recordFailure(
      state,
      lease,
      entry.window,
      entry.connection.id,
      failure,
    );
  }

  #recordFailure(
    state: LeaseState,
    lease: AppMenuGenerationLease,
    window: Window,
    connectionId: string,
    failure: Error,
    kind: AppMenuFailureKind = "render",
  ): void {
    if (state.failure) return;
    state.failure = failure;
    state.enabled = false;
    state.acknowledgements.delete(window);
    this.#settleWaiters(state, window, lease, false, state.failure);
    state.onFailure(state.owner, connectionId, state.failure, kind);
  }

  #windowWaiter(
    state: LeaseState,
    lease: AppMenuGenerationLease,
    window: Window,
    phase: "staged" | "published",
  ): WindowWaiter | undefined {
    return [...(state.waiters.get(window) ?? [])].find((waiter) =>
      waiter.lease === lease && waiter.phase === phase && !waiter.settled
    );
  }

  #settleWaiters(
    state: LeaseState,
    window: Window,
    lease: AppMenuGenerationLease,
    ok: boolean,
    error?: Error,
  ): void {
    for (const waiter of state.waiters.get(window) ?? []) {
      if (waiter.lease !== lease) continue;
      if (ok) waiter.resolve();
      else waiter.reject(error ?? new Error("app-menu render failed"));
    }
  }

  #rejectWaiters(state: LeaseState, error: Error): void {
    for (const [window, waiters] of state.waiters) {
      for (const waiter of waiters) waiter.reject(error);
      state.waiters.delete(window);
    }
  }

  #notifyReady(entry: AdapterEntry): void {
    if (!this.#currentAdapter(entry)) return;
    const lease = this.#leaseForWindow(entry.window);
    if (lease) this.#deliver(entry, lease);
  }

  #leaseForWindow(window: Window): AppMenuGenerationLease | null {
    const staged = this.#staged;
    if (staged && this.#leases.get(staged)?.windows.has(window)) return staged;
    return this.#active ?? staged;
  }

  #reportFailure(
    entry: AdapterEntry,
    owner: AppMenuOwner,
    error: Error,
  ): boolean {
    if (!this.#currentAdapter(entry)) return false;
    const lease = [this.#staged, this.#active].find((candidate) => {
      if (!candidate) return false;
      const state = this.#leases.get(candidate);
      if (
        !state || state.revoked || state.failure ||
        state.windows.get(entry.window) !== entry.document ||
        owner.featureId !== state.owner.featureId ||
        owner.hostEpoch !== state.owner.hostEpoch ||
        owner.generation !== state.owner.generation
      ) return false;
      return state.acknowledgements.get(entry.window) === entry.connection ||
        (entry.deliveryLease === candidate &&
          sameOwner(entry.deliveryOwner, owner)) ||
        (entry.deliveredLease === candidate &&
          sameOwner(entry.deliveredOwner, owner));
    });
    if (!lease) return false;
    const state = this.#leases.get(lease);
    if (!state || state.expired.has(entry.window)) return false;
    // A late adapter failure cannot replace a Core timeout with its own
    // reason, even during listener removal or before the timer runs.
    for (const waiter of state.waiters.get(entry.window) ?? []) {
      if (waiter.lease === lease && waiter.expireIfLate()) return false;
    }
    const failure = renderFailure(error);
    // Reading the incoming owner and enforcing the deadline can run
    // window cleanup. Do not attribute an old adapter's report to a peer.
    if (
      !this.#currentAdapter(entry) || this.#leases.get(lease) !== state ||
      state.revoked || state.failure || state.expired.has(entry.window) ||
      state.windows.get(entry.window) !== entry.document
    ) return false;
    this.#failDelivery(state, entry, lease, failure);
    return true;
  }

  #invoke(entry: AdapterEntry, owner: AppMenuOwner): boolean {
    const lease = this.#active;
    if (
      !lease || entry.disposed || this.#connections.get(entry.window) !== entry
    ) {
      return false;
    }
    const state = this.#leases.get(lease);
    if (
      !state || state.owner.featureId !== HUB_PANEL_MENU_FEATURE_ID ||
      !sameOwner(state.owner, owner)
    ) return false;
    const current = () =>
      this.#active === lease && state.isCurrent() &&
      this.#currentAdapter(entry) &&
      this.#active === lease && !state.revoked && !state.waitCleanupFailed &&
      !state.failure && state.published && state.enabled &&
      !state.waiters.has(entry.window) && !state.expired.has(entry.window) &&
      state.acknowledgements.get(entry.window) === entry.connection &&
      state.descriptor?.command === HUB_PANEL_MENU_COMMAND &&
      state.windows.get(entry.window) === entry.document;
    return current() && openHubTab(entry.window as HubMenuWindow, current);
  }

  #removeDelivery(
    entry: AdapterEntry,
    lease: AppMenuGenerationLease,
    state: LeaseState,
    reason: AppMenuRemovalReason,
  ): void {
    if (entry.deliveredLease !== lease) return;
    // Consume the delivery before calling adapter code. A synchronous
    // disconnect or window close must not remove the same view twice.
    entry.deliveredLease = null;
    entry.deliveredOwner = null;
    if (entry.window.document !== entry.document) return;
    entry.adapter.remove(this.#request(state, false), reason);
  }

  #disconnect(entry: AdapterEntry): void {
    if (entry.disposed) return;
    entry.disposed = true;
    const current = this.#connections.get(entry.window) === entry;
    const lease = entry.deliveredLease;
    const state = lease ? this.#leases.get(lease) : null;
    const errors: Error[] = [];
    if (current) this.#connections.delete(entry.window);
    this.#entries.delete(entry);
    if (state && lease) {
      if (state.acknowledgements.get(entry.window) === entry.connection) {
        state.acknowledgements.delete(entry.window);
      }
      try {
        this.#removeDelivery(entry, lease, state, "remove");
      } catch {
        errors.push(new Error("app-menu adapter removal failed"));
      }
      if (errors.length && !state.failure) {
        try {
          this.#recordFailure(
            state,
            lease,
            entry.window,
            entry.connection.id,
            errors[0],
          );
        } catch {
          errors.push(new Error("app-menu failure callback failed"));
        }
      } else if (
        current && !this.#connections.has(entry.window) &&
        this.#active === lease && state.published && !state.revoked
      ) {
        this.#startLateReadinessWait(lease, entry.window, entry.connection.id);
      }
    }
    if (errors.length) {
      throw new AggregateError(errors, "app-menu adapter disconnect failed");
    }
  }

  #releaseHost(claim: AppMenuHostClaim): void {
    if (this.#claims.get(claim.featureId) !== claim) return;
    this.#onAdapterReady = undefined;
    const errors: Error[] = [];
    for (const [lease, state] of this.#leases) {
      if (state.owner.hostEpoch === claim.hostEpoch) {
        errors.push(...this.revoke(lease));
      }
    }
    this.#claims.delete(claim.featureId);
    if (errors.length) {
      throw new AggregateError(errors, "app-menu host release failed");
    }
  }
}

let sharedRegistry: AppMenuRegistry | null = null;

export function getSharedAppMenuRegistry(): AppMenuRegistry {
  if (!sharedRegistry) sharedRegistry = new AppMenuRegistry();
  return sharedRegistry;
}
