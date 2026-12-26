// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertNotEquals } from "@std/assert";
import { signFeaturePackage } from "../../browser-features/modules/modules/feature-host/package/FeaturePackageVerifier.ts";
import {
  HOST_BUILD_ID,
  HOST_SCHEMA,
} from "../../browser-features/modules/modules/feature-host/FeatureHostBuild.ts";
import { HUB_PANEL_MENU_DEFINITION } from "../../browser-features/packages/hub-panel-menu/catalog.ts";
import type {
  FeaturePackageCache,
  FeaturePackagePolicy,
} from "../../browser-features/modules/modules/feature-host/package/types.ts";
import { SignedFeaturePackageProvider } from "../../browser-features/modules/modules/feature-host/SignedFeaturePackageProvider.ts";
import { starlightHubPanelMenuCapabilitiesAllowed } from "../../browser-features/modules/modules/feature-host/StarlightHubPanelMenuCapabilities.ts";

const STARTUP_MODULE =
  "../../browser-features/modules/modules/feature-host/StarlightSignedHubPanelMenuStartup.ts";
const FEATURE_ID = "hub-panel-menu";
const RUNTIME_BUILD_ID = "runtime-build";
const KEY_ID = "starlight-test-ephemeral";

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(
    /=+$/,
    "",
  );
}

async function signedFixture(options: {
  readonly sequence?: number;
  readonly source?: string;
  readonly version?: string;
  readonly keyPair?: CryptoKeyPair;
  readonly runtimeBuildId?: string;
} = {}) {
  const keyPair = options.keyPair ?? await crypto.subtle.generateKey(
    { name: "Ed25519" },
    true,
    ["sign", "verify"],
  ) as CryptoKeyPair;
  const publicKey = base64Url(
    new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey)),
  );
  const policy: FeaturePackagePolicy = {
    featureId: FEATURE_ID,
    hostSchema: HOST_SCHEMA,
    hostBuildId: HOST_BUILD_ID,
    runtimeBuildId: options.runtimeBuildId ?? RUNTIME_BUILD_ID,
    allowedCapabilities: ["app-menu"],
    minimumReleaseSequence: 1,
    trustedKeys: [{ keyId: KEY_ID, publicKey }],
  };
  const fixture = HUB_PANEL_MENU_DEFINITION.fixtures["hub-menu-v1"];
  const bytes = await signFeaturePackage(
    {
      featureId: FEATURE_ID,
      version: options.version ?? fixture.version,
      releaseSequence: options.sequence ?? 1,
      compatibility: {
        hostSchema: HOST_SCHEMA,
        hostBuildId: HOST_BUILD_ID,
        runtimeBuildIds: [options.runtimeBuildId ?? RUNTIME_BUILD_ID],
        capabilities: ["app-menu"],
      },
    },
    options.source ?? fixture.source,
    KEY_ID,
    keyPair.privateKey,
  );
  return { bytes, keyPair, policy, source: options.source ?? fixture.source };
}

interface MemoryJournal {
  readonly exists: boolean;
  readonly lifecycle: unknown;
  readonly packages: readonly {
    packageSha256: string;
    sourceSha256: string;
    version: string;
    releaseSequence: number;
  }[];
}

interface OutcomeShape {
  readonly status: string;
  readonly selectedVersion: string | null;
}

function outcome(status: string, selectedVersion: string | null): OutcomeShape {
  return { status, selectedVersion };
}

