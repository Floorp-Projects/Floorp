// SPDX-License-Identifier: MPL-2.0

// Linux only. Run after a test build: deno run -A tools/src/feature_host_recovery_acceptance.ts
// Require automatic Core startup in an owned browser without Vite
// or the colocated suites. The stalled child is an external Deno fixture.
// --unavailable-policy adds Forward and fails just its comparison query.
// --findbar-lifecycle uses only Core menu commands to change an isolated
// built-in Findbar, then verifies disabled and enabled intent after restarts.
// Each command must reject an offer if either trial opt-in was withdrawn.
// --skip-failed uses a malformed Findbar journal and an active Back child.
// A Core menu command opts out of just the failed host for the next start.
// --skip-pending uses the same bytes but requires an isolated QA build in
// which the body of M0FeatureHost.openFindbarPlacement() returns only
// new Promise<never>(() => {}). Never change the installed browser here.
// --missing-host requires a separate unpacked test build with just the
// FeatureHost.sys.mjs entry point absent. Never modify the installation here.
// --missing-host-identity repeats that path with the Core ID trial enabled.
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { settleWithin } from "./async_utils.ts";
import { PROJECT_ROOT } from "./defines.ts";
import { geckoProbe } from "./feature_host_gecko_probe.ts";
import { FeatureProcessProbe } from "./feature_host_process_probe.ts";
import {
  assertProcessRecoveryPlatform,
  buildTrace,
  killBrowser,
  recordTrace,
  reservePort,
  writePrivateProfile,
} from "./hotfix_process_recovery.ts";
import { launchFeatureBrowser } from "./feature_host_qa_environment.ts";

const lifecycle = String.raw`
  const id = "findbar-placement";
  check(prefs.getBoolPref("nora.dev.findbar_placement_process") && !recovery.blocked &&
    recovery.snapshot().filter(r => r.id !== id).every(r => r.status === "disabled"),
    "only Findbar opted in, with process isolation");
  const {M0FeatureHost,m0PayloadEvaluationsForTests:evaluations} = ChromeUtils.importESModule(hostURI);
  const policyHost = await M0FeatureHost.openFindbarPlacement();
  const {fixtures} = ChromeUtils.importESModule(base+"feature-host/FindbarPlacement.sys.mjs").FINDBAR_PLACEMENT_DEFINITION;
  const file = PathUtils.join(profile,"floorp-feature-"+id,"state.json");
  const read = () => IOUtils.readUTF8(file);
  const live = () => ChromeUtils.getAllDOMProcesses().filter(p =>
    /^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/.test(p.remoteType));
  const details = () => recovery.localDetails().find(row => row.id === id);
  const other = normal.find(w => w !== first);
  const show = win => {
    menu(win).querySelector("menupopup").dispatchEvent(new win.Event("popupshowing",{bubbles:true}));
    const item = name => win.document.getElementById(menuId+"-"+name);
    const available = name => item(name) && !item(name).disabled;
    check(available("startup") && available("diagnostics"),"Core recovery controls available");
    return {update:item("update-"+id),rollback:item("rollback-"+id),disable:item(id),enable:item("enable-"+id)};
  };
  const session = normal.map(w => [...w.gBrowser.tabs]);
  const pb = first.OpenBrowserWindow({private:true});
  await until(() => ready(pb),"concurrent private window");
  const {SessionSaver} = ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/SessionSaver.sys.mjs");
  const {SessionFile} = ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/SessionFile.sys.mjs");
  const marker = "private-"+nonce;
  ss.setCustomTabValue(pb.gBrowser.selectedTab,nonce,marker);
  const samples = [];
  let owner, revision;
  const publications = normal.map(() => []);
  const subscriptions = normal.map((win,i) =>
    observeFindbarPlacement(win,value=>publications[i].push(value)));
  const sequence = [expected==="active"?"top":null];
  async function inspect(op,version,staleStop) {
    const active = op!=="disable";
    const effect = active ? (version==="v1"?"top":"browser-default") : null;
    const count = active ? 2 : 0;
    const state = active ? "active" : "disabled";
    const changed = revision !== undefined;
    await until(() => {
      const row = details();
      return status()===state && row?.resources===count && row.childScopes===count &&
        row.pendingTasks===0 && row.operation===null && normal.every(w=>placement(w)===effect) &&
        (!changed || Number.isSafeInteger(row.durationMs?.[op]));
    },op+" complete in both windows");
    if (owner) {
      const {proc,pid:previous,childID,probe} = owner;
      await until(async()=>!proc.canSend && !(await ChromeUtils.requestProcInfo()).children.some(p=>
        p.pid===previous || p.childID===childID),op+" retired process exit");
      let rejected = false;
      try {await probe("Health");} catch {rejected=true;}
      check(rejected,op+" cannot reuse old actor");
      owner=undefined;
      sequence.push(null);
    }
    const record = await read();
    const journal = JSON.parse(record);
    const last = journal.lastOutcome;
    const digest = fixtures[version].digest;
    check(journal.featureId===id && journal.selectedVersion===version && journal.selectedDigest===digest &&
      journal.selectedHealth==="verified" && journal.desiredEnabled===active && !journal.pending &&
      !journal.attempt && !journal.blockedReason && last?.request.op===op && last.status==="succeeded" &&
      (!changed || (last.request.expectedRevision===revision && journal.stateRevision>revision)),
      op+" single committed operation from the displayed revision");
    revision=journal.stateRevision;
    const history = recovery.localHistory().find(row=>row.id===id)?.results.at(-1);
    const report = recovery.diagnostics().features.find(row=>row.id===id);
    check(report?.status===state && report.version===version && report.phase==="succeeded" &&
      history?.operation===op && history.version===version && history.status==="succeeded",
      op+" matches Core status and local history");
    const sample = {op,version,digest,revision,evaluations:evaluations(),resources:details().resources};
    if (active) {
      const [proc]=live();
      const row=(await ChromeUtils.requestProcInfo()).children.find(p=>p.pid===proc?.osPid);
      check(live().length===1 && proc.canSend && proc.osPid>0 && proc.osPid!==pid &&
        proc.childID>0 && row?.childID===proc.childID && row.type==="webIsolated" &&
        "webIsolated="+row.origin===proc.remoteType && row.windows.length===0 &&
        samples.every(s=>s.childID!==proc.childID),op+" unique isolated child without windows");
      const actor=proc.getExistingActor("NRWindowPolicyProcess");
      check(actor && await actor.sendQuery("Health")===version,op+" health from selected child");
      owner={proc,pid:row.pid,childID:row.childID,probe:actor.sendQuery.bind(actor)};
      sample.pid=row.pid;
      sample.childID=row.childID;
      if (changed) sequence.push(effect);
    } else {
      check(!live().length,op+" no Findbar process");
    }
    samples.push(sample);
    check(evaluations()===samples.filter(s=>s.childID).length &&
      publications.every(log=>JSON.stringify(log)===JSON.stringify(sequence)),
      op+" one evaluation per child and exact publication sequence in both windows");
    check(normal.every((w,i)=>w.gBrowser.tabs.length===2 && w.gBrowser.selectedTab===session[i][1] &&
      session[i].every((t,j)=>t===w.gBrowser.tabs[j] && !t.hidden && recordedURL(t)===uri(j))),
      op+" tabs, URLs and selection remain accessible");
    if (staleStop) {
      check(staleStop.isConnected && !staleStop.disabled && owner,op+" other window still has the earlier active row");
      const label=staleStop.getAttribute("label");
      staleStop.doCommand();
      await Promise.resolve();
      check(status()==="active" && staleStop.disabled && staleStop.getAttribute("label")!==label,
        op+" attached stop from the retired publication leaves its successor active");
      check(await read()===record && evaluations()===sample.evaluations &&
        publications.every(log=>JSON.stringify(log)===JSON.stringify(sequence)) &&
        live().length===1 && live()[0]===owner.proc && await owner.probe("Health")===version,
        op+" no stop receipt, policy loss, evaluation or child replacement");
    }
    for(const win of normal) {
      const buttons=show(win);
      const expired=win.document.getElementById(menuId+"-stop-expired");
      check(staleStop && win===other ? expired?.disabled && expired.getAttribute("label")===staleStop.getAttribute("label") : !expired,
        op+" previous stop notice belongs to the originating window only");
      check(buttons.disable && buttons.disable.disabled===!active &&
        ["update","enable","rollback"].every(action =>
          action===(!active?"enable":version==="v1"?"update":"rollback")
            ? buttons[action] && !buttons[action].disabled
            : !buttons[action]),op+" only applicable Findbar commands offered");
    }
    check(PrivateBrowsingUtils.isWindowPrivate(pb) && !menu(pb) && placement(pb)===null,
      op+" no menu or placement in private window");
    check(!recovery.windowPolicies(pb).length && !recovery.updateAction(pb,id) &&
      !recovery.enableAction(pb,id) && !recovery.rollbackAction(pb,id),op+" private commands excluded");
    check(!record.includes(marker) && !JSON.stringify([report,details(),history]).includes(marker),
      op+" private marker absent from durable selection and diagnostics");
    // getBrowserState includes the open private window. SessionSaver
    // filters it on the way to disk. Prove the file is from this step.
    const step = "saved-"+boot+"-"+op+"-"+nonce;
    ss.setCustomTabValue(first.gBrowser.selectedTab,"qa-step",step);
    const liveState = JSON.parse(ss.getBrowserState());
    const privateRows = liveState.windows.filter(w => w.isPrivate);
    check(liveState.windows.length===3 && privateRows.length===1 &&
      JSON.stringify(privateRows[0]).includes(marker) &&
      !JSON.stringify({...liveState,windows:liveState.windows.filter(w=>!w.isPrivate)}).includes(marker),
      op+" live marker confined to the one private window");
    await SessionSaver.run();
    const disk = await IOUtils.readUTF8(SessionFile.Paths.recovery,{decompress:true});
    const saved = JSON.parse(disk);
    check(disk.includes(step) && !disk.includes(marker) && saved.windows.length===2 &&
      saved.windows.every(w=>!w.isPrivate && w.tabs.length===2 && w.selected===2),
      op+" current recovery file contains both normal windows and no private marker");
  }
  async function withdrawPermission(op) {
    const before = await read();
    const sample = samples.at(-1);
    const offer = win => recovery[op+"Action"](win,id);
    const proposal = win => policyHost["windowPolicy"+op[0].toUpperCase()+op.slice(1)](win);
    async function expectExpired(action,original,label) {
      let refused=false;
      try {await action();} catch(error){refused=error.message.endsWith(" no longer available");}
      check(refused && !original.current(),label+" old selection stays retired after opt-in returns");
      check(await read()===before && evaluations()===sample.evaluations &&
        publications.every(log=>JSON.stringify(log)===JSON.stringify(sequence)) &&
        (owner ? live().length===1 && live()[0]===owner.proc && await owner.probe("Health")===sample.version :
          !live().length),label+" no selection, evaluation, placement or child change on stale submission");
    }
    for (const pref of ["nora.dev.findbar_placement_feature","nora.dev.findbar_placement_process"]) {
      const label = op+" without "+pref;
      const prior = offer(other);
      check(prefs.getBoolPref(pref) && typeof prior==="function",label+" initial offer");
      const saved = offer(first), original = proposal(other);
      check(typeof saved==="function" && original?.current(),label+" unsubmitted offers in both windows");
      try {
        prefs.setBoolPref(pref,false);
        let refused = false;
        try {await prior();} catch (error) {refused=error.message.endsWith(" no longer available");}
        check(refused,label+" captured offer retired");
        for (const win of normal) {
          const buttons = show(win);
          check(!offer(win) && !buttons[op] && buttons.disable && buttons.disable.disabled===!owner,
            label+" no new offer, stop availability unchanged");
        }
        // Startup choice is pinned. Refusal must neither replace nor retire it.
        check(await read()===before && evaluations()===sample.evaluations &&
          publications.every(log=>JSON.stringify(log)===JSON.stringify(sequence)) &&
          (owner ? live().length===1 && live()[0]===owner.proc && await owner.probe("Health")===sample.version :
            !live().length),label+" journal, evaluation count, placements and child unchanged");
      } finally {
        prefs.setBoolPref(pref,true);
      }
      await expectExpired(saved,original,label);
      const sameTurn = offer(other), latest = proposal(first);
      check(typeof sameTurn==="function" && latest?.current(),label+" new offers are current");
      try {
        prefs.setBoolPref(pref,false);
      } finally {
        prefs.setBoolPref(pref,true);
      }
      await expectExpired(sameTurn,latest,label+" same turn");
      check(typeof offer(first)==="function",label+" fresh offer after restoring opt-in");
      for (const dispatched of [false,true]) {
        const when = label+(dispatched?" after dispatch":" before dispatch");
        const proposalAtSubmit = proposal(first);
        const action = offer(other);
        const files = async () => (await IOUtils.getChildren(
          PathUtils.join(profile,"floorp-feature-"+id,"packages"))).sort();
        const cache = await files();
        check(proposalAtSubmit?.current() && typeof action==="function" &&
          (op!=="update" || !cache.some(path=>path.endsWith(fixtures.v2.digest+".js"))),
          when+" fresh proposal before submission");
        const pending = action();
        check(!offer(first),when+" another command cannot enter during the pending selection");
        // Dispatch takes a microtask. The pinned digest also yields before
        // cache admission. Cover both sides without a timer.
        if (dispatched) await Promise.resolve();
        try {
          prefs.setBoolPref(pref,false);
        } finally {
          prefs.setBoolPref(pref,true);
        }
        await expectExpired(()=>pending,proposalAtSubmit,when);
        check(JSON.stringify(await files())===JSON.stringify(cache) && typeof offer(first)==="function",
          when+" no candidate added to the cache and selection is available again");
      }
    }
    // Changing Runtime would also retire a live process. Exercise the grant
    // alone while there is no process or window registry to observe it.
    if (!owner) {
      const key = "nora.startup.mode", value = prefs.getStringPref(key);
      const saved = offer(first), original = proposal(other);
      check(op==="enable" && typeof saved==="function" && original?.current(),"idle Runtime proposal");
      try {
        prefs.setStringPref(key,"production");
      } finally {
        prefs.setStringPref(key,value);
      }
      await expectExpired(saved,original,"idle Runtime");
      check(typeof offer(other)==="function","idle Runtime allows a fresh enable");
    }
  }
  async function idleWindows() {
    const idle = () => {
      const d = policyHost.windowLifecycleDiagnosticsForTests;
      check(!d.observers && !d.tracked && !d.pendingStartup && !d.readyWaiters && !d.admissionTasks &&
        !d.pendingDetaches && !d.cleanupFailures && !policyHost.windowIdsForTests.length &&
        !policyHost.runningLifecycleForTests && !live().length, "disabled host owns no window state");
    };
    idle();
    const before = await read(), count = evaluations();
    const later = first.OpenBrowserWindow();
    let prior;
    try {
      await until(()=>ready(later) && menu(later),"new ordinary window while disabled");
      prior = recovery.enableAction(later,id);
      check(typeof prior==="function" && !show(later).enable.disabled &&
        !policyHost.windowIdForTests(later) && placement(later)===null,
        "new ready document offered enable without registration");
      idle();
    } finally {
      later.close();
    }
    await until(()=>later.closed && !windows().includes(later),"idle window closed");
    let refused = false;
    try { await prior(); } catch(error) { refused=error.message.endsWith(" no longer available"); }
    check(refused && !recovery.enableAction(later,id) && typeof recovery.enableAction(first,id)==="function" &&
      await read()===before && evaluations()===count, "closed document cannot enable or disturb other offers");
    idle();
    // Gecko can restore windows closed in a series immediately before
    // quit. Exercise actual continued work in each survivor, then check
    // the saved session while both the host and the old offer are idle.
    for (const [i,win] of normal.entries()) {
      const g = win.gBrowser;
      for (const tab of session[i]) {
        g.selectedTab = tab;
        check(g.selectedTab===tab && !tab.hidden && !placement(win),
          "surviving tab selectable while disabled");
      }
      await TabStateFlusher.flushWindow(win);
    }
    await SessionSaver.run();
    const disk = await IOUtils.readUTF8(SessionFile.Paths.recovery,{decompress:true});
    const saved = JSON.parse(disk);
    check(!disk.includes(marker) && saved.windows.length===2 &&
      saved.windows.every(w=>!w.isPrivate && w.tabs.length===2 && w.selected===2),
      "continued work saves just the two original windows before quit");
    idle();
  }
  async function change(op,version) {
    if (op!=="disable") await withdrawPermission(op);
    const saved = op!=="disable" && recovery[op+"Action"](other,id);
    const offered=show(other);
    const stale = offered[op];
    const staleStop=op==="update" || op==="rollback"?offered.disable:undefined;
    const command = show(first)[op];
    check(command && !command.disabled && stale && !stale.disabled &&
      (op==="disable" || typeof saved==="function"),op+" offered in both windows");
    command.doCommand();
    await inspect(op,version,staleStop);
    const durable = await read();
    check(!stale.isConnected,op+" old menu retired");
    stale.dispatchEvent(new other.Event("command",{bubbles:true}));
    if (saved) {
      let refused = false;
      try {await saved();} catch (error) {refused=error.message.endsWith(" no longer available");}
      check(refused,op+" prior offer from another window rejected");
    }
    check(await read()===durable && evaluations()===samples.at(-1).evaluations &&
      (owner ? live().length===1 && live()[0]===owner.proc && await owner.probe("Health")===version :
        !live().length),op+" stale commands leave journal and process unchanged");
  }
  try {
    await inspect(boot==="disabled"?"disable":"startup_recovery","v1");
    if (prepare) {
      await change("update","v2");
      await change("rollback","v1");
      await change("disable","v1");
      await idleWindows();
    } else if (boot==="disabled") {
      await idleWindows();
      await change("enable","v1");
    }
  } finally {
    subscriptions.forEach(stop=>stop());
    pb.close();
  }
  await until(()=>pb.closed && windows().length===2,"private window closed after transitions");
  check(!ss.getBrowserState().includes(marker) && !recovery.blockedOnStartup,
    "normal session and next startup choice remain independent");
  return {checks,samples,publications,preloaded,status:status(),runtime:Services.appinfo.version};
`;

