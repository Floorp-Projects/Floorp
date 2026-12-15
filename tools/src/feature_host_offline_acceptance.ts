// SPDX-License-Identifier: MPL-2.0

// UV-23. Linux test assembly, openssl and certutil. No Vite or remote origin.
// deno run -A tools/src/feature_host_offline_acceptance.ts [--isolated] [--bundled-baseline] [--catalog-limit] [--bundled-test] [--wheel-input]
// --catalog-limit checks inactive and active selections, cache pressure and
// a staging write interruption in isolated mode.
// --bundled-test requires a bundled test build.
// --wheel-input selects only the real wheel listener and observes the
// automatic pinned owner before a manual hand-off to the signed test.
// --bundled-baseline requires a disposable unpacked test assembly.
// --isolated also probes UV-25 process turnover and parent responsiveness.
// Wheel input is synthetic. The default trial runs without a chrome listener.
// The baseline is locally signed QA input to the existing test facade. This
// exercises Core fallback without implying an official baseline is shipped.
import { assert, assertEquals } from "@std/assert";
import { encodeHex } from "@std/encoding";
import { join } from "@std/path";
import { FEATURE_PACKAGE_MAX_BYTES } from "../../browser-features/modules/modules/feature-host/package/FeaturePackageVerifier.ts";
import { settleWithin } from "./async_utils.ts";
import { PROJECT_ROOT } from "./defines.ts";
import {
  installOfflineTrialBundle,
  offlinePackages,
} from "./feature_host_offline_fixture.ts";
import { nativeQAArguments } from "./feature_host_native_qa.ts";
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
import { installHubPanelMenuM3ePublicCa } from "./hub_panel_menu_m3e_fixture.ts";
import { startM3dPackageHttpsFixture } from "./m3d_package_https_fixture.ts";

