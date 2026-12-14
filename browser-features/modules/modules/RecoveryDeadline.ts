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

export async function waitForCommand<T>(work: Promise<T>, ms: number) {
  let cancel: (() => void) | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    try {
      const timers = typeof globalThis.setTimeout === "function"
        ? globalThis
        : ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs", {
          global: "contextual",
        });
      const timer = timers.setTimeout(() => resolve(undefined), ms);
      cancel = () => timers.clearTimeout(timer);
    } catch {
      // The command was already submitted. Without a timer Core must
      // follow its timeout path, including revocation when required.
      resolve(undefined);
    }
  });
  try {
    // Prefer an unavailable deadline even over an already settled command.
    // The race still observes a late rejection of the submitted work.
    return await Promise.race([deadline, work]);
  } finally {
    try {
      cancel?.();
    } catch {
      // A late timer cannot change the result or invalidate a receipt.
    }
  }
}