const skipTrialHost = String.raw`
  const findbar = "findbar-placement";
  const back = "back-button-visibility";
  const option = "nora.dev.findbar_placement_feature";
  const {m0PayloadEvaluationsForTests:evaluations} = ChromeUtils.importESModule(hostURI);
  const {observeBackButtonVisibility} = ChromeUtils.importESModule(
    base+"feature-host/BackButtonVisibility.sys.mjs");
  const applied = win => {
    let value;
    const stop = observeBackButtonVisibility(win,v=>{value=v;});
    stop();
    return value;
  };
  const read = id => IOUtils.readUTF8(PathUtils.join(profile,"floorp-feature-"+id,"state.json"));
  const children = () => ChromeUtils.getAllDOMProcesses().filter(p =>
    p.remoteType?.startsWith("webIsolated=https://fh-") && p.remoteType.endsWith(".invalid"));
  const command = win => {
    menu(win).querySelector("menupopup").dispatchEvent(new win.Event("popupshowing",{bubbles:true}));
    const item = id => win.document.getElementById(menuId+"-"+id);
    check(item("startup") && !item("startup").disabled && item("startup").getAttribute("checked")!=="true" &&
      item("diagnostics") && !item("diagnostics").disabled && item(findbar)?.disabled &&
      item(back) && !item(back).disabled && !item("skip-"+back) && !item("enable-"+findbar),
      "Core recovery and active peer controls, no direct action on broken data");
    return item("skip-"+findbar);
  };
  await until(()=>normal.every(w=>applied(w)==="user-setting") &&
    recovery.snapshot().find(r=>r.id===back)?.status==="active","healthy Back in both normal windows");
  const [proc] = children();
  const row = (await ChromeUtils.requestProcInfo()).children.find(p=>p.pid===proc?.osPid);
  check(children().length===1 && /^webIsolated=https:\/\/fh-back-[a-f0-9-]{36}\.invalid$/.test(proc.remoteType) &&
    proc.osPid!==pid && proc.osPid>0 && proc.childID>0 && row?.childID===proc.childID &&
    row.type==="webIsolated" && row.windows.length===0 && "webIsolated="+row.origin===proc.remoteType,
    "Back alone has a separate process");
  const actor = proc.getExistingActor("NRWindowPolicyProcess");
  check(actor && await actor.sendQuery("Health")==="v1" && evaluations()===1,
    "Back responds and Findbar has not evaluated");
  const active = await read(back);
  const original = await read(findbar);
  let observedWaitMs;
  if (pendingOpening) {
    const started = ChromeUtils.now();
    check(normal.every(w=>!command(w)) && openingReason()===null,
      "Core menus usable while opening, no early skip in either window");
    for (const win of normal) {
      const gb = win.gBrowser;
      const selected = gb.selectedTab;
      const other = Array.from(gb.tabs).find(t=>t!==selected);
      gb.selectedTab = other;
      check(other && gb.selectedTab===other && !other.hidden && status()==="starting",
        "switch tabs while Findbar is still opening");
      gb.selectedTab = selected;
      check(gb.selectedTab===selected && !selected.hidden,"return to the original tab");
    }
    await until(()=>openingReason()==="startup_deadline","Core observed the opening deadline",32000);
    observedWaitMs = Math.round(ChromeUtils.now()-started);
    check(status()==="starting" && prefs.getBoolPref(option) && evaluations()===1 &&
      !recovery.localDetails().some(r=>r.id===findbar && r.durationMs?.opening!==undefined),
      "deadline does not settle the provider or change startup intent");
    await preview(undefined,true);
  }
  const controls = normal.map(command);
  if (skipping) {
    check(controls.every(item=>item && !item.disabled) && prefs.getBoolPref(option),
      "failed host can be skipped from either normal window");
    controls[0].doCommand();
    await until(()=>!prefs.getBoolPref(option),"individual opt-out");
    // A live pref change can precede replacement of prefs.js.
    const readPrefs = () => IOUtils.readUTF8(PathUtils.join(profile,"prefs.js"));
    const saved = 'user_pref("nora.dev.findbar_placement_feature", false);';
    await until(async () => (await readPrefs()).includes(saved),"opt-out persisted");
    const disk = await readPrefs();
    check(disk.includes(saved) && !disk.includes('user_pref("nora.dev.findbar_placement_feature", true);'),
      "opt-out saved before shutdown");
  } else {
    check(controls.every(item=>!item),"no skip command for an opted-out host after restart");
  }
  check(normal.every(win=>!command(win)),"neither window offers the completed opt-out");
  const current = recovery.diagnostics().features.find(r=>r.id===findbar);
  check(current?.status===expected && current.reason===(pendingOpening?"startup_deadline":boot==="skipped"?null:"startup_failed") &&
    !recovery.blocked && !recovery.blockedOnStartup && !prefs.getBoolPref(option) &&
    ["findbar_placement_process","back_button_visibility_feature","back_button_visibility_process"]
      .every(name=>prefs.getBoolPref("nora.dev."+name)),
    "only the next Findbar startup changed, current failure and global switch intact");
  check(original==='{"schema":' && await read(findbar)===original && await read(back)===active,
    "failed and healthy journals unchanged by the menu");
  check(evaluations()===1 && children().length===1 && children()[0]===proc &&
    proc.getExistingActor("NRWindowPolicyProcess")===actor && await actor.sendQuery("Health")==="v1" &&
    normal.every(w=>applied(w)==="user-setting" && placement(w)===null),
    "same Back child and registrations, no Findbar evaluation");
  return {checks,preloaded,status:status(),observedWaitMs,backPID:row.pid,backChildID:row.childID,runtime:Services.appinfo.version};
`;

