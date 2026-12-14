// SPDX-License-Identifier: MPL-2.0

// Linux, --bundled-test or dev with the default Vite ports free.
// deno run -A tools/src/feature_host_menu_acceptance.ts
import { HUB_PANEL_MENU_FIXTURES } from "../../browser-features/packages/hub-panel-menu/catalog.ts";
import { nativeQAArguments, runNativeQA } from "./feature_host_native_qa.ts";

const exercise = String.raw`
  const id = "hub-panel-menu";
  const v1 = "hub-menu-v1", v2 = "hub-menu-v2", broken = "hub-menu-broken";
  const load = name => ChromeUtils.importESModule(base + "feature-host/" + name + ".sys.mjs");
  const { featureRecovery } = ChromeUtils.importESModule(base + "BrowserGlue.sys.mjs");
  const status = () => featureRecovery.snapshot().find(row => row.id === id)?.status;
  const diagnostic = () => featureRecovery.diagnostics().features.find(row => row.id === id);
  const history = () => featureRecovery.localHistory().find(row => row.id === id)?.results;
  const root = PathUtils.join(profile, "floorp-feature-hub-panel-menu");
  const read = () => IOUtils.readJSON(PathUtils.join(root, "state.json"));
  const processes = () => ChromeUtils.getAllDOMProcesses().filter(p =>
    /^webIsolated=https:\/\/fh-menu-[a-f0-9-]{36}\.invalid$/.test(p.remoteType));
  const children = [];
  const registry = load("AppMenuRegistry").getSharedAppMenuRegistry();
  const menu = load("HubPanelMenuBootstrap");
  const probe = PathUtils.join(profile, nonce + "-pending.json");
  await until(() => status() !== "starting", "automatic HUB startup");
  if (boot === "pinned-cache-retry") {
    const {txId,pid:originalPid} = await IOUtils.readJSON(probe);
    const next = await read();
    const retry = await menu.initializeHubPanelMenuFeature();
    check(pid !== originalPid && status() === "quarantined" && retry.recoveryStatus === "quarantined" &&
      next.pending.txId === txId && next.pending.phase === "OLD_STOPPED" &&
      !next.attempt.attemptedDigests.length && !next.attempt.rejectedDigests.length,
      "reopening a still unreadable selection keeps the same pending transaction");
    const row = diagnostic();
    check(row?.status === "quarantined" && row.version === v1 &&
      row.phase === "OLD_STOPPED" && row.reason === "storage" &&
      !JSON.stringify(row).includes(txId), "Core reports the storage fault with the unfinished phase only");
    await until(() => registry.diagnosticsForTests.connections === 1, "adapter on real restart");
    await first.PanelUI.show();
    const buttons = () => first.document.querySelectorAll("#appMenu-floorp-hub-button");
    await until(() => first.PanelUI.panel.state === "open" && buttons().length, "retry application menu");
    const d = registry.diagnosticsForTests;
    check(retry.evaluationCountForTests === 0 && !processes().length &&
      !d.staged && !d.published && !d.enabled && !d.pendingAcknowledgements &&
      buttons().length === 1 && !buttons()[0].disabled &&
      buttons()[0].getAttribute("data-floorp-feature-host-fallback") === "recovery-unavailable",
      "retry without cache keeps only the Core command");
    first.PanelUI.hide();
    await until(() => first.PanelUI.panel.state === "closed", "retry menu closed");
    await retry.shutdown();
    check(!buttons().length, "retry released Core fallback before process exit");
    const cache = PathUtils.join(root, "packages", params.digests[v1]+".js");
    await IOUtils.move(cache, cache+".fault", {noOverwrite:true});
    await IOUtils.move(cache+".held", cache, {noOverwrite:true});
    await IOUtils.writeJSON(probe,{txId,pid});
    return {checks, children, runtime:Services.appinfo.version};
  }
  check(menu.hubPanelMenuStartupSelectionForTests() === "pinned" && status() === "active" &&
    (await read()).selectedVersion === v1 && processes().length === 1,
    "automatic pinned child before explicit host acquisition");
  await until(() => registry.diagnosticsForTests.connections > 0 &&
    first.document.getElementById("floorp-feature-recovery"), "chrome adapter and Core recovery menu");
  const host = await menu.initializeHubPanelMenuFeature();
  check(host.root === root && host === await load("FeatureHost").M0FeatureHost.openHubPanelMenu(true) &&
    host.evaluationCountForTests === 1, "canonical host reused without a second activation");

  const doc = first.document;
  const g = first.gBrowser;
  const original = g.selectedTab;
  const extra = g.addTab("about:blank", {triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal()});
  const tabs = [...g.tabs];
  const recoveryItem = () => {
    const popup = doc.getElementById("floorp-feature-recovery").querySelector("menupopup");
    popup.dispatchEvent(new first.Event("popupshowing", {bubbles:true}));
    return doc.getElementById("floorp-feature-recovery-" + id);
  };
  function core(label, enabled) {
    g.selectedTab = extra;
    check(g.selectedTab === extra && recoveryItem()?.disabled === !enabled,
      label + " tab switch and Core recovery action");
    g.selectedTab = original;
    check(g.selectedTab === original && g.tabs.length === tabs.length &&
      tabs.every((tab, i) => g.tabs[i] === tab && !tab.hidden), label + " original tabs intact");
  }
  async function retire(child, label) {
    await until(async () => !child.proc.canSend && !processes().some(p => p.childID === child.childID) &&
      !(await ChromeUtils.requestProcInfo()).children.some(p =>
        p.pid === child.pid || p.childID === child.childID), label + " process exit");
    let refused = false;
    try { await child.actor.sendQuery("Health"); } catch { refused = true; }
    check(refused, label + " retired actor refuses requests");
  }
  async function identify(proc, version, label) {
    const {osPid, childID} = proc;
    const row = (await ChromeUtils.requestProcInfo()).children.find(p => p.pid === osPid);
    const actor = proc.getExistingActor("NRWindowPolicyProcess");
    check(proc.canSend && actor && osPid > 0 && osPid !== pid && childID > 0 &&
      row?.childID === childID && row.type === "webIsolated" && "webIsolated=" + row.origin === proc.remoteType &&
      !row.windows.length && !children.some(c => c.pid === osPid || c.childID === childID),
      label + " fresh dedicated process without tab windows");
    children.push({label, version, pid:osPid, childID, memoryBytes:row.memory});
    return {proc, actor, pid:osPid, childID};
  }
  async function verify(label, version, enabled) {
    const state = await read();
    check(state.featureId === id && state.selectedVersion === version &&
      state.selectedDigest === params.digests[version] && state.desiredEnabled === enabled &&
      state.pending === null && state.blockedReason === null && state.stateRevision === host.diagnostics.stateRevision &&
      status() === (enabled ? "active" : "disabled"), label + " durable selection and recovery status");
    const d = registry.diagnosticsForTests;
    check(d.connections === 1 && d.staged === enabled && d.published === enabled &&
      d.enabled === enabled && d.pendingAcknowledgements === 0 &&
      processes().length === Number(enabled), label + " exact registry and process counts");
    let child;
    if (enabled) {
      child = await identify(processes()[0], version, label);
      const sent = ChromeUtils.now();
      const health = child.actor.sendQuery("Health");
      core(label, true);
      check(await health === version, label + " child Health matches the selected package");
      children.at(-1).healthMs = ChromeUtils.now() - sent;
    } else {
      core(label, false);
      const scope = host.runningScopeDiagnosticsForTests;
      check(!scope.resources && !scope.childScopes && !scope.tasks, label + " no remaining host resources");
    }

    const popup = first.PanelUI.panel;
    await first.PanelUI.show();
    const buttons = () => doc.querySelectorAll("#appMenu-floorp-hub-button");
    await until(() => popup.state === "open" && doc.getElementById("appMenu-settings-button") &&
      (!enabled || buttons().length), label + " actual application menu");
    if (!enabled) {
      check(!buttons().length, label + " disabled button absent");
      first.PanelUI.hide();
    } else {
      const button = child.button = buttons()[0];
      check(buttons().length === 1 && !button.disabled && button.getClientRects().length &&
        button.getAttribute("label")?.trim() && !button.hasAttribute("data-floorp-feature-host-fallback") &&
        button.previousElementSibling === doc.getElementById("appMenu-settings-button"),
        label + " exactly one enabled hosted item after Settings");
      button.doCommand();
      const tab = g.selectedTab;
      check(!tabs.includes(tab) && g.tabs.length === tabs.length + 1, label + " command opens one selected tab");
      await until(() => tab.linkedBrowser.currentURI.spec.split("#")[0] === "about:hub" &&
        !tab.linkedBrowser.webProgress.isLoadingDocument, label + " Core HUB destination");
      g.removeTab(tab, {animate:false});
      g.selectedTab = original;
    }
    await until(() => popup.state === "closed", label + " menu closed");
    return child;
  }

  let live = await verify("startup", v1, true);
  check(host.lastActivationFailureForTests===null,"no failure on a clean menu startup");
  async function transition(label, operation, version, target) {
    const revision = host.diagnostics.stateRevision;
    const tx = Services.uuid.generateUUID().toString().slice(1, -1);
    const outcome = await host[operation](tx, revision, target);
    check(outcome.status === (target === broken ? "failed_restored" : "succeeded") &&
      outcome.selectedVersion === version && host.diagnostics.stateRevision > revision &&
      JSON.stringify(host.queryOutcome(tx)) === JSON.stringify(outcome), label + " committed outcome");
    if (live) {
      await retire(live, label);
      live.button.doCommand();
      check(!live.button.isConnected && g.tabs.length === tabs.length && g.selectedTab === original,
        label + " detached command revoked");
    }
    live = await verify(label, version, operation !== "disable");
  }
  if (boot === "pinned-cache-repaired") {
    const {txId,pid:originalPid} = await IOUtils.readJSON(probe);
    const state = await read();
    check(pid !== originalPid && host.recoveryStatus === "active" && state.desiredEnabled &&
      !state.pending && !state.attempt && state.lastOutcome.txId === txId &&
      state.lastOutcome.status === "succeeded" && processes().length === 1 &&
      registry.diagnosticsForTests.enabled, "verified original bytes finish that transaction once");
    const row = diagnostic();
    check(row?.status === "active" && row.version === v1 && row.phase === "succeeded" &&
      row.reason === null, "storage quarantine clears on the repaired startup");
    // The startup checks above verify a fresh dedicated child, exact version,
    // a single enabled button with no fallback and a real about:hub tab.
    await host.shutdown();
    await retire(live, "after package repair");
    return {checks, children, runtime:Services.appinfo.version};
  }
  if (boot === "pinned-menu-cache-io") {
    // Reopen the canonical owner in this disposable profile. Keep the real
    // enabled and disabled records separate from the unreadable package.
    const {M0FeatureHost, m0PayloadEvaluationsForTests: evaluations} = load("FeatureHost");
    const open = () => M0FeatureHost.openHubPanelMenu(true);
    const path = PathUtils.join(root, "state.json");
    const enabled = await IOUtils.read(path);
    await transition("before cache fault", "disable", v1);
    const report = await host.shutdown();
    check(!report.errors.length && !report.timedOut, "first menu owner released");
    const count = evaluations();
    const cache = PathUtils.join(root, "packages", params.digests[v1]+".js");
    await IOUtils.move(cache, cache+".held", {noOverwrite:true});
    await IOUtils.makeDirectory(cache, {ignoreExisting:false, permissions:0o700});
    let unreadable = false;
    try { await IOUtils.readUTF8(cache); } catch { unreadable = true; }
    check(unreadable && await IOUtils.exists(cache), "package exists but reading it fails");
    const buttons = () => doc.querySelectorAll("#appMenu-floorp-hub-button");
    async function inspect(label, visible) {
      await first.PanelUI.show();
      await until(() => first.PanelUI.panel.state === "open" && doc.getElementById("appMenu-settings-button") &&
        (!visible || buttons().length), label+" application menu");
      const state = registry.diagnosticsForTests;
      check(!state.staged && !state.published && !state.enabled && !state.pendingAcknowledgements &&
        !processes().length && evaluations() === count, label+" no evaluation, child or registration");
      check(buttons().length === Number(visible), label+" exact Core command count");
      if (!visible) {
        first.PanelUI.hide();
        await until(() => first.PanelUI.panel.state === "closed", label+" menu closed");
      }
    }
    const stopped = await open();
    check(stopped.recoveryStatus === "disabled" && !(await read()).desiredEnabled,
      "recorded stop survives a cache fault");
    await inspect("disabled", false);
    await stopped.shutdown();

    await IOUtils.move(path, path+".disabled", {noOverwrite:true});
    await IOUtils.writeJSON(path, {desiredEnabled:true});
    let rejected = false;
    try { await open(); } catch { rejected = true; }
    check(rejected, "a bare enabled bit cannot establish intent");
    await inspect("invalid journal", false);

    // Replay the exact enabled record from this run, never a caller-supplied profile.
    await IOUtils.move(path, path+".invalid", {noOverwrite:true});
    await IOUtils.write(path, enabled);
    const recovered = await open();
    try {
      const disk = await read();
      check(recovered.recoveryStatus === "quarantined" && disk.desiredEnabled &&
        disk.selectedVersion === v1 && disk.selectedDigest === params.digests[v1] &&
        (await IOUtils.stat(cache)).type === "directory", "enabled selection kept without repairing the cache");
      await inspect("enabled with unreadable cache", true);
      const button = buttons()[0];
      check(!button.disabled && button.getClientRects().length &&
        button.getAttribute("data-floorp-feature-host-fallback") === "recovery-unavailable",
        "read failure leaves an enabled Core HUB command");
      button.doCommand();
      const opened = g.selectedTab;
      check(!tabs.includes(opened) && g.tabs.length === tabs.length + 1, "one selected Core HUB tab");
      await until(() => opened.linkedBrowser.currentURI.spec.split("#")[0] === "about:hub" &&
        !opened.linkedBrowser.webProgress.isLoadingDocument && first.PanelUI.panel.state === "closed",
        "Core command after cache read failure");
      g.removeTab(opened, {animate:false});
      g.selectedTab = original;
      core("after cache read failure", false);
      check(evaluations() === count && !processes().length, "Core command needs no new menu child");
    } finally {
      await recovered.shutdown();
    }
    check(!buttons().length, "closed menu owner releases the cache fallback");
    const pending = await read();
    check(pending.pending?.op === "startup_recovery" &&
      !pending.attempt.attemptedDigests.length && !pending.attempt.rejectedDigests.length,
      "I/O failure neither spends an attempt nor rejects a package");
    // A quarantined owner intentionally remains fenced until process exit.
    await IOUtils.writeJSON(probe,{txId:pending.pending.txId, pid});
    return {checks, children, runtime:Services.appinfo.version};
  }
  // Exercise the actual adapter, including the Core-only command that
  // stays available while the crashed policy remains quarantined.
  async function replaceDocument(hosted) {
    const label = hosted ? "hosted" : "fallback";
    const before = JSON.stringify(await read());
    const evaluations = host.evaluationCountForTests;
    const primary = host.windowIdForTests(first);
    const w = first.OpenBrowserWindow();
    const buttonIn = d => d.querySelectorAll("#appMenu-floorp-hub-button");
    const show = async phase => {
      await until(() => ready(w) && registry.hasAdapter(w) &&
        w.document.getElementById("floorp-feature-recovery") &&
        (!hosted || host.windowIdsForTests.includes(host.windowIdForTests(w))),
        label+" "+phase+" chrome and window admission");
      await w.PanelUI.show();
      await until(() => w.PanelUI.panel.state === "open" && buttonIn(w.document).length,
        label+" "+phase+" HUB item");
      const nodes = buttonIn(w.document);
      const node = nodes[0];
      check(nodes.length === 1 && !node.disabled && node.getClientRects().length &&
        node.previousElementSibling === w.document.getElementById("appMenu-settings-button") &&
        (hosted ? !node.hasAttribute("data-floorp-feature-host-fallback") :
          node.getAttribute("data-floorp-feature-host-fallback") === "recovery-unavailable"),
        label+" "+phase+" one appropriate item");
      return node;
    };
    try {
      const stale = await show("old");
      const previous = w.document, oldId = host.windowIdForTests(w);
      w.PanelUI.hide();
      await until(() => w.PanelUI.panel.state === "closed", label+" old menu closed");
      w.location.reload();
      await until(() => w.document !== previous && ready(w), label+" new browser document");
      let current = await show("new");
      const freshId = host.windowIdForTests(w);
      check(current !== stale && host.windowIdForTests(first) === primary &&
        (!hosted || (oldId && freshId && oldId !== freshId && !host.windowIdsForTests.includes(oldId))) &&
        registry.diagnosticsForTests.connections === 2 &&
        !registry.diagnosticsForTests.pendingAcknowledgements, label+" document ownership replaced locally");
      const browser = w.gBrowser, selected = browser.selectedTab, baseline = [...browser.tabs];
      let count = 0;
      const onOpen = () => count++;
      browser.tabContainer.addEventListener("TabOpen", onOpen);
      try {
        const discarded = Components.utils.isDeadWrapper(stale);
        if (!discarded) {
          stale.dispatchEvent(new first.Event("command", {bubbles:true}));
        }
        check(!count && browser.selectedTab === selected && browser.tabs.length === baseline.length &&
          baseline.every((t,i) => t === browser.tabs[i]) && w.PanelUI.panel.state === "open",
          label+(discarded ? " retired wrapper destroyed" : " retired chrome command inert after dispatch"));
        const parent = current.parentElement, next = current.nextSibling;
        const other = w.document.createXULElement("vbox");
        try {
          current.remove();
          current.dispatchEvent(new w.Event("command",{bubbles:true}));
          check(!current.isConnected && !count && browser.selectedTab===selected &&
            browser.tabs.length===baseline.length && w.PanelUI.panel.state==="open",
            label+" a disconnected button cannot dispatch the live command");
          parent.append(other);
          other.append(current);
          current.dispatchEvent(new w.Event("command",{bubbles:true}));
          check(current.isConnected && !count && browser.selectedTab===selected &&
            browser.tabs.length===baseline.length && w.PanelUI.panel.state==="open",
            label+" a reparented button cannot dispatch the original command");
        } finally {
          parent.insertBefore(current,next);
          other.remove();
        }
        check(current.parentElement===parent && !current.disabled && !count &&
          baseline.every((t,i)=>browser.tabs[i]===t),label+" original menu slot restored");
        const previousClass = parent.getAttribute("class");
        try {
          parent.classList.remove("panel-subview-body");
          current.dispatchEvent(new w.Event("command",{bubbles:true}));
          check(current.isConnected && current.parentElement===parent && !count &&
            browser.selectedTab===selected && browser.tabs.length===baseline.length &&
            w.PanelUI.panel.state==="open",label+" former menu body cannot invoke a live command");
        } finally {
          parent.setAttribute("class",previousClass);
        }
        try {
          current.disabled=true;
          current.dispatchEvent(new w.Event("command",{bubbles:true}));
          check(current.disabled && !count && browser.selectedTab===selected &&
            browser.tabs.length===baseline.length && w.PanelUI.panel.state==="open",
            label+" disabled entry cannot invoke a live command");
        } finally {
          current.disabled=false;
        }
        const removed = current;
        removed.remove();
        w.PanelUI.hide();
        await until(()=>w.PanelUI.panel.state==="closed",label+" close after losing the button");
        current=await show("repaired");
        removed.dispatchEvent(new w.Event("command",{bubbles:true}));
        check(removed!==current && !removed.isConnected && !count &&
          browser.selectedTab===selected && browser.tabs.length===baseline.length &&
          w.PanelUI.panel.state==="open",label+" removed item cannot use the repaired menu");
        current.doCommand();
        const tab = browser.selectedTab;
        check(count === 1 && !baseline.includes(tab) && browser.tabs.length === baseline.length+1,
          label+" new button opens one selected tab");
        await until(() => tab.linkedBrowser.currentURI.spec.split("#")[0] === "about:hub" &&
          !tab.linkedBrowser.webProgress.isLoadingDocument && w.PanelUI.panel.state === "closed",
          label+" new button opens Core HUB");
        browser.removeTab(tab, {animate:false});
      } finally {
        browser.tabContainer.removeEventListener("TabOpen", onOpen);
      }
    } finally {
      if (!w.closed) w.close();
      first.focus();
    }
    await until(() => w.closed && registry.diagnosticsForTests.connections === 1 &&
      (!hosted || host.windowIdsForTests.length === 1), label+" secondary document detached");
    check(!registry.diagnosticsForTests.pendingAcknowledgements &&
      JSON.stringify(await read()) === before && host.evaluationCountForTests === evaluations &&
      (hosted ? processes().length === 1 && processes()[0] === live.proc &&
        await live.actor.sendQuery("Health") === v1 : !processes().length),
      label+" no transaction, evaluation or child replacement");
    core(label+" primary still usable after reload", hosted);
  }
  async function mixedReload(hosted) {
    const label = hosted ? "hosted" : "fallback";
    const pb = first.OpenBrowserWindow({private:true});
    try {
      await until(() => ready(pb), label+" private peer ready");
      const baseline = [...pb.gBrowser.tabs], selected = pb.gBrowser.selectedTab;
      const privateIsolated = () => PrivateBrowsingUtils.isWindowPrivate(pb) &&
        !menu.usesExperimentalHubPanelMenu(pb) && !registry.hasAdapter(pb) &&
        !host.windowIdForTests(pb) && !pb.document.getElementById("floorp-feature-recovery") &&
        registry.diagnosticsForTests.connections === 1;
      check(privateIsolated(), label+" no normal registration on private peer");
      await replaceDocument(hosted);
      check(privateIsolated() && pb.gBrowser.selectedTab === selected &&
        pb.gBrowser.tabs.length === baseline.length &&
        baseline.every((tab, i) => tab === pb.gBrowser.tabs[i]),
        label+" private peer keeps its tabs and remains excluded after normal reload");
    } finally {
      if (!pb.closed) pb.close();
      first.focus();
    }
  }
  await mixedReload(true);

  // UV-05. Hold the real update between existing Core callbacks. Neither
  // staging nor the durable decision to publish grants command authority.
  const key = "fh-menu-"+nonce;
  const journal = PathUtils.join(root, "state.json");
  const phases = [];
  let candidate;
  const old = live.button;
  const counters = () => JSON.stringify(registry.diagnosticsForTests);
  function rejectInactive(label, node) {
    const before = counters();
    const state = JSON.stringify(host.diagnostics);
    let opened = 0;
    const countOpen = () => opened++;
    g.tabContainer.addEventListener("TabOpen", countOpen);
    try {
      node.dispatchEvent(new first.Event("command", {bubbles:true}));
      old.dispatchEvent(new first.Event("command", {bubbles:true}));
    } finally {
      g.tabContainer.removeEventListener("TabOpen", countOpen);
    }
    check(!opened && g.selectedTab === original && g.tabs.length === tabs.length &&
      tabs.every((tab,i) => g.tabs[i] === tab && !tab.hidden && ss.getCustomTabValue(tab,key) === "work-"+i),
      label + " candidate and retired requests leave all tabs and markers intact");
    check(state === JSON.stringify(host.diagnostics) && before === counters(),
      label + " registration and in-memory transaction unchanged");
    phases.push(label);
  }
  try {
    tabs.forEach((tab,i) => ss.setCustomTabValue(tab,key,"work-"+i));
    for (const method of ["stageAndWait","publishAndWait"]) {
      const run = registry[method];
      Object.defineProperty(registry, method, {configurable:true, value:async function(...args) {
        await run.apply(this,args);
        const state = await read();
        const d = this.diagnosticsForTests;
        const staged = method === "stageAndWait";
        check(d.staged && !d.enabled && d.published === !staged &&
          (staged ? state.pending?.phase === "OLD_STOPPED" && state.selectedVersion === v1 :
            state.lastOutcome?.status === "committed_pending_publish" && state.selectedVersion === v2),
          method+" held at the expected durable boundary");
        const node = doc.getElementById("appMenu-floorp-hub-button");
        candidate ??= node;
        check(node && node === candidate && node.disabled && !old.isConnected,
          method+" real disabled candidate replaced v1");
        const bytes = await IOUtils.read(journal);
        rejectInactive(method,node);
        const after = await IOUtils.read(journal);
        check(bytes.length === after.length && bytes.every((value,i)=>value===after[i]),
          method+" durable journal byte-identical after requests");
      }});
    }
    // Native callbacks can re-enter even as chrome enables its control.
    const prepare = registry.prepareEnable;
    Object.defineProperty(registry,"prepareEnable",{configurable:true,value:function(...args) {
      check(typeof args[1] === "function","Core supplied the live activation check");
      prepare.apply(this,args);
      check(candidate.isConnected && !candidate.disabled && !this.diagnosticsForTests.enabled,
        "button prepared before Core authorization");
      rejectInactive("prepareEnable",candidate);
    }});
    await transition("update", "update", v2, v2);
    check(live.button === candidate && phases.join() === "stageAndWait,publishAndWait,prepareEnable",
      "the same command opens one HUB tab only after Core authorization");
  } finally {
    delete registry.prepareEnable;
    delete registry.publishAndWait;
    delete registry.stageAndWait;
    for (const tab of tabs) ss.deleteCustomTabValue(tab,key);
  }
  await transition("rollback", "rollback", v1);

  // Observe the short-lived rejected process before the host disposes it.
  // Forward both the real activation and every request, without injecting code into the child.
  const prototype = load("WindowPolicyProcess").WindowPolicyProcess.prototype;
  const activate = prototype.activate;
  const attempts = [];
  let rejected;
  try {
    prototype.activate = async function(context, request) {
      const attempt = {version:this.version, registrations:0};
      attempts.push(attempt);
      try {
        return await activate.call(this, context, message => {
          attempt.registrations++;
          return request(message);
        });
      } catch (error) {
        if (this.version === broken) {
          const candidates = processes().filter(p => p !== live.proc && p.canSend);
          check(candidates.length === 1 && this.digest === params.digests[broken],
            "broken candidate has its own process and exact fixture digest");
          rejected = await identify(candidates[0], broken, "broken");
          try { await rejected.actor.sendQuery("Health"); } catch { attempt.healthRefused = true; }
        }
        throw error;
      }
    };
    await transition("broken candidate recovery", "update", v1, broken);
  } finally {
    prototype.activate = activate;
  }
  check(rejected && attempts.length === 2 && attempts[0].version === broken &&
    attempts[0].healthRefused && attempts[0].registrations === 0 &&
    attempts[1].version === v1 && attempts[1].registrations === 1,
    "broken child never forwards registration and restored v1 registers once");
  await retire(rejected, "broken");
  const local = featureRecovery.localDetails().find(row => row.id === id);
  check(host.lastActivationFailureForTests==="process-reply" &&
    local?.activationFailure==="process-reply" && status()==="active",
    "restored v1 retains the failed child response category");
  const get = suffix => doc.getElementById("floorp-feature-recovery-"+suffix);
  recoveryItem();
  get("diagnostics").doCommand();
  const failures = get("history-failures");
  const report = get("report").textContent;
  check(get("preview").open && !failures.textContent && !report.includes("activationFailure") &&
    !report.includes("process-reply"),"failed candidate is not part of the export preview");
  get("history").querySelector("summary").click();
  await until(() => !!failures.textContent,"manual expansion reveals local failure");
  const reason = Services.locale.appLocaleAsBCP47.startsWith("ja")
    ? "子プロセスからの応答" : "Child process response";
  check(failures.textContent.split("\n").slice(1).join()===id+" · "+reason &&
    get("report").textContent===report && !JSON.stringify(host.diagnostics).includes("process-reply"),
    "only a translated local category with no journal or export addition");
  get("history").querySelector("summary").click();
  await until(() => !failures.textContent,"collapse discards failure text");
  get("close").click();
  await until(() => !get("preview"),"failure details closed");
  check(!failures.isConnected && !failures.textContent,"failure details detached");
  await transition("disable", "disable", v1);
  await transition("re-enable", "enable", v1);
  recoveryItem().doCommand();
  await until(() => status() === "disabled", "Core menu disabled HUB");
  await retire(live, "Core disable");
  await verify("Core disable", v1, false);
  check(host.evaluationCountForTests === 6 && children.length === 6, "one child per activation including failure");

  // Contrast deliberate disable above with the loss of the same policy
  // while it is still wanted. Leave the panel open during revocation.
  live = undefined;
  await transition("before child loss", "enable", v1);
  await first.PanelUI.show();
  const buttons = () => doc.querySelectorAll("#appMenu-floorp-hub-button");
  await until(() => first.PanelUI.panel.state === "open" && buttons().length === 1,
    "one hosted item before child loss");
  const stale = buttons()[0];
  const priorHistory = history();
  check(priorHistory?.at(-1)?.operation === "enable" && priorHistory.at(-1).version === v1 &&
    priorHistory.at(-1).status === "succeeded", "confirmed enable before process loss");
  check(!stale.hasAttribute("data-floorp-feature-host-fallback") &&
    live.proc === processes()[0] && live.proc.osPid === live.pid &&
    live.proc.childID === live.childID && await live.actor.sendQuery("Health") === v1,
    "retire only the verified active menu child");
  check(await live.actor.sendQuery("Stop") === true, "child retired outside a host transaction");
  await retire(live, "unplanned loss");
  await until(async () => (await read()).blockedReason && !stale.isConnected,
    "retire the button and record quarantine");
  const lost = await read();
  check(lost.desiredEnabled && !lost.pending && lost.selectedVersion === v1 &&
    lost.selectedDigest === params.digests[v1], "fault is distinct from disable");
  const loss = diagnostic();
  check(lost.blockedReason === "window-policy-process-unavailable" &&
    loss?.status === "quarantined" && loss.version === v1 && loss.reason === "process" &&
    loss.phase === null &&
    !JSON.stringify(loss).includes("process-reply") &&
    JSON.stringify(history()) === JSON.stringify(priorHistory),
    "lost child is distinct from the earlier rejected candidate and adds no fictitious stop");
  const registryAfter = registry.diagnosticsForTests;
  check(!registryAfter.staged && !registryAfter.published && !registryAfter.enabled &&
    !registryAfter.pendingAcknowledgements, "lost menu owner has no live registration");
  const fallback = buttons()[0];
  check(buttons().length === 1 && fallback !== stale && !fallback.disabled &&
    fallback.getClientRects().length && fallback.getAttribute("label")?.trim() &&
    fallback.getAttribute("data-floorp-feature-host-fallback") === "recovery-unavailable" &&
    fallback.previousElementSibling === doc.getElementById("appMenu-settings-button"),
    "one visible Core replacement in the open menu after loss");
  stale.doCommand();
  check(g.selectedTab === original && g.tabs.length === tabs.length,
    "detached hosted command cannot navigate");
  fallback.doCommand();
  const opened = g.selectedTab;
  check(!tabs.includes(opened) && g.tabs.length === tabs.length + 1,
    "replacement opens exactly one selected tab");
  await until(() => opened.linkedBrowser.currentURI.spec.split("#")[0] === "about:hub" &&
    !opened.linkedBrowser.webProgress.isLoadingDocument && first.PanelUI.panel.state === "closed",
    "Core HUB destination after loss");
  g.removeTab(opened, {animate:false});
  g.selectedTab = original;
  core("after child loss", false);
  await mixedReload(false);
  check(JSON.stringify(diagnostic()) === JSON.stringify(loss) &&
    JSON.stringify(history()) === JSON.stringify(priorHistory) &&
    JSON.stringify(await read()) === JSON.stringify(lost),
    "neither the stale command nor Core recovery rewrites the diagnosis or committed history");
  check(status() === "quarantined" && !processes().length &&
    host.evaluationCountForTests === 7 && children.length === 7,
    "no new child or evaluation to open the built-in command");
  await first.PanelUI.show();
  await until(() => first.PanelUI.panel.state === "open" &&
    buttons().length === 1 && buttons()[0].getAttribute("data-floorp-feature-host-fallback") === "recovery-unavailable",
    "built-in command on subsequent menu opening");
  const finalButton = buttons()[0];
  await host.shutdown();
  check(!finalButton.isConnected && !buttons().length, "shutdown releases only the fallback it owns");
  first.PanelUI.hide();
  return {checks, children, attempts, runtime:Services.appinfo.version};
`;

if (import.meta.main) {
  const { args, assembly } = nativeQAArguments(Deno.args);
  if (args.length) throw new Error("Expected no arguments or --bundled-test");
  await runNativeQA(
    "feature-menu",
    exercise,
    () =>
      [
        "isolated-pinned-hub-menu",
        "pinned-menu-cache-io",
        "pinned-cache-retry",
        "pinned-cache-repaired",
      ].map((boot) => ({
        boot,
        restartPrevious: boot === "pinned-cache-retry" ||
          boot === "pinned-cache-repaired",
        prefs: {
          "nora.dev.hub_menu_feature": true,
          "nora.dev.hub_menu_manual_host": false,
          "nora.dev.hub_panel_menu_process": true,
          "dom.ipc.processPrelaunch.enabled": false,
          "noraneko.features.enabled": JSON.stringify({
            common: ["./hub-panel-menu/index.ts"],
            static: [],
          }),
        },
        params: {
          digests: Object.fromEntries(
            Object.entries(HUB_PANEL_MENU_FIXTURES).map(([v, item]) => [
              v,
              item.digest,
            ]),
          ),
        },
      })),
    assembly,
  );
}
