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