// Use synthetic SessionStore annotations to distinguish tabs even when
// two windows contain the same URLs. Never report browsing data in the trace.
export const recoveryScript = `
const { boot, nonce, pid, profile, buildID2, probeRuntime, probeFixture, failPolicy, missingHost, identityTrial, findbarLifecycle, skipTrial } = arguments[0];
const finish = arguments[arguments.length - 1];
const checks = [];
const runtimeReentry = [];
function check(ok, label) {
  if (!ok) throw new Error(label);
  checks.push(label);
}
async function until(predicate, label, limit = 10000) {
  const deadline = Date.now() + limit;
  while (!await predicate()) {
    if (Date.now() >= deadline) throw new Error("timeout: " + label);
    await new Promise(resolve => setTimeout(resolve, 40));
  }
}
(async () => {
  check(Services.appinfo.processID === pid &&
    Services.dirsvc.get("ProfD", Components.interfaces.nsIFile).path === profile, "owned profile and PID");
  const prefs = Services.prefs;
  check(prefs.getStringPref("nora.startup.mode") === "test" &&
    !prefs.getBoolPref("nora.dev.allow_http_loader") &&
    prefs.getBoolPref("nora.dev.findbar_placement_feature")===(boot!=="skipped"), "test gates and Findbar opt-in");
  const base = "resource://noraneko/modules/";
  const { NoranekoConstants } = ChromeUtils.importESModule(base + "NoranekoConstants.sys.mjs");
  check(NoranekoConstants.buildID2 === buildID2, "current module build");
  const glue = base + "BrowserGlue.sys.mjs";
  const preloaded = Components.utils.isESModuleLoaded(glue);
  check(preloaded, "Core loaded before the unavailable HTTP feature loader");
  const { featureRecovery: recovery } = ChromeUtils.importESModule(glue);
  const afterFailure = boot === "blocked-after-failure";
  const blocked = boot === "blocked" || afterFailure;
  const seedWithoutHost = boot === "seed-without-host";
  const allFailed = boot === "all-failed" || seedWithoutHost;
  check(recovery.blocked === blocked && recovery.blockedOnStartup === blocked, "startup decision");
  const hostURI = base + "feature-host/FeatureHost.sys.mjs";
  if (missingHost) {
    const Ci = Components.interfaces;
    const handler = Services.io.getProtocolHandler("resource").QueryInterface(Ci.nsIResProtocolHandler);
    const resolved = Services.io.newURI(handler.resolveURI(Services.io.newURI(hostURI)));
    check(resolved.schemeIs("file") && !await IOUtils.exists(resolved.QueryInterface(Ci.nsIFileURL).file.path),
      "host entry point absent in the unpacked test build");
    check(prefs.getBoolPref("nora.dev.tab_session_identity",false) === identityTrial &&
      Components.utils.isESModuleLoaded(base+"feature-host/TabSessionIdentity.sys.mjs") ===
        (identityTrial && !blocked), "Core identity follows explicit trial and startup recovery");
  }
  if (allFailed || afterFailure) {
    check(["findbar_placement","back_button_visibility","hub_menu","multirow_newtab",
      "forward_button_visibility","tab_strip_wheel_guard"].every(name =>
        prefs.getBoolPref("nora.dev."+name+"_feature",false)) &&
      !prefs.getBoolPref("nora.dev.hub_menu_manual_host",true), "all six automatic opt-ins retained");
  }
  if (blocked) {
    const states = recovery.snapshot();
    check(states.length === 6 && states.every(item => item.status === "stopped"),
      "all six hosted entries stopped");
    check(!Components.utils.isESModuleLoaded(hostURI), "host not imported on blocked startup");
    const { HubPageDiscoveryService } = ChromeUtils.importESModule(base + "feature-host/HubPageDiscovery.sys.mjs");
    let inspected = false;
    const connection = HubPageDiscoveryService.connectActor({}, { get isClosed() { inspected = true; return true; } }, "probe");
    check(!connection && !inspected, "blocked discovery rejects before examining a document");
    if (!afterFailure) {
      const { M0FeatureHost } = ChromeUtils.importESModule(hostURI);
      const opened = await M0FeatureHost.openFindbarPlacement().then(() => true, () => false);
      check(!opened, "explicit Findbar reopen refused");
    }
  }
  if (allFailed) {
    await until(() => recovery.snapshot().every(item => item.status !== "starting"), "all startup outcomes");
    const states = recovery.snapshot();
    check(states.length === 6 && states.every(item => item.status === "failed"),
      "six opted-in features fail independently");
    if (!missingHost) {
      const { m0PayloadEvaluationsForTests } = ChromeUtils.importESModule(hostURI);
      check(m0PayloadEvaluationsForTests() === 0, "no evaluation from invalid journals");
    }
  }
  const status = () => recovery.snapshot().find(item => item.id === "findbar-placement")?.status;
  const pendingOpening = boot === "skip-pending";
  const skipping = pendingOpening || boot === "skip-failed";
  const openingReason = () => recovery.diagnostics().features.find(r=>r.id==="findbar-placement")?.reason;
  if (pendingOpening) {
    check(status()==="starting" && openingReason()===null &&
      !recovery.skipStartupAction("findbar-placement"),"pending opening has no early skip");
  } else {
    await until(() => status() && status() !== "starting", "terminal Findbar status");
  }
  const expected = blocked ? "stopped" : boot === "disabled" || boot === "skipped" ? "disabled" :
    boot === "active" || boot === "resumed" ? "active" : pendingOpening ? "starting" : "failed";
  check(status() === expected, "Findbar " + expected);
  const { observeFindbarPlacement } = ChromeUtils.importESModule(base + "feature-host/FindbarPlacement.sys.mjs");
  const placement = win => {
    let current;
    const release = observeFindbarPlacement(win, value => { current = value; });
    release();
    return current;
  };
  const { PrivateBrowsingUtils } = ChromeUtils.importESModule("resource://gre/modules/PrivateBrowsingUtils.sys.mjs");
  const { TabStateFlusher } = ChromeUtils.importESModule("moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
  const windows = () => Array.from(Services.wm.getEnumerator("navigator:browser"));
  const ready = win => win.gBrowserInit?.delayedStartupFinished && win.gBrowser;
  const first = windows()[0];
  await until(() => ready(first) && first.SessionStore, "first browser window");
  const ss = first.SessionStore;
  const coreId = tab => ss.getCustomTabValue(tab,"floorp-core-tab-id");
  check(ss.promiseInitialized && ss.promiseAllWindowsRestored, "native restore signals available");
  await ss.promiseInitialized;
  await ss.promiseAllWindowsRestored;
  const prepare = boot === "active";
  const seedSession = prepare || seedWithoutHost || skipping;
  const menuId = "floorp-feature-recovery";
  const menu = win => win.document.getElementById(menuId);
  if (seedSession) {
    const second = first.OpenBrowserWindow();
    await until(() => ready(second) && placement(second) === (prepare ? "top" : null), "second window admission");
    const pb = first.OpenBrowserWindow({private: true});
    await until(() => ready(pb), "private window");
    check(PrivateBrowsingUtils.isWindowPrivate(pb) && !menu(pb) && placement(pb) === null,
      "no normal recovery menu or Findbar placement in Private Browsing");
    ss.setCustomTabValue(pb.gBrowser.selectedTab, nonce, "private-" + nonce);
    await preview();
    if (identityTrial) {
      await TabStateFlusher.flushWindow(pb);
      check(!coreId(pb.gBrowser.selectedTab), "no Core identity assigned to the private tab");
    }
    pb.close();
    await until(() => pb.closed && windows().length === 2, "private window close");
  }
  const normal = windows();
  check(normal.length === 2 && normal.every(win => !PrivateBrowsingUtils.isWindowPrivate(win)),
    "two normal windows");
  check(!ss.getBrowserState().includes("private-" + nonce), "private marker absent from normal session");
  const seen = new Set();
  const seenCoreIds = new Set();
  const uri = i => "about:robots#fh-" + nonce + "-" + i;
  function recordedURL(tab) {
    const data = JSON.parse(ss.getTabState(tab));
    return data.entries[(data.index || data.entries.length) - 1]?.url;
  }
  for (const [i, win] of normal.entries()) {
    await until(() => ready(win) && menu(win), "Core recovery menu");
    const gb = win.gBrowser;
    if (seedSession) {
      const principal = Services.scriptSecurityManager.getSystemPrincipal();
      const a = gb.selectedTab;
      a.linkedBrowser.loadURI(Services.io.newURI(uri(0)), {triggeringPrincipal:principal});
      const b = gb.addTab(uri(1), {triggeringPrincipal:principal, inBackground:true});
      ss.setCustomTabValue(a, nonce, i + "-a");
      ss.setCustomTabValue(b, nonce, i + "-b");
      gb.selectedTab = b;
      await until(() => a.linkedBrowser.currentURI.spec === uri(0) &&
        b.linkedBrowser.currentURI.spec === uri(1), "synthetic tab navigation");
      // Location changes can precede session history. Request a fresh
      // native flush until SessionStore itself reports both expected entries.
      await until(async () => {
        await TabStateFlusher.flushWindow(win);
        return recordedURL(a) === uri(0) && recordedURL(b) === uri(1);
      }, "SessionStore observed both synthetic navigations");
      if (prepare) await until(() => placement(win) === "top", "published Findbar");
    }
    if (boot==="resumed") await until(()=>placement(win)==="top","restored Findbar placement");
    check(placement(win) === (expected==="active" ? "top" : null), "window " + i + " policy");
    const tabs = Array.from(gb.tabs);
    const ids = tabs.map(tab => ss.getCustomTabValue(tab, nonce));
    const key = ids[0]?.split("-")[0];
    check(tabs.length === 2 && ["0","1"].includes(key) && !seen.has(key) &&
      ids.join() === key + "-a," + key + "-b", "window " + i + " tab identity and order");
    seen.add(key);
    const coreIds = () => tabs.map(coreId);
    let identities;
    if (identityTrial) {
      const valid = /^v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
      if (seedWithoutHost) {
        await until(() => coreIds().every(id=>valid.test(id)), "Core assigns IDs without host");
      }
      identities = coreIds();
      for (const id of identities) {
        check(valid.test(id) && !seenCoreIds.has(id), "window " + i + " distinct Core tab ID");
        seenCoreIds.add(id);
      }
      // Keep the original witness only in this synthetic profile. Do not
      // allow a restart to repair a missing witness or expose IDs in logs.
      const witness = nonce+"-identity-witness";
      const bytes = new first.TextEncoder().encode(JSON.stringify([nonce,key,identities]));
      const hash = await first.crypto.subtle.digest("SHA-256",bytes);
      const digest = Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,"0")).join("");
      if (seedWithoutHost) ss.setCustomWindowValue(win,witness,digest);
      check(ss.getCustomWindowValue(win,witness)===digest, "window " + i + " original ordered Core IDs");
    }
    if (boot==="hidden" || afterFailure) {
      // UV-04/05. Restore a different, disposable tab so the hidden target,
      // its membership, selection and identity all stay exactly the same.
      const add = () => gb.addTab("about:blank", {
        triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal(),inBackground:true
      });
      const target = afterFailure ? add() : tabs[0];
      const other = add(), selected = gb.selectedTab;
      const item = name => win.document.getElementById(menuId+"-"+name);
      const render = () => {
        menu(win).querySelector("menupopup").dispatchEvent(new win.Event("popupshowing",{bubbles:true}));
        return item("show-tab");
      };
      const label = boot+" window "+i+" native restore";
      let busy=0, completed=0, reveals=0, guarded=false;
      const shown=e=>{ if(e.target===target) reveals++; };
      const finished=()=>completed++;
      let stale;
      const restoring=()=>{
        busy++;
        if(i===0) {
          stale.doCommand();
          guarded=target.hidden && render().disabled && !item("diagnostics").disabled && !item("startup").disabled;
        }
      };
      try {
        if(afterFailure) {
          target.setAttribute("floorpWorkspaceId",nonce);
          gb.hideTab(target);
        }
        stale=render();
        check(target.hidden && stale && !stale.disabled && !ss.getCustomTabValue(target,"hiddenBy"),
          label+" initial command for an unclaimed tab");
        gb.tabContainer.addEventListener("TabShow",shown);
        win.addEventListener("SSWindowStateBusy",restoring);
        win.addEventListener("SSWindowStateReady",finished);
        ss.setTabState(other,JSON.stringify({entries:[{url:"about:blank#restore-probe"}],index:1}));
        await until(()=>busy>0 && completed===busy,label+" Busy and Ready");
        if(i===0) {
          check(!reveals && target.hidden,label+" no TabShow from the old command during Busy");
          check(guarded,label+" no reveal during Busy, unrelated controls usable");
        } else {
          check(stale.isConnected && !stale.disabled,label+" original item still attached after Ready");
          stale.doCommand();
        }
        check(!reveals && target.hidden && gb.selectedTab===selected && target.getAttribute("floorpWorkspaceId")===nonce,
          label+" old command cannot cross restoration");
        const fresh=render();
        check(fresh && !fresh.disabled,label+" fresh offer after Ready");
        if(afterFailure) {
          fresh.doCommand();
          check(reveals===1 && !target.hidden && gb.selectedTab===selected && !Components.utils.isESModuleLoaded(hostURI),
            label+" fresh command works without importing the host");
        }
      } finally {
        win.removeEventListener("SSWindowStateBusy",restoring);
        win.removeEventListener("SSWindowStateReady",finished);
        gb.tabContainer.removeEventListener("TabShow",shown);
        gb.removeTab(other,{animate:false});
        if(afterFailure)gb.removeTab(target,{animate:false});
      }
    }
    if (boot === "hidden") {
      const target = tabs[0];
      check(target.hidden && target.getAttribute("floorpWorkspaceId") === nonce,
        "window " + i + " restored hidden workspace tab");
      const command = () => {
        const popup = menu(win).querySelector("menupopup");
        popup.dispatchEvent(new win.Event("popupshowing", {bubbles:true}));
        return win.document.getElementById(menuId + "-show-tab");
      };
      // A Workspaces exception for one tab cannot authorize that tab or
      // prevent Core from recovering a different, proven target.
      const old = Object.getOwnPropertyDescriptor(win,"workspacesFuncs");
      const other = gb.addTab("about:blank", {
        triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal(),inBackground:true
      });
      try {
        other.setAttribute("floorpWorkspaceId",nonce);
        gb.hideTab(other);
        check(other.hidden && !ss.getCustomTabValue(other,"hiddenBy"), "second hidden tab has no extension owner");
        let interrupted = false, reenter;
        Object.defineProperty(win,"workspacesFuncs",{configurable:true,value:{
          ownsTabVisibility(tab) {
            if (tab===target || interrupted) throw new Error("unavailable owner");
            const callback = reenter;
            reenter = undefined;
            callback?.();
            return false;
          }
        }});
        const recovery = command();
        check(recovery && !recovery.disabled,"recovery can skip one failed controller lookup");
        interrupted = true;
        recovery.doCommand();
        check(target.hidden && other.hidden && command().disabled, "owner is checked again before reveal");
        interrupted = false;
        const replaced = command();
        reenter = command;
        replaced.doCommand();
        check(!reenter && !replaced.isConnected && target.hidden && other.hidden,
          "a new menu render retires the outstanding command during lookup");
        const transferred = command();
        reenter = () => ss.setCustomTabValue(other,"hiddenBy","other");
        transferred.doCommand();
        check(!reenter && target.hidden && other.hidden && ss.getCustomTabValue(other,"hiddenBy")==="other",
          "a different owner gained during lookup prevents reveal and survives");
        ss.deleteCustomTabValue(other,"hiddenBy");
        command().doCommand();
        check(target.hidden && !other.hidden && gb.selectedTab===tabs[1] &&
          other.getAttribute("floorpWorkspaceId")===nonce && command().disabled,
          "only the eligible tab is shown and the original selection is retained");
      } finally {
        if (old) Object.defineProperty(win,"workspacesFuncs",old);
        else delete win.workspacesFuncs;
        gb.removeTab(other,{animate:false});
      }
      const stale = command();
      check(stale && !stale.disabled, "window " + i + " hidden tab recovery available");
      ss.setCustomTabValue(target, "hiddenBy", "other");
      stale.doCommand();
      check(target.hidden && ss.getCustomTabValue(target, "hiddenBy") === "other" && command().disabled,
        "window " + i + " another owner protected at command and menu open");
      ss.deleteCustomTabValue(target, "hiddenBy");
      command().doCommand();
      check(!target.hidden && target.getAttribute("floorpWorkspaceId") === nonce &&
        ss.getCustomTabValue(target, nonce) === ids[0] && command().disabled,
        "window " + i + " recovery retains membership and identity");
      if (i === 0) check(normal[1].gBrowser.tabs[0].hidden, "other window unaffected");

      // Independently probe native dispatch. A broken invariant in
      // one case must not prevent its controls or the next restart running.
      for (const scenario of ["ordinary", "existing-group", "existing-split",
        "reclaim-in-show", "split-in-show", "default-show", "default-hide",
        "session-hide", "session-show", "session-release"]) {
        const row = {window:i, scenario, passed:false, shows:0, peerShows:0,
          supported:gb.floorpSingleTabVisibility === true};
        runtimeReentry.push(row);
        const owner = "recovery-fixture@example.invalid";
        const add = () => gb.addTab("about:blank", {
          triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
          inBackground:true, skipAnimation:true
        });
        let subject, peer, session;
        try {
          subject = add();
          peer = add();
          subject.setAttribute("floorpWorkspaceId", nonce);
          peer.setAttribute("floorpWorkspaceId", nonce);
          const hiding = scenario.endsWith("-hide");
          if (!hiding) {
            gb.hideTab(peer, owner);
            gb.hideTab(subject);
          }
          const snapshot = () => ({
            hidden:subject.hidden, claimed:ss.getCustomTabValue(subject,"hiddenBy") === owner,
            unclaimed:!ss.getCustomTabValue(subject,"hiddenBy"),
            peerHidden:peer.hidden, peerClaimed:ss.getCustomTabValue(peer,"hiddenBy") === owner,
            split:!!subject.splitview && subject.splitview === peer.splitview &&
              subject.splitview.tabs.includes(subject) && subject.splitview.tabs.includes(peer),
            grouped:!!subject.group, collapsed:!!subject.group?.collapsed,
            selected:gb.selectedTab === tabs[1] && !tabs[1].hidden,
            members:[subject,peer].every(t => t.isConnected && gb.tabs.includes(t) &&
              t.getAttribute("floorpWorkspaceId") === nonce)
          });
          const split = () => gb.addTabSplitView([subject,peer], {insertBefore:subject});
          const item = hiding ? null : command();
          const start = snapshot();
          row.ready = (hiding || !!item && !item.disabled) && start.hidden === !hiding &&
            start.unclaimed && start.peerHidden === !hiding && start.peerClaimed === !hiding &&
            start.selected && start.members &&
            !start.split && !start.grouped;
          if (!row.ready) continue;
          const applySession = async () => {
            const {openTabSession} = ChromeUtils.importESModule(base+"feature-host/TabSession.sys.mjs");
            const uuid = () => Services.uuid.generateUUID().toString();
            session = await openTabSession(win,{featureId:"workspaces",epoch:uuid(),generation:1},{
              eligible:()=>!PrivateBrowsingUtils.isWindowPrivate(win),
              uuid,signal:new win.AbortController().signal,now:()=>win.performance.now()
            });
            const view = session.observe();
            const {ref} = view.tabs[gb.tabs.indexOf(subject)];
            try {
              if (scenario === "session-show") session.apply(view.cursor,[],[ref]);
              else session.apply(view.cursor,[ref]);
              if (scenario === "session-release") session.close();
            } catch (error) {
              if (error.message !== "STALE" || scenario === "session-release") throw error;
              row.stale = true;
            }
            row.retired = !session.current;
          };
          if (hiding) {
            row.hides = row.peerHides = 0;
            peer.addEventListener("TabHide", () => row.peerHides++);
            subject.addEventListener("TabHide", () => {
              row.hides++;
              try {
                split();
                row.during = snapshot();
              } catch {
                row.callbackFailed = true;
              }
            }, {once:true});
            row.before = start;
            const legacy = scenario === "default-hide";
            if (legacy) gb.hideTab(subject, owner);
            else await applySession();
            row.after = snapshot();
            const {during,after} = row;
            row.passed = !row.callbackFailed && row.hides === 1 && !!during &&
              during.split && during.hidden && !during.peerHidden && !during.peerClaimed &&
              after.split && after.hidden && after.selected && after.members &&
              (legacy ? after.claimed && after.peerClaimed && after.peerHidden && row.peerHides === 1 :
                row.retired && row.stale && after.unclaimed && !after.peerClaimed &&
                  !after.peerHidden && row.peerHides === 0);
            continue;
          }
          peer.addEventListener("TabShow", () => row.peerShows++);
          subject.addEventListener("TabShow", () => row.shows++);
          if (scenario === "existing-split") split();
          if (scenario === "existing-group") {
            const group = gb.addTabGroup([subject]);
            group.collapsed = true;
          }
          subject.addEventListener("TabShow", () => {
            try {
              if (scenario === "reclaim-in-show") gb.hideTab(subject, owner);
              if (["split-in-show","default-show","session-show","session-release"].includes(scenario)) split();
              row.during = snapshot();
            } catch {
              row.callbackFailed = true;
            }
          }, {once:true});
          row.before = snapshot();
          if (scenario === "default-show") gb.showTab(subject);
          else if (scenario.startsWith("session-")) await applySession();
          else item.doCommand();
          row.after = snapshot();
          row.disabled = command().disabled;
          const {before, during, after} = row;
          const stale = scenario === "existing-group" || scenario === "existing-split";
          const reclaim = scenario === "reclaim-in-show";
          const paired = ["existing-split","split-in-show","default-show","session-show","session-release"]
            .includes(scenario);
          const grouped = scenario === "existing-group";
          row.passed = !row.callbackFailed && before.hidden && before.unclaimed &&
            before.peerHidden && before.peerClaimed && before.selected && before.members &&
            before.grouped === grouped && before.collapsed === grouped &&
            before.split === (scenario === "existing-split") &&
            row.shows === (stale ? 0 : 1) &&
            (stale ? !during : !!during && during.peerHidden && during.peerClaimed &&
              during.split === paired && during.selected && during.members &&
              (reclaim ? during.hidden && during.claimed : !during.hidden && during.unclaimed)) &&
            (scenario === "default-show" ?
              row.peerShows === 1 && !after.peerHidden && !after.peerClaimed :
              row.peerShows === 0 && after.peerHidden && after.peerClaimed) &&
            (scenario !== "session-show" || row.stale && row.retired) &&
            (scenario !== "session-release" || row.retired) &&
            after.split === paired && after.grouped === grouped && after.collapsed === grouped &&
            after.hidden === (stale || reclaim) && (reclaim ? after.claimed : after.unclaimed) &&
            after.selected && after.members && row.disabled;
        } catch {
          row.probeFailed = true;
          row.passed = false;
        } finally {
          try { session?.close(); } catch { row.cleanupFailed = true; }
          for (const t of [subject,peer]) {
            try {
              if (t?.isConnected) gb.removeTab(t,{animate:false});
            } catch {
              row.cleanupFailed = true;
            }
          }
          await Promise.resolve();
          row.restored = !row.cleanupFailed && gb.tabs.length === tabs.length &&
            tabs.every((t,j) => t === gb.tabs[j] && !t.hidden) && gb.selectedTab === tabs[1];
          row.passed = row.passed === true && row.restored;
        }
      }
    }
    const destination = uri("after-failure-" + key);
    check(tabs.every((tab, index) => !tab.hidden &&
      recordedURL(tab) === (afterFailure && index === 1 ? destination : uri(index))),
      "window " + i + " reachable session URLs");
    const selected = boot === "corrupt" || boot === "all-failed" ? 0 : 1;
    check(gb.selectedTab === tabs[selected], "window " + i + " selection");
    const loaded = url => gb.selectedTab === tabs[1] && !tabs[1].hasAttribute("pending") &&
      !ss.isTabRestoring(tabs[1]) && tabs[1].linkedBrowser.currentURI.spec === url &&
      !tabs[1].linkedBrowser.webProgress.isLoadingDocument;
    if (afterFailure) {
      const browser = tabs[1].linkedBrowser;
      await until(() => loaded(destination) && browser.canGoBack, "restored history after six failures");
      browser.goBack();
      await until(() => loaded(uri(1)) && browser.canGoForward, "restored previous document");
      browser.goForward();
      await until(() => loaded(destination), "restored latest document");
      check(gb.tabs.length === tabs.length && tabs.every((tab,j) => gb.tabs[j] === tab && !tab.hidden &&
        ss.getCustomTabValue(tab,nonce) === ids[j]) && gb.selectedTab === tabs[1],
        "window " + i + " Back and Forward preserve restored tabs and selection");
    }
    if (!prepare && !skipping) {
      gb.selectedTab = tabs[1-selected];
      check(gb.selectedTab === tabs[1-selected] && !gb.selectedTab.hidden, "window " + i + " switch");
      if (findbarLifecycle) gb.selectedTab = tabs[selected];
    }
    if (boot === "all-failed") {
      // Keep working despite startup failures. The following boot must
      // recover this new entry and the page the user had already visited.
      await until(() => loaded(uri(1)), "selected tab restored before navigation");
      const browser = tabs[1].linkedBrowser;
      browser.loadURI(Services.io.newURI(destination),
        {triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()});
      await until(async () => {
        if (!loaded(destination) || !browser.canGoBack) return false;
        await TabStateFlusher.flushWindow(win);
        const {entries,index = entries.length} = JSON.parse(ss.getTabState(tabs[1]));
        return entries[index-2]?.url === uri(1) && entries[index-1]?.url === destination;
      }, "SessionStore persisted work during failure");
      check(gb.selectedTab === tabs[1], "window " + i + " work continued with all hosts unavailable");
    }
    if (identityTrial) {
      if (afterFailure) {
        const extra = gb.addTab("about:robots", {
          triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal(),inBackground:true
        });
        try {
          await until(() => extra.linkedBrowser.currentURI.spec==="about:robots" &&
            !extra.linkedBrowser.webProgress.isLoadingDocument, "new tab after startup block");
          await TabStateFlusher.flushWindow(win);
          check(!coreId(extra), "window " + i + " blocked start does not mint IDs");
        } finally {
          gb.removeTab(extra,{animate:false});
        }
      }
      check(gb.tabs.length===tabs.length && tabs.every((t,j) => gb.tabs[j]===t &&
        coreId(t)===identities[j]) && gb.selectedTab===tabs[1-selected],
        "window " + i + " original Core IDs and selection survive browser actions");
    }
    if (boot === "corrupt") {
      tabs[0].setAttribute("floorpWorkspaceId", nonce);
      gb.hideTab(tabs[0]);
      await TabStateFlusher.flushWindow(win);
      check(tabs[0].hidden && !ss.getCustomTabValue(tabs[0], "hiddenBy"),
        "window " + i + " hidden workspace fixture");
    }
  }
  if (skipTrial) {
    ${skipTrialHost}
  }
  if (findbarLifecycle) {
    ${lifecycle}
  }
  async function preview(probe, overdue=false) {
    toggle();
    const get = suffix => first.document.getElementById(menuId + "-" + suffix);
    check(!get("preview") && !get("report"), "no persistent diagnostic text");
    get("diagnostics").doCommand();
    const report = get("report");
    check(get("preview")?.open && report && get("copy"), "diagnostic preview requires an explicit copy");
    const text = report.textContent;
    const summary = JSON.parse(text);
    check(summary.runtimeBuildID === Services.appinfo.appBuildID &&
      summary.runtimeVersion === Services.appinfo.platformVersion &&
      summary.features.length === 6 && summary.features.every(row =>
        Object.keys(row).sort().join() === "id,phase,reason,status,version"), "only local diagnostic fields");
    const item = summary.features.find(row => row.id === "findbar-placement");
    check(item.status === expected && (prepare ? item.version === "v1" && item.phase === "succeeded" :
      item.reason === (pendingOpening ? (overdue ? "startup_deadline" : null) : blocked ? "startup_blocked" : "startup_failed")), "verified phase or startup reason");
    check(!text.includes(profile) && !text.includes(nonce) && !text.includes("about:") &&
      !text.includes("://"), "no profile, private marker or URL");
    const copy = get("copy");
    const historyList = get("history-list");
    const details = get("history-details");
    const durations = get("history-durations");
    const activation = get("history-activation");
    const scopes = get("history-scopes");
    const identity=get("history-build");
    const executions=get("history-executions");
    if (probe) {
      const {copies, canaries, historyMarker} = probe;
      const dialog = get("preview");
      check(dialog.getBoundingClientRect().height > 0 &&
        Object.keys(summary).sort().join() === "features,runtimeBuildID,runtimeVersion", "visible preview field allowlist");
      if (allFailed) {
        check(summary.features.every(row => row.status === "failed" && row.reason === "startup_failed" &&
          row.version === null && row.phase === null), "preview reports all six induced startup failures");
      }
      const history = get("history");
      const disclosure = history?.querySelector("summary");
      check(disclosure && !history.open && historyList && !historyList.textContent,
        "local history is empty before explicit expansion");
      check(details && !details.textContent, "current details absent before explicit expansion");
      check(durations && !durations.textContent, "local times absent before explicit expansion");
      check(activation && !activation.textContent,"activation times absent before explicit expansion");
      check(scopes && !scopes.textContent, "scope counts absent before explicit expansion");
      check(identity && !identity.textContent && !text.includes(buildID2) && !text.includes("m0-schema-2"),"build details absent from closed history and shareable report");
      check(executions && !executions.textContent, "execution identifiers absent before disclosure");
      const loadedBefore=Components.utils.isESModuleLoaded(hostURI);
      disclosure.click();
      await until(() => history.open && historyList.textContent, "local history opened");
      const publications = recovery.localExecutions();
      const activeIds = summary.features.filter(row=>row.status==="active").map(row=>row.id).sort();
      check(publications.length===activeIds.length && (allFailed ? publications.length===0 : publications.length>0) &&
        publications.map(row=>row.id).sort().join()===activeIds.join() &&
        publications.every(row=>executions.textContent.includes(row.id+" · "+row.version+" · epoch "+row.epoch+
          " · generation "+row.generation+" · SHA-256 "+row.digest) &&
          !text.includes(row.epoch) && !text.includes(row.digest)),
        "only active publications expose digest and epoch in local history");
      const buildText=identity.textContent;
      check(buildText.includes("Floorp "+NoranekoConstants.version2) && buildText.includes("Core "+buildID2) &&
        buildText.includes("FeatureHost m0-schema-2") && buildText.length<=160 &&
        Components.utils.isESModuleLoaded(hostURI)===loadedBefore,"local build and host contract require no host initialization");
      if(loadedBefore){
        const binding=ChromeUtils.importESModule(hostURI).m0SignedPolicyBindingForTests();
        check(binding.hostSchema===2 && binding.hostBuildId==="m0-schema-2" &&
          buildText.includes(binding.hostBuildId),"shown contract agrees with actual signature admission");
      }
      const rows = JSON.parse(historyList.textContent);
      const times = durations.textContent;
      const measured = recovery.localDetails().filter(row => row.durationMs);
      const rendered = times.split("\\n").slice(1);
      check(measured.length === rendered.length && measured.length <= 6 &&
        measured.some(row => row.id === "findbar-placement") && (!allFailed || measured.length === 6) &&
        measured.every(({id,durationMs}, index) => {
          const ms = durationMs.opening;
          return Number.isSafeInteger(ms) && ms >= 0 && summary.features.some(row => row.id === id) &&
            rendered[index].startsWith(id+" · ") && rendered[index].endsWith(" "+ms);
        }), "actual Core opening times displayed for successful and failed starts");
      const current = Array.from(details.querySelectorAll("tbody tr"), row =>
        Array.from(row.cells, cell => cell.textContent));
      const count = (value, max) => value === "—" ||
        (Number.isInteger(Number(value)) && String(Number(value)) === value && Number(value) >= 0 && Number(value) <= max);
      check(current.length <= summary.features.length && current.every(row =>
        row.length === 6 && summary.features.some(f => row[0] === f.id) &&
        count(row[3], 2) && count(row[4], 2) && count(row[5], 128)),
        "current details have only known features and bounded counts");
      const scopeText = scopes.textContent;
      const live = recovery.localDetails().filter(row => "resources" in row);
      const lines = scopeText.split("\\n").slice(1);
      const ja = Services.locale.appLocaleAsBCP47.startsWith("ja");
      const phases=activation.textContent;
      const activationRows=recovery.localDetails().filter(row=>row.activationMs);
      const active=summary.features.filter(row=>row.status==="active");
      const phaseLines=phases.split("\\n").slice(1);
      check(activationRows.length===active.length && phaseLines.length===active.length &&
        (active.length>0 || !phases) && !text.includes("activationMs") &&
        activationRows.every(({id,activationMs:{start,windows}},i)=>
          active[i].id===id && [start,windows].every(ms=>Number.isSafeInteger(ms) && ms>=0) &&
          phaseLines[i]===[id,(ja?"機能の起動":"Feature startup")+" "+start,
            (ja?"初期ウィンドウへの接続":"Initial window connections")+" "+windows].join(" · ")),
        "activation times belong only to active generations and stay out of export");
      const scopeLabel = ja ? "ウィンドウスコープ数" : "Window scopes";
      const taskLabel = ja ? "未完了のタスク数" : "Pending tasks";
      check(lines.length === current.length && live.length === current.length &&
        live.every(({id,childScopes,pendingTasks}, i) =>
          current[i][0] === id && [childScopes,pendingTasks].every(value =>
            value === null || (Number.isInteger(value) && value >= 0 && value <= 128)) &&
          lines[i] === [id, scopeLabel+" "+(childScopes ?? "—"), taskLabel+" "+(pendingTasks ?? "—")].join(" · ")),
        "local scope counts match current hosts without identifiers for individual windows or tasks");
      check(Array.isArray(rows) && rows.every(row =>
        Object.keys(row).sort().join() === "id,results" && summary.features.some(f => row.id === f.id) &&
        Array.isArray(row.results) && row.results.length > 0 && row.results.length <= 8 &&
        row.results.every(result => Object.keys(result).sort().join() === "operation,status,version" &&
          ["install","enable","disable","update","rollback","startup_recovery"].includes(result.operation) &&
          ["succeeded","failed_restored","failed_quarantined","storage_failed"].includes(result.status))),
        "local history excludes arguments and identifiers of individual requests");
      if (allFailed) {
        check(rows.length === 0, "no invented history when all hosts failed startup");
        check(!current.length && !details.textContent, "no invented details for failed hosts");
        check(!scopeText, "no invented scope counts after all six startup failures");
      } else {
        check(rows.some(row => row.id === "findbar-placement" &&
          row.results.some(result => result.version === "v1" && result.status === "succeeded")),
          "local history contains the managed Findbar outcome");
        const findbar = current.find(row => row[0] === "findbar-placement");
        check(findbar && findbar[1] === (Services.locale.appLocaleAsBCP47.startsWith("ja") ? "検証済み" : "Verified") &&
          findbar.slice(2,5).every(v => v === "—") && findbar[5] !== "—",
          "verified Findbar has managed resource data and no pending operation or recovery episode");
        check(live.some(row => row.id === "findbar-placement" && row.childScopes === 2 && row.pendingTasks === 0),
          "Findbar counts both normal windows, excludes the private window and displays zero pending tasks");
      }
      check(canaries.every(value => !dialog.textContent.includes(value) && !text.includes(value)) &&
        !dialog.textContent.includes("data:text/html") && !dialog.textContent.includes(profile) &&
        !dialog.textContent.includes(nonce), "no normal or private page, form, title or URI in preview or local history");
      check(copies.length === 0, "opening diagnostics and history leaves the clipboard untouched");
      // Add a visible, local-only probe to distinguish a copy of the whole
      // dialog from a copy of the reviewed report. No journal is modified.
      historyList.textContent += historyMarker;
      details.textContent += historyMarker;
      durations.textContent += historyMarker;
      activation.textContent += historyMarker;
      scopes.textContent += historyMarker;
      identity.textContent += historyMarker;
      report.textContent = text + " ";
      copy.click();
      check(copies.length === 0, "changed preview cannot be copied");
      report.textContent = text;
      const replacement = report.cloneNode(false);
      replacement.textContent = "replacement preview";
      report.replaceWith(replacement);
      copy.click();
      check(copies.length === 0, "a replaced report cannot export its previous snapshot");
      replacement.replaceWith(report);
      const newButton = copy.cloneNode(true);
      copy.replaceWith(newButton);
      copy.click();
      check(copies.length === 0, "a detached copy control cannot export an open dialog");
      newButton.replaceWith(copy);
      copy.click();
      check(copies.length === 1 && copies[0] === text && !copies[0].includes(historyMarker) &&
        canaries.every(value => !copies[0].includes(value)),
        "explicit copy exports exactly the reviewed text once without canaries or history");
      disclosure.click();
      await until(() => !history.open && !historyList.textContent, "collapsed history cleared");
      check(!details.textContent, "collapsed current details cleared");
      check(!durations.textContent, "collapsed local times cleared");
      check(!activation.textContent,"collapsed activation times cleared");
      check(!scopes.textContent, "collapsed scope counts cleared");
      check(!identity.textContent && !executions.textContent,"collapsed build and execution details cleared");
      disclosure.click();
      await until(() => history.open && historyList.textContent, "reopened local history");
      check(!historyList.textContent.includes(historyMarker), "reopening creates a fresh local history");
      check(durations.textContent === times, "reopening restores only measured times");
      check(activation.textContent===phases,"reopening restores only actual activation times");
      check(scopes.textContent === scopeText, "reopening restores only actual scope counts");
      check(identity.textContent===buildText,"reopening restores original build details");
      check(!details.textContent.includes(historyMarker) &&
        details.querySelectorAll("tbody tr").length === current.length, "reopening refreshes the current details");
    }
    get("close").click();
    await until(() => !get("preview"), "preview removed");
    check(!report.textContent, "closed preview discarded");
    if (probe) {
      copy.click();
      check(!historyList.textContent && !get("history-list"), "closing preview discards open local history");
      check(!details.textContent && !get("history-details"), "closing preview discards open details");
      check(!durations.textContent && !get("history-durations"), "closing preview discards local times");
      check(!activation.textContent && !get("history-activation"), "closing preview discards activation times");
      check(!scopes.textContent && !get("history-scopes"), "closing preview discards scope counts");
      check(!executions.textContent && !get("history-executions"),"execution identifiers cleared");
      check(!identity.textContent && !get("history-build"),"closing preview discards build details");
      check(probe.copies.length === 1, "detached button cannot export a discarded snapshot");
    }
  }
  async function exerciseDiagnosticExport() {
    // Compare healthy startup and the restart with six failed hosts. The mock is
    // scoped to this owned headless process and never touches a real clipboard.
    const Ci = Components.interfaces;
    check(Components.classes["@mozilla.org/gfx/info;1"].getService(Ci.nsIGfxInfo).isHeadless,
      "diagnostic copy probe requires a headless browser");
    const contract = "@mozilla.org/widget/clipboardhelper;1";
    const registrar = Components.manager.QueryInterface(Ci.nsIComponentRegistrar);
    const original = registrar.contractIDToCID(contract);
    const cid = Services.uuid.generateUUID();
    const copies = [];
    const helper = {
      QueryInterface: ChromeUtils.generateQI(["nsIClipboardHelper"]),
      copyString(value) { copies.push(value); },
      copyStringToClipboard(value) { copies.push(value); },
    };
    let created = false;
    const factory = {
      QueryInterface: ChromeUtils.generateQI(["nsIFactory"]),
      createInstance(iid) { created = true; return helper.QueryInterface(iid); },
    };
    const canaries = [];
    const token = () => Services.uuid.generateUUID().toString().slice(1,-1);
    const selected = first.gBrowser.selectedTab;
    let pb, normalTab;
    async function openPage(win, isPrivate) {
      // Base64 keeps the literal body and input canaries out of the URL.
      // Only the loaded document can acknowledge the actual DOM values.
      const [uri, body, form, title] = [token(), token(), token(), token()];
      canaries.push(uri, body, form, title);
      const page = '<!doctype html><main>' + body + '</main><form><input name="draft"></form>' +
        '<script>const field=document.querySelector("input");field.value="' + form + '";' +
        'field.dispatchEvent(new Event("input",{bubbles:true}));' +
        'if(document.querySelector("main").textContent==="' + body + '"&&' +
        'new FormData(document.forms[0]).get("draft")==="' + form + '")document.title="' + title + '";</script>';
      const url = "data:text/html;base64," + btoa(page) + "#" + uri;
      const gb = win.gBrowser;
      const tab = gb.addTab(url, {triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal()});
      if (!isPrivate) normalTab = tab;
      gb.selectedTab = tab;
      await until(() => tab.linkedBrowser.currentURI.spec === url && tab.linkedBrowser.contentTitle === title,
        "synthetic document and form");
      check(PrivateBrowsingUtils.isWindowPrivate(win) === isPrivate && gb.selectedTab === tab &&
        (!isPrivate || !menu(win)), (isPrivate ? "private" : "normal") + " page and populated form verified");
    }
    registrar.registerFactory(cid, "Owned diagnostic copy probe", contract, factory);
    try {
      Components.classes[contract].getService(Ci.nsIClipboardHelper);
      check(created && registrar.contractIDToCID(contract).equals(cid), "copy service is the scoped test double");
      pb = first.OpenBrowserWindow({private:true});
      await until(() => ready(pb), "private diagnostic window");
      await openPage(pb,true);
      await openPage(first,false);
      await preview({copies, canaries, historyMarker:token()});
      toggle();
      const get = suffix => first.document.getElementById(menuId + "-" + suffix);
      get("diagnostics").doCommand();
      for (const action of ["remove", "close"]) {
        const preview = get("preview"), button = get("copy"), log = get("history");
        const contents = get("history-list"), text = get("report");
        if (action === "remove") {
          preview.remove();
          first.document.documentElement.appendChild(preview);
        } else preview.close();
        if (!preview.open) preview.showModal();
        button.click();
        log.open = true;
        log.dispatchEvent(new first.Event("toggle"));
        check(copies.length === 1 && !contents.textContent, action + " invalidates preview before observer delivery");
        await until(() => !preview.isConnected && !text.textContent, action + " discards preview");
        get("diagnostics").doCommand();
      }
      const moved = get("preview"), copy = get("copy"), history = get("history");
      const detached = get("history-details");
      history.removeChild(detached);
      history.open = true;
      history.dispatchEvent(new first.Event("toggle"));
      check(!detached.textContent && !get("history-list").textContent, "detached history stays empty");
      history.open = false;
      history.appendChild(detached);
      const list = get("history-list"), report = get("report");
      pb.document.documentElement.appendChild(pb.document.adoptNode(moved));
      if (!moved.open) moved.showModal();
      check(moved.ownerDocument === pb.document && moved.isConnected && moved.open,
        "moved preview fixture in private window");
      copy.click();
      history.open = true;
      history.dispatchEvent(new pb.Event("toggle"));
      check(copies.length === 1, "moved preview cannot export from private window");
      check(!list.textContent, "moved preview cannot populate history");
      await until(() => !moved.isConnected && !report.textContent, "moved preview discarded");
    } finally {
      try {
        registrar.unregisterFactory(cid, factory);
        registrar.registerFactory(original, "", contract, null);
        check(registrar.contractIDToCID(contract).equals(original), "original clipboard contract restored");
      } finally {
        if (pb && !pb.closed) pb.close();
        first.gBrowser.selectedTab = selected;
        if (normalTab?.isConnected) first.gBrowser.removeTab(normalTab, {animate:false});
      }
    }
    await until(() => pb.closed && windows().length === 2, "private diagnostic window closed");
    check(first.gBrowser.selectedTab === selected && first.gBrowser.tabs.length === 2,
      "diagnostic probe restored normal tab selection");
  }
  if (prepare || boot === "all-failed") await exerciseDiagnosticExport();
  else await preview();
  function toggle() {
    const popup = menu(first).querySelector("menupopup");
    popup.dispatchEvent(new first.Event("popupshowing", {bubbles:true}));
    return first.document.getElementById(menuId + "-startup");
  }
  ${geckoProbe}
  let nativeProbe;
  const backId = "back-button-visibility";
  const backStatus = () => recovery.snapshot().find(item => item.id === backId)?.status;
  const { observeBackButtonVisibility } = ChromeUtils.importESModule(base + "feature-host/BackButtonVisibility.sys.mjs");
  function backPolicy(win) {
    let policy;
    const release = observeBackButtonVisibility(win, value => { policy = value; });
    release();
    return policy;
  }
  if (prepare) {
    await until(() => backStatus() === "active" && normal.every(w => backPolicy(w) === "user-setting"),
      "Back policy visible in both windows");
    const forwardId = "forward-button-visibility";
    if (failPolicy) {
      await until(() => normal.every(w => recovery.windowPolicies(w).some(p => p.id === forwardId)),
        "Forward eligible in both windows");
    }
    const beforeTrial = JSON.stringify(recovery.diagnostics());
    const other = normal.find(w => w !== first);
    function trialCommand(id) {
      toggle();
      const button = first.document.getElementById(menuId + "-trial-" + id);
      check(button && !button.disabled, "trial command available " + id);
      button.doCommand();
      check(placement(other) === "top" && backPolicy(other) === "user-setting", "other window unaffected by " + id);
      return button;
    }
    if (failPolicy) {
      const { M0FeatureHost } = ChromeUtils.importESModule(hostURI);
      const { observeForwardButtonVisibility } =
        ChromeUtils.importESModule(base + "feature-host/ForwardButtonVisibility.sys.mjs");
      const forwardPolicy = win => {
        let current;
        const release = observeForwardButtonVisibility(win, value => { current = value; });
        release();
        return current;
      };
      const prototype = M0FeatureHost.prototype;
      const original = prototype.windowPolicyTrial;
      let faults = 0;
      let staleAnswer;
      // Only the comparison query fails. Both published effects stay live.
      try {
        prototype.windowPolicyTrial = function(win) {
          if (win === first && this.diagnostics.featureId === forwardId) {
            faults++;
            throw new Error("synthetic unavailable comparison");
          }
          return original.call(this, win);
        };
        trialCommand("start");
        toggle();
        check(faults >= 2 && !first.document.getElementById(menuId + "-trial-" + forwardId) &&
          recovery.windowPolicies(other).some(p => p.id === forwardId),
          "one unavailable policy omitted only in this window");
        trialCommand(backId);
        check(backPolicy(first) === null && placement(first) === "top" &&
          normal.every(w => forwardPolicy(w) === "user-setting"), "only Back suspended while Forward unavailable");
        trialCommand("yes");
        toggle();
        const result = first.document.getElementById(menuId + "-trial-result-0")?.getAttribute("label");
        check(result?.includes("findbar-placement v1") && !result.includes(forwardId) &&
          !result.includes(backId), "observation lists only included participants");
        trialCommand("end");
        trialCommand("start");
        trialCommand("findbar-placement");
        trialCommand(backId);
        toggle();
        staleAnswer = first.document.getElementById(menuId + "-trial-yes");
        check(staleAnswer && !staleAnswer.disabled && !placement(first) && !backPolicy(first) &&
          forwardPolicy(first)==="user-setting", "only the unlisted Forward effect remains");
      } finally {
        prototype.windowPolicyTrial = original;
      }
      // The comparison set has changed since this menu was rendered. Do
      // not render again before exercising the original command.
      staleAnswer.doCommand();
      check(placement(first)==="top" && backPolicy(first)==="user-setting" &&
        placement(other)==="top" && backPolicy(other)==="user-setting",
        "newly available Forward interrupts stale answer and restores both effects immediately");
      toggle();
      check(first.document.getElementById(menuId+"-trial-interrupted")?.disabled &&
        !first.document.getElementById(menuId+"-trial-result-0") &&
        !first.document.getElementById(menuId+"-trial-end"),
        "stale answer was not recorded as a comparison without effects");
      check(recovery.windowPolicies(first).some(p => p.id === forwardId) &&
        normal.every(w => forwardPolicy(w) === "user-setting" && backPolicy(w) === "user-setting") &&
        JSON.stringify(recovery.diagnostics()) === beforeTrial, "healthy comparison restored without durable change");
    }
    trialCommand("start");
    trialCommand("yes");
    const stale = trialCommand(backId);
    check(placement(first) === "top" && backPolicy(first) === null, "Findbar alone");
    trialCommand("no");
    stale.doCommand();
    check(backPolicy(first) === null, "detached trial control cannot restore a policy");
    menu(first).querySelector("menupopup").appendChild(stale);
    stale.doCommand();
    stale.remove();
    check(backPolicy(first) === null, "reinserted old trial command stays retired");
    trialCommand(backId);
    trialCommand("findbar-placement");
    check(placement(first) === null && backPolicy(first) === "user-setting", "Back alone");
    trialCommand("no");
    trialCommand("unknown");
    toggle();
    const guidance = ["interaction", "limits"].map(id => first.document.getElementById(menuId + "-trial-" + id));
    check(guidance.every(item => item?.disabled && item.getAttribute("label")?.trim()) &&
      guidance[0].getAttribute("label") !== guidance[1].getAttribute("label"),
      "comparison explains interactions and limits separately from user observations");
    const results = first.document.querySelectorAll('[id^="floorp-feature-recovery-trial-result-"]');
    const sets = Array.from(results, item => item.getAttribute("label"));
    check(sets.length === 4 && sets[0].includes(backId) && sets[0].includes("findbar-placement") &&
      sets[0].includes("v1") && sets[1].includes("findbar-placement") && !sets[1].includes(backId) &&
      sets[2].includes(backId) && !sets[2].includes("findbar-placement") && sets[2] !== sets[3],
      "reproduced, absent and unknown observations retain combinations and versions");
    trialCommand("end");
    toggle();
    check(guidance.every(item => !first.document.getElementById(item.id)) &&
      !first.document.getElementById(menuId + "-trial-result-0"), "comparison guidance and observations cleared on restore");
    check(placement(first) === "top" && backPolicy(first) === "user-setting" &&
      JSON.stringify(recovery.diagnostics()) === beforeTrial, "initial effects restored without durable change");
    trialCommand("start");
    let endedInNotification = false;
    const stopWatching = observeFindbarPlacement(first, value => {
      if (value !== null || endedInNotification) return;
      const end = first.document.getElementById(menuId + "-trial-end");
      if (!end || end.disabled) return;
      endedInNotification = true;
      end.doCommand();
    });
    try {
      trialCommand("findbar-placement");
      check(endedInNotification && placement(first) === "top" &&
        backPolicy(first) === "user-setting" && JSON.stringify(recovery.diagnostics()) === beforeTrial,
        "ending from a synchronous policy notification restores the window before any menu refresh");
    } finally {
      stopWatching();
    }
    nativeProbe = await withStalledFeature(async () => {
      // Leave a second comparison open in another window. Retiring Back
      // must restore Findbar there without another menu opening.
      function otherCommand(id) {
        menu(other).querySelector("menupopup").dispatchEvent(new other.Event("popupshowing", {bubbles:true}));
        const item = other.document.getElementById(menuId+"-trial-"+id);
        check(item && !item.disabled, "peer trial command "+id);
        item.doCommand();
      }
      otherCommand("start");
      otherCommand("findbar-placement");
      check(placement(first) === "top" && placement(other) === null &&
        backPolicy(other) === "user-setting", "only the second window excludes Findbar");
      toggle();
      const detached = first.document.getElementById(menuId + "-" + backId);
      toggle();
      detached.dispatchEvent(new first.Event("command", {bubbles:true}));
      check(!detached.isConnected && backStatus()==="active", "discarded menu cannot disable the live host");
      const disable = first.document.getElementById(menuId + "-" + backId);
      check(disable && !disable.disabled, "active Back command available");
      const peerStop = other.document.getElementById(menuId + "-" + backId);
      check(peerStop && !peerStop.disabled, "other window still shows active Back");
      disable.doCommand();
      await until(() => backStatus() === "disabled", "Back disabled via Core menu");
      check(normal.every(w => backPolicy(w) === null && placement(w) === "top"),
        "disabling Back removes both registrations and leaves Findbar active");
      const stopped = JSON.stringify(recovery.localHistory());
      peerStop.doCommand();
      await new Promise(resolve=>Services.tm.dispatchToMainThread(resolve));
      toggle();
      const confirmed = first.document.getElementById(menuId + "-" + backId);
      check(peerStop.isConnected && peerStop.disabled && confirmed.disabled &&
        peerStop.getAttribute("label")===confirmed.getAttribute("label") &&
        stopped===JSON.stringify(recovery.localHistory()) && backStatus()==="disabled",
        "stale peer command reflects the confirmed disable without another transaction");
      menu(other).querySelector("menupopup").dispatchEvent(new other.Event("popupshowing", {bubbles:true}));
      check(other.document.getElementById(menuId+"-trial-interrupted")?.disabled &&
        !other.document.getElementById(menuId+"-trial-end"),
        "other window reports the interruption after restoring the surviving policy");
    });
    check(!recovery.localDetails().some(r=>r.id===backId && r.activationMs) &&
      recovery.localDetails().some(r=>r.id==="findbar-placement" && r.activationMs),
      "only the surviving policy retains its activation times");
    // Back is stopped. Exercise the registry alone in its now-vacant slot.
    // Neither a replacement nor a second delivery may escape the release
    // of the lease while its preview notification is still on the stack.
    const {publishBackButtonVisibility:publish}=ChromeUtils.importESModule(
      base+"feature-host/BackButtonVisibility.sys.mjs");
    const afterStop=JSON.stringify(recovery.diagnostics());
    for(const resume of [false,true]){
      const lease=publish(first,"user-setting");
      let armed=false,refusal,unexpected,fresh,off,watch;
      const seen=[];
      try {
        if(resume)lease.include(false);
        off=observeBackButtonVisibility(first,()=>{
          if(!armed)return;
          armed=false;
          lease();
          try{unexpected=publish(first,"browser-default");}
          catch(error){refusal=error.message;}
        });
        watch=observeBackButtonVisibility(first,value=>seen.push(value));
        armed=true;
        lease.include(resume);
        const initial=resume?null:"user-setting";
        check(!unexpected && refusal==="back button visibility already owned" &&
          JSON.stringify(seen)===JSON.stringify([initial,null]),
          "synchronous retirement fences replacement and ends preview delivery, resume="+resume);
        fresh=publish(first,"browser-default");
        lease();
        check(backPolicy(first)==="browser-default" && backPolicy(other)===null &&
          JSON.stringify(seen)===JSON.stringify([initial,null,"browser-default"]),
          "only a later independent owner can publish, resume="+resume);
      }finally{
        watch?.();off?.();fresh?.();unexpected?.();lease();
      }
      check(normal.every(w=>backPolicy(w)===null && placement(w)==="top") &&
        backStatus()==="disabled" && JSON.stringify(recovery.diagnostics())===afterStop,
        "registry exercise leaves startup and peer policies unchanged");
    }
  } else {
    await until(() => backStatus() !== "starting", "Back startup complete");
    check(backStatus() === (blocked ? "stopped" : allFailed ? "failed" : "disabled") && normal.every(w => backPolicy(w) === null),
      "Back stays off across restarts");
  }
  const obsolete = toggle();
  const button = toggle();
  check(!prefs.getBoolPref("nora.dev.findbar_placement_process",false) &&
    ["enable","update"].every(op=>!first.document.getElementById(menuId+"-"+op+"-findbar-placement")),
    "no Findbar lifecycle trial commands without process opt-in");
  check(!obsolete.isConnected && button !== obsolete, "menu entry replaced");
  obsolete.dispatchEvent(new first.Event("command", {bubbles:true}));
  check(recovery.blockedOnStartup === blocked, "discarded menu cannot change startup intent");
  check(button && !button.disabled && (button.getAttribute("checked") === "true") === blocked,
    "recovery menu reflects saved state");
  if (prepare || blocked || boot === "all-failed") {
    const other = normal.find(w => w !== first);
    menu(other).querySelector("menupopup").dispatchEvent(new other.Event("popupshowing", {bubbles:true}));
    const concurrent = other.document.getElementById(menuId + "-startup");
    check(concurrent && !concurrent.disabled && (concurrent.getAttribute("checked") === "true") === blocked,
      "both windows show the same initial recovery choice");
    button.doCommand();
    await until(() => recovery.blockedOnStartup === !blocked, "menu command completed");
    check(recovery.blocked === blocked && (toggle().getAttribute("checked") === "true") === !blocked,
      "menu command changes next startup only");
    concurrent.doCommand();
    check(recovery.blocked === blocked && recovery.blockedOnStartup === !blocked &&
      (concurrent.getAttribute("checked") === "true") === !blocked,
      "the matching action from a second window does not undo the first");
  }
  if (allFailed || afterFailure) {
    for (const win of normal) {
      const control = menu(win);
      control.querySelector("menupopup").dispatchEvent(new win.Event("popupshowing", {bubbles:true}));
      const item = id => win.document.getElementById(menuId + "-" + id);
      check(!control.hidden && ["startup","diagnostics"].every(id => item(id) && !item(id).disabled) &&
        recovery.snapshot().every(({id,status}) => status === expected && item(id)?.disabled),
        "Core menu retains recovery controls and no unavailable feature action");
    }
    check(!ChromeUtils.getAllDOMProcesses().some(p =>
      p.remoteType?.startsWith("webIsolated=https://fh-") && p.remoteType.endsWith(".invalid")),
      "no hosted child after session, menu and navigation checks");
    if (afterFailure) {
      check(!Components.utils.isESModuleLoaded(hostURI) && recovery.blocked && !recovery.blockedOnStartup,
        "restoring the next startup choice does not import the host in this process");
    } else if (!missingHost) {
      check(ChromeUtils.importESModule(hostURI).m0PayloadEvaluationsForTests() === 0,
        "recovery controls do not evaluate any failed payload");
    }
  }
  return {checks, runtimeReentry, preloaded, nativeProbe, status: status(), runtime: Services.appinfo.version};
})().then(finish, error => finish({checks, runtimeReentry, error: String(error)}));
`;