async function harness(options: {
  readonly journal?: MemoryJournal;
  readonly hostState?: Record<string, unknown>;
  readonly cacheError?: Error;
  readonly journalError?: Error;
  readonly failInstall?: boolean;
  readonly failEnable?: boolean;
} = {}) {
  const events: string[] = [];
  let storedBytes: Uint8Array | null = null;
  const cache: FeaturePackageCache = {
    async put(bytes) {
      events.push("cache.put");
      storedBytes = bytes.slice();
      const { verifySignedFeaturePackage } = await import(
        "../../browser-features/modules/modules/feature-host/package/FeaturePackageVerifier.ts"
      );
      return await verifySignedFeaturePackage(bytes, policy);
    },
    async read(hash, readPolicy) {
      events.push(`cache.read:${hash}`);
      if (!storedBytes) throw new Error("cache-missing");
      const { verifySignedFeaturePackage } = await import(
        "../../browser-features/modules/modules/feature-host/package/FeaturePackageVerifier.ts"
      );
      return await verifySignedFeaturePackage(storedBytes, readPolicy);
    },
    close() {
      events.push("cache.close");
      return Promise.resolve();
    },
  };
  let policy!: FeaturePackagePolicy;
  let hostInput: Record<string, unknown> | null = null;
  let journalCatalog: unknown = null;
  const host = {
    diagnostics: options.hostState ?? {
      desiredEnabled: false,
      selectedVersion: null,
      selectedDigest: null,
      selectedHealth: "unverified",
      selectedHealthBuild: null,
      rollbackVersion: null,
      rollbackDigest: null,
      rollbackHealthBuild: null,
      stateRevision: 0,
      pending: null,
      attempt: null,
      blockedReason: null,
      recentOutcomes: [],
      lastOutcome: null,
    },
    install(txId: string, expectedRevision: number, target: string) {
      events.push(`host.install:${txId}:${expectedRevision}:${target}`);
      if (options.failInstall) {
        return Promise.resolve(outcome("failed_restored", null));
      }
      const selected = target;
      host.diagnostics = {
        ...host.diagnostics,
        selectedVersion: selected,
        selectedDigest: selected,
        desiredEnabled: false,
        stateRevision: expectedRevision + 1,
        lastOutcome: {
          txId,
          request: { op: "install", target: selected },
          status: "succeeded",
          selectedVersion: selected,
        },
      };
      return Promise.resolve(outcome("succeeded", selected));
    },
    enable(txId: string, expectedRevision: number) {
      events.push(`host.enable:${txId}:${expectedRevision}`);
      if (options.failEnable) {
        return Promise.resolve(outcome(
          "failed_restored",
          host.diagnostics.selectedVersion as string | null,
        ));
      }
      host.diagnostics = {
        ...host.diagnostics,
        desiredEnabled: true,
        selectedHealth: "verified",
        stateRevision: expectedRevision + 1,
        lastOutcome: {
          txId,
          request: { op: "enable", target: null },
          status: "succeeded",
          selectedVersion: host.diagnostics.selectedVersion,
        },
      };
      return Promise.resolve(outcome(
        "succeeded",
        host.diagnostics.selectedVersion as string | null,
      ));
    },
    update(txId: string, expectedRevision: number, target: string) {
      events.push(`host.update:${txId}:${expectedRevision}:${target}`);
      host.diagnostics = {
        ...host.diagnostics,
        selectedVersion: target,
        selectedDigest: target,
        selectedHealth: host.diagnostics.desiredEnabled
          ? "verified"
          : "unverified",
        stateRevision: expectedRevision + 1,
        lastOutcome: {
          txId,
          request: { op: "update", target },
          status: "succeeded",
          selectedVersion: target,
        },
      };
      return Promise.resolve(outcome("succeeded", target));
    },
  };
  const fallback: string[] = [];
  const module = await import(STARTUP_MODULE) as {
    launchStarlightSignedHubPanelMenu(input: {
      decision: unknown;
      bundleBytes: Uint8Array;
      dependencies: {
        openCache(): Promise<FeaturePackageCache>;
        createJournalStore(catalog: unknown): unknown;
        openHost(input: Record<string, unknown>): Promise<typeof host>;
        activationAllowed(): boolean;
        fallback(reason: "verification-failed" | "recovery-unavailable"): void;
      };
    }): Promise<unknown>;
  };
  const launch = async (
    fixture: { bytes: Uint8Array; policy: FeaturePackagePolicy },
    extra: Record<string, unknown> = {},
  ) => {
    policy = fixture.policy;
    return await module.launchStarlightSignedHubPanelMenu({
      decision: Object.freeze({
        startupSelection: "legacy",
        developmentSelection: "legacy",
        signedBundle: { eligible: true, reason: null, policy: fixture.policy },
      }),
      bundleBytes: fixture.bytes,
      dependencies: {
        openCache() {
          events.push("openCache");
          if (options.cacheError) return Promise.reject(options.cacheError);
          return Promise.resolve(cache);
        },
        createJournalStore(catalog: unknown) {
          events.push("createJournalStore");
          journalCatalog = catalog;
          return {
            rootPath:
              "/profile/floorp-starlight-feature-host-v1/hub-panel-menu",
            rootExists: () => options.journal?.exists === true,
            read: () => {
              events.push("journal.read");
              if (options.journalError) throw options.journalError;
              if (options.journal) {
                for (const metadata of options.journal.packages) {
                  (catalog as { add(value: unknown): void }).add(metadata);
                }
              }
              return Promise.resolve(options.journal?.lifecycle ?? null);
            },
            createEmpty: () => {
              events.push("journal.createEmpty");
              return Promise.resolve();
            },
          };
        },
        async openHost(input: Record<string, unknown>) {
          events.push("openHost");
          hostInput = input;
          const initialize = input.initializeJournal as
            | ((check: () => void) => Promise<void>)
            | undefined;
          if (initialize) await initialize(() => {});
          return host;
        },
        activationAllowed: () => true,
        fallback(reason) {
          events.push(`fallback:${reason}`);
          fallback.push(reason);
        },
        ...extra,
      },
    });
  };
  return {
    events,
    fallback,
    host,
    hostInput: () => hostInput,
    cache: () => cache,
    catalog: () => journalCatalog,
    launch,
  };
}

