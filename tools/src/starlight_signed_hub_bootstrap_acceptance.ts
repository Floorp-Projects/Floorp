// SPDX-License-Identifier: MPL-2.0

// Real-browser production bootstrap acceptance for the signed Starlight HUB
// menu, Linux only. Build first with:
//   NORA_FEATURE_HOST_STARLIGHT=true deno task feles-build feature-host-production
// Then run under Xvfb:
//   xvfb-run -a deno run -A tools/src/starlight_signed_hub_bootstrap_acceptance.ts
// The product source keeps empty trust/package bytes. Only the copied runtime
// fixture is patched with this run's ephemeral key and signed embedded bytes.

import { assert, assertEquals } from "@std/assert";
import { encodeHex } from "@std/encoding";
import { join } from "@std/path";
import type { FeaturePackagePolicy } from "../../browser-features/modules/modules/feature-host/package/types.ts";
import {
  HOST_BUILD_ID,
  HOST_SCHEMA,
} from "../../browser-features/modules/modules/feature-host/FeatureHostBuild.ts";
import { HUB_PANEL_MENU_DEFINITION as hub } from "../../browser-features/packages/hub-panel-menu/catalog.ts";
import { MarionetteClient } from "./browser_connector.ts";
import { reservePort } from "./hotfix_process_recovery.ts";
import {
  browser as evaluateBrowser,
  newKey,
  prepareRuntimeFixture,
  publicKey,
  qaDrive,
  readLockedLinuxRuntime,
  type RuntimeFixture,
  signHubPackage,
  stopBrowser,
  verifyGoodPackage,
  waitForOwnedProductionBrowser,
} from "./starlight_production_host_acceptance.ts";

const FEATURE_ID = hub.featureId;
const KEY_ID = "starlight-bootstrap-acceptance";
const DISABLE_PREF = "nora.featurehost.starlight.hub-panel-menu.disabled";

interface BrowserSession {
  readonly client: MarionetteClient;
  readonly profile: string;
  readonly pid: number;
  readonly buildId: string;
}

interface ActiveBootResult {
  readonly buildId: string;
  readonly offline: boolean;
  readonly startupSelection: string;
  readonly signedReason: string | null;
  readonly browserGlueLoaded: boolean;
  readonly bootstrapLoaded: boolean;
  readonly wrapperLoadedBeforeInitialize: boolean;
  readonly evaluations: number;
  readonly state: {
    readonly selectedVersion: string | null;
    readonly selectedDigest: string | null;
    readonly desiredEnabled: boolean;
    readonly selectedHealth: string | null;
    readonly blockedReason: string | null;
    readonly pending: unknown;
    readonly attempt: unknown;
    readonly recoveryStatus: string;
    readonly localVersion: string | null;
    readonly localDigest: string | null;
    readonly lastOutcome: {
      readonly op: string | null;
      readonly target: string | null;
      readonly status: string;
    } | null;
  };
  readonly journal: {
    readonly rootExists: boolean;
    readonly stateExists: boolean;
    readonly cacheExists: boolean;
    readonly packageSha256s: readonly string[];
    readonly highWaterSequence: number | null;
    readonly highWaterPackage: string | null;
    readonly selectedVersion: string | null;
  };
  readonly registry: {
    readonly connections: number;
    readonly published: boolean;
    readonly enabled: boolean;
    readonly pendingAcknowledgements: number;
  };
  readonly menu: {
    readonly count: number;
    readonly enabled: boolean;
    readonly fallback: string | null;
  };
}

const COMMON_PREFS = [
  "browser.startup.homepage=about:blank",
  "browser.startup.page=1",
  "browser.warnOnQuit=false",
  "browser.tabs.warnOnClose=false",
  "network.manage-offline-status=false",
  "network.disable-localhost-when-offline=false",
];

