// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertThrows } from "@std/assert";
import {
  findbarCycleEvidence,
  findbarPlan,
} from "./feature_host_findbar_acceptance.ts";
import { smokeLimits } from "./feature_host_manual_input.ts";

Deno.test("UV-25 keeps both original cycles and bounds opt-in repetition", () => {
  const original = {
    cycles: [
      { suffix: "", lateReply: false },
      { suffix: " repeat", lateReply: true },
    ],
    extraTimeMs: 0,
  };
  assertEquals(findbarPlan([]), original);
  assertEquals(findbarPlan(["--isolate-back", "--cycles=2"]), original);
  const extended = findbarPlan(["--cycles=32", "--prelaunch"]);
  assertEquals(extended.cycles.length, 32);
  assertEquals(extended.cycles.slice(0, 2), original.cycles);
  assertEquals(extended.cycles.filter((step) => step.lateReply).length, 16);
  assertEquals(extended.cycles.at(-1), { suffix: " 32", lateReply: true });
  assertEquals(extended.extraTimeMs, 30 * 15_000);
  for (
    const value of [
      "",
      "1",
      "0",
      "-2",
      "02",
      "3.2",
      "2e1",
      "33",
      "Infinity",
      "3 ",
    ]
  ) {
    assertThrows(() => findbarPlan(["--cycles=" + value]), Error, "--cycles");
  }
  assertThrows(() => findbarPlan(["--cycles", "3"]), Error, "--cycles");
  assertThrows(
    () => findbarPlan(["--cycles=3", "--cycles=4"]),
    Error,
    "--cycles",
  );
});

Deno.test("UV-25 manual wheel mode requires both manual input and the isolated peer", () => {
  const flags = ["--manual-input", "--isolate-back", "--manual-wheel"];
  assertEquals(findbarPlan(flags), findbarPlan([]));
  for (
    const args of [
      ["--manual-wheel"],
      ["--manual-wheel", "--manual-input"],
      ["--manual-wheel", "--isolate-back"],
      [...flags, "--manual-wheel"],
      ["--manual-input", "--isolate-back", "--manual-wheel=true"],
    ]
  ) assertThrows(() => findbarPlan(args), Error, "--manual-wheel");
});

Deno.test("UV-25 records synthetic distributions independently of the physical-input trial", () => {
  const plan = findbarPlan(["--cycles=10"]);
  const children = [
    "startup",
    "enable",
    ...plan.cycles.flatMap((
      { suffix },
    ) => ["update" + suffix, "rollback" + suffix]),
  ].map((step, i) => ({
    step,
    healthMs: i,
    tabSwitchMs: 22 - i,
    memoryBytes: 1000 + i,
    parentMemoryBytes: 2000 + i,
  }));
  const durations = plan.cycles.map((_, i) => 200 - i);
  const evidence = findbarCycleEvidence(plan, children, durations, false);
  assertEquals(evidence.hardwareVerified, false);
  assertEquals(evidence.generations, 22);
  assertEquals(evidence.cycles, 10);
  assertEquals(evidence.healthMs.p95, 20);
  assertEquals(evidence.tabSwitchMs.max, 22);
  assertEquals(evidence.parentMemoryBytes.last, 2021);
  assertEquals(evidence.childMemoryBytes.first, 1000);
  assertEquals(evidence.cycleMs.max, 200);
  const manual = [
    ...children,
    ...[
      "manual update 1",
      "manual rollback 1",
      "manual update 2",
      "manual rollback 2",
    ].map((step) => ({ ...children[0], step })),
  ];
  assertEquals(findbarCycleEvidence(plan, manual, durations, true), evidence);
  const wheels = [
    ...manual,
    ...[
      "wheel update 1",
      "wheel rollback 1",
      "wheel update 2",
      "wheel rollback 2",
    ].map((step) => ({ ...children[0], step })),
  ];
  assertEquals(
    findbarCycleEvidence(plan, wheels, durations, true, true),
    evidence,
  );
  assertThrows(() => findbarCycleEvidence(plan, wheels, durations, true));
  assertThrows(() => findbarCycleEvidence(plan, manual, durations, true, true));
  assertThrows(() =>
    findbarCycleEvidence(plan, wheels.reverse(), durations, true, true)
  );
  assertThrows(() => findbarCycleEvidence(plan, manual, durations, false));
  assertThrows(() =>
    findbarCycleEvidence(plan, manual.with(-1, children[0]), durations, true)
  );
  assertThrows(() =>
    findbarCycleEvidence(plan, children.slice(1), durations, false)
  );
  assertThrows(() =>
    findbarCycleEvidence(plan, children, durations.slice(1), false)
  );
  for (
    const invalid of [
      { step: "rollback" },
      { healthMs: smokeLimits.healthMs + 1 },
      { tabSwitchMs: smokeLimits.tabSwitchMs + 1 },
      { memoryBytes: 1001 + smokeLimits.childGrowthBytes },
      { parentMemoryBytes: 0 },
      { healthMs: NaN },
    ]
  ) {
    const rows = children.with(1, { ...children[1], ...invalid });
    assertThrows(() => findbarCycleEvidence(plan, rows, durations, false));
  }
});
