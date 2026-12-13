// SPDX-License-Identifier: MPL-2.0

// FH-R09 / UV-18. Linux test assembly, one fresh normal profile, no Vite.
// deno run -A tools/src/feature_host_process_limit_acceptance.ts
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { settleWithin } from "./async_utils.ts";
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

const exercise = String.raw`
const {pid, profile, nonce, buildID2} = arguments[0];
const finish = arguments[arguments.length - 1];
const checks = [], children = [], samples = [], failures = [], pressure = [];
const limit = 12; // Trial limit for this adapter, not a release budget.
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
  const {M0ModuleHost,activeM0DeadlineTimersForTests} = load("M0ModuleHost");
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
    const activation = adapter.activate(JSON.stringify({epoch:nonce,generation:id}),message=>{
      requests++;
      messages.push(message);
      return "{}";
    });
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
    try { await activation; } catch (error) { reason=error.message; }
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
  function exerciseCore() {
    const browser = win.gBrowser;
    const before = browser.selectedTab;
    const tab = browser.addTab("about:blank",{inBackground:true,
      triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()});
    try {
      browser.selectedTab = tab;
      const menu = win.document.getElementById("floorp-feature-recovery");
      menu.querySelector("menupopup").dispatchEvent(new win.Event("popupshowing",{bubbles:true}));
      check(browser.selectedTab===tab && !menu.hidden &&
        !win.document.getElementById("floorp-feature-recovery-startup").disabled,
        "Core tab and startup bypass available at capacity");
    } finally {
      browser.selectedTab = before;
      browser.removeTab(tab,{animate:false});
    }
    check(browser.selectedTab===before && !before.hidden,"original tab restored at capacity");
  }
  // This is independent Core load. The real policy children above do not
  // supply these lifecycles, registrations, epochs or broker callbacks.
  const now = ()=>ChromeUtils.now();
  const hostCount = 12, batch = 128, capacity = hostCount*batch;
  let previousBurstEnd;
  async function underPressure(label,explicit,stopChildren) {
    const sample = {label,source:"M0ModuleHost with test-supplied lifecycles",
      policyChildren:processes().length,explicit,admitted:0,released:0,stopped:0,refusals:[]};
    pressure.push(sample);
    const units = [], handles = [], held = new Set();
    const resources = ()=>units.reduce((sum,u)=>sum+u.host.scope.resourceCount,0);
    function refused(action,expected) {
      let reason;
      try { action(); } catch (error) { reason=error.message; }
      if (reason!==expected) throw new Error(label+" expected "+expected+", received "+reason);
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
        unit.host = new M0ModuleHost(epoch,1,"pressure-fixture","",broker,now);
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
      previousBurstEnd=now();
      sample.burstMs=previousBurstEnd-started;
      sample.resources=resources();
      check(sample.burstMs<1000 && sample.admitted===capacity && sample.resources===capacity &&
        held.size===capacity && !peer.calls && !peer.host.scope.resourceCount &&
        full.every(u=>u.calls===batch && u.host.scope.resourceCount===batch),
        label+" one synchronous 12 x 128 burst and four distinct refusals");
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
  Services.obs.addObserver(observe,"ipc:content-created");
  Services.obs.addObserver(observe,"process-type-set");
  try {
    await inspect("baseline",0);
    for (let i=0;i<limit;i++) await start(find);
    await inspect("full",limit);
    await refuse(back,"thirteenth across policies");
    await underPressure("initial",true,async()=>{
      await inspect("after refusal",limit);
      const first = active.keys().next().value;
      const started = now();
      await stop(first);
      await until(async()=>!first.canSend && processes().length===limit-1 &&
        (await rows()).length===limit-1,"first child exit");
      return now()-started;
    });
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
  } finally {
    Services.obs.removeObserver(observe,"ipc:content-created");
    Services.obs.removeObserver(observe,"process-type-set");
    await Promise.allSettled(Array.from(owned,adapter=>adapter.deactivate()));
  }
})().then(()=>finish({nonce,checks,children,samples,failures,pressure}),
          error=>finish({nonce,checks,children,samples,failures,pressure,error:String(error)}));
`;

async function run() {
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
`,
  );
  const trace = await buildTrace(nonce, port, server);
  const buildID2 =
    (await Deno.readTextFile(join(PROJECT_ROOT, "_dist", "buildid2"))).trim();
  assert(buildID2);
  console.log(path);
  try {
    const launch = await launchBrowser(
      profile,
      port,
      1,
      dir,
      trace.runtimeExpectedBuildId,
    );
    try {
      trace.runtimeBuildId = launch.buildId;
      const pid = launch.root.pid;
      await launch.client.send("WebDriver:SetTimeouts", { script: 70000 });
      const { value } = await launch.client.sendWithTimeout(
        "WebDriver:ExecuteAsyncScript",
        { script: exercise, args: [{ pid, profile, nonce, buildID2 }] },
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
      assertEquals(
        value.samples.map((sample: { live: number }) => sample.live),
        [0, 12, 12, 11, 12, 0],
      );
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
