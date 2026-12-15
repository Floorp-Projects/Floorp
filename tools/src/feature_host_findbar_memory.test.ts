// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertThrows } from "@std/assert";
import { smokeLimits } from "./feature_host_manual_input.ts";
import {
  findbarMemoryPlan,
  memoryComparison,
  memoryExercise,
  memoryReclaim,
  postRunMemory,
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

Deno.test("UV-25 simultaneous replacement and window churn keeps both isolated controls", () => {
  const base = ["--steps=64", "--natural-idle", "--window-control"];
  const combined = findbarMemoryPlan([...base, "--combined"]);
  assertEquals(combined, [
    ...findbarMemoryPlan(base),
    { mode: "combined", steps: 64, naturalIdle: true },
  ]);
  assertThrows(() => findbarMemoryPlan([...base, "--combined", "--combined"]));
  assertThrows(() => findbarMemoryPlan([...base, "--combined=20"]));
});

Deno.test("UV-25 combined samples bind both generations, peer and switch to every step", () => {
  const plan = findbarMemoryPlan(["--steps=20", "--combined", "--natural-idle"])
    .at(-1)!;
  const rows = ["baseline", ...Array<string>(20).fill("step"), "stopped"].map(
    (phase, i) => {
      const n = Math.min(i, 20);
      const stopped = phase === "stopped";
      return {
        phase,
        updates: n,
        windowsOpened: n,
        selections: n,
        childPID: stopped ? null : 300 + n,
        backPID: stopped ? null : 220,
        childBytes: stopped ? null : 3000 + n,
        peerBytes: stopped ? null : 2000 + n,
        parentMemoryBytes: 5000 + n,
        overlap: phase === "step"
          ? { nextTurnMs: 17, peerHealthMs: 1, updateMs: 160 }
          : null,
      };
    },
  );
  assertEquals(memoryComparison(plan, rows).workloadDeltaBytes, 20);
  const change = (i: number, delta: Record<string, unknown>) =>
    memoryComparison(
      plan,
      rows.with(i, { ...rows[i], ...delta }),
    );
  for (
    const fault of [
      { windowsOpened: 0 },
      { updates: 0 },
      { selections: 0 },
      { childPID: 300 },
      { backPID: 221 },
      { childPID: 220 },
      { childBytes: 3001 + smokeLimits.childGrowthBytes },
      { peerBytes: 2001 + smokeLimits.childGrowthBytes },
      { peerBytes: NaN },
      { childBytes: 0 },
      { overlap: null },
    ]
  ) assertThrows(() => change(1, fault));
  for (
    const delta of [
      { nextTurnMs: smokeLimits.tabSwitchMs + 1 },
      { peerHealthMs: smokeLimits.healthMs + 1 },
      { nextTurnMs: NaN },
      { peerHealthMs: -1 },
      { updateMs: Infinity },
    ]
  ) {
    assertThrows(() =>
      change(1, { overlap: { ...rows[1].overlap, ...delta } })
    );
  }
  assertThrows(() => change(0, { overlap: rows[1].overlap }));
  assertThrows(() => change(21, { peerBytes: 123 }));
  assertThrows(() => change(21, { childPID: 300 }));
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

Deno.test("UV-25 idle observation requires explicit reclamation on every profile", () => {
  const observe = "--observe-idle";
  for (const flags of [[], ["--window-control"]]) {
    const args = ["--steps=20", ...flags];
    const expected = findbarMemoryPlan([...args, "--reclaim"])
      .map((plan) => ({ ...plan, observeIdle: true as const }));
    assertEquals(findbarMemoryPlan([...args, "--reclaim", observe]), expected);
    assertEquals(findbarMemoryPlan([...args, observe, "--reclaim"]), expected);
    assertThrows(() => findbarMemoryPlan([...args, observe]));
    assertThrows(() =>
      findbarMemoryPlan([...args, "--reclaim", observe, observe])
    );
    assertThrows(() =>
      findbarMemoryPlan([...args, "--reclaim", observe + "=5"])
    );
  }
});

// The measurements run in another Marionette command. Model the Gecko
// callbacks separately so a queued request cannot count as completed work.
function postReturn(
  options: {
    pid?: number;
    child?: boolean;
    idleError?: boolean;
    observe?: ReturnType<typeof findbarMemoryPlan>[number]["mode"];
    naturalIdle?: boolean;
    freshDriver?: boolean;
    fault?:
      | "clock"
      | "window"
      | "task"
      | "parent"
      | "child"
      | "missing"
      | "incomplete"
      | "retainedWindow"
      | "retainedOwner"
      | "swapped";
  } = {},
) {
  const order: string[] = [];
  const readings = options.observe
    ? [300, 320, 311, 290, 245, 230]
    : [300, 320, 230];
  if (options.freshDriver) readings.push(212, 173);
  let now = 0;
  const win = { SessionStore: { getClosedWindowCount: () => 2 } };
  const key = Symbol.for("floorp-memory-qa-test");
  const mode = options.observe ?? "updates";
  const ref = (i: number, owner = false) => ({
    deref: () =>
      (i === 0 &&
          options.fault === (owner ? "retainedOwner" : "retainedWindow")) ||
        (!order.includes("cc") && (now < 60000 || (!owner && i < 2)))
        ? {}
        : undefined,
  });
  const windows = Array.from(
    { length: mode === "updates" ? 0 : 20 },
    (_, i) => ref(i),
  );
  const generations = Array.from({
    length: mode === "unhosted" ? 0 : mode === "windows" ? 1 : 21,
  }, (_, i) => ref(i, true));
  if (options.fault === "incomplete") windows.pop();
  if (options.fault !== "missing") {
    Object.defineProperty(win, key, {
      configurable: true,
      value: [
        { deref: () => options.fault === "swapped" ? {} : win },
        windows,
        generations,
      ],
    });
  }
  const affected = (fault: typeof options.fault) =>
    now >= 60_000 && options.fault === fault;
  const policies = ["findbar-placement", "back-button-visibility"];
  const hosted = options.observe !== "unhosted";
  const featureRecovery = {
    snapshot: () =>
      policies.map((id) => ({ id, status: hosted ? "stopped" : "disabled" })),
    localDetails: () =>
      hosted
        ? policies.map((id) => ({
          id,
          resources: 0,
          childScopes: 0,
          pendingTasks: affected("task") && id === policies[1] ? 1 : 0,
        }))
        : [],
  };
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
    "setTimeout",
    memoryReclaim,
  );
  type Result = { samples: Record<string, unknown>[]; error?: string };
  const result = new Promise<Result>((finish) =>
    script({
      pid: 17,
      profile: "synthetic",
      buildID2: "test-build",
      finalParentMemoryBytes: 250,
      observeIdle: !!options.observe,
      naturalIdle: options.naturalIdle,
      freshDriver: options.freshDriver,
      mode,
      nonce: "test",
      steps: 20,
    }, {
      appinfo: { processID: options.pid ?? 17 },
      dirsvc: { get: () => ({ path: "synthetic" }) },
      prefs: { getStringPref: () => "test", getBoolPref: () => false },
      wm: { getEnumerator: () => [affected("window") ? { ...win } : win] },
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
      utils: {
        isESModuleLoaded: () => true,
        isDeadWrapper: () => false,
        forceGC: () => order.push("gc"),
        forceCC: () => order.push("cc"),
      },
      classes: {
        "@mozilla.org/memory-reporter-manager;1": { getService: () => manager },
      },
    }, {
      now: () => now,
      importESModule: () => ({
        NoranekoConstants: { buildID2: "test-build" },
        BreachAlertsData: { REMOTE_SETTINGS_COLLECTION: "panel" },
        RemoteSettings: (name: string) => ({
          _importingPromise:
            name === "third-party-cookie-blocking-exempt-urls" &&
            !order.includes("cc"),
        }),
        featureRecovery,
      }),
      getAllDOMProcesses: () =>
        options.child || affected("child")
          ? [{ remoteType: "webIsolated=https://fh-back-123.invalid" }]
          : [],
      requestProcInfo() {
        order.push("sample");
        now = affected("clock") ? 1 : now + 1;
        return {
          pid: affected("parent") ? 27 : 17,
          memory: readings.shift(),
          children: [],
        };
      },
    }, (callback: () => void, delay: number) => {
      // The first timer wakes early. Later ones overshoot, so recording
      // scheduled times or chaining relative delays would give false data.
      assert(options.observe && delay > 0 && order.length < 30);
      order.push("timer");
      now += delay + (now < 100 ? -1 : 2);
      queueMicrotask(callback);
    }, finish)
  );
  return { result, order, handedOff: () => Object.hasOwn(win, key) };
}

Deno.test("UV-25 natural idle excludes pressure and requires the same three workload controls", async () => {
  const flags = ["--steps=64", "--window-control", "--natural-idle"];
  const plans = findbarMemoryPlan(flags);
  assertEquals(
    plans,
    (["updates", "windows", "unhosted"] as const).map((mode) => ({
      mode,
      steps: 64,
      naturalIdle: true as const,
    })),
  );
  for (
    const flag of [
      "--natural-idle",
      "--reclaim",
      "--observe-idle",
      "--natural-idle=true",
    ]
  ) {
    assertThrows(() => findbarMemoryPlan([...flags, flag]));
  }
  for (const plan of plans) {
    const rows = ["baseline", ...Array(64).fill("step"), "stopped"].map((
      phase,
      i,
    ) => ({
      phase,
      parentMemoryBytes: 10 + i,
      selections: Math.min(i, 64),
      updates: plan.mode === "updates" ? Math.min(i, 64) : 0,
      windowsOpened: plan.mode === "updates" ? 0 : Math.min(i, 64),
      childPID: null,
      backPID: null,
      findbar: null,
      back: null,
    }));
    assertEquals({
      workloadDeltaBytes: 64,
      stopDeltaBytes: 1,
      finalDeltaBytes: 65,
    }, memoryComparison(plan, rows));
    assertThrows(() =>
      memoryComparison(plan, [...rows, { ...rows[65], phase: "final" }])
    );
    assertThrows(() =>
      memoryComparison(plan, rows.with(65, { ...rows[65], phase: "collected" }))
    );
    const { result, order } = postReturn({
      observe: plan.mode,
      naturalIdle: true,
    });
    const { samples, error } = await result;
    assertEquals(error, undefined);
    assertEquals(samples.map((s) => s.phase), [
      "returned",
      "idle",
      "idle-30s",
      "idle-60s",
      "idle-120s",
    ]);
    assert(!order.includes("minimized"));
  }
});

Deno.test("UV-25 natural idle without pressure still checks stopped owners at every sample", async () => {
  for (const fault of ["clock", "window", "task", "parent", "child"] as const) {
    const { result, order } = postReturn({
      observe: "windows",
      naturalIdle: true,
      fault,
    });
    const { samples, error } = await result;
    assert(error, fault);
    assertEquals(samples.at(-1)?.phase, "idle-30s", fault);
    assert(!order.includes("minimized"), fault);
  }
});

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

Deno.test("UV-25 samples the same stopped owners at measured idle times before pressure", async () => {
  for (
    const observe of ["windows", "updates", "unhosted", "combined"] as const
  ) {
    const { result, order } = postReturn({ observe });
    const { samples, error } = await result;
    assertEquals(error, undefined);
    assertEquals(order, [
      "sample",
      "idle",
      "sample",
      "timer",
      "timer",
      "idle",
      "sample",
      "timer",
      "idle",
      "sample",
      "timer",
      "idle",
      "sample",
      "minimized",
      "sample",
    ]);
    assertEquals(samples.map((s) => s.phase), [
      "returned",
      "idle",
      "idle-30s",
      "idle-60s",
      "idle-120s",
      "minimized",
    ]);
    assertEquals(samples.map((s) => s.elapsedMs), [
      1,
      2,
      30_003,
      60_003,
      120_003,
      120_004,
    ]);
    assertEquals(samples.map((s) => s.parentDeltaBytes), [
      50,
      20,
      -9,
      -21,
      -45,
      -15,
    ]);
    for (const sample of samples) {
      assertEquals(sample.weakWindowControl, true);
      assertEquals(sample.closedSessionWindows, 2);
      for (const key of ["findbar", "back"]) {
        assertEquals(
          sample[key],
          observe === "unhosted" ? null : {
            resources: 0,
            childScopes: 0,
            pendingTasks: 0,
          },
        );
      }
    }
  }
});

Deno.test("UV-25 rejects late changes in time, ownership or browser identity before pressure", async () => {
  for (const fault of ["clock", "window", "task", "parent", "child"] as const) {
    const { result, order } = postReturn({ observe: "windows", fault });
    const { samples, error } = await result;
    assert(error, fault);
    assertEquals(samples.at(-1)?.phase, "idle-30s", fault);
    assert(!order.includes("minimized"), fault);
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

Deno.test("UV-25 tracks live weak targets through the command boundary and removes its handoff", async () => {
  for (const mode of ["updates", "windows", "combined", "unhosted"] as const) {
    const { result, handedOff } = postReturn({
      observe: mode,
      naturalIdle: true,
    });
    const { samples, error } = await result;
    assertEquals(error, undefined);
    assertEquals(handedOff(), false, "no state left on the surviving window");
    assertEquals(
      samples.map((s) => s.reachableClosedWindows),
      mode === "updates" ? [0, 0, 0, 0, 0] : [20, 20, 20, 2, 2],
    );
    const n = mode === "unhosted" ? 0 : mode === "windows" ? 1 : 21;
    assertEquals(samples.map((s) => s.reachableLifecycles), [n, n, n, 0, 0]);
  }
  for (const fault of ["missing", "incomplete", "swapped"] as const) {
    const { result, order } = postReturn({ observe: "combined", fault });
    const { error, samples } = await result;
    assert(error, fault);
    assertEquals(samples.length, 0, "invalid handoff is not evidence");
    assert(!order.includes("minimized"), fault);
  }
});

Deno.test("UV-25 fresh driver is an explicit control after a completed workload", () => {
  for (const observe of ["--natural-idle", "--reclaim"]) {
    const prior = findbarMemoryPlan([
      "--steps=20",
      "--window-control",
      "--combined",
      observe,
    ]);
    const separate = findbarMemoryPlan([
      "--steps=20",
      "--window-control",
      "--combined",
      observe,
      "--fresh-driver",
    ]);
    assertEquals(
      separate,
      prior.map((plan) => ({ ...plan, freshDriver: true })),
    );
  }
  for (
    const flags of [["--fresh-driver"], [
      "--reclaim",
      "--fresh-driver",
      "--fresh-driver",
    ], ["--natural-idle", "--fresh-driver", "--reclaim"]]
  ) {
    assertThrows(() => findbarMemoryPlan(["--steps=20", ...flags]));
  }
});

Deno.test("UV-25 real dialog churn is recorded for every closed window and never assumed", () => {
  const base = [
    "--steps=20",
    "--window-control",
    "--combined",
    "--natural-idle",
  ];
  const plans = findbarMemoryPlan([...base, "--dialogs"]);
  assertEquals(
    plans,
    findbarMemoryPlan(base).map((p) =>
      p.mode === "updates" ? p : { ...p, dialogs: true }
    ),
  );
  assertThrows(() => findbarMemoryPlan([...base, "--dialogs", "--dialogs"]));
  const plan = plans[1];
  const rows: Record<string, unknown>[] = [
    "baseline",
    ...Array<string>(20).fill("step"),
    "stopped",
  ].map(
    (phase, i) => {
      const count = Math.min(i, 20);
      return {
        phase,
        selections: count,
        updates: 0,
        windowsOpened: count,
        dialogsOpened: count * 2,
        dialogsCancelled: count + Math.ceil(count / 2),
        parentMemoryBytes: 10000 + i,
      };
    },
  );
  assertEquals(memoryComparison(plan, rows).workloadDeltaBytes, 20);
  for (
    const change of [{ dialogsOpened: 1 }, { dialogsCancelled: 0 }, {
      dialogsOpened: undefined,
    }]
  ) {
    assertThrows(() =>
      memoryComparison(plan, rows.with(1, { ...rows[1], ...change }))
    );
  }
});

Deno.test("UV-25 fresh driver checks actual weak targets after the final diagnostic GC and CC", async () => {
  for (
    const observe of [
      undefined,
      "updates",
      "windows",
      "combined",
      "unhosted",
    ] as const
  ) {
    const { result, order, handedOff } = postReturn({
      observe,
      freshDriver: true,
    });
    const { samples, error } = await result;
    assertEquals(error, undefined);
    assertEquals(handedOff(), false);
    assertEquals(order.slice(-11), [
      "minimized",
      "sample",
      "idle",
      "gc",
      "cc",
      "gc",
      "idle",
      "sample",
      "idle",
      "minimized",
      "sample",
    ]);
    assertEquals(samples.at(-3)?.phase, "minimized");
    assertEquals(samples.at(-3)?.panelReadPending, false);
    assertEquals(samples.at(-3)?.startupReadPending, true);
    assertEquals(samples.at(-2)?.startupReadPending, false);
    assertEquals(samples.at(-2)?.phase, "confirmed");
    assertEquals(samples.at(-2)?.reachableClosedWindows, 0);
    assertEquals(samples.at(-2)?.reachableLifecycles, 0);
    assertEquals(samples.at(-1)?.phase, "after-release");
    assertEquals(samples.at(-1)?.parentDeltaBytes, -39);
    assertEquals(samples.at(-1)?.reachableClosedWindows, 0);
    assertEquals(samples.at(-1)?.reachableLifecycles, 0);
    if (observe === "combined") {
      assertEquals(samples.at(-3)?.reachableClosedWindows, 2);
    }
  }
  for (const fault of ["retainedWindow", "retainedOwner"] as const) {
    const { result } = postReturn({
      observe: "combined",
      freshDriver: true,
      fault,
    });
    const { samples, error } = await result;
    assert(error, fault);
    assertEquals(samples.at(-1)?.phase, "confirmed");
    assertEquals(
      samples.at(-1)?.reachableClosedWindows,
      fault === "retainedWindow" ? 1 : 0,
    );
    assertEquals(
      samples.at(-1)?.reachableLifecycles,
      fault === "retainedOwner" ? 1 : 0,
    );
  }
  const { result, order } = postReturn({
    observe: "windows",
    naturalIdle: true,
    freshDriver: true,
  });
  const { samples, error } = await result;
  assertEquals(error, undefined);
  assertEquals(samples.at(-1)?.phase, "idle-120s");
  assertEquals(samples.at(-1)?.reachableClosedWindows, 2);
  for (const pressure of ["gc", "cc", "minimized"]) {
    assert(!order.includes(pressure));
  }
});

Deno.test("UV-25 offline startup comparison retains the unhosted and fresh-driver controls", () => {
  const args = [
    "--steps=20",
    "--window-control",
    "--fresh-driver",
    "--reclaim",
  ];
  const plan = findbarMemoryPlan([...args, "--settled-offline"]);
  assertEquals(
    plan,
    findbarMemoryPlan(args).map((p) => ({ ...p, settledOffline: true })),
  );
  for (const flag of args.slice(1)) {
    assertThrows(() =>
      findbarMemoryPlan([
        ...args.filter((item) => item !== flag),
        "--settled-offline",
      ])
    );
  }
});

Deno.test("UV-25 later memory uses the initial parent reading and preserves remaining owners", () => {
  const row = {
    phase: "idle-120s",
    parentMemoryBytes: 90,
    parentDeltaBytes: -1,
    reachableClosedWindows: 2,
    reachableLifecycles: 1,
  };
  assertEquals(postRunMemory(100, row), {
    phase: row.phase,
    deltaFromBaselineBytes: -10,
    reachableClosedWindows: 2,
    reachableLifecycles: 1,
  });
  assertThrows(() => postRunMemory(0, row));
  assertThrows(() => postRunMemory(100, { ...row, parentMemoryBytes: NaN }));
  assertThrows(() =>
    postRunMemory(100, { ...row, reachableClosedWindows: -1 })
  );
});
