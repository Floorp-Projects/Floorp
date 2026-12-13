// SPDX-License-Identifier: MPL-2.0

// UV-09. Linux test assembly only, without Vite or a distribution server.
// deno run -A tools/src/feature_host_signed_republish_acceptance.ts
import { assert, assertEquals } from "@std/assert";
import { encodeBase64Url } from "@std/encoding";
import { join } from "@std/path";
import { validateM3cSignedJournal } from "../../browser-features/modules/modules/feature-host/M3cSignedJournal.ts";
import {
  signFeaturePackage,
  verifySignedFeaturePackage,
} from "../../browser-features/modules/modules/feature-host/package/FeaturePackageVerifier.ts";
import { FINDBAR_PLACEMENT_DEFINITION } from "../../browser-features/packages/findbar-placement/catalog.ts";
import { PROJECT_ROOT } from "./defines.ts";
import {
  assertProcessRecoveryPlatform,
  buildTrace,
  killBrowser,
  launchBrowser,
  recordTrace,
  reservePort,
  writePrivateProfile,
} from "./hotfix_process_recovery.ts";

const { featureId, fixtures } = FINDBAR_PLACEMENT_DEFINITION;

// Only the public key and signed pinned fixtures leave this function.
async function packages() {
  const keyId = "signed-findbar-republish";
  const key = await crypto.subtle.generateKey("Ed25519", false, [
    "sign",
    "verify",
  ]) as CryptoKeyPair;
  const publicKey = encodeBase64Url(
    await crypto.subtle.exportKey("raw", key.publicKey),
  );
  const { hostSchema, hostBuildId, runtimeBuildIds, capabilities } =
    fixtures.v1.compatibility;
  const policy = {
    featureId,
    hostSchema,
    hostBuildId,
    runtimeBuildId: runtimeBuildIds[0],
    allowedCapabilities: capabilities,
    minimumReleaseSequence: 1,
    trustedKeys: [{ keyId, publicKey }],
  };
  async function sign(version: "v1" | "v2", releaseSequence: number) {
    const { source, digest, compatibility } = fixtures[version];
    const bytes = await signFeaturePackage(
      { featureId, version, releaseSequence, compatibility },
      source,
      keyId,
      key.privateKey,
    );
    const verified = await verifySignedFeaturePackage(bytes, policy);
    assertEquals(verified.manifest.sourceSha256, digest);
    return {
      bytes,
      metadata: {
        packageSha256: verified.packageSha256,
        sourceSha256: digest,
        version,
        releaseSequence,
      },
    };
  }
  return { policy, v1: await sign("v1", 1), v2: await sign("v2", 2) };
}

