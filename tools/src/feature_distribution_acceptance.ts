// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals } from "@std/assert";
import { encodeBase64Url, encodeHex } from "@std/encoding";
import { join } from "@std/path";
import {
  serializeM3cSignedJournal,
  validateM3cSignedJournal,
} from "../../browser-features/modules/modules/feature-host/M3cSignedJournal.ts";
import {
  signFeaturePackage,
  verifySignedFeaturePackage,
} from "../../browser-features/modules/modules/feature-host/package/FeaturePackageVerifier.ts";
import type { FeaturePackagePolicy } from "../../browser-features/modules/modules/feature-host/package/types.ts";
import { BACK_BUTTON_VISIBILITY_DEFINITION as back } from "../../browser-features/packages/back-button-visibility/catalog.ts";
import { HUB_PANEL_MENU_DEFINITION as hub } from "../../browser-features/packages/hub-panel-menu/catalog.ts";
import { TAB_STRIP_WHEEL_GUARD_DEFINITION as wheel } from "../../browser-features/packages/tab-strip-wheel-guard/catalog.ts";
import { wheelChromeHelpers } from "./feature_distribution_wheel.ts";
import { sleep } from "./async_utils.ts";
import { MarionetteClient } from "./browser_connector.ts";
import { PROJECT_ROOT } from "./defines.ts";
import {
  run as startDevServers,
  stop as stopDevServers,
} from "./dev_server.ts";
import { reservePort } from "./hotfix_process_recovery.ts";
import { resolveAutoDevPortOffset } from "./port_offset.ts";
import { installHubPanelMenuM3ePublicCa } from "./hub_panel_menu_m3e_fixture.ts";
import { startM3dPackageHttpsFixture } from "./m3d_package_https_fixture.ts";
import type {
  Binding,
  Candidate,
} from "./feature_distribution_acceptance.types.ts";

const binary = join(PROJECT_ROOT, "_dist", "bin", "floorp", "floorp");
const encoder = new TextEncoder();
const keyId = "distribution-acceptance-package";

async function sha256(bytes: Uint8Array): Promise<string> {
  return encodeHex(await crypto.subtle.digest("SHA-256", bytes.slice()));
}

function newKey(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey("Ed25519", false, [
    "sign",
    "verify",
  ]) as Promise<CryptoKeyPair>;
}

async function publicKey(key: CryptoKeyPair): Promise<string> {
  return encodeBase64Url(await crypto.subtle.exportKey("raw", key.publicKey));
}

async function manifest(
  candidate: Candidate,
  key: CryptoKeyPair,
): Promise<Uint8Array> {
  const selection = {
    featureId: candidate.featureId,
    packageSha256: candidate.packageSha256,
  };
  const signature = encodeBase64Url(
    await crypto.subtle.sign(
      "Ed25519",
      key.privateKey,
      encoder.encode(
        `floorp-feature-distribution:v1\n${JSON.stringify(selection)}`,
      ),
    ),
  );
  return encoder.encode(JSON.stringify({ ...selection, signature }));
}

// Keep the regular signed path as a control. This option changes only
// the dedicated test profiles opened by this CLI.
const isolatedSigned = Deno.args.includes("--isolated-signed");

const chromeHelpers = `
  const root = "resource://noraneko/modules/feature-host/";
  const { M0FeatureHost, m0SignedPolicyBindingForTests, m0PayloadEvaluationsForTests } =
    ChromeUtils.importESModule(root + "FeatureHost.sys.mjs");
  const signed = ChromeUtils.importESModule(root + "M3cSignedExecution.sys.mjs");
  const { setTimeout } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
  const win = Services.wm.getMostRecentWindow("navigator:browser");
  const g = win.gBrowser;
  const state = win.__floorpDistributionQA ??= { hosts: Object.create(null) };
  const principal = Services.scriptSecurityManager.getSystemPrincipal();
  function check(value, label) { if (!value) throw new Error(label); }
  async function wait(label, probe, timeout = 12000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const result = probe();
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    throw new Error(label + " timed out");
  }
  function childPrefix(id) {
    if (!${isolatedSigned}) return null;
    if (id === "hub-panel-menu") return "webIsolated=https://fh-menu-";
    if (id === "tab-strip-wheel-guard") return "webIsolated=https://fh-wheel-";
    if (id === "back-button-visibility") return "webIsolated=https://fh-back-";
    return null;
  }
  async function checkSignedChild(host, closed = false) {
    const prefix = childPrefix(host.featureId);
    if (!prefix) return;
    const live = () => ChromeUtils.getAllDOMProcesses().filter(
      child => child.canSend && child.remoteType?.startsWith(prefix));
    const status = closed ? null : host.diagnostics();
    if (!status?.desiredEnabled || status.blocked) {
      await wait("no retired child for " + host.featureId, () => !live().length);
      return;
    }
    await wait("one child for " + host.featureId, () => live().length === 1);
    const [child] = live();
    const row = (await ChromeUtils.requestProcInfo()).children.find(p => p.pid === child.osPid);
    check(child.osPid > 0 && child.osPid !== Services.appinfo.processID &&
      row?.type === "webIsolated" && row.childID === child.childID &&
      row.windows?.length === 0 && "webIsolated=" + row.origin === child.remoteType,
      "dedicated signed " + host.featureId + " process");
    const actor = child.getExistingActor("NRWindowPolicyProcess");
    check(await actor.sendQuery("Health") === status.selected.version, "healthy signed " + host.featureId);
    return actor;
  }
  async function openHost(id, policy, reopen) {
    const open = reopen ? signed.reopenSignedFeatureHostForTests : signed.createSignedFeatureHostForTests;
    const hooks = childPrefix(policy.featureId) ? {isolatedWindowPolicyForTests:true} : undefined;
    const host = await open(id, policy.featureId, true, { trustKind: "core-system-principal", policy }, hooks);
    state.hosts[policy.featureId] = host;
    await checkSignedChild(host);
  }
  async function operate(featureId, action, digest) {
    const host = state.hosts[featureId];
    const result = await host[action](Services.uuid.generateUUID().toString().slice(1,-1), host.diagnostics().revision, digest);
    check(result.status === "succeeded", action + ": " + JSON.stringify(result));
    if (digest) check(host.diagnostics().selectedPackageSha256 === digest, action + " selected the requested package");
    await checkSignedChild(host);
  }
  async function checkHub(expectedFallback) {
    const menu = win.document.getElementById("appMenu-popup");
    win.document.getElementById("PanelUI-menu-button").click();
    await wait("HUB application menu opened", () => menu.state === "open");
    const button = await wait("one enabled HUB item (fallback=" + expectedFallback + ")", () => {
      const nodes = win.document.querySelectorAll("#appMenu-floorp-hub-button");
      return nodes.length === 1 && !nodes[0].disabled &&
        nodes[0].getAttribute("data-floorp-feature-host-fallback") === expectedFallback && nodes[0];
    }).catch(error => {
      // Distinguish the adapter, owner, child and UI without exporting the
      // journal, window identity or menu content from the test profile.
      const { getSharedAppMenuRegistry } = ChromeUtils.importESModule(root + "AppMenuRegistry.sys.mjs");
      const nodes = win.document.querySelectorAll("#appMenu-floorp-hub-button");
      const status = state.hosts["hub-panel-menu"]?.diagnostics();
      const childCount = ChromeUtils.getAllDOMProcesses().filter(proc =>
        proc.canSend && proc.remoteType?.startsWith("webIsolated=https://fh-menu-")).length;
      throw new Error(error.message + " " + JSON.stringify({
        registry: getSharedAppMenuRegistry().diagnosticsForTests,
        desired: status?.desiredEnabled, blocked: status?.blocked, childCount,
        open: menu.state === "open", items: nodes.length, disabled: !!nodes[0]?.disabled,
        fallback: !!nodes[0]?.hasAttribute("data-floorp-feature-host-fallback"),
      }));
    });
    const previous = g.selectedTab;
    const existing = new Set(g.tabs);
    const opened = [];
    const onTabOpen = event => opened.push(event.target);
    const home = uri => uri === "about:hub" || uri === "about:hub#/overview/home";
    g.tabContainer.addEventListener("TabOpen", onTabOpen);
    try {
      button.click();
      const tab = await wait("HUB click opened a new tab", () => opened[0]);
      await wait("new HUB tab selected and its document loaded", () => {
        const browser = tab.linkedBrowser;
        return g.selectedTab === tab && home(browser.currentURI.spec) &&
          home(browser.browsingContext.currentWindowGlobal?.documentURI?.spec) &&
          !browser.webProgress.isLoadingDocument;
      });
      menu.hidePopup();
      await wait("HUB application menu closed", () => menu.state === "closed");
      check(opened.length === 1 && !existing.has(tab) &&
        [...g.tabs].filter(candidate => !existing.has(candidate)).length === 1,
        "HUB click must open exactly one new tab; TabOpen count=" + opened.length);
    } finally {
      g.tabContainer.removeEventListener("TabOpen", onTabOpen);
      if (menu.state !== "closed") menu.hidePopup();
      for (const tab of [...g.tabs]) if (!existing.has(tab)) g.removeTab(tab, { animate: false });
      g.selectedTab = previous;
    }
  }
  async function checkHubDisabled() {
    const { getSharedAppMenuRegistry } = ChromeUtils.importESModule(root + "AppMenuRegistry.sys.mjs");
    const registry = getSharedAppMenuRegistry().diagnosticsForTests;
    check(!registry.published && !registry.staged && !registry.enabled, "disabled HUB left a signed registration");
    const menu = win.document.getElementById("appMenu-popup");
    win.document.getElementById("PanelUI-menu-button").click();
    try {
      await wait("application menu opened after disabling HUB", () => menu.state === "open");
      check(!win.document.getElementById("appMenu-floorp-hub-button"), "disabled HUB left a menu button");
    } finally {
      menu.hidePopup();
      await wait("application menu closed after disabling HUB", () => menu.state === "closed");
    }
  }
  async function prepareBack() {
    const pref = "floorp.design.configs";
    await wait("Back configuration", () => Services.prefs.prefHasUserValue(pref));
    const config = JSON.parse(Services.prefs.getStringPref(pref));
    config.globalConfigs = {...config.globalConfigs, userInterface: "proton"};
    config.uiCustomization ??= {};
    config.uiCustomization.chromeExtras = {...config.uiCustomization.chromeExtras, autohideBackButton: true};
    config.uiCustomization.special = {...config.uiCustomization.special, hideForwardBackwardButton: false};
    Services.prefs.setStringPref(pref, JSON.stringify(config));
    state.backFirst = "data:text/html,featurehost-distribution-first";
    state.backSecond = "data:text/html,featurehost-distribution-second";
    state.backTab = g.addTab(state.backFirst, { triggeringPrincipal: principal });
    g.selectedTab = state.backTab;
    const pinned = await M0FeatureHost.openBackButtonVisibility();
    const closed = await pinned.shutdown();
    check(!closed.timedOut && !closed.errors.length, "pinned Back host stopped for manual acceptance");
  }
  ${wheelChromeHelpers}
  async function checkBack(hidden, second = false) {
    g.selectedTab = state.backTab;
    const button = win.document.getElementById("back-button");
    await wait("Back button (hidden=" + hidden + ", second=" + second + ")", () => {
      const css = win.getComputedStyle(button);
      return state.backTab.linkedBrowser.currentURI.spec === (second ? state.backSecond : state.backFirst) &&
        (button.getAttribute("disabled") === "true") === !second &&
        (hidden ? Number(css.opacity) === 0 && css.pointerEvents === "none" :
          Number(css.opacity) > 0 && css.display !== "none" && button.getBoundingClientRect().width > 0);
    });
  }
`;

