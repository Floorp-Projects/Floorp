// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertRejects } from "@std/assert";

const privateData = "https://private.invalid/?form=secret /home/name/profile";
const findbar = "findbar-placement";
const back = "back-button-visibility";
const moduleURL = new URL(
  "../../browser-features/modules/modules/FeatureRecovery.sys.mts",
  import.meta.url,
);

async function withRecovery(
  test: (host: Awaited<ReturnType<typeof load>>) => void | Promise<void>,
  appinfo = { platformVersion: "160.0.1", appBuildID: "20261112140843" },
  timing?: { build: string; mode?: string; now: () => number },
) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "Services");
  const chrome = Object.getOwnPropertyDescriptor(globalThis, "ChromeUtils");
  Object.defineProperty(globalThis, "Services", {
    configurable: true,
    value: {
      appinfo,
      prefs: {
        getBoolPref: () => false,
        getStringPref: () => timing?.mode ?? "test",
      },
      uuid: { generateUUID: () => "{tx}" },
    },
  });
  async function load() {
    let url = moduleURL.href;
    if (timing) {
      Object.defineProperty(globalThis, "ChromeUtils", {
        configurable: true,
        value: { now: timing.now },
      });
      const source = await Deno.readTextFile(moduleURL);
      url = "data:application/typescript," + encodeURIComponent(
        source.replaceAll("import.meta.env.MODE", JSON.stringify(timing.build))
          .replace(
            "./RecoveryDeadline.ts",
            new URL("./RecoveryDeadline.ts", moduleURL).href,
          ),
      );
    }
    const loaded = await import(url + "#" + crypto.randomUUID());
    return loaded.featureRecovery;
  }
  try {
    await test(await load());
  } finally {
    if (previous) Object.defineProperty(globalThis, "Services", previous);
    else Reflect.deleteProperty(globalThis, "Services");
    if (timing) {
      if (chrome) Object.defineProperty(globalThis, "ChromeUtils", chrome);
      else Reflect.deleteProperty(globalThis, "ChromeUtils");
    }
  }
}

Deno.test("only a Core recovery deadline identifies a timed-out opening without inspecting a thrown value", () =>
  withRecovery(async (recovery) => {
    const clock = Object.getOwnPropertyDescriptor(globalThis, "ChromeUtils");
    Object.defineProperty(globalThis, "ChromeUtils", {
      configurable: true,
      value: { importESModule: () => ({ setTimeout, clearTimeout }) },
    });
    try {
      const { M0RecoveryDeadline } = await import(
        new URL("./feature-host/M0ModuleHost.sys.mts", moduleURL).href
      );
      const deadline = new M0RecoveryDeadline();
      let inspected = false;
      const trap = () => {
        inspected = true;
        throw new Error(privateData);
      };
      const hostile = new Proxy({}, { get: trap, getPrototypeOf: trap });
      const values = [
        deadline,
        new M0RecoveryDeadline(),
        new Error(deadline.message),
        Object.create(M0RecoveryDeadline.prototype),
        hostile,
        privateData,
      ];
      const ids = [
        "hub-panel-menu",
        findbar,
        "multirow-newtab-placement",
        "forward-button-visibility",
        back,
        "tab-strip-wheel-guard",
      ];
      ids.forEach((id, i) =>
        recovery.start(id, () => {
          if (i % 2 === 0) throw values[i];
          return Promise.reject(values[i]);
        })
      );
      await Promise.resolve();
      assertEquals(
        recovery.diagnostics().features,
        ids.map((id, i) => ({
          id,
          status: "failed",
          version: null,
          phase: null,
          reason: i < 2 ? "startup_deadline" : "startup_failed",
        })),
      );
      assert(!inspected);
      assertEquals(recovery.localHistory(), []);
      assertEquals(recovery.localDetails(), []);
    } finally {
      if (clock) Object.defineProperty(globalThis, "ChromeUtils", clock);
      else Reflect.deleteProperty(globalThis, "ChromeUtils");
    }
  }));

Deno.test("diagnostics read only on request and expose an exact allowlist", () =>
  withRecovery(async (recovery) => {
    let reads = 0;
    const record = {
      selectedVersion: "v1",
      pending: { phase: "OLD_STOPPED", txId: privateData },
      blockedReason: null,
      lastOutcome: { status: "succeeded", request: { target: privateData } },
      selectedDigest: privateData,
      get recentOutcomes(): never {
        throw new Error(privateData);
      },
    };
    recovery.start(findbar, () =>
      Promise.resolve({
        recoveryStatus: "active",
        get diagnostics() {
          reads++;
          return record;
        },
      }));
    recovery.start(back, () =>
      Promise.resolve({
        recoveryStatus: "quarantined",
        diagnostics: {
          selectedVersion: "v2",
          blockedReason: "publication-retry-interrupted",
          lastOutcome: { status: "failed_quarantined" },
        },
      }));
    await Promise.resolve();
    recovery.snapshot();
    assertEquals(reads, 0);
    const preview = recovery.diagnostics();
    assertEquals(reads, 1);
    assertEquals(preview, {
      runtimeVersion: "160.0.1",
      runtimeBuildID: "20261112140843",
      features: [
        {
          id: findbar,
          status: "active",
          version: "v1",
          phase: "OLD_STOPPED",
          reason: null,
        },
        {
          id: back,
          status: "quarantined",
          version: "v2",
          phase: "failed_quarantined",
          reason: "publication",
        },
      ],
    });
    record.selectedVersion = "v2";
    assertEquals(preview.features[0].version, "v1");
    assertEquals(recovery.diagnostics().features[0].version, "v2");
  }));

Deno.test("an unconfirmed storage failure is local to quarantine and does not replace history", () =>
  withRecovery(async (recovery) => {
    const diagnostics = {
      selectedVersion: "v1",
      pending: null as { phase: string } | null,
      lastOutcome: {
        request: { op: "enable" },
        status: "succeeded",
        selectedVersion: "v1",
      },
    };
    const host = {
      recoveryStatus: "quarantined",
      recoveryStorageFailure: privateData as unknown,
      diagnostics,
    };
    recovery.start(findbar, () => Promise.resolve(host));
    await Promise.resolve();
    const row = () => recovery.diagnostics().features[0];
    const history = recovery.localHistory();
    assertEquals(history[0].results.length, 1);
    assertEquals(row().reason, null);
    assert(!JSON.stringify(row()).includes(privateData));
    host.recoveryStorageFailure = true;
    assertEquals(row(), {
      id: findbar,
      version: "v1",
      phase: "storage_failed",
      reason: "storage",
      status: "quarantined",
    });
    diagnostics.pending = { phase: "PREPARED" };
    assertEquals(row().phase, "PREPARED");
    assertEquals(row().reason, "storage");
    assertEquals(recovery.localHistory(), history);
    host.recoveryStatus = "active";
    diagnostics.pending = null;
    assertEquals(row().phase, "succeeded");
    assertEquals(row().reason, null);
  }));

