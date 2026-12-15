// SPDX-License-Identifier: MPL-2.0

// FH-R09 / UV-25 diagnostic only. Linux test assembly, no Vite or operator.
// deno run -A tools/src/feature_host_findbar_memory.ts --steps=64 [--window-control] [--combined] [--reclaim [--observe-idle] | --natural-idle] [--fresh-driver] [--dialogs]
// --settled-offline repeats the fresh-driver reclamation control offline,
// after the same Gecko startup reads as the window retention suite settle.
// --dialogs opens the local packaged sidebar form in each additional window.
// --fresh-driver starts a new WebDriver session before the post-run samples.
// --combined adds a replacement with two live windows at every step.
// --fresh-driver with --reclaim also requires closed window and host weak
// references to clear after a separate, explicit GC/CC/GC turn.
// Only after that check passes, minimize again to measure unused heap capacity.
// --natural-idle never requests GC, cycle collection or memory minimization.
// Each workload gets a separate browser and fresh synthetic profile.
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { settleWithin } from "./async_utils.ts";
import { PROJECT_ROOT } from "./defines.ts";
import { smokeLimits } from "./feature_host_manual_input.ts";
import {
  assertProcessRecoveryPlatform,
  buildTrace,
  killBrowser,
  recordTrace,
  reservePort,
  writePrivateProfile,
} from "./hotfix_process_recovery.ts";
import { launchFeatureBrowser } from "./feature_host_qa_environment.ts";

type Plan = {
  mode: "updates" | "windows" | "unhosted" | "combined";
  steps: number;
  reclaim?: true;
  observeIdle?: true;
  naturalIdle?: true;
  freshDriver?: true;
  dialogs?: true;
  settledOffline?: true;
};

const idleTimesMs = [30_000, 60_000, 120_000] as const;

export function findbarMemoryPlan(args: readonly string[]): Plan[] {
  const steps = Number(args[0]?.slice("--steps=".length));
  const flags = new Set(args.slice(1));
  assert(
    flags.size === args.length - 1 &&
      [...flags].every((f) =>
        f === "--combined" || f === "--window-control" || f === "--reclaim" ||
        f === "--observe-idle" || f === "--natural-idle" ||
        f === "--fresh-driver" || f === "--dialogs" || f === "--settled-offline"
      ) &&
      (!flags.has("--settled-offline") ||
        (flags.has("--fresh-driver") && flags.has("--reclaim") &&
          flags.has("--window-control"))) &&
      (!flags.has("--fresh-driver") || flags.has("--reclaim") ||
        flags.has("--natural-idle")) &&
      !(flags.has("--natural-idle") && flags.has("--reclaim")) &&
      (!flags.has("--observe-idle") || flags.has("--reclaim")) &&
      args[0] === "--steps=" + steps &&
      Number.isInteger(steps) && steps >= 20 && steps <= 64,
    "Specify --steps=N (20 through 64), optional --window-control, --combined and --dialogs, and either --reclaim [--observe-idle] or --natural-idle with optional --fresh-driver. --settled-offline requires --window-control --reclaim --fresh-driver",
  );
  const plans: Plan[] = [{ mode: "updates", steps }, {
    mode: "windows",
    steps,
  }];
  if (flags.has("--window-control")) plans.push({ mode: "unhosted", steps });
  if (flags.has("--combined")) plans.push({ mode: "combined", steps });
  for (const plan of plans) {
    if (flags.has("--reclaim")) plan.reclaim = true;
    if (flags.has("--observe-idle")) plan.observeIdle = true;
    if (flags.has("--natural-idle")) plan.naturalIdle = true;
    if (flags.has("--fresh-driver")) plan.freshDriver = true;
    if (flags.has("--settled-offline")) plan.settledOffline = true;
    if (flags.has("--dialogs") && plan.mode !== "updates") plan.dialogs = true;
  }
  return plans;
}

// Verify that the two runs are comparable before reporting raw deltas.
// Memory trends have no automatic pass limit in this experiment.
// finalDeltaBytes is the workload endpoint. Report the later reading
// against the same baseline, not against the previous idle sample.
export function postRunMemory(
  baseline: number,
  sample: {
    phase: string;
    parentMemoryBytes: number;
    reachableClosedWindows: number;
    reachableLifecycles: number;
  },
) {
  assert(Number.isSafeInteger(baseline) && baseline > 0);
  assert(
    Number.isSafeInteger(sample.parentMemoryBytes) &&
      sample.parentMemoryBytes > 0,
  );
  for (
    const count of [sample.reachableClosedWindows, sample.reachableLifecycles]
  ) {
    assert(Number.isSafeInteger(count) && count >= 0);
  }
  return {
    phase: sample.phase,
    deltaFromBaselineBytes: sample.parentMemoryBytes - baseline,
    reachableClosedWindows: sample.reachableClosedWindows,
    reachableLifecycles: sample.reachableLifecycles,
  };
}

