// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertThrows } from "@std/assert";
import {
  findbarMemoryPlan,
  memoryComparison,
  memoryExercise,
} from "./feature_host_findbar_memory.ts";

Deno.test("UV-25 memory comparison requires a bounded explicit pair of separate runs", () => {
  new Function(memoryExercise); // Parse Marionette code without executing it.
  for (const steps of [20, 32, 64]) {
    assertEquals(findbarMemoryPlan(["--steps=" + steps]), [
      { mode: "updates", steps },
      { mode: "windows", steps },
    ]);
  }
  for (
    const args of [
      [],
      ["--steps=19"],
      ["--steps=65"],
      ["--steps=20.5"],
      ["--steps=2e1"],
      ["--steps=20", "--manual-input"],
      ["--steps=20", "--steps=32"],
      ["--steps=20", "--profile=/tmp"],
    ]
  ) assertThrows(() => findbarMemoryPlan(args));
});

Deno.test("UV-25 separates workload, collection and stop without a memory pass threshold", () => {
  for (const plan of findbarMemoryPlan(["--steps=20"])) {
    const records = [
      "baseline",
      ...Array(20).fill("step"),
      "collected",
      "stopped",
      "final",
    ]
      .map((phase, i) => ({
        phase,
        parentMemoryBytes: (i + 1) * 100_000_000,
        updates: plan.mode === "updates" ? Math.min(i, 20) : 0,
        windowsOpened: plan.mode === "windows" ? Math.min(i, 20) : 0,
        selections: Math.min(i, 20),
      }));
    records[21].parentMemoryBytes = 2_000_000_000;
    assertEquals(memoryComparison(plan, records), {
      workloadDeltaBytes: 2_000_000_000,
      liveCollectionDeltaBytes: -100_000_000,
      stopDeltaBytes: 300_000_000,
      finalCollectionDeltaBytes: 100_000_000,
      finalDeltaBytes: 2_300_000_000,
    });
    assertThrows(() => memoryComparison(plan, records.slice(1)));
    for (
      const invalid of [
        { parentMemoryBytes: NaN },
        { updates: 9 },
        { windowsOpened: 9 },
        { selections: 9 },
        { phase: "stopped" },
      ]
    ) {
      assertThrows(() =>
        memoryComparison(
          plan,
          records.with(1, {
            ...records[1],
            ...invalid,
          }),
        )
      );
    }
  }
});