const exercise = String.raw`
const { boot, offline, nonce, profile, pid, buildID2, policy, origin, distributionPublicKey,
  baseline, update, rejected, isolated, bundle, catalog, bundled, wheelInput } = arguments[0];
const finish = arguments[arguments.length - 1];
const checks = [];
let builtinObservation;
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
  const Ci = Components.interfaces;
  check(Services.appinfo.processID === pid && Services.dirsvc.get("ProfD", Ci.nsIFile).path === profile,
    "owned browser and profile");
  check(Services.io.offline === offline, "Gecko startup offline=" + offline);
  // Marionette itself must establish its loopback connection first. Extend
  // Gecko's existing offline state to new loopback requests for this check.
  if (offline) Services.prefs.setBoolPref("network.disable-localhost-when-offline", true);
  const base = "resource://noraneko/modules/";
  const glue = base + "BrowserGlue.sys.mjs";
  check(Services.prefs.getStringPref("nora.startup.mode", "") === "test" &&
    !Services.prefs.getBoolPref("nora.dev.allow_http_loader") &&
    Components.utils.isESModuleLoaded(glue) &&
    ChromeUtils.importESModule(base + "NoranekoConstants.sys.mjs").NoranekoConstants.buildID2 === buildID2,
    "current Core loaded before any package operation");
  const win = Services.wm.getMostRecentWindow("navigator:browser");
  const menu = () => win.document.getElementById("floorp-feature-recovery");
  await until(() => win.gBrowserInit?.delayedStartupFinished && win.SessionStore && menu(), "Core window");
  if (bundled) {
    const prefs=Services.prefs;
    await until(()=>prefs.getStringPref("nora.startup.loader","")==="bundled","packaged loader selected");
    check(!prefs.getStringPref("nora.startup.error","") &&
      prefs.getIntPref("security.sandbox.content.level",0)>0 &&
      !prefs.prefHasUserValue("security.allow_parent_unrestricted_js_loads") &&
      !prefs.prefHasUserValue("security.disallow_privileged_https_script_loads"),
      "assembly startup with sandbox enabled and no profile script-policy overrides");
    await until(()=>win.performance.getEntriesByName("floorp-test-bundled-chrome-ready","mark").length===1,
      "bundled code ready in this document");
    const enabled=JSON.parse(prefs.getStringPref("noraneko.features.enabled"));
    check(Array.isArray(enabled.common) && JSON.stringify(enabled.common)===JSON.stringify(wheelInput?["./tab-strip-wheel-guard/index.ts"]:[]) &&
      Array.isArray(enabled.static) && !enabled.static.length,
      "window-local completion with the exact chrome selection");
  }
  const ss = win.SessionStore;
  await ss.promiseInitialized;
  await ss.promiseAllWindowsRestored;
  const browser = win.gBrowser;
  const seed = boot === "first-offline";
  const uri = i => "about:robots#offline-" + nonce + "-" + i;
  const current = tab => {
    const state = JSON.parse(ss.getTabState(tab));
    return state.entries[(state.index || state.entries.length) - 1]?.url;
  };
  if (seed) {
    const {TabStateFlusher} = ChromeUtils.importESModule(
      "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
    const principal = Services.scriptSecurityManager.getSystemPrincipal();
    const first = browser.selectedTab;
    first.linkedBrowser.loadURI(Services.io.newURI(uri(0)), {triggeringPrincipal: principal});
    const next = browser.addTab(uri(1), {triggeringPrincipal: principal});
    browser.selectedTab = next;
    for (const [i, tab] of [first, next].entries()) ss.setCustomTabValue(tab, nonce, String(i));
    await until(async () => {
      await TabStateFlusher.flushWindow(win);
      return [first, next].every((t,i) => current(t) === uri(i));
    }, "two local documents");
  }
  const tabs = Array.from(browser.tabs);
  const verifyCore = label => {
    check(menu() && tabs.length === 2 && browser.tabs.length === 2 &&
      browser.selectedTab === tabs[1] && tabs.every((t,i) => browser.tabs[i] === t &&
        !t.hidden && ss.getCustomTabValue(t,nonce) === String(i) && current(t) === uri(i)),
      label + " preserves Core recovery, tabs, history and selection");
    browser.selectedTab = tabs[0];
    check(browser.selectedTab === tabs[0], label + " allows tab switching");
    browser.selectedTab = tabs[1];
  };
  verifyCore("startup");
  const load = name => ChromeUtils.importESModule(base + "feature-host/" + name + ".sys.mjs");
  const { M0FeatureHost, m0PayloadEvaluationsForTests: evaluations } = load("FeatureHost");
  const signed = load("M3cSignedExecution");
  // Use the actual legacy chrome listener. A line event is deliberately
  // ignored by both policies. Its counter proves which subscription ran.
  const wheel=[];
  const guards=[];
  function probeWheel(mode,label,fresh=false) {
    if (!wheelInput) return;
    const guard=win.__floorpWheelGuard;
    check(mode ? guard?.mode===mode : !guard, label+" real chrome mode "+mode);
    if (guard) {
      check(fresh ? !guards.includes(guard) : guards.at(-1)===guard,
        label+" correct listener identity");
      if(fresh) guards.push(guard);
    }
    const before=guards.map(g=>g.ignored);
    const tab=browser.selectedTab;
    const strip=browser.tabContainer;
    const event=new win.WheelEvent("wheel",{bubbles:true,cancelable:true,deltaMode:1,deltaY:1});
    let hits=0;
    const observe=e=>{if (e===event && e.target===strip) hits++;};
    strip.addEventListener("wheel",observe,true);
    const t=ChromeUtils.now();
    try {strip.dispatchEvent(event);} finally {strip.removeEventListener("wheel",observe,true);}
    const ms=ChromeUtils.now()-t;
    check(ms>=0 && ms<=1500 && hits===1 && !event.defaultPrevented &&
      tab===browser.selectedTab && guards.every((g,i)=>g.ignored===before[i]+Number(guard===g)) &&
      (!guard || guard.lastDecision==="ignored-non-pixel"),label+" only the current chrome listener observes the synthetic wheel");
    wheel.push({label,mode,hits,ms,source:"synthetic-chrome",listeners:guards.length,
      before,after:guards.map(g=>g.ignored)});
  }
  const children = [];
  const processes = () => ChromeUtils.getAllDOMProcesses().filter(proc =>
    /^webIsolated=https:\/\/fh-wheel-[a-f0-9-]{36}\.invalid$/.test(proc.remoteType));
  async function allocated(version, label) {
    const list = processes();
    check(list.length === 1 && list[0].canSend, label + " one wheel child");
    const proc = list[0];
    const {osPid, childID} = proc;
    const row = (await ChromeUtils.requestProcInfo()).children.find(p => p.pid === osPid);
    check(osPid > 0 && osPid !== pid && childID > 0 && row?.childID === childID &&
      row.type === "webIsolated" && "webIsolated=" + row.origin === proc.remoteType &&
      row.windows.length === 0 && !children.some(c => c.pid === osPid || c.childID === childID),
      label + " dedicated new process without tab windows");
    const actor = proc.getExistingActor("NRWindowPolicyProcess");
    const sent = ChromeUtils.now();
    let answered = false;
    const ping = actor.sendQuery("Health").then(value => {
      answered = true;
      return {value, healthMs: ChromeUtils.now() - sent};
    });
    // Parent UI decisions must be available in this turn before awaiting IPC.
    menu().querySelector("menupopup").dispatchEvent(new win.Event("popupshowing", {bubbles:true}));
    verifyCore(label);
    check(!answered && !menu().hidden && !win.document.getElementById("floorp-feature-recovery-startup").disabled,
      label + " Core menu and tabs usable before Health response");
    const [reply, turnMs] = await Promise.all([ping, new Promise(resolve =>
      Services.tm.dispatchToMainThread(() => resolve(ChromeUtils.now() - sent)))]);
    check(reply.value === version && reply.healthMs <= 1500 && turnMs <= 1500 && row.memory > 0 &&
      (!children.length || row.memory <= children[0].memoryBytes + 64 * 1024 * 1024),
      label + " pinned version and smoke limits for IPC, parent turn and memory");
    probeWheel(version==="v1"?3:1,label,true);
    children.push({label, version, pid:osPid, childID, healthMs:reply.healthMs, turnMs, memoryBytes:row.memory});
    return {proc, actor, osPid, childID, version};
  }
  async function retired(child, label) {
    await until(async () => !child.proc.canSend &&
      !processes().some(p => p.childID === child.childID) &&
      !(await ChromeUtils.requestProcInfo()).children.some(p =>
        p.pid === child.osPid || p.childID === child.childID), label + " child exit");
    let refused = false;
    try { await child.actor.sendQuery("Health"); } catch { refused = true; }
    check(refused, label + " retired actor rejects requests");
  }
  // Like the distribution trial, first observe the existing built-in
  // owner, then relinquish it explicitly for this separate signed test.
  // Count that evaluation and child independently on every boot.
  if (wheelInput) {
    const pinned=await M0FeatureHost.openTabStripWheelGuard();
    // Keep the phase even on a failed positive control. Read only Core's
    // allowlisted local detail, never the journal, exception or IPC payload.
    const row=ChromeUtils.importESModule(glue).featureRecovery.localDetails()
      .find(item=>item.id==="tab-strip-wheel-guard");
    builtinObservation={status:pinned.recoveryStatus,evaluations:evaluations(),children:processes().length,
      activationMs:row?.activationMs,activationFailure:row?.activationFailure,
      activationDeadlineStep:row?.activationDeadlineStep};
    check(pinned.recoveryStatus==="active" && evaluations()===1,
      "built-in policy ran exactly once before handing off to the signed test host");
    check(builtinObservation.children===1 && row?.activationMs && !row.activationFailure,
      "Core observed one successful built-in activation before signed handoff");
    const child=await allocated("v1","built-in control");
    const report=await pinned.shutdown();
    check(!report.errors.length && !report.timedOut,"pinned host released before signed test");
    await retired(child,"built-in control");
    probeWheel(0,"before signed open");
  }
  const builtin=wheelInput?1:0;
  const policies = [];
  const off = load("TabStripWheelGuard").observeTabStripWheelGuard(win, p => policies.push(p));
  const open = seed ? signed.createSignedFeatureHostForTests : signed.reopenSignedFeatureHostForTests;
  const auth = {trustKind:"core-system-principal", policy};
  const hooks = isolated ? {isolatedWindowPolicyForTests:true} : undefined;
  if (isolated) check(!processes().length && evaluations() === builtin, "no child before signed open");
  if (isolated && boot === "stopped") {
    // Interrupt host open after recovery, while distribution is unavailable.
    // This exercises cleanup of a published generation, not a browser crash.
    let interrupted, code;
    try {
      const unexpected = await open(nonce, policy.featureId, true, auth, {
        ...hooks, failAfterRecoveryForTests:true,
        async afterDurableWriteForTests(snapshot) {
          if (snapshot.pending === null && snapshot.lastOutcome?.status === "succeeded" &&
              policies.at(-1) === "axis-only") {
            interrupted = await allocated("v2", "interrupted recovery");
          }
        },
      });
      await unexpected.close();
    } catch (error) { code = error.code; }
    check(code === "signed-test-recovery-completed" && interrupted && evaluations() === builtin+1 &&
      policies.at(-1) === null, "interrupted open releases published policy");
    await retired(interrupted, "interrupted recovery");
    check(!processes().length, "no wheel child before retry");
    probeWheel(0,"interrupted recovery");
    verifyCore("interrupted recovery");
  }
  const start = evaluations();
  const host = await open(nonce, policy.featureId, true, auth, hooks);
  let live;
  async function unchanged(label) {
    if (!isolated) return;
    const list = processes();
    const windows = host.windowIdsForTests();
    if (!live) {
      probeWheel(0,label);
      check(!list.length && !windows.length && policies.at(-1) === null, label + " no assignment");
      return;
    }
    probeWheel(live.version==="v1"?3:1,label);
    check(list.length === 1 && list[0] === live.proc && live.proc.canSend &&
      windows.length === 1 && windows[0] === live.windowId &&
      await live.actor.sendQuery("Health") === live.version, label + " same sole child and window");
  }
  const file = PathUtils.join(profile, "floorp-hotfix-signed-tests-v1", nonce, policy.featureId, "state.json");
  const revision = () => host.diagnostics().revision;
  const {featureRecovery} = ChromeUtils.importESModule(glue);
  const preparations = () => featureRecovery.localPreparations();
  check(!preparations().length, "no signed preparation carried across startup");
  function prepared(operation,result) {
    const rows=preparations();
    const row=rows[0];
    check(rows.length===1 && Object.keys(row).sort().join()==="elapsedMs,id,operation,result" &&
      row.id===policy.featureId && row.operation===operation && row.result===result &&
      Number.isSafeInteger(row.elapsedMs) && row.elapsedMs>=0,
      operation+" "+result+" has one bounded local result and duration");
  }
  const preparationSamples=[];
  async function preview(operation,result,early=false) {
    prepared(operation,result);
    const expanded = featureRecovery.localPreparations(true);
    const expected = early ? [] : operation === "acquire"
      ? result==="prepared" ? ["cache","fetch","verify"] : ["fetch"]
      : isolated ? ["prepared","cacheLimit","cacheIO"].includes(result) ? ["cache","verify"] : ["verify"] : ["cache"];
    const times=expanded[0]?.phaseMs;
    check(expanded.length===1 && expanded[0].id===policy.featureId && expanded[0].operation===operation &&
      expanded[0].result===result && expanded[0].elapsedMs===preparations()[0].elapsedMs &&
      Object.keys(expanded[0]).sort().join()===(early ? "elapsedMs,id,operation,result" : "elapsedMs,id,operation,phaseMs,result") &&
      Object.keys(times??{}).sort().join()===expected.join() &&
      expected.every(k=>Number.isSafeInteger(times[k]) && times[k]>=0 && times[k]<=expanded[0].elapsedMs),
      operation+" "+result+" only reached signed preparation phases are timed: "+expected.join());
    preparationSamples.push(expanded[0]);

    const popup=menu().querySelector("menupopup");
    popup.dispatchEvent(new win.Event("popupshowing",{bubbles:true}));
    const get=name=>win.document.getElementById("floorp-feature-recovery-"+name);
    get("diagnostics").doCommand();
    const dialog=get("preview"), history=get("history");
    const local=get("history-preparation"), report=get("report").textContent;
    check(dialog?.open && local && !history.open && !local.textContent &&
      report===JSON.stringify(featureRecovery.diagnostics(),null,2) &&
      !report.includes("elapsedMs") && !report.includes("preparation") && !report.includes("phaseMs"),
      "preparation is not in closed history or export");
    history.open=true;
    await until(()=>local.textContent,"expanded local diagnostics");
    const text=local.textContent;
    const ja=Services.locale.appLocaleAsBCP47.startsWith("ja");
    const labels=ja ?
      {fetch:"通信と読み取り",verify:"保存前の検証",cache:"キャッシュ処理（検証を含む）"} :
      {fetch:"Fetch and read",verify:"Pre-cache verification",cache:"Cache (including verification)"};
    check(Object.keys(labels).every(k=>expected.includes(k) ? text.includes(labels[k]+" "+times[k]) : !text.includes(labels[k])),
      operation+" "+result+" expanded local history shows exact reached phases");
    const resultText=ja ?
      {prepared:"準備完了",capacity:"管理できる版数の上限",cacheLimit:"パッケージキャッシュの上限",cacheIO:"パッケージキャッシュを読み書きできません",rejected:"候補を拒否",unavailable:"取得できません"} :
      {prepared:"Prepared",capacity:"Package version limit reached",cacheLimit:"Package cache limit reached",cacheIO:"Could not read or write the package cache",rejected:"Candidate rejected",unavailable:"Download unavailable"};
    check(text.includes(policy.featureId) && text.includes(resultText[result]) &&
      text.includes(String(preparations()[0].elapsedMs)) &&
      ![profile,origin,nonce,baseline.hash,update.hash,"about:","https://",
        ...(catalog||[]).flatMap(item=>[item.hash,item.sourceHash])].some(s=>text.includes(s) || report.includes(s)) &&
      get("report").textContent===report,"local details show only the signed test outcome and elapsed time");
    history.open=false;
    await until(()=>!local.textContent,"closed details cleared");
    history.open=true;
    await until(()=>local.textContent===text,"local result remains repeatable");
    get("close").click();
    await until(()=>!get("preview"),"preview removed");
    check(!local.textContent && !get("preview") && !get("history-preparation"),
      "closing discards signed preview");
    verifyCore(operation+" diagnostics");
  }
  const acquire = () => host.acquireFromTestDistribution(origin, distributionPublicKey);
  async function local(label, input) {
    if (!bundle) return Uint8Array.from(input);
    check(bundle === "offline-"+nonce && !baseline.bytes &&
      Object.values(rejected).every(hash => typeof hash === "string"),
      label+" no envelope transported by Marionette");
    const resource = Services.io.newURI(base+"feature-host/test/"+bundle+"/"+label+".json");
    const handler = Services.io.getProtocolHandler("resource").QueryInterface(Ci.nsIResProtocolHandler);
    const resolved = Services.io.newURI(handler.resolveURI(resource));
    check(resolved.schemeIs("file"), label+" resolved in the unpacked test assembly");
    const path = resolved.QueryInterface(Ci.nsIFileURL).file.path;
    if (!(await IOUtils.exists(path))) throw Object.assign(new Error("missing baseline"),{code:"missing"});
    const bytes = await IOUtils.read(path,{maxBytes:${
  FEATURE_PACKAGE_MAX_BYTES + 1
}});
    check(bytes.length > 0 && bytes.length <= ${FEATURE_PACKAGE_MAX_BYTES},label+" bounded local read");
    const hash = new Uint8Array(await win.crypto.subtle.digest("SHA-256",bytes));
    check(Array.from(hash, b=>b.toString(16).padStart(2,"0")).join("") === input,
      label+" test assembly digest matches the authored envelope");
    return bytes;
  }
  async function cacheSnapshot(id, admitted=catalog.slice(0,32)) {
    const cache=PathUtils.join(profile,"floorp-signed-package-cache-v1","tests",id,policy.featureId);
    const names=(await IOUtils.getChildren(cache)).sort();
    const expected=admitted.map(item=>PathUtils.join(cache,item.hash)).sort();
    check(names.length===32 && names.every((name,i)=>name===expected[i]),"cache contains exactly the 32 admitted packages");
    const digests=[];
    for (const name of names) {
      const bytes=await IOUtils.read(name,{maxBytes:${
  FEATURE_PACKAGE_MAX_BYTES + 1
}});
      const hash=new Uint8Array(await win.crypto.subtle.digest("SHA-256",bytes));
      digests.push(Array.from(hash,b=>b.toString(16).padStart(2,"0")).join(""));
    }
    check(digests.every((hash,i)=>names[i]===PathUtils.join(cache,hash)),
      "all 32 cached envelopes match the authored digests");
    return JSON.stringify(digests);
  }
  async function catalogPressure() {
    // Use an independent namespace. This host never enables any package,
    // even when the same source has many signed release sequences.
    check(seed && isolated && offline && catalog.length===33 && catalog.every((item,i)=>
      item.release===policy.minimumReleaseSequence+i && item.sourceHash===(i?update:baseline).sourceHash &&
      (bundle ? !item.bytes : Array.isArray(item.bytes))), "33 independent signed inputs in order");
    const id = Services.uuid.generateUUID().toString().slice(1,-1).toLowerCase();
    const journal = PathUtils.join(profile,"floorp-hotfix-signed-tests-v1",id,policy.featureId,"state.json");
    const entries = ()=>cacheSnapshot(id);
    const input = i=>local("selection-"+i,bundle?catalog[i].hash:catalog[i].bytes);
    let inactive = await signed.createSignedFeatureHostForTests(id,policy.featureId,true,auth,hooks);
    try {
      let install;
      for (let i=0;i<32;i++) {
        const selected = await inactive.stage(await input(i));
        const receipt = i ? await inactive.update("keep-"+i,inactive.diagnostics().revision,selected.packageSha256)
          : await inactive.install("keep-0",0,selected.packageSha256);
        if (!i) install=receipt;
        const current=inactive.diagnostics();
        check(selected.packageSha256===catalog[i].hash && selected.releaseSequence===catalog[i].release &&
          selected.sourceSha256===catalog[i].sourceHash && receipt.status==="succeeded" &&
          current.selectedPackageSha256===selected.packageSha256 && !current.desiredEnabled &&
          !current.blocked && evaluations()===builtin && !processes().length,
          "disabled signed selection "+(i+1)+" without evaluation");
      }
      const saved=await IOUtils.readUTF8(journal);
      const state=JSON.parse(saved);
      const files=await entries();
      check(state.packages.length===32 && state.highWater.releaseSequence===catalog[31].release &&
        state.highWater.packageSha256===catalog[31].hash,"full catalog has exactly the last selected high-water");
      for (const reopen of [false,true]) {
        if (reopen) {
          await inactive.close();
          check(!preparations().length,"no preparation belongs to a closed catalog");
          inactive=await signed.reopenSignedFeatureHostForTests(id,policy.featureId,true,auth,hooks);
        }
        const before=JSON.stringify([inactive.diagnostics(),inactive.metadata(),policies]);
        let failure;
        try { await inactive.stage(await input(32)); } catch(error){failure=error.code;}
        check(failure==="catalog-full" && await entries()===files,"catalog rejects the 33rd identity before cache changes");
        await preview("stage","capacity");
        const replay=await inactive.install("keep-0",0,catalog[0].hash);
        const same=await inactive.stage(await input(31));
        check(JSON.stringify(replay)===JSON.stringify(install) && same.packageSha256===catalog[31].hash &&
          JSON.stringify([inactive.diagnostics(),inactive.metadata(),policies])===before &&
          await IOUtils.readUTF8(journal)===saved && await entries()===files &&
          evaluations()===builtin && !processes().length, "intact original receipt, selection, journal, cache and zero signed evaluations");
        await preview("stage","prepared");
      }
    } finally {
      await inactive.close();
    }
    check(!preparations().length && !host.metadata().length && !revision() && evaluations()===builtin &&
      policies.length===1 && policies[0]===null,"no pressure, data or effects transferred to the baseline host");
  }
  // Admission pressure must not displace the active owner or prevent
  // an explicit stop. Unlike the inactive case, only v1 is committed here.
  async function activePressure() {
    const saved=await IOUtils.readUTF8(file);
    const initial=JSON.stringify([host.diagnostics(),evaluations(),policies]);
    for(let i=1;i<32;i++) {
      const item=catalog[i];
      const staged=await host.stage(await local("selection-"+i,bundle?item.hash:item.bytes));
      check(staged.packageSha256===item.hash && staged.releaseSequence===item.release &&
        host.metadata().length===i+1,"active catalog admits exact candidate "+(i+1));
    }
    const files=await cacheSnapshot(nonce);
    check(await IOUtils.readUTF8(file)===saved &&
      JSON.stringify([host.diagnostics(),evaluations(),policies])===initial,
      "31 unselected candidates leave the active journal, policy and evaluations untouched");
    const item=catalog[32];
    const bytes=await local("selection-32",bundle?item.hash:item.bytes);
    await reject(()=>host.stage(bytes),"catalog-full","active catalog is at capacity");
    await preview("stage","capacity");
    check(await cacheSnapshot(nonce)===files,"active package and all 31 staged packages remain intact");
    await active(baseline.hash,"user-setting","baseline still active after overflow");
    const stopped=await host.disable("limit-stop",revision());
    check(stopped.status==="succeeded" && !host.diagnostics().desiredEnabled &&
      host.diagnostics().selectedPackageSha256===baseline.hash && evaluations()===start+1,
      "administrative stop is available at capacity");
    await retired(live,"explicit stop at capacity");
    live=null;
    await unchanged("stopped at capacity");
    const journal=await IOUtils.readJSON(file);
    check(journal.packages.length===1 && journal.packages[0].packageSha256===baseline.hash &&
      journal.highWater.packageSha256===baseline.hash && journal.highWater.releaseSequence===2,
      "stop preserves the selected package without promoting staged candidates");
    verifyCore("stopped at capacity");
    check((await host.enable("limit-enable",revision())).status==="succeeded" &&
      evaluations()===start+2,"user can re-enable exactly the selected baseline at capacity");
    await active(baseline.hash,"user-setting","fresh baseline child after explicit re-enable");
  }
  async function restageAfterRestart() {
    const saved=await IOUtils.readUTF8(file);
    check(host.metadata().length===1 && host.metadata()[0].packageSha256===baseline.hash,
      "only referenced packages consume catalog slots on restart");
    // One journal identity is retained after the restart. Distinguish a
    // cache entry limit and a write failure from the 32-version catalog.
    const item=catalog[32];
    const candidate=await local("selection-32",bundle?item.hash:item.bytes);
    const cache=PathUtils.join(profile,"floorp-signed-package-cache-v1","tests",nonce,policy.featureId);
    const tmp=PathUtils.join(cache,"candidate.tmp");
    const files=await cacheSnapshot(nonce);
    const extra=new Uint8Array([0]);
    const extraHash=Array.from(new Uint8Array(await win.crypto.subtle.digest("SHA-256",extra)),
      b=>b.toString(16).padStart(2,"0")).join("");
    const orphan=PathUtils.join(cache,extraHash);
    check(!await IOUtils.exists(tmp) && !await IOUtils.exists(orphan),"no staging file or synthetic leftover");
    await IOUtils.write(orphan,extra,{mode:"create",flush:true});
    await reject(()=>host.stage(candidate),"provider-cache-contract","cache entry limit at one retained version");
    const keptOrphan=await IOUtils.read(orphan);
    check(keptOrphan.length===1 && keptOrphan[0]===0 && !await IOUtils.exists(tmp) &&
      (await IOUtils.getChildren(cache)).length===33,"cache limit preserves the extra entry and all owned files");
    await preview("stage","cacheLimit");
    await IOUtils.move(orphan,PathUtils.join(profile,"qa-orphan"),{noOverwrite:true});
    check(await cacheSnapshot(nonce)===files,"all previous cache entries preserved before write interruption");

    const io=Components.utils.getGlobalForObject(open).IOUtils;
    const write=Object.getOwnPropertyDescriptor(io,"write");
    let interrupted=0;
    try {
      Object.defineProperty(io,"write",{...write,value:function(path) {
        if (path!==tmp) return write.value.apply(this,arguments);
        interrupted++;
        throw new Error("staging interrupted "+profile+" "+nonce);
      }});
      await reject(()=>host.stage(candidate),"provider-cache-io","cache write unavailable");
    } finally {
      Object.defineProperty(io,"write",write);
    }
    check(interrupted===1 && !await IOUtils.exists(tmp) && await cacheSnapshot(nonce)===files,
      "failed staging cannot reclaim an entry or alter the prior envelopes");
    await preview("stage","cacheIO");
    await active(baseline.hash,"user-setting","same baseline after both storage refusals");
    const staged=await host.stage(candidate);
    check(staged.packageSha256===item.hash && host.metadata().length===2 && evaluations()===start+1 &&
      await IOUtils.readUTF8(file)===saved,"previously refused identity can now be staged without advancing high-water");
    const names=await IOUtils.getChildren(cache);
    const kept=catalog.slice(0,32).filter(entry=>names.includes(PathUtils.join(cache,entry.hash)));
    check(names.length===32 && kept.length===31 && kept[0].hash===baseline.hash &&
      names.includes(PathUtils.join(cache,item.hash)),"reclaim replaces a single unselected envelope");
    await cacheSnapshot(nonce,[...kept,item]);
    await active(baseline.hash,"user-setting","reclaim preserves the current publication");
    await preview("stage","prepared");
  }
  async function reject(action, expected, label) {
    const before = JSON.stringify([host.diagnostics(), host.metadata(), evaluations(), policies]);
    const bytes = await IOUtils.read(file);
    let code;
    try { await action(); } catch (error) { code = error.code; }
    check(code === expected, label + " rejected with " + expected);
    const after = await IOUtils.read(file);
    check(bytes.length === after.length && bytes.every((b,i) => after[i] === b) &&
      before === JSON.stringify([host.diagnostics(), host.metadata(), evaluations(), policies]),
      label + " made no journal, selection, metadata, evaluation or publication changes");
    await unchanged(label);
  }
  async function active(hash, mode, label) {
    const state = host.diagnostics();
    check(!state.blocked && state.desiredEnabled && state.selectedHealth === "verified" &&
      state.selectedPackageSha256 === hash && policies.at(-1) === mode, label);
    if (!isolated) return;
    const version = mode === "user-setting" ? "v1" : "v2";
    const pinned = load("TabStripWheelGuard").TAB_STRIP_WHEEL_GUARD_DEFINITION.fixtures[version];
    check(state.selected.version === version && state.selected.sourceSha256 === pinned.digest &&
      host.windowIdsForTests().length === 1, label + " one pinned policy assignment");
    if (!live) {
      live = await allocated(version, label);
      live.windowId = host.windowIdsForTests()[0];
    } else await unchanged(label);
  }
  try {
    if (seed) {
      check(start === builtin && evaluations() === start && revision() === 0 &&
        !host.metadata().length && policies.length === 1 && policies[0] === null,
        "first boot has no selected or evaluated package");
      if (catalog) await catalogPressure();
      if (bundle) {
        await reject(async () => host.stage(await local("absent", null)), "missing", "missing baseline");
        verifyCore("missing baseline");
      }
      for (const [name, input] of Object.entries(rejected)) {
        const bytes = await local(name,input);
        await reject(() => host.stage(bytes), "package-unavailable", name);
        await preview("stage","rejected");
        verifyCore(name);
      }
      await reject(acquire, "network-failure", "offline check without eligible local code");
      await preview("acquire","unavailable");
      verifyCore("no eligible baseline");
      const staged = await host.stage(await local("baseline",bundle ? baseline.hash : baseline.bytes));
      check(staged.packageSha256 === baseline.hash && staged.sourceSha256 === baseline.sourceHash,
        "local baseline validated against the authored bytes");
      await preview("stage","prepared");
      // The facade snapshots bytes before asynchronous verification. Its
      // own size rejection must supersede the earlier successful result.
      await reject(()=>host.stage(new Uint8Array(${
  FEATURE_PACKAGE_MAX_BYTES + 1
})),
        "package-unavailable","over-limit input rejected before the asynchronous stage");
      await preview("stage","rejected",true);
      check((await host.install("install", revision(), staged.packageSha256)).status === "succeeded" &&
        evaluations() === start && policies.length === 1, "disabled installation is inert");
      await unchanged("disabled installation");
      check((await host.enable("enable", revision())).status === "succeeded" &&
        evaluations() === start + 1, "local activation evaluates exactly once");
      await active(baseline.hash, "user-setting", "eligible offline baseline published");
      await reject(acquire, "network-failure", "offline check with eligible baseline");
      if (catalog) await activePressure();
    } else if (boot === "online") {
      await active(baseline.hash, "user-setting", "baseline recovered before first online check");
      if (catalog) await restageAfterRestart();
      const staged = await acquire();
      check(staged.packageSha256 === update.hash && staged.sourceSha256 === update.sourceHash &&
        evaluations() === start + 1, "online check staged exact update without evaluation");
      await preview("acquire","prepared");
      await unchanged("staged update");
      check((await host.update("update", revision(), staged.packageSha256)).status === "succeeded" &&
        evaluations() === start + 2, "signed update activated exactly once");
      if (isolated) {
        await retired(live, "online replacement");
        live = null;
      }
      await active(update.hash, "axis-only", "online positive control published");
    } else if (boot === "stopped") {
      await active(update.hash, "axis-only", "active update recovered without distribution");
      check(evaluations() === start + 1, "only active code ran");
      await reject(acquire, "network-failure", "stopped distribution");
      await preview("acquire","unavailable");
      await reject(() => host.update("older", revision(), baseline.hash),
        "sequence-too-low", "local baseline below release high-water");
      await active(update.hash, "axis-only", "outage does not disable trusted active code");
    } else {
      check(host.diagnostics().blocked && evaluations() === start &&
        policies.length === 1 && policies[0] === null, "revoked selection and LKG both inert");
      await reject(acquire, "network-failure", "offline check after key withdrawal");
      await preview("acquire","unavailable");
    }
    const journal = await IOUtils.readJSON(file);
    check(journal.highWater.releaseSequence === (seed ? 2 : 3) &&
      journal.highWater.packageSha256 === (seed ? baseline.hash : update.hash),
      "release floor retains its exact identity");
    check(Services.io.offline === offline, "network state unchanged");
    verifyCore(boot);
  } finally {
    try { await host.close(); } finally { off(); }
  }
  check(!preparations().length,"closed host leaves no signed preparation");
  check(host.cleanupDiagnosticsForTests().proven && policies.at(-1) === null, "host released");
  if (isolated) {
    if (live) await retired(live, "close");
    const expected = seed ? (catalog ? ["user-setting","user-setting"] : ["user-setting"]) : boot === "online" ? ["user-setting","axis-only"] :
      boot === "stopped" ? ["axis-only","axis-only"] : [];
    check(!processes().length && !host.windowIdsForTests().length &&
      children.length === builtin+expected.length && evaluations() === builtin+expected.length &&
      JSON.stringify(policies) === JSON.stringify([null,...expected.flatMap(p => [p,null])]),
      "one publish and release per generation, no duplicate evaluation or residual owner");
    probeWheel(0,"after child exit");
    verifyCore("after child exit");
    return {checks, runtime: Services.appinfo.version, isolated, preparationSamples, children, ...(wheelInput && {wheel,builtinObservation,builtinEvaluations:builtin,signedEvaluations:evaluations()-builtin})};
  }
  return {checks, runtime: Services.appinfo.version};
})().then(finish, error => finish({checks, error: String(error), ...(builtinObservation && {builtinObservation})}));
`;