export function memoryComparison(
  { mode, steps, naturalIdle, dialogs }: Plan,
  rows: unknown,
) {
  assert(Array.isArray(rows) && rows.length === steps + (naturalIdle ? 2 : 4));
  const phases = [
    "baseline",
    ...Array(steps).fill("step"),
    ...(naturalIdle ? ["stopped"] : ["collected", "stopped", "final"]),
  ];
  const bytes = rows.map((row, index) => {
    const completed = Math.min(steps, index);
    assertEquals(row.phase, phases[index]);
    assertEquals(row.selections, completed);
    assertEquals(
      row.updates,
      mode === "updates" || mode === "combined" ? completed : 0,
    );
    assertEquals(row.windowsOpened, mode === "updates" ? 0 : completed);
    if (dialogs) {
      assertEquals(row.dialogsOpened, 2 * completed);
      assertEquals(row.dialogsCancelled, completed + Math.ceil(completed / 2));
    }
    if (mode === "combined") {
      const stopped = row.phase === "stopped" || row.phase === "final";
      if (stopped) {
        for (const key of ["childPID", "backPID", "childBytes", "peerBytes"]) {
          assertEquals(row[key], null);
        }
      } else {
        assert(Number.isSafeInteger(row.childPID) && row.childPID > 0);
        assert(Number.isSafeInteger(row.backPID) && row.backPID > 0);
        assertEquals(row.backPID, rows[0].backPID);
        assert(row.childPID !== row.backPID);
        for (const key of ["childBytes", "peerBytes"]) {
          assert(
            Number.isSafeInteger(row[key]) && row[key] > 0 &&
              row[key] <= rows[0][key] + smokeLimits.childGrowthBytes,
          );
        }
      }
      if (row.phase === "step") {
        assert(row.childPID !== rows[index - 1].childPID);
        const timing = row.overlap;
        assert(
          timing && Number.isFinite(timing.updateMs) && timing.updateMs >= 0,
        );
        assert(
          Number.isFinite(timing.nextTurnMs) && timing.nextTurnMs >= 0 &&
            timing.nextTurnMs <= smokeLimits.tabSwitchMs,
        );
        assert(
          Number.isFinite(timing.peerHealthMs) && timing.peerHealthMs >= 0 &&
            timing.peerHealthMs <= smokeLimits.healthMs,
        );
      } else {
        assertEquals(row.overlap, null);
      }
    }
    if (mode === "unhosted") {
      for (const key of ["childPID", "backPID", "findbar", "back"]) {
        assertEquals(row[key], null);
      }
    }
    assert(
      Number.isSafeInteger(row.parentMemoryBytes) && row.parentMemoryBytes > 0,
    );
    return row.parentMemoryBytes as number;
  });
  const workloadDeltaBytes = bytes[steps] - bytes[0];
  if (naturalIdle) {
    return {
      workloadDeltaBytes,
      stopDeltaBytes: bytes[steps + 1] - bytes[steps],
      finalDeltaBytes: bytes[steps + 1] - bytes[0],
    };
  }
  return {
    workloadDeltaBytes,
    liveCollectionDeltaBytes: bytes[steps + 1] - bytes[steps],
    stopDeltaBytes: bytes[steps + 2] - bytes[steps + 1],
    finalCollectionDeltaBytes: bytes[steps + 3] - bytes[steps + 2],
    finalDeltaBytes: bytes[steps + 3] - bytes[0],
  };
}

const ownedParent = String.raw`
  const {utils:Cu, interfaces:Ci} = Components;
  const root = "resource://noraneko/modules/";
  const prefs = Services.prefs;
  check(Services.appinfo.processID === pid && Services.dirsvc.get("ProfD",Ci.nsIFile).path === profile &&
    prefs.getStringPref("nora.startup.mode","") === "test" && !prefs.getBoolPref("nora.dev.allow_http_loader") &&
    !prefs.getBoolPref("dom.ipc.processPrelaunch.enabled") &&
    Cu.isESModuleLoaded(root + "BrowserGlue.sys.mjs") &&
    ChromeUtils.importESModule(root + "NoranekoConstants.sys.mjs").NoranekoConstants.buildID2 === buildID2,
    "owned test PID, profile and packaged Core");
`;