async function browser<T>(
  client: MarionetteClient,
  script: string,
  ...args: unknown[]
): Promise<T> {
  const response = await client.sendWithTimeout(
    "WebDriver:ExecuteAsyncScript",
    {
      script:
        `const done = arguments[arguments.length - 1]; const args = Array.from(arguments).slice(0, -1);
      (async () => { ${chromeHelpers}\n${script} })().then(value => done({ value }), error => done({ error: String(error) }));`,
      args,
    },
    40_000,
  );
  if (response?.value?.error || !response?.value) {
    throw new Error(response?.value?.error ?? "missing browser result");
  }
  return response.value.value as T;
}

// Exercise the real built-in roots independently of the signed QA roots. The
// latter are deliberately available to test distribution denial in production.
async function checkWindowPolicyBuildGates(
  client: MarionetteClient,
  production: boolean,
) {
  await browser(
    client,
    String.raw`
    const [production] = args;
    const prefs = Services.prefs;
    const mode = "nora.startup.mode";
    const saved = prefs.getStringPref(mode);
    check(prefs.getBoolPref("nora.dev.findbar_placement_feature") &&
      prefs.getBoolPref("nora.dev.findbar_placement_process"), "both Findbar opt-ins set at startup");
    check(prefs.getBoolPref("nora.dev.back_button_visibility_feature") &&
      prefs.getBoolPref("nora.dev.back_button_visibility_process"), "both Back opt-ins set at startup");
    const { featureRecovery } = ChromeUtils.importESModule("resource://noraneko/modules/BrowserGlue.sys.mjs");
    const findbar = ChromeUtils.importESModule(root+"FindbarPlacement.sys.mjs");
    const back = ChromeUtils.importESModule(root+"BackButtonVisibility.sys.mjs");
    const adapter = root+"WindowPolicyProcess.sys.mjs";
    const policies = [{
      id: "findbar-placement", expected: "top",
      digest: findbar.FINDBAR_PLACEMENT_DEFINITION.fixtures.v1.digest,
      isolated: /^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/,
      observe: findbar.observeFindbarPlacement, hosted: findbar.usesHostedFindbarPlacement,
      open: () => M0FeatureHost.openFindbarPlacement(),
      denial: "findbar placement requires dev/test opt-in",
    }, {
      id: "back-button-visibility", expected: "user-setting",
      digest: back.BACK_BUTTON_VISIBILITY_DEFINITION.fixtures.v1.digest,
      isolated: /^webIsolated=https:\/\/fh-back-[a-f0-9-]{36}\.invalid$/,
      observe: back.observeBackButtonVisibility, hosted: back.usesHostedBackButtonVisibility,
      open: () => M0FeatureHost.openBackButtonVisibility(),
      denial: "back button visibility requires dev/test opt-in",
    }];
    if (production) {
      for (const [name,key,pref,prefix] of [
        ["ForwardButtonVisibility","FORWARD_BUTTON_VISIBILITY","forward_button_visibility","forward"],
        ["MultirowNewtabPlacement","MULTIROW_NEWTAB","multirow_newtab","multirow"],
        ["TabStripWheelGuard","TAB_STRIP_WHEEL_GUARD","tab_strip_wheel_guard","wheel"],
      ]) {
        const api = ChromeUtils.importESModule(root+name+".sys.mjs");
        const item = api[key+"_DEFINITION"];
        check(prefs.getBoolPref("nora.dev."+pref+"_feature") &&
          prefs.getBoolPref("nora.dev."+pref+"_process"),name+" opt-ins set");
        policies.push({
          id:item.featureId, digest:item.fixtures.v1.digest,
          isolated:new RegExp("^webIsolated=https://fh-"+prefix+"-"),
          observe:api["observe"+name], hosted:api["usesHosted"+name],
          open:()=>M0FeatureHost["open"+name](),
          denial:item.featureId.replaceAll("-"," ")+" requires dev/test opt-in",
        });
      }
      const menu = ChromeUtils.importESModule(root+"HubPanelMenuFixtures.sys.mjs").HUB_PANEL_MENU_DEFINITION;
      const bootstrap = ChromeUtils.importESModule(root+"HubPanelMenuBootstrap.sys.mjs");
      check(prefs.getBoolPref("nora.dev.hub_menu_feature") &&
        prefs.getBoolPref("nora.dev.hub_menu_manual_host") &&
        prefs.getBoolPref("nora.dev.hub_panel_menu_process"),"all signed menu opt-ins set");
      policies.push({
        id:menu.featureId, digest:menu.fixtures["hub-menu-v1"].digest, version:"hub-menu-v1",
        isolated:/^webIsolated=https:\/\/fh-menu-/,
        hosted:bootstrap.usesExperimentalHubPanelMenu,
        open:()=>M0FeatureHost.openHubPanelMenu(true),
        denial:"M0 host is dev/test opt-in only",
      });
    }
    const status = policy => featureRecovery.snapshot().find(row=>row.id===policy.id)?.status;
    await wait("built-in startup settled",()=>policies.every(status) &&
      !featureRecovery.snapshot().some(row=>row.status==="starting"));
    const isolated = proc => policies.some(policy=>policy.isolated.test(proc.remoteType));
    const children = () => ChromeUtils.getAllDOMProcesses().filter(isolated);
    let launches=0, callbacks=0, publications=0;
    const placements = policies.filter(p=>p.id!=="hub-panel-menu");
    check(placements.length===(production ? 5 : 2),"every placement has an observer");
    const releases = placements.map(policy=>policy.observe(win, value=>{
      policy.value = value;
      if (value!==null) publications++;
    }));
    async function active(policy) {
      const host = await policy.open();
      const live = children().filter(proc=>policy.isolated.test(proc.remoteType));
      const tag = "dev positive control "+policy.id;
      check(status(policy)==="active", tag+" status "+status(policy));
      check(host.diagnostics.selectedDigest===policy.digest, tag+" selected v1");
      check(policy.value===policy.expected, tag+" published the expected value");
      check(live.length===1 && live[0].canSend &&
        live[0].osPid>0 && live[0].osPid!==Services.appinfo.processID,
        tag+" requires one live child, found "+live.length);
      check(await live[0].getExistingActor("NRWindowPolicyProcess").sendQuery("Health")==="v1",
        tag+" child is healthy");
      return live[0];
    }
    const created = subject => {
      if (isolated(subject.QueryInterface(Components.interfaces.nsIDOMProcessParent))) launches++;
    };
    Services.obs.addObserver(created,"ipc:content-created");
    Services.obs.addObserver(created,"process-type-set");
    try {
      if (production) {
        for (const policy of policies) {
          check(status(policy)==="disabled" && !policy.hosted(win) &&
            (policy.observe ? policy.value===null : !win.document.querySelector("[data-floorp-feature-host-fallback]")) &&
            !Components.utils.isESModuleLoaded(adapter) && m0PayloadEvaluationsForTests()===0,
            "production did not import or evaluate the opted-in "+policy.id+" process");
        }
      } else {
        const [find, previous] = await Promise.all(policies.map(active));
        check(children().length===2 && find.osPid!==previous.osPid && find.childID!==previous.childID,
          "Findbar and Back run concurrently in distinct child processes");
        await featureRecovery.disable(policies[0].id);
        await wait("dev Findbar child exited",()=>!find.canSend && children().length===1);
        const survivor = await active(policies[1]);
        check(policies[0].value===null && previous.canSend &&
          survivor.childID===previous.childID && survivor.osPid===previous.osPid,
          "stopping Findbar left the original Back child and registration alive");
        await featureRecovery.disable(policies[1].id);
        await wait("dev Back child exited",()=>!previous.canSend && !children().length);
      }
      const unpublished = () => {
        if (!placements.every(p=>p.value===null)) return false;
        if (!production) return true;
        const { getSharedAppMenuRegistry } = ChromeUtils.importESModule(root+"AppMenuRegistry.sys.mjs");
        const r = getSharedAppMenuRegistry().diagnosticsForTests;
        return !r.staged && !r.enabled && !r.published && !r.connections &&
          !r.pendingAcknowledgements && !policies.find(p=>p.id==="hub-panel-menu").hosted(win);
      };
      check(unpublished() && !children().length,"no active policy before denial checks");
      const before = m0PayloadEvaluationsForTests();
      const published = publications;
      const { WindowPolicyProcess } = ChromeUtils.importESModule(adapter);
      for (const value of production ? ["production","dev","test"] : ["production"]) {
        prefs.setStringPref(mode,value);
        for (const policy of policies) {
          let normalError, directError;
          try { await policy.open(); }
          catch (error) { normalError=error.message; }
          check(normalError===(production ? policy.denial : "M0 host is dev/test opt-in only"),
            "built-in "+policy.id+" gate for "+value+" got "+normalError);
          const direct = new WindowPolicyProcess(policy.id,policy.version ?? "v1",policy.digest,()=>callbacks++);
          try {
            await direct.activate(JSON.stringify({epoch:"qa",generation:1}),()=>{
              callbacks++;
              return JSON.stringify({ok:true});
            });
          } catch (error) { directError=error.message; }
          finally { await direct.deactivate(); }
          check(directError===(production ? "Window policy process unavailable in this build" : "invalid window policy generation"),
            "direct "+policy.id+" gate for "+value+" got "+directError);
          check(!launches && !callbacks && !children().length && unpublished() &&
            publications===published && m0PayloadEvaluationsForTests()===before,
            "denied "+policy.id+" produced no process, evaluation or publication for "+value);
        }
        if (production) {
          const { m0IsolatedPolicyForTests } = ChromeUtils.importESModule(root+"FeatureHost.sys.mjs");
          check(policies.length===6 && policies.every(p=>m0IsolatedPolicyForTests(p.id)===null),
            "production refuses all isolated catalog pins for "+value);
          const { admitWorkspaceTabs } = ChromeUtils.importESModule(root+"WorkspaceTabSession.sys.mjs");
          const { configureTabVisibilityForTests } = ChromeUtils.importESModule(root+"TabSession.sys.mjs");
          check(prefs.getBoolPref("nora.dev.workspace_tab_session") &&
            prefs.getBoolPref("floorp.workspaces.enabled"),"workspace trial switches set");
          let session, assignment;
          try { await admitWorkspaceTabs(win,new win.AbortController().signal); }
          catch (error) { session=error.message; }
          try { configureTabVisibilityForTests(win,["workspaces"],"workspaces",0); }
          catch (error) { assignment=error.message; }
          check(session==="Workspaces tab session unavailable" && assignment==="UNAVAILABLE",
            "production refuses Workspaces admission and assignment for "+value);
        }
      }
      if (production) {
        for (const { id } of policies) {
          check(!await IOUtils.exists(PathUtils.join(PathUtils.profileDir,"floorp-feature-"+id)),
            "production created no built-in "+id+" storage");
        }
      }
    } finally {
      prefs.setStringPref(mode,saved);
      Services.obs.removeObserver(created,"ipc:content-created");
      Services.obs.removeObserver(created,"process-type-set");
      for (const release of releases) release();
    }`,
    production,
  );
  console.log(
    production
      ? "PASS production denied all six automatic, normal and direct isolated policies and trial Workspaces visibility across runtime settings"
      : "PASS Findbar and Back ran in separate dev processes and denied normal and direct activation in production runtime mode",
  );
}

