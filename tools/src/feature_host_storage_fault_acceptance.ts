// SPDX-License-Identifier: MPL-2.0

// UV-15/20. Linux test build, deno run -A tools/src/feature_host_storage_fault_acceptance.ts
// Optional --stalled-candidate: stop unpublished Findbar v2 during CANDIDATE_READY.
// Optional --stalled-update-receipt: lose published Findbar v2 before its update receipt returns.
// Optional --stalled-queue: fill Findbar's normal queue behind a PREPARED update.
// Optional --stalled-rollback: hold a Core Findbar rollback across its deadline and restart.
// Optional --stalled-disable: hold Findbar's first PREPARED write across Core's stop deadline.
// Then replay the actual interrupted and successful stop with a contradictory
// enabled flag, revision or version, keeping the original bytes outside
// the disposable profile.
// Optional --stalled-disable-detach: also lose one isolated Findbar observer before shutdown.
// Optional --stalled-read: hold only the first journal read on a Forward test root.
// Optional --stalled-directory: delay root setup before any journal read.
// Optional --stalled-cache: delay the first lookup of the pinned Forward v1 package.
// Optional --stalled-load-lookup: delay finding that package after PREPARED.
// Optional --stalled-load: delay reading the selected Forward package after PREPARED.
// Optional --stalled-prepare: hold the initial Forward startup reservation before replacement.
// Optional --stalled-commit / --stalled-receipt: hold the Forward journal
// replacement immediately before publication or after publication, respectively.
// Default: obstruct IOUtils' temporary file with a non-empty directory.
// Optional --enospc: run unprivileged with /dev/fuse, mke2fs and fuse2fs
// (e2fsprogs 1.47). Only two private 4 MiB journal images may be filled.
// Optional --full-device: only the two QA journal temp files point at
// Linux /dev/full. This exercises ENOSPC on write without filling a disk.
// It does not test directory exhaustion or partially written sectors.
import { assert, assertEquals } from "@std/assert";
import { encodeHex } from "@std/encoding/hex";
import { join } from "@std/path";
import en from "../../i18n/en-US/browser-chrome.json" with { type: "json" };
import ja from "../../i18n/ja-JP/browser-chrome.json" with { type: "json" };
import { settleWithin } from "./async_utils.ts";
import { PROJECT_ROOT } from "./defines.ts";
import {
  checkFullDevice,
  mountJournal,
  storageMode,
} from "./feature_host_enospc.ts";
import {
  assertProcessRecoveryPlatform,
  buildTrace,
  killBrowser,
  recordTrace,
  reservePort,
  writePrivateProfile,
} from "./hotfix_process_recovery.ts";
import { launchFeatureBrowser } from "./feature_host_qa_environment.ts";