const BOOTSTRAP_BROWSER_HELPERS = String.raw`
  const base = "resource://noraneko/modules/";
  const featureHostRoot = base + "feature-host/";
  const bootstrapUri = featureHostRoot + "HubPanelMenuBootstrap.sys.mjs";
  const wrapperUri = featureHostRoot + "StarlightSignedHubPanelMenu.sys.mjs";
  const bootstrap = ChromeUtils.importESModule(bootstrapUri);
  const hostModule = ChromeUtils.importESModule(featureHostRoot + "FeatureHost.sys.mjs");
  const gateModule = ChromeUtils.importESModule(featureHostRoot + "FeatureHostRuntimeGate.sys.mjs");
  const registry = ChromeUtils.importESModule(featureHostRoot + "AppMenuRegistry.sys.mjs").getSharedAppMenuRegistry();
  const { featureRecovery } = ChromeUtils.importESModule(base + "FeatureRecovery.sys.mjs");
  const { setTimeout: chromeSetTimeout } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
  function check(value, label) { if (!value) throw new Error(label); }
  async function until(predicate, label) {
    const deadline = Date.now() + 20000;
    while (!await predicate()) {
      if (Date.now() >= deadline) throw new Error("timeout: " + label);
      await new Promise(resolve => chromeSetTimeout(resolve, 50));
    }
  }
  function firstWindow() {
    const win = Services.wm.getMostRecentWindow("navigator:browser");
    check(win && !win.closed && win.gBrowser, "browser window");
    return win;
  }
  function decision() {
    return gateModule.evaluateStarlightHubPanelMenuRuntimeGate(featureRecovery.blocked);
  }
  function outcomeSnapshot(outcome) {
    if (!outcome) return null;
    return {
      txId: outcome.txId,
      op: outcome.request?.op ?? null,
      target: outcome.request?.target ?? null,
      status: outcome.status,
      selectedVersion: outcome.selectedVersion ?? null,
    };
  }
  function hostSnapshot(host) {
    const diagnostics = host.diagnostics;
    const execution = host.localExecution;
    return {
      selectedVersion: diagnostics.selectedVersion,
      selectedDigest: diagnostics.selectedDigest,
      desiredEnabled: diagnostics.desiredEnabled,
      selectedHealth: diagnostics.selectedHealth,
      blockedReason: diagnostics.blockedReason,
      stateRevision: diagnostics.stateRevision,
      pending: diagnostics.pending,
      attempt: diagnostics.attempt,
      lastOutcome: outcomeSnapshot(diagnostics.lastOutcome),
      recoveryStatus: host.recoveryStatus,
      recoveryGeneration: host.recoveryGeneration ?? null,
      localVersion: execution?.version ?? null,
      localDigest: execution?.digest ?? null,
      localGeneration: execution?.generation ?? null,
      localEpoch: execution?.epoch ?? null,
    };
  }
  async function bootstrappedHost(label) {
    const browserGlueLoaded = Components.utils.isESModuleLoaded(base + "BrowserGlue.sys.mjs");
    const bootstrapLoaded = Components.utils.isESModuleLoaded(bootstrapUri);
    const wrapperLoadedBeforeInitialize = Components.utils.isESModuleLoaded(wrapperUri);
    check(browserGlueLoaded, label + ": BrowserGlue was not loaded");
    check(bootstrapLoaded, label + ": HubPanelMenuBootstrap was not loaded by startup");
    check(wrapperLoadedBeforeInitialize,
      label + ": signed wrapper was not loaded before the harness query");
    const opening = bootstrap.initializeHubPanelMenuFeature();
    check(opening && typeof opening.then === "function",
      label + ": bootstrap did not expose the signed startup promise");
    const host = await opening;
    check(host && typeof host === "object", label + ": signed startup did not return a host");
    return { host, browserGlueLoaded, bootstrapLoaded, wrapperLoadedBeforeInitialize };
  }
  function registryDiagnostics() {
    return registry.diagnosticsForTests;
  }
  async function diskEvidence(expectedDigest) {
    const profile = Services.dirsvc.get("ProfD", Components.interfaces.nsIFile).path;
    const journalRoot = profile + "/floorp-starlight-feature-host-v1/hub-panel-menu";
    const statePath = journalRoot + "/state.json";
    const cachePath = profile + "/floorp-starlight-signed-package-cache-v1/features/hub-panel-menu/" + expectedDigest;
    const rootExists = await IOUtils.exists(journalRoot);
    const stateExists = await IOUtils.exists(statePath);
    const cacheExists = await IOUtils.exists(cachePath);
    let journal = null;
    if (stateExists) {
      const bytes = await IOUtils.read(statePath, { maxBytes: 300 * 1024 });
      journal = JSON.parse(new TextDecoder().decode(bytes));
    }
    return {
      rootExists,
      stateExists,
      cacheExists,
      packageSha256s: journal ? journal.packages.map(row => row.packageSha256) : [],
      highWaterSequence: journal?.highWater?.releaseSequence ?? null,
      highWaterPackage: journal?.highWater?.packageSha256 ?? null,
      selectedVersion: journal?.lifecycle?.selectedVersion ?? null,
      selectedDigest: journal?.lifecycle?.selectedDigest ?? null,
      desiredEnabled: journal?.lifecycle?.desiredEnabled ?? null,
    };
  }
  async function observeHubMenu(label, click) {
    const win = firstWindow();
    const trigger = win.document.getElementById("PanelUI-menu-button");
    const popup = win.document.getElementById("appMenu-popup");
    check(trigger && popup, label + ": application menu controls");
    if (popup.state !== "open" && popup.state !== "showing") trigger.click();
    await until(() => popup.state === "open" || popup.state === "showing",
      label + ": application menu opens");
    await until(() =>
      win.document.querySelectorAll("#appMenu-floorp-hub-button").length === 1,
      label + ": exactly one HUB menu item appears");
    const button = win.document.querySelector("#appMenu-floorp-hub-button");
    let openedSpec = null;
    if (click) {
      button.click();
      await until(() =>
        win.gBrowser.selectedBrowser?.currentURI?.spec === "about:hub",
        label + ": HUB menu command opens about:hub");
      openedSpec = win.gBrowser.selectedBrowser.currentURI.spec;
    } else {
      try { win.PanelUI.hide(); } catch { /* menu cleanup is not the assertion */ }
    }
    return {
      count: win.document.querySelectorAll("#appMenu-floorp-hub-button").length,
      enabled: !button.disabled,
      fallback: button.getAttribute("data-floorp-feature-host-fallback"),
      openedSpec,
    };
  }
  async function activeSignedEvidence(label, expectedDigest, expectedEvaluations) {
    check(Services.io.offline === true, label + ": browser did not start offline");
    const startupDecision = decision();
    check(startupDecision.startupSelection === "legacy",
      label + ": production startup selection is legacy: " + startupDecision.startupSelection);
    check(startupDecision.signedBundle.eligible === true && startupDecision.signedBundle.reason === null,
      label + ": signed bundle gate is ineligible: " + JSON.stringify(startupDecision.signedBundle));
    const started = await bootstrappedHost(label);
    const host = started.host;
    await until(() => host.recoveryStatus === "active", label + ": signed host becomes active");
    const state = hostSnapshot(host);
    check(state.selectedVersion === expectedDigest && state.selectedDigest === expectedDigest,
      label + ": active signed selection is not the embedded package: " + JSON.stringify(state));
    check(state.desiredEnabled === true && state.selectedHealth === "verified" &&
      state.blockedReason === null && state.pending === null && state.attempt === null,
      label + ": active signed selection is unhealthy: " + JSON.stringify(state));
    check(state.localVersion === expectedDigest && state.localDigest === expectedDigest &&
      state.localGeneration === state.recoveryGeneration,
      label + ": local execution does not own the recovered selection: " + JSON.stringify(state));
    const evaluations = hostModule.m0PayloadEvaluationsForTests();
    check(evaluations === expectedEvaluations,
      label + ": signed payload evaluations " + evaluations + " !== " + expectedEvaluations);
    await until(() => {
      const current = registryDiagnostics();
      return current.connections >= 1 && current.published === true &&
        current.enabled === true && current.pendingAcknowledgements === 0;
    }, label + ": app-menu generation is published to the real chrome adapter");
    const journal = await diskEvidence(expectedDigest);
    check(journal.rootExists && journal.stateExists && journal.cacheExists,
      label + ": production journal/cache files missing: " + JSON.stringify(journal));
    check(journal.packageSha256s.includes(expectedDigest) &&
      journal.selectedVersion === expectedDigest &&
      journal.selectedDigest === expectedDigest && journal.desiredEnabled === true,
      label + ": production journal did not recover the embedded package: " + JSON.stringify(journal));
    const menu = await observeHubMenu(label, false);
    check(menu.count === 1 && menu.enabled === true && menu.fallback === null,
      label + ": hosted HUB menu item is not singular, enabled, and healthy: " + JSON.stringify(menu));
    return {
      buildId: Services.appinfo.appBuildID,
      offline: Services.io.offline,
      startupSelection: startupDecision.startupSelection,
      signedReason: startupDecision.signedBundle.reason,
      browserGlueLoaded: started.browserGlueLoaded,
      bootstrapLoaded: started.bootstrapLoaded,
      wrapperLoadedBeforeInitialize: started.wrapperLoadedBeforeInitialize,
      evaluations,
      state,
      journal,
      registry: registryDiagnostics(),
      menu,
      host,
    };
  }
`;

