// SPDX-License-Identifier: MPL-2.0

// UV-03/08/09/12/13/15/19/22. Linux test build only. No Vite or distribution server.
// deno run -A tools/src/feature_host_signed_data_acceptance.ts
// Add --interrupt-edit PHASE for a fresh four-boot rollback crash trial.
// Use --interrupt-inactive PREPARED to stop the feature before that rollback.
// Append --unsupported-schema to exclude both readers after the edit.
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { validateM3cSignedJournal } from "../../browser-features/modules/modules/feature-host/M3cSignedJournal.ts";
import { settleWithin } from "./async_utils.ts";
import { PROJECT_ROOT } from "./defines.ts";
import { signedFindbarPackages } from "./feature_host_signed_republish_acceptance.ts";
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

export function signedEditInterruption(args: readonly string[]) {
  if (!args.length) return null;
  const [option, phase] = args;
  assert(
    (args.length === 2 ||
      (args.length === 3 && args[2] === "--unsupported-schema")) &&
      ((option === "--interrupt-inactive" && phase === "PREPARED") ||
        (option === "--interrupt-edit" &&
          (phase === "PREPARED" || phase === "OLD_STOPPED" ||
            phase === "CANDIDATE_READY" ||
            phase === "committed_pending_publish"))),
    "Expected --interrupt-inactive PREPARED or --interrupt-edit with PREPARED, OLD_STOPPED, CANDIDATE_READY or committed_pending_publish",
  );
  return phase;
}