const observe = `
const { boot, nonce, pid, profile, buildID2, labels } = arguments[0];
const finish = arguments[arguments.length - 1];
const checks = [];
function check(ok, label) {
  if (!ok) throw new Error(label);
  checks.push(label);
}
async function until(test, label) {
  const deadline = Date.now() + 12000;
  while (!await test()) {
    if (Date.now() >= deadline) throw new Error("timeout " + label);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}
async function refusal(promise) {
  try { await promise; return null; } catch (error) { return error.message; }
}
(async () => {
  const prefs = Services.prefs;
  check(Services.appinfo.processID === pid &&
    Services.dirsvc.get("ProfD", Components.interfaces.nsIFile).path === profile, "owned profile and PID");
  check(prefs.getStringPref("nora.startup.mode") === "test" &&
    !prefs.getBoolPref("nora.dev.allow_http_loader") &&
    prefs.getBoolPref("nora.dev.findbar_placement_feature") &&
    prefs.getBoolPref("nora.dev.back_button_visibility_feature"), "test gates");
  const base = "resource://noraneko/modules/";
  const glue = base + "BrowserGlue.sys.mjs";
  check(Components.utils.isESModuleLoaded(glue) &&
    ChromeUtils.importESModule(base+"NoranekoConstants.sys.mjs").NoranekoConstants.buildID2 === buildID2,
    "current packaged Core preloaded");
  const { featureRecovery: core } = ChromeUtils.importESModule(glue);
  const find = "findbar-placement", back = "back-button-visibility";
  const status = id => core.snapshot().find(row => row.id === id)?.status;
  const ids = [find, back];
  const win = Services.wm.getMostRecentWindow("navigator:browser");
  const menu = "floorp-feature-recovery";
  const byId = id => win.document.getElementById(id);
  await until(() => win.gBrowserInit?.delayedStartupFinished && byId(menu) &&
    ids.every(id => status(id) && status(id) !== "starting"), "Core recovery menu and startup results");
  const blocked = boot === "blocked";
  const failed = boot === "unwritable" || boot === "corrupt";
  const changedBuild = boot === "stop-old-build" || boot === "stop-health-cleared";
  const recovered = boot === "disable-recovered" || boot === "disable-retained" || changedBuild;
  const inconsistent = boot.startsWith("invalid-stop-");
  const updateReceipt = boot === "stalled-update-receipt";
  const receiptRetained = boot === "receipt-retained";
  const expected = blocked ? "stopped" : failed ? "failed" : "active";
  if (receiptRetained) {
    check(!core.blocked && status(find)==="quarantined" && status(back)==="active",
      "restart preserves the failed publication quarantine and active Back");
  } else if (inconsistent) {
    check(!core.blocked && status(find)==="failed" && status(back)==="active",
      "contradictory stop prevents only Findbar startup");
  } else if (recovered) {
    check(!core.blocked && status(find)==="disabled" && status(back)==="active",
      "restart replays only the interrupted disable and leaves Back active");
  } else {
    check(core.blocked === blocked && ids.every(id => status(id) === expected), "automatic startup " + expected);
  }
  const hostURI = base + "feature-host/FeatureHost.sys.mjs";
  if (blocked) check(!Components.utils.isESModuleLoaded(hostURI), "Core skip does not load any host");

  const g = win.gBrowser, ss = win.SessionStore;
  await ss.promiseInitialized;
  await ss.promiseAllWindowsRestored;
  const queueFault = boot === "stalled-queue";
  const detachFault = boot === "stalled-disable-detach";
  const stopDuringWrite = queueFault || detachFault || boot === "stalled-disable";
  const rollbackFault = boot === "stalled-rollback", rollbackRecovered = boot === "rollback-recovered";
  const directoryFault = boot === "stalled-directory";
  const cacheFault = boot === "stalled-cache";
  const lookupFault = boot === "stalled-load-lookup";
  const loadFault = boot === "stalled-load";
  const prepareFault = boot === "stalled-prepare";
  const reservationFault = prepareFault || lookupFault || loadFault;
  const commitFault = boot === "stalled-commit", receiptFault = boot === "stalled-receipt";
  const finalFault = commitFault || receiptFault;
  const writeFault = prepareFault || finalFault;
  const openingFault = finalFault || reservationFault || cacheFault || directoryFault || boot === "stalled-read";
  if (boot === "prepare" || stopDuringWrite || openingFault || rollbackFault || updateReceipt) {
    const a = g.selectedTab;
    const principal = Services.scriptSecurityManager.getSystemPrincipal();
    const uri = "about:robots#uv15-" + nonce;
    a.linkedBrowser.loadURI(Services.io.newURI(uri + "-a"), {triggeringPrincipal:principal});
    const b = g.addTab(uri + "-b", {triggeringPrincipal:principal});
    g.selectedTab = b;
    await until(() => a.linkedBrowser.currentURI.spec === uri + "-a" &&
      b.linkedBrowser.currentURI.spec === uri + "-b", "synthetic tabs loaded");
    ss.setCustomTabValue(a, nonce, "a");
    ss.setCustomTabValue(b, nonce, "b");
    const { TabStateFlusher } = ChromeUtils.importESModule(
      "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
    await TabStateFlusher.flushWindow(win);
    if (stopDuringWrite || openingFault || rollbackFault || updateReceipt) {
      await until(async () => {
        await TabStateFlusher.flushWindow(win);
        return [a,b].every((tab,i)=>{
          const saved = JSON.parse(ss.getTabState(tab));
          return saved.entries[(saved.index || saved.entries.length)-1]?.url === uri+(i ? "-b" : "-a");
        });
      }, openingFault ? "synthetic histories committed before injecting opening fault" : "synthetic histories committed before injecting write fault");
    }
  }
  const tabs = ["a", "b"].map(tag => Array.from(g.tabs).find(t => ss.getCustomTabValue(t, nonce) === tag));
  check(tabs.every(t => t && !t.hidden) && g.selectedTab === tabs[1], "both tabs and post-edit selection available");
  if (!blocked) {
    const { M0FeatureHost, m0PayloadEvaluationsForTests: count } = ChromeUtils.importESModule(hostURI);
    if (receiptRetained) {
      const host = await M0FeatureHost.openFindbarPlacement();
      const state = host.diagnostics, receipt = state.lastOutcome;
      const replay = await host.update("uv15-receipt-"+nonce,receipt.request.expectedRevision,"v2");
      check(state.blockedReason==="post-terminal-failure" && receipt.status==="succeeded" &&
        JSON.stringify(replay)===JSON.stringify(receipt) && !host.runningLifecycleForTests && count()===1 &&
        !ChromeUtils.getAllDOMProcesses().some(p=>p.remoteType?.startsWith("webIsolated=https://fh-")) &&
        !core.windowPolicies(win).some(item=>item.id===find) &&
        core.windowPolicies(win).some(item=>item.id===back && item.lease.current()),
        "restart replays the original successful update without another evaluation, child or placement");
      check(g.tabs.length===2 && tabs.every((t,i)=>{
        const saved = JSON.parse(ss.getTabState(t));
        return t===g.tabs[i] && saved.entries[(saved.index||saved.entries.length)-1]?.url===
          "about:robots#uv15-"+nonce+"-"+(i ? "b" : "a");
      }), "both histories retain their order after publication failure");
    } else if (inconsistent) {
      check(count()===1 && await refusal(M0FeatureHost.openFindbarPlacement())==="invalid M0 state record" &&
        count()===1 && !ChromeUtils.getAllDOMProcesses().some(p=>p.remoteType?.startsWith("webIsolated=https://fh-")) &&
        !core.windowPolicies(win).some(item=>item.id===find) &&
        core.windowPolicies(win).some(item=>item.id===back && item.lease.current()),
        "explicit reopen rejects the journal before creating a child, evaluation or publication");
      check(g.tabs.length===2 && tabs.every((t,i)=>{
        const saved=JSON.parse(ss.getTabState(t));
        return t===g.tabs[i] && saved.entries[(saved.index||saved.entries.length)-1]?.url===
          "about:robots#uv15-"+nonce+"-"+(i ? "b" : "a");
      }), "both histories and their order survive a contradictory stop");
    } else if (recovered) {
      const host = await M0FeatureHost.openFindbarPlacement();
      const state = host.diagnostics;
      const outcome = state.lastOutcome;
      check(count()===1 && !state.desiredEnabled && !state.pending && !state.attempt &&
        outcome?.status==="succeeded" && outcome.request.op==="disable" &&
        host.queryOutcome(outcome.txId).status==="succeeded" && !host.windowIdsForTests.length &&
        !host.runningLifecycleForTests && !host.runningScopeDiagnosticsForTests.resources &&
        !ChromeUtils.getAllDOMProcesses().some(p=>p.remoteType?.startsWith("webIsolated=https://fh-")),
        "Findbar remains disabled without evaluation, a new child or any effects");
      if(changedBuild)check(state.selectedHealth==="unverified" && state.selectedHealthBuild===null,
        "finishing a stop never restores another build's health proof");
      check(core.windowPolicies(win).some(item=>item.id===back && item.lease.current()) &&
        !core.windowPolicies(win).some(item=>item.id===find),"Back alone published");
      check(g.tabs.length===2 && tabs.every((t,i)=>{
        const state = JSON.parse(ss.getTabState(t));
        return t===g.tabs[i] && state.entries[(state.index||state.entries.length)-1]?.url===
          "about:robots#uv15-"+nonce+"-"+(i ? "b" : "a");
      }),"original tab order and both histories after disable");
    } else if (failed) {
      check(count() === 0, "no initial evaluation from failed recovery");
      const failure = await refusal(M0FeatureHost.openFindbarPlacement());
      check(boot === "unwritable" ? failure === "storage_failed" : Boolean(failure), "explicit reopen also fails");
      check(await refusal(core.disable(back)) === "Feature not active" && count() === 0,
        "no successful disable or evaluation from unavailable host");
    } else {
      const host = await M0FeatureHost.openFindbarPlacement();
      const { observeFindbarPlacement } = ChromeUtils.importESModule(base+"feature-host/FindbarPlacement.sys.mjs");
      const { observeBackButtonVisibility } = ChromeUtils.importESModule(base+"feature-host/BackButtonVisibility.sys.mjs");
      const values = [];
      let visibility;
      const release = observeFindbarPlacement(win, value => values.push(value));
      const releaseBack = observeBackButtonVisibility(win, value => visibility = value);
      try {
        await until(() => values.at(-1) === (rollbackRecovered ? "browser-default" : "top") &&
          visibility === "user-setting", "both policies registered");
        const state = host.diagnostics;
        check(count() === 2 && state.selectedVersion === (rollbackRecovered ? "v2" : "v1"),
          "both enabled from original selection");
        if (openingFault) {
          const { createFeatureHostForTests } = ChromeUtils.importESModule(hostURI);
          const { FORWARD_BUTTON_VISIBILITY_DEFINITION: definition, observeForwardButtonVisibility } =
            ChromeUtils.importESModule(base+"feature-host/ForwardButtonVisibility.sys.mjs");
          const root = PathUtils.join(profile,"floorp-hotfix-m0-tests","feature-"+nonce);
          const file = PathUtils.join(root,"state.json");
          const io = Components.utils.getGlobalForObject(M0FeatureHost).IOUtils;
          check(/^[a-f0-9-]{36}$/.test(nonce) && !await io.exists(root) &&
            !prefs.getBoolPref("nora.dev.forward_button_visibility_feature",false),
            "new isolated Forward test root without automatic activation");
          const peer = core.windowPolicies(win).find(item => item.id === back)?.lease;
          const notices = [];
          const unsubscribe = observeForwardButtonVisibility(win,value => notices.push(value));
          const published = (...items) => JSON.stringify(notices) === JSON.stringify(items);
          const reopen = () => createFeatureHostForTests(definition,true,root,true);
          // Avoid the QA handle's own existence check when counting duplicate
          // admissions against the in-flight write.
          const duplicate = () => writeFault
            ? M0FeatureHost.openForTests(root,true,true,undefined,undefined,definition) : reopen();
          const read = Object.getOwnPropertyDescriptor(io,"read");
          const mkdir = Object.getOwnPropertyDescriptor(io,"makeDirectory");
          const write = Object.getOwnPropertyDescriptor(io,"write");
          const entered = Promise.withResolvers(), gate = Promise.withResolvers();
          let dirs = 0, reads = 0, writes = 0, pending, expired, fresh;
          const expectedReads = directoryFault || cacheFault ? 0 : 1;
          const fixture = definition.fixtures.v1;
          const cache = PathUtils.join(root,"packages",fixture.digest+".js");
          const exists = Object.getOwnPropertyDescriptor(io,"exists");
          const writeUTF8 = Object.getOwnPropertyDescriptor(io,"writeUTF8");
          let probes = 0, cacheWrites = 0, loads = 0;
          let submitted, resumed, extraLookups = 0;
          const stat = Object.getOwnPropertyDescriptor(io,"stat");
          function metadata(path) {
            if (submitted && path === file) extraLookups++;
            return stat.value.apply(this,arguments);
          }
          function lookup(path) {
            if (submitted && typeof path === "string" && (path === root || path.startsWith(root+"/"))) extraLookups++;
            if (path !== cache || ++probes !== 1 || !(cacheFault || lookupFault)) return exists.value.apply(this,arguments);
            // Resolve a real cache miss before creation or a real hit after
            // PREPARED. Neither can authorize more work once open has expired.
            pending = gate.promise.then(() => exists.value.apply(this,arguments));
            entered.resolve();
            return pending;
          }
          function store(path) {
            if (path === cache) cacheWrites++;
            return writeUTF8.value.apply(this,arguments);
          }
          function setup(path) {
            if (path !== root || ++dirs !== 1 || !directoryFault) return mkdir.value.apply(this,arguments);
            pending = gate.promise.then(() => mkdir.value.apply(this,arguments));
            entered.resolve();
            return pending;
          }
          function intercept(path) {
            const hold = path === file ? ++reads === 1 && expectedReads && !reservationFault && !finalFault
              : (reservationFault || finalFault) && path === cache && ++loads === 1 && loadFault;
            if (!hold) return read.value.apply(this,arguments);
            pending = gate.promise.then(() => read.value.apply(this,arguments));
            entered.resolve();
            return pending;
          }
          function monitor(path,bytes,options) {
            if (path === file) writes++;
            if (path === file && finalFault && submitted && !resumed) {
              resumed = JSON.parse(new TextDecoder().decode(bytes));
            }
            if (path === file && writeFault && !submitted) {
              const {pending:intent,lastOutcome} = JSON.parse(new TextDecoder().decode(bytes));
              // PREPARED also carries the previous successful outcome. Hold
              // only this startup's own commit or terminal receipt.
              const match = prepareFault
                ? writes === 1 && intent?.op === "startup_recovery" && intent.phase === "PREPARED"
                : !intent && lastOutcome?.request.op === "startup_recovery" &&
                  lastOutcome.status === (commitFault ? "committed_pending_publish" : "succeeded");
              if (match && options.tmpPath === file+".tmp" && options.flush) {
                submitted = Uint8Array.from(bytes);
                pending = gate.promise.then(() => write.value.apply(this,arguments));
                entered.resolve();
                return pending;
              }
            }
            return write.value.apply(this,arguments);
          }
          function independent(label) {
            check(ids.every(id => status(id) === "active") && host.recoveryStatus === "active" &&
              values.at(-1) === "top" && peer?.current() && visibility === "user-setting",
              label+" Findbar and Back remain active");
            peer.include(false);
            check(visibility === null,label+" independent Back exclusion");
            peer.include(true);
            check(visibility === "user-setting",label+" independent Back restoration");
            for (const [i,tab] of tabs.entries()) {
              g.selectedTab = tab;
              const saved = JSON.parse(ss.getTabState(tab));
              check(g.tabs[i] === tab && g.selectedTab === tab && !tab.hidden &&
                saved.entries[(saved.index || saved.entries.length)-1].url ===
                  "about:robots#uv15-"+nonce+"-"+(i ? "b" : "a"), label+" tab "+i+" remains usable");
            }
          }
          async function seedJournal() {
            const seed = await createFeatureHostForTests(definition,true,root,false);
            check(seed.root === root && seed.host.recoveryStatus === "active" &&
              seed.host.diagnostics.selectedDigest === definition.fixtures.v1.digest &&
              count() === 3 && published(null,"user-setting"), "Forward v1 activated once before restart");
            const stopped = await seed.shutdownForRestartForTests();
            const before = await io.readUTF8(file);
            const saved = JSON.parse(before);
            check(!stopped.errors.length && !stopped.timedOut && published(null,"user-setting",null) &&
              saved.desiredEnabled && saved.selectedHealth === "verified" && !saved.pending && !saved.attempt,
              "clean stop leaves a real enabled journal requiring recovery");
            return {seed,before,saved};
          }
          try {
            const {seed,before,saved} = cacheFault ? {} : await seedJournal();
            if (cacheFault || lookupFault || writeFault) {
              Object.defineProperty(io,"exists",{...exists,value:lookup});
              Object.defineProperty(io,"writeUTF8",{...writeUTF8,value:store});
            }
            let reservedBytes, prepared, delivery;
            const inactive = receiptFault
              ? [null,"user-setting",null,"user-setting",null] : [null,"user-setting",null];
            async function sameJournal() {
              if (!reservationFault && !finalFault) return await io.readUTF8(file) === before;
              // Inspect bytes independently of the host read counter.
              const bytes = await read.value.call(io,file);
              return bytes.length === reservedBytes.length && bytes.every((byte,i) => byte === reservedBytes[i]);
            }
            async function unchanged(held = false) {
              if (finalFault) {
                const expected = held && receiptFault ? inactive.slice(0,-1) : inactive;
                let visible;
                observeForwardButtonVisibility(win,value => visible = value)();
                return !resumed && dirs === 1 && reads === 1 && probes === 1 && loads === 1 && !extraLookups && !cacheWrites &&
                  writes === delivery.stateRevision-saved.stateRevision && count() === 4 &&
                  published(...expected) && visible === expected.at(-1) && await sameJournal();
              }
              if (dirs !== 1 || reads !== expectedReads || writes !== (reservationFault ? 1 : 0) ||
                (loadFault && loads !== 1) || (prepareFault && (loads || probes || extraLookups || cacheWrites))) return false;
              if (lookupFault && (loads || probes !== 1 || cacheWrites)) return false;
              if (cacheFault) return probes === 1 && !cacheWrites && count() === 2 && published(null) &&
                !await io.exists(file) && !(await io.getChildren(PathUtils.parent(cache))).length;
              return count() === 3 && published(null,"user-setting",null) && await sameJournal();
            }
            if (prepareFault) reservedBytes = await read.value.call(io,file);
            if (writeFault) Object.defineProperty(io,"stat",{...stat,value:metadata});
            Object.defineProperty(io,"read",{...read,value:intercept});
            Object.defineProperty(io,"makeDirectory",{...mkdir,value:setup});
            Object.defineProperty(io,"write",{...write,value:monitor});
            const started = ChromeUtils.now();
            const deadline = new Promise((_,reject) => {
              expired = win.setTimeout(() => reject(new Error("initial I/O test exceeded 60 s")),60000);
            });
            const bounded = promise => Promise.race([promise,deadline]);
            let openingError;
            const first = refusal(createFeatureHostForTests(definition,true,root,!cacheFault).catch(error=>{
              openingError=error;
              throw error;
            }));
            await bounded(entered.promise);
            if (reservationFault) {
              // Compare the exact write intent or the already durable reservation.
              if (loadFault || lookupFault) reservedBytes = await read.value.call(io,file);
              const record = JSON.parse(new TextDecoder().decode(prepareFault ? submitted : reservedBytes));
              prepared = record.pending;
              const attempt = record.attempt;
              check(record.stateRevision === saved.stateRevision+1 && record.desiredEnabled &&
                record.selectedDigest === fixture.digest && !record.blockedReason &&
                JSON.stringify(record.lastOutcome) === JSON.stringify(saved.lastOutcome) &&
                prepared.op === "startup_recovery" && prepared.phase === "PREPARED" &&
                prepared.before.desiredEnabled && prepared.before.selectedDigest === fixture.digest &&
                prepared.targetVersion === "v1" && prepared.targetDigest === fixture.digest &&
                prepared.request.op === prepared.op && prepared.request.recoveryEpoch === prepared.txId &&
                attempt.recoveryEpoch === prepared.txId && attempt.originTxId === prepared.txId &&
                attempt.targetDigest === fixture.digest && !attempt.attemptedDigests.length &&
                !attempt.rejectedDigests.length && JSON.stringify(attempt.request) === JSON.stringify(prepared.request) &&
                await unchanged(), "one PREPARED startup with neither attempted nor rejected digests before package delivery");
            }
            if (finalFault) {
              reservedBytes = await read.value.call(io,file);
              const durable = JSON.parse(new TextDecoder().decode(reservedBytes));
              delivery = JSON.parse(new TextDecoder().decode(submitted));
              const attempt = durable.attempt, result = delivery.lastOutcome;
              const prior = commitFault ? durable.pending : durable.lastOutcome;
              check(durable.stateRevision+1 === delivery.stateRevision && durable.desiredEnabled &&
                durable.selectedDigest === fixture.digest && !durable.blockedReason && !delivery.blockedReason &&
                (commitFault ? prior.phase === "CANDIDATE_READY" && prior.targetDigest === fixture.digest
                  : !durable.pending && prior.status === "committed_pending_publish") &&
                attempt.originTxId === result.txId && attempt.targetDigest === fixture.digest &&
                JSON.stringify(attempt.attemptedDigests) === JSON.stringify([fixture.digest]) &&
                !attempt.rejectedDigests.length && prior.txId === result.txId && result.txId !== saved.lastOutcome.txId &&
                result.request.recoveryEpoch === result.txId && JSON.stringify(prior.request) === JSON.stringify(result.request) &&
                JSON.stringify(attempt.request) === JSON.stringify(result.request),
                "the in-flight startup matches one durable v1 attempt and its original request");
              check(!delivery.pending && delivery.desiredEnabled && delivery.selectedDigest === fixture.digest &&
                delivery.selectedHealth === "verified" && result.selectedVersion === "v1" &&
                (commitFault ? JSON.stringify(delivery.attempt) === JSON.stringify(attempt) : delivery.attempt === null) &&
                JSON.stringify(delivery.recentOutcomes) === JSON.stringify([...saved.recentOutcomes,saved.lastOutcome]) &&
                await unchanged(true), commitFault ? "commit held before any new publication" :
                  "success receipt held with Forward already visible");
            }
            const concurrent = refusal(duplicate());
            independent("during initial I/O");
            const results = await bounded(Promise.all([first,concurrent]));
            const elapsed = ChromeUtils.now()-started;
            check(results.every(reason => reason === "recovery-deadline") && dirs === 1 && reads === expectedReads &&
              Math.ceil(elapsed) >= 30000 && elapsed < 60000,
              "one 30 s recovery budget for both opens, observed "+Math.round(elapsed)+" ms");
            const moduleURI = base+"feature-host/M0ModuleHost.sys.mjs";
            const { M0RecoveryDeadline } = ChromeUtils.importESModule(moduleURI);
            check(openingError instanceof M0RecoveryDeadline,"actual opening hit the packaged recovery timer");
            if (boot === "stalled-read") {
              // BrowserGlue has already registered all six built-ins. Exercise
              // the packaged Core and its timer in a second Gecko module loader.
              const opts = {global:"devtools"};
              const { featureRecovery: isolated } = ChromeUtils.importESModule(base+"FeatureRecovery.sys.mjs",opts);
              const { withM0Deadline } = ChromeUtils.importESModule(moduleURI,opts);
              const before = JSON.stringify(core.diagnostics());
              check(isolated !== core && !isolated.snapshot().length,"independent Core startup registry");
              const wait = Promise.withResolvers();
              try {
                isolated.start(find,()=>withM0Deadline(wait.promise,10,"recovery"));
                isolated.start(back,()=>Promise.reject(new Error(openingError.message)));
                await until(()=>isolated.snapshot().every(row=>row.status==="failed"),"both startup failures reported");
                const rows = isolated.diagnostics().features;
                check(rows.length===2 && rows[0].id===find && rows[0].reason==="startup_deadline" &&
                  rows[1].id===back && rows[1].reason==="startup_failed" &&
                  rows.every(row=>row.version===null && row.phase===null) && !isolated.localHistory().length &&
                  JSON.stringify(core.diagnostics())===before,
                  "packaged Core distinguishes its own deadline from identical provider text without touching live hosts");
              } finally {
                wait.resolve();
              }
            }
            if (finalFault) check(await unchanged(),
              "deadline leaves no live Forward effect, reread or replacement while the final write is held");
            if (loadFault || lookupFault) check(await unchanged(), "deadline preserves the exact unattempted reservation");
            if (prepareFault) check(await unchanged(), "deadline leaves the original journal intact with one write held");
            check(await bounded(refusal(duplicate())) === "recovery-deadline" && await unchanged(),
              "another open cannot start more I/O while the expired one is pending");
            if (!cacheFault) {
              await bounded(seed.cleanup());
              check(await sameJournal(),"an obsolete test handle cannot remove a root with I/O in progress");
            }
            independent("after recovery deadline");
            gate.resolve();
            const bytes = await bounded(pending);
            // Let the real I/O and its owner finalizers settle before the
            // positive control. No retry loop or simulated recovery clock.
            await bounded(new Promise(resolve => Services.tm.dispatchToMainThread(resolve)));
            if (cacheFault) {
              check(bytes === false && await unchanged(),
                "late cache miss cannot write the package or journal, evaluate Forward or publish");
            } else if (finalFault) {
              reservedBytes = submitted;
              check(await unchanged(), "only the late "+delivery.lastOutcome.status+" bytes land without reactivation");
            } else if (prepareFault) {
              reservedBytes = submitted;
              check(await unchanged(), "late write persists only the submitted PREPARED bytes without package I/O or activation");
            } else if (lookupFault) {
              check(bytes===true && await unchanged(),
                "late positive cache lookup cannot submit a package read after expiry (reads="+loads+")");
            } else if (loadFault) {
              check(new TextDecoder().decode(bytes) === fixture.source && await unchanged(),
                "late valid v1 bytes leave PREPARED identical without activation, rejection or another write");
            } else {
              check((directoryFault ? await io.exists(root) : new TextDecoder().decode(bytes) === before) &&
                await unchanged(), "late completion cannot evaluate Forward, publish or write a recovery record");
            }
            fresh = await bounded(reopen());
            const current = fresh.host.diagnostics;
            const totalReads = cacheFault ? 0 : expectedReads+1;
            const evaluations = cacheFault ? 3 : finalFault ? 5 : 4;
            const active = cacheFault ? [null,"user-setting"] : [...inactive,"user-setting"];
            check(fresh.host !== seed?.host && fresh.host.recoveryStatus === "active" &&
              current.desiredEnabled && current.selectedHealth === "verified" &&
              current.selectedDigest === (cacheFault ? fixture.digest : saved.selectedDigest) && !current.pending && !current.attempt &&
              current.lastOutcome.request.op === "startup_recovery" && current.lastOutcome.status === "succeeded" &&
              dirs === 2 && reads === totalReads && writes > 0 &&
              current.stateRevision === (cacheFault ? 0 : saved.stateRevision)+writes &&
              await io.readUTF8(file) === JSON.stringify(current) && count() === evaluations &&
              fresh.host.evaluationCountForTests === 1 && published(...active),
              "only a new open after settlement activates v1 exactly once");
            if (reservationFault) {
              const result = current.lastOutcome;
              if (lookupFault) check(probes===2 && !cacheWrites,
                "a fresh owner alone checks the existing package again without rewriting it");
              check(loads === (loadFault ? 2 : 1) && result.txId === prepared.txId && result.selectedVersion === "v1" &&
                JSON.stringify(result.request) === JSON.stringify(prepared.request) &&
                JSON.stringify(fresh.host.queryOutcome(prepared.txId)) === JSON.stringify(result) &&
                JSON.stringify(current.recentOutcomes) === JSON.stringify([...saved.recentOutcomes,saved.lastOutcome]),
                "fresh load completes the reserved request once and retains the earlier confirmed outcome");
            }
            if (finalFault) {
              // This built-in Forward fingerprint allows a single re-publication.
              // A durable success instead belongs to history on the next startup.
              const original = delivery.lastOutcome;
              const recovered = fresh.host.queryOutcome(original.txId);
              const history = receiptFault ? [...delivery.recentOutcomes,original] : delivery.recentOutcomes;
              check(resumed.stateRevision === delivery.stateRevision+1 && resumed.pending.txId === current.lastOutcome.txId &&
                resumed.pending.phase === (commitFault ? "OLD_STOPPED" : "PREPARED") &&
                JSON.stringify(resumed.lastOutcome) === JSON.stringify(original) &&
                loads === 2 && probes === 2 && !cacheWrites &&
                JSON.stringify(current.recentOutcomes) === JSON.stringify(history) &&
                recovered.status === "succeeded" && recovered.selectedVersion === "v1" &&
                JSON.stringify(recovered.request) === JSON.stringify(original.request) &&
                (commitFault ? current.lastOutcome.txId === original.txId :
                  current.lastOutcome.txId !== original.txId && JSON.stringify(recovered) === JSON.stringify(original)),
                commitFault ? "publication retry completes the original startup exactly once" :
                  "fresh startup preserves the original successful receipt without retrying it");
            }
            independent("after fresh open");
            if (!cacheFault) await bounded(seed.shutdownForRestartForTests());
            check((await bounded(reopen())).host === fresh.host && dirs === 2 && reads === totalReads &&
              count() === evaluations && published(...active),
              cacheFault ? "reopen reuses the new owner" : "obsolete restart handle cannot displace the new owner");
            const closed = await bounded(fresh.shutdown());
            if (cacheFault) check(probes >= 2 && cacheWrites === 1 && await io.readUTF8(cache) === fixture.source,
              "fresh open alone stores the exact pinned v1 package once");
            check(!closed.errors.length && !closed.timedOut && published(...active,null),
              "fresh Forward host releases its publication");
          } finally {
            win.clearTimeout(expired);
            if (writeFault) Object.defineProperty(io,"stat",stat);
            if (cacheFault || lookupFault || writeFault) {
              Object.defineProperty(io,"exists",exists);
              Object.defineProperty(io,"writeUTF8",writeUTF8);
            }
            Object.defineProperty(io,"read",read);
            Object.defineProperty(io,"makeDirectory",mkdir);
            Object.defineProperty(io,"write",write);
            gate.resolve();
            unsubscribe();
          }
        }
        if (stopDuringWrite) {
          check(prefs.getBoolPref("nora.dev.findbar_placement_process") &&
            !prefs.getBoolPref("nora.dev.back_button_visibility_process",false), "only Findbar uses a dedicated child");
          const processes = () => ChromeUtils.getAllDOMProcesses().filter(p =>
            /^webIsolated=https:\\/\\/fh-[a-f0-9-]{36}\\.invalid$/.test(p.remoteType));
          const [child] = processes();
          const info = await ChromeUtils.requestProcInfo();
          const row = info.children.find(p => p.pid === child?.osPid);
          check(processes().length === 1 && child.canSend && child.osPid > 0 && child.osPid !== pid &&
            row?.childID === child.childID && row.type === "webIsolated" && !row.windows.length &&
            "webIsolated="+row.origin === child.remoteType &&
            await child.getExistingActor("NRWindowPolicyProcess").sendQuery("Health") === "v1",
            "one healthy Findbar v1 child without browser tabs");
          const policy = id => core.windowPolicies(win).find(item => item.id === id)?.lease;
          const prior = policy(find), peer = policy(back);
          check(prior?.current() && peer?.current() && !prior.signal.aborted &&
            host.windowIdsForTests.length === 1, "two live independent policy leases");
          const file = PathUtils.join(profile,"floorp-feature-"+find,"state.json");
          const io = Components.utils.getGlobalForObject(M0FeatureHost).IOUtils;
          const before = await io.readUTF8(file);
          const original = Object.getOwnPropertyDescriptor(io,"write");
          const disable = host.disable;
          const entered = Promise.withResolvers(), gate = Promise.withResolvers();
          const calls = [];
          const updateTx = "uv15-queue-"+nonce;
          const queued = [], rejectedIds = [];
          let settled = 0;
          const track = work => refusal(work).finally(()=>settled++);
          let pending, writes = 0, expired;
          // Only the isolated host in this profile also watches application quit.
          // Remove its first registration at the service so Gecko itself rejects
          // the duplicate removal. Never replace the shared observer service.
          function loseObserver() {
            const topics = ["domwindowopened","browser-delayed-startup-finished",
              "domwindowclosed","quit-application-granted"];
            const observers = topic => {
              const list = Services.obs.enumerateObservers(topic), seen = new Set();
              while (list.hasMoreElements()) seen.add(list.getNext());
              return seen;
            };
            const [opened,...others] = topics.map(observers);
            const matches = [...opened].filter(item => others.every(set=>set.has(item)));
            check(matches.length===1 && host.windowLifecycleDiagnosticsForTests.observers,
              "only isolated Findbar watches the three window topics and quit");
            const observer = matches[0].QueryInterface(Components.interfaces.nsIObserver);
            Services.obs.removeObserver(observer,topics[0]);
            let failed = false;
            try { Services.obs.removeObserver(observer,topics[0]); } catch { failed = true; }
            check(failed && !observers(topics[0]).has(matches[0]) &&
              topics.slice(1).every(topic=>observers(topic).has(matches[0])),
              "Gecko rejects duplicate removal of only the first Findbar observer");
            return () => topics.every(topic=>!observers(topic).has(matches[0]));
          }
          // Only delay the first matching write in this newly created profile.
          // Forward all writes and disable calls, including any unexpected retry.
          function intercept(path, bytes, options) {
            if (path === file && ++writes === 1) {
              const record = JSON.parse(new TextDecoder().decode(bytes));
              if (record.featureId === find && record.pending?.op === (queueFault ? "update" : "disable") &&
                  record.pending.phase === "PREPARED" && options.tmpPath === file+".tmp" && options.flush) {
                pending = record;
                entered.resolve();
                return gate.promise.then(() => original.value.call(io,path,bytes,options));
              }
            }
            return original.value.apply(this,arguments);
          }
          function independent(label) {
            check(peer.current() && status(back) === "active" && visibility === "user-setting",
              label+" Back stays active");
            peer.include(false);
            check(visibility === null,label+" Back can be excluded");
            peer.include(true);
            check(visibility === "user-setting",label+" Back can be restored");
            for (const [i,tab] of tabs.entries()) {
              g.selectedTab = tab;
              const saved = JSON.parse(ss.getTabState(tab));
              check(g.selectedTab === tab && !tab.hidden &&
                saved.entries[(saved.index || saved.entries.length)-1].url ===
                  "about:robots#uv15-"+nonce+"-"+(i ? "b" : "a"), label+" tab "+i+" remains usable");
            }
          }
          function retired(label, prepared) {
            const report = core.diagnostics().features.find(item => item.id === find);
            let rejected = false;
            try { prior.include(true); } catch { rejected = true; }
            check(report?.reason === "disable_unconfirmed" && report.status === "quarantined" &&
              report.phase === null && report.version === null &&
              !policy(find) && prior.signal.aborted && !prior.current() && rejected &&
              !host.windowIdsForTests.length && !host.runningScopeDiagnosticsForTests.resources &&
              !child.canSend && !processes().length &&
              JSON.stringify(values) === JSON.stringify(["top",null]) && count() === 2,
              label+" old authority, child and publication gone without fallback or confirmed disable");
            const txId = pending.pending.txId;
            const outcome = host.queryOutcome(txId);
            const current = host.diagnostics;
            check(calls.length === 1 && writes === 1 &&
              current.lastOutcome?.txId !== txId && !current.recentOutcomes.some(row=>row.txId===txId),
              label+" one Core stop request and one PREPARED write, no terminal receipt");
            if(queueFault){
              check([...rejectedIds,calls[0].args[0]].every(id=>
                host.queryOutcome(id)==="outcome_unknown_or_expired"),
                label+" no receipt for a queued or refused operation");
            }
            if (prepared) {
              check(outcome.status==="pending" && outcome.txId===txId && outcome.selectedVersion==="v1" &&
                JSON.stringify(outcome.request)===JSON.stringify(pending.pending.request) &&
                current.pending?.txId===txId && current.pending.phase==="PREPARED" &&
                JSON.stringify(host.retryExisting(txId))===JSON.stringify(outcome),
                "durable PREPARED is queryable only as pending");
            } else {
              check(outcome==="outcome_unknown_or_expired" && !current.pending,
                "no saved transaction before the write completes");
            }
          }
          check(typeof original?.value === "function" && !Object.hasOwn(host,"disable"),
            "scoped test hooks available");
          async function checkNewWindow(label, resume) {
            const later = win.OpenBrowserWindow();
            const seen = [];
            let off, offPeer, backValue;
            try {
              await until(()=>later.gBrowserInit?.delayedStartupFinished && later.gBrowser,
                label+" later window startup");
              off = observeFindbarPlacement(later,value=>seen.push(value));
              offPeer = observeBackButtonVisibility(later,value=>backValue=value);
              await until(()=>host.windowIdForTests(later) && backValue==="user-setting" &&
                !host.windowLifecycleDiagnosticsForTests.admissionTasks,label+" independent Back admission");
              check(host.windowIdsForTests.length===1 && host.windowIdsForTests[0]===host.windowIdForTests(win) &&
                seen.length===1 && seen[0]===null && values.at(-1)==="top" && !prior.signal.aborted &&
                await io.exists("/proc/"+row.pid),label+" pending stop grants no new window to the existing child");
              if (resume) {
                await resume();
                await until(()=>host.windowIdsForTests.length===2 && seen.at(-1)==="top" &&
                  !host.windowLifecycleDiagnosticsForTests.admissionTasks,label+" resumed admission");
                check(JSON.stringify(seen)===JSON.stringify([null,"top"]) && prior.current() &&
                  backValue==="user-setting" && values.at(-1)==="top" && await io.readUTF8(file)===before,
                  "known pre-write refusal admits the deferred window exactly once without replacement");
              }
            } finally {
              later.close();
              off?.();
              offPeer?.();
              await until(()=>later.closed && !host.windowIdForTests(later) &&
                !host.windowLifecycleDiagnosticsForTests.pendingDetaches,label+" window closed");
            }
          }
          if (!queueFault) {
            const stat = Object.getOwnPropertyDescriptor(io,"stat");
            const held = Promise.withResolvers(), release = Promise.withResolvers();
            let lookups=0;
            function preflight(path) {
              if (path===file && ++lookups===1) {
                held.resolve();
                return release.promise.then(()=>null);
              }
              return stat.value.apply(this,arguments);
            }
            Object.defineProperty(io,"stat",{...stat,value:preflight});
            try {
              const probe=host.disable("uv15-lookup-"+nonce,state.stateRevision);
              await Promise.race([held.promise,probe.then(()=>{ throw new Error("missing stop preflight"); })]);
              await checkNewWindow("before preflight",async()=>{
                release.resolve();
                check((await probe).status==="storage_failed" && status(find)==="active" && lookups===1,
                  "known pre-write stop failure keeps the same generation");
              });
            } finally {
              release.resolve();
              Object.defineProperty(io,"stat",stat);
            }
          }
          Object.defineProperty(io,"write",{...original,value:intercept});
          try {
            Object.defineProperty(host,"disable",{configurable:true,value:function(...args) {
              const result = disable.apply(this,args);
              calls.push({args,done:queueFault ? track(result) : result.then(value => value.status,() => "rejected")});
              return result;
            }});
            const started = ChromeUtils.now();
            const deadline = new Promise((_,reject) => {
              expired = win.setTimeout(() => reject(new Error("stalled disable exceeded 20 s")),20000);
            });
            const bounded = promise => Promise.race([promise,deadline]);
            if(queueFault){
              queued.push(track(host.update(updateTx,state.stateRevision,"v2")));
              await bounded(entered.promise);
              check(pending.pending.txId===updateTx && pending.pending.targetVersion==="v2" &&
                pending.desiredEnabled===true && pending.attempt===null && status(find)==="active" && prior.current() &&
                await io.exists("/proc/"+row.pid),"published v1 owns the window while the update waits at PREPARED");
              for(let i=1;i<=15;i++){
                const tx=updateTx+"-"+i;
                rejectedIds.push(tx);
                queued.push(track(host.update(tx,state.stateRevision,"v2")));
              }
              rejectedIds.push(updateTx+"-overflow");
              check(await bounded(refusal(host.update(updateTx+"-overflow",state.stateRevision,"v2")))==="busy" &&
                !settled && writes===1,"16 normal operations held, 17th rejected before persistence");
            }
            const response = refusal(core.disable(find));
            await bounded(entered.promise);
            if(queueFault){
              // Call the original method for manual requests. The observer
              // counts only Core's independent stop, in the first reserved slot.
              rejectedIds.push(updateTx+"-stop",updateTx+"-stop-overflow");
              queued.push(track(disable.call(host,updateTx+"-stop",state.stateRevision)));
              check(await bounded(refusal(disable.call(host,updateTx+"-stop-overflow",state.stateRevision)))==="busy" &&
                !settled && calls.length===1 && calls[0].args[0]!==updateTx,
                "Core and one manual stop admitted separately, third stop rejected");
            }else{
              check(calls.length===1 && calls[0].args[0]===pending.pending.txId && pending.desiredEnabled===false,
                "Core disable is the interrupted operation");
            }
            check(status(find) === "stopping" && calls.length === 1 &&
              calls[0].args[1] === state.stateRevision && pending.stateRevision === state.stateRevision+1 &&
              pending.pending.before.desiredEnabled && pending.pending.before.selectedDigest === state.selectedDigest &&
              await io.readUTF8(file) === before, "stop pending before replacing active v1 journal");
            independent("during write");
            await bounded(checkNewWindow(queueFault ? "queued stop" : "during stop write"));
            const detached = detachFault ? loseObserver() : null;
            check(await bounded(response) === "Feature disable not confirmed",
              "Core returns unconfirmed disable while the write is still held");
            const elapsed = ChromeUtils.now()-started;
            const duration = core.localDetails().find(item => item.id === find)?.durationMs;
            check(Number.isSafeInteger(duration?.disable) && Number.isSafeInteger(duration.shutdown) &&
              elapsed < 20000, "bounded Core operation "+duration?.disable+" ms, shutdown "+
              duration?.shutdown+" ms, total "+Math.round(elapsed)+" ms");
            while (child.canSend || processes().length || (await bounded(ChromeUtils.requestProcInfo()))
              .children.some(p => p.pid === row.pid || p.childID === row.childID)) {
              await bounded(new Promise(resolve => win.setTimeout(resolve,25)));
            }
            if(queueFault || detached){
              await bounded(until(async()=>!await io.exists("/proc/"+row.pid),"Findbar child PID exited"));
            }
            if(queueFault){
              check(await bounded(M0FeatureHost.openFindbarPlacement())===host && !settled &&
                !host.runningLifecycleForTests,"queue held by the original owner after child exit");
            }
            retired("before release",false);
            if (detached) {
              const windows = host.windowLifecycleDiagnosticsForTests;
              check(detached() && !windows.observers && !windows.tracked && !windows.readyWaiters &&
                !windows.admissionTasks && !windows.pendingDetaches && !host.runningLifecycleForTests,
                "independent observers, windows and child retired despite failed first removal");
            }
            independent("before release");
            check(await io.readUTF8(file) === before, "no journal replacement before release");
            gate.resolve();
            const terminal = await bounded(calls[0].done);
            if(queueFault){
              const [writer,...waiting]=await bounded(Promise.all(queued));
              const report=await bounded(host.shutdown());
              check(writer==="host shutdown" && waiting.length===16 &&
                waiting.every(reason=>reason==="M0 host closed") && terminal==="M0 host closed" &&
                settled===18 && !report.timedOut && !report.errors.length,
                "writer interrupted and all queued updates and both stops rejected without restart");
            }
            check(terminal !== "succeeded" && await io.readUTF8(file) === JSON.stringify(pending),
              "late write leaves only the exact interrupted operation for the next startup");
            if (detached) {
              const report = await bounded(host.shutdown());
              check(!report.timedOut && report.errors.length > 0 && host.recoveryStatus==="quarantined" &&
                detached() && await bounded(M0FeatureHost.openFindbarPlacement())===host,
                "failed removal stays in the shutdown report and prevents a replacement owner");
            }
            await bounded(new Promise(resolve => Services.tm.dispatchToMainThread(resolve)));
            retired("after late write",true);
            independent("after late write");
          } finally {
            win.clearTimeout(expired);
            delete host.disable;
            Object.defineProperty(io,"write",original);
            gate.resolve();
          }
        }
        if (rollbackFault || rollbackRecovered || updateReceipt || boot === "stalled-candidate" ||
          boot === "candidate-recovered" || boot === "candidate-retained" || boot === "queue-recovered") {
          const tx = (boot==="queue-recovered"?"uv15-queue-":"uv15-candidate-")+nonce;
          const file = PathUtils.join(profile,"floorp-feature-"+find,"state.json");
          const io = Components.utils.getGlobalForObject(M0FeatureHost).IOUtils;
          const policy = id => core.windowPolicies(win).find(item=>item.id===id)?.lease;
          const prior = policy(find), peer = policy(back);
          const children = () => ChromeUtils.getAllDOMProcesses().filter(p =>
            p.remoteType?.startsWith("webIsolated=https://fh-"));
          async function dedicated(version) {
            const [proc] = children();
            const row = (await ChromeUtils.requestProcInfo()).children.find(p=>p.pid===proc?.osPid);
            check(children().length===1 && proc.canSend && row?.pid>0 && row.pid!==pid &&
              row.childID===proc.childID && row.type==="webIsolated" && !row.windows.length &&
              "webIsolated="+row.origin===proc.remoteType && await io.exists("/proc/"+row.pid) &&
              await proc.getExistingActor("NRWindowPolicyProcess").sendQuery("Health")===version,
              "one healthy, windowless Findbar "+version+" child");
            return {proc,pid:row.pid,childID:row.childID};
          }
          async function exited(child) {
            return !child.proc.canSend && !(await ChromeUtils.requestProcInfo()).children.some(p=>
              p.childID===child.childID || p.pid===child.pid) && !await io.exists("/proc/"+child.pid);
          }
          function independent(label) {
            check(peer.current() && status(back)==="active" && visibility==="user-setting",
              label+" Back remains independently owned");
            peer.include(false);
            check(visibility===null,label+" Back excluded");
            peer.include(true);
            check(visibility==="user-setting",label+" Back restored");
            for(const [i,tab] of tabs.entries()) {
              g.selectedTab=tab;
              const saved=JSON.parse(ss.getTabState(tab));
              check(g.tabs.length===2 && g.tabs[i]===tab && !tab.hidden && g.selectedTab===tab &&
                saved.entries[(saved.index||saved.entries.length)-1]?.url===
                "about:robots#uv15-"+nonce+"-"+(i?"b":"a"),label+" original history and selection "+i);
            }
          }
          check(prefs.getBoolPref("nora.dev.findbar_placement_process") &&
            !prefs.getBoolPref("nora.dev.back_button_visibility_process",false) &&
            prior?.current() && peer?.current() && host.windowIdsForTests.length===1,
            "one isolated policy with an independent Back peer");
          const old=await dedicated(rollbackRecovered ? "v2" : "v1");
          if (updateReceipt) {
            const id="uv15-receipt-"+nonce, original=Object.getOwnPropertyDescriptor(io,"write");
            const entered=Promise.withResolvers(), gate=Promise.withResolvers();
            let receipt, durable, held=false, completed=false, writes=0, overlaps=0;
            async function intercept(path,bytes,options) {
              if (path===file) {
                writes++;
                if (held) overlaps++;
                const record=JSON.parse(new TextDecoder().decode(bytes));
                if (!receipt && record.lastOutcome?.txId===id && record.lastOutcome.status==="succeeded" &&
                    options.tmpPath===file+".tmp" && options.flush) {
                  receipt=record;
                  held=true;
                  entered.resolve();
                  await gate.promise;
                  try {
                    const result=await original.value.apply(io,arguments);
                    durable=await io.readUTF8(file);
                    return result;
                  } finally {
                    held=false;
                  }
                }
              }
              return original.value.apply(io,arguments);
            }
            check(typeof original?.value==="function","scoped success receipt hook available");
            Object.defineProperty(io,"write",{...original,value:intercept});
            try {
              const updating=host.update(id,state.stateRevision,"v2").finally(()=>completed=true);
              await Promise.race([entered.promise,updating]);
              const before=await io.readUTF8(file), committed=JSON.parse(before);
              check(held && !completed && writes===6 && committed.lastOutcome.txId===id &&
                committed.lastOutcome.status==="committed_pending_publish" &&
                receipt.stateRevision===committed.stateRevision+1 && receipt.selectedVersion==="v2" &&
                !receipt.pending && !receipt.attempt && !receipt.blockedReason &&
                JSON.stringify(receipt.lastOutcome)===JSON.stringify({...committed.lastOutcome,status:"succeeded"}),
                "only the commit is durable while the exact update success receipt waits");
              await until(()=>exited(old),"original Findbar PID exit");
              const next=await dedicated("v2"), lease=policy(find);
              check(next.pid!==old.pid && next.childID!==old.childID && prior.signal.aborted &&
                !prior.current() && lease?.current() && !lease.signal.aborted &&
                JSON.stringify(values)==='["top",null,"browser-default"]',
                "v2 published while the update receipt is pending, PID "+next.pid);
              const actor=next.proc.getExistingActor("NRWindowPolicyProcess");
              check(await actor.sendQuery("Stop")===true,"retire only the live policy in its dedicated child");
              await until(()=>lease.signal.aborted,"heartbeat detects the retired v2 policy");
              function retired(label) {
                let denied=false;
                try { lease.include(true); } catch { denied=true; }
                const scope=host.runningScopeDiagnosticsForTests;
                check(denied && !lease.current() && !policy(find) && status(find)==="quarantined" &&
                  !host.runningLifecycleForTests && !host.windowIdsForTests.length && !children().length &&
                  !scope.resources && !scope.childScopes && !scope.pendingTasks && count()===3 &&
                  JSON.stringify(values)==='["top",null,"browser-default",null]',
                  label+" revoked v2 cannot reapply the placement or retain a window");
                independent(label);
              }
              check(!lease.current() && !policy(find),"aborted publication immediately loses Core authority");
              await until(async()=>await exited(next) && !children().length && !host.runningLifecycleForTests,
                "failed v2 PID exits before the receipt is released");
              retired("before release");
              check(held && !completed && !overlaps && writes===6 && await io.readUTF8(file)===before &&
                JSON.stringify(host.diagnostics)===before && await M0FeatureHost.openFindbarPlacement()===host &&
                JSON.stringify(host.queryOutcome(id))===JSON.stringify(committed.lastOutcome),
                "no second owner, competing quarantine write or premature receipt");
              gate.resolve();
              const result=await updating, saved=await io.readUTF8(file);
              const replay=await host.update(id,state.stateRevision,"v2");
              check(!held && !overlaps && writes===7 && durable===JSON.stringify(receipt) &&
                saved===JSON.stringify({...receipt,stateRevision:receipt.stateRevision+1,blockedReason:"post-terminal-failure"}) &&
                JSON.stringify(host.diagnostics)===saved && await io.readUTF8(file)===saved &&
                [result,replay,host.queryOutcome(id)].every(o=>JSON.stringify(o)===JSON.stringify(receipt.lastOutcome)),
                "one late receipt then one quarantine, identical returned, queried and replayed outcome");
              retired("after receipt");
            } finally {
              Object.defineProperty(io,"write",original);
              gate.resolve();
            }
          } else if (rollbackRecovered) {
            const result=state.lastOutcome, before=await io.readUTF8(file);
            check(!state.pending && !state.attempt && !state.blockedReason && state.desiredEnabled &&
              result.request.op==="rollback" && result.status==="failed_restored" && result.selectedVersion==="v2" &&
              core.diagnostics().features.find(item=>item.id===find)?.reason===null,
              "restart restores the prior v2 selection without disabling Findbar");
            const replay=await host.rollback(result.txId,result.request.expectedRevision);
            check(JSON.stringify(replay)===JSON.stringify(result) && await io.readUTF8(file)===before &&
              prior.current() && (await dedicated("v2")).childID===old.childID &&
              count()===2 && JSON.stringify(values)==='["browser-default"]',
              "same rollback request returns its receipt without retrying v1 or replacing the child");
            independent("after rollback recovery");
          } else if (rollbackFault) {
            const update=await host.update("prepare-v2",state.stateRevision,"v2");
            await until(()=>exited(old),"original v1 child exits");
            const active=await dedicated("v2"), lease=policy(find);
            const action=core.rollbackAction(win,find), stale=core.rollbackAction(win,find);
            check(update.status==="succeeded" && lease?.current() && prior.signal.aborted &&
              action && stale && count()===3 && JSON.stringify(values)==='["top",null,"browser-default"]',
              "one live v2 owner and a Core rollback offer for v1");
            const before=await io.readUTF8(file), original=Object.getOwnPropertyDescriptor(io,"write");
            const entered=Promise.withResolvers(), gate=Promise.withResolvers();
            const rollback=host.rollback;
            let pending, writes=0, calls=0, result, timer;
            function intercept(path,bytes,options) {
              if (path===file && ++writes===1) {
                const record=JSON.parse(new TextDecoder().decode(bytes));
                if (record.pending?.op==="rollback" && record.pending.phase==="PREPARED" &&
                    options.tmpPath===file+".tmp" && options.flush) {
                  pending=record;
                  entered.resolve();
                  return gate.promise.then(()=>original.value.call(io,path,bytes,options));
                }
              }
              return original.value.apply(this,arguments);
            }
            function retired(label) {
              const fault=core.diagnostics().features.find(item=>item.id===find);
              let rejected=false;
              try { lease.include(true); } catch { rejected=true; }
              check(fault?.reason==="rollback_unconfirmed" && fault.status==="quarantined" &&
                host.diagnostics.desiredEnabled && !policy(find) && !core.rollbackAction(win,find) &&
                rejected && lease.signal.aborted && !lease.current() && !children().length &&
                !host.runningLifecycleForTests && !host.windowIdsForTests.length &&
                !host.runningScopeDiagnosticsForTests.resources && calls===1 && writes===1 && count()===3 &&
                JSON.stringify(values)==='["top",null,"browser-default",null]',
                label+" unconfirmed rollback revokes v2 once without disable, v1 evaluation or retry");
              independent(label);
            }
            check(!Object.hasOwn(host,"rollback") && typeof original?.value==="function","scoped rollback hooks available");
            Object.defineProperty(io,"write",{...original,value:intercept});
            try {
              Object.defineProperty(host,"rollback",{configurable:true,value:function(...args){
                calls++;
                const request=rollback.apply(this,args);
                result=request.then(value=>value.status,()=>"rejected");
                return request;
              }});
              const deadline=new Promise((_,reject)=>{
                timer=win.setTimeout(()=>reject(new Error("stalled rollback exceeded 40 s")),40000);
              });
              const bounded=promise=>Promise.race([promise,deadline]);
              const start=ChromeUtils.now(), response=refusal(action());
              await bounded(Promise.race([entered.promise,response]));
              check(pending?.desiredEnabled && !pending.attempt && pending.pending.before.selectedVersion==="v2" &&
                pending.pending.targetVersion==="v1" && pending.pending.targetDigest===state.selectedDigest &&
                !core.rollbackAction(win,find) && lease.current() && await io.readUTF8(file)===before,
                "Core rollback stalled before replacing enabled v2 journal");
              independent("during rollback");
              check(await bounded(response)==="Rollback not confirmed","Core returns unconfirmed while PREPARED is held");
              const elapsed=ChromeUtils.now()-start;
              const durations=core.localDetails().find(item=>item.id===find)?.durationMs;
              check(Math.ceil(elapsed)>=30000 && elapsed<40000 && Number.isSafeInteger(durations?.rollback) &&
                Number.isSafeInteger(durations.shutdown) && durations.disable===undefined,
                "rollback "+durations?.rollback+" ms and bounded shutdown "+durations?.shutdown+" ms without disable");
              await bounded(until(()=>exited(active),"v2 child exits before release"));
              const id=pending.pending.txId;
              check(await refusal(stale())==="Rollback no longer available" &&
                host.queryOutcome(id)==="outcome_unknown_or_expired" && await io.readUTF8(file)===before,
                "obsolete offer refused and no false rollback receipt");
              retired("before release");
              gate.resolve();
              check(await bounded(result)!=="succeeded" && await io.readUTF8(file)===JSON.stringify(pending) &&
                host.queryOutcome(id).status==="pending" && host.retryExisting(id).status==="pending",
                "late write leaves only the submitted PREPARED rollback");
              await bounded(new Promise(resolve=>Services.tm.dispatchToMainThread(resolve)));
              retired("after late rollback write");
            } finally {
              win.clearTimeout(timer);
              delete host.rollback;
              Object.defineProperty(io,"write",original);
              gate.resolve();
            }
          } else if(boot!=="stalled-candidate"){
            const outcome=host.queryOutcome(tx);
            const saved=await io.readUTF8(file);
            if(boot==="candidate-recovered" || boot==="queue-recovered"){
              check(state.lastOutcome.txId===tx,"interrupted update is the current receipt");
            }else{
              check(state.lastOutcome.request.op==="startup_recovery" && state.lastOutcome.status==="succeeded" &&
                state.recentOutcomes.filter(item=>item.txId===tx).length===1,
                "orderly browser exit leaves a healthy child eligible for another restart");
            }
            check(!state.pending && !state.attempt && !state.blockedReason &&
              outcome.txId===tx && outcome.status==="failed_restored" &&
              outcome.selectedVersion==="v1" && outcome.request.op==="update" &&
              outcome.request.target==="v2","original interrupted update restored v1 once");
            if(boot==="queue-recovered"){
              check(state.desiredEnabled && !state.recentOutcomes.some(item=>item.request.op==="disable" ||
                item.txId.startsWith("uv15-queue-")),"no queued request or unconfirmed disable became durable");
            }
            const replay=await host.update(tx,outcome.request.expectedRevision,"v2");
            check(JSON.stringify(replay)===JSON.stringify(outcome) && await io.readUTF8(file)===saved &&
              count()===2 && JSON.stringify(values)==='["top"]' && prior.current() &&
              (await dedicated("v1")).childID===old.childID,"retry keeps the restored child and receipt");
            independent("after restart");
          }else{
            const { TabStateFlusher } = ChromeUtils.importESModule(
              "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
            await until(async()=>{
              await TabStateFlusher.flushWindow(win);
              return tabs.every((tab,i)=>{
                const saved=JSON.parse(ss.getTabState(tab));
                return saved.entries[(saved.index||saved.entries.length)-1]?.url===
                  "about:robots#uv15-"+nonce+"-"+(i?"b":"a");
              });
            },"histories committed before stalling the candidate");
            const original=Object.getOwnPropertyDescriptor(io,"write");
            check(typeof original?.value==="function","scoped journal hook available");
            const entered=Promise.withResolvers(), gate=Promise.withResolvers();
            let candidate, writes=0, stopped=false, completed=false;
            // Forward all I/O, holding just this update's CANDIDATE_READY
            // write before the temporary file or the journal can change.
            function intercept(path,bytes,options){
              if(path===file){
                writes++;
                const record=JSON.parse(new TextDecoder().decode(bytes));
                if(!candidate && record.pending?.txId===tx && record.pending.phase==="CANDIDATE_READY" &&
                  options.tmpPath===file+".tmp" && options.flush){
                  candidate=record;
                  entered.resolve();
                  return gate.promise.then(()=>original.value.call(io,path,bytes,options));
                }
              }
              return original.value.apply(this,arguments);
            }
            function retired(label){
              let rejected=false;
              try{ prior.include(true); }catch{ rejected=true; }
              const scope=host.runningScopeDiagnosticsForTests;
              check(rejected && prior.signal.aborted && !prior.current() && !policy(find) &&
                status(find)==="stopped" && !host.runningLifecycleForTests && !host.windowIdsForTests.length &&
                !scope.childScopes && !scope.resources && !scope.pendingTasks && !children().length &&
                count()===3 && JSON.stringify(values)==='["top",null]',
                label+" both children and prior policy retired without v2 publication or fallback");
            }
            Object.defineProperty(io,"write",{...original,value:intercept});
            try{
              const updating=refusal(host.update(tx,state.stateRevision,"v2")).finally(()=>completed=true);
              await Promise.race([entered.promise,updating]);
              check(candidate && !completed,"update reached CANDIDATE_READY before settling");
              const before=await io.readUTF8(file);
              const pending=JSON.parse(before);
              check(writes===4 && pending.pending?.txId===tx && pending.pending.phase==="OLD_STOPPED" &&
                candidate.pending.op==="update" && candidate.pending.targetVersion==="v2" &&
                candidate.pending.before.selectedDigest===state.selectedDigest &&
                candidate.stateRevision===pending.stateRevision+1 &&
                JSON.stringify(pending.attempt.attemptedDigests)===JSON.stringify([candidate.pending.targetDigest]) &&
                JSON.stringify(host.diagnostics)===before && host.queryOutcome(tx).status==="pending",
                "only v2 attempt is durable while CANDIDATE_READY is pending");
              await until(()=>exited(old),"old Findbar PID exited");
              const next=await dedicated("v2");
              check(next.childID!==old.childID && next.pid!==old.pid && count()===3 &&
                prior.signal.aborted && !prior.current() && !policy(find) && host.runningLifecycleForTests &&
                JSON.stringify(values)==='["top",null]',"v2 runs unpublished after v1 retirement");
              const shutdown=host.shutdown();
              shutdown.then(()=>stopped=true,()=>stopped=true);
              check(shutdown===host.shutdown(),"repeat shutdown joins the original stop");
              await until(async()=>await exited(next) && !children().length && !host.runningLifecycleForTests,
                "unpublished v2 child exit before releasing journal");
              retired("before release");
              independent("before release");
              check(await M0FeatureHost.openFindbarPlacement()===host &&
                await refusal(host.disable("uv15-no-overlap",pending.stateRevision))==="M0 host closed" &&
                !stopped && !completed && writes===4 && await io.readUTF8(file)===before &&
                host.queryOutcome(tx).status==="pending","root fenced and no stop or update receipt while held");
              gate.resolve();
              const [result,report]=await Promise.all([updating,shutdown]);
              check(result==="host shutdown" && !report.errors.length && !report.timedOut && stopped &&
                writes===4 && await io.readUTF8(file)===JSON.stringify(candidate) &&
                host.queryOutcome(tx).status==="pending" && host.retryExisting(tx).status==="pending",
                "late CANDIDATE_READY persists exactly once without a terminal receipt");
              retired("after release");
              independent("after release");
            }finally{
              Object.defineProperty(io,"write",original);
              gate.resolve();
            }
          }
        }
        if (boot === "cache-full") {
          const tx = "uv15-" + boot;
          const policy = id => core.windowPolicies(win).find(item => item.id === id)?.lease;
          const prior = policy(find), peer = policy(back);
          // current() checks the captured publication token and generation.
          // The automatic hosts deliberately disable writable-test counters.
          const owner = prior?.signal;
          const history = JSON.stringify(core.localHistory());
          check(prior?.current() && owner && !owner.aborted && peer?.current() &&
            !state.pending && !state.attempt,
            "both owners confirmed before the cache miss");
          const update = await host.update(tx, state.stateRevision, "v2");
          check(update.status === "storage_failed" && update.selectedVersion === "v1" &&
            host.queryOutcome(tx) === "outcome_unknown_or_expired" &&
            JSON.stringify(host.diagnostics) === JSON.stringify(state) &&
            JSON.stringify(core.localHistory()) === history,
            "a full cache cannot prepare a transaction or acknowledge an update");
          check(policy(find)?.signal === owner && !owner.aborted && status(find) === "active" &&
            prior.current() && peer.current() && status(back) === "active" &&
            count() === 2 && values.every(value => value === "top") && visibility === "user-setting",
            "a pre-journal capacity failure preserves the two live owners without evaluating v2");
          prior.include(false);
          check(values.at(-1) === null, "the same Findbar lease can still withdraw v1");
          prior.include(true);
          check(values.at(-1) === "top", "the same Findbar lease can republish v1");
        }
        if (boot === "write" || boot === "repaired") {
          const tx = "uv15-" + boot;
          const history = () => core.localHistory().find(item => item.id === find)?.results;
          const report = () => core.diagnostics().features.find(item => item.id === find);
          const prior = history();
          const latest = prior?.at(-1);
          const initial = report();
          check(initial?.status === "active" && initial.version === "v1" &&
            initial.phase === "succeeded" && initial.reason === null &&
            latest?.operation === "startup_recovery" && latest.version === "v1" && latest.status === "succeeded",
            "Findbar starts with a confirmed v1 recovery and no prior storage fault");
          const update = await host.update(tx, state.stateRevision, "v2");
          if (boot === "write") {
            check(update.status === "storage_failed" && host.queryOutcome(tx) === "outcome_unknown_or_expired" &&
              JSON.stringify(host.diagnostics) === JSON.stringify(state), "update not acknowledged or recorded");
            // The report can explain volatile quarantine without inventing a
            // completed transaction or presenting the last success as current.
            function checkStorageFault(label) {
              const fault = report();
              check(JSON.stringify(history()) === JSON.stringify(prior),
                label + " leaves the confirmed Findbar history unchanged");
              check(fault?.status === "quarantined" && fault.version === "v1" &&
                fault.phase === "storage_failed" && fault.reason === "storage" &&
                Object.keys(fault).sort().join() === "id,phase,reason,status,version",
                label + " reports the storage failure without journal or request details");
            }
            checkStorageFault("unconfirmed update");
            check(await refusal(host.update("uv15-retry", state.stateRevision, "v2")) === "quarantined" &&
              count() === 2 && !values.includes("browser-default"), "no candidate evaluation, publication or repeated update");
            checkStorageFault("refused retry");
            check(await refusal(core.disable(back)) === "Feature disable not confirmed",
              "Core exposes failure to persist disable");
            const row = core.diagnostics().features.find(item => item.id === back);
            check(row.reason === "disable_unconfirmed" && row.status === "quarantined" && visibility === null,
              "live authority revoked and next startup unconfirmed");
            check(row.phase === "storage_failed" && row.version === "v1" &&
              Object.keys(row).sort().join() === "id,phase,reason,status,version" &&
              !core.localHistory().some(item => item.id === back),
              "known Back storage failure is distinct from a timeout and creates no durable success");
          } else {
            check(update.status === "succeeded" && values.at(-1) === "browser-default" && count() === 3,
              "writable control updates once");
            const restored = report();
            const committed = history();
            const final = committed?.at(-1);
            check(restored?.status === "active" && restored.version === "v2" &&
              restored.phase === "succeeded" && restored.reason === null &&
              final?.operation === "update" && final.version === "v2" && final.status === "succeeded" &&
              JSON.stringify(committed.slice(0, -1)) === JSON.stringify(prior),
              "repair permits exactly one confirmed v2 update with no stale storage fault");
            await core.disable(back);
            check(status(back) === "disabled" && visibility === null, "writable control disables");
          }
        }
      } finally { release(); releaseBack(); }
    }
  }
  const popup = byId(menu).querySelector("menupopup");
  popup.dispatchEvent(new win.Event("popupshowing", {bubbles:true}));
  const strings = labels[Services.locale.appLocaleAsBCP47.startsWith("ja") ? "ja" : "en"];
  for (const id of ids) {
    const item = byId(menu + "-" + id);
    const shown = status(id);
    check(item.getAttribute("label") === id + " — " + strings[shown] &&
      (item.getAttribute("disabled") === "true") === (shown !== "active"), "Core menu " + id + " " + shown);
  }
  const toggle = byId(menu + "-startup");
  check(toggle && !toggle.disabled, "independent next-start control reachable");
  if (boot === "write" || blocked) {
    toggle.doCommand();
    check(core.blockedOnStartup === !blocked && core.blocked === blocked, "next-start switch persisted independently");
  }
  g.selectedTab = tabs[0];
  check(g.selectedTab === tabs[0] && !tabs[0].hidden, "tab switching available");
  g.selectedTab = tabs[1];
  return { checks, nonce, boot, runtime: Services.appinfo.version, states: ids.map(status) };
})().then(finish, error => finish({ checks, error: String(error) }));
`;