export function recoveryPlan(args: readonly string[]) {
  const failPolicy = args[0] === "--unavailable-policy";
  const identityTrial = args[0] === "--missing-host-identity";
  const missingHost = args[0] === "--missing-host" || identityTrial;
  const findbarLifecycle = args[0] === "--findbar-lifecycle";
  const skipPending = args[0] === "--skip-pending";
  const skipTrial = args[0] === "--skip-failed" || skipPending;
  if (
    args.length !==
      (failPolicy || missingHost || findbarLifecycle || skipTrial ? 1 : 0)
  ) {
    throw new Error(
      "Expected no options, --unavailable-policy, --findbar-lifecycle, --skip-failed, --skip-pending, --missing-host or --missing-host-identity",
    );
  }
  const boots = missingHost
    ? ["seed-without-host", "all-failed", "blocked-after-failure"]
    : findbarLifecycle
    ? ["active", "disabled", "resumed"]
    : skipTrial
    ? [skipPending ? "skip-pending" : "skip-failed", "skipped"]
    : [
      "active",
      "blocked",
      "corrupt",
      "hidden",
      "all-failed",
      "blocked-after-failure",
    ];
  return {
    failPolicy,
    identityTrial,
    missingHost,
    findbarLifecycle,
    skipTrial,
    boots,
  };
}