Deno.test("live quarantine explains process loss independently of history and persistence", () =>
  withRecovery(async (recovery) => {
    const diagnostics = {
      selectedVersion: "v1",
      blockedReason: null as string | null,
      pending: null as { phase: string } | null,
      lastOutcome: {
        request: { op: "rollback" },
        status: "succeeded",
        selectedVersion: "v1",
      },
    };
    const host = {
      recoveryStatus: "active",
      recoveryStorageFailure: false,
      recoveryQuarantineReason: "findbar-process-unavailable",
      diagnostics,
    };
    recovery.start(findbar, () => Promise.resolve(host));
    await Promise.resolve();
    const row = () => recovery.diagnostics().features[0];
    assertEquals(row().reason, null);
    const history = recovery.localHistory();
    host.recoveryStatus = "quarantined";
    assertEquals(row(), {
      id: findbar,
      status: "quarantined",
      version: "v1",
      reason: "process",
      phase: null,
    });
    host.recoveryStorageFailure = true;
    assertEquals(row().phase, "storage_failed");
    assertEquals(row().reason, "process");
    host.recoveryStorageFailure = false;
    diagnostics.pending = { phase: "CANDIDATE_READY" };
    assertEquals(row().phase, "CANDIDATE_READY");
    diagnostics.pending = null;
    diagnostics.lastOutcome.status = "committed_pending_publish";
    assertEquals(row().phase, "committed_pending_publish");
    diagnostics.lastOutcome.status = "succeeded";
    host.recoveryQuarantineReason += ":" + privateData;
    assertEquals(row().reason, null);
    assert(!JSON.stringify(row()).includes(privateData));
    host.recoveryQuarantineReason = "findbar-process-unavailable";
    diagnostics.blockedReason = "findbar-process-unavailable:cleanup-failure";
    assertEquals(row().reason, "cleanup");
    assertEquals(row().phase, null);
    assertEquals(recovery.localHistory(), history);
  }));

Deno.test("a changed data format reports ineligibility without the stored value", () =>
  withRecovery(async (recovery) => {
    const reason = "post-commit-data-rejected";
    const diagnostics = { blockedReason: reason, selectedVersion: "v1" };
    recovery.start(
      findbar,
      () => Promise.resolve({ recoveryStatus: "quarantined", diagnostics }),
    );
    await Promise.resolve();
    const report = () => recovery.diagnostics().features[0];
    assertEquals(report().reason, "ineligible");
    diagnostics.blockedReason += ":" + privateData;
    assertEquals(report().reason, null);
    assert(!JSON.stringify(report()).includes(privateData));
  }));

Deno.test("quarantine reports only exact cleanup and HUB removal reason codes", () =>
  withRecovery(async (recovery) => {
    const id = "hub-panel-menu";
    const diagnostics = { blockedReason: "", selectedVersion: "hub-menu-v1" };
    recovery.start(
      id,
      () => Promise.resolve({ recoveryStatus: "quarantined", diagnostics }),
    );
    await Promise.resolve();
    const report = (code: string) => {
      diagnostics.blockedReason = code;
      return recovery.diagnostics().features;
    };
    const row = {
      id,
      status: "quarantined",
      version: "hub-menu-v1",
      phase: null,
    };
    for (
      const [code, reason] of [
        ["window-cleanup-failure", "cleanup"],
        ["window-cleanup-failure:cleanup-failure", "cleanup"],
        ["postcommit-window-attach-failure:cleanup-failure", "cleanup"],
        ["postcommit-window-attach-failure", "window"],
        ["disable-hub-discovery-failure", "publication"],
        ["app-menu-render-failure", "publication"],
        ["app-menu-render-failure:cleanup-failure", "cleanup"],
        ["app-menu adapter readiness timed out", "publication"],
        ["app-menu adapter readiness timed out:cleanup-failure", "cleanup"],
        ["post-terminal-failure", "publication"],
      ]
    ) {
      assertEquals(report(code), [{ ...row, reason }]);
      assertEquals(report(code + ":" + privateData), [{
        ...row,
        reason: null,
      }]);
    }
    for (const prefix of ["app-menu-render-failure:", "post-terminal:"]) {
      assertEquals(report(prefix + privateData), [{ ...row, reason: null }]);
    }
  }));

Deno.test("untrusted fields, exceptions and unknown IDs never reach diagnostic output", () =>
  withRecovery(async (recovery) => {
    const diagnostics = {
      selectedVersion: privateData,
      pending: { phase: privateData },
      lastOutcome: { status: privateData },
      blockedReason: privateData,
      toJSON: () => privateData,
    };
    recovery.start(privateData, () => Promise.resolve({ diagnostics }));
    recovery.start(
      findbar,
      () => Promise.resolve({ recoveryStatus: "active", diagnostics }),
    );
    recovery.start(back, () =>
      Promise.resolve({
        recoveryStatus: "active",
        get diagnostics(): never {
          throw new Error(privateData);
        },
      }));
    recovery.start("hub-panel-menu", () =>
      Promise.resolve({
        get recoveryStatus(): never {
          throw new Error(privateData);
        },
      }));
    recovery.start("multirow-newtab-placement", () =>
      Promise.resolve({
        recoveryStatus: privateData,
      }));
    recovery.start("forward-button-visibility", () =>
      Promise.resolve({
        recoveryStatus: "active",
        diagnostics: {
          selectedVersion: "v2",
          lastOutcome: { status: "committed_pending_publish" },
        },
      }));
    await Promise.resolve();
    const preview = recovery.diagnostics();
    assert(!JSON.stringify(preview).includes(privateData));
    assertEquals(preview.runtimeVersion, null);
    assertEquals(preview.runtimeBuildID, null);
    assertEquals(preview.features.length, 5);
    const byId = (id: string) =>
      preview.features.find((item: { id: string }) => item.id === id);
    assertEquals(byId(findbar), {
      id: findbar,
      status: "active",
      version: null,
      phase: null,
      reason: null,
    });
    assertEquals(byId(back).reason, "unavailable");
    assertEquals(byId("hub-panel-menu").status, "unavailable");
    assertEquals(byId("multirow-newtab-placement").status, "unavailable");
    assertEquals(
      byId("forward-button-visibility").phase,
      "committed_pending_publish",
    );
    assert(
      recovery.snapshot().some((item: { id: string; status: string }) =>
        item.id === back && item.status === "active"
      ),
    );
  }, { platformVersion: privateData, appBuildID: privateData }));

Deno.test("local history reads at most eight completed results per host on demand, without changing export", () =>
  withRecovery(async (recovery) => {
    const result = {
      status: "succeeded",
      request: {
        op: "update",
        target: privateData,
        normalizedInput: privateData,
      },
      txId: privateData,
      selectedVersion: "v1",
    };
    let reads = 0;
    const recent = Array.from({ length: 32 }, () => result);
    Object.defineProperty(recent, 24, {
      get() {
        throw new Error("older records must not be read");
      },
    });
    const record = {
      selectedVersion: "v2",
      get recentOutcomes() {
        reads++;
        return recent;
      },
      lastOutcome: {
        ...result,
        status: "failed_restored",
        selectedVersion: "v2",
      },
    };
    recovery.start(
      findbar,
      () => Promise.resolve({ recoveryStatus: "active", diagnostics: record }),
    );
    await Promise.resolve();
    const snapshot = recovery.diagnostics();
    assertEquals(reads, 0);
    const history = recovery.localHistory();
    assertEquals(reads, 1);
    assertEquals(history, [{
      id: findbar,
      results: [
        ...Array(7).fill({
          operation: "update",
          version: "v1",
          status: "succeeded",
        }),
        { operation: "update", version: "v2", status: "failed_restored" },
      ],
    }]);
    record.lastOutcome.selectedVersion = privateData;
    assertEquals(history[0].results[7].version, "v2");
    assertEquals(recovery.diagnostics(), snapshot);
    assertEquals(reads, 1);
  }));

