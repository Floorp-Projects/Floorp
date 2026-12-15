// SPDX-License-Identifier: MPL-2.0

import { M0RecoveryDeadline } from "../RecoveryDeadline.ts";
export { M0RecoveryDeadline };

const { setTimeout, clearTimeout } = ChromeUtils.importESModule(
  "resource://gre/modules/Timer.sys.mjs",
  { global: "contextual" },
);

// A rejection can hold an arbitrary value, including a retired compartment.
// Reporting it must never run feature code or prevent resource retirement.
function failureDetail(reason: unknown): string {
  if (typeof reason === "string") return reason.slice(0, 256);
  try {
    if (Error.isError(reason)) {
      const message = Object.getOwnPropertyDescriptor(reason, "message")?.value;
      if (typeof message === "string") return "Error: " + message.slice(0, 249);
    }
  } catch {
    // The compartment may already have been destroyed.
  }
  return "unavailable error detail";
}

export type Cleanup = () => void | Promise<void>;

export interface DisposeReport {
  errors: string[];
  timedOut: boolean;
  taskCount?: number;
  pendingTasks?: number;
  observedTaskRejections?: number;
  taskFailures?: number;
  pendingResources?: number;
}

type Resource = {
  id: number;
  cleanup: Cleanup | null;
  owner: ResourceScope | null;
  disposing: boolean;
  disposal: Promise<void> | null;
  dispose: () => Promise<void>;
};

let activeDeadlineTimers = 0;

function cleanupNow(): number {
  try {
    return coreClock.now();
  } catch {
    // Revocation and cleanup must still run if the clock is unavailable.
    return NaN;
  }
}

class CleanupDeadline {
  readonly promise: Promise<void>;
  readonly #expiresAt: number;
  #timer?: { cancel(): void };
  #expired = false;