// Exercise the exact same rejected envelopes at the two local boundaries.
// Change only the disabled selection in this CLI's disposable profile.
async function checkDisabledHubAdmission(
  client: MarionetteClient,
  profile: string,
  id: string,
  selected: Candidate,
  rejected: Uint8Array[],
) {
  const { featureId, packageSha256 } = selected;
  const file = join(
    profile,
    "floorp-hotfix-signed-tests-v1",
    id,
    featureId,
    "state.json",
  );
  const entry = join(
    profile,
    "floorp-signed-package-cache-v1",
    "tests",
    id,
    featureId,
    packageSha256,
  );
  for (const path of [file, entry]) {
    assert(
      (await Deno.lstat(path)).isFile && await Deno.realPath(path) === path,
    );
  }
  const disabled = await Deno.readFile(file);
  const original = await Deno.readFile(entry);
  assertEquals(await sha256(original), packageSha256);
  await browser(
    client,
    `
    const [featureId, hash] = args;
    const host = state.hosts[featureId];
    const current = host.diagnostics();
    check(!current.desiredEnabled && !current.blocked && current.selectedPackageSha256 === hash,
      "only the disabled selection may be replaced");
    state.beforeAdmission = JSON.stringify([current, host.metadata(), m0PayloadEvaluationsForTests()]);
  `,
    featureId,
    packageSha256,
  );
  try {
    for (const bytes of rejected) {
      await Deno.writeFile(entry, bytes, { create: false });
      await browser(
        client,
        `
        const [featureId, bytes] = args;
        const host = state.hosts[featureId];
        async function denied(label, action) {
          let reason;
          try { await action(); } catch (error) { reason = error.code; }
          check(reason === "package-unavailable", label + " refused before evaluation: " + reason);
          check(JSON.stringify([host.diagnostics(), host.metadata(), m0PayloadEvaluationsForTests()]) === state.beforeAdmission,
            label + " left selection, registry and evaluations unchanged");
          await checkSignedChild(host);
        }
        await denied("stage", () => host.stage(Uint8Array.from(bytes)));
        await denied("enable", () => host.enable("invalid-hub", host.diagnostics().revision));
        check(host.queryOutcome("invalid-hub") === "outcome_unknown_or_expired", "no rejected enable transaction");
      `,
        featureId,
        Array.from(bytes),
      );
      assertEquals(await Deno.readFile(file), disabled);
      assertEquals(await Deno.readFile(entry), bytes);
    }
  } finally {
    await Deno.writeFile(entry, original, { create: false });
  }
  assertEquals(await Deno.readFile(entry), original);
}