const memoryReporter = String.raw`
  // Inspect pending state for fresh-driver samples only. Do not
  // access records, request synchronization or retain closed windows.
  const startupReads = () => {
    const {RemoteSettings} = ChromeUtils.importESModule(
      "resource://services-settings/remote-settings.sys.mjs");
    const {BreachAlertsData} = ChromeUtils.importESModule(
      "moz-src:///toolkit/components/passwordmgr/BreachAlertsData.sys.mjs");
    return [RemoteSettings(BreachAlertsData.REMOTE_SETTINGS_COLLECTION),
      RemoteSettings("third-party-cookie-blocking-exempt-urls")];
  };
  const pendingReads = () => {
    const [panel, exceptions] = startupReads();
    return {panelReadPending:!!panel._importingPromise, startupReadPending:!!exceptions._importingPromise};
  };
  const settled = () => Services.io.offline &&
    startupReads().every(client => !client._importingPromise);

  const manager = Components.classes["@mozilla.org/memory-reporter-manager;1"]
    .getService(Ci.nsIMemoryReporterManager);
  const metric = name => {
    try { const n = manager[name]; return Number.isSafeInteger(n) && n >= 0 ? n : null; }
    catch { return null; }
  };
`;

export const memoryExercise = String.raw`
const {mode, steps, pid, profile, buildID2, naturalIdle, reclaim, nonce, dialogs, settledOffline} = arguments[0];
const finish = arguments[arguments.length-1];
const samples = [];
const checks = [];
function check(ok, label) {
  if (!ok) throw new Error(label);
  checks.push(label);
}
const turn = () => new Promise(resolve => Services.tm.dispatchToMainThread(resolve));
async function until(test, label) {
  const end = ChromeUtils.now() + 8000;
  while (!await test()) {
    if (ChromeUtils.now() >= end) throw new Error("timeout " + label);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}
(async () => {
  ${ownedParent}
  ${memoryReporter}
  if (settledOffline) {
    Services.io.offline = true;
    await until(settled, "Gecko startup reads settled offline");
    check(settled(), "offline control ready before workload");
  }
  const load = name => ChromeUtils.importESModule(root + "feature-host/" + name + ".sys.mjs");
  const {featureRecovery} = ChromeUtils.importESModule(root + "BrowserGlue.sys.mjs");
  const status = id => featureRecovery.snapshot().find(row => row.id===id)?.status;
  const find = "findbar-placement", back = "back-button-visibility";
  const win = Services.wm.getMostRecentWindow("navigator:browser");
  const ready = w => w.gBrowserInit?.delayedStartupFinished && w.gBrowser;
  const hosted = mode!=="unhosted";
  const expectedStatus = hosted ? "active" : "disabled";
  await until(() => ready(win) && status(find)===expectedStatus && status(back)===expectedStatus, "configured startup");
  await win.SessionStore.promiseInitialized;
  await win.SessionStore.promiseAllWindowsRestored;
  const {M0FeatureHost, m0PayloadEvaluationsForTests} = load("FeatureHost");
  const host = hosted ? await M0FeatureHost.openFindbarPlacement() : null;
  const peer = hosted ? await M0FeatureHost.openBackButtonVisibility() : null;
  const {observeFindbarPlacement} = load("FindbarPlacement");
  const {observeBackButtonVisibility} = load("BackButtonVisibility");
  const policy = (observe, w) => {
    let value;
    observe(w, current => value = current)();
    return value;
  };
  const g = win.gBrowser;
  const original = g.selectedTab;
  const other = g.addTab("about:blank", {inBackground:true,
    triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()});
  const tabs = [...g.tabs];
  const firstID = host?.windowIdForTests(win);
  const initialRevision = host?.diagnostics.stateRevision;
  const generations = new win.Array();
  if (hosted) generations.push(new win.WeakRef(host.runningLifecycleForTests));
  const closed = new win.Array();
  const control = new win.WeakRef(win);
  const started = ChromeUtils.now();
  const liveRefs = refs => refs.filter(ref => {
    const obj = ref.deref();
    return obj && !Cu.isDeadWrapper(obj);
  }).length;

  const processes = regex => ChromeUtils.getAllDOMProcesses().filter(p => regex.test(p.remoteType));
  const findChildren = () => processes(/^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/);
  const backChildren = () => processes(/^webIsolated=https:\/\/fh-back-[a-f0-9-]{36}\.invalid$/);
  const actor = p => p.getExistingActor("NRWindowPolicyProcess");
  const peerPID = backChildren()[0]?.osPid;
  const initialPID = findChildren()[0]?.osPid;
  let updates = 0, selections = 0;
  function ledger(h, expected) {
    const life = h.windowLifecycleDiagnosticsForTests;
    const scope = h.runningScopeDiagnosticsForTests;
    check(life.tracked===expected && life.pendingStartup===0 && life.readyWaiters===0 &&
      life.admissionTasks===0 && life.pendingDetaches===0 && life.cleanupFailures===0 &&
      life.observers===(expected!==0) && h.windowIdsForTests.length===expected &&
      scope.resources===expected && scope.childScopes===expected &&
      !scope.pendingTasks && !scope.taskFailures, h.diagnostics.featureId+" settled with "+expected+" windows");
    return {...life,...scope};
  }
  async function sample(phase, overlap=null) {
    const stopped = phase==="stopped" || phase==="final";
    const n = stopped || !hosted ? 0 : 1;
    const info = await ChromeUtils.requestProcInfo();
    const children = findChildren(), peers = backChildren();
    check(info.pid===pid && children.length===n && peers.length===n &&
      Array.from(Services.wm.getEnumerator("navigator:browser")).length===1,
      phase+" process and browser window counts");
    if (!hosted) {
      check(m0PayloadEvaluationsForTests()===0 &&
        featureRecovery.snapshot().every(row=>row.status==="disabled") &&
        policy(observeFindbarPlacement,win)===null && policy(observeBackButtonVisibility,win)===null,
        phase+" unhosted control has no evaluation or publication");
    } else if (!stopped) {
      const child = children[0], peerChild = peers[0];
      const expected = updates % 2 ? "v2" : "v1";
      const row = info.children.find(r => r.pid===child.osPid);
      check(child.canSend && row?.childID===child.childID && row.type==="webIsolated" &&
        !row.windows.length && "webIsolated="+row.origin===child.remoteType &&
        peerChild.osPid===peerPID && child.osPid!==peerPID && child.osPid!==pid &&
        (updates || child.osPid===initialPID) &&
        await actor(child).sendQuery("Health")===expected &&
        await actor(peerChild).sendQuery("Health")==="v1", phase+" pinned child and unchanged Back peer");
      check(host.evaluationCountForTests===1+updates && peer.evaluationCountForTests===1 &&
        host.windowIdForTests(win)===firstID && firstID && host.diagnostics.selectedVersion===expected &&
        (updates || host.diagnostics.stateRevision===initialRevision) &&
        status(find)==="active" && status(back)==="active" &&
        policy(observeFindbarPlacement,win)===(expected==="v1" ? "top" : "browser-default") &&
        policy(observeBackButtonVisibility,win)==="user-setting", phase+" original window and exact generations");
    }
    const childBytes = proc => {
      if (!proc) return null;
      const row = info.children.find(r=>r.pid===proc.osPid && r.childID===proc.childID);
      check(row?.type==="webIsolated" && !row.windows.length && "webIsolated="+row.origin===proc.remoteType &&
        Number.isSafeInteger(row.memory) && row.memory>0, "memory from this exact policy process");
      return row.memory;
    };
    if (settledOffline) check(settled(), phase+" offline and settled");
    samples.push({phase, updates, windowsOpened:closed.length, selections,
      ...(dialogs && {dialogsOpened,dialogsCancelled}),
      ...(mode==="combined" && {childBytes:childBytes(children[0]),peerBytes:childBytes(peers[0]),overlap}),
      elapsedMs:ChromeUtils.now()-started, parentMemoryBytes:info.memory,
      heapAllocatedBytes:metric("heapAllocated"), jsHeapBytes:metric("JSMainRuntimeGCHeap"),
      systemRealms:metric("JSMainRuntimeRealmsSystem"), ghostWindows:metric("ghostWindows"),
      closedSessionWindows:win.SessionStore.getClosedWindowCount(),
      weakWindowControl:control.deref()===win,
      weakLifecycleControl:stopped || !hosted ? null : generations.at(-1).deref()===host.runningLifecycleForTests,
      reachableLifecycles:liveRefs(generations), reachableClosedWindows:liveRefs(closed),
      childPID:children[0]?.osPid ?? null, backPID:peers[0]?.osPid ?? null,
      findbar:hosted ? ledger(host,n) : null, back:hosted ? ledger(peer,n) : null});
  }
  const identity = proc => ({proc,osPid:proc.osPid,childID:proc.childID,oldActor:actor(proc)});
  async function exited({proc,osPid,childID,oldActor}) {
    await until(async () => !proc.canSend &&
      !(await ChromeUtils.requestProcInfo()).children.some(p=>p.pid===osPid || p.childID===childID),
      "old process exit");
    let refused = false;
    try { await oldActor.sendQuery("Health"); } catch { refused = true; }
    check(refused,"retired actor rejects requests");
  }
  async function replace() {
    const previous = identity(findChildren()[0]);
    const revision = host.diagnostics.stateRevision;
    const version = updates % 2 ? "v1" : "v2";
    const start = ChromeUtils.now();
    const result = await host.update("memory-"+revision, revision, version);
    check(result.status==="succeeded" && host.diagnostics.stateRevision>revision &&
      host.runningLifecycleForTests!==generations.at(-1).deref(), "replacement "+(updates+1)+
        " committed, outcome="+result.status+", durationMs="+Math.round(ChromeUtils.now()-start)+
        ", lastFailure="+(host.lastActivationFailureForTests ?? "unknown"));
    await exited(previous);
    generations.push(new win.WeakRef(host.runningLifecycleForTests));
    updates++;
    return ChromeUtils.now()-start;
  }
  async function switchTabs() {
    const start = ChromeUtils.now();
    g.selectedTab = other;
    await turn();
    const delay = ChromeUtils.now()-start;
    check(g.selectedTab===other && tabs.length===g.tabs.length &&
      tabs.every((tab,index)=>g.tabs[index]===tab && !tab.hidden), "switch with original tabs intact");
    g.selectedTab = original;
    check(g.selectedTab===original, "original selection restored");
    selections++;
    return delay;
  }
  async function peerHealth() {
    const child = backChildren()[0];
    const start = ChromeUtils.now();
    const reply = await actor(child).sendQuery("Health");
    const elapsed = ChromeUtils.now()-start;
    check(reply==="v1" && child.canSend && child.osPid===peerPID && child===backChildren()[0],
      "unchanged peer responds alongside replacement");
    return elapsed;
  }
  let dialogsOpened=0, dialogsCancelled=0;
  async function exerciseDialog(second) {
    const element=id=>second.document.getElementById(id);
    await until(()=>element("panel-sidebar-add")?.isConnected &&
      element("modal-parent-container")?.isConnected, "sidebar command and dialog owner ready");
    check(!element("modal-child-browser"), "no preloaded dialog document");
    const visible=()=>element("modal-parent-container").getAttribute("data-visible")==="true";
    const form=()=>element("modal-child-browser")?.contentDocument?.getElementById("dynamic-form");
    const cancel=()=>form()?.querySelector('button[type="submit"] + button[type="button"]');
    for (let i=0;i<2;i++) {
      element("panel-sidebar-add").dispatchEvent(new second.Event("command",{bubbles:true}));
      await until(()=>visible() && form()?.querySelector("h1")?.textContent.trim() && cancel(),
        "actual packaged sidebar dialog rendered");
      const child=element("modal-child-browser").browsingContext.currentWindowGlobal;
      check(child.isInProcess && child.documentURI.spec==="chrome://noraneko-modal-child/content/index.html" &&
        child.getExistingActor("NRChromeModal"), "local UI document for this control");
      dialogsOpened++;
      // Alternate cancellation before close and closing the window with
      // the second form still visible. Never submit a change to the profile.
      if (i===1 && closed.length%2===1) break;
      cancel().click();
      await until(()=>!visible() && !cancel(), "child cancelled and parent removed form");
      dialogsCancelled++;
    }
  }
  async function openAndClose() {
    const second = win.OpenBrowserWindow();
    let overlap = null;
    try {
      if (hosted) {
        await until(() => ready(second) && host.windowIdForTests(second) && peer.windowIdForTests(second) &&
          !host.windowLifecycleDiagnosticsForTests.admissionTasks &&
          !peer.windowLifecycleDiagnosticsForTests.admissionTasks, "second window admission");
        ledger(host,2);
        ledger(peer,2);
        check(policy(observeFindbarPlacement,second)===(updates%2?"browser-default":"top") &&
          policy(observeBackButtonVisibility,second)==="user-setting","both policies in second window");
        if (mode==="combined") {
          const id=host.windowIdForTests(second), peerID=peer.windowIdForTests(second);
          // Start all three operations before yielding to the main thread.
          const [updateMs,nextTurnMs,peerHealthMs] = await Promise.all([
            replace(), switchTabs(), peerHealth(),
          ]);
          overlap={updateMs,nextTurnMs,peerHealthMs};
          ledger(host,2);
          ledger(peer,2);
          check(host.windowIdForTests(second)===id && peer.windowIdForTests(second)===peerID &&
            [win, second].every(w=>policy(observeFindbarPlacement,w)===(updates%2?"browser-default":"top") &&
              policy(observeBackButtonVisibility,w)==="user-setting"), "same two windows after publication");
        }
      } else {
        await until(() => ready(second),"second window ready");
        check(policy(observeFindbarPlacement,second)===null &&
          policy(observeBackButtonVisibility,second)===null,"unhosted second window");
      }
      if (dialogs) await exerciseDialog(second);
      closed.push(new win.WeakRef(second));
    } finally {
      second.close();
    }
    await until(() => second.closed && (!hosted || (!host.windowIdForTests(second) && !peer.windowIdForTests(second) &&
      !host.windowLifecycleDiagnosticsForTests.pendingDetaches &&
      !peer.windowLifecycleDiagnosticsForTests.pendingDetaches)),"window closed and hosts detached");
    return overlap;
  }
  async function collect() {
    // Cross an event-loop boundary before collecting: deref keeps its target
    // alive for the current job. A WeakRef observes only the reachable wrapper.
    await turn();
    Cu.forceGC();
    Cu.forceCC();
    Cu.forceGC();
    await turn();
  }
  async function stop() {
    for (const [id,h,proc] of [[find,host,findChildren()[0]],[back,peer,backChildren()[0]]]) {
      const previous = identity(proc);
      await featureRecovery.disable(id);
      await exited(previous);
      const report = await h.shutdown();
      check(!report.errors.length && !report.timedOut && !report.pendingTasks &&
        !report.pendingResources && !h.runningLifecycleForTests, id+" clean shutdown");
    }
    check(policy(observeFindbarPlacement,win)===null && policy(observeBackButtonVisibility,win)===null,
      "no policy after shutdown");
  }
  await sample("baseline");
  for (let i=0; i<steps; i++) {
    if (mode==="updates") await replace();
    const overlap = mode==="updates" ? null : await openAndClose();
    if (mode!=="combined") await switchTabs();
    await sample("step", overlap);
  }
  if (!naturalIdle) {
    await collect();
    await sample("collected");
  }
  if (hosted) await stop();
  await sample("stopped");
  if (!naturalIdle) {
    await collect();
    await sample("final");
  }
  // Only the surviving synthetic QA window holds the weak targets. Its own
  // array and WeakRef constructors keep the Marionette sandbox out of the
  // measured object graph between commands. No process or host is retained.
  if (naturalIdle || reclaim) {
    const key=Symbol.for("floorp-memory-qa-"+nonce);
    check(!Object.hasOwn(win,key),"unused weak sample key");
    Object.defineProperty(win,key,{
      configurable:true,
      value:new win.Array(control,closed,generations),
    });
  }
})().then(()=>finish({checks,samples}),error=>finish({checks,samples,error:String(error)}));
`;

