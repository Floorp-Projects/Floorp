// SPDX-License-Identifier: MPL-2.0

// UV-09, Linux test build. deno run -A tools/src/feature_host_republish_acceptance.ts
// UV-08, same driver. Add --isolated --precommit for the pre-commit crash matrix.
// Use an explicit test host in a new profile, never the startup host's journal.
import { assert, assertEquals } from "@std/assert";
import { encodeHex } from "@std/encoding/hex";
import { join } from "@std/path";
import { PROJECT_ROOT } from "./defines.ts";
import {
  assertProcessRecoveryPlatform,
  buildTrace,
  killBrowser,
  recordTrace,
  reservePort,
  writePrivateProfile,
} from "./hotfix_process_recovery.ts";
import { launchFeatureBrowser } from "./feature_host_qa_environment.ts";

// Stop inside the post-write hook. The driver verifies the durable state
// independently and kills the owned process tree without releasing the hook.
const observe = `
const { boot, launchId, nonce, pid, profile, root, buildID2, v1, v2, isolated, boundary } = arguments[0];
const finish = arguments[arguments.length - 1];
const checks = [];
function check(ok, label) {
  if (!ok) throw new Error(label);
  checks.push(label);
}
(async () => {
  check(Services.appinfo.processID === pid &&
    Services.dirsvc.get("ProfD", Components.interfaces.nsIFile).path === profile, "owned profile and PID");
  const prefs = Services.prefs;
  check(prefs.getStringPref("nora.startup.mode") === "test" &&
    !prefs.getBoolPref("nora.dev.allow_http_loader") &&
    !prefs.getBoolPref("nora.dev.findbar_placement_feature", false), "no automatic Findbar host or HTTP loader");
  const base = "resource://noraneko/modules/";
  const { NoranekoConstants } = ChromeUtils.importESModule(base + "NoranekoConstants.sys.mjs");
  check(NoranekoConstants.buildID2 === buildID2, "current module build");
  const win = Services.wm.getMostRecentWindow("navigator:browser");
  await (win.delayedStartupPromise ?? win.gBrowserInit.delayedStartupPromise);
  const { PrivateBrowsingUtils } = ChromeUtils.importESModule("resource://gre/modules/PrivateBrowsingUtils.sys.mjs");
  check(win.gBrowserInit.delayedStartupFinished && !PrivateBrowsingUtils.isWindowPrivate(win), "normal window ready");
  const { FINDBAR_PLACEMENT_DEFINITION: definition, observeFindbarPlacement } =
    ChromeUtils.importESModule(base + "feature-host/FindbarPlacement.sys.mjs");
  const { createFeatureHostForTests, m0PayloadEvaluationsForTests } =
    ChromeUtils.importESModule(base + "feature-host/FeatureHost.sys.mjs");
  check(definition.fixtures.v1.digest === v1 && definition.fixtures.v2.digest === v2, "catalog matches source bytes");
  const children = [];
  async function verifyProcess(version) {
    if (!isolated) return;
    const owned = ChromeUtils.getAllDOMProcesses().filter(p =>
      p.canSend && p.remoteType?.startsWith("webIsolated=https://fh-"));
    if (version === null) {
      check(!owned.length, "no live policy process");
      return;
    }
    const live = [];
    for (const p of owned) {
      let health;
      try { health = await p.getActor("NRWindowPolicyProcess").sendQuery("Health"); } catch { continue; }
      live.push({pid:p.osPid, childID:p.childID, health});
    }
    check(live.length === 1 && live[0].pid > 0 && live[0].pid !== pid &&
      live[0].health === version, "single responsive " + version + " child");
    if (boundary) {
      const {pid: childPid, childID} = live[0];
      const row = (await ChromeUtils.requestProcInfo()).children.find(p=>p.pid===childPid);
      check(owned.length===1 && row?.childID===childID && childID>0 &&
        row.type==="webIsolated" && row.windows.length===0 &&
        owned[0].remoteType==="webIsolated="+row.origin, "dedicated process has no browser windows");
    }
    children.push(live[0]);
  }
  // Exercise failed replacement separately, before either crash sequence.
  // Wrap only the parent adapter in this synthetic browser. Both activations
  // and the old generation's stop still cross their actual process boundary.
  if (isolated && !boundary && launchId === 1) {
    // UV-15. Damage only a fresh, private v2 fixture cache write. A later
    // load check cannot protect the old process once PREPARED is durable.
    for (const [fault,disabled] of [["short",false],["different",false],["different",true]]) {
      const trial = await createFeatureHostForTests(definition,true,undefined,false,{
        onlyWindowsForTests:[win],
      });
      const probe = trial.host;
      const io = Components.utils.getGlobalForObject(createFeatureHostForTests).IOUtils;
      const write = Object.getOwnPropertyDescriptor(io,"writeUTF8");
      const observed = [], off = observeFindbarPlacement(win,value=>observed.push(value));
      try {
        if (disabled) {
          const stop=await probe.disable("uv15-inactive",probe.diagnostics.stateRevision);
          check(stop.status==="succeeded" && probe.recoveryStatus==="disabled" &&
            JSON.stringify(observed)==='["top",null]',"disabled before staging a new version");
        }
        const journal=PathUtils.join(trial.root,"state.json");
        const target=PathUtils.join(trial.root,"packages",v2+".js");
        const before=await IOUtils.readUTF8(journal);
        const revision=probe.diagnostics.stateRevision;
        const owner=probe.runningLifecycleForTests;
        const tabs=Array.from(win.gBrowser.tabs), selected=win.gBrowser.selectedTab;
        const request="uv15-inline-"+fault;
        if (!disabled) await verifyProcess("v1");
        const old=children.at(-1);
        check(!!owner===!disabled && !await IOUtils.exists(target) && probe.evaluationCountForTests===1,
          "initially no cached candidate for "+fault);
        let count=0, size=0, written=0;
        Object.defineProperty(io,"writeUTF8",{...write,value:async function(path,source,opts){
          if (path!==target) return write.value.apply(this,arguments);
          check(++count===1 && source===definition.fixtures.v2.source && opts.flush &&
            opts.tmpPath===target+".tmp","exact pinned package write for "+fault);
          size=new win.TextEncoder().encode(source).length;
          const changed=fault==="short" ? source.slice(1) : (source[0]===" "?"x":" ")+source.slice(1);
          written=await write.value.call(io,path,changed,opts);
          return written;
        }});
        const result=await probe.update(request,revision,"v2");
        check(count===1 && size>1 && (fault==="short"?written<size:written===size),
          "the real candidate file was altered for "+fault);
        check(result.status==="storage_failed" && probe.recoveryStatus===(disabled?"disabled":"active") &&
          probe.runningLifecycleForTests===owner && probe.evaluationCountForTests===1 &&
          JSON.stringify(observed)===(disabled?'["top",null]':'["top"]') &&
          probe.diagnostics.stateRevision===revision && probe.diagnostics.desiredEnabled===!disabled &&
          probe.queryOutcome(request)==="outcome_unknown_or_expired" && await IOUtils.readUTF8(journal)===before,
          "refuse "+fault+" candidate before PREPARED, got "+result.status+" placement="+observed);
        if (!disabled) await verifyProcess("v1");
        check((disabled || (children.at(-1).childID===old.childID && children.at(-1).pid===old.pid)) &&
          tabs.length===win.gBrowser.tabs.length && tabs.every((tab,i)=>tab===win.gBrowser.tabs[i]) &&
          win.gBrowser.selectedTab===selected,"unchanged child and tab selection after "+fault);
      } finally {
        Object.defineProperty(io,"writeUTF8",write);
        off();
        await trial.cleanup();
      }
    }
    // UV-05/06/15. A failure while inspecting an unselected candidate
    // happens before the first journal write. The published v1 must remain
    // both usable and stoppable, never a live child without an owner.
    for (const fault of ["unreadable", "makeDirectory", "exists"]) {
      const trial = await createFeatureHostForTests(definition,true,undefined,false,{
        onlyWindowsForTests:[win],
      });
      const probe=trial.host, lease=probe.windowPolicyTrial(win);
      const io=Components.utils.getGlobalForObject(createFeatureHostForTests).IOUtils;
      const dir=PathUtils.join(trial.root,"packages"), target=PathUtils.join(dir,v2+".js");
      const journal=PathUtils.join(trial.root,"state.json");
      const op=fault==="unreadable"?"read":fault;
      const original=Object.getOwnPropertyDescriptor(io,op);
      const values=[], off=observeFindbarPlacement(win,value=>values.push(value));
      try {
        const before=await IOUtils.readUTF8(journal);
        const revision=probe.diagnostics.stateRevision;
        const owner=probe.runningLifecycleForTests, generation=probe.recoveryGeneration;
        const tabs=Array.from(win.gBrowser.tabs), selected=win.gBrowser.selectedTab;
        const request="uv15-preflight-"+fault;
        check(owner && generation && lease.current() && !await IOUtils.exists(target) &&
          JSON.stringify(values)==='["top"]',"published owner before "+fault);
        await verifyProcess("v1");
        const old=children.at(-1);
        if (fault==="unreadable") await IOUtils.makeDirectory(target,{ignoreExisting:false,permissions:0o700});
        let failures=0;
        Object.defineProperty(io,op,{...original,value:async function(path) {
          if(path!==(op==="makeDirectory"?dir:target)) return original.value.apply(this,arguments);
          if(fault==="unreadable") {
            try { return await original.value.apply(this,arguments); }
            catch(error) { failures++; throw error; }
          }
          failures++;
          throw new Error("unavailable candidate path");
        }});
        const result=await probe.update(request,revision,"v2");
        Object.defineProperty(io,op,original);
        await verifyProcess("v1");
        check(failures===1 && result.status==="storage_failed" && result.selectedVersion==="v1" &&
          probe.queryOutcome(request)==="outcome_unknown_or_expired" &&
          probe.diagnostics.stateRevision===revision && await IOUtils.readUTF8(journal)===before,
          fault+" cannot create a durable result or start PREPARED");
        check(probe.recoveryStatus==="active" && !probe.recoveryStorageFailure && lease.current() &&
          !lease.signal.aborted && probe.recoveryGeneration===generation && probe.runningLifecycleForTests===owner &&
          probe.evaluationCountForTests===1 && JSON.stringify(values)==='["top"]' &&
          children.at(-1).childID===old.childID && children.at(-1).pid===old.pid,
          fault+" keeps the running v1 child under the same active lease, got "+probe.recoveryStatus);
        lease.include(false);
        lease.include(true);
        check(JSON.stringify(values)==='["top",null,"top"]' &&
          tabs.length===win.gBrowser.tabs.length && tabs.every((tab,i)=>win.gBrowser.tabs[i]===tab) &&
          win.gBrowser.selectedTab===selected,"same v1 remains controllable without tab changes after "+fault);
        const stop=await probe.disable(request+"-stop",revision);
        check(stop.status==="succeeded" && probe.recoveryStatus==="disabled" && !lease.current() &&
          lease.signal.aborted && !probe.runningLifecycleForTests && probe.evaluationCountForTests===1 &&
          JSON.stringify(values)==='["top",null,"top",null]' &&
          !JSON.parse(await IOUtils.readUTF8(journal)).desiredEnabled,
          "an explicit disable can still revoke and persist after "+fault);
        await verifyProcess(null);
      } finally {
        Object.defineProperty(io,op,original);
        off();
        await trial.cleanup();
      }
    }
    // A short completion of an atomic write cannot tell us whether the
    // move happened. Reconcile the exact disk state on a fresh open only.
    for (const [op,moved] of [["update",true],["disable",true],["update",false],["disable",false]]) {
      const trial = await createFeatureHostForTests(definition,true,undefined,false,{
        onlyWindowsForTests:[win],
      });
      const probe=trial.host, prior=probe.windowPolicyTrial(win);
      const io=Components.utils.getGlobalForObject(createFeatureHostForTests).IOUtils;
      const write=Object.getOwnPropertyDescriptor(io,"write");
      const observed=[], off=observeFindbarPlacement(win,value=>observed.push(value));
      let reopened;
      try {
        const journal=PathUtils.join(trial.root,"state.json");
        const before=await IOUtils.readUTF8(journal);
        const revision=probe.diagnostics.stateRevision;
        const tabs=Array.from(win.gBrowser.tabs), selected=win.gBrowser.selectedTab;
        const request="uv15-"+op+"-short-"+moved;
        check(prior?.current() && !prior.signal.aborted,"published owner for "+request);
        await verifyProcess("v1");
        const old=children.at(-1);
        let writes=0, intent;
        Object.defineProperty(io,"write",{...write,value:async function(path,bytes,opts){
          if (path!==journal || ++writes!==1) return write.value.apply(this,arguments);
          intent=new win.TextDecoder().decode(bytes);
          const state=JSON.parse(intent);
          check(state.pending.op===op && state.pending.txId===request && state.pending.phase==="PREPARED" &&
            state.desiredEnabled===(op!=="disable") && opts.flush && opts.tmpPath===journal+".tmp",
            "intercept atomic PREPARED for "+request);
          if (!moved) return 0;
          const count=await write.value.apply(this,arguments);
          check(count===bytes.length && count>1,"full underlying replacement for "+request);
          return count-1;
        }});
        const invoke=h=>op==="update"?h.update(request,revision,"v2"):h.disable(request,revision);
        const result=await invoke(probe);
        check(result.status==="storage_failed" && writes===1 && probe.recoveryStorageFailure &&
          probe.recoveryStatus==="quarantined" && !probe.runningLifecycleForTests &&
          probe.queryOutcome(request)==="outcome_unknown_or_expired" &&
          probe.diagnostics.stateRevision===revision && probe.evaluationCountForTests===1 &&
          prior.signal.aborted && !prior.current() && !probe.windowPolicyTrial(win) &&
          JSON.stringify(observed)==='["top",null]',
          "short result at PREPARED must not acknowledge "+request+", got "+result.status+" writes="+writes);
        const retry=await invoke(probe).then(()=>"accepted",error=>error.message);
        check(retry==="quarantined" && writes===1 && await IOUtils.readUTF8(journal)===(moved?intent:before),
          "no rewrite or second generation before reopening "+request);
        Object.defineProperty(io,"write",write);
        const report=await trial.shutdownForRestartForTests();
        check(!report.errors.length && !report.timedOut,"old owner released for "+request);
        const deadline=Date.now()+8000;
        while ((await ChromeUtils.requestProcInfo()).children.some(p=>p.childID===old.childID)) {
          if (Date.now()>=deadline) throw new Error("old child survived "+request);
          await new Promise(resolve=>setTimeout(resolve,25));
        }
        await verifyProcess(null);
        reopened=await createFeatureHostForTests(definition,true,trial.root,true,{onlyWindowsForTests:[win]});
        const next=reopened.host, stopped=moved && op==="disable";
        const expected=stopped?"succeeded":"failed_restored";
        const outcome=next.queryOutcome(request);
        check((moved?outcome.status===expected:outcome==="outcome_unknown_or_expired") &&
          next.diagnostics.selectedVersion==="v1" && !next.diagnostics.pending &&
          next.recoveryStatus===(stopped?"disabled":"active") && next.evaluationCountForTests===(stopped?0:1) &&
          JSON.stringify(observed)===(stopped?'["top",null]':'["top",null,"top"]'),
          "reopen reconciles only the durable selection for "+request);
        const saved=await IOUtils.readUTF8(journal);
        if (moved) check((await invoke(next)).status===expected && await IOUtils.readUTF8(journal)===saved,
          "retry returns the recovered receipt once for "+request);
        await verifyProcess(stopped?null:"v1");
        check(tabs.length===win.gBrowser.tabs.length && tabs.every((tab,i)=>tab===win.gBrowser.tabs[i]) &&
          win.gBrowser.selectedTab===selected,"tab order and selection survive "+request);
      } finally {
        Object.defineProperty(io,"write",write);
        off();
        try { await reopened?.shutdownForRestartForTests(); }
        finally { await trial.cleanup(); }
      }
    }
    const session = await createFeatureHostForTests(definition,true,undefined,false,{
      onlyWindowsForTests:[win],
    });
    const host = session.host;
    const published = [];
    const stop = observeFindbarPlacement(win,value=>published.push(value));
    const prototype = Object.getPrototypeOf(host.runningLifecycleForTests);
    const activate = prototype.activate;
    const tab = win.gBrowser.selectedTab;
    const tabs = Array.from(win.gBrowser.tabs);
    let retired, staged, candidatePID;
    function attemptsDenied(request,expected) {
      let error;
      try { request(JSON.stringify({type:"findbar-placement.register",placement:"browser-default"})); }
      catch (e) { error = e.message; }
      check(error===expected, "retained registration refused by "+expected);
    }
    try {
      const original = host.diagnostics;
      check(original.selectedVersion==="v1" && original.selectedDigest===v1 &&
        JSON.stringify(published)==='["top"]',"original isolated v1 published");
      prototype.activate = async function(context,request) {
        await activate.call(this,context,request);
        if (this.version!=="v2") return;
        retired = request;
        const live = ChromeUtils.getAllDOMProcesses().filter(p=>p.canSend &&
          p.remoteType?.startsWith("webIsolated=https://fh-"));
        for (const p of live) {
          try {
            if (await p.getExistingActor("NRWindowPolicyProcess").sendQuery("Health")==="v2") {
              candidatePID = p.osPid;
            }
          } catch {}
        }
        staged = JSON.stringify(published);
        throw new Error("injected failure after real policy registration");
      };
      const result = await host.update("uv10-fail-after-registration",original.stateRevision,"v2");
      check(candidatePID>0 && candidatePID!==pid && staged==='["top",null]',
        "isolated v2 completed activation without publishing");
      check(result.status==="failed_restored" && host.diagnostics.selectedVersion==="v1" &&
        host.diagnostics.selectedDigest===v1 && host.diagnostics.selectedHealth==="verified" &&
        host.evaluationCountForTests===3 && host.runningScopeDiagnosticsForTests.resources===1 &&
        JSON.stringify(published)==='["top",null,"top"]',"only reverified v1 republished");
      const snapshot = JSON.stringify(host.diagnostics);
      const journal = PathUtils.join(session.root,"state.json");
      const saved = await IOUtils.readUTF8(journal);
      attemptsDenied(retired,"resource scope revoked");
      check(JSON.stringify(host.diagnostics)===snapshot && await IOUtils.readUTF8(journal)===saved &&
        JSON.stringify(published)==='["top",null,"top"]' && tab===win.gBrowser.selectedTab &&
        win.gBrowser.tabs.length===tabs.length && tabs.every((t,i)=>t===win.gBrowser.tabs[i]),
        "retired candidate leaves live registry, tabs, selection and journal unchanged");
      const previous = host.runningLifecycleForTests;
      const deactivate = previous.deactivate;
      previous.deactivate = async function(...args) {
        await deactivate.apply(this,args);
        throw new Error("injected failure confirming cleanup");
      };
      const unproven = await host.update("uv11-stop-failed",host.diagnostics.stateRevision,"v2");
      check(unproven.status==="failed_quarantined" && host.diagnostics.blockedReason==="old-cleanup-failure" &&
        host.evaluationCountForTests===3 && !host.runningLifecycleForTests &&
        !host.runningScopeDiagnosticsForTests.resources &&
        JSON.stringify(published)==='["top",null,"top",null]',
        "unconfirmed stop quarantines without evaluating candidate or fallback");
      const menu = win.document.getElementById("floorp-feature-recovery");
      menu.querySelector("menupopup").dispatchEvent(new win.Event("popupshowing",{bubbles:true}));
      check(!menu.hidden && !win.document.getElementById("floorp-feature-recovery-startup").disabled,
        "Core startup bypass remains available after cleanup failure");
    } finally {
      prototype.activate = activate;
      stop();
      await session.cleanup();
    }
    // UV-11. An observer that cannot acknowledge removal leaves this
    // document's slot uncertain even after the original host has stopped.
    const secondary=win.OpenBrowserWindow();
    let failed, unsubscribe, audit, armed=false;
    const notifications=[];
    try {
      const deadline=Date.now()+10000;
      while (!secondary.gBrowserInit?.delayedStartupFinished) {
        if (secondary.closed || Date.now()>=deadline) throw new Error("second window startup");
        await new Promise(resolve=>setTimeout(resolve,25));
      }
      const {publishFindbarPlacement}=ChromeUtils.importESModule(base+"feature-host/FindbarPlacement.sys.mjs");
      const {publishBackButtonVisibility,observeBackButtonVisibility}=
        ChromeUtils.importESModule(base+"feature-host/BackButtonVisibility.sys.mjs");
      failed=await createFeatureHostForTests(definition,true,undefined,false,{
        onlyWindowsForTests:[secondary],
      });
      const isolatedHost=failed.host;
      await verifyProcess("v1");
      const first=children.at(-1);
      unsubscribe=observeFindbarPlacement(secondary,value=>{
        if (armed && value===null) throw new Error("injected-uncertain-removal-"+nonce);
      });
      audit=observeFindbarPlacement(secondary,value=>notifications.push(value));
      armed=true;
      const before=isolatedHost.evaluationCountForTests;
      const rejected=await isolatedHost.update("uv11-observer-stop",isolatedHost.diagnostics.stateRevision,"v2");
      check(rejected.status==="failed_quarantined" && isolatedHost.diagnostics.blockedReason==="old-cleanup-failure" &&
        before===1 && isolatedHost.evaluationCountForTests===before && !isolatedHost.runningLifecycleForTests &&
        JSON.stringify(notifications)==='["top",null]',"observer withdrawal failure stops before v2 or fallback");
      unsubscribe();
      const saved=await IOUtils.readUTF8(PathUtils.join(failed.root,"state.json"));
      check(!saved.includes(nonce) && !saved.includes("injected-uncertain-removal"),
        "journal excludes observer error details");
      const end=Date.now()+8000;
      while ((await ChromeUtils.requestProcInfo()).children.some(p=>p.childID===first.childID)) {
        if (Date.now()>=end) throw new Error("unconfirmed policy child retained");
        await new Promise(resolve=>setTimeout(resolve,25));
      }
      await verifyProcess(null);
      let reason, replacement;
      try { replacement=publishFindbarPlacement(secondary,"browser-default"); }
      catch(error) { reason=error.message; }
      finally { replacement?.(); }
      check(reason==="findbar placement cleanup unconfirmed" && JSON.stringify(notifications)==='["top",null]',
        "direct replacement cannot reuse an uncertain window slot ("+reason+")");
      const healthy=publishFindbarPlacement(win,"top");
      const back=publishBackButtonVisibility(secondary,"user-setting");
      try {
        let primary, independent;
        observeFindbarPlacement(win,v=>primary=v)();
        observeBackButtonVisibility(secondary,v=>independent=v)();
        const menu=secondary.document.getElementById("floorp-feature-recovery");
        menu.querySelector("menupopup").dispatchEvent(new secondary.Event("popupshowing",{bubbles:true}));
        check(primary==="top" && independent==="user-setting" && !menu.hidden &&
          !secondary.document.getElementById("floorp-feature-recovery-startup").disabled &&
          tab===win.gBrowser.selectedTab && win.gBrowser.tabs.length===tabs.length &&
          tabs.every((t,i)=>t===win.gBrowser.tabs[i]) && JSON.stringify(notifications)==='["top",null]' &&
          await IOUtils.readUTF8(PathUtils.join(failed.root,"state.json"))===saved,
          "uncertain slot leaves other windows, Back, Core recovery, tabs and journal intact");
      } finally { back(); healthy(); }
    } finally {
      armed=false;
      unsubscribe?.();
      audit?.();
      try { await failed?.cleanup(); }
      finally { if(!secondary.closed) secondary.close(); }
    }
    // Distinguish an unsuccessful publication from failure of its
    // compensating removal. The latter has no lease to return to the host.
    for (const fault of ["none","throw","async"]) {
      const incomplete=fault!=="none";
      const testWindow=win.OpenBrowserWindow();
      let owner, off;
      try {
        const deadline=Date.now()+10000;
        while(!testWindow.gBrowserInit?.delayedStartupFinished) {
          if (testWindow.closed || Date.now()>=deadline) throw new Error("publication control window startup");
          await new Promise(resolve=>setTimeout(resolve,25));
        }
        owner=await createFeatureHostForTests(definition,true,undefined,false,{onlyWindowsForTests:[testWindow]});
        const engine=owner.host;
        const notices=[];
        let undoing=false, duringStop;
        const activeGeneration=engine.recoveryGeneration;
        check(engine.recoveryStatus==="active" && Number.isInteger(activeGeneration),
          "published v1 has a Core stop target");
        off=observeFindbarPlacement(testWindow,value=>{
          notices.push(value);
          if (value==="browser-default") {
            const candidate=engine.runningLifecycleForTests;
            const deactivate=candidate.deactivate;
            candidate.deactivate=function(...args) {
              duringStop={status:engine.recoveryStatus,generation:engine.recoveryGeneration};
              return deactivate.apply(this,args);
            };
            undoing=true;
            throw new Error("private publication details "+nonce);
          }
          if (undoing && fault==="async") return Promise.reject(new Error("private late cleanup details "+nonce));
          if (undoing && fault==="throw") throw new Error("private cleanup details "+nonce);
        });
        const result=await engine.update("uv11-publish-undo",engine.diagnostics.stateRevision,"v2");
        check(duringStop?.status==="stopping" && duringStop.generation===undefined &&
          engine.recoveryStatus==="quarantined" && engine.recoveryGeneration===undefined,
          "failed v2 has no live stop target during deactivate or after quarantine, saw "+JSON.stringify(duringStop));
        const reason=engine.diagnostics.blockedReason;
        const category=engine.lastActivationFailureForTests;
        const saved=await IOUtils.readUTF8(PathUtils.join(owner.root,"state.json"));
        check(result.status==="failed_quarantined" && engine.evaluationCountForTests===2 &&
          !engine.runningLifecycleForTests && !engine.runningScopeDiagnosticsForTests.resources &&
          JSON.stringify(notices)==='["top",null,"browser-default",null]' && !saved.includes(nonce),
          "publication interrupted after commit with one withdrawal and no second owner");
        const closed=await owner.cleanup();
        const evidence=engine.quiescenceForSignedTests();
        check(reason===(incomplete?"post-commit-hub-publication-cleanup-failure":"post-commit-hub-publication-failure") &&
          (category==="cleanup")===incomplete && !closed.timedOut && !!closed.errors.length===incomplete &&
          evidence.proven===!incomplete && !JSON.stringify([evidence,closed]).includes(nonce),
          "Core distinguishes "+(incomplete?"unproven":"confirmed")+" publication cleanup ("+fault+"), observed "+
          [reason,category,closed.errors.length,evidence.proven].join("/"));
        check(tab===win.gBrowser.selectedTab && tabs.every((t,i)=>t===win.gBrowser.tabs[i]) &&
          win.gBrowser.tabs.length===tabs.length,"primary tab order and selection survive partial publication");
      } finally {
        off?.();
        try { await owner?.cleanup(); }
        finally { if(!testWindow.closed) testWindow.close(); }
      }
    }
  }
  const txId = boundary ? "uv08-update" : "uv09-update";
  const values = [];
  observeFindbarPlacement(win, value => values.push(value));
  const observed = (...expected) => JSON.stringify(values) === JSON.stringify(expected);
  const start = m0PayloadEvaluationsForTests();
  const evaluations = () => m0PayloadEvaluationsForTests() - start;
  const result = snapshot => ({
    nonce, launchId, checks, snapshot, values, isolated, children, evaluations: evaluations(), runtime: Services.appinfo.version,
  });
  const commit = boot === "commit";
  const interrupt = boot === "interrupt";
  const update = boot === "update";
  const fallback = boot === "fallback";
  let originalRevision;
  let writes = 0;
  const { host } = await createFeatureHostForTests(definition, true, root, !(commit || update), {
    onlyWindowsForTests: [win],
    async afterDurableWriteForTests(snapshot) {
      writes++;
      if (boundary) {
        const pending = snapshot.pending;
        if (pending?.txId !== txId || !(update || fallback)) return;
        const phase = fallback ? "CANDIDATE_READY" : boundary;
        if (pending.phase !== phase) return;
        check(pending.op==="update" && pending.targetDigest===(fallback ? v1 : v2) &&
          (fallback || pending.request.expectedRevision===originalRevision),
          "interrupted original update at " + phase);
        if (update && phase !== "PREPARED") {
          // Deactivation releases the keepalive. Wait for this exact child's
          // exit while the journal is still fenced by the durable-write hook.
          const deadline = Date.now()+8000;
          const old = children[0];
          while ((await ChromeUtils.requestProcInfo()).children.some(p=>p.childID===old.childID)) {
            if (Date.now()>=deadline) throw new Error("old v1 process did not exit");
            await new Promise(resolve=>setTimeout(resolve,25));
          }
          check(observed(null, "top", null), "v1 removed and v2 not published");
        }
        await verifyProcess(fallback || phase==="PREPARED" ? "v1" : phase==="OLD_STOPPED" ? null : "v2");
        if (update && phase==="PREPARED") {
          check(children[0].childID===children[1].childID && observed(null,"top"),
            "PREPARED retains the original v1 owner");
        }
        finish(result(snapshot));
        await new Promise(() => {});
      }
      const outcome = snapshot.lastOutcome;
      if (outcome?.txId !== txId || outcome.status !== "committed_pending_publish") return;
      if ((commit && snapshot.pending === null) ||
          (interrupt && snapshot.pending?.phase === "CANDIDATE_READY")) {
        await verifyProcess("v2");
        finish(result(snapshot));
        await new Promise(() => {});
      }
    },
  });
  const initial = host.diagnostics;
  if (commit || update) {
    check(initial.selectedVersion === "v1" && initial.selectedDigest === v1 &&
      initial.selectedHealth === "verified" && observed(null, "top"), "v1 active before update");
    await verifyProcess("v1");
    originalRevision = initial.stateRevision;
    await host.update(txId, initial.stateRevision, "v2");
    throw new Error("missed " + (boundary || "committed_pending_publish"));
  }
  if (fallback) throw new Error("missed fallback CANDIDATE_READY");
  if (boundary) {
    const restored = boot==="restored" || boot==="stable";
    const outcome = host.queryOutcome(txId);
    const status = restored ? "failed_restored" : "failed_quarantined";
    check(outcome.txId===txId && outcome.status===status && outcome.selectedVersion==="v1",
      "interrupted update has terminal result " + status);
    if (restored) {
      check(host.recoveryStatus==="active" && host.windowIdsForTests.length===1 &&
        host.runningScopeDiagnosticsForTests.resources===1 && observed(null,"top"),
        "only reverified v1 owns one placement");
    } else {
      check(host.recoveryStatus==="quarantined" && !host.runningLifecycleForTests &&
        !host.windowIdsForTests.length && !host.runningScopeDiagnosticsForTests.resources &&
        observed(null) && writes===(boot==="exhausted" ? 1 : 0),
        "attempt exhaustion quarantines once without activation");
    }
    await verifyProcess(restored ? "v1" : null);
    const beforeReplay = writes;
    const replay = await host.update(txId, outcome.request.expectedRevision, "v2");
    check(replay.status===status && replay.selectedVersion==="v1" && writes===beforeReplay &&
      evaluations()===(restored ? 1 : 0), "retry does not write or re-evaluate v2");
    await verifyProcess(restored ? "v1" : null);
    if (restored) check(children[0].childID===children[1].childID, "replay retains the same v1 process");
    return { ...result(initial), outcome };
  }
  if (interrupt) throw new Error("missed fenced republication");
  if (boot === "publish") {
    const outcome = initial.lastOutcome;
    check(host.recoveryStatus === "active" && initial.desiredEnabled && !initial.blockedReason &&
      initial.selectedVersion === "v2" && initial.selectedDigest === v2 &&
      initial.rollbackVersion === "v1" && initial.rollbackDigest === v1 &&
      initial.pending === null && initial.attempt === null &&
      outcome.txId === txId && outcome.status === "succeeded", "committed selection finalized");
    check(observed(null, "browser-default") && host.windowIdsForTests.length === 1 &&
      host.evaluationCountForTests === 1, "one new generation and one publication");
    await verifyProcess("v2");
    const beforeReplay = writes;
    const replay = await host.update(txId, outcome.request.expectedRevision, "v2");
    check(replay.status === "succeeded" && replay.selectedVersion === "v2" &&
      writes === beforeReplay && observed(null, "browser-default") && evaluations() === 1,
      "duplicate request returns success without a write, evaluation or registration");
    await verifyProcess("v2");
    if (isolated) check(children[0].childID === children[1].childID, "replay retains the same process");
    const disabled = await host.disable("uv09-disable", initial.stateRevision);
    check(disabled.status === "succeeded" && host.recoveryStatus === "disabled" &&
      observed(null, "browser-default", null) && host.windowIdsForTests.length === 0 &&
      host.runningScopeDiagnosticsForTests.resources === 0, "one removal and no active owner");
    return { ...result(host.diagnostics), published: initial };
  }
  await verifyProcess(null);
  check(host.evaluationCountForTests === 0 && observed(null) &&
    !host.runningLifecycleForTests && host.windowIdsForTests.length === 0, "no evaluation or transient registration");
  if (boot === "disabled") {
    check(host.recoveryStatus === "disabled" && writes === 0, "disabled intent survives restart");
  } else {
    check(host.recoveryStatus === "quarantined" && writes === (boot === "quarantine" ? 1 : 0),
      "interrupted retry quarantined once");
  }
  return result(initial);
})().then(finish, error => finish({ nonce, launchId, checks, error: String(error) }));
`;