Deno.test("history rejects arbitrary fields, handles unavailable hosts, and skips unfinished outcomes", () =>
  withRecovery(async (recovery) => {
    const result = {
      request: { op: "enable" },
      status: "succeeded",
      selectedVersion: "v1",
    };
    const record = {
      recentOutcomes: [
        result,
        { ...result, status: privateData },
        { ...result, request: { op: privateData } },
        { ...result, selectedVersion: privateData },
        { ...result, status: "pending" },
      ],
      lastOutcome: { ...result, status: "committed_pending_publish" },
    };
    recovery.start(privateData, () => Promise.resolve({ diagnostics: record }));
    recovery.start(back, () =>
      Promise.resolve({
        get diagnostics(): never {
          throw new Error(privateData);
        },
      }));
    recovery.start(
      "forward-button-visibility",
      () =>
        Promise.resolve({
          diagnostics: { recentOutcomes: Array(33).fill(result) },
        }),
    );
    recovery.start(findbar, () => Promise.resolve({ diagnostics: record }));
    await Promise.resolve();
    assertEquals(recovery.localHistory(), [{
      id: findbar,
      results: [
        { operation: "enable", version: "v1", status: "succeeded" },
        { operation: "enable", version: null, status: "succeeded" },
      ],
    }]);
  }));

Deno.test("local details read active work on demand and leave history and export untouched", () =>
  withRecovery(async (recovery) => {
    let reads = 0;
    const record = {
      selectedVersion: "v1",
      selectedHealth: "verified",
      pending: { op: "update", phase: "OLD_STOPPED", txId: privateData },
      attempt: {
        recoveryEpoch: privateData,
        attemptedDigests: [privateData],
        rejectedDigests: [privateData],
      },
      lastOutcome: { status: "succeeded", request: { op: "enable" } },
    };
    recovery.start(findbar, () =>
      Promise.resolve({
        recoveryStatus: "active",
        diagnostics: record,
        get runningScopeDiagnosticsForTests() {
          reads++;
          return { resources: 128, privateData };
        },
      }));
    recovery.start(back, () =>
      Promise.resolve({
        recoveryStatus: "disabled",
        diagnostics: {
          selectedVersion: "v2",
          selectedHealth: "unverified",
          lastOutcome: { status: "succeeded", request: { op: "disable" } },
        },
        runningScopeDiagnosticsForTests: { resources: 0 },
      }));
    await Promise.resolve();
    const snapshot = recovery.diagnostics();
    const history = recovery.localHistory();
    assertEquals(reads, 0);
    const details = recovery.localDetails();
    assertEquals(reads, 1);
    assertEquals(details, [{
      id: findbar,
      selectedHealth: "verified",
      operation: "update",
      attempts: 1,
      preflightRejections: 1,
      resources: 128,
    }, {
      id: back,
      selectedHealth: "unverified",
      operation: null,
      attempts: null,
      preflightRejections: null,
      resources: 0,
    }]);
    assertEquals(recovery.localHistory(), history);
    assertEquals(recovery.diagnostics(), snapshot);
    assertEquals(reads, 1);
    record.attempt.attemptedDigests.length = 0;
    record.attempt.rejectedDigests.length = 0;
    assertEquals(recovery.localDetails()[0], {
      ...details[0],
      attempts: 0,
      preflightRejections: 0,
    });
    assertEquals(details[0].attempts, 1);
  }));

Deno.test("local details distinguish pending publication from completed work and tolerate failed getters", () =>
  withRecovery(async (recovery) => {
    const lastOutcome = {
      status: "committed_pending_publish",
      request: { op: "startup_recovery", target: privateData },
    };
    recovery.start(findbar, () =>
      Promise.resolve({
        diagnostics: {
          selectedVersion: null,
          selectedHealth: "unverified",
          lastOutcome,
        },
        get runningScopeDiagnosticsForTests(): never {
          throw new Error(privateData);
        },
      }));
    recovery.start(back, () =>
      Promise.resolve({
        get diagnostics(): never {
          throw new Error(privateData);
        },
        runningScopeDiagnosticsForTests: { resources: 3 },
      }));
    await Promise.resolve();
    const blank = {
      selectedHealth: null,
      operation: null,
      attempts: null,
      preflightRejections: null,
      resources: null,
    };
    assertEquals(recovery.localDetails(), [
      { ...blank, id: findbar, operation: "startup_recovery" },
      { ...blank, id: back, resources: 3 },
    ]);
    lastOutcome.status = "failed_quarantined";
    assertEquals(recovery.localDetails()[0], { ...blank, id: findbar });
  }));

Deno.test("local details drop unknown hosts, arbitrary values and invalid counts", () =>
  withRecovery(async (recovery) => {
    recovery.start(privateData, () => Promise.resolve({ diagnostics: {} }));
    recovery.start("hub-panel-menu", () => "manual");
    const attempt = {
      attemptedDigests: [privateData, privateData],
      rejectedDigests: [privateData],
    };
    let resources: unknown;
    recovery.start(findbar, () =>
      Promise.resolve({
        diagnostics: {
          selectedVersion: "v1",
          selectedHealth: privateData,
          pending: { op: privateData, phase: "PREPARED" },
          attempt,
          toJSON: () => privateData,
        },
        get runningScopeDiagnosticsForTests() {
          return { resources };
        },
      }));
    await Promise.resolve();
    const empty = [{
      id: findbar,
      selectedHealth: null,
      operation: null,
      attempts: null,
      preflightRejections: null,
      resources: null,
    }];
    for (
      resources of [undefined, privateData, "1", -1, 1.5, NaN, Infinity, 129]
    ) {
      assertEquals(recovery.localDetails(), empty);
    }
    Object.assign(attempt, { attemptedDigests: { length: 1 } });
    assertEquals(recovery.localDetails(), empty);
  }));

