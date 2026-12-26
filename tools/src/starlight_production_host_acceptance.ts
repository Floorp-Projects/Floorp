// SPDX-License-Identifier: MPL-2.0

// Production-like Starlight FeatureHost acceptance, Linux only.
// Build first with: NORA_FEATURE_HOST_STARLIGHT=true deno task feles-build feature-host-production
// Then run: xvfb-run -a deno run -A tools/src/starlight_production_host_acceptance.ts
// (omit xvfb-run only when a graphical DISPLAY is already available)

import { assert, assertEquals } from "@std/assert";
import { encodeBase64, encodeBase64Url, encodeHex } from "@std/encoding";
import { basename, join } from "@std/path";
import {
  signFeaturePackage,
  verifySignedFeaturePackage,
} from "../../browser-features/modules/modules/feature-host/package/FeaturePackageVerifier.ts";
import type { FeaturePackagePolicy } from "../../browser-features/modules/modules/feature-host/package/types.ts";
import {
  HOST_BUILD_ID,
  HOST_SCHEMA,
} from "../../browser-features/modules/modules/feature-host/FeatureHostBuild.ts";
import { HUB_PANEL_MENU_DEFINITION as hub } from "../../browser-features/packages/hub-panel-menu/catalog.ts";
import { MarionetteClient } from "./browser_connector.ts";
import { PROJECT_ROOT } from "./defines.ts";
import { reservePort } from "./hotfix_process_recovery.ts";

const FEATURE_ID = hub.featureId;
const KEY_ID = "starlight-production-acceptance";
const SOURCE_RUNTIME = join(PROJECT_ROOT, "_dist", "bin", "floorp");
const SOURCE_MODULES = join(PROJECT_ROOT, "bridge", "loader-modules", "_dist");
const QA_PREFIX = "floorp-starlight-production-qa";
const TRUST_POLICIES_SOURCE =
  "const STARLIGHT_TRUST_POLICIES = Object.freeze([]);";
const UPDATE_CHANNEL_CONSTANT = 'MOZ_UPDATE_CHANNEL: "default",';
const UPDATE_CHANNEL_PREF = 'pref("app.update.channel", "default");';

export interface SignedPackageFixture {
  readonly version: string;
  readonly releaseSequence: number;
  readonly sourceSha256: string;
  readonly packageSha256: string;
  readonly bytes: Uint8Array;
}

export interface RuntimeFixture {
  readonly binary: string;
  readonly runtimeRoot: string;
  readonly modulesRoot: string;
  readonly setEmbeddedPackage: (pkg: SignedPackageFixture) => Promise<void>;
  readonly cleanup: () => Promise<void>;
}

export interface LockedRuntime {
  readonly ref: string;
  readonly buildId: string;
}

export function replaceOnce(
  text: string,
  needle: string,
  replacement: string,
  label: string,
): string {
  const first = text.indexOf(needle);
  assert(first >= 0, `${label} is missing`);
  assert(
    text.indexOf(needle, first + needle.length) < 0,
    `${label} is ambiguous`,
  );
  return text.slice(0, first) + replacement +
    text.slice(first + needle.length);
}

export function starlightTrustPoliciesReplacement(
  policy: FeaturePackagePolicy,
): string {
  return "const STARLIGHT_TRUST_POLICIES = Object.freeze(" +
    JSON.stringify([policy]) + ");";
}

export function starlightEmbeddedPackageReplacement(
  packageBytes: Uint8Array,
): string {
  const encoded = encodeBase64(packageBytes);
  return "function embeddedPackageBytes() {\n" +
    `\tconst binary = atob(${JSON.stringify(encoded)});\n` +
    "\tconst bytes = new Uint8Array(binary.length);\n" +
    "\tfor (let index = 0; index < binary.length; index++) {\n" +
    "\t\tbytes[index] = binary.charCodeAt(index);\n" +
    "\t}\n" +
    "\treturn bytes;\n" +
    "}";
}

export function featurePackagePolicyFingerprint(
  policy: FeaturePackagePolicy,
): string {
  return JSON.stringify({
    featureId: policy.featureId,
    hostSchema: policy.hostSchema,
    hostBuildId: policy.hostBuildId,
    runtimeBuildId: policy.runtimeBuildId,
    allowedCapabilities: [...policy.allowedCapabilities].sort(),
    minimumReleaseSequence: policy.minimumReleaseSequence,
    trustedKeys: [...policy.trustedKeys].sort((left, right) =>
      left.keyId.localeCompare(right.keyId)
    ),
  });
}

async function sha256(bytes: Uint8Array): Promise<string> {
  return encodeHex(await crypto.subtle.digest("SHA-256", bytes.slice()));
}

export function newKey(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey("Ed25519", false, [
    "sign",
    "verify",
  ]) as Promise<CryptoKeyPair>;
}

