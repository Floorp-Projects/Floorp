// SPDX-License-Identifier: MPL-2.0

// UV-14 comparison, Linux test assembly only.
// deno run -A tools/src/feature_host_group_acceptance.ts
// This experiment owns its groups in Marionette. No shared production mode.
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { settleWithin } from "./async_utils.ts";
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

const observe = String.raw`
const {pid, profile, nonce, buildID2} = arguments[0];
const finish = arguments[arguments.length-1];
const checks = [];
const samples = [];
function check(ok, label) {
  if (!ok) throw new Error(label);
  checks.push(label);
}
async function until(test, label) {
  const deadline = Date.now()+8000;
  while (!await test()) {
    if (Date.now()>=deadline) throw new Error("timeout "+label);
    await new Promise(resolve=>setTimeout(resolve,25));
  }
}
(async()=>{
  const Ci = Components.interfaces;
  const dir = Services.dirsvc.get("ProfD",Ci.nsIFile);
  check(dir.path===profile && Services.appinfo.processID===pid,"owned browser and profile");
  const base = "resource://noraneko/modules/";
  const glue = base+"BrowserGlue.sys.mjs";
  check(Services.prefs.getStringPref("nora.startup.mode","")==="test" &&
    !Services.prefs.getBoolPref("nora.dev.allow_http_loader") &&
    !Services.prefs.getBoolPref("dom.ipc.processPrelaunch.enabled") &&
    Components.utils.isESModuleLoaded(glue) &&
    ChromeUtils.importESModule(base+"NoranekoConstants.sys.mjs").NoranekoConstants.buildID2===buildID2,
    "test assembly with HTTP loader and preallocation disabled");
  const win = Services.wm.getMostRecentWindow("navigator:browser");
  await until(()=>win.gBrowserInit?.delayedStartupFinished,"Core ready");
  const {featureRecovery} = ChromeUtils.importESModule(glue);
  const load = name=>ChromeUtils.importESModule(base+"feature-host/"+name+".sys.mjs");
  const { ResourceScope } = load("M0ModuleHost");
  const { publishFindbarPlacement, observeFindbarPlacement } = load("FindbarPlacement");
  const { publishBackButtonVisibility, observeBackButtonVisibility } = load("BackButtonVisibility");
  const ids = ["findbar-placement","back-button-visibility"];
  const diagnostics = ()=>featureRecovery.diagnostics().features.filter(f=>ids.includes(f.id));
  const clean = ()=>diagnostics().length===2 && diagnostics().every(f=>f.status==="disabled" && f.reason===null);
  check(clean(),"no ordinary host active");
  const current = {};
  const offA = observeFindbarPlacement(win, value=>current[ids[0]]=value);
  const offB = observeBackButtonVisibility(win, value=>current[ids[1]]=value);
  const requests = [
    {type:"findbar-placement.register",placement:"top"},
    {type:"back-button-visibility.register",visibility:"user-setting"},
  ];
  const alias="fh-group-"+nonce;
  const resource=Services.io.getProtocolHandler("resource").QueryInterface(Ci.nsIResProtocolHandler);
  dir.append("extensions");
  dir.append(alias);
  resource.setSubstitution(alias,Services.io.newFileURI(dir));
  const actorName = "FeatureGroupProbe";
  ChromeUtils.registerProcessActor(actorName,{
    remoteTypes:["webIsolated"],safeForUntrustedWebProcess:true,
    child:{esModuleURI:"resource://"+alias+"/FeatureGroupProbeChild.sys.mjs"},
  });
  const procs = ()=>ChromeUtils.getAllDOMProcesses();
  const groups = new Map();
  const leases = [];
  const exits = [];
  const release = async group=>{
    group.scope.revoke();
    const report = await group.scope.disposeAll(1500);
    check(!report.errors.length && !report.timedOut && !group.scope.resourceCount &&
      !group.scope.childCount && !group.scope.pendingTaskCount,group.kind+" registrations reclaimed");
  };
  // Route by observed childID only. No message names a suspected feature.
  const onExit = subject=>{
    const bag=subject.QueryInterface(Ci.nsIPropertyBag2);
    const group=groups.get(bag.get("childID"));
    if (!group || !bag.get("abnormal")) return;
    groups.delete(group.childID);
    group.cleanup = release(group);
    exits.push({pid:group.pid, affected:[...group.members], cause:null});
  };
  Services.obs.addObserver(onExit,"ipc:content-shutdown");
  async function launch(kind, members) {
    const origin="https://fh-group-"+kind+"-"+nonce+".invalid";
    const remoteType="webIsolated="+origin;
    const before = new Set(procs().map(p=>p.osPid));
    const keep=await ChromeUtils.ensureHeadlessContentProcess(remoteType);
    leases.push(keep);
    const proc=keep.domProcess;
    const {osPid,childID}=proc;
    const group={kind,pid:osPid,childID,proc,members,scope:new ResourceScope()};
    const row = async()=> (await ChromeUtils.requestProcInfo()).children.find(p=>p.pid===osPid);
    group.row = row;
    group.dedicated = record=>{
      const matches = procs().filter(p=>p.remoteType===remoteType || p.childID===childID || p.osPid===osPid);
      return record?.type==="webIsolated" && record.origin===origin && record.childID===childID &&
        record.windows.length===0 && !before.has(osPid) && osPid>0 && childID>0 && osPid!==pid &&
        matches.length===1 && matches[0]===proc && keep.domProcess===proc && proc.canSend &&
        proc.childID===childID && proc.osPid===osPid && proc.remoteType===remoteType;
    };
    check(group.dedicated(await row()),kind+" new process with no tabs");
    groups.set(childID,group);
    const actor=group.actor=proc.getActor(actorName);
    const reply=await actor.sendQuery("Activate");
    check(reply.pid===osPid && reply.isolated && reply.requests.length===members.length,
      kind+" pinned policies in distinct null-principal compartments");
    for (const [i,id] of members.entries()) {
      const msg=reply.requests[i];
      check(msg===JSON.stringify(requests[ids.indexOf(id)]),kind+" expected "+id+" request");
      const request=JSON.parse(msg);
      const dispose=id===ids[0] ? publishFindbarPlacement(win,request.placement)
        : publishBackButtonVisibility(win,request.visibility);
      group.scope.child(id).register(dispose);
    }
    return group;
  }
  async function compare(shared) {
    const active = shared ? [await launch("shared",ids)]
      : [await launch("find",[ids[0]]),await launch("back",[ids[1]])];
    const [victim,survivor] = active;
    check(current[ids[0]]==="top" && current[ids[1]]==="user-setting" &&
      groups.size===active.length && active.every(g=>g.scope.resourceCount===g.members.length),
      "two real registrations in "+active.length+" process(es)");
    // Require independent Linux ownership evidence before injecting the exit.
    const observed=PathUtils.join(profile,"observed-pids.json");
    await until(async()=>{
      if (!await IOUtils.exists(observed)) return false;
      const owned=await IOUtils.readJSON(observed);
      return active.every(g=>owned.includes(g.pid));
    },"Linux ownership of all active processes");
    const bytes=[];
    for (const g of active) {
      check(await g.actor.sendQuery("Health")===g.members.length,g.kind+" healthy");
      const row=await g.row();
      check(g.dedicated(row) && row.memory>0,g.kind+" attributable memory sample");
      bytes.push(row.memory);
    }
    const sample={mode:shared?"shared":"dedicated",pids:active.map(g=>g.pid),
      memoryBytes:bytes,totalChildBytes:bytes.reduce((sum,b)=>sum+b,0)};
    samples.push(sample);
    const tools = Components.classes["@mozilla.org/processtools-service;1"].getService(Ci.nsIProcessToolsService);
    const target=await victim.row();
    check(groups.get(victim.childID)===victim && victim.dedicated(target) &&
      victim.scope.resourceCount===victim.members.length,"terminate only owned headless child");
    tools.kill(victim.pid);
    await until(()=>Boolean(victim.cleanup),"group exit event");
    await victim.cleanup;
    await until(async()=>!victim.proc.canSend && !await victim.row(),"process exit");
    const affected=ids.filter(id=>current[id]===null);
    const event=exits.at(-1);
    check(JSON.stringify(affected)===JSON.stringify(victim.members) && event.pid===victim.pid &&
      JSON.stringify(event.affected)===JSON.stringify(affected) && event.cause===null && clean(),
      sample.mode+" exact affected group without attributing fault");
    const gb=win.gBrowser;
    const saved=gb.selectedTab;
    const extra=gb.addTab("about:blank",{inBackground:true,triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()});
    gb.selectedTab=extra;
    check(gb.selectedTab===extra && saved!==extra && win.document.getElementById("floorp-feature-recovery"),
      sample.mode+" Core and native tabs survive");
    gb.selectedTab=saved;
    if (survivor) {
      check(current[ids[1]]==="user-setting" && await survivor.actor.sendQuery("Health")===1,
        "independent Back policy survives Findbar process loss");
      check(await survivor.actor.sendQuery("Stop")===true,"cooperative control stopped");
      await release(survivor);
      groups.delete(survivor.childID);
    }
    for (const lease of leases.splice(0)) lease.invalidateKeepAlive();
    await until(async()=>!(await Promise.all(active.map(g=>g.row()))).some(Boolean),"process cleanup");
    check(!groups.size && ids.every(id=>current[id]===null),"ownership baseline restored");
  }
  try {
    await compare(false);
    await compare(true);
    check(exits.length===2 && clean(),"no product attribution or quarantine");
    return exits;
  } finally {
    Services.obs.removeObserver(onExit,"ipc:content-shutdown");
    for(const g of groups.values()) await g.scope.disposeAll(1500);
    for(const keep of leases) keep.invalidateKeepAlive();
    ChromeUtils.unregisterProcessActor(actorName);
    resource.setSubstitution(alias,null);
    offA();
    offB();
  }
})().then(exits=>finish({checks,samples,exits}),error=>finish({checks,samples,error:String(error)}));
`;