async function sha256Bytes(bytes: Uint8Array): Promise<string> {
  return encodeHex(await crypto.subtle.digest("SHA-256", bytes.slice()));
}

async function sha256File(path: string): Promise<string> {
  return await sha256Bytes(await Deno.readFile(path));
}

function processExists(pid: number): boolean {
  try {
    Deno.statSync(`/proc/${pid}`);
    return true;
  } catch {
    return false;
  }
}

async function launchOfflineSession(
  fixture: RuntimeFixture,
  profilePath: string,
  extraPrefs: readonly string[] = [],
): Promise<BrowserSession> {
  const marionettePort = reservePort();
  const key = "XRE_START_OFFLINE";
  const previous = Deno.env.get(key);
  let launch: Record<string, unknown>;
  try {
    Deno.env.set(key, "1");
    const args = [
      "launch",
      "--binary",
      fixture.binary,
      "--profile",
      profilePath,
      "--marionette-port",
      String(marionettePort),
      "--system-access",
      "--no-os-server",
    ];
    for (const pref of [...COMMON_PREFS, ...extraPrefs]) {
      args.push("--pref", pref);
    }
    launch = await qaDrive(args);
  } finally {
    if (previous === undefined) Deno.env.delete(key);
    else Deno.env.set(key, previous);
  }
  const profile = String(launch.profile);
  const pid = Number(launch.pid);
  assert(Number.isSafeInteger(pid) && pid > 0, "qa-drive browser pid");
  let client: MarionetteClient | undefined;
  try {
    client = await MarionetteClient.connect(marionettePort, 60_000);
    const buildId = await waitForOwnedProductionBrowser(client, profile);
    return { client, profile, pid, buildId };
  } catch (error) {
    if (client) await client.close();
    await stopBrowser(profile);
    throw error;
  }
}

