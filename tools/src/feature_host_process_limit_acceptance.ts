// SPDX-License-Identifier: MPL-2.0

// FH-R09 / UV-18, UV-25. Linux test assembly, one fresh normal profile, no Vite.
// deno run -A tools/src/feature_host_process_limit_acceptance.ts [--ipc-rounds=128] [--concurrent-registrations] [--late-replies]
// --late-replies separately holds real Start and Attach replies until the
// owning generation has expired and its replacement is running (UV-04/07).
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

export function ipcRounds(args: readonly string[]) {
  if (!args.length) return 0;
  const rounds = Number(args[0].slice("--ipc-rounds=".length));
  assert(
    args.length === 1 && args[0] === "--ipc-rounds=" + rounds &&
      Number.isInteger(rounds) && rounds >= 1 && rounds <= 128,
    "Expected one --ipc-rounds=N, with an integer from 1 through 128",
  );
  return rounds;
}

export function processLimitPlan(args: readonly string[]) {
  const late = args.at(-1) === "--late-replies";
  const load = late ? args.slice(0, -1) : args;
  const concurrent = load.at(-1) === "--concurrent-registrations";
  const rounds = ipcRounds(concurrent ? load.slice(0, -1) : load);
  return { rounds, concurrent, late };
}

export function assertLateReplies(
  samples: readonly Record<string, unknown>[],
  parent: number,
) {
  assertEquals(samples.length, 2);
  const pids = new Set([parent]), ids = new Set<number>();
  function distinct(set: Set<number>, value: unknown) {
    assert(
      typeof value === "number" && Number.isSafeInteger(value) && value > 0 &&
        !set.has(value),
    );
    set.add(value);
  }
  for (const [index, sample] of samples.entries()) {
    const {
      pid,
      childID,
      successorPid,
      successorChildID,
      capturedMs,
      expiredMs,
      deliveredMs,
    } = sample;
    distinct(pids, pid);
    distinct(pids, successorPid);
    distinct(ids, childID);
    distinct(ids, successorChildID);
    assert(
      typeof capturedMs === "number" && capturedMs >= 0 && capturedMs < 2000 &&
        typeof expiredMs === "number" && Number.isFinite(expiredMs) &&
        expiredMs >= 2000 && capturedMs < expiredMs &&
        typeof deliveredMs === "number" && Number.isFinite(deliveredMs) &&
        deliveredMs >= 2000 && deliveredMs > expiredMs,
    );
    assertEquals(sample, {
      op: index ? "Attach" : "Start",
      pid,
      childID,
      successorPid,
      successorChildID,
      capturedMs,
      expiredMs,
      deliveredMs,
      registrations: index,
      deliveries: 1,
      deadline: true,
      actorRejected: true,
      stale: true,
      successorHealthy: true,
      remaining: 0,
    });
  }
}

// Serialized into the parent script below. Each lane issues its next query
// only after the previous reply. The adapter's own watchdog remains active.
export async function measureHealth(
  senders: readonly (() => Promise<unknown>)[],
  rounds: number,
  now: () => number,
  deadlineMs: number,
  probe: (completed: () => number) => Promise<void>,
) {
  const times: number[] = [];
  const start = now();
  let last = start;
  let cancelled = false;
  async function run(send: () => Promise<unknown>) {
    for (let i = 0; i < rounds && !cancelled; i++) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const sent = now();
      try {
        const reply = await Promise.race([
          send(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("Health deadline")),
              deadlineMs,
            );
          }),
        ]);
        last = now();
        if (reply !== "v1") throw new Error("Health version mismatch");
        const ms = last - sent;
        if (!(ms >= 0 && ms <= deadlineMs)) throw new Error("Health deadline");
        times.push(ms);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
  }
  const pending = senders.map(run);
  try {
    pending.push(probe(() => times.length));
    await Promise.all(pending);
  } finally {
    cancelled = true;
    await Promise.allSettled(pending);
  }
  const elapsedMs = last - start;
  if (!(elapsedMs > 0) || times.length !== rounds * senders.length) {
    throw new Error("incomplete Health timing");
  }
  times.sort((a, b) => a - b);
  const percentile = (p: number) => times[Math.ceil(times.length * p) - 1];
  return {
    completed: times.length,
    elapsedMs,
    p50Ms: percentile(0.5),
    p95Ms: percentile(0.95),
    maxMs: percentile(1),
    repliesPerSecond: 1000 * times.length / elapsedMs,
  };
}

// Hold delivery only after Gecko has actually returned each Attach reply.
// The child sees synthetic window IDs. Stop, Health and all other messages
// continue over the unmodified transport while that generation is full.
export async function withAttachmentPressure(
  actor: { sendQuery(op: string, ...args: unknown[]): Promise<unknown> },
  attach: (i: number) => Promise<void>,
  atLimit: () => Promise<void>,
) {
  const descriptor = Object.getOwnPropertyDescriptor(actor, "sendQuery");
  const original = actor.sendQuery;
  const first = Promise.withResolvers<void>();
  const rest = Promise.withResolvers<void>();
  const replies: Promise<void>[] = [];
  const attempts: Promise<string>[] = [];
  let completed = 0;
  let live = true;
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => deadline.reject(new Error("Attach deadline")),
    10000,
  );
  function submit(index: number) {
    expect(live, "probe retired");
    const result = attach(index).then(() => "accepted", (error: unknown) => {
      const text = (error as Error)?.message;
      if (text === "Window policy attachment limit") {
        try {
          quotaDetails(error, text);
          return "limit";
        } catch {
          return "unexpected";
        }
      }
      return text === "window policy attachment rejected"
        ? "stale"
        : "unexpected";
    });
    attempts.push(result);
    return result;
  }
  function expect(condition: boolean, phase: string) {
    if (!condition) throw new Error("Attach " + phase);
  }
  async function run() {
    Object.defineProperty(actor, "sendQuery", {
      configurable: true,
      value: async function (
        this: typeof actor,
        op: string,
        ...args: unknown[]
      ) {
        if (op !== "Attach") return await original.call(this, op, ...args);
        const gate = replies.length ? rest : first;
        const captured = Promise.withResolvers<void>();
        replies.push(captured.promise);
        try {
          const reply = await original.call(this, op, ...args);
          expect(reply === true, "child refused valid attachment");
          captured.resolve();
          await gate.promise;
          completed++;
          return reply;
        } catch (error) {
          captured.reject(error);
          throw error;
        }
      },
    });
    const admitted = Array.from({ length: 128 }, (_, i) => submit(i));
    const excess = submit(128);
    expect(
      replies.length === 128 && await excess === "limit",
      "bound before IPC",
    );
    await Promise.all(replies);
    expect(!completed, "first batch held");
    first.resolve();
    expect(
      await admitted[0] === "accepted" && completed === 1,
      "one reply released",
    );
    admitted.push(submit(129));
    const secondExcess = submit(130);
    expect(
      replies.length === 129 && await secondExcess === "limit",
      "only one slot reused",
    );
    await replies[128];
    expect(live, "probe retired");
    await atLimit();
    expect(completed === 1, "Stop while replies held");
    rest.resolve();
    const late = await Promise.all(admitted.slice(1));
    expect(
      completed === 129 && late.every((status) => status === "stale"),
      "after retirement",
    );
    return { sent: replies.length, held: 128, refused: 2, stale: late.length };
  }
  try {
    return await Promise.race([run(), deadline.promise]);
  } finally {
    live = false;
    clearTimeout(timer);
    first.resolve();
    rest.resolve();
    if (descriptor) Object.defineProperty(actor, "sendQuery", descriptor);
    else Reflect.deleteProperty(actor, "sendQuery");
    // Observe rejections even if an assertion failed during the burst.
    void Promise.allSettled([...attempts, ...replies]);
  }
}

// Pad valid JSON with whitespace so that only the size changes. Reuse
// the same adapter to prove the rejection has not consumed its startup.
export async function measureContextLimit(
  json: string,
  submit: (context: string) => Promise<void>,
) {
  const boundary = json.padEnd(512);
  if (boundary.length !== 512) throw new Error("invalid context fixture");
  const over = boundary + " ";
  let refusal;
  try {
    await submit(over);
  } catch (error) {
    if ((error as Error)?.message === "Window policy message limit") {
      refusal = quotaDetails(error, "Window policy message limit");
    }
  }
  if (!refusal) throw new Error("expected a parent policy message limit");
  await submit(boundary);
  return { refusedUnits: over.length, acceptedUnits: boundary.length, refusal };
}