export async function publicKey(key: CryptoKeyPair): Promise<string> {
  return encodeBase64Url(await crypto.subtle.exportKey("raw", key.publicKey));
}

export async function readLockedLinuxRuntime(): Promise<LockedRuntime> {
  const lock = JSON.parse(
    await Deno.readTextFile(join(PROJECT_ROOT, "floorp-runtime.lock.json")),
  ) as {
    source?: { ref?: unknown };
    artifacts?: Array<{
      platform?: unknown;
      architecture?: unknown;
      buildId?: unknown;
    }>;
  };
  const artifact = lock.artifacts?.find((row) =>
    row.platform === "linux" && row.architecture === "x86_64"
  );
  assert(typeof artifact?.buildId === "string", "Linux x86_64 lock artifact");
  assert(lock.source?.ref === "daily-1240", "runtime lock is not daily-1240");
  return { ref: "daily-1240", buildId: artifact.buildId };
}

async function findCompiledFile(
  root: string,
  pattern: RegExp,
  label: string,
): Promise<string> {
  const matches: string[] = [];
  for await (const entry of Deno.readDir(root)) {
    if (entry.isFile && pattern.test(entry.name)) matches.push(entry.name);
  }
  assertEquals(matches.length, 1, `${label} compiled chunk count`);
  return join(root, matches[0]);
}

async function assertProductionStarlightModules(
  modulesRoot: string,
): Promise<void> {
  const gate = await findCompiledFile(
    modulesRoot,
    /^FeatureHostRuntimeGate\.sys-.+\.mjs$/,
    "runtime gate",
  );
  const text = await Deno.readTextFile(gate);
  assert(
    text.includes('buildMode: "production"'),
    "feature-host-production modules were not built (buildMode)",
  );
  assert(
    /const compiledStarlight\s*=\s*true\s*;/.test(text),
    "feature-host-production modules were not built with NORA_FEATURE_HOST_STARLIGHT=true",
  );
}

async function rewriteCopiedFile(
  path: string,
  rewrite: (text: string) => string,
): Promise<void> {
  const stat = await Deno.lstat(path);
  assert(stat.isFile && !stat.isSymlink, `copied file is not regular: ${path}`);
  const original = await Deno.readTextFile(path);
  const updated = rewrite(original);
  assert(updated !== original, `copied file was unchanged: ${path}`);
  // The runtime fixture uses hard links for speed. Unlink before writing so a
  // test-only policy/channel patch can never alter the shared build output.
  await Deno.remove(path);
  await Deno.writeTextFile(path, updated, { mode: stat.mode ?? 0o644 });
}

async function copyLinkTree(
  source: string,
  destination: string,
): Promise<void> {
  const output = await new Deno.Command("cp", {
    args: ["-al", source, destination],
    stdout: "null",
    stderr: "piped",
  }).output();
  if (!output.success) {
    throw new Error(
      `cp -al ${source} ${destination}: ${
        new TextDecoder().decode(output.stderr)
      }`,
    );
  }
}

async function exposeCompiledM3cIdentityCatalog(
  modulesRoot: string,
): Promise<void> {
  const journalChunk = await findCompiledFile(
    modulesRoot,
    /^M3cSignedJournal-.+\.mjs$/,
    "signed journal",
  );
  const journalText = await Deno.readTextFile(journalChunk);
  const alias = /M3cIdentityCatalog as ([A-Za-z_$][A-Za-z0-9_$]*)/.exec(
    journalText,
  )?.[1];
  assert(alias, "compiled M3cIdentityCatalog export alias");
  const entry = join(
    modulesRoot,
    "modules",
    "feature-host",
    "M3cSignedJournalStore.sys.mjs",
  );
  await rewriteCopiedFile(entry, (text) =>
    text +
    `\nimport { ${alias} as M3cIdentityCatalog } from "../../${
      basename(journalChunk)
    }";\n` +
    "export { M3cIdentityCatalog };\n");
}

export const EMPTY_EMBEDDED_PACKAGE_SOURCE =
  "function embeddedPackageBytes() {\n\treturn new Uint8Array(0);\n}";