Deno.test("starlight signed baseline uses preflight cache journal catalog and M0 install then enable with identical bytes", async () => {
  const fixture = await signedFixture();
  const context = await harness();
  const result = await context.launch(fixture) as {
    host(): unknown;
    packageSha256: string;
  } | null;

  assert(result !== null);
  const verified = await import(
    "../../browser-features/modules/modules/feature-host/package/FeaturePackageVerifier.ts"
  ).then(({ verifySignedFeaturePackage }) =>
    verifySignedFeaturePackage(fixture.bytes, fixture.policy)
  );
  assertEquals(result.packageSha256, verified.packageSha256);
  assertEquals(context.events, [
    "openCache",
    "createJournalStore",
    "cache.put",
    "openHost",
    "journal.createEmpty",
    `host.install:starlight-install:${verified.packageSha256}:0:${verified.packageSha256}`,
    `host.enable:starlight-enable:${verified.packageSha256}:1`,
  ]);
  const input = context.hostInput();
  assert(input !== null);
  assertEquals(input.featureId, FEATURE_ID);
  assertEquals(
    input.rootPath,
    "/profile/floorp-starlight-feature-host-v1/hub-panel-menu",
  );
  assertEquals(input.packageCache, context.cache());
  assertEquals(input.identityCatalog, context.catalog());
  const provider = new SignedFeaturePackageProvider(
    input.packageCache as FeaturePackageCache,
    fixture.policy,
    input.identityCatalog as ConstructorParameters<
      typeof SignedFeaturePackageProvider
    >[2],
    FEATURE_ID,
    { capabilitiesAllowed: starlightHubPanelMenuCapabilitiesAllowed },
  );
  const loaded = await provider.load(
    verified.packageSha256,
    verified.packageSha256,
  );
  assertEquals(loaded.source, fixture.source);
  assertEquals(context.fallback, []);
});

