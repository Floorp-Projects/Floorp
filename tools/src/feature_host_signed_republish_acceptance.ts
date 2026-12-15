// SPDX-License-Identifier: MPL-2.0

// UV-09. Linux test assembly only, without Vite or a distribution server.
// deno run -A tools/src/feature_host_signed_republish_acceptance.ts
// UV-09/11. --publication-cleanup compares confirmed and failed withdrawal
// after signed publication throws, including replay, close and two reopens.
// UV-08. Add --update-phases for the signed pre-commit interruption matrix.
// UV-09/13/22. Add --reenable-fallback to withdraw only v2's QA signer
// after committing an enable and interrupt the resulting v1 reservation.
// UV-13/15. Add --uncertain-disable to interrupt a signed disable after replacement.
// UV-15/18. --create-collision races actual exclusive creates with synthetic
// prefixes during v2 staging and PREPARED while the v1 child is still active,
// then during rollback and disable with v2 running after a restart.
// --full-device sends just those four writes to Linux /dev/full instead.
// --enospc uses two private 4 MiB FUSE volumes and the original destinations.
// It needs the same unprivileged Linux setup as the storage fault runner.
// --short-write submits only a prefix to the real IOUtils writer and
// passes its returned byte count back to Core. This simulates a successful
// short write. It does not measure a kernel or device fault.
// --mismatched-write flushes the full length with one different byte.
// Neither case exercises directory creation on a full volume.
// UV-18. Add --stalled-close to close while a signed PREPARED disable is held.
// Add --stalled-read or --rejected-read to delay signed recovery until after
// its deadline, then finish the original journal read with bytes or an error.
// --stalled-package / --rejected-package do the same during cache verification.
// --stalled-package also revokes and restores trial mode during each read-only
// lookup of a restaged v1 before installing or evaluating any package.
// --stalled-lookup revokes permission during v1 install, then holds the
// signed v2 file lookup before the first byte read on recovery.
// --stalled-temp, --stalled-move and --stalled-final hold a recovery write
// before replacement, after submission, or after actual window publication.
// --stalled-detach also fails cleanup in a second window during the final write.
// --stalled-create, --stalled-create-temp and --rejected-create delay initial
// empty journal replacement, its temporary file, and a write failure.
// --stalled-create-cleanup holds root removal after initial journal failure.
// Add --stalled-disable or --queued-disable to bound just the caller's wait
// during a durable stop or behind an earlier transaction, respectively.
import { assert, assertEquals, assertRejects } from "@std/assert";
import { encodeBase64Url } from "@std/encoding";
import { join } from "@std/path";
import {
  checkFullDevice,
  mountJournal,
  observeSignedCapacity,
  storageMode,
} from "./feature_host_enospc.ts";
import { validateM3cSignedJournal } from "../../browser-features/modules/modules/feature-host/M3cSignedJournal.ts";
import {
  FeaturePackageError,
  signFeaturePackage,
  verifySignedFeaturePackage,
} from "../../browser-features/modules/modules/feature-host/package/FeaturePackageVerifier.ts";
import { FINDBAR_PLACEMENT_DEFINITION } from "../../browser-features/packages/findbar-placement/catalog.ts";
import { PROJECT_ROOT } from "./defines.ts";
import { signedTrialInputs } from "./feature_host_trial_inputs.ts";
import {
  assertProcessRecoveryPlatform,
  buildTrace,
  killBrowser,
  recordTrace,
  reservePort,
  writePrivateProfile,
} from "./hotfix_process_recovery.ts";
import { launchFeatureBrowser } from "./feature_host_qa_environment.ts";

const { featureId, fixtures } = FINDBAR_PLACEMENT_DEFINITION;

// Only the public key and signed pinned fixtures leave this function.
export async function signedFindbarPackages() {
  return await findbarFixtures(false);
}

