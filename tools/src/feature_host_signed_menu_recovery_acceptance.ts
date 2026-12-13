// SPDX-License-Identifier: MPL-2.0

// UV-09. Linux dev assembly with free default Vite ports. No distribution server.
// deno run -A tools/src/feature_host_signed_menu_recovery_acceptance.ts
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { validateM3cSignedJournal } from "../../browser-features/modules/modules/feature-host/M3cSignedJournal.ts";
import { verifySignedFeaturePackage } from "../../browser-features/modules/modules/feature-host/package/FeaturePackageVerifier.ts";
import { HUB_PANEL_MENU_DEFINITION } from "../../browser-features/packages/hub-panel-menu/catalog.ts";
import { PROJECT_ROOT } from "./defines.ts";
import { run, stop } from "./dev_server.ts";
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
import { createHubPanelMenuM3eFixtureBundle } from "./hub_panel_menu_m3e_fixture.ts";
import { resolveAutoDevPortOffset } from "./port_offset.ts";

const { featureId, fixtures } = HUB_PANEL_MENU_DEFINITION;

async function signedMenus() {
  const { hostSchema, hostBuildId, runtimeBuildIds, capabilities } =
    fixtures["hub-menu-v1"].compatibility;
  const { policy, packages } = await createHubPanelMenuM3eFixtureBundle({
    hostSchema,
    hostBuildId,
    runtimeBuildId: runtimeBuildIds[0],
    capabilities,
  });
  async function pin(version: "hub-menu-v1" | "hub-menu-v2") {
    const { bytes, releaseSequence, packageSha256 } = packages[version];
    const verified = await verifySignedFeaturePackage(bytes, policy);
    const sourceSha256 = fixtures[version].digest;
    assertEquals(verified.packageSha256, packageSha256);
    assertEquals(verified.manifest.sourceSha256, sourceSha256);
    assertEquals(verified.manifest.version, version);
    assertEquals(
      verified.manifest.compatibility,
      fixtures[version].compatibility,
    );
    return {
      bytes,
      metadata: { version, packageSha256, sourceSha256, releaseSequence },
    };
  }
  return { policy, v1: await pin("hub-menu-v1"), v2: await pin("hub-menu-v2") };
}

