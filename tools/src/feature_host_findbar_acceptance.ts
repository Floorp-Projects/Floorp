// SPDX-License-Identifier: MPL-2.0

// Linux, test assembly only. No Vite server or external Feature runtime.
// deno run -A tools/src/feature_host_findbar_acceptance.ts [--cycles=2..32]
// Cycles count synthetic update/rollback pairs. Default 2. Every second
// cycle also releases an old window reply after replacement.
// --isolate-back --synthetic-input exercises the same event paths with
// Gecko widget events on a test display. It cannot produce manual evidence.
// Add --hold-start for input while the replied candidate is still unpublished.
// External desktop only: add --isolate-back --manual-input. Use a physical
// mouse for the eight prompted selections. Add --manual-wheel for eight
// further physical wheel prompts on the same blank tab. No other input.
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { settleWithin } from "./async_utils.ts";
import { PROJECT_ROOT } from "./defines.ts";
import {
  manualInputEvidence,
  manualScenario,
  operatorBudgetMs,
  requireManualOperator,
  smokeLimits,
  syntheticInputEvidence,
  syntheticScenario,
} from "./feature_host_manual_input.ts";
import {
  assertProcessRecoveryPlatform,
  buildTrace,
  killBrowser,
  recordTrace,
  reservePort,
  writePrivateProfile,
} from "./hotfix_process_recovery.ts";
import { launchFeatureBrowser } from "./feature_host_qa_environment.ts";

export function findbarPlan(args: readonly string[]) {
  if (args.includes("--hold-start")) {
    assert(
      args.includes("--synthetic-input"),
      "--hold-start requires --synthetic-input",
    );
  }
  if (args.includes("--synthetic-input")) {
    assert(
      args.includes("--isolate-back") && !args.includes("--manual-input") &&
        !args.includes("--manual-wheel"),
      "Synthetic input requires --isolate-back without manual options",
    );
  }
  const wheel = args.filter((arg) => arg.startsWith("--manual-wheel"));
  assert(
    !wheel.length || (wheel.length === 1 && wheel[0] === "--manual-wheel" &&
      args.includes("--manual-input") && args.includes("--isolate-back")),
    "--manual-wheel requires --manual-input and --isolate-back",
  );
  const options = args.filter((arg) => arg.startsWith("--cycles"));
  const count = options.length
    ? Number(options[0].slice("--cycles=".length))
    : 2;
  assert(
    options.length <= 1 &&
      (!options.length || options[0] === "--cycles=" + count) &&
      Number.isInteger(count) && count >= 2 && count <= 32,
    "Expected at most one --cycles=N, with an integer from 2 through 32",
  );
  // A typo in a manual flag must not silently select a synthetic run.
  const allowed = [
    "--isolate-back",
    "--prelaunch",
    "--manual-input",
    "--synthetic-input",
    "--hold-start",
    "--manual-wheel",
    ...options,
  ];
  assert(
    new Set(args).size === args.length &&
      args.every((arg) => allowed.includes(arg)),
    "Unknown or duplicate Findbar trial argument",
  );
  return {
    cycles: Array.from({ length: count }, (_, i) => ({
      suffix: i === 0 ? "" : i === 1 ? " repeat" : " " + (i + 1),
      lateReply: i % 2 === 1,
    })),
    // Only the exercise command grows. Keep all per-operation deadlines.
    extraTimeMs: (count - 2) * 15_000,
  };
}