async function findbarFixtures(separateSigners: boolean) {
  async function signer(keyId: string) {
    const key = await crypto.subtle.generateKey("Ed25519", false, [
      "sign",
      "verify",
    ]) as CryptoKeyPair;
    const publicKey = encodeBase64Url(
      await crypto.subtle.exportKey("raw", key.publicKey),
    );
    return { trusted: { keyId, publicKey }, privateKey: key.privateKey };
  }
  const first = await signer("signed-findbar-republish");
  const second = separateSigners ? await signer("signed-findbar-v2") : first;
  const { hostSchema, hostBuildId, runtimeBuildIds, capabilities } =
    fixtures.v1.compatibility;
  const policy = {
    featureId,
    hostSchema,
    hostBuildId,
    runtimeBuildId: runtimeBuildIds[0],
    allowedCapabilities: capabilities,
    minimumReleaseSequence: 1,
    trustedKeys: separateSigners
      ? [first.trusted, second.trusted]
      : [first.trusted],
  };
  async function sign(version: "v1" | "v2", releaseSequence: number) {
    const { source, digest, compatibility } = fixtures[version];
    const key = version === "v1" ? first : second;
    const bytes = await signFeaturePackage(
      { featureId, version, releaseSequence, compatibility },
      source,
      key.trusted.keyId,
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

// Interruption hooks stay suspended until SIGKILL. The close test releases
// its disable hook only after checking the child. Reopens receive no bytes.
const exercise = String.raw`
const { boot, boundary, readFault, createFault, createCollision, fullDevice, enospc, shortWrite, mismatchedWrite, nonce, launchId, profile, pid, buildID2, policy, v1, v2, bytes, original } = arguments[0];
const finish = arguments[arguments.length - 1];
const txId = boundary ? "uv08-signed-update" : "uv09-signed-update";
const enableId = "uv09-signed-reenable";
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
  const update = boot === "update", fallback = boot === "fallback";
  const reenable = boot === "reenable", reserve = boot === "reserve";
  const resumed = boot === "resume" || boot === "resumed";
  const stallClose = boot === "stalled-close";
  const stallDisable = boot === "stalled-disable";
  const queueDisable = boot === "queued-disable";
  const holdStop = stallClose || stallDisable;
  const heldTx = queueDisable ? txId : holdStop ? "disable" : null;
  const entered = heldTx && Promise.withResolvers();
  const gate = heldTx && Promise.withResolvers();
  const failedPublish = boot === "refuse-publish" || boot === "refuse-undo";
  const creating = failedPublish || commit || update || queueDisable || reenable;
  async function expectUnconfirmed(stopping, started) {
    let timer;
    try {
      const watchdog = new Promise((_, reject) => {
        timer = win.setTimeout(() => reject(new Error("no signed disable response within 15 s")),15000);
      });
      const code = await Promise.race([stopping,watchdog]);
      const elapsed = ChromeUtils.now() - started;
      check(code === "disable-unconfirmed" && Math.ceil(elapsed) >= 10000 && elapsed < 15000,
        "signed disable unconfirmed after "+Math.round(elapsed)+" ms");
    } finally {
      win.clearTimeout(timer);
    }
  }
  const live = () => ChromeUtils.getAllDOMProcesses().filter(p =>
    p.canSend && /^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/.test(p.remoteType));
  async function exited(old) {
    const until = Date.now() + 8000;
    while (live().some(p => p.childID === old.childID) ||
      (await ChromeUtils.requestProcInfo()).children.some(p => p.childID === old.childID || p.pid === old.pid) ||
      ((heldTx || failedPublish) && await IOUtils.exists("/proc/"+old.pid))) {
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
  check(!live().length && observed(null) && !!bytes === creating, "fresh process and registration state");
  const file = PathUtils.join(profile, "floorp-hotfix-signed-tests-v1", nonce, policy.featureId, "state.json");
  let writes = 0, expectedRevision = original?.expectedRevision;
  const result = snapshot => ({
    nonce, launchId, checks, snapshot, writes, children, values,
    evaluations: evaluations(), runtime: Services.appinfo.version,
  });
  let open = creating ? signed.createSignedFeatureHostForTests : signed.reopenSignedFeatureHostForTests;
  let expiredDataReads = 0, freshDataReads = 0;
  const startHost = (held = false, testId = nonce) => open(testId, policy.featureId, true, {trustKind:"core-system-principal",policy}, {
    isolatedWindowPolicyForTests: true,
    ...(held && createFault === "stalled-create-cleanup" ? {failInitialJournalForTests:true} : {}),
    readFindbarDataForTests: boot === "publish" && readFault ? async () => {
      if (held) expiredDataReads++;
      else freshDataReads++;
      return null;
    } : undefined,
    async afterDurableWriteForTests(snapshot) {
      writes++;
      if (reenable || reserve) {
        const {lastOutcome:receipt,pending,attempt}=snapshot;
        if (receipt?.txId!==enableId || receipt.status!=="committed_pending_publish") return;
        check(snapshot.desiredEnabled && snapshot.selectedDigest===v2.packageSha256 &&
          snapshot.rollbackDigest===v1.packageSha256 && receipt.request.op==="enable" &&
          receipt.request.expectedRevision===expectedRevision && receipt.request.target===null &&
          attempt.originTxId===enableId && attempt.attemptedDigests.join()===v2.packageSha256 &&
          !attempt.rejectedDigests.length,"committed re-enable retains v2 and the original attempt");
        if (reenable) {
          const fresh=await verifyProcess("v2");
          check(!pending && fresh.childID!==children[1].childID && evaluations()===3 &&
            observed(null,"top",null,"browser-default",null),
            "fresh v2 re-enable committed before its placement is published");
        } else {
          check(writes===1 && pending?.txId===enableId && pending.phase==="OLD_STOPPED" &&
            pending.before.desiredEnabled && pending.targetDigest===v1.packageSha256 &&
            attempt.targetDigest===v1.packageSha256 && !evaluations() && !live().length &&
            observed(null),"v2 signer withdrawn, verified v1 reserved before any evaluation");
        }
        finish(result(snapshot));
        await new Promise(() => {});
      }
      if (heldTx && snapshot.pending?.txId === heldTx && snapshot.pending.phase === "PREPARED") {
        entered.resolve(snapshot);
        await gate.promise;
        return;
      }
      if (boundary) {
        const pending = snapshot.pending;
        const phase = fallback ? "CANDIDATE_READY" : boundary;
        if (!(update || fallback) || pending?.txId !== txId || pending.phase !== phase) return;
        check(pending.op === "update" && pending.request.expectedRevision === expectedRevision &&
          pending.request.target === v2.packageSha256 && snapshot.selectedDigest === v1.packageSha256 &&
          pending.targetDigest === (fallback ? v1 : v2).packageSha256,
          "original signed update fenced at " + phase);
        if (fallback) {
          await verifyProcess("v1");
          check(observed(null), "fallback v1 ready without publication");
        } else if (phase === "PREPARED") {
          const same = await verifyProcess("v1");
          check(same.pid === children[0].pid && same.childID === children[0].childID &&
            observed(null,"top"), "PREPARED retains original v1 child and placement");
        } else {
          await exited(children[0]);
          check(observed(null,"top",null), "v1 placement removed once, v2 not published");
          if (phase === "OLD_STOPPED") {
            check(!live().length, "no child between v1 exit and v2 activation");
          } else {
            const candidate = await verifyProcess("v2");
            check(candidate.pid !== children[0].pid && candidate.childID !== children[0].childID,
              "candidate v2 has its own process");
          }
        }
        finish(result(snapshot));
        await new Promise(() => {});
      }
      const outcome = snapshot.lastOutcome;
      if (outcome?.txId !== txId || outcome.status !== "committed_pending_publish") return;
      if (failedPublish && !snapshot.pending) {
        await exited(children[0]);
        const candidate = await verifyProcess("v2");
        check(candidate.pid !== children[0].pid && candidate.childID !== children[0].childID &&
          snapshot.selectedDigest === v2.packageSha256 && observed(null,"top",null),
          "committed signed v2 has its own healthy process before publication");
        return;
      }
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
  async function stallWrite() {
    const detach = boot === "stalled-detach";
    const final = boot === "stalled-final" || detach, moving = boot === "stalled-move";
    const originalBytes = await IOUtils.readUTF8(file);
    const io = Components.utils.getGlobalForObject(open).IOUtils;
    const write = Object.getOwnPropertyDescriptor(io,"write");
    const move = Object.getOwnPropertyDescriptor(io,"move");
    const gate = Promise.withResolvers(), settled = Promise.withResolvers();
    const peerValues = [];
    let peer, unsubscribe, failedDetach = false, retiredBeforeDeadline = false;
    let temps = 0, moves = 0, held = false, timer, child;
    const refuse = async () => {
      try { await startHost(); } catch (error) { return error.code; }
      throw new Error("unexpected success while signed write held");
    };
    try {
      if (detach) {
        peer = win.OpenBrowserWindow();
        await new Promise(resolve => {
          const ready = (subject) => {
            if (subject !== peer) return;
            Services.obs.removeObserver(ready,"browser-delayed-startup-finished");
            resolve();
          };
          Services.obs.addObserver(ready,"browser-delayed-startup-finished");
          if (peer.gBrowserInit?.delayedStartupFinished) ready(peer);
        });
        unsubscribe = observeFindbarPlacement(peer,value => {
          peerValues.push(value);
          if (value===null && peerValues.length===3) {
            failedDetach = true;
            throw new Error("trial window removal failed");
          }
        });
      }
      Object.defineProperty(io,"write",{...write,value:async function(path) {
        const receipt = await write.value.apply(io,arguments);
        if (path === file+".tmp" && ++temps === (final ? 3 : 1) && !moving) {
          if (final) {
            child = await verifyProcess("v2");
            check(observed(null,"browser-default"),"placement live at the final write");
            if (detach) {
              check(JSON.stringify(peerValues)===JSON.stringify([null,"browser-default"]),
                "second normal window published by the same child");
              peer.close();
              await exited(child);
              retiredBeforeDeadline = peer.closed && failedDetach && observed(null,"browser-default",null) &&
                peerValues.length===3 && temps===3 && moves===2 && ChromeUtils.now()-started < 30000;
            }
          }
          held = true;
          await gate.promise;
          settled.resolve();
        }
        return receipt;
      }});
      Object.defineProperty(io,"move",{...move,value:async function(from,to) {
        if (from === file+".tmp" && to === file && ++moves === 1 && moving) {
          held = true;
          await gate.promise;
          const receipt = await move.value.apply(io,arguments);
          settled.resolve();
          return receipt;
        }
        return move.value.apply(io,arguments);
      }});
      const started = ChromeUtils.now();
      const watchdog = new Promise((_, reject) => {
        timer = win.setTimeout(() => reject(new Error("signed write pending after 38 s, temps="+temps+" moves="+moves)),38000);
      });
      const code = await Promise.race([refuse(),watchdog]);
      const elapsed = ChromeUtils.now()-started;
      if (detach) check(retiredBeforeDeadline,
        "failed second-window cleanup revokes the first window and child before the deadline");
      check(held && code === "recovery-deadline" && Math.ceil(elapsed) >= 30000 && elapsed < 38000,
        "signed "+boot+" expired after "+Math.round(elapsed)+" ms ("+code+")");
      if (final) await exited(child);
      const saved = await IOUtils.readUTF8(file);
      const candidate = await IOUtils.readUTF8(file+".tmp");
      const pending = JSON.parse(candidate).lifecycle;
      check(final ? pending.lastOutcome.status === "succeeded" && !pending.pending &&
        JSON.parse(saved).lifecycle.pending.phase === "CANDIDATE_READY" && observed(null,"browser-default",null) :
        pending.pending.phase === "OLD_STOPPED" && saved === originalBytes && observed(null),
        "only the previous signed state is durable, no placement remains");
      const idle = () => !live().length && writes === (final ? 2 : 0) && temps === writes + 1 &&
        moves === writes + Number(moving) && evaluations() === Number(final);
      check(await refuse() === "owner-active" && idle() && await IOUtils.readUTF8(file) === saved,
        "writer has exclusive ownership without a live child or compensation");
      gate.resolve();
      await settled.promise;
      await new Promise(resolve => Services.tm.dispatchToMainThread(resolve));
      const after = await IOUtils.readUTF8(file);
      check(idle() && after === (moving ? candidate : saved) &&
        (final ? observed(null,"browser-default",null) : observed(null)),
        "only a move already submitted can land after expiry");
      if (detach) check(await refuse() === "owner-active" && idle() &&
        await IOUtils.readUTF8(file) === saved && peerValues.length === 3,
        "unproven cleanup refuses a fresh owner even after the writer drains");
      return result(JSON.parse(after).lifecycle);
    } finally {
      gate.resolve();
      win.clearTimeout(timer);
      Object.defineProperty(io,"move",move);
      Object.defineProperty(io,"write",write);
      unsubscribe?.();
      if (peer && !peer.closed) peer.close();
    }
  }
  if (["stalled-temp","stalled-final","stalled-move","stalled-detach"].includes(boot)) return await stallWrite();
  async function stallRead() {
    const before = await IOUtils.readUTF8(file);
    const lookup = readFault === "stalled-lookup";
    const packageRead = lookup || readFault.endsWith("-package");
    const pathToHold = packageRead ? PathUtils.join(profile,"floorp-signed-package-cache-v1",
      "tests",nonce,policy.featureId,v2.packageSha256) : file;
    const io = Components.utils.getGlobalForObject(open).IOUtils;
    const read = Object.getOwnPropertyDescriptor(io,"read");
    const storage = lookup && load("package/FeaturePackageCacheStorage").GeckoFeaturePackageCacheStorage.prototype;
    const inspect = lookup && Object.getOwnPropertyDescriptor(storage,"inspect");
    const gate = Promise.withResolvers();
    let probes = 0, reads = 0, drained = false, timer;
    const unchanged = async () => (lookup ? probes === 1 && reads === 0 : reads === 1) &&
      writes === 0 && !evaluations() &&
      !live().length && observed(null) && await IOUtils.readUTF8(file) === before;
    const refusal = async () => {
      try { await startHost(true); } catch (error) { return error.code; }
      throw new Error("unexpected signed recovery before retry");
    };
    try {
      if (lookup) Object.defineProperty(storage,"inspect",{...inspect,value:async function(name) {
        const entry = await inspect.value.call(this,name);
        if (name === v2.packageSha256 && PathUtils.join(this.root.path,name) === pathToHold) {
          if (++probes !== 1 || entry?.kind !== "file") throw new Error("expected one v2 file lookup");
          await gate.promise;
          drained = true;
        }
        return entry;
      }});
      Object.defineProperty(io,"read",{...read, value:async function(path,opts) {
        if (path === pathToHold && opts?.maxBytes === (packageRead ? 1048577 : 262145)) {
          if (++reads !== 1) throw new Error("repeated signed recovery read");
          const bytes = await read.value.call(io,path,opts);
          await gate.promise;
          drained = true;
          if (readFault.startsWith("rejected-")) throw new Error("late signed read failure");
          return bytes;
        }
        return read.value.apply(io,arguments);
      }});
      const started = ChromeUtils.now();
      const deadline = new Promise((_, reject) => {
        timer = win.setTimeout(() => reject(new Error("signed opening still pending after 38 s, reads="+reads)),38000);
      });
      const code = await Promise.race([refusal(),deadline]);
      const elapsed = ChromeUtils.now() - started;
      check(code === "recovery-deadline" && Math.ceil(elapsed) >= 30000 && elapsed < 38000 &&
        !drained && await unchanged(),"signed "+readFault+" expired after "+Math.round(elapsed)+" ms ("+code+")");
      check(await refusal() === "owner-active" && await refusal() === "owner-active" && await unchanged(),
        "two retries refused without a second read while the signed owner drains");
      gate.resolve();
      await new Promise(resolve => Services.tm.dispatchToMainThread(resolve));
      if (lookup) check(drained && reads === 0,"expired signed v2 lookup stops before reading (reads="+reads+")");
      check(drained && await unchanged(),"late "+readFault+" cannot write, evaluate, start or publish");
    } finally {
      gate.resolve();
      win.clearTimeout(timer);
      Object.defineProperty(io,"read",read);
      if (lookup) Object.defineProperty(storage,"inspect",inspect);
    }
  }
  async function delayCreate() {
    const rejected = createFault === "rejected-create";
    const lateTemp = createFault === "stalled-create-temp";
    const cleanup = createFault === "stalled-create-cleanup";
    const io = Components.utils.getGlobalForObject(open).IOUtils;
    const op = cleanup ? "remove" : rejected || lateTemp ? "write" : "move";
    const original = Object.getOwnPropertyDescriptor(io,op);
    const gate = Promise.withResolvers();
    let pending = 0, timer, released = false;
    const refuse = async (held = false) => {
      try { await startHost(held); } catch (error) { return error.code; }
      throw new Error("unexpected success while signed creation held");
    };
    try {
      Object.defineProperty(io,op,{...original,value:async function(from,to) {
        if (cleanup ? from === PathUtils.parent(file) : from === file+".tmp" && (op === "write" || to === file)) {
          if (++pending !== 1) throw new Error("unexpected second initialization");
          const written = lateTemp ? await original.value.apply(io,arguments) : null;
          await gate.promise;
          released = true;
          if (rejected) throw new Error("late write rejection");
          if (lateTemp) return written;
        }
        return original.value.apply(io,arguments);
      }});
      const started = ChromeUtils.now();
      const watchdog = new Promise((_, reject) => {
        timer = win.setTimeout(() => reject(new Error("signed creation pending after 38 s, submitted="+pending)),38000);
      });
      const code = await Promise.race([refuse(cleanup),watchdog]);
      const elapsed = ChromeUtils.now()-started;
      check(code === "recovery-deadline" && Math.ceil(elapsed) >= 30000 && elapsed < 38000 &&
        !released && pending === 1,createFault+" expired after "+Math.round(elapsed)+" ms ("+code+")");
      check(await refuse() === "owner-active" && !await IOUtils.exists(file) &&
        await IOUtils.exists(file+".tmp") === !(rejected || cleanup) && !writes && !evaluations() && !live().length && observed(null),
        "no premature signed receipt or second creator");
      if (cleanup) {
        const cache = PathUtils.join(profile,"floorp-signed-package-cache-v1","tests",nonce,policy.featureId);
        check(!(await IOUtils.getChildren(PathUtils.parent(file))).length && await IOUtils.exists(cache),
          "partial journal and cache roots still owned while cleanup is held");
      }
      open = signed.reopenSignedFeatureHostForTests;
      check(await refuse() === "owner-active","no reopen during partial creation");
    } finally {
      win.clearTimeout(timer);
      Object.defineProperty(io,op,original);
      gate.resolve();
    }
    if (rejected || lateTemp || cleanup) open = signed.createSignedFeatureHostForTests;
    const host = await retryWhenDrained();
    if (cleanup) check(await refuse() === "owner-active","replacement creator has sole ownership after cleanup");
    const journal = await IOUtils.readJSON(file);
    const state = journal.lifecycle;
    check(pending === 1 && released && state.stateRevision === 0 && !state.selectedVersion &&
      !state.pending && !state.attempt && !state.desiredEnabled && !journal.highWater && !journal.packages.length &&
      !await IOUtils.exists(file+".tmp") && !live().length && !evaluations() && !writes && observed(null),
      cleanup ? "recreated cleanly after delayed partial cleanup" :
      rejected || lateTemp ? "recreated cleanly after failed first write" : "reopened only the original empty journal");
    return host;
  }
  async function competingFirstJournal() {
    const id=Services.uuid.generateUUID().toString().slice(1,-1);
    const root=PathUtils.join(profile,"floorp-hotfix-signed-tests-v1",id,policy.featureId);
    const record=PathUtils.join(root,"state.json"), temp=record+".tmp";
    const io=Components.utils.getGlobalForObject(open).IOUtils;
    const move=Object.getOwnPropertyDescriptor(io,"move");
    const other=JSON.stringify({schemaVersion:0,featureId:policy.featureId});
    let attempts=0, candidate, code;
    const create=async()=> {
      try { await startHost(false,id); } catch(error) { return error.code; }
      throw new Error("first installation overwrote a competing journal");
    };
    check(!await IOUtils.exists(root),"no journal before signed create race");
    try {
      Object.defineProperty(io,"move",{...move,value:async function(from,to) {
        if (from!==temp || to!==record) return move.value.apply(io,arguments);
        candidate=await IOUtils.readUTF8(temp);
        check(++attempts===1 && !await IOUtils.exists(record) &&
          JSON.parse(candidate).lifecycle.stateRevision===0,
          "empty signed journal is staged before the competing create");
        // A different writer wins after the final layout check. Only the
        // move itself can still protect the newly occupied destination.
        await IOUtils.writeUTF8(record,other,{mode:"create",flush:true});
        return move.value.apply(io,arguments);
      }});
      code=await create();
    } finally {
      Object.defineProperty(io,"move",move);
    }
    check(attempts===1 && code==="operation-failed" && await create()==="owner-active" &&
      await IOUtils.readUTF8(record)===other && await IOUtils.readUTF8(temp)===candidate &&
      !writes && !evaluations() && !live().length && observed(null),
      "retain the competing journal and our stage with no execution or second writer ("+code+")");
  }
  async function interruptedCreate(size, changed) {
    // A different test root holds the deliberately mismatched file. It
    // must not be removed, retried or confused with our own partial write.
    const id = changed ? Services.uuid.generateUUID().toString().slice(1,-1) : nonce;
    const root = PathUtils.join(profile, "floorp-hotfix-signed-tests-v1", id, policy.featureId);
    const cache = PathUtils.join(profile, "floorp-signed-package-cache-v1","tests",id,policy.featureId);
    const record = PathUtils.join(root,"state.json"), temp = record+".tmp";
    const io = Components.utils.getGlobalForObject(open).IOUtils;
    const write = Object.getOwnPropertyDescriptor(io,"write");
    const create = async () => {
      try { await startHost(false,id); } catch (error) { return error.code; }
      throw new Error("a partial initial write must not publish a host");
    };
    let attempts=0, written, prefix, code;
    check(!await IOUtils.exists(root) && !await IOUtils.exists(cache),"fresh signed root for "+size+" bytes, changed="+changed);
    try {
      Object.defineProperty(io,"write",{...write,value:async function(path,data,options) {
        if (path!==temp) return write.value.apply(io,arguments);
        const initial=JSON.parse(new win.TextDecoder().decode(data));
        check(++attempts===1 && options.mode==="create" && options.flush &&
          initial.featureId===policy.featureId && initial.lifecycle.stateRevision===0 &&
          !initial.highWater && !initial.packages.length && (size===null || data.length>size),
          "fault targets only the first empty journal");
        size ??= data.length;
        prefix=data.slice(0,size);
        if (changed) prefix[0]^=1;
        written=await write.value.call(io,path,prefix,options);
        return written;
      }});
      code = await create();
    } finally {
      Object.defineProperty(io,"write",write);
    }
    check(attempts===1 && written===size && code==="operation-failed" && !await IOUtils.exists(record) &&
      !live().length && !evaluations() && !writes && observed(null),
      "first write of "+size+" bytes fails before installation ("+written+", "+code+")");
    if (changed) {
      const retained=await IOUtils.read(temp);
      check(retained.length===size && retained.every((b,i)=>b===prefix[i]) &&
        await create()==="owner-active" && !await IOUtils.exists(record),
        "mismatched temporary bytes are retained and the second writer is refused");
    } else {
      check(!await IOUtils.exists(root) && !await IOUtils.exists(cache),
        "remove only our confirmed initial prefix and empty roots after "+size+" bytes");
    }
  }
  async function recover() {
    if (commit && createCollision) await competingFirstJournal();
    if (commit && mismatchedWrite) await interruptedCreate(null,true);
    if (commit && shortWrite) {
      await interruptedCreate(31,true);
      await interruptedCreate(31,false);
      await interruptedCreate(0,false);
    }
    if (commit && createFault) return await delayCreate();
    if (boot !== "publish" || !readFault) return await startHost();
    await stallRead();
    if (!readFault.endsWith("-package") && readFault !== "stalled-lookup") return await startHost();
    return await retryWhenDrained();
  }
  async function retryWhenDrained() {
    // A cache read also drains asynchronous verification before releasing the
    // owner. Observe refusal until then, without assuming a number of turns.
    const until = ChromeUtils.now()+4000;
    for (;;) {
      try { return await startHost(); }
      catch (error) {
        if (error.code !== "owner-active" || ChromeUtils.now() >= until) throw error;
        await new Promise(resolve => Services.tm.dispatchToMainThread(resolve));
      }
    }
  }
  let host = await recover();
  if (boot === "publish" && readFault) check(expiredDataReads === 0 && freshDataReads > 0,
    "only the new recovery reads current Feature data");
  const revision = () => host.diagnostics().revision;
  const stage = async item => {
    const entry = await host.stage(Uint8Array.from(bytes[item.version]));
    check(Object.keys(item).every(key => item[key] === entry[key]), "exact signed "+item.version+" metadata");
  };
  async function interruptLookup(at, {install = false, revoke = true, reject = false} = {}) {
    const root = PathUtils.join(profile,"floorp-signed-package-cache-v1","tests",nonce,policy.featureId);
    const storage = load("package/FeaturePackageCacheStorage").GeckoFeaturePackageCacheStorage.prototype;
    const inspect = Object.getOwnPropertyDescriptor(storage,"inspect");
    const read = Object.getOwnPropertyDescriptor(storage,"read");
    const saved = await IOUtils.readUTF8(file), savedWrites = writes, savedRevision = revision();
    const tabs = Array.from(win.gBrowser.tabs), selected = win.gBrowser.selectedTab;
    let probes = 0, reads = 0;
    const label = (install ? "installing" : "restaging")+" v1 lookup "+at+
      (revoke ? " revoked" : " current")+(reject ? " and rejected" : "");
    try {
      Object.defineProperty(storage,"inspect",{...inspect,value:async function(name) {
        const entry = await inspect.value.call(this,name);
        if (this.root.path === root && name === v1.packageSha256 && ++probes === at) {
          if (revoke) {
            prefs.setStringPref("nora.startup.mode","production");
            prefs.setStringPref("nora.startup.mode","test");
          }
          if (reject) throw new Error("synthetic late lookup failure");
        }
        return entry;
      }});
      Object.defineProperty(storage,"read",{...read,value:function() {
        if (this.root.path === root) reads++;
        return read.value.apply(this,arguments);
      }});
      const pending = install ? host.install("install",revision(),v1.packageSha256) :
        host.stage(Uint8Array.from(bytes.v1));
      const outcome = await pending.then(() => "unexpected success",e => e.code);
      const expected = revoke ? (install ? "invalid-policy" : "aborted") : "provider-cache-io";
      check(outcome === expected && probes === at && reads === 0,
        label+" stops before further I/O ("+outcome+", probes="+probes+", reads="+reads+")");
    } finally {
      prefs.setStringPref("nora.startup.mode","test");
      Object.defineProperty(storage,"inspect",inspect);
      Object.defineProperty(storage,"read",read);
    }
    check(savedRevision === revision() && writes === savedWrites && await IOUtils.readUTF8(file) === saved &&
      !evaluations() && !live().length && observed(null),label+" preserves journal and inactive state");
    const stored = await IOUtils.read(PathUtils.join(root,v1.packageSha256));
    check(stored.length === bytes.v1.length && stored.every((b,i) => b === bytes.v1[i]) &&
      (await IOUtils.getChildren(root)).length === 1,label+" preserves the sole verified package");
    check(tabs.length === win.gBrowser.tabs.length && tabs.every((tab,i) => tab === win.gBrowser.tabs[i]) &&
      selected === win.gBrowser.selectedTab && !selected.hidden,label+" preserves reachable tabs and selection");
    if (install && !revoke) {
      check(host.diagnostics().blocked && host.diagnostics().blockCategory === "cache-io" &&
        await host.install("install",revision(),v1.packageSha256).then(() => null,e => e.code) === "quarantined",
        label+" blocks this owner on an actual current provider failure");
      await host.close();
      open = signed.reopenSignedFeatureHostForTests;
      host = await startHost();
      check(revision() === savedRevision && await IOUtils.readUTF8(file) === saved,
        "explicit reopen after current failure reuses the unchanged journal");
    }
    check(!host.diagnostics().blocked && host.diagnostics().blockCategory === null,
      label+" leaves a usable owner for the next command");
    await stage(v1);
  }
  async function failFirstWrite(operation,previousPrefix) {
    // Match only the exact synthetic host, file, phase and payload.
    const cache = PathUtils.join(profile,"floorp-signed-package-cache-v1","tests",nonce,policy.featureId);
    const staging = operation === "stage";
    const afterRestart = operation === "rollback" || operation === "disable";
    const requestId = operation === "rollback" ? "rollback" : operation === "disable" ? "disable" : txId;
    const current = afterRestart ? v2 : v1;
    const target = staging ? PathUtils.join(cache,"candidate.tmp") : file+".tmp";
    const label = staging ? "cache" : operation+" PREPARED";
    const saved = await IOUtils.readUTF8(file);
    const startRevision = revision(), savedWrites = writes;
    const tabs = Array.from(win.gBrowser.tabs), selected = win.gBrowser.selectedTab;
    const matches = async (path,expected) => {
      const actual = await IOUtils.read(path);
      return actual.length === expected.length && actual.every((b,i) => b === expected[i]);
    };
    const candidate = PathUtils.join(cache,v2.packageSha256);
    const first = PathUtils.join(cache,v1.packageSha256);
    // After restart there are no source packages in the driver message.
    // The outer runner also verifies both files against the original bytes.
    const packages = bytes ?? {v1:await IOUtils.read(first),v2:await IOUtils.read(candidate)};
    check((previousPrefix ? await matches(target,previousPrefix) : !await IOUtils.exists(target)) &&
      tabs.length > 0 && await matches(first,packages.v1) &&
      (staging ? !await IOUtils.exists(candidate) : await matches(candidate,packages.v2)),
      label+" starts with exact temporary and candidate state");
    const io = Components.utils.getGlobalForObject(open).IOUtils;
    const write = Object.getOwnPropertyDescriptor(io,"write");
    let attempts = 0, prefix, fault, outcome, written;
    let control, size;
    // Only the driver fills validated, bounded volumes. Use one marker per
    // operation and leave the browser's real destination and bytes intact.
    async function barrier(name) {
      const dir = PathUtils.join(PathUtils.parent(profile),"pressure");
      await IOUtils.makeDirectory(PathUtils.join(dir,name),{ignoreExisting:false,permissions:0o700});
      const deadline = ChromeUtils.now()+20000;
      while (!await IOUtils.exists(PathUtils.join(dir,name+".ok"))) {
        if (ChromeUtils.now() >= deadline) throw new Error("volume barrier expired "+name);
        await new Promise(resolve=>win.setTimeout(resolve,25));
      }
    }
    if (enospc) {
      await barrier(operation);
      const probe=PathUtils.join(profile,staging?"floorp-signed-package-cache-v1":"floorp-hotfix-signed-tests-v1",
        ".uv15-control-"+operation);
      check(!await io.exists(probe),label+" fresh probe on the same volume");
      control = await write.value.call(io,probe,new win.Uint8Array(1024),{mode:"create",flush:true})
        .then(()=>null,error=>error.name);
      check(control==="NotReadableError",label+" full filesystem control ("+control+")");
    }
    if (fullDevice) {
      // Gecko IOUtils maps a low-level write failure differently from a
      // storage quota rejection. Compare against a direct device control
      // in this same process, independently of the host's error handling.
      control = await write.value.call(io,"/dev/full",new win.Uint8Array(512),{mode:"append",flush:true})
        .then(()=>null,error=>error.name);
      check(control==="NotReadableError",label+" direct 512-byte device control ("+control+")");
    }
    Object.defineProperty(io,"write",{...write,value:async function(path,data,options) {
      if (path !== target || ++attempts !== 1) return write.value.apply(io,arguments);
      const pending = staging ? null : JSON.parse(new win.TextDecoder().decode(data)).lifecycle.pending;
      check(options.mode === "create" && options.flush && data.length > 31 && (staging ?
        data.length === bytes.v2.length && data.every((b,i)=>b===bytes.v2[i]) :
        pending?.txId === requestId && pending.op === operation && pending.phase === "PREPARED" &&
        pending.targetDigest === (operation==="rollback"?v1:v2).packageSha256),
        label+" verified the exact write before injection");
      if (enospc) {
        size = data.length;
        try { return await write.value.apply(io,arguments); }
        catch (error) { fault = error.name; throw error; }
      }
      if (fullDevice) {
        // Append to the independently checked Linux character device. Never
        // try to replace, rename or truncate it, or modify the profile volume.
        size = data.length;
        try { return await write.value.call(io,"/dev/full",data,{mode:"append",flush:true}); }
        catch (error) { fault = error.name; throw error; }
      }
      prefix = mismatchedWrite ? data.slice() : data.slice(0,31);
      if (mismatchedWrite) prefix[0]^=1;
      if (shortWrite || mismatchedWrite) {
        size = data.length;
        written = await write.value.call(io,target,prefix,options);
        return written;
      }
      await write.value.call(io,target,prefix,{mode:"create",flush:true});
      try { return await write.value.apply(io,arguments); }
      catch (error) { fault = error.name; throw error; }
    }});
    try {
      outcome = staging ? await host.stage(Uint8Array.from(bytes.v2)).then(
        () => "unexpected success", error => error.code
      ) : operation === "rollback" ? (await host.rollback(requestId,startRevision)).status
        : operation === "disable" ? (await host.disable(requestId,startRevision)).status
        : (await host.update(requestId,startRevision,v2.packageSha256)).status;
    } finally {
      Object.defineProperty(io,"write",write);
    }
    if (enospc) {
      check(attempts === 1 && fault === control && size > 31,
        label+" original exclusive write failed on the full volume ("+fault+", "+size+" bytes)");
      if (await IOUtils.exists(target)) {
        prefix = new win.Uint8Array();
        check(await matches(target,prefix),label+" no payload in the uncommitted temporary file");
      }
    } else if (fullDevice) {
      check(attempts === 1 && fault === control && size>31 && !await IOUtils.exists(target),
        label+" one native write to the full device failed ("+fault+", "+size+" bytes)");
    } else if (mismatchedWrite) {
      check(attempts === 1 && written === size && written > 31 &&
        await IOUtils.exists(target) && await matches(target,prefix),
        label+" a full write with a different byte stays temporary ("+written+" of "+size+")");
    } else if (shortWrite) {
      check(attempts === 1 && written === prefix.length && written < size,
        label+" injected short IOUtils reply ("+written+" of "+size+" bytes)");
      check(await IOUtils.exists(target) && await matches(target,prefix),
        label+" incomplete bytes remain temporary");
    } else {
      check(attempts === 1 && fault === "NoModificationAllowedError" && await matches(target,prefix),
        label+" native create refused once, short prefix intact ("+fault+")");
    }
    check(outcome === (staging ? "provider-cache-io" : "storage_failed") &&
      host.queryOutcome(requestId) === "outcome_unknown_or_expired" &&
      revision() === startRevision && savedWrites === writes && saved === await IOUtils.readUTF8(file),
      label+" reports failure without a transaction, replacement or high-water advance ("+outcome+")");
    const catalogEntries = host.metadata(), expected = staging ? [v1] : [v1,v2];
    check(catalogEntries.length === expected.length && expected.every(item =>
      catalogEntries.some(entry => entry.packageSha256 === item.packageSha256 &&
        entry.sourceSha256 === item.sourceSha256 && entry.releaseSequence === item.releaseSequence &&
        entry.version === item.version)),label+" preserves exactly "+expected.length+" signed package identities");
    const active = await verifyProcess(current.version), state = host.diagnostics();
    check(active.pid === children[0].pid && active.childID === children[0].childID &&
      evaluations() === 1 && observed(null,afterRestart?"browser-default":"top") &&
      !state.blocked && state.desiredEnabled && state.selectedPackageSha256 === current.packageSha256 &&
      state.selectedHealth === "verified" && (!afterRestart || state.rollback?.packageSha256 === v1.packageSha256) &&
      await matches(first,packages.v1) && (staging ? !await IOUtils.exists(candidate) : await matches(candidate,packages.v2)),
      label+" preserves the verified "+current.version+" child, placement and cached packages");
    check(tabs.length === win.gBrowser.tabs.length && tabs.every((tab,i) => win.gBrowser.tabs[i] === tab) &&
      win.gBrowser.selectedTab === selected && !selected.hidden,label+" preserves tabs, order and selection");
    if (enospc) await barrier(operation+"-done");
    return prefix;
  }
  if (creating) {
    await stage(v1);
    if (commit && readFault === "stalled-package") {
      await interruptLookup(1);
      await interruptLookup(2);
      await interruptLookup(1,{revoke:false,reject:true});
      await interruptLookup(1,{reject:true});
    }
    if (commit && readFault === "stalled-lookup") {
      await interruptLookup(1,{install:true});
      await interruptLookup(1,{install:true,revoke:false,reject:true});
      await interruptLookup(1,{install:true,reject:true});
    }
    check((await host.install("install",revision(),v1.packageSha256)).status === "succeeded" &&
      !evaluations() && !live().length && observed(null), "installation without activation");
    check((await host.enable("enable",revision())).status === "succeeded" &&
      host.diagnostics().selectedPackageSha256 === v1.packageSha256 &&
      host.diagnostics().selectedHealth === "verified" && observed(null,"top"), "verified v1 active");
    await verifyProcess("v1");
    if (createCollision || fullDevice || enospc || shortWrite || mismatchedWrite) await failFirstWrite("stage");
    await stage(v2);
    if (createCollision || fullDevice || enospc || shortWrite || mismatchedWrite) await failFirstWrite("update");
    check(evaluations() === 1 && observed(null,"top"), "staging did not activate v2");
    expectedRevision = revision();
    if (failedPublish) {
      const incomplete = boot === "refuse-undo";
      const savedTabs = Array.from(win.gBrowser.tabs), selected = win.gBrowser.selectedTab;
      let undoing = false;
      const refuse = observeFindbarPlacement(win, value => {
        if (value === "browser-default") {
          undoing = true;
          throw new Error("publication details "+nonce);
        }
        if (undoing && incomplete) throw new Error("withdrawal details "+nonce);
      });
      let outcome;
      try {
        outcome = await host.update(txId,expectedRevision,v2.packageSha256);
      } finally {
        refuse();
      }
      const reason = incomplete ? "post-commit-hub-publication-cleanup-failure" :
        "post-commit-hub-publication-failure";
      const saved = await IOUtils.readUTF8(file), snapshot = JSON.parse(saved).lifecycle;
      const completedWrites = writes;
      check(children.length === 2 && evaluations() === 2 && undoing &&
        observed(null,"top",null,"browser-default",null) &&
        !host.windowIdsForTests().length && host.diagnostics().blocked &&
        outcome.status === "failed_quarantined" && snapshot.blockedReason === reason &&
        !saved.includes(nonce),"quarantine after exactly one signed publication and withdrawal: "+snapshot.blockedReason);
      await exited(children[1]);
      const replay = await host.update(txId,expectedRevision,v2.packageSha256);
      check(!live().length && evaluations() === 2 && observed(null,"top",null,"browser-default",null) &&
        completedWrites === writes && saved === await IOUtils.readUTF8(file) &&
        JSON.stringify(outcome) === JSON.stringify(replay) &&
        JSON.stringify(outcome) === JSON.stringify(host.queryOutcome(txId)),
        "signed replay preserves the receipt, journal and retired children");
      const closed = await host.close().then(() => null,error => error.code);
      const cleanup = host.cleanupDiagnosticsForTests();
      check(closed === (incomplete ? "cleanup-unproven" : null) &&
        cleanup.proven === !incomplete && cleanup.evidence.includes("window-policy-undo") === incomplete &&
        !JSON.stringify(cleanup).includes(nonce),"close reports actual withdrawal evidence: "+closed);
      open = signed.reopenSignedFeatureHostForTests;
      if (incomplete) {
        let code;
        try { await startHost(); }
        catch (error) { code = error.code; }
        check(code === "owner-active","uncertain withdrawal retains exclusive signed ownership");
      } else {
        const next = await startHost();
        check(next.diagnostics().blocked && next.queryOutcome(txId).status === "failed_quarantined" &&
          !next.windowIdsForTests().length,"confirmed withdrawal permits a quarantined, idle reopen");
        await next.close();
        check(next.cleanupDiagnosticsForTests().proven,"replacement owner releases cleanly");
      }
      check(saved === await IOUtils.readUTF8(file) && completedWrites === writes && !live().length &&
        evaluations() === 2 && observed(null,"top",null,"browser-default",null),
        "same-process reopen cannot retry the failed signed publication");
      check(savedTabs.length === win.gBrowser.tabs.length && win.gBrowser.selectedTab === selected &&
        !selected.hidden && savedTabs.every((tab,i) => tab === win.gBrowser.tabs[i]),
        "tabs, order and selection survive signed withdrawal");
      off();
      return {...result(snapshot),outcome,replay,cleanup,closed};
    }
    const updating = host.update(txId,expectedRevision,v2.packageSha256);
    if (reenable) {
      check((await updating).status==="succeeded" && evaluations()===2 &&
        observed(null,"top",null,"browser-default"),"v2 published with the second signer");
      await exited(children[0]);
      const v2Owner=await verifyProcess("v2");
      check((await host.disable("stop-before-enable",revision())).status==="succeeded" &&
        !host.diagnostics().desiredEnabled && !host.windowIdsForTests().length &&
        observed(null,"top",null,"browser-default",null),"disable retires the first v2 placement");
      await exited(v2Owner);
      check(!live().length && evaluations()===2,"no process before explicit enable");
      expectedRevision=revision();
      await host.enable(enableId,expectedRevision);
      throw new Error("missed committed re-enable before publication");
    }
    if (queueDisable) {
      // Use the current revision at submission. Only the preceding update
      // can make this command stale, after the caller has stopped waiting.
      let settled = false;
      updating.then(() => settled = true, () => settled = true);
      const stopId = "queued-stop";
      let stopRevision;
      try {
        const prepared = await Promise.race([entered.promise,updating]);
        const saved = await IOUtils.readUTF8(file);
        const heldWrites = writes;
        stopRevision = revision();
        check(prepared.pending?.op === "update" && prepared.pending.targetDigest === v2.packageSha256 &&
          stopRevision === expectedRevision + 1 && stopRevision === prepared.stateRevision &&
          JSON.stringify(JSON.parse(saved).lifecycle) === JSON.stringify(prepared) &&
          host.queryOutcome(txId).status === "pending","update holds PREPARED before signed stop admission");
        const started = ChromeUtils.now();
        await expectUnconfirmed(host.disable(stopId,stopRevision).then(
          () => null, error => error.code
        ),started);
        const same = await verifyProcess("v1");
        check(!settled && writes === heldWrites && saved === await IOUtils.readUTF8(file) &&
          host.queryOutcome(txId).status === "pending" && host.queryOutcome(stopId) === "outcome_unknown_or_expired" &&
          same.pid === children[0].pid && same.childID === children[0].childID &&
          evaluations() === 1 && observed(null,"top"),"expired caller leaves earlier update and live v1 untouched");
      } finally {
        gate.resolve();
      }
      const outcome = await updating;
      await exited(children[0]);
      const liveV2 = await verifyProcess("v2");
      const saved = await IOUtils.readUTF8(file);
      const completedWrites = writes;
      const stale = await host.disable(stopId,stopRevision).then(() => null, error => error.code);
      const same = await verifyProcess("v2");
      check(outcome.status === "succeeded" && host.diagnostics().desiredEnabled && !host.diagnostics().blocked &&
        stale === "stale_revision" && host.queryOutcome(stopId) === "outcome_unknown_or_expired" &&
        saved === await IOUtils.readUTF8(file) && writes === completedWrites && evaluations() === 2 &&
        observed(null,"top",null,"browser-default") && same.pid === liveV2.pid && same.childID === liveV2.childID,
        "the original update wins and the stale stop cannot disable its replacement");
      await host.close();
      await exited(liveV2);
      off();
      check(host.cleanupDiagnosticsForTests().proven && !live().length &&
        observed(null,"top",null,"browser-default",null) && saved === await IOUtils.readUTF8(file),
        "only explicit close retires v2 and leaves the successful update durable");
      return { ...result(JSON.parse(saved).lifecycle), outcome, stopRevision };
    }
    await updating;
    throw new Error("missed " + (boundary || "committed_pending_publish"));
  }
  if (fallback) throw new Error("missed fallback CANDIDATE_READY");
  if (interrupt) throw new Error("missed v2 republication fence");
  if (reserve) throw new Error("missed untried v1 reservation");
  const state = host.diagnostics();
  if (resumed) {
    const outcome=host.queryOutcome(enableId);
    check(state.desiredEnabled && !state.blocked && state.selectedPackageSha256===v1.packageSha256 &&
      state.selectedHealth==="verified" && state.rollback===null && host.windowIdsForTests().length===1 &&
      outcome.txId===enableId && outcome.status==="failed_restored" && outcome.selectedVersion===v1.packageSha256 &&
      evaluations()===1 && observed(null,"top"),"interrupted enable restores only signed v1 under the same request");
    const owner=await verifyProcess("v1");
    const before=await IOUtils.read(file);
    const beforeWrites=writes;
    const replay=await host.enable(enableId,expectedRevision);
    const same=await verifyProcess("v1");
    const after=await IOUtils.read(file);
    check(writes===beforeWrites && before.length===after.length && before.every((b,i)=>b===after[i]) &&
      same.pid===owner.pid && same.childID===owner.childID && evaluations()===1 && observed(null,"top") &&
      JSON.stringify(outcome)===JSON.stringify(replay),"enable replay leaves the journal, child and publication unchanged");
    return {...result((await IOUtils.readJSON(file)).lifecycle),outcome,replay};
  }
  const outcome = host.queryOutcome(txId);
  if (boundary) {
    const recovered = boot === "restored" || boot === "stable";
    const status = recovered ? "failed_restored" : "failed_quarantined";
    check(state.desiredEnabled && state.selectedPackageSha256 === v1.packageSha256 &&
      state.selectedHealth === "verified" && state.rollback === null &&
      outcome.txId === txId && outcome.status === status && outcome.selectedVersion === v1.packageSha256,
      "interrupted signed v2 update finalized as " + status + " with verified v1 selected");
    if (recovered) {
      check(!state.blocked && host.windowIdsForTests().length === 1 && observed(null,"top"),
        "one recovered v1 placement, no transient v2");
      await verifyProcess("v1");
    } else {
      check(state.blocked && !host.windowIdsForTests().length && !live().length && observed(null) &&
        writes === (boot === "exhausted" ? 1 : 0), "exhausted recovery quarantined once without a child");
    }
    const before = await IOUtils.readUTF8(file);
    const beforeWrites = writes;
    const replay = await host.update(txId,expectedRevision,v2.packageSha256);
    check(replay.status === status && replay.selectedVersion === v1.packageSha256 &&
      replay.txId === txId && beforeWrites === writes && before === await IOUtils.readUTF8(file) &&
      evaluations() === (recovered ? 1 : 0), "exact replay neither writes nor re-evaluates either package");
    if (recovered) {
      const same = await verifyProcess("v1");
      check(same.pid === children[0].pid && same.childID === children[0].childID && observed(null,"top"),
        "one v1 child and unchanged placement after replay");
    } else {
      check(!live().length && observed(null), "replay cannot bypass quarantine");
    }
    return { ...result(JSON.parse(before).lifecycle), outcome, replay };
  }
  check(state.selectedPackageSha256 === v2.packageSha256 && state.selectedHealth === "verified" &&
    state.rollback?.packageSha256 === v1.packageSha256 && outcome.txId === txId &&
    outcome.selectedVersion === v2.packageSha256, "committed signed v2 retained with v1 rollback");
  let published;
  if (boot === "publish" || boot === "disable-fault" || holdStop) {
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
    if (createCollision || fullDevice || enospc || shortWrite || mismatchedWrite) {
      const prefix = await failFirstWrite("rollback");
      await failFirstWrite("disable",prefix);
    }
    if (holdStop) {
      let stopSettled = false, closeSettled = false, replaySettled = false;
      const started = ChromeUtils.now();
      const stopping = host.disable("disable",revision()).then(
        () => null, error => error.code
      ).finally(() => stopSettled = true);
      try {
        const prepared = await Promise.race([entered.promise, stopping]);
        const saved = await IOUtils.readUTF8(file);
        check(prepared?.pending?.op === "disable" && !prepared.desiredEnabled &&
          prepared.stateRevision === published.stateRevision + 1 &&
          JSON.stringify(JSON.parse(saved).lifecycle) === JSON.stringify(prepared) &&
          host.queryOutcome("disable").status === "pending" && writes === beforeWrites + 1 &&
          observed(null,"browser-default") && await IOUtils.exists("/proc/"+liveV2.pid),
          "signed PREPARED disable is durable with v2 still published");
        let queuedReplay;
        if (stallDisable) {
          // Even a recorded result goes through the signed transaction queue.
          queuedReplay = host.update(txId,expectedRevision,v2.packageSha256).then(
            receipt => receipt.status, error => error.code
          ).finally(() => replaySettled = true);
          await expectUnconfirmed(stopping,started);
          const current = await verifyProcess("v2");
          check(stopSettled && !replaySettled && current.pid === liveV2.pid && current.childID === liveV2.childID &&
            host.queryOutcome("disable").status === "pending" && observed(null,"browser-default") &&
            saved === await IOUtils.readUTF8(file) && writes === beforeWrites + 1,
            "stop response expires independently of the writer and its queued replay");
        }
        const closing = host.close();
        closing.then(() => closeSettled = true, () => closeSettled = true);
        check(host.close() === closing &&
          await host.update(txId,expectedRevision,v2.packageSha256).then(() => false, () => true),
          "close shares the drain and rejects even an exact replay");
        await exited(liveV2);
        check(!live().length && observed(null,"browser-default",null) && !host.windowIdsForTests().length,
          "close retires the signed v2 PID and placement before the held disable drains");
        let reopenError;
        try {
          await signed.reopenSignedFeatureHostForTests(nonce,policy.featureId,true,
            {trustKind:"core-system-principal",policy},{isolatedWindowPolicyForTests:true});
        } catch (error) {
          reopenError = error.code;
        }
        check(reopenError === "owner-active" && stopSettled === stallDisable && !replaySettled && !closeSettled &&
          !host.cleanupDiagnosticsForTests().proven && host.queryOutcome("disable").status === "pending" &&
          await IOUtils.readUTF8(file) === saved && writes === beforeWrites + 1 && evaluations() === 1,
          "the held writer retains sole ownership without a terminal receipt");
        gate.resolve();
        const [reason,,replayed] = await Promise.all([stopping, closing, queuedReplay]);
        if (stallDisable) check(replayed === "succeeded", "accepted replay drains after the writer");
        check(reason === (stallDisable ? "disable-unconfirmed" : "host shutdown") &&
          host.cleanupDiagnosticsForTests().proven &&
          host.queryOutcome("disable").status === "pending" && writes === beforeWrites + 1 &&
          await IOUtils.readUTF8(file) === saved && observed(null,"browser-default",null) && !live().length,
          "drain completes with the original PREPARED disable for next startup");
      } finally {
        gate.resolve();
      }
    } else if (boot === "disable-fault") {
      await host.setNextWriteFaultForTests("before_replace");
      check((await host.disable("before",revision())).status === "storage_failed" &&
        before === await IOUtils.readUTF8(file) && !host.diagnostics().blocked &&
        (await verifyProcess("v2")).childID === liveV2.childID && observed(null,"browser-default"),
        "known pre-replace failure preserves the active generation");
      await host.setNextWriteFaultForTests("after_replace");
      check((await host.disable("disable",revision())).status === "storage_failed" &&
        host.diagnostics().blocked, "uncertain disable never claims durable success");
      const durable = (await IOUtils.readJSON(file)).lifecycle;
      check(!durable.desiredEnabled && durable.pending?.phase === "PREPARED" &&
        durable.pending.op === "disable" && durable.pending.txId === "disable" &&
        durable.stateRevision === published.stateRevision + 1 && !durable.attempt,
        "no compensation writes after uncertain disable");
      check(observed(null,"browser-default",null) && !host.windowIdsForTests().length,
        "uncertain disable removes active placement and windows before close");
    } else {
      check((await host.disable("disable",revision())).status === "succeeded" &&
        !host.diagnostics().desiredEnabled && observed(null,"browser-default",null), "one removal on disable");
    }
    await exited(liveV2);
    check(!live().length, "signed child gone before host close");
  } else {
    const disabled = boot === "disabled" || boot === "finish-disable";
    check(disabled ? !state.desiredEnabled && !state.blocked && outcome.status === "succeeded" :
      state.blocked && outcome.status === "failed_quarantined", "disabled or quarantined intent");
    check(writes === (boot === "quarantine" || boot === "finish-disable" ? 1 : 0) && observed(null) && !evaluations(),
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
  const publicationCleanup = Deno.args.includes("--publication-cleanup");
  const updatePhases = Deno.args.includes("--update-phases");
  const reenableFallback = Deno.args.includes("--reenable-fallback");
  const uncertainDisable = Deno.args.includes("--uncertain-disable");
  const createCollision = Deno.args.includes("--create-collision");
  const shortWrite = Deno.args.includes("--short-write");
  const mismatchedWrite = Deno.args.includes("--mismatched-write");
  const enospc = Deno.args.some((arg) => arg.startsWith("--enospc")) &&
    storageMode(Deno.args) === "volume";
  const fullDevice = Deno.args.includes("--full-device");
  if (fullDevice) {
    assertEquals(Deno.args, ["--full-device"]);
    await checkFullDevice();
  }
  const stalledClose = Deno.args.includes("--stalled-close");
  const stalledDisable = Deno.args.includes("--stalled-disable");
  const queuedDisable = Deno.args.includes("--queued-disable");
  const createFaults = [
    "stalled-create",
    "stalled-create-temp",
    "stalled-create-cleanup",
    "rejected-create",
  ].filter((flag) => Deno.args.includes("--" + flag));
  const writeFaults = [
    "stalled-temp",
    "stalled-move",
    "stalled-final",
    "stalled-detach",
  ].filter(
    (flag) => Deno.args.includes("--" + flag),
  );
  const readFaults = [
    "stalled-read",
    "rejected-read",
    "stalled-package",
    "rejected-package",
    "stalled-lookup",
  ].filter((flag) => Deno.args.includes("--" + flag));
  assert(
    [
      publicationCleanup,
      updatePhases,
      reenableFallback,
      uncertainDisable,
      createCollision,
      shortWrite,
      mismatchedWrite,
      fullDevice,
      enospc,
      stalledClose,
      stalledDisable,
      queuedDisable,
      ...readFaults,
      ...writeFaults,
      ...createFaults,
    ]
      .filter(Boolean).length <= 1,
    "choose one interruption matrix",
  );
  const nonce = crypto.randomUUID();
  const prefix = updatePhases
    ? "feature-signed-update-phases-"
    : "feature-signed-republish-";
  const dir = join(PROJECT_ROOT, "_dist", prefix + nonce);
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
    const { policy, v1, v2 } = await findbarFixtures(reenableFallback);
    assertEquals(policy.runtimeBuildId, trace.runtimeExpectedBuildId);
    const trialInputs = await signedTrialInputs(policy, v1.bytes, v2.bytes);
    const onlyV1 = { ...policy, trustedKeys: [policy.trustedKeys[0]] };
    if (reenableFallback) {
      assertEquals(
        (await verifySignedFeaturePackage(v1.bytes, onlyV1)).packageSha256,
        v1.metadata.packageSha256,
      );
      const refusal = await assertRejects(
        () => verifySignedFeaturePackage(v2.bytes, onlyV1),
        FeaturePackageError,
      );
      assertEquals(refusal.code, "untrusted-key");
    }
    let launchId = 0;
    const sequences = publicationCleanup
      ? [["refuse-publish", "closed-clean"], [
        "refuse-undo",
        "closed-uncertain",
      ]]
      : writeFaults.length
      ? [
        writeFaults[0] === "stalled-temp"
          ? ["commit", "stalled-temp", "publish", "disabled"]
          : ["commit", writeFaults[0], "quarantine", "blocked"],
      ]
      : readFaults.length || createFaults.length || createCollision ||
          fullDevice || enospc || shortWrite || mismatchedWrite
      ? [["commit", "publish", "disabled"]]
      : reenableFallback
      ? [["reenable", "reserve", "resume", "resumed"]]
      : queuedDisable
      ? [["queued-disable"]]
      : stalledDisable
      ? [["commit", "stalled-disable", "finish-disable", "disabled"]]
      : stalledClose
      ? [["commit", "stalled-close", "finish-disable", "disabled"]]
      : uncertainDisable
      ? [["commit", "disable-fault", "finish-disable", "disabled"]]
      : updatePhases
      ? [
        ["PREPARED", "update", "restored", "stable"],
        ["OLD_STOPPED", "update", "restored", "stable"],
        ["CANDIDATE_READY", "update", "restored", "stable"],
        ["CANDIDATE_READY", "update", "fallback", "exhausted", "blocked"],
      ]
      : [
        ["commit", "publish", "disabled"],
        ["commit", "interrupt", "quarantine", "blocked"],
      ];
    for (const sequence of sequences) {
      const boundary = updatePhases ? sequence[0] : null;
      const steps = updatePhases ? sequence.slice(1) : sequence;
      const name = boundary ? boundary + "-" + steps[1] : steps[1] ?? steps[0];
      const profile = join(dir, "profile-" + name);
      await writePrivateProfile(profile, port, server);
      await using cleanup = new AsyncDisposableStack();
      const signals = join(dir, "pressure");
      const volumes = enospc
        ? {
          cache: await mountJournal(cleanup, nonce, "signed-cache"),
          journal: await mountJournal(cleanup, nonce, "signed-journal"),
        }
        : null;
      if (volumes) await Deno.mkdir(signals, { mode: 0o700 });
      const file = join(
        profile,
        "floorp-hotfix-signed-tests-v1",
        nonce,
        featureId,
        "state.json",
      );
      let previous: Uint8Array | undefined;
      let original: unknown;
      let recoveryEpoch: string | undefined;
      for (const boot of steps) {
        const failedPublish = boot === "refuse-publish" ||
          boot === "refuse-undo";
        const commit = boot === "commit";
        const interrupt = boot === "interrupt";
        const update = boot === "update";
        const reenable = boot === "reenable";
        const resume = boot === "resume" || boot === "resumed";
        const currentPolicy = reenableFallback && !reenable ? onlyV1 : policy;
        const launch = await launchFeatureBrowser(
          trace,
          profile,
          port,
          ++launchId,
          dir,
          trace.runtimeExpectedBuildId,
        );
        const pid = launch.root.pid;
        const scenario: Record<string, unknown> = {
          boot,
          trialInputs,
          createCollision,
          shortWrite,
          mismatchedWrite,
          fullDevice,
          enospc,
          boundary,
          launchId,
          pid,
          profile,
          buildID2,
          environment: Deno.build.target,
          mode: "test",
        };
        trace.scenarios.push(scenario);
        if (reenableFallback) {
          scenario.trustedSignerIds = currentPolicy.trustedKeys.map((key) =>
            key.keyId
          );
        }
        let before: Uint8Array;
        let live: number | undefined;
        try {
          await launch.client.send("WebDriver:SetTimeouts", { script: 45000 });
          const execute = () =>
            launch.client.sendWithTimeout(
              "WebDriver:ExecuteAsyncScript",
              {
                script: exercise,
                args: [{
                  boot,
                  readFault: readFaults[0] ?? null,
                  createFault: createFaults[0] ?? null,
                  createCollision,
                  shortWrite,
                  mismatchedWrite,
                  fullDevice,
                  enospc,
                  boundary,
                  nonce,
                  launchId,
                  pid,
                  profile,
                  buildID2,
                  policy: currentPolicy,
                  v1: v1.metadata,
                  v2: v2.metadata,
                  original: original ?? null,
                  bytes: failedPublish || commit || update || queuedDisable ||
                      reenable
                    ? { v1: [...v1.bytes], v2: [...v2.bytes] }
                    : null,
                }],
              },
              50000,
            );
          const { result: { value }, pressure } =
            volumes && (commit || boot === "publish")
              ? await observeSignedCapacity(
                signals,
                boot,
                volumes,
                async (signal) => {
                  signal.addEventListener(
                    "abort",
                    () => launch.client.abort(),
                    {
                      once: true,
                    },
                  );
                  const reply = await execute();
                  // Keep a browser assertion even if the script failed
                  // before it could request the next volume operation.
                  if (reply.value?.error) {
                    Object.assign(scenario, reply.value, { trialInputs });
                    throw new Error(boot + " " + reply.value.error);
                  }
                  return reply;
                },
              )
              : { result: await execute(), pressure: [] };
          if (volumes) scenario.capacityChecks = pressure;
          Object.assign(scenario, value, { trialInputs });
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
          scenario.highWater = journal.highWater;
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
          if (
            createCollision || fullDevice || enospc || shortWrite ||
            mismatchedWrite
          ) {
            if (fullDevice) await checkFullDevice();
            const cache = join(
              profile,
              "floorp-signed-package-cache-v1",
              "tests",
              nonce,
              featureId,
            );
            for (const temp of [file + ".tmp", join(cache, "candidate.tmp")]) {
              await assertRejects(() => Deno.lstat(temp), Deno.errors.NotFound);
            }
          }
          const state = value.snapshot;
          const digest = v2.metadata.packageSha256;
          const lastGood = v1.metadata.packageSha256;
          const disableFault = boot === "disable-fault" ||
            boot === "stalled-close" || boot === "stalled-disable";
          const disabled = boot === "publish" || boot === "disabled" ||
            disableFault || boot === "finish-disable";
          assertEquals(
            state.selectedVersion,
            boundary || resume ? lastGood : digest,
          );
          assertEquals(
            state.selectedDigest,
            boundary || resume ? lastGood : digest,
          );
          assertEquals(state.selectedHealth, "verified");
          assertEquals(
            state.selectedHealthBuild.runtimeBuildId,
            launch.buildId,
          );
          assertEquals(
            state.rollbackVersion,
            boundary || resume ? null : lastGood,
          );
          assertEquals(
            state.rollbackDigest,
            boundary || resume ? null : lastGood,
          );
          assertEquals(state.desiredEnabled, !disabled);
          if (publicationCleanup) {
            const incomplete = boot === "refuse-undo" ||
              boot === "closed-uncertain";
            assertEquals(
              state.blockedReason,
              incomplete
                ? "post-commit-hub-publication-cleanup-failure"
                : "post-commit-hub-publication-failure",
            );
            assertEquals(state.pending, null);
            assertEquals(state.lastOutcome, value.outcome);
            assertEquals(state.lastOutcome.txId, "uv09-signed-update");
            assertEquals(state.lastOutcome.status, "failed_quarantined");
            assertEquals(state.lastOutcome.request.op, "update");
            assertEquals(state.lastOutcome.request.target, digest);
            assertEquals(state.lastOutcome.selectedVersion, digest);
            if (failedPublish) {
              assertEquals(value.evaluations, 2);
              assertEquals(value.children.length, 2);
              assertEquals(value.replay, state.lastOutcome);
              assertEquals(value.cleanup.proven, !incomplete);
              for (const child of value.children) {
                await assertRejects(
                  () => Deno.lstat("/proc/" + child.pid),
                  Deno.errors.NotFound,
                );
              }
            } else {
              assert(previous);
              assertEquals(before, previous);
              assertEquals(value.evaluations, 0);
              assertEquals(value.children, []);
            }
          } else if (reenableFallback) {
            const id = "uv09-signed-reenable";
            const { lastOutcome, pending, attempt } = state;
            assertEquals(state.blockedReason, null);
            if (reenable) {
              original = lastOutcome.request;
              recoveryEpoch = attempt.recoveryEpoch;
              assertEquals(lastOutcome.request.featureId, featureId);
              assertEquals(lastOutcome.request.op, "enable");
              assertEquals(lastOutcome.request.target, null);
              const stopped = state.recentOutcomes.at(-1);
              assertEquals(stopped.txId, "stop-before-enable");
              assertEquals(stopped.request.op, "disable");
              assertEquals(stopped.status, "succeeded");
              assertEquals(pending, null);
            } else if (boot === "reserve") {
              assert(previous);
              const prior =
                JSON.parse(new TextDecoder().decode(previous)).lifecycle;
              assertEquals(state.stateRevision, prior.stateRevision + 1);
              assertEquals(lastOutcome, prior.lastOutcome);
              assertEquals(pending.txId, id);
              assertEquals(pending.request, original);
              assertEquals(pending.phase, "OLD_STOPPED");
              assertEquals(pending.targetDigest, lastGood);
              assertEquals(pending.targetVersion, lastGood);
              assertEquals(pending.before.selectedDigest, digest);
              assertEquals(pending.before.rollbackDigest, lastGood);
              assertEquals(pending.before.desiredEnabled, true);
              assertEquals(value.children, []);
            }
            if (resume) {
              assertEquals(pending, null);
              assertEquals(attempt, null);
              assertEquals(value.outcome.txId, id);
              assertEquals(value.outcome.request, original);
              assertEquals(value.outcome.status, "failed_restored");
              assertEquals(value.outcome.selectedVersion, lastGood);
              assertEquals(value.replay, value.outcome);
              if (boot === "resume") assertEquals(lastOutcome, value.outcome);
              else {
                assertEquals(lastOutcome.request.op, "startup_recovery");
                assertEquals(lastOutcome.status, "succeeded");
                assertEquals(state.recentOutcomes.at(-1), value.outcome);
              }
            } else {
              assertEquals(lastOutcome.txId, id);
              assertEquals(lastOutcome.request, original);
              assertEquals(lastOutcome.status, "committed_pending_publish");
              assertEquals(lastOutcome.selectedVersion, digest);
              assert(recoveryEpoch && attempt.recoveryEpoch === recoveryEpoch);
              assertEquals(attempt.originTxId, id);
              assertEquals(attempt.request, original);
              assertEquals(attempt.targetDigest, reenable ? digest : lastGood);
              assertEquals(attempt.attemptedDigests, [digest]);
              assertEquals(attempt.rejectedDigests, []);
            }
            assertEquals(value.evaluations, reenable ? 3 : resume ? 1 : 0);
            assertEquals(
              value.values,
              reenable
                ? [null, "top", null, "browser-default", null]
                : resume
                ? [null, "top"]
                : [null],
            );
            if (reenable || resume) live = value.children.at(-1).pid;
          } else if (boundary) {
            const fallback = boot === "fallback";
            const recovered = boot === "restored" || boot === "stable";
            const blocked = boot === "exhausted" || boot === "blocked";
            const pending = state.pending;
            if (update) {
              original = pending.request;
              recoveryEpoch = state.attempt?.recoveryEpoch;
              assertEquals(pending.request.op, "update");
              assertEquals(pending.request.target, digest);
              assertEquals(pending.request.featureId, featureId);
            }
            assertEquals(
              state.blockedReason,
              blocked ? "recovery-attempt-exhausted" : null,
            );
            if (update || fallback) {
              assertEquals(pending.txId, "uv08-signed-update");
              assertEquals(pending.request, original);
              assertEquals(
                pending.phase,
                fallback ? "CANDIDATE_READY" : boundary,
              );
              assertEquals(pending.targetVersion, fallback ? lastGood : digest);
              assertEquals(pending.targetDigest, fallback ? lastGood : digest);
              assertEquals(pending.before.selectedVersion, lastGood);
              assertEquals(pending.before.selectedDigest, lastGood);
              assertEquals(pending.before.desiredEnabled, true);
              assertEquals(state.lastOutcome.txId, "enable");
              assertEquals(state.lastOutcome.status, "succeeded");
            } else {
              assertEquals(pending, null);
              assertEquals(value.outcome.request, original);
              assertEquals(value.replay, value.outcome);
              if (boot === "stable") {
                assertEquals(state.lastOutcome.request.op, "startup_recovery");
                assertEquals(state.lastOutcome.status, "succeeded");
                assertEquals(state.recentOutcomes.at(-1), value.outcome);
              } else assertEquals(state.lastOutcome, value.outcome);
            }
            if (recovered || boundary === "PREPARED") {
              assertEquals(state.attempt, null);
            } else {
              const attempt = state.attempt;
              assert(recoveryEpoch && attempt.recoveryEpoch === recoveryEpoch);
              assertEquals(attempt.originTxId, "uv08-signed-update");
              assertEquals(attempt.request, original);
              assertEquals(attempt.targetDigest, update ? digest : lastGood);
              assertEquals(attempt.rejectedDigests, []);
              assertEquals(
                attempt.attemptedDigests,
                boundary === "OLD_STOPPED"
                  ? []
                  : update
                  ? [digest]
                  : [digest, lastGood],
              );
            }
            assertEquals(
              value.evaluations,
              blocked ? 0 : update && boundary === "CANDIDATE_READY" ? 2 : 1,
            );
            assertEquals(
              value.values,
              blocked || fallback
                ? [null]
                : recovered || boundary === "PREPARED"
                ? [null, "top"]
                : [null, "top", null],
            );
            if (!(blocked || (update && boundary === "OLD_STOPPED"))) {
              live = value.children.at(-1).pid;
            }
          } else if (queuedDisable) {
            assertEquals(value.evaluations, 2);
            assertEquals(value.values, [
              null,
              "top",
              null,
              "browser-default",
              null,
            ]);
            assertEquals(state.pending, null);
            assertEquals(state.attempt, null);
            assertEquals(state.blockedReason, null);
            assertEquals(state.lastOutcome, value.outcome);
            assertEquals(state.lastOutcome.txId, "uv09-signed-update");
            assertEquals(state.lastOutcome.status, "succeeded");
            assertEquals(state.lastOutcome.request.op, "update");
            assertEquals(state.lastOutcome.request.target, digest);
            assertEquals(
              state.lastOutcome.request.expectedRevision + 1,
              value.stopRevision,
            );
            assert(state.stateRevision > value.stopRevision);
            assert(
              !state.recentOutcomes.some((entry: { txId: string }) =>
                entry.txId === "queued-stop"
              ),
            );
          } else if (writeFaults.includes(boot)) {
            assert(previous);
            const prior =
              JSON.parse(new TextDecoder().decode(previous)).lifecycle;
            const isFinal = boot === "stalled-final" ||
              boot === "stalled-detach";
            assertEquals(value.evaluations, Number(isFinal));
            assertEquals(state.lastOutcome, prior.lastOutcome);
            assertEquals(state.lastOutcome.request, original);
            assertEquals(state.lastOutcome.status, "committed_pending_publish");
            assertEquals(state.attempt, prior.attempt);
            if (boot === "stalled-temp") {
              assertEquals(before, previous);
            } else {
              assertEquals(
                state.stateRevision,
                prior.stateRevision + (isFinal ? 2 : 1),
              );
              assertEquals(
                state.pending.phase,
                isFinal ? "CANDIDATE_READY" : "OLD_STOPPED",
              );
              assertEquals(state.pending.txId, prior.lastOutcome.txId);
              assertEquals(state.pending.targetDigest, digest);
              assertEquals(state.pending.request, original);
            }
          } else {
            assertEquals(
              value.evaluations,
              commit
                ? 2
                : interrupt || boot === "publish" || disableFault
                ? 1
                : 0,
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
            } else if (disableFault) {
              assertEquals(outcome.status, "succeeded");
              assertEquals(value.published.lastOutcome, outcome);
              assertEquals(state.lastOutcome, outcome);
              assertEquals(state.pending.txId, "disable");
              assertEquals(state.pending.phase, "PREPARED");
              assertEquals(state.pending.request.op, "disable");
              assertEquals(
                state.pending.request.expectedRevision,
                value.published.stateRevision,
              );
              assertEquals(state.pending.before.desiredEnabled, true);
              assertEquals(state.pending.targetDigest, digest);
              assertEquals(state.attempt, null);
              assertEquals(state.blockedReason, null);
            } else if (disabled) {
              assertEquals(outcome.status, "succeeded");
              assertEquals(state.lastOutcome.txId, "disable");
              assertEquals(state.lastOutcome.status, "succeeded");
              if (
                (stalledClose || stalledDisable) && boot === "finish-disable"
              ) {
                assert(previous);
                const prepared = JSON.parse(
                  new TextDecoder().decode(previous),
                ).lifecycle;
                assertEquals(
                  state.lastOutcome.request,
                  prepared.pending.request,
                );
                assertEquals(state.stateRevision, prepared.stateRevision + 1);
              }
              assertEquals(state.attempt, null);
              assertEquals(state.blockedReason, null);
              if (boot === "publish") {
                assertEquals(value.published.lastOutcome, outcome);
              }
            } else {
              assertEquals(outcome.status, "failed_quarantined");
              assertEquals(
                state.blockedReason,
                "publication-retry-interrupted",
              );
            }
            if (!interrupt && !disableFault) assertEquals(state.pending, null);
          }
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
