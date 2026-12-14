// SPDX-License-Identifier: MPL-2.0

import type {
  TabVisibilityClaim,
  TabVisibilityOwner,
} from "./TabVisibilityLease.types.ts";

// Trial limit on simultaneous Core admissions in one window.
const MAX_CANDIDATES = 16;

/**
 * Core declares every eligible candidate before asking for visibility.
 * A late conflict revokes the current override synchronously. Removing a
 * candidate never restores an old selection or grants an override by itself.
 */
export class TabVisibilityLease {
  static readonly #documents = new WeakMap<object, TabVisibilityLease>();

  static forDocument(doc: object) {
    let registry = this.#documents.get(doc);
    if (!registry) {
      this.#documents.set(doc, registry = new TabVisibilityLease());
    }
    return registry;
  }

  // Menu lookup must neither create a session nor call into a Feature.
  static protects(doc: object, tab: object): boolean {
    const registry = this.#documents.get(doc);
    return !!registry &&
      (registry.#revoking || !!registry.#active?.hidden?.has(tab));
  }

  static conflicted(doc: object): boolean {
    return this.conflictReason(doc) !== null;
  }

  // Expose only the local decision. Candidate IDs and epoch values do not
  // belong in chrome labels or in the diagnostics of another document.
  static conflictReason(doc: object) {
    const registry = this.#documents.get(doc);
    return registry && !registry.#closed ? registry.#conflict : null;
  }

  static cleanupFailed(doc: object): boolean {
    const registry = this.#documents.get(doc);
    return !!registry && registry.#cleanupFailed;
  }

  // A rejected request does not invalidate an explicit assignment. Retain
  // only the decision for this revision, never the rejected caller's ID.
  static deniedByAssignment(doc: object): boolean {
    const registry = this.#documents.get(doc);
    return !!registry && !registry.#closed && registry.#denied;
  }

  // Only Core can withdraw a live policy. A stale menu command must
  // never revoke a replacement, even when its public identity is reused.
  static suspendAction(doc: object) {
    const registry = this.#documents.get(doc);
    if (!registry || !registry.#active?.hidden?.size) return;
    const owner = registry.#active.owner;
    return () => {
      if (registry.#active?.owner !== owner) return;
      // Withdraw the assignment before native TabShow listeners run.
      // A fresh document starts with its own set of declarations.
      registry.configure([], null, registry.#revision);
    };
  }

  #cleanupFailed = false;
  #denied = false;
  #conflict: "unassigned" | "interrupted" | null = null;
  readonly #candidates = new Map<string, TabVisibilityOwner>();
  #active: {
    owner: TabVisibilityOwner;
    revoke: () => void;
    hidden?: Pick<ReadonlyMap<object, unknown>, "has" | "size">;
  } | null = null;
  #closed = false;
  #revoking = false;
  #revision = 0;
  #assigned: string | null = null;
  #automatic = false;

  get revision() {
    return this.#revision;
  }

  // Core resolves the entire declaration before contenders can run. An
  // empty or ambiguous assignment retains the browser's default display.
  // A selected owner's failure never promotes another waiting feature.
  configure(
    candidates: readonly string[],
    preferred: string | null,
    expectedRevision: number,
  ) {
    return this.#assign(candidates, preferred, expectedRevision);
  }

  // Core startup declarations are provisional. Two independent plans
  // must agree on the sole eligible owner or leave the resource unused.
  // Only an explicit configuration can subsequently resolve a conflict.
  initialize(candidates: readonly string[], validate: () => void) {
    if (this.#revision && (!this.#automatic || this.#assigned === null)) return;
    this.#assign(candidates, null, this.#revision, validate);
  }

  #assign(
    candidates: readonly string[],
    preferred: string | null,
    expectedRevision: number,
    validateInitial?: () => void,
  ) {
    if (this.#closed || this.#revoking) {
      throw new Error("visibility unavailable");
    }
    if (expectedRevision !== this.#revision) throw new Error("STALE");
    if (!Array.isArray(candidates)) {
      throw new Error("invalid visibility assignment");
    }
    const count = candidates.length;
    if (
      !Number.isSafeInteger(count) || count < 0 || count > MAX_CANDIDATES ||
      !Number.isSafeInteger(this.#revision + 1)
    ) throw new Error("invalid visibility assignment");
    const declared = new Set<string>();
    for (let i = 0; i < count; i++) {
      const id = candidates[i];
      if (
        typeof id !== "string" || !id || id.length > 128 || declared.has(id)
      ) throw new Error("invalid visibility assignment");
      declared.add(id);
    }
    if (preferred !== null && !declared.has(preferred)) {
      throw new Error("invalid visibility assignment");
    }
    validateInitial?.();
    // Read the bounded declaration only once. Resolving it can synchronously
    // close this document or commit a different assignment.
    if (this.#closed || this.#revoking) {
      throw new Error("visibility unavailable");
    }
    if (expectedRevision !== this.#revision) throw new Error("STALE");
    const automatic = validateInitial !== undefined;
    if (automatic && this.#assigned !== null) {
      if (declared.size === 1 && declared.has(this.#assigned)) {
        return this.#revision;
      }
      // An inconsistent startup list cannot displace the previous sole
      // candidate with another one, in either request order.
      if (declared.size === 1) declared.add(this.#assigned);
    }
    this.#automatic = automatic;
    // Detach all old handles before entering any synchronous cleanup. A
    // failed cleanup closes this document's registry instead of handing off.
    this.#conflict = preferred === null && declared.size > 1
      ? "unassigned"
      : null;
    this.#assigned = preferred ??
      (declared.size === 1 ? [...declared][0] : null);
    this.#denied = false;
    this.#revision++;
    this.#candidates.clear();
    this.#revoke();
    return this.#revision;
  }

  // The Core caller can reuse its plan across asynchronous admissions.
  // Validate and detach all identity fields before any startup effects.
  static snapshotOwner(
    { featureId, epoch, generation }: TabVisibilityOwner,
  ): TabVisibilityOwner {
    if (
      typeof featureId !== "string" || !featureId || featureId.length > 128 ||
      typeof epoch !== "string" || !epoch || epoch.length > 128 ||
      !Number.isSafeInteger(generation) || generation < 1
    ) throw new Error("invalid visibility owner");
    return { featureId, epoch, generation };
  }

  claim(
    requested: TabVisibilityOwner,
    onRevoke: () => void,
    expectedRevision = this.#revision,
    hidden?: Pick<ReadonlyMap<object, unknown>, "has" | "size">,
  ): TabVisibilityClaim {
    if (this.#closed || this.#revoking) {
      throw new Error("visibility unavailable");
    }
    const owner = TabVisibilityLease.snapshotOwner(requested);
    const { featureId } = owner;
    if (this.#closed || this.#revoking) {
      throw new Error("visibility unavailable");
    }
    if (typeof onRevoke !== "function") {
      throw new Error("invalid visibility owner");
    }
    if (expectedRevision !== this.#revision) {
      if (
        this.#automatic && this.#conflict === "unassigned" &&
        expectedRevision > 0
      ) {
        throw new Error("RESOURCE_CONFLICT");
      }
      throw new Error("STALE");
    }
    if (this.#revision && this.#assigned !== featureId) {
      if (this.#assigned !== null) this.#denied = true;
      throw new Error("RESOURCE_CONFLICT");
    }
    if (this.#candidates.has(featureId)) {
      throw new Error("visibility owner already admitted");
    }
    if (this.#candidates.size >= MAX_CANDIDATES) {
      throw new Error("visibility candidate limit");
    }

    // Compare this admission by identity, even when a host reuses its ID.
    this.#candidates.set(featureId, owner);
    if (this.#candidates.size > 1) {
      // The denied session releases its claim before the menu can open.
      // Its peer still receives RESOURCE_CONFLICT until a fresh grant,
      // a new assignment, or the end of the interrupted session.
      this.#conflict = this.#active
        ? "interrupted"
        : this.#conflict ?? "unassigned";
      this.#revoke();
    }

    const isCurrent = () => this.#active?.owner === owner;
    return Object.freeze({
      get current() {
        return isCurrent();
      },
      acquire: () => {
        if (
          this.#revoking || this.#candidates.size !== 1 ||
          this.#candidates.get(featureId) !== owner
        ) return false;
        this.#conflict = null;
        if (!isCurrent()) this.#active = { owner, revoke: onRevoke, hidden };
        return true;
      },
      pause: () => {
        // Native TabShow may synchronously dispatch Busy, Ready or disable.
        // Withdraw the lease until the entire cleanup succeeds. Only the
        // original, still admitted owner may resume after a lazy restore.
        const active = this.#active;
        if (active?.owner !== owner) return;
        this.#revoke();
        if (this.#candidates.get(featureId) === owner) this.#active = active;
      },
      release: () => {
        if (this.#candidates.get(featureId) !== owner) return;
        this.#candidates.delete(featureId);
        if (!this.#candidates.size) this.#conflict = null;
        if (isCurrent()) this.#revoke();
      },
    });
  }

  close(): void {
    this.#closed = true;
    this.#candidates.clear();
    this.#revoke();
  }

  #revoke(): void {
    const active = this.#active;
    if (!active) return;
    this.#active = null;
    this.#revoking = true;
    try {
      // TypeScript allows async callbacks even for a void return type.
      const result: unknown = active.revoke();
      if (
        result &&
        (typeof result === "object" || typeof result === "function") &&
        "then" in result
      ) {
        void Promise.resolve(result).catch(() => {});
        throw new Error("visibility cleanup must be synchronous");
      }
    } catch (error) {
      // The previous effect may still be present. Never overlay a replacement.
      this.#cleanupFailed = true;
      this.close();
      throw error;
    } finally {
      this.#revoking = false;
    }
  }
}