async function run() {
  assertProcessRecoveryPlatform(Deno.build.os);
  const queueFault = Deno.args.length === 1 &&
    Deno.args[0] === "--stalled-queue";
  const candidateFault = Deno.args.length === 1 &&
    Deno.args[0] === "--stalled-candidate";
  const updateReceipt = Deno.args.length === 1 &&
    Deno.args[0] === "--stalled-update-receipt";
  const rollbackFault = Deno.args.length === 1 &&
    Deno.args[0] === "--stalled-rollback";
  const stalled = Deno.args.length === 1 &&
    ["--stalled-disable", "--stalled-disable-detach"].includes(Deno.args[0]);
  const readFault = Deno.args.length === 1 &&
    [
      "--stalled-read",
      "--stalled-directory",
      "--stalled-cache",
      "--stalled-load-lookup",
      "--stalled-load",
      "--stalled-prepare",
      "--stalled-commit",
      "--stalled-receipt",
    ].includes(
      Deno.args[0],
    );
  const mode = readFault
    ? "read"
    : stalled
    ? "stalled"
    : rollbackFault
    ? "rollback"
    : candidateFault
    ? "candidate"
    : updateReceipt
    ? "update-receipt"
    : queueFault
    ? "queue"
    : storageMode(Deno.args);
  const enospc = mode === "volume";
  const fullDevice = mode === "device";
  if (fullDevice) await checkFullDevice();
  const nonce = crypto.randomUUID();
  const dir = join(PROJECT_ROOT, "_dist", "feature-storage-fault-" + nonce);
  const profile = join(dir, "profile");
  const path = join(dir, "trace.json");
  const port = reservePort();
  let server = reservePort();
  while (server === port) server = reservePort();
  await Deno.mkdir(dir, { mode: 0o700 });
  await writePrivateProfile(profile, port, server);
  const userJS = join(profile, "user.js");
  const prefs = (await Deno.readTextFile(userJS)).split("\n").filter((line) =>
    !line.startsWith('user_pref("security.') &&
    !line.startsWith('user_pref("nora.startup.mode"')
  );
  await Deno.writeTextFile(
    userJS,
    prefs.join("\n") + `
user_pref("nora.dev.findbar_placement_feature",true);
${
      stalled || candidateFault || queueFault || rollbackFault || updateReceipt
        ? 'user_pref("nora.dev.findbar_placement_process",true);'
        : ""
    }
user_pref("nora.dev.back_button_visibility_feature",true);
user_pref("browser.startup.page",3);
user_pref("browser.sessionstore.newTabOnRestore",false);
user_pref("browser.warnOnQuit",false);
user_pref("browser.tabs.warnOnClose",false);
`,
  );
  const trace = await buildTrace(nonce, port, server);
  const buildID2 =
    (await Deno.readTextFile(join(PROJECT_ROOT, "_dist", "buildid2"))).trim();
  const journals = ["findbar-placement", "back-button-visibility"].map((id) => {
    const root = join(profile, "floorp-feature-" + id);
    const file = join(root, "state.json");
    const temp = file + ".tmp";
    return {
      id,
      root,
      file,
      temp,
      marker: join(temp, nonce),
      saved: join(dir, id + "-original.json"),
    };
  });
  const expected = new Map<string, Uint8Array>();
  let interrupted:
    | { txId: string; revision: number; digest: string }
    | undefined;
  const packages = new Map<string, string>();
  console.log(path);
  try {
    assert(buildID2);
    await using cleanup = new AsyncDisposableStack();
    const volumes = new Map<string, Awaited<ReturnType<typeof mountJournal>>>();
    if (enospc) {
      for (const { id } of journals) {
        volumes.set(id, await mountJournal(cleanup, nonce, id));
      }
    }
    for (
      const [index, boot] of (readFault ? [Deno.args[0].slice(2)] : stalled
        ? [
          Deno.args[0].slice(2),
          "disable-recovered",
          "disable-retained",
          ...(Deno.args[0] === "--stalled-disable"
            ? [
              "invalid-stop-revision",
              "invalid-stop-receipt-revision",
              "invalid-stop-receipt-version",
              "invalid-stop-prepared",
              "invalid-stop-completed",
              "invalid-stop-before",
              "invalid-stop-target",
              "stop-old-build",
              "stop-health-cleared",
            ]
            : []),
        ]
        : rollbackFault
        ? ["stalled-rollback", "rollback-recovered"]
        : candidateFault
        ? ["stalled-candidate", "candidate-recovered", "candidate-retained"]
        : updateReceipt
        ? ["stalled-update-receipt", "receipt-retained"]
        : queueFault
        ? ["stalled-queue", "queue-recovered"]
        : [
          "write",
          "blocked",
          "unwritable",
          "corrupt",
          "repaired",
        ]).entries()
    ) {
      let inconsistentStop: Uint8Array | undefined;
      const changedBuild = boot === "stop-old-build" ||
        boot === "stop-health-cleared";
      if (boot.startsWith("invalid-stop-") || changedBuild) {
        const { file } = journals[0];
        assertEquals(await Deno.realPath(file), file);
        assertEquals(
          await Deno.readFile(file),
          expected.get("findbar-placement"),
        );
        const source = boot === "invalid-stop-completed" ||
            boot.startsWith("invalid-stop-receipt-")
          ? "disable-recovered"
          : "stalled-disable";
        const state = JSON.parse(
          await Deno.readTextFile(join(dir, source + ".json")),
        );
        assertEquals(state.desiredEnabled, false);
        assertEquals(
          (state.pending ?? state.lastOutcome).request.op,
          "disable",
        );
        assertEquals(!!state.pending, source === "stalled-disable");
        if (changedBuild) {
          // Replay the earlier writer's two possible disk states around
          // health invalidation. Neither authorizes a fresh evaluation.
          assertEquals(state.selectedHealth, "verified");
          assertEquals(
            state.pending.before.selectedHealthBuild,
            state.selectedHealthBuild,
          );
          assertEquals(
            state.selectedHealthBuild.runtimeBuildId,
            trace.runtimeExpectedBuildId,
          );
          state.pending.before.selectedHealthBuild.runtimeBuildId =
            "previous-qa-runtime";
          if (boot === "stop-health-cleared") {
            state.selectedHealth = "unverified";
            state.selectedHealthBuild = null;
            state.stateRevision++;
          } else {
            state.selectedHealthBuild.runtimeBuildId = "previous-qa-runtime";
          }
        } else if (boot === "invalid-stop-receipt-version") {
          assertEquals(state.selectedVersion, "v1");
          assertEquals(
            state.lastOutcome.selectedVersion,
            state.selectedVersion,
          );
          assertEquals(state.lastOutcome.status, "succeeded");
          state.lastOutcome.selectedVersion = "v2";
        } else if (
          boot === "invalid-stop-revision" ||
          boot === "invalid-stop-receipt-revision"
        ) {
          // A recorded request must predate its own durable write. Additional
          // revisions (e.g. invalidating health) may separate those events.
          const request = (state.pending ?? state.lastOutcome).request;
          assert(Number.isSafeInteger(request.expectedRevision));
          assert(request.expectedRevision < state.stateRevision);
          request.expectedRevision = state.stateRevision;
        } else if (
          boot === "invalid-stop-before" || boot === "invalid-stop-target"
        ) {
          // Each version / digest pair is valid in isolation. Retiring v1
          // cannot select another package or change the previous snapshot.
          const digest = encodeHex(
            await crypto.subtle.digest(
              "SHA-256",
              await Deno.readFile(
                join(
                  PROJECT_ROOT,
                  "browser-features/packages/findbar-placement/v2.js.txt",
                ),
              ),
            ),
          );
          assertEquals(state.selectedVersion, "v1");
          assertEquals(
            state.pending.before.selectedDigest,
            state.selectedDigest,
          );
          assertEquals(state.pending.targetDigest, state.selectedDigest);
          assert(digest !== state.selectedDigest);
          if (boot === "invalid-stop-before") {
            state.pending.before.selectedVersion = "v2";
            state.pending.before.selectedDigest = digest;
          } else {
            state.pending.targetVersion = "v2";
            state.pending.targetDigest = digest;
          }
        } else {
          state.desiredEnabled = true;
        }
        const replacement = new TextEncoder().encode(JSON.stringify(state));
        if (!changedBuild) inconsistentStop = replacement;
        await Deno.rename(file, join(dir, boot + "-previous.json"));
        await Deno.writeFile(file, replacement, {
          createNew: true,
          mode: 0o600,
        });
        expected.set("findbar-placement", replacement);
      }
      // Only move files created by this run. Keep all original and corrupt
      // journal bytes as evidence. The application performs no repair here.
      if (boot === "corrupt" || boot === "repaired") {
        for (const { id, file, temp, saved } of journals) {
          const volume = volumes.get(id);
          if (volume && boot === "corrupt") {
            await volume.release();
          }
          assertEquals(await Deno.realPath(file), file);
          assertEquals(await Deno.readFile(file), expected.get(id));
          const backup = boot === "corrupt"
            ? saved
            : join(dir, id + "-corrupt.json");
          if (volume) {
            // Preserve evidence outside the disposable mount. Rename locally
            // because the journal and the trace are on different devices.
            await Deno.writeFile(backup, await Deno.readFile(file), {
              createNew: true,
              mode: 0o600,
            });
            assertEquals(await Deno.readFile(backup), expected.get(id));
            await Deno.rename(file, file + "." + boot);
          } else {
            if (boot === "corrupt") {
              if (fullDevice) {
                assertEquals(await Deno.readLink(temp), "/dev/full");
              } else assertEquals(await Deno.realPath(temp), temp);
              await Deno.rename(temp, join(dir, id + "-obstruction"));
            }
            await Deno.rename(file, backup);
          }
          if (boot === "corrupt") {
            const current = JSON.parse(await Deno.readTextFile(saved));
            const raw = id === "findbar-placement"
              ? '{"schemaVersion":'
              : JSON.stringify({ ...current, selectedDigest: "0".repeat(64) });
            await Deno.writeTextFile(file, raw, {
              createNew: true,
              mode: 0o600,
            });
            expected.set(id, new TextEncoder().encode(raw));
          } else {
            assertEquals(await Deno.realPath(saved), saved);
            const original = await Deno.readFile(saved);
            await Deno.writeFile(file, original, {
              createNew: true,
              mode: 0o600,
            });
            assertEquals(await Deno.readFile(file), original);
          }
        }
      }
      const launch = await launchFeatureBrowser(
        trace,
        profile,
        port,
        index + 1,
        dir,
        trace.runtimeExpectedBuildId,
      );
      try {
        await launch.client.send("WebDriver:SetTimeouts", {
          script: readFault || rollbackFault ? 65000 : 45000,
        });
        const exercise = async (step: string) => {
          const pid = launch.root.pid;
          const { value } = await launch.client.sendWithTimeout(
            "WebDriver:ExecuteAsyncScript",
            {
              script: observe,
              args: [{
                boot: step,
                pid,
                profile,
                nonce,
                buildID2,
                labels: { en: en.featureRecovery, ja: ja.featureRecovery },
              }],
            },
            readFault || rollbackFault ? 70000 : 50000,
          );
          trace.scenarios.push({
            step,
            pid,
            buildID2,
            environment: Deno.build.target,
            ...value,
          });
          assert(!value.error, step + " " + value.error);
          assertEquals(value.nonce, nonce);
          assertEquals(value.boot, step);
          assert(value.checks.length);
          for (const id of value.checks) {
            trace.assertions.push({ id, detail: step, passed: true });
          }
        };
        if (boot === "write") {
          await exercise("prepare");
          for (const { id, root, file, temp, marker } of journals) {
            assertEquals(await Deno.realPath(file), file);
            const bytes = await Deno.readFile(file);
            expected.set(id, bytes);
            const state = JSON.parse(new TextDecoder().decode(bytes));
            assertEquals(state.featureId, id);
            assertEquals(state.selectedVersion, "v1");
            assertEquals(state.desiredEnabled, true);
            assert(/^[a-f0-9]{64}$/.test(state.selectedDigest));
            packages.set(
              join(root, "packages", state.selectedDigest + ".js"),
              state.selectedDigest,
            );
            const volume = volumes.get(id);
            if (volume) {
              if (id === "findbar-placement") {
                const { FINDBAR_PLACEMENT_DEFINITION } = await import(
                  "../../browser-features/packages/findbar-placement/catalog.ts"
                );
                const { source, digest } =
                  FINDBAR_PLACEMENT_DEFINITION.fixtures.v2;
                const cached = join(root, "packages", digest + ".js");
                assertEquals(
                  await Deno.realPath(join(root, "packages")),
                  join(root, "packages"),
                );
                // Exercise the earlier cache miss on the same full volume.
                // No PREPARED write is needed yet, so v1 should stay live.
                const entries = async () =>
                  (await Array.fromAsync(Deno.readDir(join(root, "packages"))))
                    .map((entry) => entry.name).sort();
                const original = [state.selectedDigest + ".js"];
                assertEquals(await entries(), original);
                trace.scenarios.push({
                  step: "enospc-cache",
                  id,
                  ...await volume.fill(),
                });
                await volume.full();
                await exercise("cache-full");
                await volume.full();
                assertEquals(await Deno.readFile(file), bytes);
                assertEquals(await entries(), original);
                await volume.release();
                // Now preseed v2 so the next failure reaches the journal.
                await Deno.writeTextFile(cached, source, {
                  createNew: true,
                  mode: 0o600,
                });
                packages.set(cached, digest);
              }
              trace.scenarios.push({
                step: "enospc",
                id,
                ...await volume.fill(),
              });
              await volume.full();
              continue;
            }
            if (fullDevice) {
              // The only link is created exclusively beneath this run's
              // private profile. Never replace an existing temporary file.
              assertEquals(await Deno.realPath(root), root);
              await Deno.symlink("/dev/full", temp);
              assertEquals(await Deno.readLink(temp), "/dev/full");
              trace.scenarios.push({ step: "full-device", id });
              continue;
            }
            await Deno.mkdir(temp, { mode: 0o700 });
            await Deno.writeTextFile(marker, nonce, {
              createNew: true,
              mode: 0o600,
            });
          }
        }
        if (boot === "stalled-candidate") {
          await exercise("prepare");
        }
        await exercise(boot);
        await launch.client.executeScript(
          "Services.tm.dispatchToMainThread(() => Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit)); return true;",
        );
        launch.client.abort();
        assert(
          await settleWithin(launch.child.status, 30000),
          "orderly quit deadline",
        );
        assert((await launch.child.status).success, "orderly quit failed");
      } finally {
        await killBrowser(launch);
      }
      for (const { id, file, marker } of journals) {
        assertEquals(await Deno.realPath(file), file);
        const bytes = await Deno.readFile(file);
        if (updateReceipt) {
          const state = JSON.parse(new TextDecoder().decode(bytes));
          const find = id === "findbar-placement";
          assertEquals(state.featureId, id);
          assertEquals(state.selectedVersion, find ? "v2" : "v1");
          assertEquals(state.desiredEnabled, true);
          assertEquals(state.pending, null);
          assertEquals(state.attempt, null);
          assertEquals(state.lastOutcome.status, "succeeded");
          assertEquals(
            state.blockedReason,
            find ? "post-terminal-failure" : null,
          );
          if (find) {
            assertEquals(state.lastOutcome.txId, "uv15-receipt-" + nonce);
            assertEquals(state.lastOutcome.request.op, "update");
            assertEquals(state.lastOutcome.request.target, "v2");
            if (boot === "stalled-update-receipt") {
              expected.set(id, bytes);
            } else {
              assertEquals(
                bytes,
                expected.get(id),
                "no rewrite of the quarantined receipt",
              );
            }
          }
          continue;
        }
        if (rollbackFault) {
          const state = JSON.parse(new TextDecoder().decode(bytes));
          const find = id === "findbar-placement";
          assertEquals(state.featureId, id);
          assertEquals(state.selectedVersion, find ? "v2" : "v1");
          assertEquals(state.desiredEnabled, true);
          assertEquals(state.blockedReason, null);
          assertEquals(state.attempt, null);
          if (find && boot === "stalled-rollback") {
            assertEquals(state.lastOutcome.txId, "prepare-v2");
            assertEquals(state.pending.op, "rollback");
            assertEquals(state.pending.phase, "PREPARED");
            assertEquals(state.pending.targetVersion, "v1");
            assertEquals(
              state.pending.before.selectedDigest,
              state.selectedDigest,
            );
            interrupted = {
              txId: state.pending.txId,
              revision: state.stateRevision,
              digest: state.selectedDigest,
            };
          } else {
            assertEquals(state.pending, null);
            if (find) {
              assert(interrupted);
              assertEquals(state.selectedDigest, interrupted.digest);
              assertEquals(state.lastOutcome.txId, interrupted.txId);
              assertEquals(state.lastOutcome.status, "failed_restored");
              assertEquals(
                state.lastOutcome.request.expectedRevision,
                interrupted.revision - 1,
              );
            } else assertEquals(state.lastOutcome.status, "succeeded");
          }
          continue;
        }
        if (candidateFault || queueFault) {
          const state = JSON.parse(new TextDecoder().decode(bytes));
          assertEquals(state.featureId, id);
          assertEquals(state.selectedVersion, "v1");
          assertEquals(state.desiredEnabled, true);
          assertEquals(state.blockedReason, null);
          if (
            id === "findbar-placement" &&
            (boot === "stalled-candidate" || boot === "stalled-queue")
          ) {
            assertEquals(state.pending.op, "update");
            assertEquals(
              state.pending.phase,
              queueFault ? "PREPARED" : "CANDIDATE_READY",
            );
            assertEquals(
              state.pending.txId,
              (queueFault ? "uv15-queue-" : "uv15-candidate-") + nonce,
            );
            assertEquals(
              state.pending.before.selectedDigest,
              state.selectedDigest,
            );
            assertEquals(state.pending.targetVersion, "v2");
            if (queueFault) {
              assertEquals(state.attempt, null);
            } else {
              assertEquals(state.attempt.attemptedDigests, [
                state.pending.targetDigest,
              ]);
            }
            assert(state.lastOutcome.txId !== state.pending.txId);
            interrupted = {
              txId: state.pending.txId,
              revision: state.stateRevision,
              digest: state.selectedDigest,
            };
          } else {
            assertEquals(state.pending, null);
            assertEquals(state.attempt, null);
            if (id === "findbar-placement") {
              assert(interrupted);
              if (
                boot === "candidate-recovered" || boot === "queue-recovered"
              ) {
                assertEquals(state.lastOutcome.txId, interrupted.txId);
                assertEquals(state.lastOutcome.status, "failed_restored");
              } else {
                assertEquals(boot, "candidate-retained");
                assertEquals(state.lastOutcome.request.op, "startup_recovery");
                assertEquals(state.lastOutcome.status, "succeeded");
                const txId = interrupted.txId;
                const receipts = state.recentOutcomes.filter(
                  (item: { txId: string }) => item.txId === txId,
                );
                assertEquals(receipts.length, 1);
                assertEquals(receipts[0].status, "failed_restored");
              }
              assertEquals(state.selectedDigest, interrupted.digest);
              assert(state.stateRevision > interrupted.revision);
            } else {
              assertEquals(state.lastOutcome.status, "succeeded");
            }
          }
          continue;
        }
        if (readFault) {
          const active = JSON.parse(new TextDecoder().decode(bytes));
          assertEquals(active.featureId, id);
          assertEquals(active.selectedVersion, "v1");
          assertEquals(active.desiredEnabled, true);
          assertEquals(active.pending, null);
          assertEquals(active.lastOutcome.status, "succeeded");
        } else if (stalled) {
          const state = JSON.parse(new TextDecoder().decode(bytes));
          const find = id === "findbar-placement";
          assertEquals(state.featureId, id);
          assertEquals(state.selectedVersion, "v1");
          if (find && inconsistentStop) {
            assertEquals(
              bytes,
              inconsistentStop,
              "startup and explicit open left the contradictory stop untouched",
            );
            continue;
          }
          assertEquals(state.desiredEnabled, !find);
          if (
            find && (boot === "stalled-disable" || boot === "disable-recovered")
          ) {
            await Deno.writeFile(join(dir, boot + ".json"), bytes, {
              createNew: true,
              mode: 0o600,
            });
          }
          if (find && boot === Deno.args[0].slice(2)) {
            assertEquals(state.pending.op, "disable");
            assertEquals(state.pending.phase, "PREPARED");
            assertEquals(state.pending.before.desiredEnabled, true);
            assertEquals(
              state.pending.before.selectedDigest,
              state.selectedDigest,
            );
            assert(state.lastOutcome.txId !== state.pending.txId);
            interrupted = {
              txId: state.pending.txId,
              revision: state.stateRevision,
              digest: state.selectedDigest,
            };
          } else if (find) {
            assert(interrupted);
            assertEquals(state.pending, null);
            assertEquals(state.attempt, null);
            assertEquals(state.lastOutcome.txId, interrupted.txId);
            assertEquals(state.lastOutcome.status, "succeeded");
            assertEquals(state.lastOutcome.request.op, "disable");
            assertEquals(state.selectedDigest, interrupted.digest);
            assertEquals(
              state.stateRevision,
              interrupted.revision + (changedBuild ? 2 : 1),
            );
            if (changedBuild) {
              assertEquals(state.selectedHealth, "unverified");
              assertEquals(state.selectedHealthBuild, null);
            }
            if (boot === "disable-recovered" || changedBuild) {
              expected.set(id, bytes);
            } else {assertEquals(
                bytes,
                expected.get(id),
                "no second disable or rewrite on next startup",
              );}
          } else assertEquals(state.pending, null);
        } else if (boot !== "repaired") {
          assertEquals(bytes, expected.get(id), "journal preserved");
          if (boot !== "corrupt") {
            const volume = volumes.get(id);
            if (volume) {
              await volume.full();
            } else if (fullDevice) {
              assertEquals(await Deno.readLink(file + ".tmp"), "/dev/full");
              await checkFullDevice();
            } else assertEquals(await Deno.readTextFile(marker), nonce);
          }
        } else {
          const state = JSON.parse(new TextDecoder().decode(bytes));
          assertEquals(state.lastOutcome.status, "succeeded");
          assertEquals(state.desiredEnabled, id === "findbar-placement");
          assertEquals(
            state.selectedVersion,
            id === "findbar-placement" ? "v2" : "v1",
          );
          if (enospc) {
            await Deno.writeFile(join(dir, id + "-repaired.json"), bytes, {
              createNew: true,
              mode: 0o600,
            });
          }
        }
      }
      if (readFault) {
        const root = join(
          profile,
          "floorp-hotfix-m0-tests",
          "feature-" + nonce,
        );
        const file = join(root, "state.json");
        assertEquals(await Deno.realPath(file), file);
        const state = JSON.parse(await Deno.readTextFile(file));
        assertEquals(state.featureId, "forward-button-visibility");
        if (
          boot === "stalled-cache" || boot === "stalled-load-lookup" ||
          boot === "stalled-load" ||
          boot === "stalled-prepare" || boot === "stalled-commit" ||
          boot === "stalled-receipt"
        ) {
          const { FORWARD_BUTTON_VISIBILITY_DEFINITION } = await import(
            "../../browser-features/packages/forward-button-visibility/catalog.ts"
          );
          const { digest } = FORWARD_BUTTON_VISIBILITY_DEFINITION.fixtures.v1;
          assertEquals(state.selectedDigest, digest);
          packages.set(join(root, "packages", digest + ".js"), digest);
        }
        assertEquals(state.selectedVersion, "v1");
        assertEquals(state.desiredEnabled, true);
        assertEquals(state.pending, null);
        assertEquals(state.attempt, null);
        assertEquals(state.lastOutcome.request.op, "startup_recovery");
        assertEquals(state.lastOutcome.status, "succeeded");
      }
      for (const [file, hash] of packages) {
        assertEquals(await Deno.realPath(file), file);
        assertEquals(
          encodeHex(
            await crypto.subtle.digest("SHA-256", await Deno.readFile(file)),
          ),
          hash,
        );
      }
      trace.assertions.push({
        id: readFault
          ? "Forward recovered only on fresh open and both peers stayed enabled"
          : inconsistentStop
          ? "contradictory Findbar stop intact and Back independently active after orderly exit"
          : stalled
          ? "exact Findbar disable journal and independently active Back after orderly exit"
          : rollbackFault
          ? "same Findbar rollback request, enabled v2 selection and active Back after orderly exit"
          : candidateFault
          ? "unpublished Findbar candidate and Back journal after orderly exit"
          : updateReceipt
          ? "successful Findbar update, publication quarantine and independent Back after orderly exit"
          : queueFault
          ? "original v1 and only the admitted update journal after queue saturation"
          : "journal and original package bytes after orderly exit",
        detail: boot,
        passed: true,
      });
      await recordTrace(path, trace);
    }
  } catch (error) {
    trace.failure = String(error);
    throw error;
  } finally {
    await recordTrace(path, trace);
  }
  console.log("Passed", trace.assertions.length, "checks");
}

if (import.meta.main) await run();