async function run() {
  const {
    failPolicy,
    identityTrial,
    missingHost,
    findbarLifecycle,
    skipTrial,
    boots,
  } = recoveryPlan(Deno.args);
  assertProcessRecoveryPlatform(Deno.build.os);
  const nonce = crypto.randomUUID();
  const dir = join(PROJECT_ROOT, "_dist", "feature-recovery-" + nonce);
  const profile = join(dir, "profile");
  const journal = join(
    profile,
    "floorp-feature-findbar-placement",
    "state.json",
  );
  const port = reservePort();
  let server = reservePort();
  while (server === port) server = reservePort();
  await Deno.mkdir(dir, { mode: 0o700 });
  await writePrivateProfile(profile, port, server);
  // user.js gets reapplied on every launch. Seed the opt-ins only once
  // so a restart tests the actual preference saved by the recovery menu.
  const optIns = `user_pref("nora.dev.findbar_placement_feature", true);
user_pref("nora.dev.back_button_visibility_feature", ${!findbarLifecycle});`;
  if (skipTrial) {
    await Deno.writeTextFile(
      join(profile, "prefs.js"),
      `${optIns}
user_pref("nora.dev.findbar_placement_process", true);
user_pref("nora.dev.back_button_visibility_process", true);
`,
      { createNew: true, mode: 0o600 },
    );
  }
  await Deno.writeTextFile(
    join(profile, "user.js"),
    `
${skipTrial ? "" : optIns}
${identityTrial ? 'user_pref("nora.dev.tab_session_identity", true);' : ""}
${
      findbarLifecycle
        ? 'user_pref("nora.dev.findbar_placement_process", true);'
        : ""
    }
${
      failPolicy
        ? 'user_pref("nora.dev.forward_button_visibility_feature", true);'
        : ""
    }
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
  assert(buildID2);
  const path = join(dir, "trace.json");
  console.log(path);
  const journals = [
    "findbar-placement",
    "back-button-visibility",
    "hub-panel-menu",
    "forward-button-visibility",
    "multirow-newtab-placement",
    "tab-strip-wheel-guard",
  ].map((id) => join(profile, "floorp-feature-" + id));
  let expectedJournal: Uint8Array;
  try {
    for (const [index, boot] of boots.entries()) {
      if (boot === "skip-failed" || boot === "skip-pending") {
        expectedJournal = new TextEncoder().encode('{"schema":');
        await Deno.mkdir(journals[0], { mode: 0o700 });
        await Deno.writeFile(journal, expectedJournal, { createNew: true });
      }
      if (boot === "corrupt") {
        expectedJournal = new TextEncoder().encode('{"schema":');
        assertEquals(await Deno.realPath(journal), journal);
        await Deno.writeFile(journal, expectedJournal, { create: false });
      }
      if (boot === (missingHost ? "seed-without-host" : "all-failed")) {
        await Deno.writeTextFile(
          join(profile, "user.js"),
          `
user_pref("nora.dev.hub_menu_feature", true);
user_pref("nora.dev.hub_menu_manual_host", false);
user_pref("nora.dev.multirow_newtab_feature", true);
user_pref("nora.dev.forward_button_visibility_feature", true);
user_pref("nora.dev.tab_strip_wheel_guard_feature", true);
`,
          { append: true },
        );
      }
      if (boot === "all-failed" && !missingHost) {
        // The following blocked restart must leave these same files alone.
        for (const root of journals) {
          await Deno.mkdir(root, { recursive: true, mode: 0o700 });
          assertEquals(await Deno.realPath(root), root);
          const file = join(root, "state.json");
          try {
            await Deno.writeFile(file, expectedJournal!, { createNew: true });
          } catch (error) {
            if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
            assertEquals(await Deno.realPath(file), file);
            await Deno.writeFile(file, expectedJournal!, { create: false });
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
      const pid = launch.root.pid;
      const probe = new FeatureProcessProbe();
      let child: Awaited<ReturnType<FeatureProcessProbe["start"]>> | undefined;
      try {
        await launch.client.send("WebDriver:SetTimeouts", { script: 45000 });
        if (boot === "blocked") {
          child = await probe.start();
          assert(child.pid !== pid);
          await child.ping();
          await child.stall();
        }
        const { value } = await launch.client.sendWithTimeout(
          "WebDriver:ExecuteAsyncScript",
          {
            script: recoveryScript,
            args: [{
              boot,
              nonce,
              pid,
              profile,
              buildID2,
              failPolicy,
              missingHost,
              identityTrial,
              findbarLifecycle,
              skipTrial,
              probeRuntime: Deno.execPath(),
              probeFixture:
                new URL("./feature_host_process_fixture.ts", import.meta.url)
                  .href,
            }],
          },
          50000,
        );
        trace.scenarios.push({
          boot,
          pid,
          buildID2,
          failPolicy,
          missingHost,
          identityTrial,
          findbarLifecycle,
          skipTrial,
          skipFailed: Deno.args[0] === "--skip-failed",
          environment: Deno.build.target,
          mode: "test",
          externalProbePid: child?.pid,
          ...value,
        });
        if (boot === "hidden") {
          for (const window of [0, 1]) {
            const trials = value.runtimeReentry.filter((
              row: { window: number },
            ) => row.window === window);
            trace.assertions.push({
              id: "Single-tab Runtime support in window " + window,
              detail: boot,
              passed: trials.length === 10 &&
                trials.every((row: { supported: boolean }) => row.supported),
            });
          }
          for (const row of value.runtimeReentry) {
            trace.assertions.push({
              id: "Tab visibility window " + row.window + " " + row.scenario,
              detail: boot,
              passed: row.passed === true,
            });
          }
        }
        assert(!value.error, boot + " " + value.error);
        assert(value.checks.length > 0);
        for (const id of value.checks) {
          trace.assertions.push({ id, detail: boot, passed: true });
        }
        if (child) {
          assertEquals(probe.placement, "top");
          await assertRejects(child.ping, Error, "heartbeat deadline");
          assertEquals(probe.placement, null);
          assertEquals((await child.status).signal, "SIGKILL");
          trace.assertions.push({
            id:
              "external probe stalled across tab switches and menu command, then revoked",
            detail: boot,
            passed: true,
          });
        }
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
        // Reuse the ownership monitor to reap stragglers, verify port closure,
        // and terminate only this synthetic browser if a check failed.
        await Promise.all([child?.stop(), killBrowser(launch)]);
      }
      if (skipTrial) {
        assertEquals(await Deno.readFile(journal), expectedJournal!);
        const back = JSON.parse(
          await Deno.readTextFile(join(journals[1], "state.json")),
        );
        assertEquals(back.desiredEnabled, true);
        assertEquals(back.selectedHealth, "verified");
        assertEquals(back.lastOutcome.request.op, "startup_recovery");
        assertEquals(back.lastOutcome.status, "succeeded");
        trace.assertions.push({
          id: "orderly shutdown preserves failed bytes and healthy Back intent",
          detail: boot,
          passed: true,
        });
        await recordTrace(path, trace);
        continue;
      }
      if (findbarLifecycle) {
        const state = JSON.parse(await Deno.readTextFile(journal));
        const samples = trace.scenarios[index].samples;
        assert(Array.isArray(samples));
        const operations = boot === "active"
          ? ["startup_recovery", "update", "rollback", "disable"]
          : boot === "disabled"
          ? ["disable", "enable"]
          : ["startup_recovery"];
        assertEquals(
          samples.map((sample: { op: string }) => sample.op),
          operations,
        );
        assertEquals(state.desiredEnabled, boot !== "active");
        assertEquals(state.lastOutcome.request.op, operations.at(-1));
        assertEquals(state.lastOutcome.status, "succeeded");
        assertEquals(state.stateRevision, samples.at(-1).revision);
        assertEquals(state.selectedDigest, samples.at(-1).digest);
        assertEquals(state.selectedVersion, "v1");
        if (boot === "disabled") {
          const first = trace.scenarios[0].samples;
          assert(Array.isArray(first));
          assertEquals(samples[0].revision, first.at(-1).revision);
        }
        trace.assertions.push({
          id: "Findbar journal matches menu commands after orderly shutdown",
          detail: boot,
          passed: true,
        });
        await recordTrace(path, trace);
        continue;
      }
      if (missingHost) {
        for (const root of journals) {
          await assertRejects(() => Deno.lstat(root), Deno.errors.NotFound);
        }
        trace.assertions.push({
          id: "no feature directories created without the host module",
          detail: boot,
          passed: true,
        });
        await recordTrace(path, trace);
        continue;
      }
      if (boot === "all-failed" || boot === "blocked-after-failure") {
        for (const root of journals) {
          assertEquals(
            await Deno.readFile(join(root, "state.json")),
            expectedJournal!,
          );
        }
        trace.assertions.push({
          id: "all six corrupt journals unchanged after orderly exit",
          detail: boot,
          passed: true,
        });
        await recordTrace(path, trace);
        continue;
      }
      const back = JSON.parse(
        await Deno.readTextFile(
          join(profile, "floorp-feature-back-button-visibility", "state.json"),
        ),
      );
      assertEquals(back.desiredEnabled, false);
      assertEquals(back.lastOutcome.status, "succeeded");
      assertEquals(back.lastOutcome.request.op, "disable");
      trace.scenarios[index].backDigest = back.selectedDigest;
      const bytes = await Deno.readFile(journal);
      if (boot === "active") {
        const state = JSON.parse(new TextDecoder().decode(bytes));
        assertEquals(state.desiredEnabled, true);
        assertEquals(state.selectedVersion, "v1");
        assertEquals(state.selectedHealth, "verified");
        assert(/^[a-f0-9]{64}$/.test(state.selectedDigest));
        trace.scenarios[0].findbarDigest = state.selectedDigest;
        expectedJournal = bytes;
      } else {
        assertEquals(bytes, expectedJournal!);
      }
      trace.assertions.push({
        id: "journal and orderly restart",
        detail: boot,
        passed: true,
      });
      await recordTrace(path, trace);
    }
    assertEquals(trace.scenarios.map((scenario) => scenario.boot), boots);
    if (!missingHost && !findbarLifecycle && !skipTrial) {
      const trials = trace.assertions.filter((a) =>
        a.id.startsWith("Tab visibility window ")
      );
      assertEquals(
        new Set(trials.map((a) => a.id)).size,
        20,
        "all trials in both windows",
      );
    }
    assertEquals(
      trace.assertions.filter((a) => !a.passed).map((a) => a.id),
      [],
    );
    console.log("Passed", trace.assertions.length, "checks");
  } catch (error) {
    trace.failure = String(error);
    throw error;
  } finally {
    await recordTrace(path, trace);
  }
}

if (import.meta.main) await run();