Deno.test("an interrupted install is resumed while a durable disable and healthy active state are preserved", async () => {
  const fixture = await signedFixture();
  const verified = await import(
    "../../browser-features/modules/modules/feature-host/package/FeaturePackageVerifier.ts"
  ).then(({ verifySignedFeaturePackage }) =>
    verifySignedFeaturePackage(fixture.bytes, fixture.policy)
  );
  const hash = verified.packageSha256;
  const base = {
    desiredEnabled: false,
    selectedVersion: hash,
    selectedDigest: hash,
    selectedHealth: "unverified",
    selectedHealthBuild: null,
    rollbackVersion: null,
    rollbackDigest: null,
    rollbackHealthBuild: null,
    stateRevision: 1,
    pending: null,
    attempt: null,
    blockedReason: null,
    recentOutcomes: [],
  };
  const interrupted = await harness({
    journal: { exists: true, lifecycle: {}, packages: [] },
    hostState: {
      ...base,
      lastOutcome: {
        txId: `starlight-install:${hash}`,
        request: { op: "install", target: hash },
        status: "succeeded",
        selectedVersion: hash,
      },
    },
  });
  await interrupted.launch(fixture);
  assertEquals(
    interrupted.events.filter((event) => event.startsWith("host.")),
    [
      `host.enable:starlight-enable:${hash}:1`,
    ],
  );

  const disabled = await harness({
    journal: { exists: true, lifecycle: {}, packages: [] },
    hostState: {
      ...base,
      desiredEnabled: false,
      lastOutcome: {
        txId: "user-disable",
        request: { op: "disable", target: null },
        status: "succeeded",
        selectedVersion: hash,
      },
    },
  });
  await disabled.launch(fixture);
  assertEquals(
    disabled.events.filter((event) => event.startsWith("host.")),
    [],
  );

  const healthy = await harness({
    journal: { exists: true, lifecycle: {}, packages: [] },
    hostState: {
      ...base,
      desiredEnabled: true,
      selectedHealth: "verified",
      lastOutcome: {
        txId: `starlight-enable:${hash}`,
        request: { op: "enable", target: null },
        status: "succeeded",
        selectedVersion: hash,
      },
    },
  });
  await healthy.launch(fixture);
  assertEquals(healthy.events.filter((event) => event.startsWith("host.")), []);
});

Deno.test("tampered untrusted or mismatched embedded bytes stop before storage and host startup", async () => {
  const fixture = await signedFixture();
  const tampered = fixture.bytes.slice();
  tampered[tampered.length - 1] ^= 1;
  for (const bytes of [tampered, new Uint8Array(0)]) {
    const context = await harness();
    const result = await context.launch({ ...fixture, bytes });
    assertEquals(result, null);
    assertEquals(context.events, ["fallback:verification-failed"]);
    assertEquals(context.hostInput(), null);
  }

  const other = await signedFixture();
  const untrusted = await signedFixture({ keyPair: other.keyPair });
  const context = await harness();
  const result = await context.launch({
    bytes: untrusted.bytes,
    policy: fixture.policy,
  });
  assertEquals(result, null);
  assertEquals(context.events, ["fallback:verification-failed"]);
  assertEquals(context.hostInput(), null);
});

Deno.test("journal and cache infrastructure failure leaves a safe recovery fallback without host commands", async () => {
  const fixture = await signedFixture();
  for (const failure of ["cache", "journal"] as const) {
    const context = await harness(
      failure === "cache"
        ? { cacheError: new Error("cache infrastructure") }
        : {
          journal: { exists: true, lifecycle: {}, packages: [] },
          journalError: new Error("corrupt journal"),
        },
    );
    const result = await context.launch(fixture);
    assertEquals(result, null);
    assertEquals(context.events.includes("openHost"), false);
    assertEquals(context.events.at(-1), "fallback:recovery-unavailable");
    assertEquals(
      context.events.filter((event) => event.startsWith("host.")),
      [],
    );
  }
});

