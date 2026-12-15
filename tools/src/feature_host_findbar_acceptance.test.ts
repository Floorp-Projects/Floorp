// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertThrows } from "@std/assert";
import {
  findbarCycleEvidence,
  findbarIPCEvidence,
  findbarPlan,
  heldInputEvidence,
  inputIPCEvidence,
} from "./feature_host_findbar_acceptance.ts";
import { smokeLimits } from "./feature_host_manual_input.ts";

Deno.test("UV-25 distinguishes lifecycle traffic from QA probes and delayed replies", () => {
  const plan = findbarPlan(["--cycles=3"]);
  const sample = (op: string) => ({
    op,
    requestBytes: ["Stop", "Health"].includes(op) ? 0 : 184,
    responseBytes: 16,
    ms: 1.25,
  });
  const rows = [
    ...Array.from({ length: 6 }, () => sample("Start")),
    ...Array.from({ length: 11 }, () => sample("Attach")),
    ...Array.from({ length: 6 }, () => sample("Stop")),
  ];
  const summary = findbarIPCEvidence(plan, rows);
  assertEquals(summary.Health, null);
  assertEquals(summary.Attach?.count, 11);
  assertEquals(summary.Stop?.requestBytes, 0);
  assertEquals(summary.Start?.responseBytes, 96);
  assertEquals(summary.Attach?.roundTripMs.p95, 1.25);
  assertEquals(
    findbarIPCEvidence(plan, [...rows, sample("Health")]).Health?.count,
    1,
  );
  assertEquals(
    findbarIPCEvidence(plan, [
      ...rows,
      { ...sample("Health"), ms: 1499.99 },
      sample("Health"),
    ]).Health?.count,
    2,
  );
  for (
    const bad of [
      rows.slice(1),
      rows.slice(0, -1),
      [...rows, sample("Attach")],
      [...rows, sample("Other")],
      [...rows, { ...sample("Health"), op: ["Health"] }],
      [...rows, { ...sample("Health"), text: "unexpected" }],
      [...rows, { ...sample("Health"), ms: 1500 }],
      rows.with(0, { ...sample("Start"), requestBytes: 0 }),
      rows.with(1, { ...sample("Start"), responseBytes: 4097 }),
      rows.with(2, { ...sample("Start"), ms: Number.NaN }),
      rows.with(6, { ...sample("Attach"), ms: 2001 }),
      rows.with(-1, { ...sample("Stop"), ms: 301 }),
    ]
  ) assertThrows(() => findbarIPCEvidence(plan, bad));
});

Deno.test("UV-25 counts the input series independently of the main cycles and delayed attaches", () => {
  const clicks = [
    "Start",
    "Attach",
    "Stop",
    "Start",
    "Attach",
    "Stop",
    "Attach",
  ];
  const series = clicks.concat(clicks).map((op) => ({
    op,
    ms: 2,
    requestBytes: op === "Stop" ? 0 : 24,
    responseBytes: 8,
  }));
  const both = series.concat(series);
  const clickResult = inputIPCEvidence(series, false);
  assertEquals(clickResult.Start?.count, 4);
  assertEquals(clickResult.Attach?.count, 6);
  assertEquals(clickResult.Stop?.count, 4);
  const extended = inputIPCEvidence(both, true);
  assertEquals(extended.Start?.count, 8);
  assertEquals(extended.Attach?.count, 12);
  assertEquals(extended.Stop?.count, 8);
  assertEquals(extended.Health, null);
  assertThrows(() => inputIPCEvidence(series, true));
  assertThrows(() => inputIPCEvidence(both, false));
  for (
    const invalid of [
      both.slice(1),
      both.concat(series[1]),
      both.with(-1, { ...series[0], op: "Start" }),
      both.with(0, { ...series[0], ms: 2001 }),
      both.with(2, { ...series[2], ms: 301 }),
      both.with(3, { ...series[3], requestBytes: 4097 }),
      both.with(0, { ...series[0], responseBytes: 0 }),
      both.concat({
        op: "Health",
        requestBytes: 0,
        responseBytes: 8,
        ms: 1500,
      }),
    ]
  ) assertThrows(() => inputIPCEvidence(invalid, true));
});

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