async function checkProductionSignedGates(
  client: MarionetteClient,
  profile: string,
  testId: string,
  policy: FeaturePackagePolicy,
  isolatedPolicy: FeaturePackagePolicy,
  bytes: Uint8Array,
) {
  // Start from the actual empty acquisition probe. Seed the disposable root
  // only after closing its owner, so reopen faces a valid enabled selection.
  const { featureId, hostBuildId, runtimeBuildId } = policy;
  const { packageSha256, manifest } = await verifySignedFeaturePackage(
    bytes,
    policy,
  );
  const { releaseSequence, sourceSha256, version } = manifest;
  const file = join(
    profile,
    "floorp-hotfix-signed-tests-v1",
    testId,
    featureId,
    "state.json",
  );
  const empty = validateM3cSignedJournal(
    JSON.parse(await Deno.readTextFile(file)),
    featureId,
  );
  assert(
    empty.highWater === null && !empty.packages.length &&
      typeof empty.lifecycle === "object" && empty.lifecycle,
  );
  const enabled = serializeM3cSignedJournal(validateM3cSignedJournal({
    ...empty,
    highWater: { releaseSequence, packageSha256 },
    packages: [{ packageSha256, releaseSequence, sourceSha256, version }],
    lifecycle: {
      ...empty.lifecycle,
      stateRevision: 2,
      desiredEnabled: true,
      selectedVersion: packageSha256,
      selectedDigest: packageSha256,
      selectedHealth: "verified",
      selectedHealthBuild: { hostBuildId, runtimeBuildId },
    },
  }, featureId));
  await browser(
    client,
    `const [id, policy, isolatedPolicy, hash, bytes, enabled] = args;
    const host = state.hosts[policy.featureId];
    const pref = "nora.startup.mode";
    const saved = Services.prefs.getStringPref(pref);
    const journal = feature => PathUtils.join(PathUtils.profileDir, "floorp-hotfix-signed-tests-v1", id, feature);
    const cache = feature => PathUtils.join(PathUtils.profileDir, "floorp-signed-package-cache-v1", "tests", id, feature);
    const file = PathUtils.join(journal(policy.featureId), "state.json");
    const entry = PathUtils.join(cache(policy.featureId), hash);
    const empty = await IOUtils.read(file);
    const initial = JSON.stringify(host.diagnostics());
    check(host.diagnostics().revision === 0 && !host.metadata().length &&
      m0PayloadEvaluationsForTests() === 0, "production signed probe starts empty and inert");
    async function denied(label, code, action) {
      let reason;
      try { await action(); } catch (e) { reason = e.code; }
      const mode = Services.prefs.getStringPref(pref);
      check(reason === code, label + " in " + mode + " expected " + code + ", got " + (reason ?? "success"));
      check(m0PayloadEvaluationsForTests() === 0, label + " evaluated a package in " + mode);
    }
    async function unchanged(path, expected, label) {
      const after = await IOUtils.read(path);
      check(after.length === expected.length && after.every((b,i) => b === expected[i]), label);
    }
    try {
      for (const mode of ["dev", "test"]) {
        Services.prefs.setStringPref(pref, mode);
        await denied("stage", "invalid-policy", () => host.stage(Uint8Array.from(bytes)));
        await denied("install", "invalid-policy", () => host.install("install-" + mode, 0, hash));
        await denied("enable", "invalid-policy", () => host.enable("enable-" + mode, 0));
        check(JSON.stringify(host.diagnostics()) === initial && !host.metadata().length &&
          !(await IOUtils.getChildren(cache(policy.featureId))).length, "direct calls changed the host or cache");
        await unchanged(file, empty, "direct calls changed the journal");
        const feature = isolatedPolicy.featureId;
        await denied("isolated signed opt-in", "invalid-test-hook", () => signed.createSignedFeatureHostForTests(
          id, feature, true, { trustKind: "core-system-principal", policy: isolatedPolicy },
          { isolatedWindowPolicyForTests: true }));
        check(!await IOUtils.exists(journal(feature)) && !await IOUtils.exists(cache(feature)),
          "denied isolated opt-in created storage");
      }
      await host.close();
      check(host.cleanupDiagnosticsForTests().proven, "empty signed host closed");
      delete state.hosts[policy.featureId];
      await IOUtils.write(entry, Uint8Array.from(bytes), { mode: "create" });
      await IOUtils.write(file, Uint8Array.from(enabled));
      for (const mode of ["production", "dev", "test"]) {
        Services.prefs.setStringPref(pref, mode);
        await denied("enabled journal reopen", "dev-test-only", () => openHost(id, policy, true));
        await unchanged(file, enabled, "denied reopen changed the enabled journal");
        await unchanged(entry, bytes, "denied reopen changed the signed bytes");
      }
    } finally { Services.prefs.setStringPref(pref, saved); }`,
    testId,
    policy,
    isolatedPolicy,
    packageSha256,
    [...bytes],
    [...enabled],
  );
}

async function qa(args: string[]): Promise<Record<string, unknown>> {
  const result = await new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", ".agents/qa/tools/qa-drive.ts", ...args],
    cwd: PROJECT_ROOT,
    stdout: "piped",
    stderr: "inherit",
  }).output();
  if (!result.success) throw new Error(`qa-drive ${args[0]} failed`);
  return JSON.parse(new TextDecoder().decode(result.stdout));
}