Deno.test("the startup module does not treat caller supplied verification state as authority", async () => {
  const fixture = await signedFixture();
  const context = await harness();
  const result = await context.launch(fixture) as
    | { packageSha256: string }
    | null;
  assert(result !== null);
  const input = context.hostInput();
  assert(input !== null);
  assertNotEquals(input.activationAllowed, true);
  assertEquals(typeof input.activationAllowed, "function");
  assertEquals(Object.hasOwn(input, "source"), false);
  assertEquals(Object.hasOwn(input, "bytes"), false);
  assertEquals(Object.hasOwn(input, "policy"), false);
  assertEquals(Object.hasOwn(input, "packageProvider"), false);
});

Deno.test("install or enable failure and active quarantine select the recovery fallback", async () => {
  const fixture = await signedFixture();
  for (const failure of ["install", "enable"] as const) {
    const context = await harness({
      failInstall: failure === "install",
      failEnable: failure === "enable",
    });
    const result = await context.launch(fixture) as { host(): unknown } | null;
    assert(result !== null);
    assertEquals(typeof result.host, "function");
    assertEquals(
      context.events.includes("fallback:recovery-unavailable"),
      true,
    );
  }

  const context = await harness();
  const result = await context.launch(fixture) as
    | { packageSha256: string }
    | null;
  assert(result !== null);
  const input = context.hostInput() as {
    onActiveQuarantine?: () => void;
  } | null;
  assert(input !== null);
  assertEquals(typeof input.onActiveQuarantine, "function");
  input.onActiveQuarantine?.();
  assertEquals(context.events.at(-1), "fallback:recovery-unavailable");
});

Deno.test("a restart with persisted activation failure evidence keeps the recovery fallback", async () => {
  const fixture = await signedFixture();
  const verified = await import(
    "../../browser-features/modules/modules/feature-host/package/FeaturePackageVerifier.ts"
  ).then(({ verifySignedFeaturePackage }) =>
    verifySignedFeaturePackage(fixture.bytes, fixture.policy)
  );
  const hash = verified.packageSha256;
  const context = await harness({
    journal: { exists: true, lifecycle: {}, packages: [] },
    hostState: {
      desiredEnabled: false,
      selectedVersion: hash,
      selectedDigest: hash,
      selectedHealth: "unverified",
      selectedHealthBuild: null,
      rollbackVersion: null,
      rollbackDigest: null,
      rollbackHealthBuild: null,
      stateRevision: 2,
      pending: null,
      attempt: null,
      blockedReason: null,
      recentOutcomes: [],
      lastOutcome: {
        txId: `starlight-enable:${hash}`,
        request: { op: "enable", target: null },
        status: "failed_restored",
        selectedVersion: hash,
      },
    },
  });
  const result = await context.launch(fixture) as { host(): unknown } | null;
  assert(result !== null);
  assertEquals(typeof result.host, "function");
  assertEquals(context.events.includes("fallback:recovery-unavailable"), true);
  assertEquals(context.events.filter((event) => event.startsWith("host.")), []);
});

