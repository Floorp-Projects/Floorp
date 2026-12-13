// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals } from "@std/assert";

const privateData = "https://private.invalid/?form=secret /home/name/profile";
const findbar = "findbar-placement";
const back = "back-button-visibility";
const moduleURL = new URL(
  "../../browser-features/modules/modules/FeatureRecovery.sys.mts",
  import.meta.url,
);

async function withRecovery(
  test: (host: Awaited<ReturnType<typeof load>>) => Promise<void>,
  appinfo = { platformVersion: "160.0.1", appBuildID: "20261112140843" },
) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "Services");
  Object.defineProperty(globalThis, "Services", {
    configurable: true,
    value: { appinfo, prefs: { getBoolPref: () => false } },
  });
  async function load() {
    const loaded = await import(moduleURL.href + "?" + crypto.randomUUID());
    return loaded.featureRecovery;
  }
  try {
    await test(await load());
  } finally {
    if (previous) Object.defineProperty(globalThis, "Services", previous);
    else Reflect.deleteProperty(globalThis, "Services");
  }
}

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