// Serialized into the parent and reused when checking the returned trace.
// Never retain an exception, its stack, or arbitrary fields in evidence.
export function quotaDetails(error: unknown, expected: string) {
  if (error && typeof error === "object") {
    const { code, retryable } = error as Record<string, unknown>;
    if (
      expected === "broker request limit" ||
      expected === "Core broker request limit"
    ) {
      const { retryAfterMs } = error as Record<string, unknown>;
      if (
        code === "RATE_LIMITED" && retryable === true &&
        typeof retryAfterMs === "number" &&
        Number.isSafeInteger(retryAfterMs) &&
        retryAfterMs >= 1 && retryAfterMs <= 1000
      ) {
        return { code, retryable, retryAfterMs };
      }
    } else if (retryable === false && !("retryAfterMs" in error)) {
      if (
        code === "QUOTA_EXCEEDED" && [
          "generation resource limit",
          "Core resource limit",
          "broker request too large",
          "Window policy message limit",
          "Window policy process limit",
        ].includes(expected)
      ) return { code, retryable };
      if (
        code === "RATE_LIMITED" &&
        (expected === "Window policy attachment limit" ||
          expected === "Core attachment limit")
      ) return { code, retryable };
    }
  }
  throw new Error("invalid quota refusal fields");
}

// A pinned Findbar child supplies exactly one registration in Start's reply.
// Charge the other slots through independent test hosts just before the real
// callback. Never synthesize or repeat a message on the child's channel.
export function dispatchFindbarReply(
  lanes: readonly (() => void)[],
  message: string,
  submit: (message: string) => string,
  spare: boolean,
) {
  const expected = JSON.stringify({
    type: "findbar-placement.register",
    placement: "top",
  });
  if (message !== expected || lanes.length !== 12) {
    throw new Error("invalid Findbar reply trial");
  }
  for (let i = 0; i < 1536 - Number(spare); i++) lanes[Math.floor(i / 128)]();
  return submit(message);
}

// The child can supply one fixed registration. The QA calls below go to
// the same generation's Core broker, never through the actor. A well-formed
// but unsupported request proves that exactly 8 KiB reached dispatch.
export function burstFindbarRegistration(
  message: string,
  send: (message: string) => string,
  encoder = new TextEncoder(),
) {
  if (
    message !== JSON.stringify({
      type: "findbar-placement.register",
      placement: "top",
    })
  ) throw new Error("unexpected registration");
  const json = JSON.stringify({ type: "qa", text: "あ".repeat(2700) });
  const boundary = json + " ".repeat(8192 - encoder.encode(json).length);
  let byteRefusal, rateRefusal;
  const refused = (request: string, expected: string) => {
    let reason;
    try {
      send(request);
    } catch (error) {
      reason = (error as Error)?.message;
      if (reason === expected) {
        if (expected === "broker request too large") {
          byteRefusal = quotaDetails(error, expected);
        }
        if (expected === "broker request limit") {
          rateRefusal = quotaDetails(error, expected);
        }
      }
    }
    if (reason !== expected) throw new Error("expected " + expected);
    return reason;
  };
  const exact = refused(boundary, "unsupported broker request");
  const over = refused(boundary + " ", "broker request too large");
  for (let i = 0; i < 125; i++) refused("{}", "unsupported broker request");
  const reply = send(message);
  if (reply !== '{"ok":true}') throw new Error("registration not accepted");
  const limit = refused("{}", "broker request limit");
  return {
    reply,
    sample: {
      exact,
      over,
      limit,
      byteRefusal,
      rateRefusal,
      syntheticCharged: 127,
      registrationBytes: encoder.encode(message).length,
      syntheticBytes: [
        encoder.encode(boundary).length,
        encoder.encode(boundary + " ").length,
      ],
    },
  };
}