Deno.test("only active trials expose current generation timings in local details", async () => {
  for (
    const [build, mode, allowed] of [
      ["test", "dev", true],
      ["dev", "test", true],
      ["production", "test", false],
      ["dev", "production", false],
    ] as const
  ) {
    await withRecovery(
      async (recovery) => {
        let reads = 0;
        let times: unknown = {
          start: 1,
          windows: 0,
          location: privateData,
          toJSON: () => privateData,
        };
        const host = {
          recoveryStatus: "active",
          diagnostics: { stateRevision: 1 },
          get activationDurationForTests() {
            reads++;
            if (times === null) throw new Error(privateData);
            return times;
          },
        };
        recovery.start(findbar, () => Promise.resolve(host));
        await Promise.resolve();
        const visible = () =>
          JSON.parse(JSON.stringify(recovery.localDetails()))[0]?.activationMs;
        assert(
          !JSON.stringify([recovery.diagnostics(), recovery.localHistory()])
            .includes("activationMs"),
        );
        assertEquals(reads, 0);
        const first = visible();
        if (!allowed) {
          assertEquals(reads, 0);
          assertEquals(first, undefined);
          return;
        }
        assertEquals(first, { start: 1, windows: 0 });
        times = { start: 8, windows: 12 };
        assertEquals(visible(), times);
        assertEquals(first, { start: 1, windows: 0 });
        host.recoveryStatus = "disabled";
        assertEquals(visible(), undefined);
        host.recoveryStatus = "active";
        for (
          const bad of [
            -1,
            1.1,
            NaN,
            Infinity,
            Number.MAX_SAFE_INTEGER + 1,
            "8",
            undefined,
            privateData,
          ]
        ) {
          for (
            times of [{ start: bad, windows: 0 }, { start: 0, windows: bad }]
          ) assertEquals(visible(), undefined);
        }
        times = null;
        assertEquals(visible(), undefined);
        assertEquals(recovery.localDetails()[0].id, findbar);
        assert(!JSON.stringify(recovery.localDetails()).includes(privateData));
      },
      undefined,
      { build, mode, now: () => 1 },
    );
  }
});

Deno.test("broker refusals are a bounded pair for the latest generation in expanded trial details only", async () => {
  const runtime = { build: "test", mode: "dev", now: () => 1 };
  let reads = 0;
  const latest = {
    rateLimited: 0,
    quotaExceeded: 2147483647,
    arguments: privateData,
    toJSON: () => privateData,
  };
  let counts: unknown = latest;
  const host = {
    recoveryStatus: "active",
    diagnostics: { stateRevision: 1 },
    activationDurationForTests: { start: 9, windows: 5 },
    get brokerRefusalsForTests() {
      reads++;
      if (counts === undefined) throw new Error(privateData);
      return counts;
    },
  };
  await withRecovery(
    async (recovery) => {
      recovery.start(findbar, () => Promise.resolve(host));
      recovery.start(privateData, () => Promise.resolve(host));
      await Promise.resolve();
      const report = recovery.diagnostics();
      const history = recovery.localHistory();
      assertEquals(reads, 0);
      const details = () => recovery.localDetails()[0];
      const first = details();
      assertEquals(reads, 1);
      assertEquals(first.brokerRefusals, {
        rateLimited: 0,
        quotaExceeded: 2147483647,
      });
      assert(!JSON.stringify(first).includes(privateData));
      latest.rateLimited = 3;
      latest.quotaExceeded = 0;
      assertEquals(details().brokerRefusals, {
        rateLimited: 3,
        quotaExceeded: 0,
      });
      assertEquals(first.brokerRefusals, {
        rateLimited: 0,
        quotaExceeded: 2147483647,
      });
      host.recoveryStatus = "disabled";
      assertEquals(details().brokerRefusals, {
        rateLimited: 3,
        quotaExceeded: 0,
      });
      host.recoveryStatus = "active";
      for (
        const bad of [
          undefined,
          -1,
          1.5,
          NaN,
          Infinity,
          2147483648,
          "1",
          privateData,
        ]
      ) {
        for (
          counts of [{ rateLimited: bad, quotaExceeded: 1 }, {
            rateLimited: 1,
            quotaExceeded: bad,
          }]
        ) {
          assert(!("brokerRefusals" in details()));
        }
      }
      for (
        counts of [
          null,
          undefined,
          { rateLimited: 0, quotaExceeded: 0 },
          Object.assign([], { rateLimited: 1, quotaExceeded: 2 }),
          {
            rateLimited: 1,
            get quotaExceeded(): never {
              throw new Error(privateData);
            },
          },
        ]
      ) {
        const row = details();
        assert(!("brokerRefusals" in row));
        assertEquals(row.activationMs, host.activationDurationForTests);
      }
      counts = latest;
      const before = reads;
      assertEquals(recovery.localHistory(), history);
      assertEquals(recovery.diagnostics(), report);
      runtime.mode = "production";
      assert(!("brokerRefusals" in details()));
      assertEquals(reads, before);
    },
    undefined,
    runtime,
  );
  await withRecovery(
    async (recovery) => {
      const before = reads;
      recovery.start(findbar, () => Promise.resolve(host));
      await Promise.resolve();
      assert(!("brokerRefusals" in recovery.localDetails()[0]));
      assertEquals(reads, before);
    },
    undefined,
    { ...runtime, build: "production", mode: "test" },
  );
});

Deno.test("scope and pending task counts are fresh, bounded and local to the expanded trial view", async () => {
  const runtime = { build: "test", mode: "dev", now: () => 1 };
  await withRecovery(
    async (recovery) => {
      let reads = 0;
      let scope: unknown = {
        resources: 0,
        childScopes: 128,
        pendingTasks: 0,
        tasks: 123456,
        windowId: privateData,
        toJSON: () => privateData,
      };
      const host = {
        recoveryStatus: "active",
        diagnostics: { stateRevision: 3 },
        get runningScopeDiagnosticsForTests() {
          reads++;
          return scope;
        },
      };
      recovery.start(findbar, () => Promise.resolve(host));
      recovery.start(privateData, () => Promise.resolve(host));
      await Promise.resolve();
      const report = recovery.diagnostics();
      const history = recovery.localHistory();
      assertEquals(reads, 0);
      const first = recovery.localDetails();
      assertEquals(reads, 1);
      const base = {
        id: findbar,
        selectedHealth: null,
        operation: null,
        attempts: null,
        preflightRejections: null,
        resources: 0,
        durationMs: { opening: 0 },
      };
      assertEquals(first, [{ ...base, childScopes: 128, pendingTasks: 0 }]);
      scope = { resources: 0, childScopes: 0, pendingTasks: 128 };
      assertEquals(recovery.localDetails(), [
        { ...base, childScopes: 0, pendingTasks: 128 },
      ]);
      assertEquals(first[0].childScopes, 128);
      assertEquals(first[0].pendingTasks, 0);
      for (
        const value of [
          undefined,
          privateData,
          "1",
          -1,
          0.5,
          NaN,
          Infinity,
          129,
        ]
      ) {
        scope = { resources: 0, childScopes: value, pendingTasks: value };
        assertEquals(recovery.localDetails(), [
          { ...base, childScopes: null, pendingTasks: null },
        ]);
      }
      scope = {
        resources: 0,
        get childScopes(): never {
          throw new Error(privateData);
        },
        pendingTasks: 2,
      };
      assertEquals(recovery.localDetails(), [
        { ...base, childScopes: null, pendingTasks: 2 },
      ]);
      scope = undefined;
      assertEquals(recovery.localDetails(), [
        { ...base, resources: null, childScopes: null, pendingTasks: null },
      ]);
      const before = reads;
      assertEquals(recovery.localHistory(), history);
      assertEquals(recovery.diagnostics(), report);
      assertEquals(reads, before);
      runtime.mode = "production";
      scope = { resources: 0, childScopes: 3, pendingTasks: 3 };
      assertEquals(recovery.localDetails(), [base]);
    },
    undefined,
    runtime,
  );
});

