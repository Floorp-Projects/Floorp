// SPDX-License-Identifier: MPL-2.0

// Shared by Core's startup reporting and timers. Do not inspect a thrown
// value (even its prototype), or keep a rejected provider or its stack alive.
const deadlines = new WeakSet<object>();

export class M0RecoveryDeadline extends Error {
  constructor() {
    super("recovery-deadline");
    deadlines.add(this);
  }
}

export function isRecoveryDeadline(error: unknown): boolean {
  return typeof error === "object" && error !== null && deadlines.has(error);
}

// One monotonic budget for opening, including preflight, fallback and
// failed creation cleanup. The durable attempt limit still spans crashes.
export const RECOVERY_BUDGET_MS = 30_000;

// A caller timeout is not a receipt. Keep observing the underlying operation
// without allowing the next queued command to overtake its writes.
export const DISABLE_WAIT_MS = 10_000;

// A missing timer cannot extend a Core budget indefinitely. Fence the
// callback before cancellation, which can fail or deliver it reentrantly.
export function armRecoveryDeadline(ms: number, expire: () => void) {
  let pending: (() => void) | undefined = expire;
  function fire() {
    const callback = pending;
    pending = undefined;
    callback?.();
  }
  try {
    const timers = typeof globalThis.setTimeout === "function"
      ? globalThis
      : ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs", {
        global: "contextual",
      });
    const timer = timers.setTimeout(fire, ms);
    let cancelled = false;
    return () => {
      if (cancelled) return;
      cancelled = true;
      pending = undefined;
      try {
        timers.clearTimeout(timer);
      } catch {
        // A late timer cannot change the result or invalidate a receipt.
      }
    };
  } catch {
    fire();
    return () => {};
  }
}

// A late successful read (including "absent") cannot establish data
// compatibility. Timer dispatch may lag synchronous work and microtasks.
export async function readBeforeDeadline<T>(
  read: () => Promise<T>,
  ms: number,
  now: () => number,
): Promise<T> {
  const start = now();
  const end = start + ms;
  if (!Number.isFinite(end) || !(start < end)) throw new M0RecoveryDeadline();
  let cancel: (() => void) | undefined;
  let expired = false;
  function check() {
    const current = now();
    if (expired || !(start <= current && current < end)) {
      throw new M0RecoveryDeadline();
    }
  }
  let result: T;
  try {
    result = await new Promise<T>((resolve, reject) => {
      cancel = armRecoveryDeadline(ms, () => {
        expired = true;
        reject(new M0RecoveryDeadline());
      });
      check();
      read().then(resolve, reject);
    });
  } finally {
    cancel?.();
  }
  check();
  return result;
}

export async function waitForCommand<T>(work: Promise<T>, ms: number) {
  let cancel: (() => void) | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    cancel = armRecoveryDeadline(ms, () => resolve(undefined));
  });
  try {
    // Prefer an unavailable deadline even over an already settled command.
    // The race still observes a late rejection of the submitted work.
    return await Promise.race([deadline, work]);
  } finally {
    cancel?.();
  }
}