const exercise = String.raw`
const {pid, profile, nonce, buildID2, rounds, concurrent, late} = arguments[0];
const quotaDetails = ${quotaDetails.toString()};
const dispatchFindbarReply = ${dispatchFindbarReply.toString()};
const burstFindbarRegistration = ${burstFindbarRegistration.toString()};
const measureHealth = ${measureHealth.toString()};
const withAttachmentPressure = ${withAttachmentPressure.toString()};
const measureContextLimit = ${measureContextLimit.toString()};
const limits = ${JSON.stringify(smokeLimits)};
const finish = arguments[arguments.length - 1];
const checks = [], children = [], samples = [], failures = [], pressure = [];
const lateReplies = late ? [] : undefined;
const limit = 12; // Trial limit for this adapter, not a release budget.
const burst = concurrent ? {
  source:"One real Start registration per child. Synthetic broker calls injected in the parent.",
  children:[], deliveries:0, peerCalls:0, values:[]
} : undefined;
const ipc = rounds ? {
  source:"Parent-initiated NRWindowPolicyProcess.Health liveness queries",
  rounds,deadlineMs:limits.healthMs,samples:[]
} : undefined;
function check(ok, label) {
  if (!ok) throw new Error(label);
  checks.push(label);
}
async function until(test, label) {
  const deadline = Date.now()+10000;
  while (!await test()) {
    if (Date.now() >= deadline) throw new Error("timeout "+label);
    await new Promise(resolve=>setTimeout(resolve,25));
  }
}
(async () => {
  const Ci = Components.interfaces;
  const prefs = Services.prefs;
  check(Services.appinfo.processID===pid && Services.dirsvc.get("ProfD",Ci.nsIFile).path===profile,
    "owned parent and profile");
  check(prefs.getStringPref("nora.startup.mode","")==="test" &&
    !prefs.getBoolPref("nora.dev.allow_http_loader") &&
    !prefs.getBoolPref("dom.ipc.processPrelaunch.enabled"),"test assembly without HTTP loader or prelaunch");
  const base = "resource://noraneko/modules/";
  const glue = base+"BrowserGlue.sys.mjs";
  check(Components.utils.isESModuleLoaded(glue) &&
    ChromeUtils.importESModule(base+"NoranekoConstants.sys.mjs").NoranekoConstants.buildID2===buildID2,
    "current packaged Core preloaded");
  const {featureRecovery} = ChromeUtils.importESModule(glue);
  const {PrivateBrowsingUtils} = ChromeUtils.importESModule("resource://gre/modules/PrivateBrowsingUtils.sys.mjs");
  const win = Services.wm.getMostRecentWindow("navigator:browser");
  await until(()=>win.gBrowserInit?.delayedStartupFinished &&
    win.document.getElementById("floorp-feature-recovery"),"Core window and recovery menu");
  await win.SessionStore.promiseInitialized;
  await win.SessionStore.promiseAllWindowsRestored;
  check(!PrivateBrowsingUtils.isWindowPrivate(win) && !featureRecovery.blocked,"normal restored window");
  const load = name => ChromeUtils.importESModule(base+"feature-host/"+name+".sys.mjs");
  const {m0PayloadEvaluationsForTests} = load("FeatureHost");
  const idle = () => {
    const entries = featureRecovery.snapshot();
    return entries.length>0 && entries.every(row=>row.status==="disabled") &&
      m0PayloadEvaluationsForTests()===0;
  };
  check(idle(),"no automatic Feature hosts");
  const {WindowPolicyProcess} = load("WindowPolicyProcess");
  const {M0ModuleHost,activeM0DeadlineTimersForTests,isLifecycleDeadline} = load("M0ModuleHost");
  const find = load("FindbarPlacement").FINDBAR_PLACEMENT_DEFINITION;
  const back = load("BackButtonVisibility").BACK_BUTTON_VISIBILITY_DEFINITION;
  const owned = new Set(), active = new Map(), created = new Set();
  const dedicated = type => /^webIsolated=https:\/\/fh-(?:[a-z]+-)?[a-f0-9-]{36}\.invalid$/.test(type);
  const processes = () => ChromeUtils.getAllDOMProcesses().filter(p=>dedicated(p.remoteType));
  const rows = async () => (await ChromeUtils.requestProcInfo()).children.filter(row=>
    row.type==="webIsolated" && dedicated("webIsolated="+row.origin));
  const observe = subject => {
    const proc = subject.QueryInterface(Ci.nsIDOMProcessParent);
    if (dedicated(proc.remoteType)) created.add(proc.remoteType);
  };
  let generation = 0, requests = 0;
  function begin(policy) {
    const {version,digest} = policy.fixtures.v1;
    const id = ++generation;
    const adapter = new WindowPolicyProcess(policy.featureId,version,digest,()=>failures.push(id));
    owned.add(adapter);
    const messages = [];
    // Exercise the real pinned callback without publishing duplicate UI policies.
    const context = JSON.stringify({epoch:nonce,generation:id});
    const send = value=>adapter.activate(value,message=>{
      requests++;
      messages.push(message);
      return "{}";
    });
    const activation = ipc && id===1
      ? measureContextLimit(context,send).then(sample=>{ipc.startSize=sample;})
      : send(context);
    return {id,adapter,messages,activation};
  }
  async function start(policy) {
    const {id,adapter,messages,activation} = begin(policy);
    await activation;
    const expected = policy===find
      ? {type:"findbar-placement.register",placement:"top"}
      : {type:"back-button-visibility.register",visibility:"user-setting"};
    check(messages.length===1 && messages[0]===JSON.stringify(expected),"one pinned request "+id);
    const fresh = processes().filter(proc=>!active.has(proc));
    const proc = fresh[0];
    const prefix = policy===find ? "fh-" : "fh-back-";
    check(fresh.length===1 && proc.canSend && proc.remoteType.startsWith("webIsolated=https://"+prefix) &&
      proc.osPid>0 && proc.osPid!==pid && proc.childID>0 &&
      !children.some(c=>c.pid===proc.osPid || c.childID===proc.childID || c.remoteType===proc.remoteType),
      "distinct dedicated child "+id);
    const child = {generation:id,featureId:policy.featureId,pid:proc.osPid,
      childID:proc.childID,remoteType:proc.remoteType};
    children.push(child);
    active.set(proc,{adapter,child});
  }
  async function refuse(policy,label) {
    const {adapter,messages,activation} = begin(policy);
    let reason;
    try { await activation; } catch (error) {
      reason=error.message;
      quotaDetails(error,"Window policy process limit");
    }
    check(reason==="Window policy process limit" && messages.length===0,label+" refused without a request");
    await adapter.deactivate();
    owned.delete(adapter);
  }
  async function inspect(label,expected) {
    const info = await rows();
    const live = processes();
    samples.push({label,live:live.length,rows:info.length,created:created.size,requests});
    check(live.length===expected && active.size===expected && info.length===expected &&
      created.size===children.length && children.every(c=>created.has(c.remoteType)) &&
      requests===children.length && !failures.length && idle(),label+" exact launches, live children and requests");
    for (const [proc,{adapter,child}] of active) {
      const row = info.find(p=>p.pid===child.pid);
      check(live.includes(proc) && proc.canSend && proc.osPid===child.pid &&
        proc.childID===child.childID && proc.remoteType===child.remoteType &&
        row?.childID===child.childID && "webIsolated="+row.origin===child.remoteType &&
        row.windows.length===0 && adapter.health()==="v1" &&
        await proc.getExistingActor("NRWindowPolicyProcess").sendQuery("Health")==="v1",
        label+" live headless row and health "+child.generation);
    }
  }
  async function stop(proc) {
    const {adapter} = active.get(proc);
    await adapter.deactivate();
    owned.delete(adapter);
    active.delete(proc);
  }
  function recoveryAvailable() {
    const menu = win.document.getElementById("floorp-feature-recovery");
    menu.querySelector("menupopup").dispatchEvent(new win.Event("popupshowing",{bubbles:true}));
    return !menu.hidden && !win.document.getElementById("floorp-feature-recovery-startup").disabled;
  }
  function exerciseCore() {
    const browser = win.gBrowser;
    const before = browser.selectedTab;
    const tab = browser.addTab("about:blank",{inBackground:true,
      triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()});
    try {
      browser.selectedTab = tab;
      check(recoveryAvailable() && browser.selectedTab===tab,
        "Core tab and startup bypass available at capacity");
    } finally {
      browser.selectedTab = before;
      browser.removeTab(tab,{animate:false});
    }
    check(browser.selectedTab===before && !before.hidden,"original tab restored at capacity");
  }
  const now = ()=>ChromeUtils.now();
  // Keep the same twelve pinned children for both runs. Process deltas
  // include background work and the adapter's normal heartbeat.
  async function compareHealth() {
    const peers = Array.from(active,([proc,{child}])=>({proc,child}));
    async function usage() {
      const parent = await ChromeUtils.requestProcInfo();
      if (parent.pid!==pid) throw new Error("wrong Health parent");
      return [parent,...peers.map(({proc,child})=>{
        const row = parent.children.find(p=>p.pid===child.pid);
        if (!proc.canSend || row?.childID!==child.childID || row.windows.length ||
          row.type!=="webIsolated" || "webIsolated="+row.origin!==child.remoteType) {
          throw new Error("Health child changed");
        }
        return row;
      })];
    }
    const browser = win.gBrowser;
    const before = browser.selectedTab;
    const tab = browser.addTab("about:blank",{inBackground:true,
      triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()});
    try {
      for (const width of [1,limit]) {
        const targets = peers.slice(0,width);
        const sample = {width,pids:targets.map(t=>t.child.pid)};
        ipc.samples.push(sample);
        const senders = targets.map(({proc})=>{
          const actor = proc.getExistingActor("NRWindowPolicyProcess");
          return ()=>actor.sendQuery("Health");
        });
        const start = await usage();
        Object.assign(sample,await measureHealth(senders,rounds,now,limits.healthMs,async completed=>{
          // Programmatic selection and popup construction with queries in flight.
          // This measures neither physical input nor time to paint.
          const selected = now();
          browser.selectedTab = tab;
          sample.selectedMs = now()-selected;
          const menu = now();
          check(recoveryAvailable() && browser.selectedTab===tab && !completed(),
            width+" Health lanes outstanding during tab and recovery menu operations");
          sample.menuMs = now()-menu;
          await new Promise(resolve=>Services.tm.dispatchToMainThread(resolve));
          sample.nextTurnMs = now()-selected;
          sample.completedAtNextTurn = completed();
          check(browser.selectedTab===tab && sample.nextTurnMs<=limits.tabSwitchMs,
            width+" Health lanes and next main-thread turn within tab switch limit");
        }));
        const end = await usage();
        const delta = (a,b)=>Number.isFinite(a) && Number.isFinite(b) ? b-a : null;
        sample.processes = start.map((row,i)=>({
          pid:row.pid,targeted:sample.pids.includes(row.pid),
          cpuTimeDeltaNs:delta(row.cpuTime,end[i].cpuTime),
          memoryDeltaBytes:delta(row.memory,end[i].memory),
        }));
        check(sample.completed===width*rounds && sample.maxMs<=limits.healthMs &&
          active.size===limit && !failures.length && idle(),
          width+" Health lanes complete with same twelve children and no automatic hosts");
        browser.selectedTab = before;
        check(browser.selectedTab===before && !before.hidden,"Health original tab restored");
      }
    } finally {
      browser.selectedTab = before;
      browser.removeTab(tab,{animate:false});
    }
  }
  // This is independent Core load. The real policy children above do not
  // supply these lifecycles, registrations, epochs or broker callbacks.
  const hostCount = 12, batch = 128, capacity = hostCount*batch;
  let previousBurstEnd;
  async function underPressure(label,explicit,stopChildren) {
    const sample = {label,source:"M0ModuleHost with test-supplied lifecycles",
      policyChildren:processes().length,explicit,admitted:0,released:0,stopped:0,refusals:[],quota:[]};
    pressure.push(sample);
    const units = [], handles = [], held = new Set();
    const resources = ()=>units.reduce((sum,u)=>sum+u.host.scope.resourceCount,0);
    function refused(action,expected) {
      let reason;
      try { action(); } catch (error) {
        reason=error.message;
        if(expected!=="resource scope revoked") sample.quota.push(quotaDetails(error,expected));
      }
      if (reason!==expected) throw new Error(label+" expected "+expected);
      sample.refusals.push(reason);
    }
    try {
      check(sample.policyChildren===limit && !activeM0DeadlineTimersForTests(),
        label+" all real policy slots occupied before independent Core load");
      // A peer that never used a slot distinguishes the Core ceiling from
      // a generation's own ceiling. All thirteen use the same Gecko module.
      for (let i=0;i<=hostCount;i++) {
        const epoch = "pressure-"+nonce+"-"+label+"-"+i;
        const unit = {calls:0};
        const broker = (owner,generation,json,windowId)=>{
          if (owner!==epoch || generation!==1 || json!=="{}" || windowId!==null) {
            throw new Error("wrong pressure callback owner");
          }
          unit.calls++;
          sample.admitted++;
          return "{}";
        };
        unit.clock=now;
        unit.host = new M0ModuleHost(epoch,1,"pressure-fixture","",broker,()=>unit.clock());
        units.push(unit);
        await unit.host.start([],{
          activate(_context,send) { unit.send=send; },
          attachWindow() { throw new Error("unexpected pressure attachment"); },
          health() { return "pressure"; },
          deactivate() { sample.stopped++; },
        });
      }
      // Wait for the actual rolling window to expire before asserting a
      // complete refill. No clock substitution or reset of shared counters.
      if (previousBurstEnd!==undefined) {
        await until(()=>now()-previousBurstEnd>=1000,"Core request window expiry");
        sample.sinceLastBurstMs=now()-previousBurstEnd;
      }
      const full = units.slice(0,hostCount), peer = units[hostCount];
      const started = now();
      for (const unit of full) {
        for (let i=0;i<batch;i++) {
          unit.send("{}");
          const slot=handles.length;
          handles.push(unit.host.scope.register(()=>{
            if (!held.delete(slot)) throw new Error("duplicate pressure cleanup");
            sample.released++;
          }));
          held.add(slot);
        }
      }
      refused(()=>full[0].send("{}"),"broker request limit");
      refused(()=>peer.send("{}"),"Core broker request limit");
      refused(()=>full[0].host.scope.register(()=>{}),"generation resource limit");
      refused(()=>peer.host.scope.register(()=>{}),"Core resource limit");
      check(sample.quota.length===4,label+" owner and Core refusal codes, retry flags and delays");
      previousBurstEnd=now();
      sample.burstMs=previousBurstEnd-started;
      sample.resources=resources();
      check(sample.burstMs<1000 && sample.admitted===capacity && sample.resources===capacity &&
        held.size===capacity && !peer.calls && !peer.host.scope.resourceCount &&
        full.every(u=>u.calls===batch && u.host.scope.resourceCount===batch),
        label+" one synchronous 12 x 128 burst and four distinct refusals");
      // Test a full generation and an idle peer. Only one synthetic
      // caller's local clock changes. All twelve policy children stay live.
      sample.clockRefusals=[];
      for (const caller of [full[0],peer]) {
        for (const timing of [()=>NaN,()=>Infinity,()=>{throw new Error("private trial clock");}]) {
          caller.clock=timing;
          let refusal;
          try { caller.send("{}"); } catch(error) {
            refusal={code:error.code,retryable:error.retryable,delay:"retryAfterMs" in error};
            check(error.message==="broker clock unavailable" && refusal.code==="RATE_LIMITED" &&
              refusal.retryable===false && !refusal.delay,label+" invalid timing yields only a bounded refusal");
          } finally { caller.clock=now; }
          check(refusal && !peer.calls && full[0].calls===batch && sample.admitted===capacity &&
            processes().length===limit,label+" invalid local timing cannot spend a shared request");
          sample.clockRefusals.push(refusal);
        }
      }
      const coreStart=now();
      exerciseCore();
      sample.coreMs=now()-coreStart;
      sample.childStopMs=await stopChildren();
      sample.remainingChildren=processes().length;
      check(resources()===capacity && held.size===capacity && !sample.released,
        label+" real children retired with all independent registrations still held");

      const cleanupStart=now();
      if (explicit) {
        await Promise.all(handles.map(handle=>handle.dispose()));
        check(!resources() && !held.size && sample.released===capacity,
          label+" explicit disposal returns every slot before host stop");
      }
      const reports=await Promise.all(units.map(u=>u.host.stop("pressure-complete")));
      sample.cleanupMs=now()-cleanupStart;
      sample.remainingResources=resources();
      check(reports.every(r=>!r.timedOut && !r.errors.length && !r.pendingTasks && !r.pendingResources) &&
        !sample.remainingResources && !held.size && sample.released===capacity &&
        sample.stopped===units.length && !activeM0DeadlineTimersForTests(),
        label+" stop releases all scopes and deadlines exactly once");
      refused(()=>full[0].send("{}"),"resource scope revoked");
    } finally {
      await Promise.allSettled(units.map(u=>u.host.stop("pressure-cleanup")));
    }
  }
  // Successful sequential IPC consumes no pending-query slots. Keep the
  // logical windows alive to exercise the separate retained scope limit.
  async function checkLiveScopes() {
    await until(()=>now()-previousBurstEnd>=1000,"pressure burst expired");
    const {version,digest}=find.fixtures.v1;
    const id=++generation;
    let published=0,forwarded=0;
    const policy=new WindowPolicyProcess(find.featureId,version,digest,()=>failures.push(id));
    owned.add(policy);
    const send=policy.attachWindow.bind(policy);
    policy.attachWindow=async context=>{
      forwarded++;
      await send(context);
    };
    const host=new M0ModuleHost(nonce,id,digest,"",(epoch,generation,json,windowId)=>{
      if(epoch!==nonce || generation!==id || windowId!==null ||
        JSON.parse(json).type!=="findbar-placement.register") throw new Error("unexpected live scope registration");
      published++;
      return "{}";
    },now);
    const sample=ipc.scopes={generation:id,syntheticIds:true};
    const count=()=>host.scopeDiagnosticsForTests.childScopes;
    try {
      await host.start([],policy);
      const child=processes()[0];
      check(processes().length===1 && child.canSend && child.osPid>0 && child.osPid!==pid &&
        published===1 && !count(),"dedicated Findbar generation for retained scope test");
      sample.pid=child.osPid;
      const started=now();
      for(let i=0;i<128;i++){
        if(!await host.attachWindow("scope-"+i)) throw new Error("live scope attachment retired");
      }
      sample.fillMs=now()-started;
      sample.full=count();
      let reason;
      try { await host.attachWindow("excess"); } catch (error) { reason=error.message; }
      sample.forwardedAtLimit=forwarded;
      check(reason==="generation window scope limit" && count()===128 && forwarded===128,
        "129th live logical window rejected before IPC");
      exerciseCore();
      check(await host.attachWindow("scope-0") && count()===128 && forwarded===129,
        "same window does not consume another slot at capacity");
      const detached=await host.detachWindow("scope-0");
      sample.detached=count();
      check(!detached.timedOut && !detached.errors.length && count()===127 &&
        await host.attachWindow("replacement") && forwarded===130 && count()===128,
        "confirmed detach admits exactly one replacement");
      sample.refilled=count();
      const stopping=now();
      const report=await host.stop("live-scope-limit");
      sample.stopMs=now()-stopping;
      sample.remaining=count();
      check(!report.timedOut && !report.errors.length && !count() && !failures.length &&
        !activeM0DeadlineTimersForTests(),"retained scopes return to baseline on stop");
      await until(async()=>!child.canSend && !processes().length && !(await rows()).length,"scope child exit");
      check(idle() && recoveryAvailable() && published===1,"Core recovery after scope pressure");
    } finally {
      await host.stop("scope-cleanup");
      owned.delete(policy);
    }
  }
  // The real test host uses its catalog, journal, process, broker, window
  // registry and disable path. Only the competing traffic is synthetic.
  async function checkRegistrationPressure() {
    const {createFeatureHostForTests}=load("FeatureHost");
    const {observeFindbarPlacement}=load("FindbarPlacement");
    const proto=WindowPolicyProcess.prototype, activate=proto.activate;
    const samples=ipc.registrations=[];
    ipc.registrationSource="Findbar Start reply, one per dedicated child. Other slots held by Core test hosts.";
    let last=now();
    check(idle() && !processes().length && prefs.getBoolPref("nora.dev.findbar_placement_process") &&
      !prefs.getBoolPref("nora.dev.findbar_placement_feature",false),"isolated Findbar test roots only");
    for (const [spare,canPublish] of [[false,false],[true,true],[true,false]]) {
      const units=[], values=[];
      const sample={spare,canPublish,replies:0,syntheticRequests:0,syntheticResources:capacity-Number(canPublish),
        released:0,refusal:null,refusalDetails:null,values};
      samples.push(sample);
      const unsubscribe=observeFindbarPlacement(win,value=>values.push(value));
      let session,proc,completed=false;
      const held=()=>units.reduce((n,u)=>n+u.host.scope.resourceCount,0);
      const refused=(fn,reason)=>{
        let rejection;
        try { fn(); } catch(error) { rejection=error.message; }
        check(rejection===reason,"independent peer refused at "+reason);
      };
      try {
        for(let i=0;i<=hostCount;i++) {
          const unit={};
          unit.host=new M0ModuleHost(nonce,++generation,"competing-fixture","",()=>{
            sample.syntheticRequests++;
            return "{}";
          },now);
          units.push(unit);
          await unit.host.start([],{
            activate(_,send){ unit.charge=()=>send("{}"); },
            attachWindow(){ throw new Error("unexpected synthetic window"); },
            health(){return "fixture";},deactivate(){},
          });
          for(let j=0;j<batch && i*batch+j<sample.syntheticResources;j++){
            unit.host.scope.register(()=>sample.released++);
          }
        }
        const lanes=units.slice(0,hostCount).map(u=>u.charge),peer=units[hostCount];
        // Prior attempts keep their charges for a real rolling second.
        await until(()=>now()-last>=1000,"earlier registration charges expired");
        proto.activate=function(context,send) {
          return activate.call(this,context,json=>{
            if (++sample.replies!==1) throw new Error("duplicate Start registration");
            const live=processes();
            proc=live[0];
            check(live.length===1 && proc.canSend && proc.osPid>0 && proc.osPid!==pid &&
              proc.childID>0 && this.digest===find.fixtures.v1.digest &&
              proc.getExistingActor("NRWindowPolicyProcess"),"verified Findbar reply from dedicated child");
            sample.pid=proc.osPid;
            sample.childID=proc.childID;
            const start=now();
            try { return dispatchFindbarReply(lanes,json,send,spare); }
            catch(error){
              if(error?.message!=="Core broker request limit") throw error;
              sample.refusalDetails=quotaDetails(error,"Core broker request limit");
              sample.refusal=error.message;
              throw error;
            }
            finally { last=now(); sample.burstMs=last-start; }
          });
        };
        session=await createFeatureHostForTests(find,true,undefined,false,{onlyWindowsForTests:[win]});
        proto.activate=activate;
        const host=session.host;
        sample.state=host.recoveryStatus;
        const counters=host.brokerRefusalsForTests;
        check(counters?.rateLimited===Number(!spare) &&
          counters.quotaExceeded===Number(spare && !canPublish),
          "only the charged generation reports the matching refusal");
        sample.counters={...counters};
        counters.rateLimited=999;
        check(host.brokerRefusalsForTests.rateLimited===Number(!spare) &&
          !JSON.stringify(host.diagnostics).includes("rateLimited"),
          "broker summary is detached and absent from the journal");
        const initial=host.runningScopeDiagnosticsForTests;
        check(sample.replies===1 && sample.syntheticRequests===capacity-Number(spare) &&
          sample.burstMs<1000 && held()===sample.syntheticResources && host.evaluationCountForTests===1 &&
          initial.resources===Number(canPublish) && initial.childScopes===Number(canPublish) &&
          !initial.pendingTasks && !initial.taskFailures,"one Findbar reply at the exact shared ceiling");
        if (canPublish) {
          check(sample.state==="active" && !sample.refusal && host.windowIdForTests(win) &&
            JSON.stringify(values)==='[null,"top"]' &&
            await proc.getExistingActor("NRWindowPolicyProcess").sendQuery("Health")==="v1",
            "last broker and cleanup slots publish one real Findbar placement");
        } else if (spare) {
          const commit=session.committedPendingPublishRecordForTests();
          const terminal=host.diagnostics;
          sample.failure=host.lastActivationFailureForTests;
          check(sample.state==="quarantined" && !sample.refusal && !host.runningLifecycleForTests &&
            JSON.stringify(values)==='[null]',"accepted registration has no visible effect without cleanup capacity");
          check(commit?.lastOutcome?.status==="committed_pending_publish" &&
            terminal.lastOutcome?.status==="failed_quarantined" && !terminal.pending &&
            commit.lastOutcome.txId===terminal.lastOutcome.txId &&
            JSON.stringify(commit.attempt)===JSON.stringify(terminal.attempt) &&
            JSON.stringify(terminal.attempt?.attemptedDigests)===JSON.stringify([find.fixtures.v1.digest]),
            "one committed transaction quarantined without a second attempt");
          check(sample.failure==="resource-limit","Core identifies exhausted publication capacity");
        } else {
          check(sample.refusalDetails?.code==="RATE_LIMITED","real registration carries a bounded retry delay");
          check(sample.state==="quarantined" && sample.refusal==="Core broker request limit" &&
            host.lastActivationFailureForTests==="registration" && !host.runningLifecycleForTests &&
            JSON.stringify(values)==='[null]',"saturated broker quarantines before publication");
        }
        refused(peer.charge,"Core broker request limit");
        refused(()=>peer.host.scope.register(()=>{}),"Core resource limit");
        exerciseCore();
        if (canPublish) {
          const result=await host.disable("uv18-disable",host.diagnostics.stateRevision);
          check(result.status==="succeeded" && host.recoveryStatus==="disabled" &&
            JSON.stringify(values)==='[null,"top",null]',"disable retires Findbar while both limits are full");
          peer.host.scope.register(()=>sample.released++);
          refused(()=>peer.host.scope.register(()=>{}),"Core resource limit");
        }
        sample.retiredMs=now()-last;
        refused(peer.charge,"Core broker request limit");
        check(held()===capacity && sample.released===0 && !host.runningLifecycleForTests &&
          !host.runningScopeDiagnosticsForTests.resources && !host.runningScopeDiagnosticsForTests.childScopes &&
          !activeM0DeadlineTimersForTests(),"retirement releases exactly the real owner's slots before rate refill");
        await until(async()=>!proc.canSend && !processes().length && !(await rows()).length,"registration child exit");
        completed=true;
      } finally {
        proto.activate=activate;
        unsubscribe();
        const reports=await Promise.all([...units.map(u=>u.host.stop("registration-cleanup")),
          ...(session?[session.cleanup()]:[])]);
        if(completed) check(reports.every(r=>!r.timedOut && !r.errors.length && !r.pendingTasks && !r.pendingResources) &&
          !held() && sample.released===capacity && !activeM0DeadlineTimersForTests(),
          "shared scope registrations cleaned up exactly once");
      }
    }
    check(m0PayloadEvaluationsForTests()===3 && recoveryAvailable() && !failures.length &&
      new Set(samples.map(sample=>sample.childID)).size===3,"three independent registration trials and Core recovery");
  }
  async function concurrentRegistrations(actorProto) {
    const {createFeatureHostForTests}=load("FeatureHost");
    const {observeFindbarPlacement}=load("FindbarPlacement");
    const prior=m0PayloadEvaluationsForTests();
    check(prior===(ipc?3:0) && !processes().length && !activeM0DeadlineTimersForTests(),
      "no previous child or lifecycle deadline before concurrent starts");
    // Existing tests may have charged the same rolling Core window.
    const last=ipc?now():previousBurstEnd;
    await until(()=>now()-last>=1000,"previous broker charges expired");
    const gate=Promise.withResolvers();
    const byContext=new Map(), sessions=[];
    const encoder=new win.TextEncoder();
    const descriptor=Object.getOwnPropertyDescriptor(actorProto,"sendQuery");
    const sendQuery=actorProto.sendQuery;
    const proto=WindowPolicyProcess.prototype, activate=proto.activate;
    const unsubscribe=observeFindbarPlacement(win,value=>burst.values.push(value));
    const peer=new M0ModuleHost(nonce,++generation,"peer","",()=>{
      burst.peerCalls++;
      return "{}";
    },now);
    let probe, started, completed=false;
    function observeStart(op,...args) {
      const result=sendQuery.call(this,op,...args);
      if(op!=="Start" || this.name!=="NRWindowPolicyProcess" ||
        !/^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/.test(this.manager?.remoteType)) return result;
      const context=args[0].context;
      return result.then(async reply=>{
        const proc=this.manager;
        check(proc.canSend && proc.osPid===reply.pid && reply.pid!==pid &&
          proc.childID>0 && reply.remoteType===proc.remoteType && reply.digest===find.fixtures.v1.digest &&
          reply.health==="v1" && !byContext.has(context) && byContext.size<limit &&
          !burst.children.some(c=>c.pid===reply.pid || c.childID===proc.childID),
          "unique real Start reply "+byContext.size);
        const child={pid:reply.pid,childID:proc.childID,
          replyCloneBytes:new win.StructuredCloneHolder("FeatureHost QA",null,reply).dataSize};
        burst.children.push(child);
        byContext.set(context,child);
        // Pause only delivery in the parent. Original lifecycle deadlines
        // still apply to every generation, including the first to reply.
        if (byContext.size===limit) {
          check(!burst.deliveries,"all twelve replies outstanding before broker dispatch");
          gate.resolve();
        }
        await gate.promise;
        return reply;
      });
    }
    try {
      await peer.start([],{
        activate(_,send){probe=()=>send("{}");},
        attachWindow(){throw new Error("unexpected peer window");},
        health(){return "peer";},deactivate(){},
      });
      Object.defineProperty(actorProto,"sendQuery",{configurable:true,writable:true,value:observeStart});
      proto.activate=function(context,send) {
        return activate.call(this,context,json=>{
          const child=byContext.get(context);
          if(!child || child.sample || byContext.size!==limit) throw new Error("unmatched registration");
          started??=now();
          const {reply,sample}=burstFindbarRegistration(json,send,encoder);
          child.sample=sample;
          if(++burst.deliveries===limit) {
            try { probe(); } catch(error) {
              if(error?.message!=="Core broker request limit") throw error;
              burst.peerDetails=quotaDetails(error,"Core broker request limit");
              burst.peerRefusal=error.message;
            }
            check(burst.peerRefusal==="Core broker request limit" && !burst.peerCalls,
              "fresh peer refused after twelve real and 1524 synthetic charges");
            exerciseCore();
            burst.burstMs=now()-started;
            check(burst.burstMs<1000,"Core usable inside the same rolling window");
          }
          return reply;
        });
      };
      const results=await Promise.allSettled(Array.from({length:limit},async (_,i)=>{
        // One host publishes. The others share the rate limit but cannot
        // compete for the same presentation in the normal window.
        sessions[i]=await createFeatureHostForTests(find,true,undefined,false,
          i?{excludeWindowsForTests:true}:{onlyWindowsForTests:[win]});
      }));
      for(const result of results) if(result.status==="rejected") throw result.reason;
      check(burst.deliveries===limit && m0PayloadEvaluationsForTests()===prior+limit &&
        JSON.stringify(burst.values)==='[null,"top"]' &&
        sessions.every(({host},i)=>host.recoveryStatus==="active" && host.evaluationCountForTests===1 &&
          host.runningScopeDiagnosticsForTests.resources===Number(i===0) &&
          host.runningScopeDiagnosticsForTests.childScopes===Number(i===0)),
        "twelve independent activations and a single visible policy");
      const live=processes(), info=await rows();
      check(live.length===limit && info.length===limit,"twelve dedicated processes remain");
      for(const child of burst.children) {
        const proc=live.find(p=>p.childID===child.childID);
        const row=info.find(p=>p.pid===child.pid);
        check(proc?.canSend && proc.osPid===child.pid && row?.childID===child.childID &&
          "webIsolated="+row.origin===proc.remoteType && !row.windows.length &&
          await proc.getExistingActor("NRWindowPolicyProcess").sendQuery("Health")==="v1",
          "headless child healthy after registration burst "+child.childID);
      }
      const stopping=now();
      const outcomes=await Promise.all(sessions.map(({host},i)=>
        host.disable("uv18-burst-"+i,host.diagnostics.stateRevision)));
      burst.disableMs=now()-stopping;
      check(outcomes.every(r=>r.status==="succeeded") &&
        sessions.every(({host})=>host.recoveryStatus==="disabled" &&
          !host.runningScopeDiagnosticsForTests.resources && !host.runningScopeDiagnosticsForTests.childScopes) &&
        JSON.stringify(burst.values)==='[null,"top",null]',"all twelve hosts disabled without duplicate UI");
      await until(async()=>!processes().length && !(await rows()).length,"concurrent child exits");
      completed=true;
    } finally {
      gate.resolve();
      proto.activate=activate;
      if(descriptor) Object.defineProperty(actorProto,"sendQuery",descriptor);
      else delete actorProto.sendQuery;
      unsubscribe();
      const reports=await Promise.all([peer.stop("peer cleanup"),...sessions.filter(Boolean).map(s=>s.cleanup())]);
      if(completed) check(reports.every(r=>!r.errors.length && !r.timedOut && !r.pendingTasks && !r.pendingResources) &&
        !activeM0DeadlineTimersForTests() && recoveryAvailable(),"concurrent starts return to Core baseline");
    }
  }
  // Use separate generations after all capacity samples. Only delivery of
  // a verified native reply is held. Health and Stop continue over IPC.
  async function checkLateReply(actorProto, op) {
    const sample={op,deliveries:0};
    lateReplies.push(sample);
    const {version,digest}=find.fixtures.v1;
    const windowId="deadline-window";
    const registration=JSON.stringify({type:"findbar-placement.register",placement:"top"});
    function create() {
      const id=++generation;
      const policy=new WindowPolicyProcess(find.featureId,version,digest,()=>failures.push(id));
      const unit={id,policy,registrations:0};
      unit.host=new M0ModuleHost(nonce,id,digest,"",(epoch,owner,json,window)=>{
        unit.registrations++;
        if(epoch!==nonce || owner!==id || json!==registration || window!==null) {
          throw new Error("unexpected deadline registration");
        }
        return "{}";
      },now);
      return unit;
    }
    const old=create(), next=create();
    const captured=Promise.withResolvers(), release=Promise.withResolvers();
    const descriptor=Object.getOwnPropertyDescriptor(actorProto,"sendQuery");
    const send=actorProto.sendQuery;
    const method=op==="Start"?"activate":"attachWindow";
    const invoke=old.policy[method].bind(old.policy);
    let started, actor, child, rejected, lateSend;
    old.policy[method]=(context,request)=>{
      lateSend=request;
      const pending=invoke(context,request);
      rejected=pending.then(()=>false,()=>true);
      return pending;
    };
    const context=JSON.stringify({epoch:nonce,generation:old.id,...(op==="Attach" && {windowId})});
    function hold(name,...args) {
      const result=send.call(this,name,...args);
      if(name!==op || this.name!=="NRWindowPolicyProcess" ||
        (name==="Start"?args[0].context:args[0])!==context) return result;
      return result.then(async reply=>{
        if(actor) throw new Error("duplicate lifecycle reply");
        actor=this;
        child=this.manager;
        sample.capturedMs=now()-started;
        sample.pid=child.osPid;
        sample.childID=child.childID;
        check(child.canSend && /^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/.test(child.remoteType) &&
          (op==="Attach" ? reply===true :
            reply.pid===sample.pid && reply.remoteType===child.remoteType && reply.health===version &&
            reply.digest===digest && reply.request===registration),op+" real reply before delivery");
        captured.resolve();
        await release.promise;
        sample.deliveredMs=now()-started;
        sample.deliveries++;
        return reply;
      });
    }
    async function stop(unit) {
      const report=await unit.host.stop("deadline trial");
      check(!report.timedOut && !report.errors.length && !report.pendingTasks && !report.pendingResources &&
        !unit.host.scopeDiagnosticsForTests.childScopes && !unit.host.lifecycleForTests,
        op+" retired generation "+unit.id);
      await until(async()=>!processes().length && !(await rows()).length,"deadline child exit");
    }
    try {
      Object.defineProperty(actorProto,"sendQuery",{configurable:true,writable:true,value:hold});
      if(op==="Attach") await old.host.start([],old.policy);
      started=now();
      const pending=op==="Start" ? old.host.start([],old.policy) : old.host.attachWindow(windowId);
      const outcome=pending.then(()=>false,error=>isLifecycleDeadline(error));
      check(await Promise.race([captured.promise.then(()=>true),outcome.then(()=>false)]),
        op+" captured before Core settled");
      const info=await rows();
      check(info.length===1 && info[0].pid===sample.pid && info[0].childID===sample.childID &&
        !info[0].windows.length && activeM0DeadlineTimersForTests()===1 &&
        await actor.sendQuery("Health")===version,op+" live dedicated child while reply held");
      exerciseCore();
      sample.deadline=await outcome;
      sample.expiredMs=now()-started;
      // In particular, Attach has failed but its window is still live.
      // The expired callback must already be fenced before host.stop().
      let refused=false;
      try { lateSend(registration); } catch { refused=true; }
      check(sample.deadline && !sample.deliveries && refused && old.registrations===Number(op==="Attach"),
        op+" Core deadline rejects a retained request before release");
      await stop(old);
      sample.actorRejected=false;
      try { await actor.sendQuery("Health"); } catch { sample.actorRejected=true; }
      await next.host.start([windowId],next.policy);
      const proc=processes()[0];
      sample.successorPid=proc.osPid;
      sample.successorChildID=proc.childID;
      check(!child.canSend && sample.actorRejected && next.registrations===1 &&
        next.host.scopeDiagnosticsForTests.childScopes===1,op+" replacement before release");
      release.resolve();
      sample.stale=await rejected;
      sample.registrations=old.registrations;
      sample.successorHealthy=processes().length===1 && next.registrations===1 &&
        next.host.scopeDiagnosticsForTests.childScopes===1 && next.host.health===version &&
        await proc.getExistingActor("NRWindowPolicyProcess").sendQuery("Health")===version;
      check(sample.stale && sample.deliveries===1 && sample.registrations===Number(op==="Attach") &&
        sample.successorHealthy,op+" late reply rejected without disturbing new generation");
      await stop(next);
      sample.remaining=activeM0DeadlineTimersForTests();
      check(!sample.remaining && !failures.length && recoveryAvailable(),op+" Core baseline restored");
    } finally {
      release.resolve();
      if(descriptor) Object.defineProperty(actorProto,"sendQuery",descriptor);
      else delete actorProto.sendQuery;
      await Promise.allSettled([old.host.stop("cleanup"),next.host.stop("cleanup")]);
    }
  }
  let actorProto;
  Services.obs.addObserver(observe,"ipc:content-created");
  Services.obs.addObserver(observe,"process-type-set");
  try {
    await inspect("baseline",0);
    for (let i=0;i<limit;i++) await start(find);
    await inspect("full",limit);
    actorProto=concurrent || late?
      Object.getPrototypeOf(active.keys().next().value.getExistingActor("NRWindowPolicyProcess")):null;
    if (ipc) await compareHealth();
    await refuse(back,"thirteenth across policies");
    const drainFirst = ()=>underPressure("initial",true,async()=>{
      await inspect("after refusal",limit);
      const first = active.keys().next().value;
      const started = now();
      await stop(first);
      await until(async()=>!first.canSend && processes().length===limit-1 &&
        (await rows()).length===limit-1,"first child exit");
      return now()-started;
    });
    if (ipc) {
      const first=active.keys().next().value;
      const {adapter,child}=active.get(first);
      const actor=first.getExistingActor("NRWindowPolicyProcess");
      const original=actor.sendQuery;
      const own=Object.getOwnPropertyDescriptor(actor,"sendQuery");
      const sends=[];
      try {
        Object.defineProperty(actor,"sendQuery",{configurable:true,value:function(op,...args){
          if(op==="Attach") sends.push(args[0].length);
          return original.call(this,op,...args);
        }});
        ipc.attachSize=await measureContextLimit(JSON.stringify({
          epoch:nonce,generation:child.generation,windowId:"size-control",
        }),value=>adapter.attachWindow(value));
        check(sends.length===1 && sends[0]===512 && first.canSend &&
          await actor.sendQuery("Health")==="v1" && recoveryAvailable(),
          "only the exact-limit Attach reaches the child at capacity");
      } finally {
        if(own) Object.defineProperty(actor,"sendQuery",own);
        else delete actor.sendQuery;
      }
      const attach = i=>adapter.attachWindow(JSON.stringify({
        epoch:nonce,generation:child.generation,windowId:"synthetic-"+i,
      }));
      ipc.attach = await withAttachmentPressure(actor,attach,drainFirst);
      check(!first.canSend && ipc.attach.stale===128,"saturated Attach cannot block Core, Health or Stop, or succeed after retirement");
    } else await drainFirst();
    await inspect("released",limit-1);
    // No await between these calls. The last slot is reserved but Gecko
    // has not returned its keep-alive to the adapter yet.
    const results = await Promise.allSettled([start(back),refuse(find,"eleven live plus one allocating")]);
    for (const result of results) if (result.status==="rejected") throw result.reason;
    await inspect("reused",limit);
    await underPressure("refill",false,async()=>{
      const started = now();
      for (const proc of active.keys()) await stop(proc);
      await until(async()=>!processes().length && !(await rows()).length,"all children exited");
      return now()-started;
    });
    await inspect("stopped",0);
    if (ipc) {
      // First remove the single-lane target, then the remaining eleven
      // alongside the Back replacement in the existing capacity trial.
      ipc.stops = pressure.map((s,i)=>({
        pids:(i ? children.slice(1) : children.slice(0,1)).map(c=>c.pid),
        elapsedMs:s.childStopMs,remainingChildren:s.remainingChildren,
      }));
    }

    // The mode is restored in the same turn. Neither an allocating child
    // nor a live child may use the earlier grant after this interruption.
    const pref = "nora.startup.mode";
    const savedMode = prefs.getStringPref(pref);
    const hadMode = prefs.prefHasUserValue(pref);
    for (const live of [false,true]) {
      let revoked = 0, published = 0;
      const {version,digest} = find.fixtures.v1;
      const policy = new WindowPolicyProcess(find.featureId,version,digest,()=>revoked++);
      owned.add(policy);
      const result = policy.activate(JSON.stringify({epoch:nonce,generation:++generation}),
        ()=>{ published++; return "{}"; }).then(()=>true,()=>false);
      if (live) check(await result && policy.health()==="v1" && published===1,
        "active child before runtime change");
      try {
        prefs.setStringPref(pref,"production");
      } finally {
        if (hadMode) prefs.setStringPref(pref,savedMode);
        else prefs.clearUserPref(pref);
      }
      check(prefs.getStringPref(pref)===savedMode && await result===live && revoked===1 &&
        published===Number(live),"single revocation with no late publication, live="+live);
      let unavailable = false;
      try { policy.health(); } catch { unavailable = true; }
      check(unavailable && await policy.attachWindow("{}").then(()=>false,()=>true),
        "restored permission cannot revive old child, live="+live);
      await policy.deactivate();
      owned.delete(policy);
      await until(async()=>!processes().length && !(await rows()).length,"retired process exited");
      check(idle() && revoked===1,"Core remains available after losing the runtime, live="+live);
    }
    if (ipc) {
      await checkLiveScopes();
      await checkRegistrationPressure();
    }
    if (concurrent) await concurrentRegistrations(actorProto);
  } finally {
    Services.obs.removeObserver(observe,"ipc:content-created");
    Services.obs.removeObserver(observe,"process-type-set");
    await Promise.allSettled(Array.from(owned,adapter=>adapter.deactivate()));
  }
  if (late) {
    for (const op of ["Start","Attach"]) await checkLateReply(actorProto,op);
  }
})().then(()=>finish({nonce,checks,children,samples,failures,pressure,...(ipc && {ipc}),...(burst && {burst}),...(late && {lateReplies})}),
          error=>finish({nonce,checks,children,samples,failures,pressure,...(ipc && {ipc}),...(burst && {burst}),...(late && {lateReplies}),error:String(error)}));
`;