// The restart receives only the policy, transaction identity and hashes. No
// package bytes, registry stand-ins, restored journal copies or patched actors.
const exercise = String.raw`
const {boot, nonce, launchId, pid, profile, buildID2, policy, v1, v2, bytes, original} = arguments[0];
const finish = arguments[arguments.length-1];
const checks = [], children = [], menus = [];
const txId = "uv09-signed-menu-update";
function check(ok,label) {
  if (!ok) throw new Error(label);
  checks.push(label);
}
async function until(probe,label) {
  const deadline = Date.now()+20000;
  while (!await probe()) {
    if (Date.now()>=deadline) throw new Error("timeout "+label);
    await new Promise(resolve=>setTimeout(resolve,40));
  }
}
(async () => {
  const prefs = Services.prefs;
  const base = "resource://noraneko/modules/";
  const id = policy.featureId;
  check(id==="hub-panel-menu" && Services.appinfo.processID===pid &&
    Services.dirsvc.get("ProfD",Components.interfaces.nsIFile).path===profile,"owned parent and profile");
  await until(()=>{
    if (prefs.getStringPref("nora.startup.error","")) throw new Error("legacy chrome startup error");
    return prefs.getStringPref("nora.startup.mode","")==="dev" &&
      prefs.getStringPref("nora.startup.loader","")==="loaded";
  },"dev chrome loader");
  check(prefs.getBoolPref("nora.dev.allow_http_loader") && prefs.getBoolPref("nora.dev.hub_menu_feature") &&
    prefs.getBoolPref("nora.dev.hub_menu_manual_host") && prefs.getBoolPref("nora.dev.hub_panel_menu_process") &&
    Components.utils.isESModuleLoaded(base+"BrowserGlue.sys.mjs") &&
    ChromeUtils.importESModule(base+"NoranekoConstants.sys.mjs").NoranekoConstants.buildID2===buildID2,
    "current dev Core and three HUB opt-ins");
  const load = name=>ChromeUtils.importESModule(base+"feature-host/"+name+".sys.mjs");
  const {featureRecovery} = ChromeUtils.importESModule(base+"BrowserGlue.sys.mjs");
  const manual = () => load("HubPanelMenuBootstrap").hubPanelMenuStartupSelectionForTests()==="manual" &&
    featureRecovery.snapshot().find(row=>row.id===id)?.status==="manual";
  const registry = load("AppMenuRegistry").getSharedAppMenuRegistry();
  const {m0PayloadEvaluationsForTests:count} = load("FeatureHost");
  const catalog = load("HubPanelMenuFixtures").HUB_PANEL_MENU_FIXTURES;
  const signed = load("M3cSignedExecution");
  const {PrivateBrowsingUtils} = ChromeUtils.importESModule("resource://gre/modules/PrivateBrowsingUtils.sys.mjs");
  const windows = ()=>Array.from(Services.wm.getEnumerator("navigator:browser"));
  const ready = w=>!w.closed && w.gBrowserInit?.delayedStartupFinished && w.gBrowser && w.PanelUI;
  const first = windows()[0];
  await until(()=>ready(first) && first.SessionStore,"first window");
  await first.SessionStore.promiseInitialized;
  await first.SessionStore.promiseAllWindowsRestored;
  const pair = windows();
  if (pair.length===1) pair.push(first.OpenBrowserWindow());
  check(pair.length===2,"two windows in this profile");
  await until(()=>pair.every(w=>ready(w) && w.document.getElementById("PanelUI-menu-button")) &&
    registry.diagnosticsForTests.connections===2,"both real chrome menu adapters");
  check(manual() && windows().length===2 && pair.every(w=>!PrivateBrowsingUtils.isWindowPrivate(w)) &&
    catalog[v1.version].digest===v1.sourceSha256 && catalog[v2.version].digest===v2.sourceSha256,
    "manual startup and pinned signed sources in two normal windows");
  const live = ()=>ChromeUtils.getAllDOMProcesses().filter(p=>
    p.canSend && /^webIsolated=https:\/\/fh-menu-[a-f0-9-]{36}\.invalid$/.test(p.remoteType));
  async function identify(version) {
    const procs = live();
    check(procs.length===1,"one process for "+version);
    const [proc] = procs;
    const {osPid:childPid,childID} = proc;
    const row = (await ChromeUtils.requestProcInfo()).children.find(p=>p.pid===childPid);
    const actor = proc.getExistingActor("NRWindowPolicyProcess");
    check(childPid>0 && pid!==childPid && childID>0 && row?.childID===childID &&
      row.type==="webIsolated" && "webIsolated="+row.origin===proc.remoteType &&
      row.windows.length===0 && await actor.sendQuery("Health")===version,
      "dedicated healthy "+version+" process without tabs");
    children.push({pid:childPid,childID,version});
    return {proc,actor,pid:childPid,childID};
  }
  async function retired(child) {
    await until(async()=>!child.proc.canSend && !(await ChromeUtils.requestProcInfo()).children.some(
      row=>row.pid===child.pid || row.childID===child.childID),"old menu process exit");
    let stale = false;
    try { await child.actor.sendQuery("Health"); } catch { stale = true; }
    check(stale,"retired actor refuses queries");
  }
  function registration(phase) {
    const d = registry.diagnosticsForTests;
    check(manual() && d.connections===2 && d.staged===(phase!=="idle") &&
      d.published===(phase==="active") && d.enabled===(phase==="active") &&
      !d.pendingAcknowledgements,"two adapters and exact "+phase+" registration");
  }

  const baseline = pair.map(w=>({tabs:[...w.gBrowser.tabs],selected:w.gBrowser.selectedTab}));
  const opened = [];
  const onOpen = event=>opened.push(event.target);
  for (const w of pair) w.gBrowser.tabContainer.addEventListener("TabOpen",onOpen);
  const intact = ()=>pair.every((w,i)=>w.gBrowser.selectedTab===baseline[i].selected &&
    w.gBrowser.tabs.length===baseline[i].tabs.length && baseline[i].tabs.every((t,j)=>w.gBrowser.tabs[j]===t));
  function revokeButtons(nodes) {
    const before = opened.length;
    for (const [i,node] of nodes.entries()) {
      check(!node.isConnected,"old button detached from window "+i);
      node.dispatchEvent(new pair[i].Event("command"));
    }
    check(opened.length===before && intact(),"old commands cannot open a tab in either window");
  }
  async function observeMenus(kind) {
    const nodes = [];
    for (const [i,win] of pair.entries()) {
      const label = kind+" window "+i;
      const doc = win.document, g = win.gBrowser;
      const buttons = ()=>doc.querySelectorAll("#appMenu-floorp-hub-button");
      const settings = ()=>doc.getElementById("appMenu-settings-button");
      win.focus();
      await until(()=>Services.focus.activeWindow===win,label+" foreground");
      await win.PanelUI.show();
      const popup = win.PanelUI.panel;
      await until(()=>popup.state==="open" && settings() &&
        (kind==="absent" || buttons().length),label+" real app menu");
      const before = opened.length;
      if (kind==="absent") {
        check(!buttons().length,label+" no hosted or fallback button");
      } else {
        const node = buttons()[0];
        nodes.push(node);
        const fallback = kind==="fallback" ? "recovery-unavailable" : null;
        check(buttons().length===1 && node.isConnected && node.previousElementSibling===settings() &&
          node.getClientRects().length && node.getAttribute("label")?.trim() &&
          node.getAttribute("data-floorp-feature-host-fallback")===fallback &&
          node.disabled===(kind==="staged"),label+" one correct item after Settings");
        if (kind==="staged") {
          node.dispatchEvent(new win.Event("command"));
          check(opened.length===before && intact(),label+" unpublished command inert");
        } else {
          node.click();
          await until(()=>opened.length>before,label+" TabOpen");
          const tab = opened[before];
          const hub = uri=>uri?.split("#")[0]==="about:hub";
          await until(()=>g.selectedTab===tab && hub(tab.linkedBrowser.currentURI.spec) &&
            hub(tab.linkedBrowser.browsingContext.currentWindowGlobal?.documentURI?.spec) &&
            !tab.linkedBrowser.webProgress.isLoadingDocument && popup.state==="closed",label+" selected HUB loaded");
          check(opened.length===before+1 && g.tabs.length===baseline[i].tabs.length+1 &&
            !baseline[i].tabs.includes(tab),label+" click opens exactly one new HUB tab");
          g.removeTab(tab,{animate:false});
          g.selectedTab = baseline[i].selected;
        }
      }
      if (popup.state!=="closed") win.PanelUI.hide();
      await until(()=>popup.state==="closed",label+" menu closed");
      check(intact(),label+" existing selections and tab order unchanged");
      menus.push({kind,window:i,opens:opened.length-before});
    }
    return nodes;
  }

  const commit = boot==="commit", interrupt = boot==="interrupt";
  const blocked = boot==="quarantine" || boot==="blocked";
  check(!live().length && count()===0 && !!bytes===commit,"no automatic Feature evaluation or injected restart bytes");
  const file = PathUtils.join(profile,"floorp-hotfix-signed-tests-v1",nonce,id,"state.json");
  let writes=0, expectedRevision=original?.expectedRevision, old, previousButtons;
  const result = snapshot=>({nonce,launchId,checks,children,menus,snapshot,writes,evaluations:count(),
    runtime:Services.appinfo.version});
  try {
    registration("idle");
    await observeMenus("absent");
    const open = commit ? signed.createSignedFeatureHostForTests : signed.reopenSignedFeatureHostForTests;
    const host = await open(nonce,id,true,{trustKind:"core-system-principal",policy},{
      isolatedWindowPolicyForTests:true,
      async afterDurableWriteForTests(snapshot) {
        writes++;
        const outcome=snapshot.lastOutcome;
        if (outcome?.txId!==txId || outcome.status!=="committed_pending_publish") return;
        if (!(commit && snapshot.pending===null || interrupt && snapshot.pending?.phase==="CANDIDATE_READY")) return;
        check(snapshot.selectedDigest===v2.packageSha256 && outcome.request.op==="update" &&
          outcome.request.expectedRevision===expectedRevision && outcome.request.target===v2.packageSha256 &&
          (!interrupt || snapshot.pending.targetDigest===v2.packageSha256),
          "original v2 transaction at durable publication boundary");
        if (commit) {
          await retired(old);
          revokeButtons(previousButtons);
        }
        const pending = await identify(v2.version);
        check(!commit || pending.pid!==old.pid && pending.childID!==old.childID,"fresh v2 candidate");
        registration("staged");
        await observeMenus("staged");
        registration("staged");
        finish(result(snapshot));
        // Keep this write suspended until the external driver verifies the
        // on-disk bytes and kills its own Linux process tree.
        await new Promise(()=>{});
      },
    });
    const revision = ()=>host.diagnostics().revision;
    if (commit) {
      for (const item of [v1,v2]) {
        const metadata = await host.stage(Uint8Array.from(bytes[item.version]));
        check(Object.keys(item).every(key=>item[key]===metadata[key]),"verified exact "+item.version+" package");
        if (item===v1) {
          check((await host.install("install",revision(),v1.packageSha256)).status==="succeeded" &&
            !count() && !live().length,"v1 inert installation");
          check((await host.enable("enable",revision())).status==="succeeded" &&
            host.diagnostics().selectedPackageSha256===v1.packageSha256 &&
            host.windowIdsForTests().length===2,"v1 enabled in both windows");
          registration("active");
          old=await identify(v1.version);
          previousButtons=await observeMenus("hosted");
        }
      }
      check(count()===1,"v2 staging inert");
      expectedRevision=revision();
      await host.update(txId,expectedRevision,v2.packageSha256);
      throw new Error("missed durable menu update boundary");
    }
    if (interrupt) throw new Error("missed v2 menu republication fence");
    const state = host.diagnostics();
    const outcome = host.queryOutcome(txId);
    const before = await IOUtils.readUTF8(file);
    const recovered = JSON.parse(before).lifecycle;
    check(state.selectedPackageSha256===v2.packageSha256 && state.selectedHealth==="verified" &&
      state.rollback?.packageSha256===v1.packageSha256 && outcome.txId===txId &&
      outcome.selectedVersion===v2.packageSha256 && !recovered.pending &&
      outcome.status===(blocked ? "failed_quarantined" : "succeeded"),"committed signed v2 retained with v1 rollback");
    const publishing=boot==="publish";
    check(state.blocked===blocked && state.desiredEnabled===(publishing || blocked) &&
      host.windowIdsForTests().length===(publishing ? 2 : 0),"recovered intent and window ownership");
    registration(publishing ? "active" : "idle");
    if (publishing) {
      old=await identify(v2.version);
      previousButtons=await observeMenus("hosted");
    } else {
      check(!count() && !live().length && writes===(boot==="quarantine" ? 1 : 0),
        "disabled or quarantined startup evaluates no payload");
      await observeMenus(blocked ? "fallback" : "absent");
    }
    const beforeWrites=writes;
    const replay=await host.update(txId,expectedRevision,v2.packageSha256);
    check(replay.status===outcome.status && replay.selectedVersion===outcome.selectedVersion &&
      beforeWrites===writes && before===await IOUtils.readUTF8(file) && count()===Number(publishing),
      "same transaction cannot write or evaluate a second time");
    if (publishing) {
      const same=await identify(v2.version);
      check(same.proc===old.proc && same.actor===old.actor,"replay kept the original v2 actor");
      registration("active");
      const nodes=await observeMenus("hosted");
      check(nodes.every((node,i)=>node===previousButtons[i]),"replay reuses both original buttons");
      check((await host.disable("disable",revision())).status==="succeeded" &&
        !host.diagnostics().desiredEnabled,"disabled recovered v2");
      await retired(old);
      revokeButtons(nodes);
      await observeMenus("absent");
    }
    registration("idle");
    check(!host.windowIdsForTests().length && !live().length && intact(),"no remaining signed window or process");
    await host.close();
    check(host.cleanupDiagnosticsForTests().proven,"verified signed host cleanup");
    if (blocked) await observeMenus("absent");
    return {...result((await IOUtils.readJSON(file)).lifecycle),outcome,replay,recovered};
  } finally {
    for (const w of pair) w.gBrowser.tabContainer.removeEventListener("TabOpen",onOpen);
  }
})().then(finish,error=>finish({nonce,launchId,checks,children,menus,error:String(error)}));
`;