// Set the child's Gecko startup flag before spawn. A post-startup mode
// switch would provide no evidence about offline browser startup.
async function launch(
  offline: boolean,
  ...args: Parameters<typeof launchFeatureBrowser>
) {
  const key = "XRE_START_OFFLINE";
  const previous = Deno.env.get(key);
  try {
    if (offline) Deno.env.set(key, "1");
    else Deno.env.delete(key);
    return await launchFeatureBrowser(...args);
  } finally {
    if (previous === undefined) Deno.env.delete(key);
    else Deno.env.set(key, previous);
  }
}

if (import.meta.main) {
  assertProcessRecoveryPlatform(Deno.build.os);
  const { args, assembly } = nativeQAArguments(Deno.args);
  const bundled = assembly === "bundled-test";
  const wheelInput = args.includes("--wheel-input");
  if (wheelInput && !bundled) {
    throw new Error("--wheel-input requires --bundled-test");
  }
  const catalogLimit = args.includes("--catalog-limit");
  const isolated = wheelInput || catalogLimit || args.includes("--isolated");
  const nonce = crypto.randomUUID();
  const dir = join(PROJECT_ROOT, "_dist", "feature-offline-" + nonce);
  const profile = join(dir, "profile");
  const path = join(dir, "trace.json");
  const port = reservePort();
  let server = reservePort();
  while (server === port) server = reservePort();
  await Deno.mkdir(dir, { mode: 0o700 });
  await writePrivateProfile(profile, port, server, assembly);
  if (bundled) {
    const enabled = JSON.stringify({
      common: wheelInput ? ["./tab-strip-wheel-guard/index.ts"] : [],
      static: [],
    });
    await Deno.writeTextFile(
      join(profile, "user.js"),
      `user_pref("noraneko.features.enabled", ${JSON.stringify(enabled)});\n`,
      { append: true },
    );
  }
  if (wheelInput) {
    await Deno.writeTextFile(
      join(profile, "user.js"),
      `
user_pref("floorp.tabstrip.wheelguard", 3);
user_pref("nora.dev.tab_strip_wheel_guard_feature", true);
user_pref("nora.dev.tab_strip_wheel_guard_process", true);
`,
      { append: true },
    );
  }
  await Deno.writeTextFile(
    join(profile, "user.js"),
    `
user_pref("network.manage-offline-status", false);
user_pref("network.disable-localhost-when-offline", false);
user_pref("browser.startup.homepage", "about:blank");
user_pref("browser.startup.page", 3);
user_pref("browser.sessionstore.newTabOnRestore", false);
user_pref("browser.warnOnQuit", false);
user_pref("browser.tabs.warnOnClose", false);
`,
    { append: true },
  );
  const trace = await buildTrace(nonce, port, server);
  const buildID2 =
    (await Deno.readTextFile(join(PROJECT_ROOT, "_dist", "buildid2"))).trim();
  const data = await offlinePackages({ catalogLimit });
  const { baseline, update, distributionPublicKey } = data;
  await using bundle = args.includes("--bundled-baseline")
    ? await installOfflineTrialBundle(
      join(
        PROJECT_ROOT,
        "bridge",
        "loader-modules",
        "_dist",
        "modules",
        "feature-host",
        "test",
      ),
      nonce,
      data,
    )
    : null;
  // Identify the authored fixtures once. The withdrawn boot still uses
  // data.withdrawn for its own admission checks.
  const trialInputs = await signedTrialInputs(
    data.policy,
    baseline.bytes,
    update.bytes,
  );
  const rejected = Object.fromEntries(
    await Promise.all(
      Object.entries(data.rejected).map(async ([name, bytes]) => [
        name,
        bundle
          ? encodeHex(await crypto.subtle.digest("SHA-256", bytes.slice()))
          : [...bytes],
      ]),
    ),
  );
  const source = await startM3dPackageHttpsFixture(
    new Map([[update.hash, update.bytes]]),
  );
  console.log(path);
  try {
    source.setManifest(data.policy.featureId, data.manifest);
    await installHubPanelMenuM3ePublicCa(profile, source.caCertificatePem, dir);
    for (
      const [index, boot] of ["first-offline", "online", "stopped", "withdrawn"]
        .entries()
    ) {
      const offline = boot === "first-offline" || boot === "withdrawn";
      const child = await launch(
        offline,
        trace,
        profile,
        port,
        index + 1,
        dir,
        trace.runtimeExpectedBuildId,
      );
      const pid = child.root.pid;
      try {
        await child.client.send("WebDriver:SetTimeouts", { script: 70000 });
        const { value } = await child.client.sendWithTimeout(
          "WebDriver:ExecuteAsyncScript",
          {
            script: exercise,
            args: [{
              boot,
              bundled,
              wheelInput,
              offline,
              isolated,
              nonce,
              profile,
              pid,
              buildID2,
              policy: boot === "withdrawn" ? data.withdrawn : data.policy,
              origin: source.trustedOrigin,
              distributionPublicKey,
              bundle: bundle?.name,
              baseline: {
                hash: baseline.hash,
                sourceHash: baseline.sourceHash,
                ...(!bundle && { bytes: [...baseline.bytes] }),
              },
              update: { hash: update.hash, sourceHash: update.sourceHash },
              rejected,
              ...(index <= 1 && data.catalog &&
                {
                  catalog: data.catalog.map((
                    { bytes, hash, sourceHash },
                    i,
                  ) => ({
                    hash,
                    sourceHash,
                    release: data.policy.minimumReleaseSequence + i,
                    ...(!bundle && { bytes: [...bytes] }),
                  })),
                }),
            }],
          },
          75000,
        );
        trace.scenarios.push({
          boot,
          pid,
          buildID2,
          offline,
          profileMode: bundled ? "bundled-test" : "test",
          baselineSource: bundle
            ? "unpacked test resource"
            : "Marionette fixture",
          environment: Deno.build.target,
          ...value,
          ...(index <= 1 && data.catalog &&
            {
              catalogInputs: data.catalog.map(({ hash, sourceHash }, i) => ({
                packageSha256: hash,
                sourceSha256: sourceHash,
                releaseSequence: data.policy.minimumReleaseSequence + i,
              })),
            }),
          trialInputs,
        });
        assert(!value.error, boot + " " + value.error);
        for (const id of value.checks) {
          trace.assertions.push({ id, detail: boot, passed: true });
        }
        await child.client.executeScript(
          "Services.tm.dispatchToMainThread(() => Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit)); return true;",
        );
        child.client.abort();
        assert(
          await settleWithin(child.child.status, 30000),
          "orderly quit deadline",
        );
        assert((await child.child.status).success, "orderly quit failed");
      } finally {
        await killBrowser(child);
      }
      const observed = source.snapshot();
      if (boot === "first-offline") {
        assertEquals(observed.requests, 0);
        trace.assertions.push({
          id: "no requests at first offline boot",
          detail: boot,
          passed: true,
        });
      } else if (boot === "online") {
        const route = "/floorp-feature-packages/v1/" + data.policy.featureId +
          "/";
        assertEquals(
          observed.observations.map((request) => request.routePath),
          [route + "manifest.json", route + update.hash + ".json"],
        );
        assert(
          observed.observations.every((r) =>
            r.origin === "trusted" && !r.cookiePresent &&
            !r.authorizationPresent && !r.referrerPresent
          ),
        );
        assert((await source.close()).closed);
        trace.assertions.push({
          id: "verified two-request distribution closed before restart",
          detail: boot,
          passed: true,
        });
      }
      await recordTrace(path, trace);
    }
    console.log("Passed", trace.assertions.length, "checks");
  } catch (error) {
    trace.failure = String(error);
    throw error;
  } finally {
    await recordTrace(path, trace);
    assert((await source.close()).closed, "HTTPS fixture shutdown");
  }
}