  constructor(timeoutMs: number) {
    this.#expiresAt = cleanupNow() + timeoutMs;
    this.promise = new Promise((resolve) => {
      const expire = () => {
        this.#expired = true;
        resolve();
      };
      this.#timer = startDeadline(expire, timeoutMs);
      // Still revoke and start every cleanup. Without a timer it is unsafe
      // to wait for a hook or task that may never settle.
      if (!this.#timer) expire();
    });
  }

  get expired(): boolean {
    return this.#expired;
  }

  finish(report: DisposeReport, ownsTimer = true): DisposeReport {
    if (!this.#timer && ownsTimer) {
      report.timedOut = true;
      report.errors.push("cleanup timer unavailable");
    } else if (this.#timer && ownsTimer) {
      try {
        this.#timer.cancel();
      } catch {
        report.errors.push("cleanup timer cancellation failed");
      }
    }
    // A synchronous hook and the microtasks that release its resources
    // can run past the deadline before Gecko dispatches the timer task.
    // A child sharing the timer reports its own drain without cancelling
    // the parent's remaining budget. Keep the actual pending counts.
    const now = cleanupNow();
    if (!Number.isFinite(now) || !Number.isFinite(this.#expiresAt)) {
      report.errors.push("cleanup clock unavailable");
    } else if (now >= this.#expiresAt) {
      report.timedOut = true;
    }
    return report;
  }
}

function boundedByDeadline<T>(
  promise: Promise<T>,
  deadline: CleanupDeadline,
  message: string,
): Promise<T> {
  return Promise.race([
    promise,
    deadline.promise.then(() => Promise.reject(new Error(message))),
  ]);
}

function startDeadline(callback: () => void, timeoutMs: number): {
  cancel(): void;
} | undefined {
  let active = false;
  let timer: ReturnType<typeof setTimeout>;
  try {
    timer = setTimeout(() => {
      if (!active) return;
      active = false;
      activeDeadlineTimers -= 1;
      callback();
    }, timeoutMs);
  } catch {
    return;
  }
  active = true;
  activeDeadlineTimers += 1;
  return {
    cancel() {
      if (!active) return;
      active = false;
      activeDeadlineTimers -= 1;
      clearTimeout(timer);
    },
  };
}

export function activeM0DeadlineTimersForTests(): number {
  return activeDeadlineTimers;
}

// Dev/test trial only. Count attempted broker calls in a rolling second,
// and live registrations plus pending tasks (including detached cleanup).
// No timer, waiting queue or lifetime allowance for normal window churn.
const TRIAL_REQUESTS_PER_SECOND = 128;
const TRIAL_LIVE_RESOURCES = 128;
// Successful Attach replies release IPC capacity, but the window scope
// remains live even if the policy never registers a per-window resource.
const TRIAL_WINDOW_SCOPES = 128;
// Size the shared trial budget for twelve full generations. This does not
// bound the number of hosts or give a new generation a fresh Core budget.
const TRIAL_CORE_SCALE = 12;

class TrialRequestWindow {
  readonly #times: number[] = [];
  #next = 0;

  constructor(readonly capacity: number) {}

  validTime(now: number): boolean {
    const latest =
      this.#times[(this.#next + this.capacity - 1) % this.capacity];
    return Number.isFinite(now) && (latest === undefined || now >= latest);
  }

  retryAfterMs(now: number): number {
    const oldest = this.#times[this.#next];
    if (oldest === undefined) return 0;
    // Both clocks are monotonic. Round up so a caller at the suggested
    // boundary does not immediately hit the same slot again.
    return Math.max(0, Math.ceil(1000 - (now - oldest)));
  }

  charge(now: number): void {
    this.#times[this.#next] = now;
    this.#next = (this.#next + 1) % this.capacity;
  }
}

// Shared by all trial hosts in this Core module. Per-host test clocks can
// have unrelated origins, so only Gecko's monotonic clock drives this ring.
const coreClock = ChromeUtils as typeof ChromeUtils & { now(): number };
const coreRequests = new TrialRequestWindow(
  TRIAL_CORE_SCALE * TRIAL_REQUESTS_PER_SECOND,
);
let coreHeld = 0;
let coreWindowScopes = 0;

// Preserve only the category, including when start sanitizes an error.
// Never inspect a thrown value to decide whether Core ran out of capacity.
const resourceLimits = new WeakSet<object>();
function resourceLimit(message: string) {
  // Capacity only returns on disposal. A timed retry cannot guarantee it.
  const error = Object.assign(
    new Error(message),
    {
      code: "QUOTA_EXCEEDED",
      retryable: false,
    } as const,
  );
  resourceLimits.add(error);
  return error;
}

export function isResourceLimit(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    resourceLimits.has(error);
}

class TrialGenerationLimits {
  readonly #requests = new TrialRequestWindow(TRIAL_REQUESTS_PER_SECOND);
  #rateLimited = 0;
  #quotaExceeded = 0;
  #held = 0;
  #windowScopes = 0;

  constructor(readonly now: () => number) {}

  // Two saturating counters shared by all window scopes. Never retain a
  // request, window identity or individual rejection for diagnostics.
  get refusals() {
    return {
      rateLimited: this.#rateLimited,
      quotaExceeded: this.#quotaExceeded,
    };
  }

  #quota(message: string): never {
    if (this.#quotaExceeded < 0x7fff_ffff) this.#quotaExceeded++;
    throw resourceLimit(message);
  }

  admitRequest(): void {
    let now: number, sharedNow: number;
    try {
      now = this.now();
      sharedNow = coreClock.now();
    } catch {
      now = sharedNow = NaN;
    }
    // A NaN in either window defeats the combined limit. Never charge a
    // bad timestamp or promise a delay that cannot be measured.
    if (!this.#requests.validTime(now) || !coreRequests.validTime(sharedNow)) {
      if (this.#rateLimited < 0x7fff_ffff) this.#rateLimited++;
      throw Object.assign(
        new Error("broker clock unavailable"),
        {
          code: "RATE_LIMITED",
          retryable: false,
        } as const,
      );
    }
    const local = this.#requests.retryAfterMs(now);
    const retryAfterMs = Math.max(local, coreRequests.retryAfterMs(sharedNow));
    if (retryAfterMs > 0) {
      if (this.#rateLimited < 0x7fff_ffff) this.#rateLimited++;
      // A retry is a new request, never a reservation. Do not queue it,
      // charge either window or include message contents in the refusal.
      const message = local
        ? "broker request limit"
        : "Core broker request limit";
      throw Object.assign(
        new Error(message),
        {
          code: "RATE_LIMITED",
          retryable: true,
          retryAfterMs,
        } as const,
      );
    }
    // Charge both only after admission, before any broker rejection or reentry.
    this.#requests.charge(now);
    coreRequests.charge(sharedNow);
  }

  reserveWindow(): void {
    if (this.#windowScopes >= TRIAL_WINDOW_SCOPES) {
      this.#quota("generation window scope limit");
    }
    if (coreWindowScopes >= TRIAL_CORE_SCALE * TRIAL_WINDOW_SCOPES) {
      this.#quota("Core window scope limit");
    }
    this.#windowScopes++;
    coreWindowScopes++;
  }

  releaseWindow(): void {
    this.#windowScopes--;
    coreWindowScopes--;
  }

  reserve(): void {
    if (this.#held >= TRIAL_LIVE_RESOURCES) {
      this.#quota("generation resource limit");
    }
    if (coreHeld >= TRIAL_CORE_SCALE * TRIAL_LIVE_RESOURCES) {
      this.#quota("Core resource limit");
    }
    this.#held++;
    coreHeld++;
  }

  release(): void {
    // The task or disposer owns this slot through revocation and timeout.
    this.#held--;
    coreHeld--;
  }
}

export class ResourceScope {
  readonly #resources = new Map<number, Resource>();
  readonly #children = new Map<string, ResourceScope>();
  readonly #disposals = new Set<Promise<void>>();
  readonly #tasks = new Set<Promise<void>>();
  readonly #childDisposals = new Map<Promise<DisposeReport>, ResourceScope>();
  readonly #errors: string[] = [];
  readonly #controller = new AbortController();
  readonly #abortReason = new Error("resource scope revoked");
  readonly #parent: ResourceScope | null;
  readonly #limits?: TrialGenerationLimits;
  #nextId = 0;
  #revoked = false;
  #disposing: Promise<DisposeReport> | null = null;
  #timedOut = false;
  #taskCount = 0;
  #pendingTaskCount = 0;
  #observedTaskRejections = 0;
  #taskFailures = 0;

  constructor(
    parent: ResourceScope | null = null,
    limits?: TrialGenerationLimits,
  ) {
    this.#parent = parent;
    this.#limits = parent ? parent.#limits : limits;
  }

  get revoked(): boolean {
    return this.#revoked;
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  get taskCount(): number {
    return this.#taskCount;
  }

  get pendingTaskCount(): number {
    return this.#pendingTaskCount;
  }

  get observedTaskRejections(): number {
    return this.#observedTaskRejections;
  }

  get taskFailures(): number {
    return this.#taskFailures;
  }

  get brokerRefusalsForTests() {
    return this.#limits?.refusals ?? null;
  }

  get resourceCount(): number {
    const tracked = new Set(
      [...this.#resources.values()].flatMap((resource) =>
        resource.disposal ? [resource.disposal] : []
      ),
    );
    return this.#resources.size +
      [...this.#disposals].filter((disposal) => !tracked.has(disposal)).length +
      [...this.#children.values()].reduce(
        (total, child) => total + child.resourceCount,
        0,
      ) +
      [...this.#childDisposals.values()].reduce(
        (total, child) => total + child.resourceCount,
        0,
      );
  }

  get childCount(): number {
    return this.#children.size +
      [...this.#children.values()].reduce(
        (total, child) => total + child.childCount,
        0,
      ) +
      this.#childDisposals.size +
      [...this.#childDisposals.values()].reduce(
        (total, child) => total + child.childCount,
        0,
      );
  }

  child(windowId: string): ResourceScope {
    if (this.#revoked) throw new Error("resource scope revoked");
    const existing = this.#children.get(windowId);
    if (existing) return existing;
    this.#limits?.reserveWindow();
    try {
      const child = new ResourceScope(this);
      this.#children.set(windowId, child);
      return child;
    } catch (error) {
      this.#limits?.releaseWindow();
      throw error;
    }
  }

  disposeChild(windowId: string, timeoutMs = 2_000): Promise<DisposeReport> {
    const child = this.#children.get(windowId);
    if (!child) return Promise.resolve({ errors: [], timedOut: false });
    // Install the deadline and shared disposal promise before revocation.
    const disposal = child.disposeAll(timeoutMs);
    // An abort listener can detach this child and recreate the same ID.
    if (this.#children.get(windowId) === child) this.#children.delete(windowId);
    return this.#trackChildDisposal(child, disposal);
  }

  #recordError(error: unknown): void {
    const message = failureDetail(error);
    if (!this.#errors.includes(message) && this.#errors.length < 32) {
      this.#errors.push(message);
    }
  }

  #taskStarted(): void {
    this.#taskCount += 1;
    this.#pendingTaskCount += 1;
    if (this.#parent) this.#parent.#descendantTaskStarted();
  }

  #descendantTaskStarted(): void {
    this.#taskCount += 1;
    this.#pendingTaskCount += 1;
    if (this.#parent) this.#parent.#descendantTaskStarted();
  }

  #taskSettled(): void {
    this.#pendingTaskCount -= 1;
    if (this.#parent) this.#parent.#descendantTaskSettled();
  }

  #descendantTaskSettled(): void {
    this.#pendingTaskCount -= 1;
    if (this.#parent) this.#parent.#descendantTaskSettled();
  }

  #recordTaskRejection(error: unknown): void {
    this.#observedTaskRejections += 1;
    const expected = this.#revoked && error === this.signal.reason;
    if (this.#parent) {
      this.#parent.#recordDescendantTaskRejection(error, expected);
    }
    if (expected) return;
    this.#taskFailures += 1;
    this.#recordError(`managed task rejected: ${failureDetail(error)}`);
  }

  #recordDescendantTaskRejection(error: unknown, expected: boolean): void {
    this.#observedTaskRejections += 1;
    if (this.#parent) {
      this.#parent.#recordDescendantTaskRejection(error, expected);
    }
    if (!expected) {
      this.#recordError(`managed task rejected: ${failureDetail(error)}`);
      this.#taskFailures += 1;
    }
  }

  runTask<T>(factory: (signal: AbortSignal) => T | PromiseLike<T>): Promise<T> {
    if (this.#revoked) throw new Error("resource scope revoked");
    this.#limits?.reserve();
    this.#taskStarted();
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => settle = resolve);
    this.#tasks.add(settled);
    const finish = (): void => {
      if (!this.#tasks.delete(settled)) return;
      this.#limits?.release();
      this.#taskSettled();
      settle();
    };
    let work: T | PromiseLike<T>;
    try {
      work = factory(this.signal);
    } catch (error) {
      work = Promise.reject(error);
    }
    const tracked = Promise.resolve(work).then(
      (value) => {
        finish();
        return value;
      },
      (error) => {
        this.#recordTaskRejection(error);
        finish();
        throw error;
      },
    );
    void tracked.catch(() => {});
    return tracked;
  }

  #recordReport(report: DisposeReport): void {
    for (const error of report.errors) this.#recordError(error);
    if (report.timedOut) this.#timedOut = true;
  }

  #recordChildEvidence(child: ResourceScope): void {
    for (const error of child.#errors) this.#recordError(error);
    if (child.#timedOut) this.#timedOut = true;
  }

  #pendingWorkCount(): number {
    return this.#disposals.size + this.#tasks.size + this.#childDisposals.size +
      [...this.#children.values()].reduce(
        (total, child) => total + child.#pendingWorkCount(),
        0,
      ) +
      [...this.#childDisposals.values()].reduce(
        (total, child) => total + child.#pendingWorkCount(),
        0,
      );
  }

  #pendingWorkSettled(): Promise<void> {
    const pending: Promise<unknown>[] = [
      ...[...this.#disposals].map((disposal) => disposal.catch(() => {})),
      ...this.#tasks,
    ];
    for (const [disposal, child] of this.#childDisposals) {
      pending.push(disposal.catch(() => {}), child.#pendingWorkSettled());
    }
    for (const child of this.#children.values()) {
      pending.push(child.#pendingWorkSettled());
    }
    return Promise.all(pending).then(() => {});
  }

  #trackChildDisposal(
    child: ResourceScope,
    disposal: Promise<DisposeReport>,
  ): Promise<DisposeReport> {
    if (this.#childDisposals.has(disposal)) return disposal;
    this.#childDisposals.set(disposal, child);
    const release = (): void => {
      this.#recordChildEvidence(child);
      if (this.#childDisposals.delete(disposal)) this.#limits?.releaseWindow();
    };
    const finish = (): void => {
      if (child.#pendingWorkCount() === 0) return release();
      // A timed-out disposal can still own tasks and descendant cleanups.
      this.#recordChildEvidence(child);
      void child.#pendingWorkSettled().then(release);
    };
    void disposal.then(
      (report) => {
        this.#recordReport(report);
        finish();
      },
      (error) => {
        this.#recordError(error);
        finish();
      },
    );
    return disposal;
  }

  register(cleanup: Cleanup): { dispose(): Promise<void> } {
    if (this.#revoked) throw new Error("resource scope revoked");
    this.#limits?.reserve();
    const id = ++this.#nextId;
    const resource: Resource = {
      id,
      cleanup,
      owner: this,
      disposing: false,
      disposal: null,
      dispose: () => {
        if (resource.disposing || !resource.cleanup) return Promise.resolve();
        resource.disposing = true;
        const cleanupNow = resource.cleanup;
        const owner = resource.owner;
        resource.cleanup = null;
        resource.owner = null;
        const disposal = Promise.resolve().then(cleanupNow).catch((error) => {
          if (owner) owner.#recordError(error);
          throw error;
        }).finally(() => {
          if (owner) {
            owner.#resources.delete(id);
            owner.#disposals.delete(disposal);
            owner.#limits?.release();
          }
          resource.disposal = null;
        });
        resource.disposal = disposal;
        if (owner) owner.#disposals.add(disposal);
        void disposal.catch(() => {});
        return disposal;
      },
    };
    this.#resources.set(id, resource);
    return Object.freeze({ dispose: () => resource.dispose() });
  }

  revoke(): void {
    if (this.#revoked) return;
    const tree: Array<{
      scope: ResourceScope;
      controller: AbortController;
      reason: Error;
    }> = [{
      scope: this,
      controller: this.#controller,
      reason: this.#abortReason,
    }];
    for (let index = 0; index < tree.length; index += 1) {
      const entry = tree[index];
      if (entry) {
        for (const child of entry.scope.#children.values()) {
          tree.push({
            scope: child,
            controller: child.#controller,
            reason: child.#abortReason,
          });
        }
      }
    }
    for (const entry of tree) entry.scope.#revoked = true;
    for (const entry of tree) entry.controller.abort(entry.reason);
  }

  disposeAll(
    timeoutMs: number,
    sharedDeadline?: CleanupDeadline,
  ): Promise<DisposeReport> {
    if (this.#disposing) return this.#disposing;
    const deadline = sharedDeadline ?? new CleanupDeadline(timeoutMs);
    const ownsDeadline = !sharedDeadline;
    let resolve!: (report: DisposeReport) => void;
    this.#disposing = new Promise((done) => resolve = done);
    const finish = (report: DisposeReport) =>
      resolve(deadline.finish(report, ownsDeadline));
    try {
      this.revoke();
    } catch (error) {
      this.#recordError(error);
    }
    void this.#drain(deadline).then(finish, (error) => {
      this.#recordError(error);
      finish(this.#report(deadline.expired, this.pendingTaskCount));
    });
    return this.#disposing;
  }

  #report(timedOut: boolean, pendingTasks: number): DisposeReport {
    return {
      errors: [...this.#errors],
      timedOut: timedOut || this.#timedOut,
      taskCount: this.#taskCount,
      pendingTasks,
      observedTaskRejections: this.#observedTaskRejections,
      taskFailures: this.#taskFailures,
      pendingResources: this.resourceCount,
    };
  }

  async #drain(deadline: CleanupDeadline): Promise<DisposeReport> {
    const pendingChildren = [...this.#childDisposals.keys()];
    const pendingChildScopes = [...this.#childDisposals.values()];
    const childScopes = [...this.#children.values()];
    this.#children.clear();
    const children = childScopes.map((child) =>
      this.#trackChildDisposal(child, child.disposeAll(2_000, deadline))
    );
    children.push(...pendingChildren);
    for (const resource of this.#resources.values()) resource.dispose();
    const resources = [...this.#disposals];
    const work = Promise.all([
      Promise.allSettled(children),
      Promise.allSettled(resources),
      Promise.allSettled([...this.#tasks]),
      Promise.all(
        pendingChildScopes.map((child) => child.#pendingWorkSettled()),
      ),
      Promise.all(childScopes.map((child) => child.#pendingWorkSettled())),
    ]);
    const result = await Promise.race([
      work.then((value) => ({ kind: "complete" as const, value })),
      deadline.promise.then(() => ({ kind: "timeout" as const })),
    ]);
    if (result.kind === "timeout") {
      this.#timedOut = true;
      const pendingTasks = this.pendingTaskCount;
      this.#recordError(
        `resource cleanup deadline (pendingTasks=${pendingTasks}, pendingResources=${this.resourceCount})`,
      );
      return this.#report(true, pendingTasks);
    }
    const [childResults, resourceResults] = result.value;
    for (const childResult of childResults) {
      if (childResult.status === "rejected") {
        this.#recordError(childResult.reason);
      } else this.#recordReport(childResult.value);
    }
    for (const resourceResult of resourceResults) {
      if (resourceResult.status === "rejected") {
        this.#recordError(resourceResult.reason);
      }
    }
    this.#resources.clear();
    this.#children.clear();
    return this.#report(false, this.pendingTaskCount);
  }
}

export interface M0Lifecycle {
  activate(
    contextJson: string,
    request: (json: string) => string,
  ): void | Promise<void>;
  attachWindow(
    contextJson: string,
    request: (json: string) => string,
  ): void | Promise<void>;
  health(): string;
  deactivate(reason: string): void | Promise<void>;
}

function isLifecycle(value: unknown): value is M0Lifecycle {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.activate === "function" &&
    typeof candidate.attachWindow === "function" &&
    typeof candidate.health === "function" &&
    typeof candidate.deactivate === "function";
}

// The message of a feature rejection cannot prove a Core timeout. Keep
// only the identity of Core's own errors, without retaining their stacks.
const lifecycleDeadlines = new WeakSet<object>();
export function isLifecycleDeadline(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    lifecycleDeadlines.has(error);
}

function lifecycleDeadline() {
  const error = new Error("lifecycle deadline");
  lifecycleDeadlines.add(error);
  return error;
}

export async function withM0Deadline<T>(
  operation: Promise<T> | (() => T | Promise<T>),
  timeoutMs: number,
  phase: "lifecycle" | "recovery" = "lifecycle",
): Promise<T> {
  let timer: { cancel(): void } | undefined;
  const timeout = new Promise<T>((_, reject) => {
    timer = startDeadline(() => {
      if (phase === "recovery") {
        reject(new M0RecoveryDeadline());
        return;
      }
      reject(lifecycleDeadline());
    }, timeoutMs);
    if (!timer) {
      // Recovery may already have submitted I/O. Keep the opening owner
      // until that operation drains, just as for an expired budget.
      reject(
        phase === "recovery"
          ? new M0RecoveryDeadline()
          : new Error("lifecycle timer unavailable"),
      );
    }
  });
  try {
    // Arm the timer before entering the lifecycle. An already submitted
    // recovery operation must still have its eventual rejection observed.
    if (!timer && typeof operation === "function") return await timeout;
    const work = typeof operation === "function" ? operation() : operation;
    return await Promise.race([timeout, work]);
  } finally {
    timer?.cancel();
  }
}

async function runLifecycleStep(
  invoke: (check: () => void) => void | Promise<void>,
) {
  const budget = 2_000;
  const end = coreClock.now() + budget;
  let state: "pending" | "accepted" | "failed" = "pending";
  // Synchronous work and promise reactions can outlast the timer's due
  // time. Once admitted, the callback instead follows its resource scope.
  const check = () => {
    if (state === "accepted") return;
    if (state === "failed") throw new Error("lifecycle step failed");
    if (!(coreClock.now() < end)) throw lifecycleDeadline();
  };
  try {
    await withM0Deadline(() => {
      check();
      return invoke(check);
    }, budget);
    check();
    state = "accepted";
  } catch (error) {
    state = "failed";
    throw error;
  }
}

// Core supplies the source separately from the message body. A generation
// registration and a window attachment have different authority.
type Broker = (
  epoch: string,
  generation: number,
  json: string,
  sourceWindowId: string | null,
) => string;

/** The system-principal compartment separates lifecycle for core-trusted pinned source, not untrusted code. */
export class M0ModuleHost {
  readonly scope: ResourceScope;
  #sandbox: Sandbox | null = null;
  #lifecycle: M0Lifecycle | null = null;
  #stopPromise: Promise<DisposeReport> | null = null;
  #digest: string | null;
  #source: string | null;
  #request: Broker | null;
  readonly #limits?: TrialGenerationLimits;

  constructor(
    readonly epoch: string,
    readonly generation: number,
    digest: string,
    source: string,
    request: Broker,
    trialClock?: () => number,
  ) {
    this.#digest = digest;
    this.#source = source;
    this.#limits = trialClock && new TrialGenerationLimits(trialClock);
    this.scope = new ResourceScope(null, this.#limits);
    this.#request = request;
  }

  get executionDigest() {
    return this.#digest;
  }

  #currentBroker(scope: ResourceScope): Broker {
    if (
      scope.revoked || this.scope.revoked || this.#stopPromise || !this.#request
    ) {
      throw new Error("resource scope revoked");
    }
    return this.#request;
  }

  #submit(
    scope: ResourceScope,
    windowId: string | null,
    check: () => void,
    json: string,
  ) {
    // A failed step can also have been revoked. Check that first and
    // recheck after the deadline and rate clocks, immediately before dispatch.
    // A retained callback must not capture the broker past shutdown.
    this.#currentBroker(scope);
    check();
    this.#limits?.admitRequest();
    const broker = this.#currentBroker(scope);
    return broker(this.epoch, this.generation, json, windowId);
  }

  get health(): string {
    if (!this.#lifecycle) throw new Error("generation not loaded");
    return this.#lifecycle.health();
  }

  get lifecycleForTests(): M0Lifecycle | null {
    return this.#lifecycle;
  }

  get scopeDiagnosticsForTests(): {
    resources: number;
    childScopes: number;
    tasks: number;
    pendingTasks: number;
    observedTaskRejections: number;
    taskFailures: number;
  } {
    return {
      resources: this.scope.resourceCount,
      childScopes: this.scope.childCount,
      tasks: this.scope.taskCount,
      pendingTasks: this.scope.pendingTaskCount,
      observedTaskRejections: this.scope.observedTaskRejections,
      taskFailures: this.scope.taskFailures,
    };
  }

  #loadLocal(digest: string, source: string): unknown {
    const sandbox = Components.utils.Sandbox(
      Services.scriptSecurityManager.getSystemPrincipal(),
      {
        sandboxName: `floorp-hotfix-m0-${digest}`,
        wantComponents: false,
        freshCompartment: true,
      },
    );
    this.#sandbox = sandbox;
    Components.utils.evalInSandbox(
      source,
      sandbox,
      "latest",
      `floorp-hotfix:${digest}`,
      1,
    );
    return (sandbox as unknown as Record<string, unknown>).__floorpM0;
  }

  async start(
    windows: readonly string[] = [],
    isolated?: M0Lifecycle,
  ): Promise<void> {
    const digest = this.#digest;
    const source = this.#source;
    if (digest === null || source === null || this.#request === null) {
      throw new Error("module host already stopped");
    }
    try {
      // An isolated generation must never fall back to local evaluation.
      const exports = isolated ?? this.#loadLocal(digest, source);
      if (!isLifecycle(exports)) {
        throw new Error("invalid fixture lifecycle ABI");
      }
      this.#lifecycle = exports;
      await runLifecycleStep((check) =>
        exports.activate(
          JSON.stringify({
            epoch: this.epoch,
            generation: this.generation,
          }),
          (json) => this.#submit(this.scope, null, check, json),
        )
      );
      if (exports.health().length === 0) {
        throw new Error("fixture health failed");
      }
      for (const windowId of windows) await this.attachWindow(windowId);
    } catch (error) {
      const failure = new Error(failureDetail(error));
      if (isLifecycleDeadline(error)) lifecycleDeadlines.add(failure);
      if (isResourceLimit(error)) resourceLimits.add(failure);
      await this.stop("activation-failed");
      throw failure;
    }
  }

  async attachWindow(windowId: string): Promise<boolean> {
    const lifecycle = this.#lifecycle;
    if (
      !lifecycle || !this.#request || this.#stopPromise || this.scope.revoked
    ) {
      throw new Error("generation is not active");
    }
    const child = this.scope.child(windowId);
    try {
      await runLifecycleStep((check) =>
        lifecycle.attachWindow(
          JSON.stringify({
            epoch: this.epoch,
            generation: this.generation,
            windowId,
          }),
          // Reattaching the same window ID cannot revive this child.
          (json) => this.#submit(child, windowId, check, json),
        )
      );
      return !child.revoked && !this.scope.revoked && !this.#stopPromise;
    } catch (error) {
      if (child.revoked || this.scope.revoked || this.#stopPromise) {
        return false;
      }
      throw error;
    }
  }

  detachWindow(windowId: string): Promise<DisposeReport> {
    return this.scope.disposeChild(windowId);
  }

  stop(reason: string): Promise<DisposeReport> {
    if (this.#stopPromise) return this.#stopPromise;
    let resolve!: (report: DisposeReport) => void;
    const shared = new Promise<DisposeReport>((done) => resolve = done);
    this.#stopPromise = shared;
    const deadline = new CleanupDeadline(2_000);
    const errors: string[] = [];
    try {
      this.scope.revoke();
    } catch (error) {
      errors.push(failureDetail(error));
    }
    const finish = (report: DisposeReport) => resolve(deadline.finish(report));
    void this.#stopOnce(reason, deadline, errors).then(
      finish,
      (error) => {
        finish({
          errors: [...errors, failureDetail(error)],
          timedOut: deadline.expired,
          taskCount: this.scope.taskCount,
          pendingTasks: this.scope.pendingTaskCount,
          observedTaskRejections: this.scope.observedTaskRejections,
          taskFailures: this.scope.taskFailures,
          pendingResources: this.scope.resourceCount,
        });
      },
    );
    return shared;
  }

  async #stopOnce(
    reason: string,
    deadline: CleanupDeadline,
    initialErrors: string[],
  ): Promise<DisposeReport> {
    const errors = [...initialErrors];
    let cleanupReport: DisposeReport | null = null;
    try {
      const lifecycle = this.#lifecycle;
      const hook = lifecycle
        ? boundedByDeadline(
          Promise.resolve().then(() => lifecycle.deactivate(reason)),
          deadline,
          "lifecycle deadline",
        )
        : Promise.resolve();
      const cleanup = this.scope.disposeAll(2_000, deadline);
      const [hookResult, cleanupResult] = await Promise.allSettled([
        hook,
        cleanup,
      ]);
      if (hookResult.status === "rejected") {
        errors.push(failureDetail(hookResult.reason));
      }
      if (cleanupResult.status === "rejected") {
        errors.push(failureDetail(cleanupResult.reason));
      } else {
        cleanupReport = cleanupResult.value;
        errors.push(...cleanupResult.value.errors);
      }
    } finally {
      const sandbox = this.#sandbox;
      this.#sandbox = null;
      this.#lifecycle = null;
      this.#digest = null;
      this.#source = null;
      this.#request = null;
      if (sandbox) {
        try {
          Components.utils.nukeSandbox(sandbox);
        } catch (error) {
          errors.push(failureDetail(error));
        }
      }
    }
    return {
      errors,
      timedOut: deadline.expired || cleanupReport?.timedOut === true,
      taskCount: this.scope.taskCount,
      pendingTasks: cleanupReport?.pendingTasks ?? this.scope.pendingTaskCount,
      observedTaskRejections: this.scope.observedTaskRejections,
      taskFailures: this.scope.taskFailures,
      pendingResources: cleanupReport?.pendingResources ??
        this.scope.resourceCount,
    };
  }
}