const exercise = String.raw`
const { boot, nonce, profile, pid, buildID2, policy, v1, v2, packages, current, edit, maxBytes, boundary, stopFirst } = arguments[0];
const finish = arguments[arguments.length - 1];
const checks = [], children = [], values = [], reads = [];
function check(ok, label) {
  if (!ok) throw new Error(label);
  checks.push(label);
}
async function until(condition, label) {
  const deadline = Date.now() + 12000;
  while (!await condition()) {
    if (Date.now() >= deadline) throw new Error("timeout " + label);
    await new Promise(resolve => setTimeout(resolve, 40));
  }
}
(async () => {
  const prefs = Services.prefs;
  const base = "resource://noraneko/modules/";
  const root = Services.dirsvc.get("ProfD", Components.interfaces.nsIFile);
  check(Services.appinfo.processID === pid && root.path === profile &&
    /^[a-f0-9-]{36}$/.test(nonce) && policy.featureId === "findbar-placement", "owned profile and PID");
  check(prefs.getStringPref("nora.startup.mode") === "test" &&
    !prefs.getBoolPref("nora.dev.allow_http_loader") &&
    !prefs.getBoolPref("nora.dev.findbar_placement_feature", false) &&
    Components.utils.isESModuleLoaded(base+"BrowserGlue.sys.mjs") &&
    ChromeUtils.importESModule(base+"NoranekoConstants.sys.mjs").NoranekoConstants.buildID2 === buildID2,
    "current test assembly and no automatic Findbar");
  const win = Services.wm.getMostRecentWindow("navigator:browser");
  const { PrivateBrowsingUtils } = ChromeUtils.importESModule("resource://gre/modules/PrivateBrowsingUtils.sys.mjs");
  const { TabStateFlusher } = ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
  await win.delayedStartupPromise;
  const ss = win.SessionStore;
  await ss.promiseInitialized;
  await ss.promiseAllWindowsRestored;
  check(win.gBrowserInit.delayedStartupFinished && !PrivateBrowsingUtils.isWindowPrivate(win) &&
    Array.from(Services.wm.getEnumerator("navigator:browser")).length === 1, "one restored normal window");
  const browser = win.gBrowser;
  const seed = boot === "upgrade", rollback = boot === "rollback";
  const interrupt = boot === "interrupt-edit", interruptedTx = "rollback-with-new-edit";
  const recovery = boot === "recover-edit", stable = boot === "stable-edit";
  const committed = boundary === "committed_pending_publish";
  const disabled = stopFirst && (recovery || stable);
  const unsupported = !disabled && (recovery || stable) && JSON.parse(current).schemaVersion===3;
  const preflight = boot === "preflight-fault", preflightTx = "preflight-update";
  const fault = boot === "read-fault", restored = boot === "restored";
  const ready = boot === "candidate-ready", reopened = boot === "restored-v2";
  const inactive = boot === "inactive-rollback", retry = boot === "inactive-retry";
  const inactiveTx = "inactive-edit";
  const late = boot === "post-commit", quarantined = boot === "quarantined";
  const uri = i => "about:robots#signed-data-" + nonce + "-" + i;
  const options = { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() };
  const snapshot = () => Array.from(browser.tabs, tab => {
    const state = JSON.parse(ss.getTabState(tab));
    return { label: ss.getCustomTabValue(tab, nonce), selected: tab === browser.selectedTab,
      visible: !tab.hidden, entries: state.entries.map(entry => entry.url), index: state.index || state.entries.length };
  });
  async function saved() {
    await until(async () => {
      await TabStateFlusher.flushWindow(win);
      const tabs = snapshot();
      return tabs.length === 2 && tabs.every((tab,i) => tab.label === String(i) && tab.visible &&
        tab.selected === (i === 1) && tab.entries[tab.index-1] === uri(i));
    }, "two recorded histories, order and post-update selection");
    return snapshot();
  }
  let session, refs;
  if (seed) {
    check(browser.tabs.length === 1, "one initial tab");
    const original = browser.selectedTab;
    original.linkedBrowser.loadURI(Services.io.newURI(uri(0)), options);
    ss.setCustomTabValue(original, nonce, "0");
    await until(async () => {
      await TabStateFlusher.flushWindow(win);
      return snapshot()[0].entries.at(-1) === uri(0);
    }, "original document recorded before activation");
    refs = [original];
  } else {
    session = await saved();
    refs = Array.from(browser.tabs);
    check(!packages, "restored tab selection before opening host, no packages supplied");
  }
  async function unchanged(label) {
    await TabStateFlusher.flushWindow(win);
    check(refs.every((tab, i) => browser.tabs[i] === tab) &&
      JSON.stringify(session) === JSON.stringify(snapshot()), label + " preserves live tabs, history, order and selection");
  }
  if (interrupt) {
    const {SessionSaver} = ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/SessionSaver.sys.mjs");
    const {SessionFile} = ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/SessionFile.sys.mjs");
    await SessionSaver.run();
    const saved = JSON.parse(await IOUtils.readUTF8(SessionFile.Paths.recovery,{decompress:true}));
    const row = saved.windows[0];
    check(prefs.getBoolPref("browser.sessionstore.resume_from_crash") &&
      saved.windows.length===1 && !row.isPrivate && row.selected===2 && row.tabs.length===2 &&
      row.tabs.every((tab,i) => tab.extData?.[nonce]===String(i) && !tab.hidden &&
        tab.entries[tab.index-1]?.url===uri(i)), "both tabs saved in Gecko crash recovery before rollback");
  }

  // Only the QA driver explicitly writes the fixed synthetic key. A new
  // revision is an independent input, never a migration by the signed host.
  const dir = root.clone();
  dir.append("floorp-findbar-data-tests-" + nonce);
  const file = dir.clone();
  file.append("findbar-placement.json");
  function scope() {
    if (root.isSymlink() || !root.isDirectory() || dir.isSymlink() || !dir.isDirectory() ||
        file.isSymlink() || !file.isFile()) throw new Error("invalid QA namespace");
    return file.path;
  }
  const read = () => IOUtils.read(scope(), {maxBytes:maxBytes + 1});
  const same = async text => {
    const bytes = await read();
    return bytes.length === text.length && bytes.every((b,i) => b === text.charCodeAt(i));
  };
  check(await same(current), "exact input bytes present before opening host");
  async function applyEdit() {
    check(edit && edit !== current && edit.length <= maxBytes && await same(current),
      "explicit QA edit starts from expected record");
    await IOUtils.writeUTF8(scope(), edit, {flush:true});
    check(await same(edit), "new synthetic revision durable");
  }
  const journal = PathUtils.join(profile, "floorp-hotfix-signed-tests-v1", nonce, policy.featureId, "state.json");
  const load = name => ChromeUtils.importESModule(base+"feature-host/"+name+".sys.mjs");
  const { m0PayloadEvaluationsForTests: count } = load("FeatureHost");
  const { observeFindbarPlacement } = load("FindbarPlacement");
  const signed = load("M3cSignedExecution");
  const initial = count();
  const evaluations = () => count() - initial;
  const off = observeFindbarPlacement(win, value => values.push(value));
  const observed = (...items) => JSON.stringify(values) === JSON.stringify(items);
  const live = () => ChromeUtils.getAllDOMProcesses().filter(proc => proc.canSend &&
    /^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/.test(proc.remoteType));
  async function verifyChild(version, previous) {
    if (previous) await exited(previous);
    const list = live();
    check(list.length === 1, "one live Findbar child for " + version);
    const [proc] = list;
    const row = (await ChromeUtils.requestProcInfo()).children.find(p => p.pid === proc.osPid);
    const health = await proc.getExistingActor("NRWindowPolicyProcess").sendQuery("Health");
    check(proc.osPid > 0 && proc.osPid !== pid && proc.childID > 0 && row?.childID === proc.childID &&
      row.type === "webIsolated" && proc.remoteType === "webIsolated="+row.origin &&
      row.windows.length === 0 && health === version, "dedicated healthy " + version + " without tabs");
    const child = {pid:proc.osPid, childID:proc.childID, health};
    children.push(child);
    return child;
  }
  async function exited(old) {
    await until(async () => !live().some(p => p.childID === old.childID) &&
      !(await ChromeUtils.requestProcInfo()).children.some(p => p.pid === old.pid || p.childID === old.childID),
      "old policy process exit");
  }
  check(observed(null) && !live().length, "no inherited child or placement");
  const open = seed ? signed.createSignedFeatureHostForTests : signed.reopenSignedFeatureHostForTests;
  const previousRevision = boot === "retained" ? (await IOUtils.readJSON(journal)).lifecycle.stateRevision : null;
  const durableBlock = quarantined || ((unsupported || disabled) && stable) ? await IOUtils.readUTF8(journal) : null;
  const stoppedBytes = retry ? await IOUtils.read(journal) : null;
  if (retry) {
    // Fault injection on a separate copy, including both verified packages.
    // The original journal below is the control for replay and explicit enable.
    const trial = Services.uuid.generateUUID().toString().slice(1,-1);
    const states = PathUtils.join(profile,"floorp-hotfix-signed-tests-v1");
    const caches = PathUtils.join(profile,"floorp-signed-package-cache-v1","tests");
    for (const dir of [states,caches]) {
      await IOUtils.copy(PathUtils.join(dir,nonce),PathUtils.join(dir,trial),
        {recursive:true,noOverwrite:true});
    }
    const path = PathUtils.join(states,trial,policy.featureId,"state.json");
    const corrupted = await IOUtils.readJSON(path);
    const lifecycle = corrupted.lifecycle;
    check(lifecycle.desiredEnabled===false && !lifecycle.pending &&
      lifecycle.lastOutcome.txId===inactiveTx && lifecycle.lastOutcome.status==="failed_restored" &&
      lifecycle.recentOutcomes.at(-1).request.op==="disable" &&
      lifecycle.recentOutcomes.at(-1).status==="succeeded",
      "the failed inactive rollback archived a confirmed stop");
    lifecycle.desiredEnabled=true;
    await IOUtils.writeJSON(path,corrupted,{flush:true});
    const before = await IOUtils.readUTF8(path);
    let rejection, unexpected, writes=0, probes=0;
    try {
      unexpected=await open(trial,policy.featureId,true,{trustKind:"core-system-principal",policy},{
        isolatedWindowPolicyForTests:true,
        async readFindbarDataForTests(){ probes++; return await read(); },
        async afterDurableWriteForTests(){ writes++; },
      });
    } catch (error) {
      rejection=error.code;
    }
    if (unexpected) await unexpected.close();
    check(!unexpected && rejection==="operation-failed" && !writes && !probes &&
      !evaluations() && !live().length && observed(null),
      "corrupt enabled bit after stop must not activate: rejection="+rejection+
        " writes="+writes+" probes="+probes+" evaluations="+evaluations());
    check(await IOUtils.readUTF8(path)===before && await same(current),
      "rejection preserves the corrupted journal and current feature data");
    await unchanged("contradictory stop");
  }
  let beforeInactiveReads, editedAt;
  let inaccessible = false, failedReads = 0, writes = 0, cleanups = 0;
  let stagedChild, stagedReplacement;
  const host = await open(nonce, policy.featureId, true, {trustKind:"core-system-principal",policy}, {
    isolatedWindowPolicyForTests:true,
    async afterDurableWriteForTests({ pending, attempt, lastOutcome, selectedDigest }) {
      writes++;
      if (interrupt && (committed
          ? lastOutcome?.txId===interruptedTx && lastOutcome.status===boundary
          : pending?.txId===interruptedTx && pending.phase===boundary)) {
        const prepared = boundary==="PREPARED", stopped = boundary==="OLD_STOPPED";
        const request = committed ? lastOutcome.request : pending.request;
        check(request.op==="rollback" && request.expectedRevision===crashRevision &&
          selectedDigest===(committed ? v1 : v2).packageSha256 &&
          (committed ? !pending : pending.targetDigest===v1.packageSha256 &&
            pending.before.selectedDigest===v2.packageSha256 && pending.before.desiredEnabled===!stopFirst),
          "exact interrupted rollback selection and original request at "+boundary);
        check((prepared ? !attempt : attempt.originTxId===interruptedTx &&
          attempt.attemptedDigests.join()===(stopped ? "" : v1.packageSha256)) &&
          evaluations()===(prepared || stopped ? 1 : 2) && reads.length>beforeCrashReads &&
          reads.at(-1)===JSON.parse(current).revision &&
          (prepared && !stopFirst ? observed(null,"browser-default") : observed(null,"browser-default",null)),
          "no v1 publication and no second evaluation before the edit");
        let interruptedChild;
        if (stopFirst) {
          check(prepared && !live().length && lastOutcome.request.op==="disable" &&
            lastOutcome.txId==="stop-before-crash" && lastOutcome.status==="succeeded",
            "confirmed stop and no child at the inactive preparation boundary");
        } else if (prepared) {
          interruptedChild=await verifyChild("v2");
          check(interruptedChild.childID===owner.childID && interruptedChild.pid===owner.pid,
            "original v2 owner still alive at preparation");
        } else if (stopped) {
          await exited(owner);
          check(!live().length, "no running child before the candidate");
        } else {
          interruptedChild=await verifyChild("v1",owner);
        }
        await applyEdit();
        await unchanged("last edit before forced shutdown");
        finish({nonce,boot,checks,reads,values,children,session,boundary,evaluations:evaluations(),
          interruptedChild,failedReads,cleanups,runtime:Services.appinfo.version,
          journal:await IOUtils.readJSON(journal)});
        // Only the external driver ends this process. No host.close or
        // lifecycle continuation may turn this into an orderly shutdown.
        await new Promise(()=>{});
      }
      if (inactive && pending?.txId===inactiveTx && pending.phase==="PREPARED") {
        check(!editedAt && !attempt && pending.op==="rollback" && pending.targetDigest===v1.packageSha256 &&
          selectedDigest===v2.packageSha256 && pending.before.desiredEnabled===false &&
          reads.length>beforeInactiveReads && reads.at(-1)===JSON.parse(current).revision &&
          evaluations()===1 && observed(null,"browser-default",null) && !live().length,
          "inactive v1 passed preflight with schema 1 before the PREPARED edit");
        editedAt=reads.length;
        await applyEdit();
        return;
      }
      if (ready && pending?.txId==="ready-edit" && pending.phase==="CANDIDATE_READY") {
        if (pending.targetDigest===v2.packageSha256) {
          check(stagedChild && !stagedReplacement && selectedDigest===v2.packageSha256 &&
            attempt.attemptedDigests.join()===[v1.packageSha256,v2.packageSha256].join() &&
            evaluations()===3 && observed(null,"browser-default",null) && await same(edit),
            "compatible recovery staged once after the rejected v1");
          stagedReplacement=await verifyChild("v2",stagedChild);
          return;
        }
        check(!stagedChild && pending.op==="rollback" && pending.targetDigest===v1.packageSha256 &&
          selectedDigest===v2.packageSha256 && attempt.attemptedDigests.join()===v1.packageSha256 &&
          evaluations()===2 && observed(null,"browser-default",null),
          "v1 staged privately while v2 still selected");
        stagedChild=await verifyChild("v1",owner);
        await applyEdit();
        return;
      }
      if (late && lastOutcome?.txId==="late-edit" && lastOutcome.status==="committed_pending_publish") {
        check(!stagedChild && !pending && selectedDigest===v1.packageSha256 &&
          attempt.attemptedDigests.join()===v1.packageSha256 && evaluations()===2 &&
          observed(null,"browser-default",null),"v1 staged and committed without publication");
        stagedChild=await verifyChild("v1", owner);
        await applyEdit();
        return;
      }
      if (!fault || inaccessible || pending?.txId !== "interrupted" ||
          pending.phase !== "OLD_STOPPED") return;
      check(!attempt.attemptedDigests.length && pending.targetDigest === v1.packageSha256 &&
        values.at(-1) === null, "edit occurs after v2 retirement and before the v1 attempt");
      await applyEdit();
      inaccessible = true;
    },
    async readFindbarDataForTests() {
      if (inaccessible) {
        failedReads++;
        throw new Error("QA data unavailable");
      }
      const bytes = await read();
      reads.push(JSON.parse(String.fromCharCode(...bytes)).revision);
      return bytes;
    },
  });
  const revision = () => host.diagnostics().revision;
  const selected = (item, other) => {
    const state = host.diagnostics();
    check(!state.blocked && state.desiredEnabled && state.selectedPackageSha256 === item.packageSha256 &&
      state.selectedHealth === "verified" && state.rollback?.packageSha256 === other.packageSha256 &&
      host.windowIdsForTests().length === 1, item.version + " selected with verified health and exact rollback");
  };
  function stoppedV2(label) {
    const state = host.diagnostics();
    check(!state.blocked && state.desiredEnabled===false && state.selectedPackageSha256===v2.packageSha256 &&
      state.selectedHealth==="verified" && state.rollback?.packageSha256===v1.packageSha256 &&
      !host.windowIdsForTests().length && !live().length && values.at(-1)===null,
      label+" retains verified v2, v1 rollback and disabled intent without a live owner");
  }
  // The exact v1 rollback package is still in the cache after relaunch.
  // A new update must not use it, even with a broken current-data reader.
  async function refuseLowerUpdate(tx) {
    const before = await IOUtils.readUTF8(journal);
    const rev = revision(), consulted = reads.length, faults = failedReads;
    const evals = evaluations(), committed = writes, shown = JSON.stringify(values);
    check(!inaccessible, "data reader available before " + tx);
    let code;
    inaccessible = true;
    try {
      code = await host.update(tx,rev,v1.packageSha256).then(() => null, e => e.code);
    } finally {
      inaccessible = false;
    }
    check(code === "sequence-too-low" && failedReads === faults && reads.length === consulted,
      tx + " rejected by the release floor before touching data");
    check(revision() === rev && writes === committed && await IOUtils.readUTF8(journal) === before &&
      host.queryOutcome(tx) === "outcome_unknown_or_expired" && await same(current),
      tx + " preserves receipts, current bytes and the durable release floor");
    check(evaluations() === evals && JSON.stringify(values) === shown && !host.diagnostics().blocked,
      tx + " leaves the current host and publication unchanged");
    await unchanged(tx);
  }
  let owner, preflightJournal, crashRevision, beforeCrashReads;
  if (seed) {
    const stage = async item => {
      const meta = await host.stage(Uint8Array.from(packages[item.version]));
      check(Object.keys(item).every(key => item[key] === meta[key]), "signed " + item.version + " pinned");
    };
    await stage(v1);
    check((await host.install("install",revision(),v1.packageSha256)).status === "succeeded" &&
      !evaluations() && !live().length, "install only");
    check((await host.enable("enable",revision())).status === "succeeded" &&
      evaluations() === 1 && observed(null,"top"), "v1 active");
    owner = await verifyChild("v1");
    await stage(v2);
    const before = reads.length;
    check((await host.update("upgrade",revision(),v2.packageSha256)).status === "succeeded" &&
      reads.length > before && evaluations() === 2 && observed(null,"top",null,"browser-default"),
      "v2 accepts schema 1 and publishes once");
    selected(v2,v1);
    owner = await verifyChild("v2",owner);
    check(browser.tabs.length === 1 && browser.selectedTab === refs[0], "original tab retained through update");
    const added = browser.addTab(uri(1), options);
    browser.selectedTab = added;
    ss.setCustomTabValue(added, nonce, "1");
    refs.push(added);
    session = await saved();
    await applyEdit();
    await unchanged("post-update schema 2 edit");
  } else if (disabled) {
    stoppedV2("abandoned inactive rollback");
    const receipt=host.queryOutcome(interruptedTx);
    check(receipt.status==="failed_restored" && receipt.selectedVersion===v2.packageSha256 &&
      receipt.request.op==="rollback" && Number.isSafeInteger(receipt.request.expectedRevision) &&
      receipt.request.expectedRevision<revision() &&
      host.queryOutcome("stop-before-crash").status==="succeeded",
      "the disabled selection retains both the original stop and interrupted rollback receipts");
    const saved=await IOUtils.readUTF8(journal);
    check(!reads.length && !evaluations() && observed(null) && await same(current) &&
      (recovery ? writes===1 : writes===0 && durableBlock===saved),
      "no data reader, activation or recurring repair for the disabled feature");
    const before=writes;
    const replay=await host.rollback(interruptedTx,receipt.request.expectedRevision);
    check(JSON.stringify(replay)===JSON.stringify(receipt) && saved===await IOUtils.readUTF8(journal) &&
      writes===before && !reads.length && !evaluations() && !live().length &&
      observed(null) && await same(current),
      "the lost inactive response cannot cause a retry, publication or data migration");
    await refuseLowerUpdate("lower-disabled-"+boot);
    stoppedV2("after inactive replay");
    await unchanged("disabled crash recovery");
  } else if (unsupported) {
    const receipt=host.queryOutcome(interruptedTx);
    const selected=committed ? v1 : v2;
    check(host.diagnostics().blocked && !live().length && !evaluations() &&
      !host.windowIdsForTests().length && observed(null) && await same(current),
      "no compatible reader, no evaluation or child publication");
    check(receipt.status==="failed_quarantined" && receipt.selectedVersion===selected.packageSha256 &&
      receipt.request.op==="rollback" && Number.isSafeInteger(receipt.request.expectedRevision) &&
      receipt.request.expectedRevision<revision(),
      "quarantine retains the exact interrupted selection and request");
    const saved=await IOUtils.readUTF8(journal);
    if (recovery) {
      check(reads.length===1 && reads[0]===JSON.parse(current).revision && writes>0,
        "reject the only untried recovery candidate before evaluation");
    } else {
      check(!reads.length && !writes && durableBlock===saved,
        "subsequent startup cannot retry quarantined bytes or rewrite the journal");
    }
    const beforeWrites=writes, beforeReads=reads.length;
    const replay=await host.rollback(interruptedTx,receipt.request.expectedRevision);
    check(JSON.stringify(replay)===JSON.stringify(receipt) && await IOUtils.readUTF8(journal)===saved &&
      reads.length===beforeReads && writes===beforeWrites && !evaluations() && !live().length &&
      observed(null) && await same(current),
      "lost response replay cannot escape quarantine or mutate the incompatible edit");
    await unchanged("unsupported schema recovery");
  } else if (recovery || stable) {
    const state=host.diagnostics();
    const receipt=host.queryOutcome(interruptedTx);
    check(!state.blocked && state.desiredEnabled && state.selectedHealth==="verified" &&
      state.selectedPackageSha256===v2.packageSha256 &&
      (committed ? !state.rollback : state.rollback?.packageSha256===v1.packageSha256) &&
      host.windowIdsForTests().length===1 && evaluations()===1 && observed(null,"browser-default") &&
      reads.length && reads.every(r=>r===JSON.parse(current).revision),
      "reopen only the compatible v2 with the post-interruption revision");
    owner=await verifyChild("v2");
    check(receipt.status==="failed_restored" && receipt.selectedVersion===v2.packageSha256 &&
      receipt.request.op==="rollback" && Number.isSafeInteger(receipt.request.expectedRevision) &&
      receipt.request.expectedRevision<revision(), "the restored receipt belongs to the abandoned rollback");
    const saved = await IOUtils.readUTF8(journal);
    const committedWrites = writes, readCount=reads.length;
    const replay=await host.rollback(interruptedTx,receipt.request.expectedRevision);
    check(JSON.stringify(replay)===JSON.stringify(receipt) && saved===await IOUtils.readUTF8(journal) &&
      writes===committedWrites && reads.length===readCount && evaluations()===1 &&
      observed(null,"browser-default") && await same(current),
      "lost response replay cannot evaluate or rewrite the rollback or data");
    await refuseLowerUpdate("lower-after-"+boot);
    const active=await verifyChild("v2");
    check(owner.pid===active.pid && owner.childID===active.childID,
      "both retries retain the same compatible child");
    await unchanged("interrupted rollback recovery");
  } else if (quarantined) {
    const outcome=host.queryOutcome("late-edit");
    check(host.diagnostics().blocked && outcome.status==="failed_quarantined" &&
      outcome.selectedVersion===v1.packageSha256 && !host.windowIdsForTests().length &&
      observed(null) && !live().length && !evaluations() && !writes &&
      await IOUtils.readUTF8(journal)===durableBlock,
      "quarantine survives restart without a second evaluation or transaction");
    await unchanged("quarantined restart");
  } else if (retry) {
    stoppedV2("restart");
    await refuseLowerUpdate("lower-disabled");
    stoppedV2("rejected lower update");
    const stored=JSON.parse(await IOUtils.readUTF8(journal)).lifecycle.lastOutcome;
    const original=stored.request.expectedRevision;
    check(stored.txId===inactiveTx && stored.request.op==="rollback" &&
      stored.status==="failed_restored" && stored.selectedVersion===v2.packageSha256 &&
      Number.isSafeInteger(original) && original<revision() && !reads.length && !writes &&
      !evaluations() && observed(null), "disabled restart retains the original inactive rejection without execution");
    const result=await host.rollback(inactiveTx,original);
    const after=await IOUtils.read(journal);
    check(JSON.stringify(result)===JSON.stringify(stored) && !reads.length && !writes &&
      !evaluations() && observed(null) && await same(current) &&
      after.length===stoppedBytes.length && after.every((byte,i)=>byte===stoppedBytes[i]),
      "exact inactive retry returns the prior receipt with unchanged journal and synthetic bytes");
    stoppedV2("replay");
    await unchanged("inactive retry");
    check((await host.enable("enable-after-inactive",revision())).status==="succeeded" &&
      reads.length && reads.every(r=>r===JSON.parse(current).revision) && evaluations()===1 &&
      observed(null,"browser-default") && host.queryOutcome(inactiveTx).status==="failed_restored",
      "explicit enable starts only the compatible v2 and retains the failed rollback receipt");
    selected(v2,v1);
    owner=await verifyChild("v2");
    await unchanged("explicit re-enable");
  } else {
    const item = rollback || restored || ready || reopened || inactive || late || interrupt ? v2 : v1;
    selected(item, item === v2 ? v1 : v2);
    check(reads.length && reads.every(r => r === JSON.parse(current).revision) &&
      evaluations() === 1 && observed(null,item === v2 ? "browser-default" : "top"),
      "startup revalidates exact current edit before a single activation");
    owner = await verifyChild(item.version);
    await unchanged("reopen");
    if (interrupt) {
      if (stopFirst) {
        check((await host.disable("stop-before-crash",revision())).status==="succeeded" &&
          observed(null,"browser-default",null) && evaluations()===1,
          "disable before reserving the rollback");
        await exited(owner);
        stoppedV2("before inactive crash");
        await unchanged("explicit stop");
      }
      crashRevision=revision();
      beforeCrashReads=reads.length;
      await host.rollback(interruptedTx,crashRevision);
      throw new Error("missed interruption at "+boundary);
    } else if (rollback) {
      await refuseLowerUpdate("lower-active");
      selected(v2,v1);
      const retained = await verifyChild("v2");
      check(retained.pid === owner.pid && retained.childID === owner.childID,
        "the original v2 child still serves after the rejected lower update");
      const before = await IOUtils.readUTF8(journal);
      const oldRevision = revision();
      const beforeReads = reads.length;
      const error = await host.rollback("denied",oldRevision).then(() => null, e => e.code);
      check(error === "incompatible-data" && reads.length > beforeReads && reads.at(-1) === JSON.parse(current).revision,
        "schema 2 denies rollback before v1 evaluation");
      check(revision() === oldRevision && before === await IOUtils.readUTF8(journal) && await same(current) &&
        evaluations() === 1 && observed(null,"browser-default"), "rejection leaves journal, data and v2 publication unchanged");
      selected(v2,v1);
      const sameOwner = await verifyChild("v2");
      check(sameOwner.pid === owner.pid && sameOwner.childID === owner.childID, "same v2 process after refusal");
      await unchanged("refusal");
      await applyEdit();
      const beforeRetry = reads.length;
      check((await host.rollback("compatible",oldRevision)).status === "succeeded" &&
        reads.length > beforeRetry && reads.at(-1) === JSON.parse(edit).revision &&
        evaluations() === 2 && observed(null,"browser-default",null,"top"), "only the explicit schema 1 edit permits rollback");
      selected(v1,v2);
      owner = await verifyChild("v1",owner);
      await unchanged("code rollback");
    } else if (ready) {
      const result=await host.rollback("ready-edit",revision());
      check(stagedChild && result.status==="failed_restored" &&
        result.selectedVersion===v2.packageSha256 && host.queryOutcome("ready-edit").status===result.status &&
        reads.at(-1)===JSON.parse(edit).revision && evaluations()===3 &&
        observed(null,"browser-default",null,"browser-default"),
        "schema change after candidate staging restores only the compatible v2 publication");
      selected(v2,v1);
      const replacement=await verifyChild("v2",stagedChild);
      check(replacement.childID===stagedReplacement?.childID && replacement.pid===stagedReplacement?.pid &&
        replacement.childID!==owner.childID && replacement.childID!==stagedChild.childID &&
        await same(edit),"fresh v2 owner with the new revision intact");
      owner=replacement;
      await unchanged("pre-commit restoration");
    } else if (reopened) {
      check(host.queryOutcome("ready-edit").status==="failed_restored" && !failedReads && await same(current) &&
        observed(null,"browser-default") && evaluations()===1,
        "restart retains the newer edit and opens only the restored v2");
      await unchanged("restart after pre-commit restoration");
    } else if (inactive) {
      check((await host.disable("disable-before-edit",revision())).status==="succeeded" &&
        observed(null,"browser-default",null) && evaluations()===1, "disable the original v2 before rollback");
      await exited(owner);
      stoppedV2("disable");
      await unchanged("disabled v2");
      const expected=revision();
      beforeInactiveReads=reads.length;
      const result=await host.rollback(inactiveTx,expected);
      check(result.status==="failed_restored" && result.selectedVersion===v2.packageSha256 &&
        result.request.expectedRevision===expected && host.queryOutcome(inactiveTx).status===result.status &&
        reads.length>editedAt && reads.at(-1)===JSON.parse(edit).revision && await same(edit) &&
        evaluations()===1 && observed(null,"browser-default",null),
        "inactive rollback rechecks schema 2 after PREPARED without evaluating or publishing v1");
      stoppedV2("incompatible rollback");
      await unchanged("inactive rollback");
    } else if (late) {
      const result=await host.rollback("late-edit",revision());
      check(stagedChild && result.status==="failed_quarantined" &&
        result.selectedVersion===v1.packageSha256 && host.diagnostics().blocked &&
        !host.windowIdsForTests().length && evaluations()===2 &&
        reads.at(-1)===JSON.parse(edit).revision && observed(null,"browser-default",null),
        "published no v1 effect after a real schema change between commit and publication");
      await exited(stagedChild);
      check(!live().length && await same(edit),"both owners retired with the new edit intact");
      await unchanged("post-commit quarantine");
    } else if (fault) {
      check((await host.rollback("back-to-v2", revision())).status === "succeeded" &&
        evaluations() === 2 && observed(null,"top",null,"browser-default"),
        "healthy v2 before fault injection");
      selected(v2,v1);
      owner = await verifyChild("v2",owner);
      const error = await host.rollback("interrupted",revision()).then(() => null, e => e.code);
      check(error === "provider-unexpected" && inaccessible && failedReads === 1 &&
        host.diagnostics().blocked && evaluations() === 2 && observed(null,"top",null,"browser-default",null),
        "late read failure blocks both v1 and automatic fallback in this process");
      await exited(owner);
      await unchanged("blocked rollback");
    } else if (restored) {
      const outcome = host.queryOutcome("interrupted");
      check(outcome.status === "failed_restored" && outcome.selectedVersion === v2.packageSha256 &&
        !failedReads && evaluations() === 1 && await same(current),
        "only the compatible v2 was evaluated after restart");
      await unchanged("recovered rollback");
    } else {
      const outcome = host.queryOutcome("compatible");
      check(outcome.status === "succeeded" && outcome.selectedVersion === v1.packageSha256,
        "same successful code rollback on restart");
      const before = await IOUtils.readUTF8(journal);
      const expected = revision(), beforeWrites = writes, beforeReads = reads.length;
      const update = rev => host.update(preflightTx,rev,v2.packageSha256).then(() => null, e => e.code);
      if (preflight) {
        preflightJournal = before;
        await host.registerWindowCleanupForTests(host.windowIdsForTests()[0], () => { cleanups++; });
        inaccessible = true;
        const error = await update(expected);
        const state = host.diagnostics();
        check(error === "provider-unexpected" && failedReads === 1 &&
          state.blocked && state.blockCategory === "unexpected" && state.desiredEnabled &&
          state.selectedPackageSha256 === v1.packageSha256 && state.rollback?.packageSha256 === v2.packageSha256,
          "preflight failure blocks this host without changing the desired v1 selection");
        // Observe revocation before close() can mask an abandoned owner.
        const { evidence } = host.cleanupDiagnosticsForTests();
        check(observed(null,"top",null) && !host.windowIdsForTests().length && cleanups === 1 &&
          !["runtime-still-owned","window-admission-pending","window-detach-pending","signed-window-cleanup-pending"]
            .some(code => evidence.includes(code)), "preflight failure releases publication and window resources before close");
        await exited(owner);
        check(!live().length, "preflight failure retires the only child before close");
      } else {
        check(boot === "retained" && Number.isSafeInteger(previousRevision) && expected > previousRevision &&
          host.diagnostics().blockCategory === null && host.queryOutcome(preflightTx) === "outcome_unknown_or_expired",
          "restart recovers the prior v1 selection without replaying the unprepared update");
        check(await update(previousRevision) === "stale_revision" && !failedReads && observed(null,"top"),
          "a retry using the preflight revision cannot replace the recovered v1");
        selected(v1,v2);
        const sameOwner = await verifyChild("v1");
        check(sameOwner.pid === owner.pid && sameOwner.childID === owner.childID,
          "the recovered v1 child survives stale retry");
      }
      check(reads.length === beforeReads && evaluations() === 1 && writes === beforeWrites && revision() === expected &&
        host.queryOutcome(preflightTx) === "outcome_unknown_or_expired" &&
        await IOUtils.readUTF8(journal) === before && await same(current),
        "no candidate evaluation, journal write, receipt or data change for unprepared update");
      await unchanged(preflight ? "blocked preflight before close" : "stale preflight retry");
    }
  }
  await host.close();
  if (quarantined || ((unsupported || disabled) && stable)) {
    check(!writes && await IOUtils.readUTF8(journal)===durableBlock,
      disabled ? "closing a disabled restart preserves its receipt" : "closing a quarantined restart preserves its receipt");
  } else if (!unsupported && !disabled) await exited(owner);
  off();
  check(host.cleanupDiagnosticsForTests().proven && !live().length && values.at(-1) === null &&
    await same(edit ?? current), "verified cleanup does not rewind the latest edit");
  if (preflight) check(await IOUtils.readUTF8(journal) === preflightJournal,
    "closing the blocked host preserves the preflight journal for the next startup");
  await unchanged("host cleanup");
  return {session, evaluations:evaluations(), failedReads, cleanups, runtime:Services.appinfo.version,
    journal:await IOUtils.readJSON(journal)};
})().then(value => finish({nonce, boot, checks, reads, values, children, ...value}),
  error => finish({nonce, boot, checks, reads, values, children, error:String(error)}));
`;