Deno.test("Core measures managed opening and disable separately without adding history or export fields", async () => {
  let time = 23145678;
  await withRecovery(
    async (recovery) => {
      const host = {
        recoveryStatus: "active",
        diagnostics: { stateRevision: 0 },
        disable: () => Promise.resolve({ status: "succeeded" }),
      };
      recovery.start(findbar, () => Promise.resolve(host));
      assertEquals(recovery.localDetails(), []);
      time += 12.6;
      await Promise.resolve();
      const first = recovery.localDetails();
      assertEquals(first[0].durationMs, { opening: 13 });
      const exportBefore = recovery.diagnostics();
      const stop = recovery.disable(findbar);
      time += 0.3;
      await stop;
      assertEquals(recovery.localDetails()[0].durationMs, {
        opening: 13,
        disable: 0,
      });
      assertEquals(first[0].durationMs, { opening: 13 });
      assertEquals(recovery.diagnostics(), exportBefore);
      assertEquals(recovery.localHistory(), []);
      assert(!JSON.stringify(recovery.diagnostics()).includes("duration"));
    },
    undefined,
    { build: "test", now: () => time },
  );
});

Deno.test("failed disable retains just durations for Core work after giving up the host", async () => {
  const times = [100, 102, 200, 205, 210, 218];
  await withRecovery(
    async (recovery) => {
      recovery.start(back, () =>
        Promise.resolve({
          recoveryStatus: "active",
          diagnostics: { stateRevision: 1 },
          disable: () => Promise.reject(new Error(privateData)),
          shutdown: () => Promise.resolve({ errors: [], timedOut: false }),
        }));
      await Promise.resolve();
      await assertRejects(() => recovery.disable(back), Error, "not confirmed");
      assertEquals(recovery.localDetails(), [
        { id: back, durationMs: { opening: 2, disable: 5, shutdown: 8 } },
      ]);
      assertEquals(recovery.localHistory(), []);
      assertEquals(times, []);
    },
    undefined,
    { build: "dev", now: () => times.shift()! },
  );
});

for (const phase of ["storage_failed", "failed_quarantined"]) {
  Deno.test(`Core keeps the known disable result ${phase} after releasing the host`, () =>
    withRecovery(async (recovery) => {
      const done = Promise.withResolvers<void>();
      const result = {
        status: phase,
        selectedVersion: "v2",
        txId: privateData,
        request: { op: "disable", target: privateData },
      };
      let reads = 0;
      recovery.start(findbar, () =>
        Promise.resolve({
          recoveryStatus: "active",
          get diagnostics() {
            reads++;
            return {
              stateRevision: 17,
              selectedVersion: "v2",
              lastOutcome: { status: "succeeded" },
            };
          },
          disable: async () => {
            await done.promise;
            return result;
          },
          shutdown: () => Promise.resolve({ errors: [], timedOut: false }),
        }));
      await Promise.resolve();
      const row = () => recovery.diagnostics().features[0];
      const stop = recovery.disable(findbar);
      assertEquals(row(), {
        id: findbar,
        status: "stopping",
        version: null,
        phase: null,
        reason: null,
      });
      done.resolve();
      await assertRejects(() => stop, Error, "not confirmed");
      result.status = "succeeded";
      result.selectedVersion = privateData;
      assertEquals(row(), {
        id: findbar,
        status: phase === "failed_quarantined" ? "quarantined" : "stopped",
        version: "v2",
        phase,
        reason: "disable_unconfirmed",
      });
      assertEquals(reads, 1, "no second journal read during shutdown");
      assertEquals(recovery.localHistory(), []);
      assert(!JSON.stringify(recovery.diagnostics()).includes(privateData));
    }));
}

for (const phase of ["failed_quarantined", "storage_failed"]) {
  Deno.test(`Core retains only disable-specific causes after ${phase}`, () =>
    withRecovery(async (recovery) => {
      const causes = [
        ["disable-cleanup-failure", "cleanup"],
        ["disable-hub-discovery-failure", "publication"],
        ["disable-hub-publication-failure", "publication"],
        ["disable-cleanup-failure:" + privateData, "disable_unconfirmed"],
        ["old-cleanup-failure", "disable_unconfirmed"],
        ["unreadable", "disable_unconfirmed"],
      ];
      const ids = [
        "hub-panel-menu",
        findbar,
        "multirow-newtab-placement",
        "forward-button-visibility",
        back,
        "tab-strip-wheel-guard",
      ];
      let shutdowns = 0;
      for (const [i, id] of ids.entries()) {
        let retired = false;
        recovery.start(id, () =>
          Promise.resolve({
            recoveryStatus: "active",
            diagnostics: { stateRevision: 5 },
            disable: () =>
              Promise.resolve({
                status: phase,
                selectedVersion: i === 0 ? "hub-menu-v1" : "v2",
              }),
            get recoveryQuarantineReason() {
              if (retired || causes[i][0] === "unreadable") {
                throw new Error(privateData);
              }
              return causes[i][0];
            },
            shutdown() {
              shutdowns++;
              retired = true;
              return Promise.resolve({
                timedOut: false,
                errors: [privateData],
              });
            },
          }));
        await Promise.resolve();
        await assertRejects(() => recovery.disable(id), Error, "not confirmed");
      }
      assertEquals(shutdowns, ids.length);
      assertEquals(
        recovery.diagnostics().features,
        ids.map((id, i) => ({
          id,
          status: "quarantined",
          version: i === 0 ? "hub-menu-v1" : "v2",
          phase,
          reason: causes[i][1],
        })),
      );
      assertEquals(recovery.localHistory(), []);
      assert(!JSON.stringify(recovery.localDetails()).includes(privateData));
    }));
}

Deno.test("a failed shutdown cannot propagate host exceptions or clear a disable failure", () =>
  withRecovery(async (recovery) => {
    for (const [i, id] of [findbar, back].entries()) {
      recovery.start(id, () =>
        Promise.resolve({
          recoveryStatus: "active",
          diagnostics: { stateRevision: 5 },
          disable: () =>
            Promise.resolve({
              status: "storage_failed",
              selectedVersion: "v1",
            }),
          shutdown() {
            if (i === 0) throw new Error(privateData);
            return Promise.reject(new Error(privateData));
          },
        }));
      await Promise.resolve();
      const error = await assertRejects(() => recovery.disable(id), Error);
      assertEquals(error.message, "Feature disable not confirmed");
      assertEquals(recovery.diagnostics().features[i], {
        id,
        status: "quarantined",
        phase: "storage_failed",
        version: "v1",
        reason: "disable_unconfirmed",
      });
    }
  }));