function distribution(values: number[]) {
  assert(values.length && values.every((n) => Number.isFinite(n) && n >= 0));
  const sorted = values.toSorted((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.ceil(sorted.length * p) - 1];
  return {
    first: values[0],
    last: values.at(-1),
    p50: percentile(0.5),
    p95: percentile(0.95),
    max: sorted[sorted.length - 1],
  };
}

// Trial limits for the pinned Findbar protocol. Sizes are measured by
// re-cloning the values in Gecko. They exclude IPC framing and handles.
export function findbarIPCEvidence(
  plan: ReturnType<typeof findbarPlan>,
  rows: unknown,
) {
  return lifecycleIPC(
    rows,
    plan.cycles.length,
    plan.cycles.filter((cycle) => cycle.lateReply).length,
  );
}

// Each input series adds two update/rollback pairs. It opens a second
// window after each pair but never withholds a window attachment.
export function inputIPCEvidence(rows: unknown, wheel: boolean) {
  return lifecycleIPC(rows, wheel ? 4 : 2, 0);
}

function lifecycleIPC(rows: unknown, n: number, late: number) {
  const limits = { Start: 2000, Attach: 2000, Stop: 300, Health: 1500 };
  assert(Array.isArray(rows) && rows.length <= 1024);
  for (const row of rows) {
    assertEquals(Object.keys(row).sort(), [
      "ms",
      "op",
      "requestBytes",
      "responseBytes",
    ]);
    assert(typeof row.op === "string" && Object.hasOwn(limits, row.op));
    assert(
      Number.isFinite(row.ms) && row.ms >= 0 &&
        (row.op === "Health"
          ? row.ms < limits.Health
          : row.ms <= limits[row.op as keyof typeof limits]),
    );
    for (const size of [row.requestBytes, row.responseBytes]) {
      assert(Number.isSafeInteger(size) && size >= 0 && size <= 4096);
    }
    assert(row.responseBytes > 0);
    assertEquals(
      row.requestBytes > 0,
      row.op === "Start" || row.op === "Attach",
    );
  }
  const summarize = (op: keyof typeof limits, expected?: number) => {
    const group = rows.filter((r) => r.op === op);
    if (expected !== undefined) assertEquals(group.length, expected, op);
    if (!group.length) return null;
    return {
      count: group.length,
      requestBytes: group.reduce((sum, r) => sum + r.requestBytes, 0),
      responseBytes: group.reduce((sum, r) => sum + r.responseBytes, 0),
      roundTripMs: distribution(group.map((r) => r.ms)),
    };
  };
  return {
    provenance:
      "Gecko structured clone payload sizes and sendQuery reply times, excluding QA probes",
    Start: summarize("Start", 2 * n),
    Stop: summarize("Stop", 2 * n),
    // The primary window attaches twice, plus a second after rollback.
    // Each delayed cycle also holds an old Attach and reattaches that window.
    Attach: summarize("Attach", 3 * n + 2 * late),
    Health: summarize("Health"),
  };
}

// The query returned before the input. The accepted generation must be
// that exact child, not an automatic retry with the same version.
export function heldInputEvidence(
  plan: ReturnType<typeof findbarPlan>,
  children: unknown,
  rows: unknown,
) {
  const start = 2 + 2 * plan.cycles.length;
  assert(Array.isArray(children) && children.length === start + 8);
  assert(Array.isArray(rows) && rows.length === 8);
  return rows.map((row, i) => {
    const child = children[start + i];
    const input = i < 4 ? "click" : "wheel";
    const phase = i % 2 ? "rollback" : "update";
    const label = input === "click" ? "synthetic" : "synthetic wheel";
    assertEquals(Object.keys(row).sort(), [
      "childID",
      "heldMs",
      "input",
      "phase",
      "pid",
    ]);
    assert(row.input === input && row.phase === phase);
    assert(
      child.step === label + " " + phase + " " + (i % 4 < 2 ? 1 : 2) &&
        child.version === (phase === "update" ? "v2" : "v1"),
    );
    for (const field of ["pid", "childID"]) {
      assert(
        Number.isSafeInteger(row[field]) && row[field] > 0 &&
          child[field] === row[field],
      );
    }
    assert(
      Number.isFinite(row.heldMs) && row.heldMs >= 0 && row.heldMs <= 2000,
    );
    return {
      input,
      phase,
      pid: row.pid,
      childID: row.childID,
      heldMs: row.heldMs,
    };
  });
}

export function findbarCycleEvidence(
  plan: ReturnType<typeof findbarPlan>,
  children: unknown,
  durations: unknown,
  input: boolean | "synthetic",
  wheel = false,
) {
  const steps = [
    "startup",
    "enable",
    ...plan.cycles.flatMap((
      { suffix },
    ) => ["update" + suffix, "rollback" + suffix]),
  ];
  // Each series of eight input samples has four separate generations.
  assert(!wheel || input);
  assert(input !== "synthetic" || wheel);
  const extra = (label: string) =>
    [1, 2].flatMap((i) => [
      label + " update " + i,
      label + " rollback " + i,
    ]);
  const expected = [
    ...steps,
    ...(input ? extra(input === "synthetic" ? "synthetic" : "manual") : []),
    ...(wheel
      ? extra(input === "synthetic" ? "synthetic wheel" : "wheel")
      : []),
  ];
  assert(Array.isArray(children) && children.length === expected.length);
  assert(Array.isArray(durations) && durations.length === plan.cycles.length);
  const rows = children.slice(0, steps.length);
  for (const [i, row] of children.entries()) {
    assertEquals(row.step, expected[i]);
    assert(Number.isSafeInteger(row.memoryBytes) && row.memoryBytes > 0);
    assert(
      Number.isSafeInteger(row.parentMemoryBytes) && row.parentMemoryBytes > 0,
    );
    assert(
      row.memoryBytes <= rows[0].memoryBytes + smokeLimits.childGrowthBytes,
    );
    assert(
      Number.isFinite(row.tabSwitchMs) && row.tabSwitchMs >= 0 &&
        row.tabSwitchMs <= smokeLimits.tabSwitchMs &&
        Number.isFinite(row.healthMs) && row.healthMs >= 0 &&
        row.healthMs <= smokeLimits.healthMs,
    );
  }
  return {
    provenance: "programmatic tab selection to next main-thread turn",
    hardwareVerified: false,
    cycles: plan.cycles.length,
    generations: rows.length,
    cycleMs: distribution(durations),
    healthMs: distribution(rows.map((r) => r.healthMs)),
    tabSwitchMs: distribution(rows.map((r) => r.tabSwitchMs)),
    // Snapshots from Gecko, including the same parent across replacements.
    parentMemoryBytes: distribution(rows.map((r) => r.parentMemoryBytes)),
    childMemoryBytes: distribution(rows.map((r) => r.memoryBytes)),
  };
}

const observe = (interactive: boolean | "synthetic") =>
  String.raw`
const { pid, profile, nonce, buildID2, boot, prelaunch, isolateBack, manualInput, manualWheel, syntheticInput, holdStart, cycles } = arguments[0];
const finish = arguments[arguments.length - 1];
const checks = [];
const children = [];
const cycleMs = [];
const ipcRows = [], inputRows = [];
const counts = [];
const samples = [], heldStarts = [];
// Smoke limits for this synthetic Linux test only, never release thresholds.
const smokeLimits = ${JSON.stringify(smokeLimits)};
function check(ok, label) {
  if (!ok) throw new Error(label);
  checks.push(label);
}
async function until(test, label, deadline = Date.now() + 8000) {
  while (!await test()) {
    if (Date.now() >= deadline) throw new Error("timeout " + label);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}
async function rejected(operation) {
  try { await operation(); return false; } catch { return true; }
}
(async () => {
  const Ci = Components.interfaces;
  const dir = Services.dirsvc.get("ProfD", Ci.nsIFile);
  check(Services.appinfo.processID === pid && dir.path === profile,"owned PID and profile");
  const prefs = Services.prefs;
  check(prefs.getStringPref("nora.startup.mode","") === "test" &&
    !prefs.getBoolPref("nora.dev.allow_http_loader") &&
    prefs.getBoolPref("dom.ipc.processPrelaunch.enabled") === prelaunch &&
    prefs.getBoolPref("nora.dev.back_button_visibility_process")===isolateBack &&
    prefs.getBoolPref("nora.dev.findbar_placement_feature") &&
    prefs.getBoolPref("nora.dev.findbar_placement_process"), "test gates and dedicated process opt-in");
  const base = "resource://noraneko/modules/";
  const glue = base + "BrowserGlue.sys.mjs";
  check(Components.utils.isESModuleLoaded(glue) &&
    ChromeUtils.importESModule(base+"NoranekoConstants.sys.mjs").NoranekoConstants.buildID2 === buildID2,
    "current packaged Core preloaded");
  const { featureRecovery } = ChromeUtils.importESModule(glue);
  const status = id => featureRecovery.snapshot().find(row=>row.id===id)?.status;
  const find = "findbar-placement";
  const back = "back-button-visibility";
  const win = Services.wm.getMostRecentWindow("navigator:browser");
  await until(()=>win.gBrowserInit?.delayedStartupFinished && status(find) && status(find)!=="starting" &&
    status(back) && status(back)!=="starting", "automatic startup");
  const load = name => ChromeUtils.importESModule(base+"feature-host/"+name+".sys.mjs");
  const { M0FeatureHost, m0PayloadEvaluationsForTests } = load("FeatureHost");
  const restarted = boot==="restart";
  if (restarted) {
    check(status(find)==="quarantined" && status(back)==="disabled","both stop decisions survive restart");
  } else {
    check(status(find)==="active" && status(back)==="active","Findbar and Back auto-started");
  }
  const host = await M0FeatureHost.openFindbarPlacement();
  const { observeFindbarPlacement, FINDBAR_PLACEMENT_DEFINITION } = load("FindbarPlacement");
  const { observeBackButtonVisibility } = load("BackButtonVisibility");
  let placement, visibility;
  const release = observeFindbarPlacement(win, value=>placement=value);
  const releaseBack = observeBackButtonVisibility(win, value=>visibility=value);
  const subscriptions = [];
  const dedicated = () => ChromeUtils.getAllDOMProcesses().filter(p=>
    /^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/.test(p.remoteType));
  const backChildren = () => ChromeUtils.getAllDOMProcesses().filter(p=>
    /^webIsolated=https:\/\/fh-back-[a-f0-9-]{36}\.invalid$/.test(p.remoteType));
  const summary = async child => (await ChromeUtils.requestProcInfo()).children.find(p=>p.pid===child.pid);
  const reason = /^findbar-process-unavailable(:cleanup-failure)?$/;
  const marker = "pb-"+nonce;
  const clean = () => !JSON.stringify([host.diagnostics,featureRecovery.diagnostics()]).includes(marker);
  const store = win.SessionStore;
  await store.promiseInitialized;
  await store.promiseAllWindowsRestored;
  function resources(label, expected) {
    const {resources,childScopes,pendingTasks,taskFailures} = host.runningScopeDiagnosticsForTests;
    const {observers,tracked,pendingStartup,readyWaiters,admissionTasks,pendingDetaches,cleanupFailures} =
      host.windowLifecycleDiagnosticsForTests;
    const windows = host.windowIdsForTests.length;
    counts.push({label,windows,resources,childScopes,pendingTasks,admissionTasks,pendingDetaches,
      observers,tracked,pendingStartup,readyWaiters,cleanupFailures});
    check(resources===expected && windows===expected && childScopes===expected &&
      !pendingTasks && !taskFailures && !pendingDetaches && !admissionTasks && !cleanupFailures,
      label+" one scope and registration per attached window, no outstanding work");
    if (expected===0) {
      check(!observers && tracked===0 && pendingStartup===0 && readyWaiters===0 &&
        !host.windowIdForTests(win),label+" no retained window, watcher or startup wait");
    }
  }
  if (restarted) {
    try {
      check(reason.test(host.diagnostics.blockedReason) && !dedicated().length && !backChildren().length &&
        placement===null && visibility===null && m0PayloadEvaluationsForTests()===0,
        "no child, activation or registration after restart");
      resources("restart",0);
      check(clean() && !store.getBrowserState().includes(marker),"no private data in restored session or diagnostics");
      return {blockedReason:host.diagnostics.blockedReason};
    } finally { release(); releaseBack(); }
  }
  const g = win.gBrowser;
  const before = g.selectedTab;
  const other = g.addTab("about:blank",{inBackground:true,
    triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()});
  let probeSend;
  function probeHealth(actor) {
    return (probeSend ?? actor.sendQuery).call(actor,"Health");
  }
  async function measureQueries(actor, rows, run) {
    // QA only. Capture the actual actor reply before updateWithLateReply
    // holds it for delivery. Do not retain either argument or reply.
    const proto = Object.getPrototypeOf(actor);
    const original = Object.getOwnPropertyDescriptor(proto,"sendQuery");
    const send = actor.sendQuery;
    let pending = 0, failed = false;
    function bytes(value) {
      return value === undefined ? 0 : new win.StructuredCloneHolder("FeatureHost QA", null, value).dataSize;
    }
    function observe(op,...args) {
      if (this.name !== "NRWindowPolicyProcess" ||
          !/^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/.test(this.manager?.remoteType)) {
        return send.call(this,op,...args);
      }
      if (!["Start","Attach","Stop","Health"].includes(op) || rows.length + pending >= 1024) {
        failed = true;
        return send.call(this,op,...args);
      }
      let requestBytes;
      try { requestBytes = bytes(args[0]); }
      catch {
        failed = true;
        return send.call(this,op,...args);
      }
      const start = ChromeUtils.now();
      const result = send.call(this,op,...args);
      pending++;
      result.then(reply => {
        const ms = ChromeUtils.now()-start;
        pending--;
        try { rows.push({op,ms,requestBytes,responseBytes:bytes(reply)}); }
        catch { failed = true; }
      }, () => { pending--; failed = true; });
      return result;
    }
    Object.defineProperty(proto,"sendQuery",{configurable:true,writable:true,value:observe});
    probeSend = send;
    try {
      await run();
      await until(()=>!pending,"observed policy replies");
      check(!failed && rows.length>0,"bounded Findbar lifecycle queries settled");
    } finally {
      probeSend = undefined;
      if (original) Object.defineProperty(proto,"sendQuery",original);
      else delete proto.sendQuery;
    }
  }
  async function active(step,version) {
    const procs = dedicated();
    check(procs.length===1 && procs[0].canSend,step+" has exactly one live Findbar child");
    const proc = procs[0];
    const child = {step,pid:proc.osPid,childID:proc.childID,version};
    const info = await ChromeUtils.requestProcInfo();
    const row = info.children.find(p=>p.pid===child.pid);
    check(info.pid===pid && info.memory>0,step+" same parent with process memory sample");
    child.parentMemoryBytes = info.memory;
    check(child.pid>0 && child.pid!==pid && child.childID>0 && row?.childID===child.childID &&
      row.type==="webIsolated" && "webIsolated="+row.origin===proc.remoteType && row.windows.length===0 &&
      !children.some(c=>c.pid===child.pid || c.childID===child.childID),step+" isolated new process without tabs");
    children.push(child);
    const actor = proc.getExistingActor("NRWindowPolicyProcess");
    const state = host.diagnostics;
    const start = ChromeUtils.now();
    const health = await probeHealth(actor);
    child.healthMs = ChromeUtils.now()-start;
    child.memoryBytes = row.memory;
    check(health===version && status(find)==="active" &&
      state.selectedVersion===version && state.selectedHealth==="verified" &&
      state.selectedDigest===FINDBAR_PLACEMENT_DEFINITION.fixtures[version].digest &&
      placement===(version==="v1"?"top":"browser-default"), step+" child, journal and real registry agree");
    // Measure a programmatic tab selection through the next main-thread turn.
    // This is neither physical input latency nor a time-to-paint measurement.
    const selection = ChromeUtils.now();
    g.selectedTab = other;
    await new Promise(resolve=>Services.tm.dispatchToMainThread(resolve));
    child.tabSwitchMs = ChromeUtils.now()-selection;
    check(g.selectedTab===other && child.tabSwitchMs<=smokeLimits.tabSwitchMs &&
      child.healthMs<=smokeLimits.healthMs && child.memoryBytes>0 &&
      child.memoryBytes<=children[0].memoryBytes+smokeLimits.childGrowthBytes,
      step+" tab switch, IPC round trip and child memory within test bounds");
    g.selectedTab = before;
    return {...child,proc,actor};
  }
  async function gone(child) {
    await until(async()=>!child.proc.canSend && !dedicated().some(p=>p.childID===child.childID) &&
      !await summary(child), child.step+" process exit");
    check(await rejected(()=>probeHealth(child.actor)),child.step+" retired actor rejects requests");
  }
  function committed(op, revision, result) {
    check(result.status==="succeeded" && host.diagnostics.stateRevision>revision,op+" committed");
  }
  async function change(op, ...args) {
    const revision = host.diagnostics.stateRevision;
    const result = await host[op]("process-"+op+"-"+revision,revision,...args);
    committed(op,revision,result);
  }
  const { PrivateBrowsingUtils } = ChromeUtils.importESModule("resource://gre/modules/PrivateBrowsingUtils.sys.mjs");
  const ready = w => w.gBrowserInit?.delayedStartupFinished && w.gBrowser;
  async function closeSecond(label, running) {
    const second = win.OpenBrowserWindow();
    await until(()=>ready(second),label+" second normal window startup");
    let secondPolicy;
    const stop = observeFindbarPlacement(second, value=>secondPolicy=value);
    try {
      await until(()=>secondPolicy===placement && !host.windowLifecycleDiagnosticsForTests.admissionTasks,
        label+" second window admitted");
      const firstId = host.windowIdForTests(win);
      const secondId = host.windowIdForTests(second);
      const revision = host.diagnostics.stateRevision;
      check(firstId && secondId && firstId!==secondId && secondPolicy==="top",label+" two normal window identities");
      resources(label+" before close",2);
      second.close();
      await until(()=>second.closed && secondPolicy===null && !host.windowLifecycleDiagnosticsForTests.pendingDetaches,
        label+" second window detached");
      resources(label+" after close",1);
      check(host.windowIdsForTests[0]===firstId && !host.windowIdForTests(second) &&
        host.diagnostics.stateRevision===revision && placement==="top" &&
        await probeHealth(running.actor)==="v1",label+" first window and generation unchanged");
    } finally { stop(); }
  }
  // Delay delivery at the parent actor, after the real child has replied.
  // Keep the window alive through replacement, so a stale continuation would
  // be observable as a second publish, a detach, or a quarantine of v2.
  async function updateWithLateReply(running) {
    const actor = running.actor;
    const send = actor.sendQuery;
    const gate = Promise.withResolvers();
    let captured = false;
    let delivered = false;
    let second, stop;
    const changes = [];
    Object.defineProperty(actor,"sendQuery",{configurable:true,value:async function(op,...args) {
      const reply = await send.call(this,op,...args);
      if (op==="Attach" && reply===true) {
        captured = true;
        await gate.promise;
        delivered = true;
      }
      return reply;
    }});
    try {
      second = win.OpenBrowserWindow();
      await until(()=>ready(second) && captured,"actual Attach reply held at parent");
      stop = observeFindbarPlacement(second,value=>changes.push(value));
      check(host.windowLifecycleDiagnosticsForTests.admissionTasks===1 &&
        changes.every(value=>value===null) && placement==="top",
        "v1 window effect not published while reply is held");
      await change("update","v2");
      const revision = host.diagnostics.stateRevision;
      const id = host.windowIdForTests(second);
      const published = () => changes.filter(value=>value!==null);
      check(!delivered && id && published().length===1 && changes.at(-1)==="browser-default" &&
        placement==="browser-default" && host.windowLifecycleDiagnosticsForTests.admissionTasks===1,
        "v2 alone owns the second window before delayed delivery");
      const count = changes.length;
      gate.resolve();
      await until(()=>delivered && !host.windowLifecycleDiagnosticsForTests.admissionTasks,
        "late v1 attachment drained");
      check(changes.length===count && host.windowIdForTests(second)===id &&
        host.diagnostics.stateRevision===revision && !host.diagnostics.blockedReason &&
        placement==="browser-default" && status(find)==="active",
        "v1 response cannot publish, revoke or quarantine the new generation");
      resources("after late v1 reply",2);
      second.close();
      await until(()=>second.closed && changes.at(-1)===null &&
        !host.windowLifecycleDiagnosticsForTests.pendingDetaches,"new owner releases the second window");
      resources("after late reply window close",1);
    } finally {
      gate.resolve();
      delete actor.sendQuery;
      stop?.();
      if (second && !second.closed) second.close();
    }
  }
  const resource=Services.io.getProtocolHandler("resource").QueryInterface(Ci.nsIResProtocolHandler);
  const alias="fh-"+nonce;
  dir.append("extensions");
  dir.append(alias);
  resource.setSubstitution(alias,Services.io.newFileURI(dir));
  const fault = "FindbarStall";
  ChromeUtils.registerProcessActor(fault,{
    remoteTypes:["webIsolated"],safeForUntrustedWebProcess:true,
    child:{esModuleURI:"resource://"+alias+"/FindbarStallChild.sys.mjs"},
  });
  try {
    const initial = await active("startup","v1");
    check(visibility==="user-setting","independent Back policy active");
    const peers = backChildren();
    check(peers.length===(isolateBack?1:0),"Back uses exactly the selected process mode");
    let peer;
    if (isolateBack) {
      const proc = peers[0];
      const row = await summary({pid:proc.osPid});
      const actor = proc.getExistingActor("NRWindowPolicyProcess");
      check(proc.osPid>0 && proc.osPid!==pid && proc.osPid!==initial.pid &&
        proc.childID!==initial.childID && proc.canSend && row?.type==="webIsolated" &&
        row.childID===proc.childID && "webIsolated="+row.origin===proc.remoteType &&
        row.windows.length===0 && await actor.sendQuery("Health")==="v1",
        "Back has its own live child without browser windows");
      peer = {step:"Back",proc,actor,pid:proc.osPid,childID:proc.childID};
    }
    resources("startup",1);
    const pb = win.OpenBrowserWindow({private:true});
    await until(()=>ready(pb),"private window startup");
    check(PrivateBrowsingUtils.isWindowPrivate(pb),"concurrent private window");
    const privateTab = pb.gBrowser.selectedTab;
    store.setCustomTabValue(privateTab,nonce,marker);
    function privateExcluded(label) {
      let value;
      observeFindbarPlacement(pb,p=>value=p)();
      check(value===null && !host.windowIdForTests(pb) && !pb.document.getElementById("floorp-feature-recovery") &&
        store.getCustomTabValue(privateTab,nonce)===marker && clean(), label+" private window and marker excluded");
    }
    const rollbackId = "floorp-feature-recovery-rollback-" + find;
    function rollbackItem(expected) {
      const menu = win.document.getElementById("floorp-feature-recovery");
      const popup = menu.querySelector("menupopup");
      popup.dispatchEvent(new win.Event("popupshowing",{bubbles:true}));
      const items = popup.querySelectorAll("#"+rollbackId);
      check(!menu.hidden && !pb.document.getElementById(rollbackId) &&
        items.length===Number(expected) && (!expected || !items[0].disabled &&
          !items[0].hidden && items[0].getAttribute("label")?.trim()),
        expected ? "one enabled rollback command in normal window only" : "no rollback command at v1");
      return items[0];
    }
    async function menuRollback() {
      const revision = host.diagnostics.stateRevision;
      const evaluations = host.evaluationCountForTests;
      const backHost = await M0FeatureHost.openBackButtonVisibility();
      const backRevision = backHost.diagnostics.stateRevision;
      const tabs = [...g.tabs];
      const key = nonce+"-rollback";
      const calls = [];
      const rollback = host.rollback;
      // Observe the actual transaction started by the XUL command. Forward
      // every invocation so that duplicate submissions cannot be masked.
      Object.defineProperty(host,"rollback",{configurable:true,value:function(...args) {
        const result = rollback.apply(this,args);
        calls.push({args,result});
        return result;
      }});
      try {
        tabs.forEach((tab,i)=>store.setCustomTabValue(tab,key,"work-"+i));
        const previousOffer = featureRecovery.rollbackAction(win,find);
        check(previousOffer && !featureRecovery.rollbackAction(pb,find),
          "v2 rollback capability issued only to an attached normal window");
        const old = rollbackItem(true);
        const action = rollbackItem(true);
        old.dispatchEvent(new win.Event("command",{bubbles:true}));
        await new Promise(resolve=>Services.tm.dispatchToMainThread(resolve));
        check(!old.isConnected && action.isConnected && !calls.length &&
          host.diagnostics.stateRevision===revision && placement==="browser-default",
          "discarded rollback item cannot submit a transaction");
        action.doCommand();
        action.doCommand();
        check(action.hasAttribute("disabled") && !featureRecovery.rollbackAction(win,find),
          "first command disables the item and prevents another offer while pending");
        await until(()=>calls.length>0,"rollback command reached the host");
        const {args:[tx,expected],result} = calls[0];
        const outcome = await result;
        committed("rollback",revision,outcome);
        await until(()=>status(find)==="active","Core completed the menu rollback");
        rollbackItem(false);
        const timing = featureRecovery.localDetails().find(row=>row.id===find)?.durationMs?.rollback;
        const get = key => win.document.getElementById("floorp-feature-recovery-"+key);
        check(Number.isSafeInteger(timing) && timing>=0 &&
          !JSON.stringify(featureRecovery.diagnostics()).includes("durationMs"),
          "local Core rollback measured "+timing+" ms without adding a report field");
        get("diagnostics").doCommand();
        const durations = get("history-durations");
        check(get("preview")?.open && durations && !durations.textContent &&
          !get("report").textContent.includes("durationMs"), "rollback time hidden until disclosure");
        get("history").querySelector("summary").click();
        await until(()=>durations.textContent, "rollback timings displayed");
        const line = durations.textContent.split("\n").find(row=>row.startsWith(find+" · "));
        check(line?.split(" · ").some(part=>part==="Rollback "+timing || part==="以前の版に戻す "+timing),
          "explicit local details include the measured Findbar rollback");
        get("close").click();
        await until(()=>!get("preview"),"local details closed");
        check(!durations.textContent, "rollback timings discarded on close");
        check(await rejected(previousOffer),"unconsumed v2 offer rejected after replacement");
        action.dispatchEvent(new win.Event("command",{bubbles:true}));
        await new Promise(resolve=>Services.tm.dispatchToMainThread(resolve));
        check(!action.isConnected && calls.length===1 && expected===revision &&
          outcome.txId===tx && outcome.request.op==="rollback" && outcome.selectedVersion==="v1" &&
          JSON.stringify(host.queryOutcome(tx))===JSON.stringify(outcome) &&
          host.evaluationCountForTests===evaluations+1,
          "double command and replay commit exactly one v2 to v1 rollback");
        check(g.selectedTab===before && tabs.includes(other) && g.tabs.length===tabs.length &&
          tabs.every((tab,i)=>g.tabs[i]===tab && !tab.hidden && store.getCustomTabValue(tab,key)==="work-"+i),
          "code rollback preserves live tab objects, order, selection and per-tab data");
        check(backHost.diagnostics.stateRevision===backRevision && status(back)==="active" &&
          visibility==="user-setting" && (!peer || backChildren().length===1 &&
            backChildren()[0]===peer.proc && await peer.actor.sendQuery("Health")==="v1"),
          "Back remains active without a revision or process change");
      } finally {
        delete host.rollback;
        for (const tab of tabs) store.deleteCustomTabValue(tab,key);
      }
    }
    privateExcluded("startup");
    rollbackItem(false);
    // Count the existing probe and any chrome subscriber. These are Core
    // listeners of one real policy, not requests sent by the child.
    const scope = Components.utils.getGlobalForObject(observeFindbarPlacement);
    const listeners = scope[Symbol.for("floorp.featureHost.findbarPlacement")].windows.get(win).listeners;
    const baseline = listeners.size;
    check(baseline>0 && baseline<128,"Findbar primary window has spare listener slots");
    const notices = [];
    const listener = value=>notices.push(value);
    function subscribe() {
      subscriptions.push(observeFindbarPlacement(win,listener));
    }
    function full(label) {
      const count = notices.length;
      let reason;
      try { subscribe(); } catch (error) { reason=error.message; }
      check(reason==="window policy listener limit" && listeners.size===128 && notices.length===count,
        label+" listener 129 refused before initial notification");
    }
    const added = 128-baseline;
    for(let i=0;i<added;i++) subscribe();
    full("Findbar");
    subscriptions[0]();
    subscriptions[0]();
    let failedCalls = 0;
    const failure = new Error("initial notification failed");
    let caught;
    try { observeFindbarPlacement(win,()=>{ failedCalls++; throw failure; }); }
    catch(error) { caught=error; }
    check(caught===failure && failedCalls===1 && listeners.size===127,
      "duplicate unsubscribe and failed initial callback leave exactly one free slot");
    subscribe();
    full("replacement");
    check(notices.length===added+1 && notices.every(value=>value==="top"),
      "all accepted Findbar subscriptions receive the active policy once");
    notices.length = 0;
    let backPolicy;
    observeBackButtonVisibility(win,value=>backPolicy=value)();
    check(backPolicy==="user-setting","Back can subscribe in a window with full Findbar listeners");
    await closeSecond("initial",initial);
    check(!notices.length && listeners.size===128,
      "another normal window subscribes and closes independently at the Findbar limit");
    if (isolateBack) {
      // Submit all requests in this turn. No update may start before the
      // reserved stop, even when the ordinary queue has reached its limit.
      const revision = host.diagnostics.stateRevision;
      const evaluations = m0PayloadEvaluationsForTests();
      const normal = Array.from({length:17},(_,i) =>
        host.update("saturation-"+i,revision,"v2").then(r=>r.status,e=>e.message));
      const stopStarted = ChromeUtils.now();
      const stopping = change("disable");
      const menu = win.document.getElementById("floorp-feature-recovery");
      menu.querySelector("menupopup").dispatchEvent(new win.Event("popupshowing",{bubbles:true}));
      g.selectedTab = other;
      check(g.selectedTab===other && !menu.hidden &&
        !win.document.getElementById("floorp-feature-recovery-startup").disabled,
        "Core tab input and startup bypass available while the command queue is full");
      g.selectedTab = before;
      const [statuses] = await Promise.all([Promise.all(normal),stopping]);
      const stopMs = ChromeUtils.now()-stopStarted;
      counts.push({label:"saturated disable",stopMs,limit:16,stopBudgetMs:5000});
      check(statuses[16]==="busy" && statuses.slice(0,16).every(s=>s==="stale_revision") &&
        host.diagnostics.selectedVersion==="v1" && m0PayloadEvaluationsForTests()===evaluations &&
        host.diagnostics.stateRevision===revision+2 && stopMs<=5000,
        "one bounded stop precedes all sixteen waiting updates without evaluation");
    } else {
      await change("disable");
    }
    await gone(initial);
    check(!dedicated().length && placement===null && status(find)==="disabled","disable released process and registration");
    check(notices.length===added && notices.every(value=>value===null) && failedCalls===1,
      "stop notifies every retained Findbar subscription once at capacity");
    counts.push({label:"Findbar listeners",limit:128,baseline,added,removed:notices.length});
    for (const off of subscriptions.splice(0)) off();
    check(listeners.size===baseline,"only original subscribers remain after release");
    resources("disabled",0);
    privateExcluded("disable");
    await change("enable");
    let target = await active("enable","v1");
    resources("enable",1);
    privateExcluded("enable");
    await measureQueries(target.actor, ipcRows, async () => {
      for (const {suffix,lateReply} of cycles) {
        const started = ChromeUtils.now();
        if (lateReply) await updateWithLateReply(target);
        else await change("update","v2");
        await gone(target);
        const updated = await active("update"+suffix,"v2");
        resources("update"+suffix,1);
        privateExcluded("update"+suffix);
        if (!suffix) await menuRollback();
        else await change("rollback");
        await gone(updated);
        target = await active("rollback"+suffix,"v1");
        privateExcluded("rollback"+suffix);
        await closeSecond("rollback"+suffix,target);
        cycleMs.push(ChromeUtils.now()-started);
      }
      // Fast replacements may all finish before the first heartbeat.
      // Require a second automatic query from the final child to prove
      // Core accepted the first reply and rearmed its own monitor.
      const completed = ipcRows.length;
      const revision = host.diagnostics.stateRevision;
      await until(()=>ipcRows.slice(completed).filter(row=>row.op==="Health").length>=2,
        "two automatic Findbar health replies after the final rollback");
      check(dedicated().length===1 && dedicated()[0]===target.proc &&
        target.proc.getExistingActor("NRWindowPolicyProcess")===target.actor &&
        target.proc.canSend && status(find)==="active" && placement==="top" &&
        host.diagnostics.stateRevision===revision,
        "normal heartbeat repeats without replacing the child or rewriting the journal");
    });
    pb.close();
    await until(()=>pb.closed,"private window close");
    check(!store.getBrowserState().includes(marker) && clean(),"private marker absent after closing private window");
    ${
    interactive
      ? `await measureQueries(target.actor, inputRows, async () => {\n${
        interactive === "synthetic" ? syntheticScenario : manualScenario
      }\n});`
      : ""
  }
    check(await rejected(()=>target.actor.sendQuery("Attach",JSON.stringify({
      epoch:"stale",generation:1,windowId:"stale"
    }))) && placement==="top","unrelated epoch rejected");
    // The OS sampler runs independently. Require it to identify this exact
    // still-live descendant before fault injection, even on a loaded runner.
    const targetFile = PathUtils.join(profile,"ownership-"+nonce);
    await IOUtils.writeUTF8(targetFile,String(target.pid),{mode:"create"});
    await until(()=>IOUtils.exists(targetFile+".ready"),"Linux child identity recorded");
    check(target.proc.canSend && target.proc.osPid===target.pid &&
      target.proc.childID===target.childID && await target.actor.sendQuery("Health")==="v1",
      "same live generation after ownership confirmation");
    const recoveryMenu = win.document.getElementById("floorp-feature-recovery");
    function comparisonCommand(id) {
      recoveryMenu.querySelector("menupopup").dispatchEvent(new win.Event("popupshowing",{bubbles:true}));
      return win.document.getElementById("floorp-feature-recovery-trial-"+id);
    }
    comparisonCommand("start").doCommand();
    comparisonCommand(back).doCommand();
    check(placement==="top" && status(back)==="active" && visibility===null,
      "temporarily exclude Back while both policies are healthy");
    // Hold only the quarantine write for the owned Findbar journal. The
    // confirmed rollback remains history while Core reports the live loss.
    const file = PathUtils.join(profile,"floorp-feature-"+find,"state.json");
    const io = Components.utils.getGlobalForObject(M0FeatureHost).IOUtils;
    const original = Object.getOwnPropertyDescriptor(io,"write");
    const saved = await io.readUTF8(file);
    const history = () => featureRecovery.localHistory().find(row=>row.id===find)?.results;
    const prior = history();
    check(typeof original?.value==="function" && saved===JSON.stringify(host.diagnostics) &&
      !host.diagnostics.blockedReason && prior?.at(-1)?.operation==="rollback" &&
      prior.at(-1).status==="succeeded","confirmed Findbar rollback before process loss");
    const gate = Promise.withResolvers();
    let held, writes=0;
    function intercept(path,bytes,options) {
      if (path===file && ++writes===1) {
        const record = JSON.parse(new TextDecoder().decode(bytes));
        if (record.featureId===find && reason.test(record.blockedReason) &&
            options.tmpPath===file+".tmp" && options.flush) {
          held=record;
          return gate.promise.then(()=>original.value.call(io,path,bytes,options));
        }
      }
      return original.value.apply(this,arguments);
    }
    let abnormal=false;
    const onExit = subject=>{
      const bag=subject.QueryInterface(Ci.nsIPropertyBag2);
      if(bag.get("childID")===target.childID) abnormal=bag.get("abnormal")===true;
    };
    Services.obs.addObserver(onExit,"ipc:content-shutdown");
    try {
      Object.defineProperty(io,"write",{...original,value:intercept});
      const baseline = await summary(target);
      const stalled = rejected(()=>target.proc.getActor(fault).sendQuery("Stall"));
      await until(async()=> (await summary(target))?.cpuTime > baseline.cpuTime + 100000000, "child synchronous work");
      const pending = rejected(()=>target.actor.sendQuery("Health"));
      g.selectedTab=other;
      check(g.selectedTab===other && other!==before,"tab switch during stall");
      g.selectedTab=before;
      const stale = comparisonCommand(back);
      check(stale && !stale.disabled && visibility===null && g.selectedTab===before &&
        !recoveryMenu.hidden && !win.document.getElementById("floorp-feature-recovery-startup").disabled &&
        target.proc.canSend && placement==="top","Core recovery available before stalled child termination");
      // Both observations share the original durable-quarantine deadline.
      const deadline = Date.now()+8000;
      await until(()=>held && !target.proc.canSend && !dedicated().length,"process quarantine write",deadline);
      check(writes===1 && await io.readUTF8(file)===saved && JSON.stringify(host.diagnostics)===saved &&
        JSON.stringify(history())===JSON.stringify(prior),"quarantine pending without changing confirmed history");
      check(status(find)==="quarantined" && placement===null && status(back)==="active" &&
        visibility==="user-setting","live quarantine restores Back before persistence");
      resources("pending quarantine",0);
      // Use the already rendered command. Reopening the popup here would
      // independently retire the comparison control tested below.
      win.document.getElementById("floorp-feature-recovery-diagnostics").doCommand();
      const preview = win.document.getElementById("floorp-feature-recovery-preview");
      try {
        const text = win.document.getElementById("floorp-feature-recovery-report")?.textContent;
        check(preview?.open && text===JSON.stringify(featureRecovery.diagnostics(),null,2) &&
          !text.includes(marker),"Core diagnostic preview while quarantine is pending");
        const row = JSON.parse(text).features.find(item=>item.id===find);
        const category = held.blockedReason==="findbar-process-unavailable" ? "process" : "cleanup";
        check(row?.status==="quarantined" && row.version==="v1" && row.phase===null && row.reason===category,
          "preview explains the live process loss without presenting the previous success as its outcome");
      } finally {
        preview?.close();
      }
      gate.resolve();
      await until(()=>reason.test(host.diagnostics.blockedReason),"durable process quarantine",deadline);
      check(writes===1 && await io.readUTF8(file)===JSON.stringify(held) &&
        JSON.stringify(history())===JSON.stringify(prior),"one exact quarantine write preserves rollback history");
      const persisted = featureRecovery.diagnostics().features.find(item=>item.id===find);
      check(persisted?.phase===null && persisted.status==="quarantined" &&
        persisted.reason===(held.blockedReason==="findbar-process-unavailable" ? "process" : "cleanup"),
        "confirmed quarantine still distinguishes the earlier rollback from the loss");
      await gone(target);
      check(abnormal && await stalled && await pending,"abnormal exit rejects both pending queries");
      check(status(find)==="quarantined" && !dedicated().length && placement===null,"quarantine leaves no process or registration");
      resources("quarantined",0);
      check(status(back)==="active" && visibility==="user-setting","independent Back policy survives");
      stale.doCommand();
      check(visibility==="user-setting" && comparisonCommand("interrupted")?.disabled &&
        !win.document.getElementById("floorp-feature-recovery-trial-end"),
        "process loss restores the comparison before reopening the menu and retires stale controls");
      if (peer) {
        check(backChildren().length===1 && backChildren()[0]===peer.proc &&
          peer.proc.canSend && await peer.actor.sendQuery("Health")==="v1",
          "unaffected Back process survives every replacement and the Findbar stall");
        const backHost = await M0FeatureHost.openBackButtonVisibility();
        const revision = backHost.diagnostics.stateRevision;
        const update = await backHost.update("peer-update",revision,"v2");
        await gone(peer);
        const next = backChildren();
        check(update.status==="succeeded" && next.length===1 && next[0].osPid!==peer.pid &&
          next[0].childID!==peer.childID && next[0].canSend &&
          await next[0].getExistingActor("NRWindowPolicyProcess").sendQuery("Health")==="v2" &&
          status(find)==="quarantined" && !dedicated().length && placement===null &&
          visibility==="browser-default","Back independently updates while Findbar stays quarantined");
      }
      await featureRecovery.disable(back);
      if (peer) await until(()=>!backChildren().length,"Back child exits on disable");
      check(status(back)==="disabled" && visibility===null,"Core still controls Back after Findbar failure");
      return {stalledPid:target.pid,blockedReason:host.diagnostics.blockedReason,backPid:peer?.pid};
    } finally {
      gate.resolve();
      Object.defineProperty(io,"write",original);
      Services.obs.removeObserver(onExit,"ipc:content-shutdown");
    }
  } finally {
    ChromeUtils.unregisterProcessActor(fault);
    resource.setSubstitution(alias,null);
    for (const off of subscriptions) off();
    release();
    releaseBack();
  }
})().then(result=>finish({checks,children,cycleMs,ipcRows,inputRows,counts,smokeLimits,samples,heldStarts,...result}),
          error=>finish({checks,children,cycleMs,counts,error:String(error)}));
`;

async function run() {
  assertProcessRecoveryPlatform(Deno.build.os);
  const plan = findbarPlan(Deno.args);
  const isolateBack = Deno.args.includes("--isolate-back");
  const prelaunch = Deno.args.includes("--prelaunch");
  const manual = Deno.args.includes("--manual-input");
  const synthetic = Deno.args.includes("--synthetic-input");
  const wheel = Deno.args.includes("--manual-wheel");
  if (manual) {
    requireManualOperator(
      {
        isolateBack,
        terminal: Deno.stdin.isTerminal() && Deno.stdout.isTerminal(),
        display: Boolean(
          Deno.env.get("DISPLAY") || Deno.env.get("WAYLAND_DISPLAY"),
        ),
        headless: Boolean(Deno.env.get("MOZ_HEADLESS")),
      },
      confirm,
      wheel,
    );
  }
  const nonce = crypto.randomUUID();
  const output = join(PROJECT_ROOT, "_dist", "feature-findbar-" + nonce);
  await Deno.mkdir(output, { mode: 0o700 });
  await using temporary = new AsyncDisposableStack();
  const dir = manual ? await Deno.makeTempDir({ dir: output }) : output;
  if (manual) {
    // Raw browser output and profile files remain in this run's scratch
    // directory only. Keep just the sanitized trace after both boots.
    assertEquals(await Deno.realPath(dir), dir);
    const original = await Deno.lstat(dir);
    temporary.defer(async () => {
      const current = await Deno.lstat(dir);
      assertEquals(await Deno.realPath(dir), dir);
      assert(
        current.isDirectory && current.dev === original.dev &&
          current.ino === original.ino,
      );
      await Deno.remove(dir, { recursive: true });
    });
  }
  const profile = join(dir, "profile");
  const path = join(output, "trace.json");
  const port = reservePort();
  let server = reservePort();
  while (server === port) server = reservePort();
  await writePrivateProfile(profile, port, server);
  // Require the build itself to set the startup marker. Keep the default
  // security prefs because the HTTP loader remains disabled.
  const userFile = join(profile, "user.js");
  const prefs = (await Deno.readTextFile(userFile)).split("\n")
    .filter((line) =>
      !line.startsWith('user_pref("security.') &&
      !line.startsWith('user_pref("nora.startup.mode"')
    );
  await Deno.writeTextFile(
    userFile,
    prefs.join("\n") + `
user_pref("nora.dev.findbar_placement_feature",true);
user_pref("nora.dev.findbar_placement_process",true);
user_pref("nora.dev.back_button_visibility_feature",true);
user_pref("nora.dev.back_button_visibility_process",${isolateBack});
user_pref("dom.ipc.processPrelaunch.enabled",${prelaunch});
user_pref("browser.tabs.warnOnClose",false);
`,
  );
  const trace = await buildTrace(nonce, port, server);
  if (manual && trace.sourceStatus) trace.sourceStatus = "modified";
  let manualSamples: unknown;
  const buildID2 =
    (await Deno.readTextFile(join(PROJECT_ROOT, "_dist", "buildid2"))).trim();
  assert(buildID2);
  console.log(path);
  let stoppedJournal = "";
  const fixture = join(profile, "extensions", "fh-" + nonce);
  try {
    for (const boot of ["exercise", "restart"]) {
      const manualInput = manual && boot === "exercise";
      const manualWheel = wheel && manualInput;
      const syntheticInput = synthetic && boot === "exercise";
      const mode = syntheticInput ? "synthetic" as const : manualInput;
      const launch = await launchFeatureBrowser(
        trace,
        profile,
        port,
        boot === "exercise" ? 1 : 2,
        dir,
        trace.runtimeExpectedBuildId,
        mode ? "manual-input" : undefined,
      );
      try {
        const pid = launch.root.pid;
        // Content can load packaged ESMs here. No extension is installed. Only
        // this fresh profile sees the temporary resource mapping.
        if (boot === "exercise") {
          await Deno.mkdir(fixture, { recursive: true, mode: 0o700 });
          assertEquals(await Deno.realPath(fixture), fixture);
          const name = "FindbarStallChild.sys.mjs";
          await Deno.writeFile(
            join(fixture, name),
            await Deno.readFile(
              join(
                PROJECT_ROOT,
                "browser-features/chrome/test/utils/feature-host",
                name,
              ),
            ),
            { createNew: true, mode: 0o600 },
          );
        }
        const scriptMs = 45000 + (manualInput ? operatorBudgetMs : 0) +
          (manualWheel ? operatorBudgetMs : 0) +
          (syntheticInput ? 60000 : 0) +
          (boot === "exercise" ? plan.extraTimeMs : 0);
        await launch.client.send("WebDriver:SetTimeouts", {
          script: scriptMs,
        });
        let finished = false;
        const request = launch.client.sendWithTimeout(
          "WebDriver:ExecuteAsyncScript",
          {
            script: observe(mode),
            args: [{
              pid,
              profile,
              nonce,
              buildID2,
              boot,
              prelaunch,
              isolateBack,
              manualInput,
              manualWheel,
              syntheticInput,
              holdStart: syntheticInput && Deno.args.includes("--hold-start"),
              cycles: plan.cycles,
            }],
          },
          scriptMs + 5000,
        ).finally(() => {
          finished = true;
        });
        const targetFile = join(profile, "ownership-" + nonce);
        const confirm = async () => {
          if (boot !== "exercise") return;
          let child = 0;
          while (!child || !launch.ownership.members.has(child)) {
            if (finished) return;
            if (launch.ownership.failure) throw launch.ownership.failure;
            if (!child) {
              try {
                child = Number(await Deno.readTextFile(targetFile));
              } catch (error) {
                if (!(error instanceof Deno.errors.NotFound)) throw error;
              }
            }
            if (!child || !launch.ownership.members.has(child)) {
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          }
          assert(Number.isSafeInteger(child) && child > 0 && child !== pid);
          await Deno.writeTextFile(targetFile + ".ready", "", {
            mode: 0o600,
            createNew: true,
          });
        };
        const [{ value }] = await Promise.all([request, confirm()]);
        const { samples, heldStarts, ipcRows, inputRows, ...result } = value;
        if (manualInput) manualSamples = samples;
        if (manual && result.error) result.error = "manual QA check failed";
        const scenario: Record<string, unknown> = {
          boot,
          pid,
          buildID2,
          environment: Deno.build.target,
          mode: "test",
          prelaunch,
          isolateBack,
          requestedCycles: plan.cycles.length,
          ...result,
        };
        trace.scenarios.push(scenario);
        assert(!value.error, value.error);
        if (boot === "exercise") {
          const ipc = findbarIPCEvidence(plan, ipcRows);
          assert(
            ipc.Health && ipc.Health.count >= 2,
            "automatic heartbeat samples",
          );
          scenario.ipc = ipc;
          scenario.synthetic = findbarCycleEvidence(
            plan,
            value.children,
            value.cycleMs,
            mode,
            manualWheel || syntheticInput,
          );
          if (mode) {
            scenario.inputIPC = inputIPCEvidence(
              inputRows,
              manualWheel || syntheticInput,
            );
            trace.assertions.push({
              id: "bounded Findbar traffic during the input series",
              detail: "exercise",
              passed: true,
            });
          } else assertEquals(inputRows, []);
          if (syntheticInput) {
            scenario.syntheticInput = syntheticInputEvidence(samples);
            if (Deno.args.includes("--hold-start")) {
              scenario.heldStarts = heldInputEvidence(
                plan,
                value.children,
                heldStarts,
              );
              trace.assertions.push({
                id: "input before the same child is published",
                detail: "exercise",
                passed: true,
              });
            } else assertEquals(heldStarts, []);
            trace.assertions.push({
              id: "synthetic pointer and wheel budgets",
              detail: "exercise",
              passed: true,
            });
          }
          const { stalledPid } = value;
          assert(
            launch.ownership.members.has(stalledPid),
            "Linux ownership of stalled child",
          );
          await assertRejects(
            () => Deno.stat("/proc/" + stalledPid),
            Deno.errors.NotFound,
          );
          const log = await Deno.readTextFile(
            join(dir, "browser-1.stderr.log"),
          );
          assert(
            log.includes("process " + stalledPid + " exited on signal 9"),
            "Gecko watcher confirms exact PID and SIGKILL",
          );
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
        const bytes = await Deno.readTextFile(
          join(profile, "floorp-feature-findbar-placement", "state.json"),
        );
        const journal = JSON.parse(bytes);
        assertEquals(journal.blockedReason, value.blockedReason);
        assertEquals(journal.selectedVersion, "v1");
        assertEquals(journal.pending, null);
        assert(
          !bytes.includes("pb-" + nonce),
          "private marker absent from Findbar journal",
        );
        if (boot === "exercise") {
          stoppedJournal = bytes;
          await Deno.rename(fixture, join(dir, "test-actor"));
        } else {
          assertEquals(
            bytes,
            stoppedJournal,
            "restart leaves quarantine journal untouched",
          );
        }
        for (
          const id of [
            ...value.checks,
            boot === "exercise"
              ? "owned PID absent after SIGKILL"
              : "restart leaves journal untouched",
            "no private marker in journal",
            "quarantine survives orderly exit",
          ]
        ) {
          trace.assertions.push({ id, detail: boot, passed: true });
        }
      } finally {
        await killBrowser(launch);
      }
    }
    if (manual) {
      await temporary.disposeAsync();
      trace.scenarios.push(manualInputEvidence(manualSamples, confirm, wheel));
      trace.assertions.push({
        id: "manual input budgets and operator declaration",
        detail: "exercise",
        passed: true,
      });
    }
    console.log("Passed", trace.assertions.length, "checks");
  } catch (error) {
    trace.failure = manual ? "manual QA incomplete" : String(error);
    throw error;
  } finally {
    await recordTrace(path, trace);
  }
}
if (import.meta.main) await run();
