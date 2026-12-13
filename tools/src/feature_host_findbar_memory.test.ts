// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  findbarMemoryPlan,
  memoryComparison,
  memoryExercise,
  memoryReclaim,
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

Deno.test("UV-25 adds an explicit unhosted control without dropping either hosted run", () => {
  const steps = "--steps=64";
  const pair = findbarMemoryPlan([steps]);
  assertEquals(findbarMemoryPlan([steps, "--window-control"]), [
    ...pair,
    { mode: "unhosted", steps: 64 },
  ]);
  assertThrows(() =>
    findbarMemoryPlan([steps, "--window-control", "--window-control"])
  );
  assertThrows(() => findbarMemoryPlan([steps, "--window-control=20"]));
});

Deno.test("UV-25 post-return reclamation is opt-in for every workload", () => {
  for (const flags of [[], ["--window-control"]]) {
    const args = ["--steps=64", ...flags];
    assertEquals(
      findbarMemoryPlan([...args, "--reclaim"]),
      findbarMemoryPlan(args).map((plan) => ({ ...plan, reclaim: true })),
    );
    for (const invalid of ["--reclaim", "--reclaim=false", "--file=other"]) {
      assertThrows(() => findbarMemoryPlan([...args, "--reclaim", invalid]));
    }
  }
});

// The measurements run in another Marionette command. Model the Gecko
// callbacks separately so a queued request cannot count as completed work.
function postReturn(
  options: { pid?: number; child?: boolean; idleError?: boolean } = {},
) {
  const order: string[] = [];
  const readings = [300, 320, 230];
  const manager = {
    heapAllocated: 100,
    get residentUnique() {
      throw new Error("unsupported");
    },
    minimizeMemoryUsage(callback: { run(): void }) {
      queueMicrotask(() => {
        order.push("minimized");
        callback.run();
      });
    },
  };
  const script = new Function(
    "input",
    "Services",
    "Components",
    "ChromeUtils",
    memoryReclaim,
  );
  type Result = { samples: Record<string, unknown>[]; error?: string };
  const result = new Promise<Result>((finish) =>
    script({
      pid: 17,
      profile: "synthetic",
      buildID2: "test-build",
      finalParentMemoryBytes: 250,
    }, {
      appinfo: { processID: options.pid ?? 17 },
      dirsvc: { get: () => ({ path: "synthetic" }) },
      prefs: { getStringPref: () => "test", getBoolPref: () => false },
      wm: { getEnumerator: () => [{}] },
      tm: {
        idleDispatchToMainThread(callback: { run(): void }) {
          if (options.idleError) throw new Error("idle failed");
          queueMicrotask(() => {
            order.push("idle");
            callback.run();
          });
        },
      },
    }, {
      interfaces: {},
      utils: { isESModuleLoaded: () => true },
      classes: {
        "@mozilla.org/memory-reporter-manager;1": { getService: () => manager },
      },
    }, {
      now: () => order.length,
      importESModule: () => ({ NoranekoConstants: { buildID2: "test-build" } }),
      getAllDOMProcesses: () =>
        options.child
          ? [{ remoteType: "webIsolated=https://fh-back-123.invalid" }]
          : [],
      requestProcInfo() {
        order.push("sample");
        return { pid: 17, memory: readings.shift(), children: [] };
      },
    }, finish)
  );
  return { result, order };
}

Deno.test("UV-25 records a natural idle reading before explicit memory pressure, including increases", async () => {
  const { result, order } = postReturn();
  const { samples, error } = await result;
  assertEquals(error, undefined);
  assertEquals(order, ["sample", "idle", "sample", "minimized", "sample"]);
  assertEquals(samples.map((s) => s.phase), ["returned", "idle", "minimized"]);
  assertEquals(samples.map((s) => s.parentDeltaBytes), [50, 20, -90]);
  assertEquals(samples[0].residentUniqueBytes, null);
  assertEquals(samples[0].heapAllocatedBytes, 100);
});

Deno.test("UV-25 cannot apply pressure in another parent, with a live policy child or after failed idle", async () => {
  for (const options of [{ pid: 18 }, { child: true }, { idleError: true }]) {
    const { result, order } = postReturn(options);
    const { error, samples } = await result;
    assert(error);
    assertEquals(order.includes("minimized"), false);
    assertEquals(samples.length, options.idleError ? 1 : 0);
  }
});

Deno.test("UV-25 separates workload, collection and stop without a memory pass threshold", () => {
  for (const plan of findbarMemoryPlan(["--steps=20", "--window-control"])) {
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
        windowsOpened: plan.mode === "updates" ? 0 : Math.min(i, 20),
        childPID: null,
        backPID: null,
        findbar: null,
        back: null,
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
    if (plan.mode === "unhosted") {
      assertThrows(() =>
        memoryComparison(plan, [
          { ...records[0], childPID: 1 },
          ...records.slice(1),
        ])
      );
    }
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