Deno.test("unknown disable outcomes and unreadable versions cannot contaminate the report", () =>
  withRecovery(async (recovery) => {
    const failures = [
      { status: "storage_failed", selectedVersion: privateData },
      {
        status: "failed_quarantined",
        get selectedVersion(): never {
          throw new Error(privateData);
        },
      },
      { status: privateData, selectedVersion: "v1" },
      { status: "pending", selectedVersion: "v1" },
    ];
    const ids = [
      findbar,
      "multirow-newtab-placement",
      "forward-button-visibility",
      back,
    ];
    ids.forEach((id, i) =>
      recovery.start(id, () =>
        Promise.resolve({
          recoveryStatus: "active",
          diagnostics: { stateRevision: 0 },
          disable: () => Promise.resolve(failures[i]),
          shutdown: () => Promise.resolve({ errors: [], timedOut: false }),
        }))
    );
    await Promise.resolve();
    for (const id of ids) {
      await assertRejects(() => recovery.disable(id), Error, "not confirmed");
    }
    assertEquals(
      recovery.diagnostics().features,
      ids.map((id, i) => ({
        id,
        status: i === 1 ? "quarantined" : "stopped",
        reason: "disable_unconfirmed",
        phase: i < 2 ? failures[i].status : null,
        version: null,
      })),
    );
    assertEquals(recovery.localHistory(), []);
    assert(!JSON.stringify(recovery.diagnostics()).includes(privateData));
  }));

Deno.test("disabled timing gates and bad clocks cannot block opening or stopping", async () => {
  for (
    const [build, mode] of [["production", "dev"], ["dev", "production"], [
      "test",
      "test",
    ]]
  ) {
    const ticks = [100, 99, NaN, Infinity];
    let reads = 0;
    await withRecovery(
      async (recovery) => {
        const host = {
          recoveryStatus: "active",
          diagnostics: { stateRevision: 0 },
          disable: () => Promise.resolve({ status: "succeeded" }),
        };
        recovery.start(privateData, () => Promise.resolve(host));
        assertEquals(reads, 0);
        for (const id of [findbar, back]) {
          recovery.start(id, () => Promise.resolve(host));
          await Promise.resolve();
          await recovery.disable(id);
        }
        const details = recovery.localDetails();
        assertEquals(details.length, 2);
        assert(!JSON.stringify(details).includes("duration"));
        assert(!JSON.stringify(details).includes(privateData));
        if (build === "production" || mode === "production") {
          assertEquals(reads, 0);
        } else assert(reads > 4);
      },
      undefined,
      {
        build,
        mode,
        now: () => {
          reads++;
          if (!ticks.length) throw new Error(privateData);
          return ticks.shift()!;
        },
      },
    );
  }
});

Deno.test("a restored host exposes its last activation category only in local details", () =>
  withRecovery(async (recovery) => {
    let cause = "process-reply";
    let reads = 0;
    recovery.start(findbar, () =>
      Promise.resolve({
        recoveryStatus: "active",
        diagnostics: {
          selectedVersion: "v1",
          lastOutcome: { status: "failed_restored", request: { op: "update" } },
        },
        get lastActivationFailureForTests() {
          reads++;
          if (cause === "unreadable") throw new Error(privateData);
          return cause;
        },
      }));
    await Promise.resolve();
    const snapshot = recovery.diagnostics();
    const history = recovery.localHistory();
    assertEquals(reads, 0);
    for (
      cause of [
        "lifecycle-deadline",
        "process-limit",
        "resource-limit",
        "process-allocation",
        "process-identity",
        "process-reply",
        "registration",
        "window-attachment",
        "cleanup",
        "other",
      ]
    ) {
      assertEquals(recovery.localDetails()[0].activationFailure, cause);
    }
    for (
      cause of [
        "process-reply:" + privateData,
        "resource-limit:" + privateData,
        "unreadable",
        "constructor",
      ]
    ) {
      const details = recovery.localDetails();
      assertEquals(details.length, 1);
      assertEquals(details[0].activationFailure, undefined);
      assert(!JSON.stringify(details).includes(privateData));
    }
    assertEquals(recovery.diagnostics(), snapshot);
    assertEquals(recovery.localHistory(), history);
  }));

Deno.test("signed update deferrals stay local to live generations and never change Core actions", () =>
  withRecovery(
    (recovery) => {
      // A signed test host is separate from the built-in startup entries.
      const menu = "hub-panel-menu";
      recovery.start(menu, () => "manual");
      recovery.start(findbar, () => null);
      const state = () => [
        recovery.snapshot(),
        recovery.diagnostics(),
        recovery.localHistory(),
        recovery.localDetails(),
      ];
      const before = state();
      const first = new AbortController();
      const peer = new AbortController();
      const other = new AbortController();
      assertEquals(recovery.deferredWindowUpdates(), []);
      for (const id of [privateData, findbar + privateData, "constructor"]) {
        recovery.noteWindowCleanupDeferral(id, first.signal);
      }
      assertEquals(recovery.deferredWindowUpdates(), []);
      recovery.noteWindowCleanupDeferral(findbar, first.signal);
      recovery.noteWindowCleanupDeferral(findbar, first.signal);
      recovery.noteWindowCleanupDeferral(findbar, peer.signal);
      recovery.noteWindowCleanupDeferral(menu, other.signal);
      const notices = recovery.deferredWindowUpdates();
      assertEquals(notices, [menu, findbar]);
      notices.length = 0;
      assertEquals(state(), before);
      first.abort(privateData);
      assertEquals(recovery.deferredWindowUpdates(), [menu, findbar]);
      other.abort(privateData);
      recovery.noteWindowCleanupDeferral(menu, other.signal);
      assertEquals(recovery.deferredWindowUpdates(), [findbar]);
      peer.abort(privateData);
      assertEquals(recovery.deferredWindowUpdates(), []);
      assertEquals(state(), before);
    },
    undefined,
    { build: "test", now: () => 0 },
  ));

Deno.test("update notices require a live dev/test runtime and unblocked Core", async () => {
  for (
    const [build, mode, safe] of [
      ["production", "dev", false],
      ["dev", "production", false],
      ["test", "test", true],
      ["dev", "dev", false],
    ] as const
  ) {
    const timing = { build, mode: String(mode), now: () => 0 };
    const appinfo = {
      inSafeMode: safe,
      platformVersion: "160.0.1",
      appBuildID: "20261112140843",
    };
    await withRecovery(
      (recovery) => {
        const owner = new AbortController();
        recovery.noteWindowCleanupDeferral(back, owner.signal);
        const expected = build === "dev" && mode === "dev" && !safe
          ? [back]
          : [];
        assertEquals(recovery.deferredWindowUpdates(), expected);
        timing.mode = "production";
        assertEquals(recovery.deferredWindowUpdates(), []);
        timing.mode = "test";
        assertEquals(recovery.deferredWindowUpdates(), expected);
        owner.abort();
        assertEquals(recovery.deferredWindowUpdates(), []);
      },
      appinfo,
      timing,
    );
  }
});