// Measure elapsed time from this second command, once the workload has
// returned. Only the explicit reclamation run applies pressure.
export const memoryReclaim = String.raw`
const {pid, profile, buildID2, finalParentMemoryBytes, observeIdle, naturalIdle, freshDriver, mode, steps, nonce, settledOffline} = arguments[0];
const finish = arguments[arguments.length-1];
const samples = [];
function check(ok, label) {
  if (!ok) throw new Error(label);
}
(async () => {
  ${ownedParent}
  ${memoryReporter}
  const started = ChromeUtils.now();
  const first=Services.wm.getEnumerator("navigator:browser");
  const owner=Array.from(first)[0];
  const key=Symbol.for("floorp-memory-qa-"+nonce);
  const batch=owner?.[key];
  check(Array.isArray(batch) && Object.hasOwn(owner,key) && delete owner[key], "weak sample handoff");
  const [baseline,closed,generations]=batch;
  check(baseline.deref()===owner && closed.length===(mode==="updates"?0:steps) &&
    generations.length===(mode==="unhosted"?0:mode==="windows"?1:steps+1), "complete weak sample for this window");
  const reachable=refs=>refs.filter(ref=>{
    const target=ref.deref();
    return target && !Cu.isDeadWrapper(target);
  }).length;
  let last = started;
  function elapsed() {
    const now = ChromeUtils.now();
    check(Number.isFinite(now) && now>=last, "monotonic parent clock");
    last = now;
    return now-started;
  }
  const idle = () => new Promise(resolve=>Services.tm.idleDispatchToMainThread({run:()=>resolve()}));
  const recovery = observeIdle
    ? ChromeUtils.importESModule(root + "BrowserGlue.sys.mjs").featureRecovery : null;
  let control;
  function ownership(win) {
    // Do not keep hosts or closed windows alive across commands. Observe
    // the counters, weak references and the surviving browser window.
    control ??= new WeakRef(win);
    const weakWindowControl = control.deref()===win && !Cu.isDeadWrapper(win);
    check(weakWindowControl, "same browser window");
    const statuses = recovery.snapshot();
    const details = recovery.localDetails();
    function owner(id) {
      const row = details.find(row=>row.id===id);
      const status = statuses.find(row=>row.id===id)?.status;
      if (mode==="unhosted") {
        check(status==="disabled" && !row, id+" unhosted control");
        return null;
      }
      check(status==="stopped" && row?.resources===0 && row.childScopes===0 &&
        row.pendingTasks===0, id+" still stopped with no owned work");
      const {resources,childScopes,pendingTasks} = row;
      return {resources,childScopes,pendingTasks};
    }
    return {weakWindowControl, closedSessionWindows:win.SessionStore.getClosedWindowCount(),
      findbar:owner("findbar-placement"), back:owner("back-button-visibility")};
  }
  let previous = finalParentMemoryBytes;
  async function sample(phase) {
    const info = await ChromeUtils.requestProcInfo();
    const windows = Array.from(Services.wm.getEnumerator("navigator:browser"));
    check(info.pid===pid && windows.length===1 &&
      !ChromeUtils.getAllDOMProcesses().some(p=>p.remoteType?.startsWith("webIsolated=https://fh-")) &&
      !info.children.some(c=>c.type==="webIsolated" && c.origin?.startsWith("https://fh-")),
      phase+" same parent, one browser window and no policy children");
    check(Number.isSafeInteger(info.memory) && info.memory>0 &&
      Number.isSafeInteger(previous) && previous>0,phase+" parent memory");
    check(baseline.deref()===windows[0], "same surviving control window");
    if (settledOffline) check(settled(), phase+" offline and settled");
    samples.push({phase, elapsedMs:elapsed(), parentMemoryBytes:info.memory,
      reachableClosedWindows:reachable(closed), reachableLifecycles:reachable(generations),
      ...(freshDriver && pendingReads()),
      ...(observeIdle && ownership(windows[0])),
      parentDeltaBytes:info.memory-previous, residentBytes:metric("resident"),
      residentUniqueBytes:metric("residentUnique"), heapAllocatedBytes:metric("heapAllocated"),
      heapOverheadFractionRaw:metric("heapOverheadFraction"), jsHeapBytes:metric("JSMainRuntimeGCHeap"),
      systemRealms:metric("JSMainRuntimeRealmsSystem"), ghostWindows:metric("ghostWindows")});
    previous = info.memory;
  }
  await sample("returned");
  await idle();
  await sample("idle");
  if (observeIdle) {
    for (const target of ${JSON.stringify(idleTimesMs)}) {
      // Use absolute offsets and recheck the parent clock on early wakes.
      let remaining;
      while ((remaining = target-elapsed())>0) {
        await new Promise(resolve=>setTimeout(resolve, Math.ceil(remaining)));
      }
      await idle();
      await sample("idle-"+target/1000+"s");
    }
  }
  if (!naturalIdle) {
    await new Promise(resolve=>manager.minimizeMemoryUsage({run:()=>resolve()}));
    await sample("minimized");
    if (freshDriver) {
      // The last deref() can itself keep a target alive for this job.
      // Preserve the immediate reading before a separate GC/CC turn.
      await idle();
      Cu.forceGC();
      Cu.forceCC();
      Cu.forceGC();
      await idle();
      await sample("confirmed");
      const final=samples.at(-1);
      check(final.reachableClosedWindows===0 && final.reachableLifecycles===0,
        "closed windows and retired hosts released after fresh driver and explicit collection");
      // The earlier minimization can precede release of the last chrome
      // globals. Record allocator behavior after release separately. Never
      // retry or replace the confirmed weak-target check with this sample.
      await idle();
      await new Promise(resolve=>manager.minimizeMemoryUsage({run:()=>resolve()}));
      await sample("after-release");
      const released=samples.at(-1);
      check(released.reachableClosedWindows===0 && released.reachableLifecycles===0,
        "no retired owners after post-release minimization");
    }
  }
})().then(()=>finish({samples}),error=>finish({samples,error:String(error)}));
`;