async function withBrowser(
  pendingStops: Set<string>,
  profile: string,
  run: (client: MarionetteClient) => Promise<void>,
  extraPrefs: string[] = [],
): Promise<void> {
  const port = reservePort();
  pendingStops.add(profile);
  let completed = false;
  try {
    const started = performance.now();
    const launch = await qa([
      "launch",
      "--binary",
      binary,
      "--profile",
      profile,
      "--marionette-port",
      String(port),
      "--system-access",
      "--no-os-server",
      "--pref",
      "nora.dev.allow_http_loader=true",
      "--pref",
      "security.chrome_baseline_csp.enabled=false",
      "--pref",
      "nora.dev.hub_menu_feature=true",
      "--pref",
      "nora.dev.hub_menu_manual_host=true",
      ...(isolatedSigned
        ? ["--pref", "nora.dev.hub_panel_menu_process=true"]
        : []),
      "--pref",
      "nora.dev.back_button_visibility_feature=true",
      "--pref",
      "nora.dev.tab_strip_wheel_guard_feature=true",
      "--pref",
      "floorp.tabstrip.wheelguard=3",
      ...extraPrefs,
    ]);
    const pid = launch.pid;
    assert(
      typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0,
      "missing owned PID",
    );
    assert(
      launch.launched === true && launch.profile === profile &&
        launch.marionettePort === port,
      "qa-drive did not confirm the owned browser launch",
    );
    const startupMs = Math.round(performance.now() - started);
    assert(
      launch.marionetteListening === true,
      `Floorp PID ${launch.pid} did not publish its Marionette port ${port} after ${startupMs} ms (before TCP connection)`,
    );
    console.log(
      `Floorp PID ${launch.pid} published its Marionette port after ${startupMs} ms`,
    );
    // NewSession waits for Gecko's initial window and idle startup tasks.
    // A listening port alone does not mean this fresh dev browser is ready.
    const client = await MarionetteClient.connect(port, 60_000);
    try {
      await client.setContext("chrome");
      const ownsProfile = await client.executeScript(
        'return Services.dirsvc.get("ProfD", Ci.nsIFile).path === arguments[0] && Services.appinfo.processID === arguments[1];',
        [profile, pid],
      );
      assert(
        ownsProfile === true,
        "Marionette profile or PID did not match the launch",
      );
      await browser(
        client,
        `const pref = name => Services.prefs.getStringPref("nora.startup." + name, "");
        try {
          await wait("Floorp dev loader and configuration", () => {
            check(!pref("error"), "Floorp startup: " + pref("error"));
            return win.gBrowserInit?.delayedStartupFinished && pref("mode") === "dev" &&
              pref("loader") === "loaded" && Services.prefs.prefHasUserValue("floorp.design.configs");
          }, 20000);
        } catch (error) {
          const messages = Services.console.getMessageArray().map(message => message.errorMessage ?? message.message)
            .filter(message => /loader|noraneko|localhost/i.test(message)).slice(-6);
          throw new Error(error.message + "; mode=" + pref("mode") + "; loader=" + pref("loader") +
            "; delayed startup=" + win.gBrowserInit?.delayedStartupFinished +
            "; config=" + Services.prefs.prefHasUserValue("floorp.design.configs") + "; " + messages.join(" | "));
        }`,
      );
      await run(client);
      await browser(
        client,
        `for (const host of Object.values(state.hosts)) {
        await host.close(); check(host.cleanupDiagnosticsForTests().proven, "signed host cleanup");
        await checkSignedChild(host, true);
      }`,
      );
      // This profile is launched repeatedly. A SIGTERM before Gecko records
      // successful startup can turn the next launch into crash recovery.
      // Ask this exact session to quit and leave the ownership-checked
      // qa-drive stop below as cleanup, including on timeout.
      assertEquals(
        await client.executeScript(
          "Services.tm.dispatchToMainThread(() => Services.startup.quit(Ci.nsIAppStartup.eAttemptQuit)); return true;",
        ),
        true,
      );
      const deadline = performance.now() + 20_000;
      while (true) {
        try {
          const stat = await Deno.readTextFile(`/proc/${pid}/stat`);
          // A subreaper may retain the exited child until this driver exits.
          if (stat[stat.lastIndexOf(")") + 2] === "Z") break;
        } catch (error) {
          if (error instanceof Deno.errors.NotFound) break;
          throw error;
        }
        assert(performance.now() < deadline, "owned browser did not quit");
        await sleep(100);
      }
    } finally {
      await client.close();
    }
    completed = true;
  } finally {
    await stopBrowser(profile, pendingStops).catch((error: unknown) => {
      if (completed) throw error;
      console.error(error);
    });
  }
}

async function stopBrowser(
  profile: string,
  pendingStops: Set<string>,
): Promise<void> {
  const stopped = await qa(["stop", "--profile", profile]);
  assert(
    stopped.profile === profile &&
      (stopped.alreadyExited === true || stopped.stopped === true),
    "could not prove owned browser exit",
  );
  pendingStops.delete(profile);
  assert(stopped.sigkill !== true, "owned browser did not stop cleanly");
}