// The durable-write hook returns evidence to the external driver and stays
// suspended until SIGKILL. A reopen receives metadata but no package bytes.
const exercise = String.raw`
const { boot, nonce, launchId, profile, pid, buildID2, policy, v1, v2, bytes, original } = arguments[0];
const finish = arguments[arguments.length - 1];
const txId = "uv09-signed-update";
const checks = [], children = [], values = [];
function check(ok, label) {
  if (!ok) throw new Error(label);
  checks.push(label);
}
(async () => {
  const prefs = Services.prefs;
  const base = "resource://noraneko/modules/";
  check(Services.appinfo.processID === pid &&
    Services.dirsvc.get("ProfD", Components.interfaces.nsIFile).path === profile, "owned PID and profile");
  check(prefs.getStringPref("nora.startup.mode") === "test" &&
    !prefs.getBoolPref("nora.dev.allow_http_loader") &&
    !prefs.getBoolPref("nora.dev.findbar_placement_feature", false) &&
    Components.utils.isESModuleLoaded(base+"BrowserGlue.sys.mjs") &&
    ChromeUtils.importESModule(base+"NoranekoConstants.sys.mjs").NoranekoConstants.buildID2 === buildID2,
    "current test build without automatic Findbar or HTTP loader");
  const win = Services.wm.getMostRecentWindow("navigator:browser");
  await win.delayedStartupPromise;
  await win.SessionStore.promiseAllWindowsRestored;
  const { PrivateBrowsingUtils } = ChromeUtils.importESModule("resource://gre/modules/PrivateBrowsingUtils.sys.mjs");
  check(win.gBrowserInit.delayedStartupFinished && !PrivateBrowsingUtils.isWindowPrivate(win),
    "normal browser window ready");
  const load = name => ChromeUtils.importESModule(base+"feature-host/"+name+".sys.mjs");
  const { FINDBAR_PLACEMENT_DEFINITION: catalog, observeFindbarPlacement } = load("FindbarPlacement");
  const { m0PayloadEvaluationsForTests: count } = load("FeatureHost");
  const signed = load("M3cSignedExecution");
  check(policy.featureId === "findbar-placement" &&
    catalog.fixtures.v1.digest === v1.sourceSha256 && catalog.fixtures.v2.digest === v2.sourceSha256,
    "packaged catalog matches both signed sources");
  const commit = boot === "commit", interrupt = boot === "interrupt";
  const live = () => ChromeUtils.getAllDOMProcesses().filter(p =>
    p.canSend && /^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/.test(p.remoteType));
  async function exited(old) {
    const until = Date.now() + 8000;
    while (live().some(p => p.childID === old.childID) ||
      (await ChromeUtils.requestProcInfo()).children.some(p => p.childID === old.childID || p.pid === old.pid)) {
      if (Date.now() >= until) throw new Error("retired signed child still present");
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  async function verifyProcess(version) {
    const procs = live();
    check(procs.length === 1, "one attached policy child for " + version);
    const [proc] = procs;
    const row = (await ChromeUtils.requestProcInfo()).children.find(p => p.pid === proc.osPid);
    const health = await proc.getExistingActor("NRWindowPolicyProcess").sendQuery("Health");
    check(proc.osPid > 0 && proc.osPid !== pid && proc.childID > 0 && row?.childID === proc.childID &&
      row.type === "webIsolated" && proc.remoteType === "webIsolated="+row.origin &&
      row.windows.length === 0 && health === version, "dedicated healthy "+version+" child without tabs");
    const identity = { pid: proc.osPid, childID: proc.childID, health };
    children.push(identity);
    return identity;
  }
  const off = observeFindbarPlacement(win, value => values.push(value));
  const observed = (...items) => JSON.stringify(values) === JSON.stringify(items);
  const start = count();
  const evaluations = () => count() - start;
  check(!live().length && observed(null) && !!bytes === commit, "fresh process and registration state");
  const file = PathUtils.join(profile, "floorp-hotfix-signed-tests-v1", nonce, policy.featureId, "state.json");
  let writes = 0, expectedRevision = original?.expectedRevision;
  const result = snapshot => ({
    nonce, launchId, checks, snapshot, writes, children, values,
    evaluations: evaluations(), runtime: Services.appinfo.version,
  });
  const open = commit ? signed.createSignedFeatureHostForTests : signed.reopenSignedFeatureHostForTests;
  const host = await open(nonce, policy.featureId, true, {trustKind:"core-system-principal",policy}, {
    isolatedWindowPolicyForTests: true,
    async afterDurableWriteForTests(snapshot) {
      writes++;
      const outcome = snapshot.lastOutcome;
      if (outcome?.txId !== txId || outcome.status !== "committed_pending_publish") return;
      if (!(commit && snapshot.pending === null ||
          interrupt && snapshot.pending?.phase === "CANDIDATE_READY")) return;
      check(outcome.request.expectedRevision === expectedRevision && outcome.request.target === v2.packageSha256 &&
        outcome.request.op === "update" && snapshot.selectedDigest === v2.packageSha256,
        "interruption belongs to the original committed v2 update");
      if (commit) await exited(children[0]);
      await verifyProcess("v2");
      check(commit ? observed(null,"top",null) : observed(null),
        "no premature v2 publication at the durable boundary");
      finish(result(snapshot));
      await new Promise(() => {});
    },
  });
  const revision = () => host.diagnostics().revision;
  const stage = async item => {
    const entry = await host.stage(Uint8Array.from(bytes[item.version]));
    check(Object.keys(item).every(key => item[key] === entry[key]), "exact signed "+item.version+" metadata");
  };
  if (commit) {
    await stage(v1);
    check((await host.install("install",revision(),v1.packageSha256)).status === "succeeded" &&
      !evaluations() && !live().length && observed(null), "installation without activation");
    check((await host.enable("enable",revision())).status === "succeeded" &&
      host.diagnostics().selectedPackageSha256 === v1.packageSha256 &&
      host.diagnostics().selectedHealth === "verified" && observed(null,"top"), "verified v1 active");
    await verifyProcess("v1");
    await stage(v2);
    check(evaluations() === 1 && observed(null,"top"), "staging did not activate v2");
    expectedRevision = revision();
    await host.update(txId,expectedRevision,v2.packageSha256);
    throw new Error("missed committed_pending_publish");
  }
  if (interrupt) throw new Error("missed v2 republication fence");
  const state = host.diagnostics();
  const outcome = host.queryOutcome(txId);
  check(state.selectedPackageSha256 === v2.packageSha256 && state.selectedHealth === "verified" &&
    state.rollback?.packageSha256 === v1.packageSha256 && outcome.txId === txId &&
    outcome.selectedVersion === v2.packageSha256, "committed signed v2 retained with v1 rollback");
  let published;
  if (boot === "publish") {
    const before = await IOUtils.readUTF8(file);
    published = JSON.parse(before).lifecycle;
    check(!state.blocked && state.desiredEnabled && outcome.status === "succeeded" &&
      !published.pending && !published.attempt && host.windowIdsForTests().length === 1 &&
      observed(null,"browser-default") && evaluations() === 1, "one v2 recovery and publication");
    const liveV2 = await verifyProcess("v2");
    const beforeWrites = writes;
    const replay = await host.update(txId,expectedRevision,v2.packageSha256);
    const same = await verifyProcess("v2");
    check(replay.status === "succeeded" && replay.selectedVersion === v2.packageSha256 &&
      writes === beforeWrites && before === await IOUtils.readUTF8(file) &&
      same.childID === liveV2.childID && same.pid === liveV2.pid && evaluations() === 1 &&
      observed(null,"browser-default"), "original transaction replay reuses child without side effects");
    check((await host.disable("disable",revision())).status === "succeeded" &&
      !host.diagnostics().desiredEnabled && observed(null,"browser-default",null), "one removal on disable");
    await exited(liveV2);
  } else {
    const disabled = boot === "disabled";
    check(disabled ? !state.desiredEnabled && !state.blocked && outcome.status === "succeeded" :
      state.blocked && outcome.status === "failed_quarantined", "disabled or quarantined intent");
    check(writes === (boot === "quarantine" ? 1 : 0) && observed(null) && !evaluations(),
      "no retry loop or transient evaluation");
  }
  check(!host.windowIdsForTests().length && !live().length, "no remaining window or process owner");
  await host.close();
  off();
  check(host.cleanupDiagnosticsForTests().proven, "verified signed host cleanup");
  return { ...result((await IOUtils.readJSON(file)).lifecycle), outcome, published };
})().then(finish, error => finish({ nonce, launchId, checks, children, values, error: String(error) }));
`;