for (const operation of ["update", "enable"] as const) {
  Deno.test(`an unconfirmed Findbar ${operation} retires the host even before publication`, () =>
    withRecovery(
      async (recovery) => {
        const result = Promise.withResolvers<{ status: string }>();
        const active = operation === "update";
        const calls: unknown[][] = [];
        let permitted: (() => boolean) | undefined;
        let shutdowns = 0;
        const host = {
          recoveryStatus: active ? "active" : "disabled",
          diagnostics: { stateRevision: 73, selectedVersion: "v1" },
          windowPolicyUpdate: () => ({ revision: 73, current: () => true }),
          windowPolicyEnable: () => ({ revision: 73, current: () => true }),
          [operation](...args: unknown[]) {
            // The in-memory preflight guard is separate from the exact
            // transaction arguments. A stalled writer must lose it too.
            const current = args.pop();
            assert(typeof current === "function" && permitted === undefined);
            permitted = current as () => boolean;
            calls.push(args);
            return result.promise;
          },
          shutdown() {
            shutdowns++;
            return Promise.resolve({ errors: [], timedOut: false });
          },
        };
        recovery.start(findbar, () => Promise.resolve(host));
        await Promise.resolve();
        const proposal = () => recovery[operation + "Action"]({}, findbar);
        const first = proposal();
        const second = proposal();
        assert(first && second);
        const original = { setTimeout, clearTimeout };
        const timers = new Map<number, () => void>();
        try {
          Object.assign(globalThis, {
            setTimeout(fn: () => void, ms: number) {
              timers.set(ms, fn);
              return ms;
            },
            clearTimeout(id: number) {
              timers.delete(id);
            },
          });
          const awaiting = assertRejects(first, Error, "not confirmed");
          await assertRejects(second);
          assertEquals(proposal(), undefined);
          assertEquals(calls, [active ? ["tx", 73, "v2"] : ["tx", 73]]);
          assert(permitted && permitted());
          assertEquals([...timers.keys()], [30000]);
          timers.get(30000)!();
          await awaiting;
          assertEquals(permitted(), false);
          assertEquals(timers.size, 0);
          result.resolve({ status: "succeeded" });
          await result.promise;
          assertEquals(permitted(), false);
          assertEquals(shutdowns, 1);
          assertEquals(proposal(), undefined);
          assertEquals(recovery.diagnostics().features, [{
            id: findbar,
            status: "quarantined",
            reason: operation + "_unconfirmed",
            version: null,
            phase: null,
          }]);
          assertEquals(recovery.localDetails()[0].durationMs, {
            opening: 0,
            [operation]: 0,
            shutdown: 0,
          });
        } finally {
          Object.assign(globalThis, original);
          result.resolve({ status: "storage_failed" });
        }
      },
      undefined,
      { build: "test", now: () => 0 },
    ));
}

Deno.test("signed preparation reports only the latest local outcome per eligible host", async () => {
  let now = 11;
  await withRecovery(
    (recovery) => {
      const before = JSON.stringify([
        recovery.diagnostics(),
        recovery.localHistory(),
        recovery.localDetails(),
      ]);
      const grant = new AbortController(),
        first = new AbortController(),
        other = new AbortController();
      const begin = (id: string, op: string, lifetime = first) =>
        recovery.beginSignedPreparation(id, op, grant.signal, lifetime.signal);
      assertEquals(recovery.localPreparations(), []);
      for (const op of ["acquire", "stage"]) {
        for (
          const result of [
            "capacity",
            "cacheLimit",
            "cacheIO",
            "unavailable",
            "rejected",
            "failed",
            "prepared",
          ]
        ) {
          const finish = begin(findbar, op);
          now += 5.8;
          finish(result);
          finish("unavailable");
          const row = { id: findbar, operation: op, result, elapsedMs: 6 };
          const rows = recovery.localPreparations();
          assertEquals(rows, [row]);
          rows[0].result = privateData;
          assertEquals(recovery.localPreparations(), [row]);
          assertEquals(
            JSON.stringify([
              recovery.diagnostics(),
              recovery.localHistory(),
              recovery.localDetails(),
            ]),
            before,
          );
        }
      }
      const valid = recovery.localPreparations();
      begin(privateData, "stage")?.("prepared");
      begin(back, privateData)?.("rejected");
      begin(back, "stage")?.(privateData);
      begin(back, "stage")?.({
        toString() {
          throw new Error(privateData);
        },
      });
      assertEquals(recovery.localPreparations(), valid);
      const delayed = begin(findbar, "acquire");
      begin(findbar, "stage", other)("capacity");
      begin(back, "acquire")("unavailable");
      assertEquals(recovery.localPreparations().length, 2);
      first.abort();
      delayed("prepared");
      assertEquals(recovery.localPreparations(), [
        { id: findbar, operation: "stage", result: "capacity", elapsedMs: 0 },
      ]);
      const revoked = begin(findbar, "stage", other);
      grant.abort();
      revoked("prepared");
      assertEquals(recovery.localPreparations(), []);
    },
    undefined,
    { build: "test", now: () => now },
  );
});

Deno.test("signed preparation needs a live trial and tolerates a failed or backwards clock", async () => {
  for (
    const [build, mode, safe] of [
      ["production", "test", false],
      ["dev", "production", false],
      ["test", "test", true],
      ["dev", "dev", false],
    ] as const
  ) {
    let now = 101;
    const timing = {
      build,
      mode: String(mode),
      now: () => {
        if (now === 0) throw new Error(privateData);
        return now;
      },
    };
    const appinfo = {
      inSafeMode: safe,
      platformVersion: "160.0.1",
      appBuildID: "20261112140843",
    };
    await withRecovery(
      (recovery) => {
        const grant = new AbortController(), owner = new AbortController();
        const start = () =>
          recovery.beginSignedPreparation(
            back,
            "acquire",
            grant.signal,
            owner.signal,
          );
        for (const end of [0, 50, NaN, Infinity, Number.MAX_VALUE]) {
          now = 101;
          const done = start();
          now = end;
          done?.("rejected");
          assertEquals(
            recovery.localPreparations(),
            build === "dev" && mode === "dev" && !safe
              ? [{
                id: back,
                operation: "acquire",
                result: "rejected",
                elapsedMs: null,
              }]
              : [],
          );
        }
        timing.mode = "production";
        assertEquals(recovery.localPreparations(), []);
      },
      appinfo,
      timing,
    );
  }
});