async function run() {
  assertProcessRecoveryPlatform(Deno.build.os);
  const plans = findbarMemoryPlan(Deno.args);
  const nonce = crypto.randomUUID();
  const dir = join(PROJECT_ROOT, "_dist", "feature-findbar-memory-" + nonce);
  const path = join(dir, "trace.json");
  const port = reservePort();
  let server = reservePort();
  while (server === port) server = reservePort();
  const trace = await buildTrace(nonce, port, server);
  const buildID2 =
    (await Deno.readTextFile(join(PROJECT_ROOT, "_dist", "buildid2"))).trim();
  assert(buildID2);
  await Deno.mkdir(dir, { mode: 0o700 });
  console.log(path);
  const failures: unknown[] = [];
  try {
    for (const [i, plan] of plans.entries()) {
      const profile = join(dir, "profile-" + plan.mode);
      await writePrivateProfile(profile, port, server);
      const file = join(profile, "user.js");
      const prefs = (await Deno.readTextFile(file)).split("\n")
        .filter((line) =>
          !line.startsWith('user_pref("security.') &&
          !line.startsWith('user_pref("nora.startup.mode"')
        );
      await Deno.writeTextFile(
        file,
        prefs.join("\n") + `
user_pref("nora.dev.findbar_placement_feature",${plan.mode !== "unhosted"});
user_pref("nora.dev.findbar_placement_process",true);
user_pref("nora.dev.back_button_visibility_feature",${
          plan.mode !== "unhosted"
        });
user_pref("nora.dev.back_button_visibility_process",true);
user_pref("dom.ipc.processPrelaunch.enabled",false);
user_pref("browser.tabs.warnOnClose",false);
`,
      );
      const launch = await launchFeatureBrowser(
        trace,
        profile,
        port,
        i + 1,
        dir,
        trace.runtimeExpectedBuildId,
      );
      try {
        const pid = launch.root.pid;
        const timeout = 45000 + plan.steps * 10000;
        await launch.client.send("WebDriver:SetTimeouts", { script: timeout });
        const { value } = await launch.client.sendWithTimeout(
          "WebDriver:ExecuteAsyncScript",
          {
            script: memoryExercise,
            args: [{ ...plan, pid, profile, buildID2, nonce }],
          },
          timeout + 5000,
        );
        const scenario: Record<string, unknown> = {
          ...plan,
          pid,
          buildID2,
          environment: Deno.build.target,
          diagnosticOnly: true,
          hardwareVerified: false,
          ...value,
        };
        trace.scenarios.push(scenario);
        assert(!value.error, plan.mode + " " + value.error);
        scenario.memory = memoryComparison(plan, value.samples);
        if (plan.reclaim || plan.naturalIdle) {
          if (plan.freshDriver) {
            // Firefox's WebDriver WindowManager keeps a context-to-window
            // map for a session. Drop that observer only in the control.
            // Reuse the same QA connection, process and first window. The
            // second command verifies the original weak samples before GC.
            const begin = performance.now();
            await launch.client.sendWithTimeout(
              "WebDriver:DeleteSession",
              {},
              5_000,
            );
            const session = await launch.client.sendWithTimeout(
              "WebDriver:NewSession",
              {},
              30_000,
            );
            assert(
              typeof session?.sessionId === "string" &&
                session.sessionId.length > 0 &&
                session.capabilities &&
                typeof session.capabilities === "object" &&
                !Array.isArray(session.capabilities),
              "replacement WebDriver session for this control",
            );
            await launch.client.setContext("chrome");
            scenario.driverRestartMs = performance.now() - begin;
          }
          const observeIdle = !!(plan.observeIdle || plan.naturalIdle);
          const targets = observeIdle ? idleTimesMs : [];
          const script = 120_000 + (targets.at(-1) ?? 0);
          await launch.client.send("WebDriver:SetTimeouts", { script });
          const { value: result } = await launch.client.sendWithTimeout(
            "WebDriver:ExecuteAsyncScript",
            {
              script: memoryReclaim,
              args: [{
                pid,
                profile,
                buildID2,
                mode: plan.mode,
                steps: plan.steps,
                nonce,
                observeIdle,
                naturalIdle: plan.naturalIdle === true,
                freshDriver: plan.freshDriver === true,
                settledOffline: plan.settledOffline === true,
                finalParentMemoryBytes: value.samples.at(-1).parentMemoryBytes,
              }],
            },
            script + 5000,
          );
          scenario.reclaimSamples = result.samples;
          assert(!result.error, plan.mode + " " + result.error);
          assertEquals(
            result.samples.map((row: { phase: string }) => row.phase),
            [
              "returned",
              "idle",
              ...targets.map((ms) => "idle-" + ms / 1000 + "s"),
              ...(plan.naturalIdle ? [] : ["minimized"]),
              ...(plan.freshDriver && !plan.naturalIdle
                ? ["confirmed", "after-release"]
                : []),
            ],
          );
          scenario.postRunMemory = postRunMemory(
            value.samples[0].parentMemoryBytes,
            result.samples.at(-1),
          );
          if (observeIdle) {
            scenario.idleObservation = {
              clock: "ChromeUtils.now",
              origin: plan.naturalIdle
                ? "post-workload Marionette command without forced GC/CC"
                : "post-workload Marionette command after final GC/CC",
              parentMemory: "ChromeUtils.requestProcInfo().memory",
              targetsMs: targets,
            };
            let last = 0;
            for (const [i, row] of result.samples.entries()) {
              const time = row.elapsedMs;
              assert(
                Number.isFinite(time) && time >= last &&
                  time >= (targets[i - 2] ?? 0),
              );
              last = time;
            }
          }
        }
        await launch.client.executeScript(
          "Services.tm.dispatchToMainThread(() => Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit)); return true;",
        );
        launch.client.abort();
        assert(
          await settleWithin(launch.child.status, 30000),
          "orderly shutdown deadline",
        );
        assert((await launch.child.status).success, "orderly shutdown");
        trace.assertions.push({
          id: "workload completed and lifecycle cleaned",
          detail: plan.mode,
          passed: true,
        });
        console.log(plan.mode, scenario.memory, scenario.postRunMemory ?? "");
      } catch (error) {
        // Preserve a failed run and still collect the independent controls.
        // A failed process teardown below remains fatal.
        failures.push(error);
        trace.assertions.push({
          id: "workload completed and lifecycle cleaned",
          detail: plan.mode + " " + String(error),
          passed: false,
        });
        console.error(plan.mode, error);
      } finally {
        await killBrowser(launch);
      }
      await recordTrace(path, trace);
    }
    if (failures.length) {
      throw new AggregateError(failures, "Memory comparison incomplete");
    }
  } catch (error) {
    trace.failure = String(error);
    throw error;
  } finally {
    await recordTrace(path, trace);
  }
}
if (import.meta.main) await run();