Deno.test("a newer embedded baseline updates through M0 while a lower sequence is never installed", async () => {
  const keyPair = await crypto.subtle.generateKey(
    { name: "Ed25519" },
    true,
    ["sign", "verify"],
  ) as CryptoKeyPair;
  const v1fixture = HUB_PANEL_MENU_DEFINITION.fixtures["hub-menu-v1"];
  const v2fixture = HUB_PANEL_MENU_DEFINITION.fixtures["hub-menu-v2"];
  const v1 = await signedFixture({
    keyPair,
    sequence: 1,
    version: v1fixture.version,
    source: v1fixture.source,
  });
  const v2 = await signedFixture({
    keyPair,
    sequence: 2,
    version: v2fixture.version,
    source: v2fixture.source,
  });
  const { verifySignedFeaturePackage } = await import(
    "../../browser-features/modules/modules/feature-host/package/FeaturePackageVerifier.ts"
  );
  const v1verified = await verifySignedFeaturePackage(v1.bytes, v1.policy);
  const v2verified = await verifySignedFeaturePackage(v2.bytes, v2.policy);
  const activeV1 = {
    desiredEnabled: true,
    selectedVersion: v1verified.packageSha256,
    selectedDigest: v1verified.packageSha256,
    selectedHealth: "verified",
    selectedHealthBuild: HOST_BUILD_ID,
    rollbackVersion: null,
    rollbackDigest: null,
    rollbackHealthBuild: null,
    stateRevision: 7,
    pending: null,
    attempt: null,
    blockedReason: null,
    recentOutcomes: [],
    lastOutcome: {
      txId: "previous-enable",
      request: { op: "enable", target: null },
      status: "succeeded",
      selectedVersion: v1verified.packageSha256,
    },
  };
  const upgrade = await harness({
    journal: {
      exists: true,
      lifecycle: {},
      packages: [{
        packageSha256: v1verified.packageSha256,
        sourceSha256: v1verified.manifest.sourceSha256,
        version: v1verified.manifest.version,
        releaseSequence: 1,
      }],
    },
    hostState: activeV1,
  });
  const upgraded = await upgrade.launch(v2) as { packageSha256: string } | null;
  assert(upgraded !== null);
  assertEquals(upgraded.packageSha256, v2verified.packageSha256);
  assertEquals(upgrade.events.filter((event) => event.startsWith("host.")), [
    `host.update:starlight-update:${v2verified.packageSha256}:7:${v2verified.packageSha256}`,
  ]);

  const downgrade = await harness({
    journal: {
      exists: true,
      lifecycle: {},
      packages: [{
        packageSha256: v2verified.packageSha256,
        sourceSha256: v2verified.manifest.sourceSha256,
        version: v2verified.manifest.version,
        releaseSequence: 2,
      }],
    },
    hostState: {
      ...activeV1,
      selectedVersion: v2verified.packageSha256,
      selectedDigest: v2verified.packageSha256,
      lastOutcome: {
        txId: "previous-update",
        request: { op: "update", target: v2verified.packageSha256 },
        status: "succeeded",
        selectedVersion: v2verified.packageSha256,
      },
    },
  });
  const retained = await downgrade.launch(v1) as
    | { packageSha256: string }
    | null;
  assert(retained !== null);
  assertEquals(
    downgrade.events.filter((event) => event.startsWith("host.")),
    [],
  );
});

Deno.test("production wiring keeps embedded trust empty and has no network distribution or test-host authority", async () => {
  const root = new URL("../../", import.meta.url).pathname;
  const [startupWiring, gateWiring, hostWiring] = await Promise.all([
    Deno.readTextFile(
      `${root}browser-features/modules/modules/feature-host/StarlightSignedHubPanelMenu.sys.mts`,
    ),
    Deno.readTextFile(
      `${root}browser-features/modules/modules/feature-host/FeatureHostRuntimeGate.sys.mts`,
    ),
    Deno.readTextFile(
      `${root}browser-features/modules/modules/feature-host/FeatureHost.sys.mts`,
    ),
  ]);
  assert(gateWiring.includes(
    "const STARLIGHT_TRUST_POLICIES: readonly FeaturePackagePolicy[] = Object.freeze(\n  [],\n);",
  ));
  assert(startupWiring.includes(
    'const STARLIGHT_HUB_PANEL_MENU_PACKAGE_BASE64 = "";',
  ));
  assert(startupWiring.includes("openStarlightProfileFeaturePackageCache"));
  assert(
    startupWiring.includes('namespaceName: "floorp-starlight-feature-host-v1"'),
  );
  assert(startupWiring.includes("ownerName: null"));
  assert(startupWiring.includes("openStarlightSignedHubPanelMenu"));
  assert(hostWiring.includes("evaluateStarlightHubPanelMenuRuntimeGate"));
  for (
    const forbidden of [
      "fetch(",
      "XMLHttpRequest",
      "FeaturePackageDownloader",
      "openSignedForTests",
      "openHubPanelMenu(true)",
      "trialMode",
      "createSignedTestPresentation",
    ]
  ) {
    assertEquals(startupWiring.includes(forbidden), false, forbidden);
  }
});