if (import.meta.main) {
  assertProcessRecoveryPlatform(Deno.build.os);
  const nonce = crypto.randomUUID();
  const dir = join(PROJECT_ROOT, "_dist", "feature-signed-republish-" + nonce);
  await Deno.mkdir(dir, { mode: 0o700 });
  const port = reservePort();
  let server = reservePort();
  while (server === port) server = reservePort();
  const trace = await buildTrace(nonce, port, server);
  const path = join(dir, "trace.json");
  console.log(path);
  try {
    const buildID2 =
      (await Deno.readTextFile(join(PROJECT_ROOT, "_dist", "buildid2"))).trim();
    assert(buildID2);
    const { policy, v1, v2 } = await packages();
    assertEquals(policy.runtimeBuildId, trace.runtimeExpectedBuildId);
    let launchId = 0;
    for (
      const steps of [
        ["commit", "publish", "disabled"],
        ["commit", "interrupt", "quarantine", "blocked"],
      ]
    ) {
      const profile = join(dir, "profile-" + steps[1]);
      await writePrivateProfile(profile, port, server);
      const file = join(
        profile,
        "floorp-hotfix-signed-tests-v1",
        nonce,
        featureId,
        "state.json",
      );
      let previous: Uint8Array | undefined;
      let original: unknown;
      for (const boot of steps) {
        const commit = boot === "commit";
        const interrupt = boot === "interrupt";
        const launch = await launchBrowser(
          profile,
          port,
          ++launchId,
          dir,
          trace.runtimeExpectedBuildId,
        );
        const pid = launch.root.pid;
        trace.runtimeBuildId = launch.buildId;
        const scenario: Record<string, unknown> = {
          boot,
          launchId,
          pid,
          profile,
          buildID2,
          environment: Deno.build.target,
          mode: "test",
        };
        trace.scenarios.push(scenario);
        let before: Uint8Array;
        let live: number | undefined;
        try {
          await launch.client.send("WebDriver:SetTimeouts", { script: 45000 });
          const { value } = await launch.client.sendWithTimeout(
            "WebDriver:ExecuteAsyncScript",
            {
              script: exercise,
              args: [{
                boot,
                nonce,
                launchId,
                pid,
                profile,
                buildID2,
                policy,
                v1: v1.metadata,
                v2: v2.metadata,
                original: original ?? null,
                bytes: commit ? { v1: [...v1.bytes], v2: [...v2.bytes] } : null,
              }],
            },
            50000,
          );
          Object.assign(scenario, value);
          assertEquals(value.nonce, nonce);
          assertEquals(value.launchId, launchId);
          assert(!value.error, boot + " " + value.error);
          assert(value.checks.length > 0);
          for (const id of value.checks) {
            trace.assertions.push({ id, detail: boot, passed: true });
          }
          assertEquals(await Deno.realPath(file), file);
          before = await Deno.readFile(file);
          const journal = validateM3cSignedJournal(
            JSON.parse(new TextDecoder().decode(before)),
            featureId,
          );
          assertEquals(journal.lifecycle, value.snapshot);
          assertEquals(journal.highWater, {
            packageSha256: v2.metadata.packageSha256,
            releaseSequence: 2,
          });
          assertEquals(journal.packages.length, 2);
          for (const { bytes, metadata } of [v1, v2]) {
            assertEquals(
              journal.packages.find((p) =>
                p.packageSha256 === metadata.packageSha256
              ),
              metadata,
            );
            const cached = join(
              profile,
              "floorp-signed-package-cache-v1",
              "tests",
              nonce,
              featureId,
              metadata.packageSha256,
            );
            assertEquals(await Deno.realPath(cached), cached);
            assertEquals(await Deno.readFile(cached), bytes);
          }
          const state = value.snapshot;
          const digest = v2.metadata.packageSha256;
          const disabled = boot === "publish" || boot === "disabled";
          assertEquals(state.selectedVersion, digest);
          assertEquals(state.selectedDigest, digest);
          assertEquals(state.selectedHealth, "verified");
          assertEquals(
            state.selectedHealthBuild.runtimeBuildId,
            launch.buildId,
          );
          assertEquals(state.rollbackVersion, v1.metadata.packageSha256);
          assertEquals(state.rollbackDigest, v1.metadata.packageSha256);
          assertEquals(state.desiredEnabled, !disabled);
          assertEquals(
            value.evaluations,
            commit ? 2 : interrupt || boot === "publish" ? 1 : 0,
          );
          if (commit) original = state.lastOutcome.request;
          const outcome = disabled ? value.outcome : state.lastOutcome;
          assertEquals(outcome.txId, "uv09-signed-update");
          assertEquals(outcome.request, original);
          assertEquals(outcome.request.op, "update");
          assertEquals(outcome.request.target, digest);
          assertEquals(outcome.selectedVersion, digest);
          if (commit || interrupt) {
            live = value.children.at(-1).pid;
            assertEquals(outcome.status, "committed_pending_publish");
            assertEquals(state.attempt.attemptedDigests, [digest]);
            assertEquals(state.attempt.rejectedDigests, []);
            assertEquals(state.attempt.request, original);
            if (interrupt) {
              assertEquals(state.pending.phase, "CANDIDATE_READY");
              assertEquals(state.pending.targetDigest, digest);
              assertEquals(state.pending.request, original);
            }
          } else if (disabled) {
            assertEquals(outcome.status, "succeeded");
            assertEquals(state.lastOutcome.txId, "disable");
            assertEquals(state.lastOutcome.status, "succeeded");
            assertEquals(state.attempt, null);
            assertEquals(state.blockedReason, null);
            if (boot === "publish") {
              assertEquals(value.published.lastOutcome, outcome);
            }
          } else {
            assertEquals(outcome.status, "failed_quarantined");
            assertEquals(state.blockedReason, "publication-retry-interrupted");
          }
          if (!interrupt) assertEquals(state.pending, null);
          if (boot === "disabled" || boot === "blocked") {
            assertEquals(before, previous);
          }
        } finally {
          const killed = await killBrowser(launch);
          scenario.exit = killed.exit;
          scenario.portClosed = killed.portClosed;
          assertEquals(killed.exit.signal, "SIGKILL");
          assert(killed.portClosed);
          if (live !== undefined) {
            assert(
              killed.processes.some((p) => p.pid === live),
              "interrupted real signed policy child",
            );
          }
        }
        previous = await Deno.readFile(file);
        assertEquals(previous, before);
        await Deno.writeFile(
          join(dir, "journal-after-kill-" + launchId + ".json"),
          previous,
          {
            createNew: true,
            mode: 0o600,
          },
        );
        trace.assertions.push({
          id:
            "signed cache, high-water, selection and transaction verified across SIGKILL",
          detail: boot,
          passed: true,
        });
        await recordTrace(path, trace);
      }
    }
    console.log("Passed", trace.assertions.length, "checks");
  } catch (error) {
    trace.failure = String(error);
    throw error;
  } finally {
    await recordTrace(path, trace);
  }
}