async function runRecovery() {
  assertProcessRecoveryPlatform(Deno.build.os);
  const nonce = crypto.randomUUID();
  const dir = join(
    PROJECT_ROOT,
    "_dist",
    "feature-signed-menu-recovery-" + nonce,
  );
  const path = join(dir, "trace.json");
  const port = reservePort();
  let server = reservePort();
  while (server === port) server = reservePort();
  await Deno.mkdir(dir, { mode: 0o700 });
  const trace = await buildTrace(nonce, port, server);
  console.log(path);
  try {
    const buildID2 =
      (await Deno.readTextFile(join(PROJECT_ROOT, "_dist", "buildid2"))).trim();
    assert(buildID2);
    const { policy, v1, v2 } = await signedMenus();
    assertEquals(policy.runtimeBuildId, trace.runtimeExpectedBuildId);
    const trialInputs = await signedTrialInputs(policy, v1.bytes, v2.bytes);
    assertEquals(
      await resolveAutoDevPortOffset(),
      0,
      "default Vite ports must be free",
    );
    await run(console.log);
    let launchId = 0;
    for (
      const steps of [
        ["commit", "publish", "disabled"],
        ["commit", "interrupt", "quarantine", "blocked"],
      ]
    ) {
      const profile = join(dir, "profile-" + steps[1]);
      await writePrivateProfile(profile, port, server);
      const prefs = {
        "nora.dev.allow_http_loader": true,
        "security.chrome_baseline_csp.enabled": false,
        "browser.startup.homepage": "about:blank",
        "browser.startup.page": 1,
        "browser.warnOnQuit": false,
        "browser.tabs.warnOnClose": false,
        "dom.ipc.processPrelaunch.enabled": false,
        "nora.dev.hub_menu_feature": true,
        "nora.dev.hub_menu_manual_host": true,
        "nora.dev.hub_panel_menu_process": true,
        "noraneko.features.enabled": JSON.stringify({
          common: ["./hub-panel-menu/index.ts"],
          static: [],
        }),
      };
      await Deno.writeTextFile(
        join(profile, "user.js"),
        Object.entries(prefs).map(([key, value]) =>
          "user_pref(" + JSON.stringify(key) + ", " + JSON.stringify(value) +
          ");\n"
        ).join(""),
        { append: true },
      );
      const file = join(
        profile,
        "floorp-hotfix-signed-tests-v1",
        nonce,
        featureId,
        "state.json",
      );
      let previous: Uint8Array | undefined;
      let original: unknown;
      let attempt: unknown;
      for (const boot of steps) {
        const commit = boot === "commit", interrupt = boot === "interrupt";
        const disabled = boot === "disabled" || boot === "publish";
        const blocked = boot === "quarantine" || boot === "blocked";
        console.log("Boot", steps[1], boot);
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
          trialInputs,
          launchId,
          pid,
          profile,
          buildID2,
          environment: Deno.build.target,
          mode: "dev",
        };
        trace.scenarios.push(scenario);
        let before: Uint8Array;
        let live: number | undefined;
        try {
          await launch.client.send("WebDriver:SetTimeouts", { script: 90000 });
          const { value } = await launch.client.sendWithTimeout(
            "WebDriver:ExecuteAsyncScript",
            {
              script: exercise,
              args: [{
                boot,
                nonce,
                launchId,
                pid,
                profile,
                buildID2,
                policy,
                v1: v1.metadata,
                v2: v2.metadata,
                original: original ?? null,
                bytes: commit
                  ? {
                    [v1.metadata.version]: [...v1.bytes],
                    [v2.metadata.version]: [...v2.bytes],
                  }
                  : null,
              }],
            },
            95000,
          );
          Object.assign(scenario, value, { trialInputs });
          assertEquals(value.nonce, nonce);
          assertEquals(value.launchId, launchId);
          assert(!value.error, boot + " " + value.error);
          assert(value.checks.length > 0);
          for (const id of value.checks) {
            trace.assertions.push({ id, detail: boot, passed: true });
          }
          const expectedMenus = commit
            ? ["absent", "hosted", "staged"]
            : interrupt
            ? ["absent", "staged"]
            : boot === "publish"
            ? ["absent", "hosted", "hosted", "absent"]
            : blocked
            ? ["absent", "fallback", "absent"]
            : ["absent", "absent"];
          assertEquals(
            value.menus,
            expectedMenus.flatMap((kind) =>
              [0, 1].map((window) => ({
                kind,
                window,
                opens: Number(kind === "hosted" || kind === "fallback"),
              }))
            ),
          );
          assertEquals(
            value.evaluations,
            commit ? 2 : interrupt || boot === "publish" ? 1 : 0,
          );
          assertEquals(await Deno.realPath(file), file);
          before = await Deno.readFile(file);
          const journal = validateM3cSignedJournal(
            JSON.parse(new TextDecoder().decode(before)),
            featureId,
          );
          const state = value.snapshot;
          assertEquals(journal.lifecycle, state);
          const digest = v2.metadata.packageSha256;
          assertEquals(journal.highWater, {
            packageSha256: digest,
            releaseSequence: 2,
          });
          scenario.highWater = journal.highWater;
          assertEquals(journal.packages.length, 2);
          for (const { metadata, bytes } of [v1, v2]) {
            assertEquals(
              journal.packages.find((item) =>
                item.packageSha256 === metadata.packageSha256
              ),
              metadata,
            );
            const cached = join(
              profile,
              "floorp-signed-package-cache-v1",
              "tests",
              nonce,
              featureId,
              metadata.packageSha256,
            );
            assertEquals(await Deno.realPath(cached), cached);
            assertEquals(await Deno.readFile(cached), bytes);
          }
          assertEquals(state.selectedVersion, digest);
          assertEquals(state.selectedDigest, digest);
          assertEquals(state.selectedHealth, "verified");
          assertEquals(
            state.selectedHealthBuild.runtimeBuildId,
            launch.buildId,
          );
          assertEquals(state.rollbackVersion, v1.metadata.packageSha256);
          assertEquals(state.rollbackDigest, v1.metadata.packageSha256);
          assertEquals(state.desiredEnabled, !disabled);
          assertEquals(
            state.blockedReason,
            blocked ? "publication-retry-interrupted" : null,
          );
          if (commit) {
            original = state.lastOutcome.request;
            attempt = state.attempt;
            assertEquals(state.attempt.attemptedDigests, [digest]);
            assertEquals(state.attempt.rejectedDigests, []);
            assertEquals(state.attempt.request, original);
          }
          const outcome = commit || interrupt
            ? state.lastOutcome
            : value.outcome;
          assertEquals(outcome.txId, "uv09-signed-menu-update");
          assertEquals(outcome.request, original);
          assertEquals(outcome.request.featureId, featureId);
          assertEquals(outcome.request.op, "update");
          assertEquals(outcome.request.target, digest);
          assertEquals(outcome.selectedVersion, digest);
          assertEquals(state.attempt, disabled ? null : attempt);
          if (interrupt) {
            assertEquals(state.pending.txId, outcome.txId);
            assertEquals(state.pending.phase, "CANDIDATE_READY");
            assertEquals(state.pending.targetDigest, digest);
            assertEquals(state.pending.request, original);
          } else assertEquals(state.pending, null);
          if (commit || interrupt) {
            assertEquals(outcome.status, "committed_pending_publish");
            live = value.children.at(-1).pid;
            assert(live && live !== pid);
          } else {
            assertEquals(value.replay, outcome);
            assertEquals(
              outcome.status,
              blocked ? "failed_quarantined" : "succeeded",
            );
            if (disabled) {
              assertEquals(state.lastOutcome.txId, "disable");
              assertEquals(state.lastOutcome.status, "succeeded");
              if (boot === "publish") {
                assertEquals(value.recovered.lastOutcome, outcome);
                assertEquals(value.recovered.attempt, null);
                assertEquals(value.recovered.desiredEnabled, true);
              }
            } else assertEquals(state.lastOutcome, outcome);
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
          if (live !== undefined) {
            assert(
              killed.processes.some((p) => p.pid === live),
              "owned signed HUB process interrupted",
            );
          }
        }
        previous = await Deno.readFile(file);
        assertEquals(previous, before);
        await Deno.writeFile(
          join(dir, "journal-after-kill-" + launchId + ".json"),
          previous,
          { createNew: true, mode: 0o600 },
        );
        trace.assertions.push({
          id: "signed menu journal and cached bytes verified across SIGKILL",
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
    try {
      await recordTrace(path, trace);
    } finally {
      await stop();
    }
  }
}

if (import.meta.main) await runRecovery();