export async function prepareRuntimeFixture(options: {
  policy?: FeaturePackagePolicy;
  starlightChannel: boolean;
  embeddedPackage?: SignedPackageFixture;
}): Promise<RuntimeFixture> {
  await assertProductionStarlightModules(SOURCE_MODULES);
  const id = crypto.randomUUID();
  const runtimeRoot = join(PROJECT_ROOT, "_dist", "bin", `${QA_PREFIX}-${id}`);
  const modulesRoot = join(
    PROJECT_ROOT,
    "_dist",
    "bin",
    `${QA_PREFIX}-modules-${id}`,
  );
  const cleanup = async () => {
    await Deno.remove(runtimeRoot, { recursive: true }).catch(() => {});
    await Deno.remove(modulesRoot, { recursive: true }).catch(() => {});
  };
  try {
    await copyLinkTree(SOURCE_RUNTIME, runtimeRoot);
    await copyLinkTree(SOURCE_MODULES, modulesRoot);
    if (options.policy) {
      const gate = await findCompiledFile(
        modulesRoot,
        /^FeatureHostRuntimeGate\.sys-.+\.mjs$/,
        "runtime gate",
      );
      await rewriteCopiedFile(gate, (text) =>
        replaceOnce(
          text,
          TRUST_POLICIES_SOURCE,
          starlightTrustPoliciesReplacement(options.policy!),
          "embedded Starlight trust policies",
        ));
    }
    if (options.starlightChannel) {
      await rewriteCopiedFile(
        join(runtimeRoot, "modules", "AppConstants.sys.mjs"),
        (text) =>
          replaceOnce(
            text,
            UPDATE_CHANNEL_CONSTANT,
            'MOZ_UPDATE_CHANNEL: "starlight",',
            "compiled update channel",
          ),
      );
      await rewriteCopiedFile(
        join(runtimeRoot, "defaults", "pref", "channel-prefs.js"),
        (text) =>
          replaceOnce(
            text,
            UPDATE_CHANNEL_PREF,
            'pref("app.update.channel", "starlight");',
            "default update channel pref",
          ),
      );
    }
    const embeddedEntry = join(
      modulesRoot,
      "modules",
      "feature-host",
      "StarlightSignedHubPanelMenu.sys.mjs",
    );
    const pristineEmbeddedSource = await Deno.readTextFile(embeddedEntry);
    const setEmbeddedPackage = async (pkg: SignedPackageFixture) => {
      await rewriteCopiedFile(embeddedEntry, () =>
        replaceOnce(
          pristineEmbeddedSource,
          EMPTY_EMBEDDED_PACKAGE_SOURCE,
          starlightEmbeddedPackageReplacement(pkg.bytes),
          "compiled empty embedded Starlight package bytes",
        ));
    };
    if (options.embeddedPackage) {
      await setEmbeddedPackage(options.embeddedPackage);
    }
    // The fixture-only export exposes the real compiled class to the harness.
    // No product source or behavior is changed by this module re-export.
    await exposeCompiledM3cIdentityCatalog(modulesRoot);
    const resourceLink = join(runtimeRoot, "noraneko-devdir", "resource");
    await Deno.remove(resourceLink);
    await Deno.symlink(modulesRoot, resourceLink);
    return {
      binary: join(runtimeRoot, "floorp"),
      runtimeRoot,
      modulesRoot,
      setEmbeddedPackage,
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export async function signHubPackage(
  fixture: "hub-menu-v1" | "hub-menu-v2" | "hub-menu-broken",
  releaseSequence: number,
  runtimeBuildId: string,
  key: CryptoKeyPair,
  keyId = KEY_ID,
): Promise<SignedPackageFixture> {
  const definition = hub.fixtures[fixture];
  const bytes = await signFeaturePackage(
    {
      featureId: FEATURE_ID,
      version: definition.version,
      releaseSequence,
      compatibility: {
        hostSchema: HOST_SCHEMA,
        hostBuildId: HOST_BUILD_ID,
        runtimeBuildIds: [runtimeBuildId],
        capabilities: ["app-menu"],
      },
    },
    definition.source,
    keyId,
    key.privateKey,
  );
  return {
    version: definition.version,
    releaseSequence,
    sourceSha256: definition.digest,
    packageSha256: await sha256(bytes),
    bytes,
  };
}

export async function verifyGoodPackage(
  pkg: SignedPackageFixture,
  policy: FeaturePackagePolicy,
): Promise<void> {
  const verified = await verifySignedFeaturePackage(pkg.bytes, policy);
  assertEquals(verified.packageSha256, pkg.packageSha256);
  assertEquals(verified.manifest.sourceSha256, pkg.sourceSha256);
  assertEquals(verified.manifest.version, pkg.version);
  assertEquals(verified.manifest.releaseSequence, pkg.releaseSequence);
}

function browserPackage(pkg: SignedPackageFixture) {
  return {
    version: pkg.version,
    releaseSequence: pkg.releaseSequence,
    sourceSha256: pkg.sourceSha256,
    packageSha256: pkg.packageSha256,
    bytes: [...pkg.bytes],
  };
}

export async function qaDrive(
  args: string[],
): Promise<Record<string, unknown>> {
  const command = new Deno.Command("deno", {
    args: [
      "run",
      "-A",
      join(PROJECT_ROOT, ".agents", "qa", "tools", "qa-drive.ts"),
      ...args,
    ],
    stdout: "piped",
    stderr: "piped",
  });
  const output = await command.output();
  const stdout = new TextDecoder().decode(output.stdout).trim();
  const stderr = new TextDecoder().decode(output.stderr).trim();
  if (!output.success) throw new Error(`qa-drive failed: ${stderr}\n${stdout}`);
  return JSON.parse(stdout) as Record<string, unknown>;
}

export async function stopBrowser(profile: string): Promise<void> {
  try {
    await qaDrive(["stop", "--profile", profile]);
  } catch {
    // Best-effort cleanup only. qa-drive refuses profiles it does not own.
  }
}

export async function browser<T>(
  client: MarionetteClient,
  script: string,
  ...args: unknown[]
): Promise<T> {
  const response = await client.sendWithTimeout(
    "WebDriver:ExecuteAsyncScript",
    {
      script:
        `const done = arguments[arguments.length - 1]; const args = Array.from(arguments).slice(0, -1);
        (async () => { ${script} })().then(value => done({ value }), error => done({ error: String(error && (error.message || error) || error) }));`,
      args,
    },
    90_000,
  );
  if (response?.value?.error || !response?.value) {
    throw new Error(response?.value?.error ?? "missing browser result");
  }
  return response.value.value as T;
}

export async function waitForOwnedProductionBrowser(
  client: MarionetteClient,
  profile: string,
): Promise<string> {
  await client.setContext("chrome");
  const result = await browser<{ buildId: string }>(
    client,
    `
    function check(value, label) { if (!value) throw new Error(label); }
    const { setTimeout } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
    const win = Services.wm.getMostRecentWindow("navigator:browser");
    check(win, "browser window");
    const end = Date.now() + 30000;
    while (!win.gBrowserInit?.delayedStartupFinished) {
      if (Date.now() >= end) throw new Error("browser startup timed out");
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return { buildId: Services.appinfo.appBuildID };
  `,
  );
  assert(result.buildId, "browser BuildID");
  const identity = await browser<{
    pid: number;
    profile: string;
    startupMode: string;
  }>(
    client,
    `
    const profile = Services.dirsvc.get("ProfD", Components.interfaces.nsIFile).path;
    const startupMode = Services.prefs.getStringPref("nora.startup.mode", "production");
    return { pid: Services.appinfo.processID, profile, startupMode };
  `,
  );
  assertEquals(identity.profile, profile);
  assertEquals(identity.startupMode, "production");
  return result.buildId;
}

async function withBrowser<T>(
  binary: string,
  profile: string,
  run: (client: MarionetteClient) => Promise<T>,
): Promise<T> {
  await Deno.mkdir(profile, { recursive: true });
  const marionettePort = reservePort();
  await qaDrive([
    "launch",
    "--binary",
    binary,
    "--profile",
    profile,
    "--marionette-port",
    String(marionettePort),
    "--system-access",
    "--no-os-server",
  ]);
  let client: MarionetteClient | undefined;
  try {
    client = await MarionetteClient.connect(marionettePort, 60_000);
    await waitForOwnedProductionBrowser(client, profile);
    return await run(client);
  } finally {
    if (client) await client.close();
    await stopBrowser(profile);
  }
}

const STARLIGHT_BROWSER_HELPERS = String.raw`
  const featureId = "hub-panel-menu";
  const featureHostRoot = "resource://noraneko/modules/feature-host/";
  const hostModule = ChromeUtils.importESModule(featureHostRoot + "FeatureHost.sys.mjs");
  const gateModule = ChromeUtils.importESModule(featureHostRoot + "FeatureHostRuntimeGate.sys.mjs");
  const cacheModule = ChromeUtils.importESModule(featureHostRoot + "package/FeaturePackageCache.sys.mjs");
  const journalStoreModule = ChromeUtils.importESModule(featureHostRoot + "M3cSignedJournalStore.sys.mjs");
  const signedFacade = ChromeUtils.importESModule(featureHostRoot + "M3cSignedExecution.sys.mjs");
  const { featureRecovery } = ChromeUtils.importESModule("resource://noraneko/modules/FeatureRecovery.sys.mjs");
  const { setTimeout } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
  function check(value, label) { if (!value) throw new Error(label); }
  function bytes(rows) { return Uint8Array.from(rows); }
  function fingerprint(policy) {
    return JSON.stringify({
      featureId: policy.featureId,
      hostSchema: policy.hostSchema,
      hostBuildId: policy.hostBuildId,
      runtimeBuildId: policy.runtimeBuildId,
      allowedCapabilities: [...policy.allowedCapabilities].sort(),
      minimumReleaseSequence: policy.minimumReleaseSequence,
      trustedKeys: [...policy.trustedKeys].sort((left, right) => left.keyId.localeCompare(right.keyId)),
    });
  }
  function decision() {
    return gateModule.evaluateStarlightHubPanelMenuRuntimeGate(
      featureRecovery.blocked,
    );
  }
  function activationAllowed(expectedFingerprint) {
    const current = decision().signedBundle;
    return current.eligible === true && current.policy !== null &&
      fingerprint(current.policy) === expectedFingerprint;
  }
  async function makeInput(activation) {
    const catalog = new journalStoreModule.M3cIdentityCatalog(featureId);
    const store = new journalStoreModule.M3cSignedJournalStore("starlight", featureId, catalog, {
      namespaceName: "floorp-starlight-feature-host-v1",
      ownerName: null,
    });
    const cache = await cacheModule.openStarlightProfileFeaturePackageCache(featureId);
    return { catalog, store, cache, activation };
  }
  async function openProductionHost(input, expectedFingerprint) {
    const initializeJournal = input.store.rootExists() ? undefined : async (checkOpen) => {
      await input.store.createEmpty(
        hostModule.createM0EmptyRecordForSignedTests(featureId),
        false,
        () => {
          checkOpen();
          if (!input.activation()) throw new Error("invalid-policy");
        },
      );
    };
    return await hostModule.M0FeatureHost.openStarlightSignedHubPanelMenu({
      activationAllowed: () => input.activation() &&
        fingerprint(decision().signedBundle.policy) === expectedFingerprint,
      onActiveQuarantine: () => {},
      rootPath: input.store.rootPath,
      definitionFingerprint: expectedFingerprint,
      identityCatalog: input.catalog,
      packageCache: input.cache,
      recordStore: input.store,
      ...(initializeJournal ? { initializeJournal } : {}),
    });
  }
`;

async function runHappyPath(options: {
  fixture: RuntimeFixture;
  work: string;
  policy: FeaturePackagePolicy;
  packages: readonly [SignedPackageFixture, SignedPackageFixture];
  oldRuntimePackage: SignedPackageFixture;
  lockBuildId: string;
}): Promise<void> {
  const profile = join(options.work, "happy-profile");
  const fingerprint = featurePackagePolicyFingerprint(options.policy);
  await withBrowser(options.fixture.binary, profile, async (client) => {
    const result = await browser<{
      buildId: string;
      selectedVersion: string;
      selectedDigest: string;
      rollbackVersion: string;
      rollbackDigest: string;
      desiredEnabled: boolean;
      evaluations: number;
      normalProductError: string;
      testFacadeError: string;
      constructorInjectionError: string;
      deniedError: string;
      quiescent: boolean;
      evidence: readonly string[];
    }>(
      client,
      `
      const [policy, expectedFingerprint, goodPackages, oldRuntimePackage] = args;
      ${STARLIGHT_BROWSER_HELPERS}
      const input = await makeInput(() => activationAllowed(expectedFingerprint));
      let host = null;
      let normalProductError = "";
      let testFacadeError = "";
      let constructorInjectionError = "";
      let stage = "setup";
      try {
        const initialDecision = decision().signedBundle;
        let recoveryPref = "throw";
        try { recoveryPref = String(Services.prefs.getBoolPref("nora.featureHost.disableOnStartup", false)); }
        catch (error) { recoveryPref = "throw:" + String(error && error.message || error); }
        check(initialDecision.eligible === true && initialDecision.reason === null,
          "patched Starlight gate is eligible: " + JSON.stringify(initialDecision) +
          "; safeMode=" + Services.appinfo.inSafeMode +
          "; recoveryBlocked=" + featureRecovery.blocked +
          "; recoveryPref=" + recoveryPref);
        check(activationAllowed(expectedFingerprint), "activation callback revalidates the live gate");

        let oldRuntimeError = "";
        try {
          await input.cache.put(bytes(oldRuntimePackage.bytes), policy,
            goodPackages.map((pkg) => pkg.packageSha256).sort());
        } catch (error) {
          oldRuntimeError = String(error && error.code || error && error.message || error);
        }
        check(oldRuntimeError === "runtime-incompatible",
          "old-runtime package rejection: " + oldRuntimeError);
        check(hostModule.m0PayloadEvaluationsForTests() === 0,
          "rejected old-runtime package evaluated payload code");

        const retained = goodPackages.map((pkg) => pkg.packageSha256).sort();
        for (const pkg of goodPackages) {
          const verified = await input.cache.put(bytes(pkg.bytes), policy, retained);
          check(verified.packageSha256 === pkg.packageSha256, "stored package digest for " + pkg.version);
          check(verified.manifest.sourceSha256 === pkg.sourceSha256, "stored source digest for " + pkg.version);
          input.catalog.add({
            packageSha256: verified.packageSha256,
            sourceSha256: verified.manifest.sourceSha256,
            version: verified.manifest.version,
            releaseSequence: verified.manifest.releaseSequence,
          });
        }

        try {
          const injectedProvider = {
            read: async () => {
              throw new Error("injected provider must not be used");
            },
          };
          const direct = new hostModule.M0FeatureHost(
            input.store.rootPath,
            false,
            { featureId, fixtures: Object.freeze(Object.create(null)) },
            expectedFingerprint,
            undefined,
            {
              identityCatalog: input.catalog,
              activationAllowed: () => true,
              onActiveQuarantine: () => {},
              packageProvider: injectedProvider,
              recordStore: input.store,
            },
            true,
          );
          await direct.install("starlight-qa-constructor-injection", 0,
            goodPackages[0].packageSha256);
        } catch (error) {
          constructorInjectionError = String(error && error.message || error);
        }
        check(constructorInjectionError === "invalid-policy",
          "direct constructor/provider injection remains closed: " + constructorInjectionError);
        check(hostModule.m0PayloadEvaluationsForTests() === 0,
          "constructor injection evaluated payload code");

        stage = "open production host";
        host = await openProductionHost(input, expectedFingerprint);
        check(host.diagnostics.stateRevision === 0, "empty production journal revision");
        check(hostModule.m0PayloadEvaluationsForTests() === 0,
          "opening the production host must not evaluate payload code");

        try {
          await hostModule.M0FeatureHost.openHubPanelMenu(true);
        } catch (error) {
          normalProductError = String(error && error.message || error);
        }
        check(normalProductError === "M0 host is dev/test opt-in only",
          "normal product host remains closed: " + normalProductError);

        try {
          const testId = Services.uuid.generateUUID().toString().replace(/[{}]/g, "").toLowerCase();
          await signedFacade.createSignedFeatureHostForTests(testId, "m3c-signed-test", true, {
            trustKind: "core-system-principal",
            policy: {
              featureId: "m3c-signed-test",
              hostSchema: policy.hostSchema,
              hostBuildId: policy.hostBuildId,
              runtimeBuildId: policy.runtimeBuildId,
              allowedCapabilities: [],
              minimumReleaseSequence: 1,
              trustedKeys: policy.trustedKeys,
            },
          });
        } catch (error) {
          testFacadeError = String(error && error.code || error && error.message || error);
        }
        check(testFacadeError === "dev-test-only",
          "signed test facade remains closed in production: " + testFacadeError);
        check(hostModule.m0PayloadEvaluationsForTests() === 0,
          "closed product/test paths evaluated payload code");

        const tx = (name) => "starlight-qa-" + name;
        const revision = () => host.diagnostics.stateRevision;
        const v1 = goodPackages[0];
        const v2 = goodPackages[1];
        stage = "production install";
        const install = await host.install(tx("install"), revision(), v1.packageSha256);
        check(install.status === "succeeded", "production install failed: " + JSON.stringify(install));
        check(hostModule.m0PayloadEvaluationsForTests() === 0,
          "install must stage bytes without payload evaluation");
        check(host.diagnostics.selectedVersion === v1.packageSha256 &&
          host.diagnostics.selectedDigest === v1.packageSha256 &&
          host.diagnostics.desiredEnabled === false,
          "installed inactive v1 state");

        stage = "production enable";
        const enable = await host.enable(tx("enable"), revision(), () => activationAllowed(expectedFingerprint));
        check(enable.status === "succeeded", "production enable failed: " + JSON.stringify(enable));
        check(hostModule.m0PayloadEvaluationsForTests() === 1,
          "enable did not evaluate exactly one signed payload");
        check(host.diagnostics.desiredEnabled === true &&
          host.diagnostics.selectedHealth === "verified" &&
          host.diagnostics.selectedHealthBuild?.hostBuildId === policy.hostBuildId &&
          host.diagnostics.selectedHealthBuild?.runtimeBuildId === Services.appinfo.appBuildID,
          "enabled v1 verified state: " + JSON.stringify(host.diagnostics));

        stage = "production update";
        const update = await host.update(tx("update"), revision(), v2.packageSha256,
          () => activationAllowed(expectedFingerprint));
        check(update.status === "succeeded", "production update failed: " + JSON.stringify(update));
        check(hostModule.m0PayloadEvaluationsForTests() === 2,
          "update did not evaluate exactly one replacement payload");
        check(host.diagnostics.selectedVersion === v2.packageSha256 &&
          host.diagnostics.selectedDigest === v2.packageSha256 &&
          host.diagnostics.rollbackVersion === v1.packageSha256 &&
          host.diagnostics.rollbackDigest === v1.packageSha256,
          "updated v2 state with v1 rollback");

        stage = "production active shutdown";
        const activeShutdown = await host.shutdown();
        check(!activeShutdown.timedOut && activeShutdown.errors.length === 0,
          "active production shutdown report: " + JSON.stringify(activeShutdown));
        const activeQuiescence = host.quiescenceForSignedTests();
        check(activeQuiescence.proven,
          "active production host quiescence: " + activeQuiescence.evidence.join(","));

        stage = "production reopen recovery";
        const reopenCatalog = new journalStoreModule.M3cIdentityCatalog(featureId);
        const reopenStore = new journalStoreModule.M3cSignedJournalStore("starlight", featureId, reopenCatalog, {
          namespaceName: "floorp-starlight-feature-host-v1",
          ownerName: null,
        });
        check(reopenStore.rootExists(), "production journal disappeared before reopen");
        await reopenStore.read();
        check(reopenCatalog.get(v1.packageSha256)?.sourceSha256 === v1.sourceSha256 &&
          reopenCatalog.get(v2.packageSha256)?.sourceSha256 === v2.sourceSha256,
          "reopened journal did not restore the signed catalog");
        host = await openProductionHost({
          catalog: reopenCatalog,
          store: reopenStore,
          cache: input.cache,
          activation: input.activation,
        }, expectedFingerprint);
        check(hostModule.m0PayloadEvaluationsForTests() === 3,
          "reopen recovery did not evaluate exactly one persisted signed payload");
        check(host.diagnostics.desiredEnabled === true &&
          host.diagnostics.selectedVersion === v2.packageSha256 &&
          host.diagnostics.selectedDigest === v2.packageSha256 &&
          host.diagnostics.selectedHealth === "verified" &&
          host.diagnostics.rollbackVersion === v1.packageSha256 &&
          host.diagnostics.rollbackDigest === v1.packageSha256,
          "reopened v2 recovery state: " + JSON.stringify(host.diagnostics));

        stage = "ineligible update denial";
        Services.prefs.setBoolPref("nora.featurehost.starlight.hub-panel-menu.disabled", true);
        check(!activationAllowed(expectedFingerprint), "negative control did not revoke activation");
        let deniedError = "";
        const deniedRevision = revision();
        const deniedEvaluations = hostModule.m0PayloadEvaluationsForTests();
        try {
          await host.update(tx("denied-update"), deniedRevision, v2.packageSha256,
            () => activationAllowed(expectedFingerprint));
        } catch (error) {
          deniedError = String(error && error.message || error);
        }
        check(deniedError === "invalid-policy", "ineligible update rejection: " + deniedError);
        check(revision() === deniedRevision, "ineligible update wrote the journal");
        check(hostModule.m0PayloadEvaluationsForTests() === deniedEvaluations,
          "ineligible update evaluated payload code");

        stage = "production disable";
        const disable = await host.disable(tx("disable"), revision());
        check(disable.status === "succeeded", "disable while ineligible failed: " + JSON.stringify(disable));
        const shutdown = await host.shutdown();
        check(!shutdown.timedOut && shutdown.errors.length === 0,
          "production shutdown report: " + JSON.stringify(shutdown));
        const quiescence = host.quiescenceForSignedTests();
        check(quiescence.proven, "production host quiescence: " + quiescence.evidence.join(","));
        const finalState = host.signedStateForTests();
        return {
          buildId: Services.appinfo.appBuildID,
          selectedVersion: finalState.selectedVersion,
          selectedDigest: finalState.selectedDigest,
          rollbackVersion: finalState.rollbackVersion,
          rollbackDigest: finalState.rollbackDigest,
          desiredEnabled: finalState.desiredEnabled,
          evaluations: hostModule.m0PayloadEvaluationsForTests(),
          normalProductError,
          testFacadeError,
          constructorInjectionError,
          deniedError,
          quiescent: quiescence.proven,
          evidence: quiescence.evidence,
        };
      } catch (error) {
        throw new Error(stage + ": " + String(error && error.message || error));
      } finally {
        try {
          if (host) await host.shutdown();
        } catch { /* The main result reports the original failure. */ }
        await input.cache.close();
      }
    `,
      options.policy,
      fingerprint,
      options.packages.map(browserPackage),
      browserPackage(options.oldRuntimePackage),
    );
    assertEquals(result.buildId, options.lockBuildId);
    assertEquals(result.selectedVersion, options.packages[1].packageSha256);
    assertEquals(result.selectedDigest, options.packages[1].packageSha256);
    assertEquals(result.rollbackVersion, options.packages[0].packageSha256);
    assertEquals(result.rollbackDigest, options.packages[0].packageSha256);
    assertEquals(result.desiredEnabled, false);
    assertEquals(result.evaluations, 3);
    assertEquals(result.normalProductError, "M0 host is dev/test opt-in only");
    assertEquals(result.testFacadeError, "dev-test-only");
    assertEquals(result.constructorInjectionError, "invalid-policy");
    assertEquals(result.deniedError, "invalid-policy");
    assert(
      result.quiescent,
      `quiescence evidence: ${result.evidence.join(",")}`,
    );
  });
}

async function runClosedGateCase(options: {
  label: string;
  expectedReason: string;
  policy?: FeaturePackagePolicy;
  starlightChannel: boolean;
  work: string;
  lockBuildId: string;
}): Promise<void> {
  const fixture = await prepareRuntimeFixture({
    policy: options.policy,
    starlightChannel: options.starlightChannel,
  });
  const profile = join(options.work, `${options.label}-profile`);
  try {
    await withBrowser(fixture.binary, profile, async (client) => {
      const fingerprint = options.policy
        ? featurePackagePolicyFingerprint(options.policy)
        : "unconfigured";
      const result = await browser<{
        buildId: string;
        reason: string | null;
        hostError: string;
        evaluations: number;
      }>(
        client,
        `
        const [expectedFingerprint] = args;
        ${STARLIGHT_BROWSER_HELPERS}
        const input = await makeInput(() => activationAllowed(expectedFingerprint));
        let hostError = "";
        try {
          const bundle = decision().signedBundle;
          try {
            await openProductionHost(input, expectedFingerprint);
          } catch (error) {
            hostError = String(error && error.message || error);
          }
          return {
            buildId: Services.appinfo.appBuildID,
            reason: bundle.reason,
            hostError,
            evaluations: hostModule.m0PayloadEvaluationsForTests(),
          };
        } finally {
          await input.cache.close();
        }
      `,
        fingerprint,
      );
      assertEquals(result.buildId, options.lockBuildId);
      assertEquals(result.reason, options.expectedReason, options.label);
      assertEquals(result.hostError, "invalid-policy", options.label);
      assertEquals(result.evaluations, 0, options.label);
    });
  } finally {
    await fixture.cleanup();
  }
}

async function main(): Promise<void> {
  if (Deno.build.os !== "linux") {
    throw new Error("This acceptance is Linux-only");
  }
  const lock = await readLockedLinuxRuntime();
  console.log(`Runtime lock ${lock.ref}, Linux x86_64 BuildID ${lock.buildId}`);

  const key = await newKey();
  const policy: FeaturePackagePolicy = {
    featureId: FEATURE_ID,
    hostSchema: HOST_SCHEMA,
    hostBuildId: HOST_BUILD_ID,
    runtimeBuildId: lock.buildId,
    allowedCapabilities: ["app-menu"],
    minimumReleaseSequence: 1,
    trustedKeys: [{ keyId: KEY_ID, publicKey: await publicKey(key) }],
  };
  const v1 = await signHubPackage("hub-menu-v1", 1, lock.buildId, key);
  const v2 = await signHubPackage("hub-menu-v2", 2, lock.buildId, key);
  await verifyGoodPackage(v1, policy);
  await verifyGoodPackage(v2, policy);
  const oldRuntimeBuildId = String(Number(lock.buildId) - 1).padStart(14, "0");
  const oldRuntimePackage = await signHubPackage(
    "hub-menu-v1",
    1,
    oldRuntimeBuildId,
    key,
  );

  const work = await Deno.makeTempDir({ prefix: "floorp-starlight-host-qa-" });
  try {
    const happyFixture = await prepareRuntimeFixture({
      policy,
      starlightChannel: true,
    });
    try {
      await runHappyPath({
        fixture: happyFixture,
        work,
        policy,
        packages: [v1, v2],
        oldRuntimePackage,
        lockBuildId: lock.buildId,
      });
      console.log(
        "PASS production Starlight host install/enable/update/reopen/disable",
      );
    } finally {
      await happyFixture.cleanup();
    }

    const mismatchedPolicy: FeaturePackagePolicy = {
      ...policy,
      runtimeBuildId: "19000101000000",
    };
    const oldPolicy: FeaturePackagePolicy = {
      ...policy,
      runtimeBuildId: oldRuntimeBuildId,
    };
    await runClosedGateCase({
      label: "product-channel-mismatch",
      expectedReason: "product-mismatch",
      policy,
      starlightChannel: false,
      work,
      lockBuildId: lock.buildId,
    });
    console.log(
      "PASS non-Starlight channel rejects without payload evaluation",
    );
    await runClosedGateCase({
      label: "runtime-build-mismatch",
      expectedReason: "runtime-mismatch",
      policy: mismatchedPolicy,
      starlightChannel: true,
      work,
      lockBuildId: lock.buildId,
    });
    console.log(
      "PASS mismatched Runtime BuildID rejects without payload evaluation",
    );
    await runClosedGateCase({
      label: "old-runtime-build",
      expectedReason: "runtime-mismatch",
      policy: oldPolicy,
      starlightChannel: true,
      work,
      lockBuildId: lock.buildId,
    });
    console.log("PASS old Runtime BuildID rejects without payload evaluation");
    await runClosedGateCase({
      label: "trust-unconfigured",
      expectedReason: "trust-unconfigured",
      starlightChannel: true,
      work,
      lockBuildId: lock.buildId,
    });
    console.log(
      "PASS empty production trust rejects with zero payload evaluations",
    );
    console.log(
      "All production Starlight FeatureHost acceptance checks passed.",
    );
  } finally {
    await Deno.remove(work, { recursive: true }).catch(() => {});
  }
}

if (import.meta.main) {
  await main();
}
