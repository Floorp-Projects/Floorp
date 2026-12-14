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