async function quitSession(session: BrowserSession): Promise<void> {
  try {
    await session.client.executeScript(
      "Services.tm.dispatchToMainThread(() => Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit)); return true;",
    );
  } catch {
    // Gecko may close the Marionette connection while processing the quit.
  }
  await session.client.close().catch(() => {});
  const deadline = Date.now() + 30_000;
  while (processExists(session.pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (processExists(session.pid)) {
    await stopBrowser(session.profile);
    const forcedDeadline = Date.now() + 10_000;
    while (processExists(session.pid) && Date.now() < forcedDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } else {
    // Remove the qa-drive ownership metadata for an already exited instance.
    await stopBrowser(session.profile);
  }
  assert(
    !processExists(session.pid),
    `browser pid ${session.pid} did not exit`,
  );
}

function assertActiveBoot(
  result: ActiveBootResult,
  expectedDigest: string,
  expectedEvaluations: number,
  lockBuildId: string,
): void {
  assertEquals(result.buildId, lockBuildId);
  assertEquals(result.offline, true);
  assertEquals(result.startupSelection, "legacy");
  assertEquals(result.signedReason, null);
  assertEquals(result.browserGlueLoaded, true);
  assertEquals(result.bootstrapLoaded, true);
  assertEquals(result.wrapperLoadedBeforeInitialize, true);
  assertEquals(result.evaluations, expectedEvaluations);
  assertEquals(result.state.selectedVersion, expectedDigest);
  assertEquals(result.state.selectedDigest, expectedDigest);
  assertEquals(result.state.desiredEnabled, true);
  assertEquals(result.state.selectedHealth, "verified");
  assertEquals(result.state.blockedReason, null);
  assertEquals(result.state.recoveryStatus, "active");
  assertEquals(result.state.localVersion, expectedDigest);
  assertEquals(result.state.localDigest, expectedDigest);
  assertEquals(result.journal.rootExists, true);
  assertEquals(result.journal.stateExists, true);
  assertEquals(result.journal.cacheExists, true);
  assert(result.journal.packageSha256s.includes(expectedDigest));
  assertEquals(result.journal.selectedVersion, expectedDigest);
  assertEquals(result.registry.connections >= 1, true);
  assertEquals(result.registry.published, true);
  assertEquals(result.registry.enabled, true);
  assertEquals(result.registry.pendingAcknowledgements, 0);
  assertEquals(result.menu.count, 1);
  assertEquals(result.menu.enabled, true);
  assertEquals(result.menu.fallback, null);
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
  const v1 = await signHubPackage("hub-menu-v1", 1, lock.buildId, key, KEY_ID);
  const brokenV2 = await signHubPackage(
    "hub-menu-broken",
    2,
    lock.buildId,
    key,
    KEY_ID,
  );
  await verifyGoodPackage(v1, policy);
  await verifyGoodPackage(brokenV2, policy);

  const work = await Deno.makeTempDir({
    prefix: "floorp-starlight-bootstrap-qa-",
  });
  const profilePath = join(work, "profile");
  try {
    const fixture = await prepareRuntimeFixture({
      policy,
      starlightChannel: true,
      embeddedPackage: v1,
    });
    try {
      let session = await launchOfflineSession(fixture, profilePath);
      try {
        const first = await evaluateBrowser<ActiveBootResult>(
          session.client,
          `
          const [expectedDigest, expectedEvaluations] = args;
          ${BOOTSTRAP_BROWSER_HELPERS}
          const result = await activeSignedEvidence(
            "offline first startup", expectedDigest, expectedEvaluations);
          check(result.state.lastOutcome?.op === "enable" &&
            result.state.lastOutcome.status === "succeeded",
            "first startup did not install/enable through M0: " + JSON.stringify(result.state.lastOutcome));
          check(result.journal.highWaterSequence === 1 &&
            result.journal.highWaterPackage === expectedDigest,
            "first startup high-water is not embedded sequence 1: " + JSON.stringify(result.journal));
          const { host, ...serializable } = result;
          return serializable;
          `,
          v1.packageSha256,
          1,
        );
        assertActiveBoot(first, v1.packageSha256, 1, lock.buildId);
        assertEquals(first.state.lastOutcome?.op, "enable");
        assertEquals(first.state.lastOutcome!.status, "succeeded");
        assertEquals(first.journal.highWaterSequence, 1);
      } finally {
        await quitSession(session);
      }
      console.log(
        "PASS offline first startup uses BrowserGlue bootstrap, wrapper, production M0, cache, and journal",
      );

      session = await launchOfflineSession(fixture, profilePath);
      try {
        const restart = await evaluateBrowser<
          ActiveBootResult & {
            shutdown: {
              errors: readonly string[];
              timedOut: boolean;
            };
            firstQuiescent: boolean;
            reopenedDistinct: boolean;
            reopenedState: ActiveBootResult["state"];
            reopenedRegistry: ActiveBootResult["registry"];
            reopenedMenu: ActiveBootResult["menu"];
          }
        >(
          session.client,
          `
          const [expectedDigest] = args;
          ${BOOTSTRAP_BROWSER_HELPERS}
          const recovered = await activeSignedEvidence(
            "offline restart recovery", expectedDigest, 1);
          const host = recovered.host;
          const firstEpoch = host.localExecution?.epoch ?? null;
          const shutdown = await host.shutdown();
          check(!shutdown.timedOut && Array.isArray(shutdown.errors) && shutdown.errors.length === 0,
            "restart host shutdown report: " + JSON.stringify(shutdown));
          const quiescence = host.quiescenceForSignedTests?.();
          check(quiescence?.proven === true,
            "restart host shutdown quiescence: " + (quiescence?.evidence || []).join(","));
          check(registryDiagnostics().published === false,
            "shutdown did not unpublish the signed app-menu generation");
          const reopening = bootstrap.initializeHubPanelMenuFeature();
          check(reopening && typeof reopening.then === "function",
            "bootstrap did not reopen after proven shutdown");
          const reopened = await reopening;
          check(reopened && reopened !== host,
            "shutdown reopen did not create a replacement owner");
          await until(() => reopened.recoveryStatus === "active",
            "shutdown reopen becomes active");
          const reopenedState = hostSnapshot(reopened);
          check(reopenedState.selectedVersion === expectedDigest &&
            reopenedState.selectedDigest === expectedDigest &&
            reopenedState.desiredEnabled === true &&
            reopenedState.selectedHealth === "verified" &&
            reopenedState.localVersion === expectedDigest &&
            reopenedState.localDigest === expectedDigest &&
            typeof reopenedState.recoveryGeneration === "number",
            "shutdown reopen recovery state: " + JSON.stringify(reopenedState));
          check(reopened.localExecution?.epoch !== firstEpoch,
            "shutdown reopen reused the retired execution epoch");
          check(hostModule.m0PayloadEvaluationsForTests() === 2,
            "shutdown reopen did not evaluate exactly one replacement recovery payload");
          await until(() => registryDiagnostics().published === true &&
            registryDiagnostics().enabled === true &&
            registryDiagnostics().pendingAcknowledgements === 0,
            "shutdown reopen republishes the app-menu generation");
          const reopenedMenu = await observeHubMenu("shutdown reopen", false);
          check(reopenedMenu.count === 1 && reopenedMenu.enabled === true && reopenedMenu.fallback === null,
            "shutdown reopen did not restore one healthy menu item: " + JSON.stringify(reopenedMenu));
          const { host: recoveredHost, ...serializable } = recovered;
          return {
            ...serializable,
            shutdown,
            firstQuiescent: quiescence.proven,
            reopenedDistinct: reopened !== host,
            reopenedState,
            reopenedRegistry: registryDiagnostics(),
            reopenedMenu,
          };
          `,
          v1.packageSha256,
        );
        assertActiveBoot(restart, v1.packageSha256, 1, lock.buildId);
        assertEquals(restart.shutdown.timedOut, false);
        assertEquals(restart.shutdown.errors.length, 0);
        assertEquals(restart.firstQuiescent, true);
        assertEquals(restart.reopenedDistinct, true);
        assertEquals(restart.reopenedState.selectedVersion, v1.packageSha256);
        assertEquals(restart.reopenedState.recoveryStatus, "active");
        assertEquals(restart.reopenedRegistry.published, true);
        assertEquals(restart.reopenedMenu.count, 1);
        assertEquals(restart.reopenedMenu.fallback, null);
      } finally {
        await quitSession(session);
      }
      console.log(
        "PASS offline restart recovers the persisted owner and shutdown can reopen it exactly once",
      );

      await fixture.setEmbeddedPackage(brokenV2);
      session = await launchOfflineSession(fixture, profilePath);
      try {
        const failedUpdate = await evaluateBrowser<ActiveBootResult>(
          session.client,
          `
          const [restoredDigest, candidateDigest] = args;
          ${BOOTSTRAP_BROWSER_HELPERS}
          const result = await activeSignedEvidence(
            "broken embedded update", restoredDigest, 3);
          check(result.state.lastOutcome?.op === "update" &&
            result.state.lastOutcome.target === candidateDigest &&
            result.state.lastOutcome.status === "failed_restored",
            "broken embedded update did not restore the previous owner: " +
              JSON.stringify(result.state.lastOutcome));
          check(result.journal.highWaterSequence === 2 &&
            result.journal.highWaterPackage === candidateDigest &&
            result.journal.packageSha256s.includes(restoredDigest) &&
            result.journal.packageSha256s.includes(candidateDigest),
            "broken update journal did not retain both signed identities: " + JSON.stringify(result.journal));
          check(result.registry.connections === 1 && result.menu.count === 1,
            "broken update left duplicate menu owners/items: " +
              JSON.stringify({ registry: result.registry, menu: result.menu }));
          const { host, ...serializable } = result;
          return serializable;
          `,
          v1.packageSha256,
          brokenV2.packageSha256,
        );
        assertActiveBoot(failedUpdate, v1.packageSha256, 3, lock.buildId);
        assertEquals(failedUpdate.state.lastOutcome?.op, "update");
        assertEquals(
          failedUpdate.state.lastOutcome!.target,
          brokenV2.packageSha256,
        );
        assertEquals(failedUpdate.state.lastOutcome!.status, "failed_restored");
        assertEquals(failedUpdate.journal.highWaterSequence, 2);
        assertEquals(
          failedUpdate.journal.highWaterPackage,
          brokenV2.packageSha256,
        );
        assertEquals(failedUpdate.registry.connections, 1);
        assertEquals(failedUpdate.menu.count, 1);
      } finally {
        await quitSession(session);
      }
      console.log(
        "PASS failed embedded update restores one healthy owner without duplicate menu ownership",
      );

      const statePath = join(
        session.profile,
        "floorp-starlight-feature-host-v1",
        "hub-panel-menu",
        "state.json",
      );
      const journalBeforeDisabled = await sha256File(statePath);
      session = await launchOfflineSession(fixture, profilePath, [
        `${DISABLE_PREF}=true`,
      ]);
      try {
        const disabled = await evaluateBrowser<{
          buildId: string;
          offline: boolean;
          startupSelection: string;
          signedReason: string | null;
          wrapperLoaded: boolean;
          initializeResult: string;
          usesExperimental: boolean;
          evaluations: number;
          registry: ActiveBootResult["registry"];
          menu: ActiveBootResult["menu"] & { openedSpec: string | null };
        }>(
          session.client,
          `
          ${BOOTSTRAP_BROWSER_HELPERS}
          check(Services.io.offline === true, "disabled restart did not start offline");
          const currentDecision = decision();
          check(currentDecision.startupSelection === "legacy",
            "disabled restart startup selection: " + currentDecision.startupSelection);
          check(currentDecision.signedBundle.eligible === false &&
            currentDecision.signedBundle.reason === "user-disabled",
            "disabled restart gate: " + JSON.stringify(currentDecision.signedBundle));
          const initialized = bootstrap.initializeHubPanelMenuFeature();
          check(initialized === null,
            "disabled restart unexpectedly started the signed host");
          const win = firstWindow();
          check(bootstrap.usesExperimentalHubPanelMenu(win) === false,
            "disabled restart still uses the experimental HUB adapter path");
          check(hostModule.m0PayloadEvaluationsForTests() === 0,
            "disabled restart evaluated signed payload code");
          const menu = await observeHubMenu("disabled legacy restart", true);
          check(menu.count === 1 && menu.enabled === true && menu.fallback === null &&
            menu.openedSpec === "about:hub",
            "disabled restart did not restore the working legacy HUB menu: " + JSON.stringify(menu));
          const registryState = registryDiagnostics();
          check(registryState.connections === 0 && registryState.published === false,
            "disabled restart retained a signed registry owner: " + JSON.stringify(registryState));
          return {
            buildId: Services.appinfo.appBuildID,
            offline: Services.io.offline,
            startupSelection: currentDecision.startupSelection,
            signedReason: currentDecision.signedBundle.reason,
            wrapperLoaded: Components.utils.isESModuleLoaded(wrapperUri),
            initializeResult: initialized === null ? "null" : typeof initialized,
            usesExperimental: bootstrap.usesExperimentalHubPanelMenu(win),
            evaluations: hostModule.m0PayloadEvaluationsForTests(),
            registry: registryState,
            menu,
          };
          `,
        );
        assertEquals(disabled.buildId, lock.buildId);
        assertEquals(disabled.offline, true);
        assertEquals(disabled.startupSelection, "legacy");
        assertEquals(disabled.signedReason, "user-disabled");
        assertEquals(disabled.wrapperLoaded, false);
        assertEquals(disabled.initializeResult, "null");
        assertEquals(disabled.usesExperimental, false);
        assertEquals(disabled.evaluations, 0);
        assertEquals(disabled.registry.connections, 0);
        assertEquals(disabled.registry.published, false);
        assertEquals(disabled.menu.count, 1);
        assertEquals(disabled.menu.enabled, true);
        assertEquals(disabled.menu.fallback, null);
        assertEquals(disabled.menu.openedSpec, "about:hub");
      } finally {
        await quitSession(session);
      }
      assertEquals(
        await sha256File(statePath),
        journalBeforeDisabled,
        "disabled legacy restart must not rewrite the production journal",
      );
      console.log(
        "PASS disabled restart restores the legacy HUB menu without signed payload evaluation",
      );
      console.log(
        "All production signed HUB bootstrap acceptance checks passed.",
      );
    } finally {
      await fixture.cleanup();
    }
  } finally {
    await Deno.remove(work, { recursive: true }).catch(() => {});
  }
}

if (import.meta.main) {
  await main();
}
