// SPDX-License-Identifier: MPL-2.0

// Both Core and the legacy split adapter observe these notifications. Each
// owns its listeners and state, and neither needs to load the other at run time.
export interface TabRestorePhase {
  phase: "ready" | "restoring" | "busy";
  epoch: number;
}

export function advanceTabRestore(state: TabRestorePhase, type: string): void {
  if (type === "SSWindowRestoring") {
    // Gecko announces a full replacement before Busy. Close admission
    // in capture, before an earlier listener can reuse the old cursor.
    // Nested work within Busy gets no second Busy, only the outer Ready.
    if (state.phase === "ready") {
      state.phase = "restoring";
      state.epoch++;
    }
  } else if (type === "SSWindowStateBusy") {
    // A lazy tab may send Busy directly. Count a full restore only once.
    if (state.phase !== "restoring") state.epoch++;
    state.phase = "busy";
  } else if (type === "SSWindowStateReady" && state.phase === "busy") {
    state.phase = "ready";
  }
}