async function main(): Promise<void> {
  if (Deno.build.os !== "linux") throw new Error("Linux is required");
  const productionModules = Deno.args.includes("--production-modules");
  if (productionModules && isolatedSigned) {
    throw new Error("--isolated-signed requires a development build");
  }
  const directory = await Deno.realPath(
    await Deno.makeTempDir({
      prefix: "floorp-distribution-qa-",
    }),
  );
  const pendingStops = new Set<string>();
  const runBrowser = withBrowser.bind(null, pendingStops);
  const profile = join(directory, "profile");
  const testId = crypto.randomUUID();
  const packages = new Map<string, Uint8Array>();
  const [packageKey, distributionKey, otherKey] = await Promise.all([
    newKey(),
    newKey(),
    newKey(),
  ]);
  const distributionPublicKey = await publicKey(distributionKey);
  const trustedKeys = [{ keyId, publicKey: await publicKey(packageKey) }];
  let fixture:
    | Awaited<ReturnType<typeof startM3dPackageHttpsFixture>>
    | undefined;
  try {
    assertEquals(
      await resolveAutoDevPortOffset(),
      0,
      "the dev build requires free default Vite ports",
    );
    await startDevServers(console.log);
    await Deno.mkdir(profile, { mode: 0o700 });
    // Bootstrap obtains the real browser binding before signing and installing the test CA.
    let binding!: Binding;
    await runBrowser(join(directory, "binding-profile"), async (client) => {
      binding = await browser<Binding>(
        client,
        "return m0SignedPolicyBindingForTests();",
      );
      await checkWindowPolicyBuildGates(client, productionModules);
    }, [
      "--pref",
      "nora.dev.findbar_placement_feature=true",
      "--pref",
      "nora.dev.findbar_placement_process=true",
      "--pref",
      "nora.dev.back_button_visibility_process=true",
      ...(productionModules
        ? [
          "nora.dev.forward_button_visibility_feature",
          "nora.dev.forward_button_visibility_process",
          "nora.dev.multirow_newtab_feature",
          "nora.dev.multirow_newtab_process",
          "nora.dev.tab_strip_wheel_guard_process",
          "nora.dev.hub_panel_menu_process",
          "nora.dev.workspace_tab_session",
          "floorp.workspaces.enabled",
        ].flatMap((name) => ["--pref", name + "=true"])
        : []),
      "--pref",
      "dom.ipc.processPrelaunch.enabled=false",
    ]);
    const createPolicy = (
      featureId: string,
      capability: string,
    ): FeaturePackagePolicy => ({
      hostSchema: binding.hostSchema,
      hostBuildId: binding.hostBuildId,
      runtimeBuildId: binding.runtimeBuildId,
      featureId,
      allowedCapabilities: [capability],
      minimumReleaseSequence: 1,
      trustedKeys,
    });
    const hubPolicy = createPolicy(hub.featureId, "app-menu");
    const backPolicy = createPolicy(back.featureId, back.featureId);
    const wheelPolicy = createPolicy(wheel.featureId, wheel.featureId);
    const controls = [
      "invalid-signature",
      "source-digest-mismatch",
      "host-incompatible",
      "runtime-incompatible",
      "capability-denied",
    ] as const;
    const sign = async (
      policy: FeaturePackagePolicy,
      item: { version: string; source: string; digest: string },
      sequence: number,
      control?: typeof controls[number],
    ): Promise<Candidate> => {
      let bytes = await signFeaturePackage(
        {
          featureId: policy.featureId,
          version: item.version,
          releaseSequence: sequence,
          compatibility: {
            hostSchema: policy.hostSchema,
            hostBuildId: control === "host-incompatible"
              ? "qa-other-host"
              : policy.hostBuildId,
            runtimeBuildIds: [
              control === "runtime-incompatible"
                ? "19000101000000"
                : policy.runtimeBuildId,
            ],
            capabilities: control === "capability-denied"
              ? [back.featureId]
              : policy.allowedCapabilities,
          },
        },
        item.source,
        keyId,
        (control === "invalid-signature" ? otherKey : packageKey).privateKey,
      );
      if (control === "source-digest-mismatch") {
        // The distribution signature and outer digest cover these exact
        // bytes. Only the source no longer matches the signed manifest.
        const envelope = JSON.parse(new TextDecoder().decode(bytes));
        assertEquals(envelope.source, item.source);
        envelope.source = item.source.replace("hub-menu-v1", "hub-menu-v2");
        assert(envelope.source !== item.source);
        assertEquals(
          encoder.encode(envelope.source).length,
          encoder.encode(item.source).length,
        );
        bytes = encoder.encode(JSON.stringify(envelope));
      }
      const packageSha256 = await sha256(bytes);
      packages.set(packageSha256, bytes);
      return {
        featureId: policy.featureId,
        version: item.version,
        sourceSha256: item.digest,
        packageSha256,
      };
    };
    const hubV1 = await sign(hubPolicy, hub.fixtures["hub-menu-v1"], 1);
    const hubV2 = await sign(hubPolicy, hub.fixtures["hub-menu-v2"], 2);
    const backV1 = await sign(backPolicy, back.fixtures.v1, 1);
    const backV2 = await sign(backPolicy, back.fixtures.v2, 2);
    const wheelV1 = await sign(wheelPolicy, wheel.fixtures.v1, 1);
    const wheelV2 = await sign(wheelPolicy, wheel.fixtures.v2, 2);
    const rejected = await Promise.all(
      controls.map((control) =>
        sign(hubPolicy, hub.fixtures["hub-menu-v1"], 3, control)
      ),
    );
    const source = fixture = await startM3dPackageHttpsFixture(packages);
    await installHubPanelMenuM3ePublicCa(
      profile,
      source.caCertificatePem,
      directory,
    );

    const acquire = async (
      client: MarionetteClient,
      candidate: Candidate,
      error?: string,
      verifierCode?: string,
    ): Promise<void> => {
      source.setManifest(
        candidate.featureId,
        await manifest(
          candidate,
          error === "manifest-rejected" ? otherKey : distributionKey,
        ),
      );
      if (error === "expected-package-mismatch") {
        source.setMode("wrong-package");
      }
      if (error === "unacceptable-response") source.setMode("status-rejected");
      const since = source.snapshot().observations.length;
      await browser(
        client,
        `
        const [target, origin, publicKey, expected, verifierCode] = args;
        const host = state.hosts[target.featureId];
        const before = JSON.stringify(host.diagnostics());
        const catalog = JSON.stringify(host.metadata());
        const evals = m0PayloadEvaluationsForTests();
        let result, failure;
        try { result = await host.acquireFromTestDistribution(origin, publicKey); } catch (error) { failure = error; }
        check(JSON.stringify(host.diagnostics()) === before, "acquisition changed lifecycle selection");
        check(m0PayloadEvaluationsForTests() === evals, "acquisition evaluated package source");
        if (expected) {
          check(failure?.code === expected && (verifierCode === null || failure.verifierCode === verifierCode),
            "expected " + expected + "/" + verifierCode + ", got " + failure + "/" + failure?.verifierCode);
          check(JSON.stringify(host.metadata()) === catalog, "failed acquisition changed catalog");
        } else {
          check(result && result.packageSha256 === target.packageSha256 && result.sourceSha256 === target.sourceSha256 &&
            result.version === target.version, "verified authored package metadata: " + failure);
        }
      `,
        candidate,
        source.trustedOrigin,
        distributionPublicKey,
        error ?? null,
        verifierCode ?? null,
      );
      const route = `/floorp-feature-packages/v1/${candidate.featureId}/`;
      const requests = source.snapshot().observations.slice(since);
      assertEquals(
        requests.map((request) => request.routePath),
        error === "manifest-rejected" ? [`${route}manifest.json`] : [
          `${route}manifest.json`,
          `${route}${candidate.packageSha256}.json`,
        ],
      );
      assert(
        requests.every((
          { origin, cookiePresent, authorizationPresent, referrerPresent },
        ) =>
          origin === "trusted" && !cookiePresent && !authorizationPresent &&
          !referrerPresent
        ),
      );
    };

    await runBrowser(profile, async (client) => {
      await browser(
        client,
        "await openHost(...args, false);",
        testId,
        hubPolicy,
      );
      source.setManifest(hub.featureId, await manifest(hubV1, distributionKey));
      const beforeGate = source.snapshot().requests;
      await browser(
        client,
        `const [id, origin, key, deniedModes] = args;
        const host = state.hosts[id];
        const pref = "nora.startup.mode";
        const mode = Services.prefs.getStringPref(pref);
        const catalog = JSON.stringify(host.metadata());
        try {
          for (const deniedMode of deniedModes) {
            Services.prefs.setStringPref(pref, deniedMode);
            let code;
            try { await host.acquireFromTestDistribution(origin, key); } catch (error) { code = error.code; }
            check(code === "invalid-policy", "test distribution must reject runtime mode " + deniedMode + "; got " + (code ?? "success"));
            check(JSON.stringify(host.metadata()) === catalog, "denied acquisition changed the catalog");
          }
        } finally { Services.prefs.setStringPref(pref, mode); }`,
        hub.featureId,
        source.trustedOrigin,
        distributionPublicKey,
        productionModules ? ["production", "dev", "test"] : ["production"],
      );
      assertEquals(
        source.snapshot().requests,
        beforeGate,
        "guarded modes made no distribution requests",
      );
      if (productionModules) {
        const bytes = packages.get(hubV1.packageSha256);
        assert(bytes);
        await checkProductionSignedGates(
          client,
          profile,
          testId,
          hubPolicy,
          backPolicy,
          bytes,
        );
        assertEquals(
          source.snapshot().requests,
          beforeGate,
          "direct calls and reopen made no distribution requests",
        );
        console.log(
          "PASS production denied local stage, install, enable, isolated opt-in and enabled journal reopen with zero evaluations",
        );
        await browser(
          client,
          `await prepareWheel(false); await checkWheel(3);
          const registry = ChromeUtils.importESModule(root + "TabStripWheelGuard.sys.mjs");
          check(!registry.usesHostedTabStripWheelGuard(win), "production wheel remains built in");
          const hub = ChromeUtils.importESModule(root + "HubPanelMenuBootstrap.sys.mjs");
          check(hub.hubPanelMenuStartupSelectionForTests() === "legacy", "production HUB remains built in");
          const pref = "nora.startup.mode";
          const mode = Services.prefs.getStringPref(pref);
          const before = m0PayloadEvaluationsForTests();
          try {
            for (const value of ["production", "dev", "test"]) {
              Services.prefs.setStringPref(pref, value);
              let rejected = false;
              try { await M0FeatureHost.openHubPanelMenu(true); } catch (error) {
                rejected = error.message === "M0 host is dev/test opt-in only";
              }
              check(rejected, "production HUB rejected opt-in for " + value);
              check(m0PayloadEvaluationsForTests() === before, "no production HUB evaluation");
            }
          } finally { Services.prefs.setStringPref(pref, mode); }`,
        );
        console.log(
          "PASS production modules blocked acquisition with production, dev, and test runtime settings",
        );
        return;
      }
      // Interrupt a real HTTPS body, then restore dev mode before any
      // promise callback can run. A later explicit request is independent.
      source.setMode("stalled-body");
      const beforeInterrupt = source.snapshot().requests;
      try {
        await browser(
          client,
          `const host = state.hosts[args[0]];
          state.interrupted = {
            selection: JSON.stringify(host.diagnostics()),
            catalog: JSON.stringify(host.metadata()),
            count: m0PayloadEvaluationsForTests(),
            results: [0,1].map(()=>host.acquireFromTestDistribution(args[1],args[2])
              .then(()=>"success",error=>error.code)),
          };`,
          hub.featureId,
          source.trustedOrigin,
          distributionPublicKey,
        );
        const until = performance.now() + 5000;
        while (
          source.snapshot().activeStreams === 0 && performance.now() < until
        ) {
          await sleep(25);
        }
        assertEquals(
          source.snapshot().activeStreams,
          1,
          "the package body is in progress",
        );
        await browser(
          client,
          `const pref="nora.startup.mode";
          const mode=Services.prefs.getStringPref(pref);
          const host=state.hosts[args[0]];
          const prior=state.interrupted;
          try {
            Services.prefs.setStringPref(pref,"production");
          } finally {
            Services.prefs.setStringPref(pref,mode);
          }
          const [active,waiting]=await Promise.all(prior.results);
          check(active==="aborted" && waiting==="invalid-policy",
            "interrupted runtime must reject the stream and its queued peer: "+active+","+waiting);
          check(JSON.stringify(host.metadata())===prior.catalog &&
            JSON.stringify(host.diagnostics())===prior.selection &&
            m0PayloadEvaluationsForTests()===prior.count,
            "revocation must leave catalog, selection and evaluations unchanged");
          delete state.interrupted;`,
          hub.featureId,
        );
        assertEquals(
          source.snapshot().requests,
          beforeInterrupt + 2,
          "no request from the retired queue entry",
        );
      } finally {
        await source.releaseStalls();
      }
      console.log(
        "PASS runtime interruption canceled the active HTTPS package and rejected the queued operation",
      );
      await browser(
        client,
        "await openHost(...args, false);",
        testId,
        wheelPolicy,
      );
      await acquire(client, hubV1, "unacceptable-response");
      await browser(client, 'await checkHub("distribution-unavailable");');
      await acquire(client, hubV1, "manifest-rejected");
      await browser(client, 'await checkHub("verification-failed");');
      await acquire(client, hubV1);
      await browser(
        client,
        `await operate(args[0], "install", args[1]); await operate(args[0], "enable"); await checkHub(null);`,
        hub.featureId,
        hubV1.packageSha256,
      );
      await acquire(client, hubV2);
      await browser(
        client,
        `await operate(args[0], "update", args[1]); await checkHub(null);`,
        hub.featureId,
        hubV2.packageSha256,
      );
      for (const [index, control] of controls.entries()) {
        await acquire(client, rejected[index], "package-rejected", control);
      }
      console.log(
        "PASS acquisition rejected without evaluation: " + controls.join(", "),
      );
      await acquire(client, hubV1, "expected-package-mismatch");
      await acquire(client, hubV1, "unacceptable-response");
      // The queue still has free slots. Submit a real HTTPS request in
      // the same turn as a stop. The cache may fill, but the user must
      // already have their disabled state when that download resolves.
      source.setManifest(hub.featureId, await manifest(hubV2, distributionKey));
      const beforeStop = source.snapshot().requests;
      await browser(
        client,
        `await checkHub(null); await operate(args[0], "rollback"); await checkHub(null);
        const host = state.hosts[args[0]];
        const count = m0PayloadEvaluationsForTests();
        const pending = host.acquireFromTestDistribution(args[1],args[2]).then(result => {
          check(result.packageSha256 === args[3], "unexpected queued download");
          check(!host.diagnostics().desiredEnabled, "queued download held up disable");
        });
        await Promise.all([pending, operate(args[0], "disable")]);
        check(m0PayloadEvaluationsForTests() === count, "stop or acquisition evaluated a package");
        await checkHubDisabled();`,
        hub.featureId,
        source.trustedOrigin,
        distributionPublicKey,
        hubV2.packageSha256,
      );
      assertEquals(source.snapshot().requests, beforeStop + 2);
      console.log(
        "PASS signed HUB stop preceded the queued HTTPS download without evaluating it",
      );
      await checkDisabledHubAdmission(
        client,
        profile,
        testId,
        hubV1,
        rejected.map((candidate) => {
          const bytes = packages.get(candidate.packageSha256);
          assert(bytes);
          return bytes;
        }),
      );
      await browser(
        client,
        `await checkHubDisabled(); await operate(args[0], "enable"); await checkHub(null);`,
        hub.featureId,
      );
      console.log(
        "PASS the same rejected envelopes were refused at stage and enable without changing the journal or evaluating source",
      );
      console.log(
        "PASS HUB signed and built-in tab navigation, download, install, update, rollback, rejection and disable",
      );

      await browser(
        client,
        `await prepareBack(); await openHost(...args, false); await checkBack(false);`,
        testId,
        backPolicy,
      );
      await acquire(client, backV1);
      await browser(
        client,
        `await operate(args[0], "install", args[1]); await checkBack(false);
        await operate(args[0], "enable"); await checkBack(true);
        state.backTab.linkedBrowser.loadURI(Services.io.newURI(state.backSecond), { triggeringPrincipal: principal });
        await checkBack(false, true); win.document.getElementById("back-button").click(); await checkBack(true);`,
        back.featureId,
        backV1.packageSha256,
      );
      await acquire(client, backV2, "manifest-rejected");
      await browser(client, "await checkBack(true);");
      await acquire(client, backV2);
      await browser(
        client,
        `await operate(args[0], "update", args[1]); await checkBack(false);
        await operate(args[0], "rollback"); await checkBack(true);
        await operate(args[0], "disable"); await checkBack(false);
        await operate(args[0], "enable"); await checkBack(true);`,
        back.featureId,
        backV2.packageSha256,
      );
      console.log(
        "PASS Back download, install, navigation, rejection while enabled, update, rollback and disable",
      );

      await browser(client, "await prepareWheel(); await checkWheel(null);");
      await acquire(client, wheelV1);
      await browser(
        client,
        `await operate(args[0], "install", args[1]); await checkWheel(null);
        await operate(args[0], "enable"); await checkWheel(3); await checkWheelRtl();`,
        wheelPolicy.featureId,
        wheelV1.packageSha256,
      );
      await acquire(client, wheelV2, "manifest-rejected");
      await browser(client, "await checkWheel(3);");
      await acquire(client, wheelV2);
      const wheelDispatch = await browser<number>(
        client,
        `primeWheelStream(); await operate(args[0], "update", args[1]); checkFreshWheelStream(); await checkWheel(1);
        await checkWheelWindowOwnership(); await checkWheelPreferenceOff();
        primeWheelStream(); await operate(args[0], "rollback"); checkFreshWheelStream(); await checkWheel(3);
        primeWheelStream(); await operate(args[0], "disable"); await checkWheel(null);
        await operate(args[0], "enable"); checkFreshWheelStream(); await checkWheel(3);
        const actor = await checkSignedChild(state.hosts[args[0]]);
        let answered = false;
        const health = actor?.sendQuery("Health").then(v => { answered = true; return v; });
        const cost = measureWheelDispatch();
        if (actor) {
          check(!answered && await health === "v1", "parent dispatched every wheel event before the child replied");
          await checkSignedChild(state.hosts["back-button-visibility"]);
        }
        await removeWheelTabs(); return cost;`,
        wheelPolicy.featureId,
        wheelV2.packageSha256,
      );
      console.log(
        "PASS wheel signed distribution, synchronous axis/reversal cancellation, RTL, windows, update, rollback and disable",
      );
      console.log(
        `MEASURE signed wheel native dispatch: ${
          wheelDispatch.toFixed(2)
        } us/event (1000 synthetic pixel events)`,
      );

      source.setManifest(hub.featureId, await manifest(hubV2, distributionKey));
      source.setMode("stalled-body");
      const beforeClose = source.snapshot().requests;
      try {
        await browser(
          client,
          `const host = state.hosts[args[0]];
          state.closeCatalog = JSON.stringify(host.metadata());
          state.pending = [0, 1].map(() => host.acquireFromTestDistribution(args[1], args[2]).then(
            () => "success", error => error.code,
          ));`,
          hub.featureId,
          source.trustedOrigin,
          distributionPublicKey,
        );
        const until = performance.now() + 5000;
        while (
          source.snapshot().activeStreams === 0 && performance.now() < until
        ) await sleep(25);
        assertEquals(
          source.snapshot().activeStreams,
          1,
          "first acquisition reached the stalled package body",
        );
        await browser(
          client,
          `const host = state.hosts[args[0]];
          await host.close();
          await checkSignedChild(host, true);
          const outcomes = await Promise.all(state.pending);
          check(outcomes.every(code => code === "aborted"), "active and queued acquisitions canceled: " + outcomes);
          check(JSON.stringify(host.metadata()) === state.closeCatalog, "canceled acquisition changed catalog");`,
          hub.featureId,
        );
        assertEquals(
          source.snapshot().requests,
          beforeClose + 2,
          "queued acquisition made no network request",
        );
      } finally {
        await source.releaseStalls();
      }
      console.log(
        "PASS host close canceled active and queued downloads without staging",
      );
    });

    if (productionModules) return;
    assert(
      (await source.close()).closed,
      "HTTPS fixture stopped before restart",
    );
    fixture = undefined;
    await runBrowser(profile, async (client) => {
      await browser(
        client,
        `const [id, hub, back, hubDigest, backDigest] = args;
        await openHost(id, hub, true); await checkHub(null);
        await prepareBack(); await openHost(id, back, true); await checkBack(true);
        const h = state.hosts[hub.featureId].diagnostics(); const b = state.hosts[back.featureId].diagnostics();
        check(h.desiredEnabled && h.selectedHealth === "verified" && h.selectedPackageSha256 === hubDigest,
          "enabled HUB recovered its verified rolled back package");
        check(b.desiredEnabled && b.selectedHealth === "verified" && b.selectedPackageSha256 === backDigest,
          "enabled Back recovered its verified rolled back package");
        await operate(back.featureId, "disable"); await checkBack(false);`,
        testId,
        hubPolicy,
        backPolicy,
        hubV1.packageSha256,
        backV1.packageSha256,
      );
    });
    console.log(
      "PASS enabled HUB and Back recovered verified packages with the HTTPS fixture stopped",
    );
    await runBrowser(profile, async (client) => {
      await browser(
        client,
        `await prepareWheel(); await openHost(args[0], args[1], true);
        const h = state.hosts[args[1].featureId].diagnostics();
        check(h.desiredEnabled && h.selectedHealth === "verified" && h.selectedPackageSha256 === args[2],
          "wheel recovered its verified rolled back package offline");
        await checkWheel(3); await operate(args[1].featureId, "disable"); await checkWheel(null);`,
        testId,
        wheelPolicy,
        wheelV1.packageSha256,
      );
    });
    console.log(
      "PASS enabled wheel recovered verified policy with the HTTPS fixture stopped",
    );

    const corrupt = async (candidate: Candidate): Promise<void> => {
      const path = join(
        profile,
        "floorp-signed-package-cache-v1",
        "tests",
        testId,
        candidate.featureId,
        candidate.packageSha256,
      );
      assert(
        (await Deno.lstat(path)).isFile && await Deno.realPath(path) === path,
        "selected cache entry must be an owned regular file",
      );
      const bytes = await Deno.readFile(path);
      assertEquals(await sha256(bytes), candidate.packageSha256);
      bytes[0] ^= 255;
      await Deno.writeFile(path, bytes);
    };
    await corrupt(hubV1);
    await runBrowser(profile, async (client) => {
      await browser(
        client,
        `const [id, hub, back, hubDigest, backDigest] = args;
        await openHost(id, hub, true);
        const h = state.hosts[hub.featureId].diagnostics();
        check(h.selectedHealth === "verified" && h.selectedPackageSha256 === hubDigest, "corrupt HUB selection recovered the verified rollback");
        await checkHub(null);
        await prepareBack(); await openHost(id, back, true); await checkBack(false);
        const b = state.hosts[back.featureId].diagnostics();
        check(!b.desiredEnabled && b.selectedPackageSha256 === backDigest, "Back stays disabled across restart");`,
        testId,
        hubPolicy,
        backPolicy,
        hubV2.packageSha256,
        backV1.packageSha256,
      );
    });
    console.log(
      "PASS corrupt cached HUB recovered a verified generation; Back stayed disabled after restart",
    );

    await runBrowser(profile, async (client) => {
      await browser(
        client,
        `await prepareWheel(); await openHost(args[0], args[1], true);
        const h = state.hosts[args[1].featureId].diagnostics();
        check(!h.desiredEnabled && h.selectedPackageSha256 === args[2], "wheel stays disabled offline");
        await checkWheel(null); await operate(args[1].featureId, "enable"); await checkWheel(3);
        await operate(args[1].featureId, "update", args[3]); await checkWheel(1);`,
        testId,
        wheelPolicy,
        wheelV1.packageSha256,
        wheelV2.packageSha256,
      );
    });
    console.log(
      "PASS wheel stayed disabled across restart and updated from verified cache offline",
    );

    await corrupt(hubV2);
    await runBrowser(profile, async (client) => {
      await browser(
        client,
        `await prepareBack();
        const before = m0PayloadEvaluationsForTests();
        await openHost(args[0], args[1], true);
        const h = state.hosts[args[1].featureId].diagnostics();
        check(h.blocked && h.blockCategory === "lifecycle-blocked" && h.rollback === null &&
          h.selectedPackageSha256 === args[2], "corrupt selection was quarantined: " + JSON.stringify(h));
        check(m0PayloadEvaluationsForTests() === before, "quarantined package did not execute");
        await checkHub("recovery-unavailable");`,
        testId,
        hubPolicy,
        hubV2.packageSha256,
      );
    });
    console.log(
      "PASS corrupt cached HUB package quarantined; built-in menu still opens about:hub",
    );
    await corrupt(wheelV2);
    await runBrowser(profile, async (client) => {
      await browser(
        client,
        `await prepareWheel(); await openHost(args[0], args[1], true);
        const h = state.hosts[args[1].featureId].diagnostics();
        check(h.desiredEnabled && h.selectedHealth === "verified" && h.selectedPackageSha256 === args[2],
          "corrupt wheel recovered the verified rollback"); await checkWheel(3);`,
        testId,
        wheelPolicy,
        wheelV1.packageSha256,
      );
    });
    await corrupt(wheelV1);
    await runBrowser(profile, async (client) => {
      await browser(
        client,
        `await prepareWheel(); const before = m0PayloadEvaluationsForTests();
        await openHost(args[0], args[1], true);
        const h = state.hosts[args[1].featureId].diagnostics();
        check(h.blocked && h.rollback === null, "corrupt wheel selection was quarantined");
        check(m0PayloadEvaluationsForTests() === before, "corrupt wheel payload executed"); await checkWheel(null);`,
        testId,
        wheelPolicy,
      );
    });
    console.log(
      "PASS corrupt wheel cache recovered verified rollback, then quarantined without execution or listener",
    );
    await runBrowser(join(directory, "opt-out-profile"), async (client) => {
      await browser(
        client,
        `await prepareWheel(false); await checkWheel(3);
        const registry = ChromeUtils.importESModule(root + "TabStripWheelGuard.sys.mjs");
        check(!registry.usesHostedTabStripWheelGuard(win), "opt-out wheel remains built in");`,
      );
    }, ["--pref", "nora.dev.tab_strip_wheel_guard_feature=false"]);
    console.log("PASS opt-out wheel keeps built-in native policy");
    if (isolatedSigned) {
      console.log(
        "PASS signed HUB menu, Back and Wheel used dedicated children across updates and offline recovery",
      );
    }
  } finally {
    try {
      if (fixture) {
        assert((await fixture.close()).closed, "HTTPS fixture cleanup");
      }
    } finally {
      try {
        await stopDevServers();
      } finally {
        if (pendingStops.size === 0) {
          await Deno.remove(directory, { recursive: true });
        } else {
          console.error(
            `Browser exit not verified; preserved QA profiles: ${
              [...pendingStops].join(", ")
            }`,
          );
        }
      }
    }
  }
}

if (import.meta.main) await main();