async function run() {
  const { rounds, concurrent, late } = processLimitPlan(Deno.args);
  assertProcessRecoveryPlatform(Deno.build.os);
  const nonce = crypto.randomUUID();
  const dir = join(PROJECT_ROOT, "_dist", "feature-process-limit-" + nonce);
  const profile = join(dir, "profile");
  const path = join(dir, "trace.json");
  const port = reservePort();
  let server = reservePort();
  while (server === port) server = reservePort();
  await Deno.mkdir(dir, { mode: 0o700 });
  await writePrivateProfile(profile, port, server);
  // Leave security defaults and the assembly's startup mode intact.
  const userFile = join(profile, "user.js");
  const prefs = (await Deno.readTextFile(userFile)).split("\n")
    .filter((line) =>
      !line.startsWith('user_pref("security.') &&
      !line.startsWith('user_pref("nora.startup.mode"')
    );
  await Deno.writeTextFile(
    userFile,
    prefs.join("\n") + `
user_pref("dom.ipc.processPrelaunch.enabled",false);
user_pref("browser.tabs.warnOnClose",false);
${
      rounds || concurrent
        ? 'user_pref("nora.dev.findbar_placement_process",true);'
        : ""
    }
`,
  );
  const trace = await buildTrace(nonce, port, server);
  const buildID2 =
    (await Deno.readTextFile(join(PROJECT_ROOT, "_dist", "buildid2"))).trim();
  assert(buildID2);
  console.log(path);
  try {
    const launch = await launchFeatureBrowser(
      trace,
      profile,
      port,
      1,
      dir,
      trace.runtimeExpectedBuildId,
    );
    try {
      const pid = launch.root.pid;
      await launch.client.send("WebDriver:SetTimeouts", { script: 70000 });
      const { value } = await launch.client.sendWithTimeout(
        "WebDriver:ExecuteAsyncScript",
        {
          script: exercise,
          args: [{ pid, profile, nonce, buildID2, rounds, concurrent, late }],
        },
        75000,
      );
      trace.scenarios.push({
        pid,
        buildID2,
        environment: Deno.build.target,
        mode: "test",
        ...value,
      });
      assertEquals(value.nonce, nonce);
      assert(!value.error, value.error);
      assertEquals(value.children.length, 13);
      assertEquals(value.failures, []);
      if (late) assertLateReplies(value.lateReplies, pid);
      else assertEquals(value.lateReplies, undefined);
      assertEquals(
        value.samples.map((sample: { live: number }) => sample.live),
        [0, 12, 12, 11, 12, 0],
      );
      if (rounds) {
        const pids = value.children.map((child: { pid: number }) => child.pid);
        assertEquals(value.ipc.rounds, rounds);
        for (const sample of [value.ipc.startSize, value.ipc.attachSize]) {
          assertEquals(sample, {
            refusedUnits: 513,
            acceptedUnits: 512,
            refusal: { code: "QUOTA_EXCEEDED", retryable: false },
          });
        }
        assertEquals(value.ipc.attach, {
          sent: 129,
          held: 128,
          refused: 2,
          stale: 128,
        });
        const registrations = value.ipc.registrations;
        assertEquals(registrations.length, 3);
        for (const [index, sample] of registrations.entries()) {
          assert(sample.pid > 0 && sample.pid !== pid && sample.childID > 0);
          assertEquals(sample.replies, 1);
          assertEquals(sample.spare, index !== 0);
          assertEquals(sample.canPublish, index === 1);
          assertEquals(sample.syntheticRequests, index === 0 ? 1536 : 1535);
          assertEquals(sample.syntheticResources, index === 1 ? 1535 : 1536);
          assertEquals(sample.released, 1536);
          assertEquals(sample.state, index === 1 ? "active" : "quarantined");
          if (index === 2) assertEquals(sample.failure, "resource-limit");
          assertEquals(
            sample.refusal,
            index ? null : "Core broker request limit",
          );
          assertEquals(
            sample.refusalDetails,
            index ? null : quotaDetails(sample.refusalDetails, sample.refusal),
          );
          assertEquals(
            sample.values,
            index === 1 ? [null, "top", null] : [null],
          );
          assert(
            sample.burstMs >= 0 && sample.burstMs + sample.retiredMs < 1000,
          );
        }
        const scopes = value.ipc.scopes;
        assert(scopes.syntheticIds && scopes.pid > 0 && scopes.pid !== pid);
        assertEquals(
          [
            scopes.full,
            scopes.forwardedAtLimit,
            scopes.detached,
            scopes.refilled,
            scopes.remaining,
          ],
          [128, 128, 127, 128, 0],
        );
        assert(scopes.fillMs > 0 && scopes.stopMs >= 0);
        assertEquals(value.ipc.deadlineMs, smokeLimits.healthMs);
        assertEquals(value.ipc.samples.length, 2);
        for (const [index, sample] of value.ipc.samples.entries()) {
          const width = index === 0 ? 1 : 12;
          assertEquals(sample.width, width);
          assertEquals(sample.pids, pids.slice(0, width));
          assertEquals(sample.completed, width * rounds);
          assert(
            sample.elapsedMs > 0 && Number.isFinite(sample.repliesPerSecond),
          );
          assert(
            sample.p50Ms >= 0 && sample.p50Ms <= sample.p95Ms &&
              sample.p95Ms <= sample.maxMs &&
              sample.maxMs <= smokeLimits.healthMs,
          );
          assert(
            sample.selectedMs >= 0 && sample.menuMs >= 0 &&
              sample.nextTurnMs >= sample.selectedMs &&
              sample.nextTurnMs <= smokeLimits.tabSwitchMs,
          );
          assertEquals(sample.processes.map((p: { pid: number }) => p.pid), [
            pid,
            ...pids.slice(0, 12),
          ]);
        }
        assertEquals(value.ipc.stops[0].pids, pids.slice(0, 1));
        assertEquals(value.ipc.stops[1].pids, pids.slice(1));
      } else {
        assertEquals(value.ipc, undefined);
      }
      if (concurrent) {
        const trial = value.burst;
        assertEquals(trial.deliveries, 12);
        assertEquals(trial.children.length, 12);
        assertEquals(trial.peerRefusal, "Core broker request limit");
        assertEquals(
          trial.peerDetails,
          quotaDetails(trial.peerDetails, trial.peerRefusal),
        );
        assertEquals(trial.peerCalls, 0);
        assertEquals(trial.values, [null, "top", null]);
        assert(trial.burstMs >= 0 && trial.burstMs < 1000);
        assert(Number.isFinite(trial.disableMs) && trial.disableMs >= 0);
        const pids = new Set<number>(), ids = new Set<number>();
        const size = new TextEncoder().encode(JSON.stringify({
          type: "findbar-placement.register",
          placement: "top",
        })).length;
        for (const child of trial.children) {
          assert(child.pid > 0 && child.pid !== pid && child.childID > 0);
          pids.add(child.pid);
          ids.add(child.childID);
          assert(
            Number.isSafeInteger(child.replyCloneBytes) &&
              child.replyCloneBytes >= size,
          );
          assertEquals(child.sample, {
            exact: "unsupported broker request",
            over: "broker request too large",
            limit: "broker request limit",
            byteRefusal: { code: "QUOTA_EXCEEDED", retryable: false },
            rateRefusal: quotaDetails(
              child.sample.rateRefusal,
              "broker request limit",
            ),
            syntheticCharged: 127,
            registrationBytes: size,
            syntheticBytes: [8192, 8193],
          });
        }
        assertEquals(pids.size, 12);
        assertEquals(ids.size, 12);
      } else {
        assertEquals(value.burst, undefined);
      }
      assertEquals(value.pressure.length, 2);
      for (const [index, sample] of value.pressure.entries()) {
        assertEquals(sample.explicit, index === 0);
        assertEquals(sample.policyChildren, 12);
        assertEquals(sample.remainingChildren, index === 0 ? 11 : 0);
        assertEquals(sample.admitted, 1536);
        assertEquals(sample.resources, 1536);
        assertEquals(sample.released, 1536);
        assertEquals(sample.remainingResources, 0);
        assertEquals(sample.stopped, 13);
        assertEquals(sample.refusals, [
          "broker request limit",
          "Core broker request limit",
          "generation resource limit",
          "Core resource limit",
          "resource scope revoked",
        ]);
        assertEquals(
          sample.clockRefusals,
          Array(6).fill({
            code: "RATE_LIMITED",
            retryable: false,
            delay: false,
          }),
        );
        assertEquals(sample.quota.length, 4);
        for (const [i, fields] of sample.quota.entries()) {
          assertEquals(fields, quotaDetails(fields, sample.refusals[i]));
        }
        for (
          const ms of [
            sample.burstMs,
            sample.coreMs,
            sample.childStopMs,
            sample.cleanupMs,
          ]
        ) assert(Number.isFinite(ms) && ms >= 0);
        assert(sample.burstMs < 1000);
      }
      assert(value.pressure[1].sinceLastBurstMs >= 1000);
      await launch.client.executeScript(
        "Services.tm.dispatchToMainThread(() => Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit)); return true;",
      );
      launch.client.abort();
      assert(
        await settleWithin(launch.child.status, 30000),
        "orderly shutdown deadline",
      );
      assert((await launch.child.status).success, "orderly shutdown");
      for (const id of [...value.checks, "orderly shutdown"]) {
        trace.assertions.push({ id, detail: "process limit", passed: true });
      }
    } finally {
      await killBrowser(launch);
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