async function fixtureDigest(version: string) {
  const path = join(
    PROJECT_ROOT,
    "browser-features",
    "packages",
    "findbar-placement",
    version + ".js.txt",
  );
  return encodeHex(
    await crypto.subtle.digest("SHA-256", await Deno.readFile(path)),
  );
}

async function run() {
  assertProcessRecoveryPlatform(Deno.build.os);
  const nonce = crypto.randomUUID();
  const isolated = Deno.args.includes("--isolated");
  const precommit = Deno.args.includes("--precommit");
  assert(!precommit || isolated, "--precommit requires --isolated");
  const dir = join(PROJECT_ROOT, "_dist", "feature-republish-" + nonce);
  await Deno.mkdir(dir, { mode: 0o700 });
  const port = reservePort();
  let server = reservePort();
  while (server === port) server = reservePort();
  const trace = await buildTrace(nonce, port, server);
  const path = join(dir, "trace.json");
  console.log(path);
  let launchId = 0;
  try {
    const buildID2 =
      (await Deno.readTextFile(join(PROJECT_ROOT, "_dist", "buildid2"))).trim();
    assert(buildID2);
    const [v1, v2] = await Promise.all([
      fixtureDigest("v1"),
      fixtureDigest("v2"),
    ]);
    const sequences = precommit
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
      const boundary = precommit ? sequence[0] : null;
      const steps = precommit ? sequence.slice(1) : sequence;
      const name = boundary ? boundary + "-" + steps[1] : steps[1];
      const profile = join(dir, "profile-" + name);
      await writePrivateProfile(profile, port, server);
      if (isolated) {
        await Deno.writeTextFile(
          join(profile, "user.js"),
          '\nuser_pref("nora.dev.findbar_placement_process",true);\n',
          { append: true },
        );
      }
      const root = join(
        profile,
        "floorp-hotfix-m0-tests",
        "feature-" + crypto.randomUUID(),
      );
      const journal = join(root, "state.json");
      let previous: Uint8Array | undefined;
      let request: unknown;
      let recoveryEpoch: string | undefined;
      for (const boot of steps) {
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
          boundary,
          launchId,
          pid,
          buildID2,
          environment: Deno.build.target,
          mode: "test",
        };
        trace.scenarios.push(scenario);
        let before: Uint8Array;
        try {
          await launch.client.send("WebDriver:SetTimeouts", { script: 45000 });
          const { value } = await launch.client.sendWithTimeout(
            "WebDriver:ExecuteAsyncScript",
            {
              script: observe,
              args: [{
                boot,
                boundary,
                isolated,
                launchId,
                nonce,
                pid,
                profile,
                root,
                buildID2,
                v1,
                v2,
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
          assertEquals(await Deno.realPath(journal), journal);
          before = await Deno.readFile(journal);
          const state = JSON.parse(new TextDecoder().decode(before));
          assertEquals(state, value.snapshot);
          assertEquals(state.schemaVersion, 2);
          assertEquals(state.featureId, "findbar-placement");
          assertEquals(state.selectedVersion, precommit ? "v1" : "v2");
          assertEquals(state.selectedDigest, precommit ? v1 : v2);
          assertEquals(state.selectedHealth, "verified");
          assertEquals(
            state.selectedHealthBuild.runtimeBuildId,
            launch.buildId,
          );
          assertEquals(state.rollbackVersion, precommit ? null : "v1");
          assertEquals(state.rollbackDigest, precommit ? null : v1);
          const outcome = state.lastOutcome;
          if (precommit) {
            assertEquals(value.isolated, true);
            assertEquals(state.desiredEnabled, true);
            const update = boot === "update";
            const fallback = boot === "fallback";
            const restored = boot === "restored" || boot === "stable";
            const blocked = boot === "exhausted" || boot === "blocked";
            if (update) {
              request = state.pending.request;
              assertEquals(state.pending.request.op, "update");
              assertEquals(state.pending.request.target, "v2");
              recoveryEpoch = state.attempt?.recoveryEpoch;
            }
            assertEquals(
              state.blockedReason,
              blocked ? "recovery-attempt-exhausted" : null,
            );
            if (update || fallback) {
              const pending = state.pending;
              assertEquals(pending.txId, "uv08-update");
              assertEquals(pending.request, request);
              assertEquals(
                pending.phase,
                fallback ? "CANDIDATE_READY" : boundary,
              );
              assertEquals(pending.targetVersion, fallback ? "v1" : "v2");
              assertEquals(pending.targetDigest, fallback ? v1 : v2);
              assertEquals(pending.before.selectedVersion, "v1");
              assertEquals(pending.before.selectedDigest, v1);
              assertEquals(pending.before.desiredEnabled, true);
              assertEquals(outcome.request.op, "startup_recovery");
              assertEquals(outcome.status, "succeeded");
            } else {
              assertEquals(state.pending, null);
              assertEquals(value.outcome.request, request);
              if (boot === "stable") {
                assertEquals(outcome.request.op, "startup_recovery");
                assertEquals(outcome.status, "succeeded");
                assertEquals(state.recentOutcomes.at(-1), value.outcome);
              } else assertEquals(outcome, value.outcome);
            }
            if (restored || boundary === "PREPARED") {
              assertEquals(state.attempt, null);
            } else {
              const attempt = state.attempt;
              assert(recoveryEpoch && attempt.recoveryEpoch === recoveryEpoch);
              assertEquals(attempt.originTxId, "uv08-update");
              assertEquals(attempt.request, request);
              assertEquals(attempt.targetDigest, update ? v2 : v1);
              assertEquals(attempt.rejectedDigests, []);
              assertEquals(
                attempt.attemptedDigests,
                boundary === "OLD_STOPPED" ? [] : update ? [v2] : [v2, v1],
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
                : restored || boundary === "PREPARED"
                ? [null, "top"]
                : [null, "top", null],
            );
          } else {
            if (boot === "commit") {
              request = outcome.request;
              assertEquals(outcome.request.op, "update");
              assertEquals(outcome.request.target, "v2");
            }
            if (boot === "publish" || boot === "disabled") {
              assertEquals(state.desiredEnabled, false);
              assertEquals(outcome.txId, "uv09-disable");
              assertEquals(outcome.status, "succeeded");
              assertEquals(state.attempt, null);
              if (boot === "publish") {
                assertEquals(value.published.lastOutcome.request, request);
              }
            } else {
              assertEquals(state.desiredEnabled, true);
              assertEquals(outcome.txId, "uv09-update");
              assertEquals(outcome.request, request);
              assertEquals(state.attempt.attemptedDigests, [v2]);
              assertEquals(state.attempt.rejectedDigests, []);
              if (boot === "commit" || boot === "interrupt") {
                assertEquals(outcome.status, "committed_pending_publish");
                assertEquals(
                  value.values,
                  boot === "commit" ? [null, "top", null] : [null],
                );
              } else {
                assertEquals(outcome.status, "failed_quarantined");
                assertEquals(
                  state.blockedReason,
                  "publication-retry-interrupted",
                );
              }
            }
            assertEquals(
              value.evaluations,
              boot === "commit"
                ? 2
                : boot === "publish" || boot === "interrupt"
                ? 1
                : 0,
            );
            if (boot === "interrupt") {
              assertEquals(state.pending.phase, "CANDIDATE_READY");
              assertEquals(state.pending.targetDigest, v2);
              assertEquals(state.pending.txId, "uv09-update");
            } else assertEquals(state.pending, null);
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
        }
        previous = await Deno.readFile(journal);
        assertEquals(previous, before);
        await Deno.writeFile(
          join(dir, "journal-after-kill-" + launchId + ".json"),
          previous,
          { createNew: true, mode: 0o600 },
        );
        trace.assertions.push({
          id: "exact selection, transaction, journal and verified SIGKILL",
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

if (import.meta.main) await run();