Deno.test("only expanded signed preparation details show bounded fetch, check and cache durations", async () => {
  let now = 101;
  await withRecovery(
    (recovery) => {
      const grant = new AbortController(), life = new AbortController();
      const begin = (op: string) =>
        recovery.beginSignedPreparation(findbar, op, grant.signal, life.signal);
      const finish = begin("acquire");
      now += 4;
      finish.mark("fetch");
      now += 5.25;
      finish.mark();
      now += 1;
      finish.mark("verify");
      now += 8.5;
      finish.mark("fetch");
      now += 10.25;
      finish.mark("verify");
      now += 0.25;
      finish.mark("cache");
      now += 2.25;
      finish.mark();
      now += 1.5;
      assertEquals(recovery.localPreparations(true), []);
      finish("prepared");
      finish.mark("cache");
      now += 50;
      finish("failed");
      const expected = {
        id: findbar,
        operation: "acquire",
        result: "prepared",
        elapsedMs: 33,
      };
      const phases = { fetch: 16, verify: 9, cache: 2 };
      const details = recovery.localPreparations(true);
      assertEquals(details, [{ ...expected, phaseMs: phases }]);
      details[0].phaseMs.verify = privateData;
      assertEquals(recovery.localPreparations(true), [{
        ...expected,
        phaseMs: phases,
      }]);
      assertEquals(recovery.localPreparations(), [expected]);
      assert(
        !JSON.stringify([
          recovery.diagnostics(),
          recovery.localHistory(),
          recovery.localDetails(),
        ]).includes("phaseMs"),
      );
      const failed = begin("stage");
      failed.mark("verify");
      now += 2;
      failed("rejected");
      assertEquals(recovery.localPreparations(true), [{
        id: findbar,
        operation: "stage",
        result: "rejected",
        elapsedMs: 2,
        phaseMs: { verify: 2 },
      }]);
      const aborted = begin("stage");
      aborted.mark("cache");
      life.abort();
      aborted.mark();
      aborted("prepared");
      assertEquals(recovery.localPreparations(true), []);
    },
    undefined,
    { build: "test", now: () => now },
  );
});

Deno.test("bad signed phase clocks and unknown measurements cannot corrupt the summary", async () => {
  let now = 110;
  await withRecovery(
    (recovery) => {
      const grant = new AbortController(), life = new AbortController();
      for (
        const invalid of [
          "backwards",
          "failed-clock",
          "bad-phase",
          "foreign-phase",
          "unsafe",
          "nan",
        ]
      ) {
        now = 110;
        const end = recovery.beginSignedPreparation(
          back,
          "stage",
          grant.signal,
          life.signal,
        );
        now = 115;
        end.mark("verify");
        now = invalid === "backwards"
          ? 109
          : invalid === "unsafe"
          ? Number.MAX_VALUE
          : invalid === "nan"
          ? NaN
          : invalid === "failed-clock"
          ? 0
          : 117;
        if (invalid === "bad-phase") end.mark(privateData);
        else if (invalid === "foreign-phase") end.mark("fetch");
        else end.mark();
        now = 120;
        end("prepared");
        assertEquals(recovery.localPreparations(true), [{
          id: back,
          operation: "stage",
          result: "prepared",
          elapsedMs: 10,
        }]);
      }
    },
    undefined,
    {
      build: "dev",
      now: () => {
        if (!now) throw new Error(privateData);
        return now;
      },
    },
  );
});

Deno.test("UV-20 only an expanded trial report pairs a lifecycle deadline with a known step", async () => {
  for (
    const [build, mode, allowed] of [
      ["test", "test", true],
      ["dev", "dev", true],
      ["production", "test", false],
      ["test", "production", false],
    ] as const
  ) {
    let failure = "lifecycle-deadline";
    let step = "process-reply";
    let reads = 0;
    await withRecovery(
      async (recovery) => {
        recovery.start(findbar, () =>
          Promise.resolve({
            recoveryStatus: "active",
            diagnostics: {
              selectedVersion: "v1",
              lastOutcome: {
                status: "failed_restored",
                request: { op: "update" },
              },
            },
            get lastActivationFailureForTests() {
              return failure;
            },
            get lastActivationDeadlineStepForTests() {
              reads++;
              if (step === "unavailable") throw new Error(privateData);
              return step;
            },
          }));
        await Promise.resolve();
        const preview = JSON.stringify(recovery.diagnostics());
        const receipts = JSON.stringify(recovery.localHistory());
        assertEquals(reads, 0);
        for (
          step of [
            "process-allocation",
            "process-identity",
            "process-reply",
            "registration",
            "window-attachment",
          ]
        ) {
          const row = recovery.localDetails()[0];
          assertEquals(row.activationFailure, failure);
          assertEquals(row.activationDeadlineStep, allowed ? step : undefined);
        }
        for (
          step of [
            "lifecycle-deadline",
            "process-limit",
            "other",
            "cleanup",
            "constructor",
            "unavailable",
            "process-reply:" + privateData,
          ]
        ) {
          const row = recovery.localDetails()[0];
          assertEquals(row.activationFailure, failure);
          assertEquals(row.activationDeadlineStep, undefined);
          assert(!JSON.stringify(row).includes(privateData));
        }
        if (!allowed) assertEquals(reads, 0);
        const prior = reads;
        step = "process-reply";
        for (
          failure of [
            "other",
            "cleanup",
            "registration",
            "lifecycle-deadline:" + privateData,
          ]
        ) {
          const row = recovery.localDetails()[0];
          assertEquals(row.activationDeadlineStep, undefined);
          assert(!JSON.stringify(row).includes(privateData));
        }
        assertEquals(reads, prior);
        assertEquals(JSON.stringify(recovery.diagnostics()), preview);
        assertEquals(JSON.stringify(recovery.localHistory()), receipts);
        assert(!preview.includes("activationDeadlineStep"));
      },
      undefined,
      { build, mode, now: () => 1 },
    );
  }
});

Deno.test("active execution identities are bounded, local, and never read for export", async () => {
  const runtime = { build: "test", mode: "test", now: () => 1 };
  const valid = {
    epoch: "{" + crypto.randomUUID() + "}",
    generation: 3,
    digest: "f".repeat(64),
    version: "v1",
  };
  let row: unknown = { ...valid, ignored: privateData };
  let reads = 0;
  const host = {
    recoveryStatus: "active",
    recoveryGeneration: 3,
    diagnostics: { stateRevision: 1, selectedVersion: "v1" },
    get localExecution() {
      reads++;
      if (!row) throw Error(privateData);
      return row;
    },
  };
  await withRecovery(
    async (recovery) => {
      recovery.start(findbar, () => Promise.resolve(host));
      await Promise.resolve();
      const exported = () =>
        JSON.stringify([
          recovery.diagnostics(),
          recovery.localDetails(),
          recovery.localHistory(),
        ]);
      const before = exported();
      assertEquals(reads, 0);
      assertEquals(recovery.localExecutions(), [{ id: findbar, ...valid }]);
      assertEquals(exported(), before);
      assert(!before.includes(valid.epoch) && !before.includes(valid.digest));
      assertEquals(reads, 1);
      for (
        const change of [
          { epoch: privateData },
          { digest: privateData },
          { version: privateData },
          { generation: 0 },
          { generation: 4 },
          { generation: NaN },
          { digest: valid.digest + "0" },
        ]
      ) {
        row = { ...valid, ...change };
        assertEquals(recovery.localExecutions(), []);
      }
      row = null;
      assertEquals(recovery.localExecutions(), []);
      row = valid;
      const count = reads;
      host.recoveryStatus = "stopping";
      assertEquals(recovery.localExecutions(), []);
      host.recoveryStatus = "active";
      runtime.mode = "production";
      assertEquals(recovery.localExecutions(), []);
      assertEquals(reads, count);
    },
    undefined,
    runtime,
  );
});