Deno.test("UV-25 synthetic input has its own explicit mode and requires the isolated Back peer", () => {
  const args = ["--isolate-back", "--synthetic-input"];
  assertEquals(findbarPlan(args), findbarPlan([]));
  for (
    const invalid of [
      ["--synthetic-input"],
      [...args, "--manual-input"],
      [...args, "--manual-wheel"],
      [...args, "--manual-input", "--manual-wheel"],
      [...args, "--synthetic-input"],
      ["--isolate-back", "--synthetic-inpt"],
    ]
  ) assertThrows(() => findbarPlan(invalid));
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

Deno.test("UV-25 refuses misspelled flags instead of silently skipping requested input", () => {
  for (
    const args of [
      ["--isolate-back", "--manual-inpt"],
      ["--isolate-back", "--manual-input", "--manual-whel"],
      ["--manual-input=true", "--isolate-back"],
      ["--isolate-back=false"],
      ["--pre-launch"],
      ["--cycles=2", "manual"],
    ]
  ) assertThrows(() => findbarPlan(args));
});

Deno.test("UV-25 holding a real Start response is limited to explicit synthetic input", () => {
  const input = ["--isolate-back", "--synthetic-input"];
  const flag = "--hold-start";
  assertEquals(findbarPlan([...input, flag]), findbarPlan(input));
  for (
    const invalid of [
      [flag],
      ["--isolate-back", flag],
      [...input, flag, flag],
      ["--isolate-back", "--manual-input", flag],
      [...input, flag, "--manual-input"],
    ]
  ) {
    assertThrows(() => findbarPlan(invalid));
  }
});

Deno.test("UV-05 and UV-25 require every held response to match the exact activated child", () => {
  const plan = findbarPlan(["--isolate-back", "--synthetic-input"]);
  const rows = Array.from({ length: 8 }, (_, i) => ({
    input: i < 4 ? "click" : "wheel",
    phase: i % 2 ? "rollback" : "update",
    pid: i + 50,
    childID: i + 5,
    heldMs: 20 + i,
  }));
  const children = [
    ...Array.from({ length: 2 + 2 * plan.cycles.length }, () => ({})),
    ...rows.map(({ input, phase, pid, childID }, i) => ({
      step: (input === "click" ? "synthetic " : "synthetic wheel ") + phase +
        " " + (i % 4 < 2 ? 1 : 2),
      pid,
      childID,
      version: phase === "rollback" ? "v1" : "v2",
    })),
  ];
  assertEquals(heldInputEvidence(plan, children, rows), rows);
  assertThrows(() => heldInputEvidence(plan, children, rows.slice(1)));
  assertThrows(() => heldInputEvidence(plan, children.slice(1), rows));
  assertThrows(() => heldInputEvidence(plan, children, rows.toReversed()));
  for (
    const data of [
      { input: "click" },
      { phase: "update" },
      { pid: 0 },
      { childID: 1 },
      { heldMs: NaN },
      { heldMs: -1 },
      { heldMs: 2001 },
      { data: "not evidence" },
    ]
  ) {
    assertThrows(() =>
      heldInputEvidence(
        plan,
        children,
        rows.with(-1, { ...rows.at(-1)!, ...data }),
      )
    );
  }
  for (
    const data of [{ version: "v2" }, { step: "manual rollback 2" }, {
      pid: 99,
    }, { childID: 88 }]
  ) {
    assertThrows(() =>
      heldInputEvidence(
        plan,
        children.with(-1, { ...children.at(-1), ...data }),
        rows,
      )
    );
  }
});

Deno.test("UV-25 accepts each Findbar switch once in any order", () => {
  const manual = ["--isolate-back", "--manual-input"];
  const all = ["--manual-wheel", "--prelaunch", "--cycles=32", ...manual];
  assertEquals(findbarPlan(manual), findbarPlan([]));
  assertEquals(findbarPlan(all), findbarPlan(["--cycles=32"]));
  assertEquals(findbarPlan(all.toReversed()), findbarPlan(all));
  for (const flag of [...manual, "--prelaunch", "--manual-wheel"]) {
    assertThrows(() => findbarPlan([...all, flag]));
  }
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
  const synthetic = wheels.map((row) => ({
    ...row,
    step: row.step.replace(/^manual /, "synthetic ").replace(
      /^wheel /,
      "synthetic wheel ",
    ),
  }));
  assertEquals(
    findbarCycleEvidence(plan, synthetic, durations, "synthetic", true),
    evidence,
  );
  assertThrows(() =>
    findbarCycleEvidence(plan, synthetic, durations, true, true)
  );
  assertThrows(() =>
    findbarCycleEvidence(plan, wheels, durations, "synthetic", true)
  );
  assertThrows(() =>
    findbarCycleEvidence(plan, synthetic, durations, "synthetic", false)
  );
  for (const rows of [wheels, synthetic]) {
    const mode = rows === wheels ? true : "synthetic";
    for (
      const mutation of [
        { memoryBytes: 0 },
        { memoryBytes: 1001 + smokeLimits.childGrowthBytes },
        { parentMemoryBytes: -1 },
        { tabSwitchMs: -1 },
        { tabSwitchMs: NaN },
        { healthMs: smokeLimits.healthMs + 1 },
        { healthMs: -1 },
      ]
    ) {
      assertThrows(() =>
        findbarCycleEvidence(
          plan,
          rows.with(-1, { ...rows.at(-1)!, ...mutation }),
          durations,
          mode,
          true,
        )
      );
    }
  }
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