function fixture(schemaVersion: number, value: boolean | string) {
  return JSON.stringify({
    schemaVersion,
    revision: crypto.randomUUID(),
    value,
  });
}

if (import.meta.main) {
  const boundary = signedEditInterruption(Deno.args);
  const stopFirst = Deno.args[0] === "--interrupt-inactive";
  const unsupported = Deno.args[2] === "--unsupported-schema";
  assertProcessRecoveryPlatform(Deno.build.os);
  const nonce = crypto.randomUUID();
  const dir = join(PROJECT_ROOT, "_dist", "feature-signed-data-" + nonce);
  const profile = join(dir, "profile");
  const path = join(dir, "trace.json");
  const port = reservePort();
  let server = reservePort();
  while (server === port) server = reservePort();
  await Deno.mkdir(dir, { mode: 0o700 });
  await writePrivateProfile(profile, port, server);
  await Deno.writeTextFile(
    join(profile, "user.js"),
    `
user_pref("browser.startup.homepage", "about:blank");
user_pref("browser.startup.page", 3);
user_pref("browser.sessionstore.newTabOnRestore", false);
user_pref("browser.warnOnQuit", false);
user_pref("browser.tabs.warnOnClose", false);
${boundary ? 'user_pref("browser.sessionstore.resume_from_crash", true);' : ""}
`,
    { append: true },
  );
  const trace = await buildTrace(nonce, port, server);
  console.log(path);
  try {
    const buildID2 =
      (await Deno.readTextFile(join(PROJECT_ROOT, "_dist", "buildid2"))).trim();
    assert(buildID2);
    const { policy, v1, v2 } = await signedFindbarPackages();
    assertEquals(policy.runtimeBuildId, trace.runtimeExpectedBuildId);
    const trialInputs = await signedTrialInputs(policy, v1.bytes, v2.bytes);
    const namespace = join(profile, "floorp-findbar-data-tests-" + nonce);
    const data = join(namespace, "findbar-placement.json");
    const journal = join(
      profile,
      "floorp-hotfix-signed-tests-v1",
      nonce,
      policy.featureId,
      "state.json",
    );
    const initial = fixture(1, false);
    const newer = fixture(2, "top");
    const compatible = fixture(1, true);
    const finalEdit = fixture(2, "top");
    const beforeReady = fixture(1, true);
    const afterReady = fixture(unsupported ? 3 : 2, "top");
    const beforeInactive = fixture(1, true);
    const afterInactive = fixture(2, "top");
    const beforeCommit = fixture(1, true);
    const afterCommit = fixture(2, "top");
    await Deno.mkdir(namespace, { mode: 0o700 });
    await Deno.writeTextFile(data, initial, { createNew: true, mode: 0o600 });
    let expectedSession: unknown, interruptedRequest: unknown;
    let disabledBytes: Uint8Array | undefined;
    for (
      const [index, step] of (boundary
        ? [
          { boot: "upgrade", current: initial, edit: newer },
          { boot: "interrupt-edit", current: beforeReady, edit: afterReady },
          { boot: "recover-edit", current: afterReady, edit: null },
          { boot: "stable-edit", current: afterReady, edit: null },
        ]
        : [
          { boot: "upgrade", current: initial, edit: newer },
          { boot: "rollback", current: newer, edit: compatible },
          { boot: "preflight-fault", current: compatible, edit: null },
          { boot: "retained", current: compatible, edit: null },
          { boot: "read-fault", current: compatible, edit: finalEdit },
          { boot: "restored", current: finalEdit, edit: null },
          { boot: "candidate-ready", current: beforeReady, edit: afterReady },
          { boot: "restored-v2", current: afterReady, edit: null },
          {
            boot: "inactive-rollback",
            current: beforeInactive,
            edit: afterInactive,
          },
          { boot: "inactive-retry", current: afterInactive, edit: null },
          { boot: "post-commit", current: beforeCommit, edit: afterCommit },
          { boot: "quarantined", current: afterCommit, edit: null },
        ]).entries()
    ) {
      const { boot, current, edit } = step;
      const launchId = index + 1;
      const seed = boot === "upgrade";
      const interrupt = boot === "interrupt-edit";
      const recovery = boot === "recover-edit", stable = boot === "stable-edit";
      const disabled = stopFirst && (recovery || stable);
      const rejected = !disabled && (recovery || stable) && unsupported;
      const committed = boundary === "committed_pending_publish";
      const fault = boot === "read-fault", restored = boot === "restored";
      const late = boot === "post-commit", quarantined = boot === "quarantined";
      const blocked = late || quarantined;
      const ready = boot === "candidate-ready",
        reopened = boot === "restored-v2";
      const inactive = boot === "inactive-rollback",
        retry = boot === "inactive-retry";
      const latestV2 = seed || fault || restored || ready || reopened ||
        inactive || retry || (interrupt && !committed) ||
        ((recovery || stable) && !(rejected && committed));
      const selected = latestV2 ? v2.metadata : v1.metadata;
      const other = latestV2 ? v1.metadata : v2.metadata;
      assertEquals(await Deno.realPath(data), data);
      if (ready || inactive || late || interrupt) {
        // A new explicit QA edit permits staging v1. The browser writes
        // another revision at the designated durable boundary.
        assertEquals(
          await Deno.readTextFile(data),
          interrupt
            ? newer
            : ready
            ? finalEdit
            : inactive
            ? afterReady
            : afterInactive,
        );
        await Deno.writeTextFile(data, current, { create: false });
      }
      assertEquals(await Deno.readTextFile(data), current);
      const launch = await launchFeatureBrowser(
        trace,
        profile,
        port,
        launchId,
        dir,
        trace.runtimeExpectedBuildId,
      );
      const pid = launch.root.pid;
      const scenario: Record<string, unknown> = {
        boot,
        boundary,
        stopFirst,
        unsupported,
        trialInputs,
        launchId,
        pid,
        buildID2,
        environment: Deno.build.target,
        mode: "test",
        profile,
      };
      trace.scenarios.push(scenario);
      let interruptedPid: number | undefined;
      let beforeKill: Uint8Array | undefined;
      try {
        await launch.client.send("WebDriver:SetTimeouts", { script: 70000 });
        const { value } = await launch.client.sendWithTimeout(
          "WebDriver:ExecuteAsyncScript",
          {
            script: exercise,
            args: [{
              boot,
              nonce,
              profile,
              pid,
              buildID2,
              policy,
              v1: v1.metadata,
              v2: v2.metadata,
              packages: seed ? { v1: [...v1.bytes], v2: [...v2.bytes] } : null,
              current,
              edit,
              boundary,
              stopFirst,
              maxBytes: 512,
            }],
          },
          75000,
        );
        Object.assign(scenario, value, { trialInputs });
        assertEquals(value.nonce, nonce);
        assertEquals(value.boot, boot);
        assert(!value.error, boot + " " + value.error);
        assert(value.checks.length > 0);
        for (const id of value.checks) {
          trace.assertions.push({ id, detail: boot, passed: true });
        }
        assertEquals(
          value.values,
          seed || fault
            ? [null, "top", null, "browser-default", null]
            : quarantined || rejected || disabled
            ? [null]
            : ready
            ? [null, "browser-default", null, "browser-default", null]
            : interrupt && boundary === "PREPARED" && !stopFirst
            ? [null, "browser-default"]
            : restored || reopened || inactive || retry || late || interrupt ||
                recovery || stable
            ? [null, "browser-default", null]
            : edit
            ? [null, "browser-default", null, "top", null]
            : [null, "top", null],
        );
        assertEquals(
          value.evaluations,
          interrupt && (boundary === "PREPARED" || boundary === "OLD_STOPPED")
            ? 1
            : quarantined || rejected || disabled
            ? 0
            : ready
            ? 3
            : inactive
            ? 1
            : edit
            ? 2
            : 1,
        );
        assertEquals(
          value.failedReads,
          boot === "preflight-fault" || fault ? 1 : 0,
        );
        assertEquals(value.cleanups, boot === "preflight-fault" ? 1 : 0);
        assertEquals(value.session.length, 2);
        if (seed) expectedSession = value.session;
        else assertEquals(value.session, expectedSession);
        const outcome = value.journal.lifecycle;
        assertEquals(outcome.selectedVersion, selected.packageSha256);
        assertEquals(outcome.selectedDigest, selected.packageSha256);
        assertEquals(
          outcome.rollbackDigest,
          committed && !rejected && (recovery || stable)
            ? null
            : other.packageSha256,
        );
        assertEquals(outcome.selectedHealth, "verified");
        assertEquals(
          outcome.selectedHealthBuild.runtimeBuildId,
          launch.buildId,
        );
        assertEquals(
          outcome.desiredEnabled,
          !inactive && !(stopFirst && !seed),
        );
        if (disabled) {
          assertEquals(value.children, []);
          assertEquals(value.reads, []);
          const stop = outcome.recentOutcomes.at(-1);
          assertEquals(stop.txId, "stop-before-crash");
          assertEquals(stop.request.op, "disable");
          assertEquals(stop.status, "succeeded");
        }
        if (inactive) assertEquals(outcome.lastOutcome.txId, "inactive-edit");
        if (retry) {
          assertEquals(outcome.lastOutcome.txId, "enable-after-inactive");
        }
        if (ready) assertEquals(outcome.lastOutcome.txId, "ready-edit");
        if (interrupt) {
          assertEquals(value.boundary, boundary);
          const tx = committed ? outcome.lastOutcome : outcome.pending;
          assertEquals(tx.txId, "rollback-with-new-edit");
          assertEquals(tx.request.op, "rollback");
          interruptedRequest = tx.request;
          if (committed) {
            assertEquals(outcome.pending, null);
          } else {
            assertEquals(tx.phase, boundary);
            assertEquals(tx.before.desiredEnabled, !stopFirst);
            assertEquals(tx.before.selectedDigest, v2.metadata.packageSha256);
            assertEquals(tx.targetDigest, v1.metadata.packageSha256);
          }
          if (boundary === "PREPARED") assertEquals(outcome.attempt, null);
          else {
            assertEquals(outcome.attempt.request, interruptedRequest);
            assertEquals(outcome.attempt.rejectedDigests, []);
            assertEquals(
              outcome.attempt.attemptedDigests,
              boundary === "OLD_STOPPED" ? [] : [v1.metadata.packageSha256],
            );
          }
          if (boundary === "OLD_STOPPED" || stopFirst) {
            assert(!value.interruptedChild);
          } else {
            const child = value.interruptedChild;
            assertEquals(child.health, boundary === "PREPARED" ? "v2" : "v1");
            assert(
              Number.isSafeInteger(child.pid) && child.pid > 0 &&
                child.pid !== pid,
            );
            interruptedPid = child.pid;
          }
          beforeKill = await Deno.readFile(journal);
          assertEquals(
            JSON.parse(new TextDecoder().decode(beforeKill)),
            value.journal,
          );
          assertEquals(await Deno.readTextFile(data), edit);
        } else if (rejected) {
          assertEquals(outcome.pending, null);
          assertEquals(
            outcome.attempt.attemptedDigests,
            committed || boundary === "CANDIDATE_READY"
              ? [v1.metadata.packageSha256]
              : [],
          );
          assertEquals(outcome.attempt.rejectedDigests, [
            v2.metadata.packageSha256,
          ]);
          assertEquals(outcome.attempt.request, interruptedRequest);
          assertEquals(value.children, []);
        } else if (blocked) {
          assertEquals(outcome.pending, null);
          assertEquals(outcome.attempt.attemptedDigests, [
            v1.metadata.packageSha256,
          ]);
          assertEquals(outcome.lastOutcome.txId, "late-edit");
        } else if (fault) {
          assertEquals(outcome.pending.txId, "interrupted");
          assertEquals(outcome.pending.phase, "OLD_STOPPED");
          assertEquals(outcome.pending.targetDigest, v1.metadata.packageSha256);
          assertEquals(outcome.attempt.attemptedDigests, [
            v1.metadata.packageSha256,
          ]);
          assertEquals(outcome.attempt.rejectedDigests, []);
          assertEquals(outcome.lastOutcome.txId, "back-to-v2");
        } else {
          assertEquals(outcome.pending, null);
          assertEquals(outcome.attempt, null);
        }
        assertEquals(
          outcome.blockedReason,
          rejected
            ? committed
              ? "recovery-fallback-rejected"
              : "recovery-preflight-rejected"
            : blocked
            ? "post-commit-data-rejected"
            : null,
        );
        if (recovery || stable) {
          const receipt = recovery || rejected || disabled
            ? outcome.lastOutcome
            : outcome.recentOutcomes.find((row: { txId: string }) =>
              row.txId === "rollback-with-new-edit"
            );
          assertEquals(receipt.txId, "rollback-with-new-edit");
          assertEquals(receipt.request, interruptedRequest);
          assertEquals(
            receipt.status,
            rejected ? "failed_quarantined" : "failed_restored",
          );
          assertEquals(receipt.selectedVersion, selected.packageSha256);
        }
        assertEquals(
          outcome.lastOutcome.status,
          interrupt && committed
            ? "committed_pending_publish"
            : blocked || rejected
            ? "failed_quarantined"
            : restored || ready || inactive || recovery || disabled
            ? "failed_restored"
            : "succeeded",
        );
        assertEquals(
          outcome.lastOutcome.request.op,
          interrupt && stopFirst
            ? "disable"
            : interrupt && !committed
            ? "startup_recovery"
            : restored || ready || inactive || blocked || recovery ||
                rejected || disabled
            ? "rollback"
            : retry
            ? "enable"
            : edit
            ? boot === "upgrade" ? "update" : "rollback"
            : "startup_recovery",
        );
        if (!interrupt) {
          await launch.client.executeScript(
            "Services.tm.dispatchToMainThread(() => Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit)); return true;",
          );
          launch.client.abort();
          assert(
            await settleWithin(launch.child.status, 30000),
            "orderly quit deadline",
          );
          assert((await launch.child.status).success, "orderly quit failed");
        }
      } finally {
        const stopped = await killBrowser(launch);
        scenario.exit = stopped.exit;
        assert(stopped.portClosed);
        if (interrupt) {
          assertEquals(stopped.exit.signal, "SIGKILL");
          if (interruptedPid !== undefined) {
            assert(
              stopped.processes.some((process) =>
                process.pid === interruptedPid
              ),
              "forced shutdown included the exact dedicated child",
            );
          }
        }
      }
      if (interrupt) {
        assert(beforeKill);
        assertEquals(await Deno.readFile(journal), beforeKill);
      }
      if (disabled) {
        if (recovery) disabledBytes = await Deno.readFile(journal);
        else {
          assert(disabledBytes);
          assertEquals(await Deno.readFile(journal), disabledBytes);
        }
      }
      const session = interrupt
        ? join(profile, "sessionstore-backups", "recovery.jsonlz4")
        : join(profile, "sessionstore.jsonlz4");
      assertEquals(await Deno.realPath(session), session);
      assert((await Deno.stat(session)).size > 0);
      assertEquals(await Deno.realPath(journal), journal);
      const record = validateM3cSignedJournal(
        JSON.parse(await Deno.readTextFile(journal)),
        policy.featureId,
      );
      assertEquals(record, scenario.journal);
      assertEquals(record.highWater, {
        packageSha256: v2.metadata.packageSha256,
        releaseSequence: 2,
      });
      assertEquals(record.packages.length, 2);
      for (const item of [v1, v2]) {
        assertEquals(
          record.packages.find((p) =>
            p.packageSha256 === item.metadata.packageSha256
          ),
          item.metadata,
        );
      }
      assertEquals(await Deno.realPath(data), data);
      const bytes = await Deno.readFile(data);
      const latest = edit ?? current;
      assertEquals(bytes, new TextEncoder().encode(latest));
      // Verify the data independently of the in-browser compatibility reader.
      const saved = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      );
      assertEquals(saved, {
        schemaVersion: unsupported && (interrupt || recovery || stable)
          ? 3
          : latestV2 || blocked || interrupt
          ? 2
          : 1,
        revision: JSON.parse(latest).revision,
        value: latestV2 || blocked || interrupt || rejected ? "top" : true,
      });
      assertEquals(selected.version, latestV2 ? "v2" : "v1");
      scenario.data = saved;
      trace.assertions.push({
        id: interrupt
          ? "confirmed SIGKILL preserved crash recovery, the exact journal, latest edit and v2 release floor"
          : "orderly quit persisted session, exact synthetic revision, verified selection and v2 release floor",
        detail: boot,
        passed: true,
      });
      await recordTrace(path, trace);
    }
    console.log("Passed", trace.assertions.length, "checks");
  } catch (error) {
    trace.failure = String(error);
    throw error;
  } finally {
    await recordTrace(path, trace);
  }
}