async function run() {
  assertProcessRecoveryPlatform(Deno.build.os);
  const nonce = crypto.randomUUID();
  const dir = join(PROJECT_ROOT, "_dist", "feature-group-" + nonce);
  const profile = join(dir, "profile");
  const port = reservePort();
  let server = reservePort();
  while (server === port) server = reservePort();
  await Deno.mkdir(dir, { mode: 0o700 });
  await writePrivateProfile(profile, port, server);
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
  const path = join(dir, "trace.json");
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
      const target = join(profile, "extensions", "fh-group-" + nonce);
      await Deno.mkdir(target, { recursive: true, mode: 0o700 });
      assertEquals(await Deno.realPath(target), target);
      const name = "FeatureGroupProbeChild.sys.mjs";
      await Deno.writeFile(
        join(target, name),
        await Deno.readFile(
          join(
            PROJECT_ROOT,
            "browser-features/chrome/test/utils/feature-host",
            name,
          ),
        ),
        { createNew: true, mode: 0o600 },
      );
      await launch.client.send("WebDriver:SetTimeouts", { script: 30000 });
      // A process can start and finish between two ownership scans. Publish
      // only PIDs already witnessed by this launch's process monitor.
      let watching = true;
      const observed = join(profile, "observed-pids.json");
      const publishOwnedPids = async () => {
        let previous = 0;
        while (watching) {
          const { members, failure } = launch.ownership;
          if (failure) throw failure;
          if (members.size !== previous) {
            previous = members.size;
            await Deno.writeTextFile(
              observed + ".tmp",
              JSON.stringify([...members.keys()]),
              { createNew: true, mode: 0o600 },
            );
            await Deno.rename(observed + ".tmp", observed);
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      };
      const [{ value }] = await Promise.all([
        launch.client.sendWithTimeout(
          "WebDriver:ExecuteAsyncScript",
          {
            script: observe,
            args: [{ pid, profile, nonce, buildID2 }],
          },
          35000,
        ).finally(() => {
          watching = false;
        }),
        publishOwnedPids(),
      ]);
      trace.scenarios.push({
        pid,
        buildID2,
        environment: Deno.build.target,
        mode: "test",
        ...value,
      });
      assert(!value.error, value.error);
      const log = await Deno.readTextFile(join(dir, "browser-1.stderr.log"));
      assertEquals(
        value.exits.map((event: { affected: string[] }) =>
          event.affected.length
        ),
        [1, 2],
      );
      for (const { pid } of value.exits) {
        assert(launch.ownership.members.has(pid), "Linux ownership");
        await assertRejects(
          () => Deno.stat("/proc/" + pid),
          Deno.errors.NotFound,
        );
        assert(
          log.includes("process " + pid + " exited on signal 9"),
          "Gecko confirms exact PID SIGKILL",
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
      for (const id of ["findbar-placement", "back-button-visibility"]) {
        await assertRejects(
          () => Deno.stat(join(profile, "floorp-feature-" + id, "state.json")),
          Deno.errors.NotFound,
        );
      }
      for (
        const id of [
          ...value.checks,
          "Linux confirms exact process exits",
          "no attribution in feature journals",
          "orderly shutdown",
        ]
      ) {
        trace.assertions.push({
          id,
          detail: "UV-14 test-only comparison",
          passed: true,
        });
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
