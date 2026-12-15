// SPDX-License-Identifier: MPL-2.0

// Chrome Marionette script for the packaged test build only. No Vite, local
// package server, process signals, or platform-specific browser internals.
/**
 * @param {import("./feature_host_trial_probe.types.ts").TrialPlatform} platform
 * @param {import("./feature_host_trial_probe.types.ts").TrialRequest} expected
 */
export async function runTrialProbe(platform, expected) {
  const { Services, Components, ChromeUtils, PathUtils } = platform;
  const { appinfo, prefs } = Services;
  const base = "resource://noraneko/modules/";
  const glue = base + "BrowserGlue.sys.mjs";
  const { NoranekoConstants } = ChromeUtils.importESModule(
    base + "NoranekoConstants.sys.mjs",
  );
  const { boot, pid } = expected;
  const bundled = expected.bundledTest === true;
  const identity = expected.tabIdentity === true;
  const moves = expected.workspaceMoves === true;
  const controller = expected.liveWorkspaces === true;
  const layout = expected.findbarLayout === true;
  const induceStall = boot === "stall" || boot === "stall-active";
  const afterStall = boot === "quarantine" || boot === "peer-restart";
  const stallProfile = induceStall || afterStall;
  const cycle = ["carry", "updated", "settled"].includes(boot);
  const topRequested = () =>
    prefs.prefHasUserValue("floorp.design.configs") &&
    JSON.parse(prefs.getStringPref("floorp.design.configs")).uiCustomization
        ?.navbar?.searchBarTop === true;
  const moveTrial = "nora.dev.workspace_tab_session";
  const trial = "nora.dev.tab_session_identity";
  /** @type {string[]} */
  const checks = [];
  /** @param {unknown} ok @param {string} label */
  function check(ok, label) {
    if (!ok) throw new Error(label);
    checks.push(label);
  }
  check(
    (boot === "exercise" || boot === "restart" ||
      (cycle && expected.restartUpdate === true) ||
      (stallProfile && expected.stallFindbar === true)) &&
      (expected.stallFindbar === true) === stallProfile &&
      appinfo.processID === pid && PathUtils.profileDir === expected.profile &&
      appinfo.appBuildID === expected.buildID &&
      appinfo.platformBuildID === expected.buildID &&
      appinfo.version === expected.version &&
      NoranekoConstants.buildID2 === expected.buildID2 &&
      NoranekoConstants.version2 === expected.floorpVersion,
    "trial identity",
  );
  const sandboxLevel = prefs.getIntPref("security.sandbox.content.level");
  const channel = prefs.getDefaultBranch("").getStringPref(
    "app.update.channel",
    "default",
  );
  check(
    sandboxLevel > 0 &&
      (!stallProfile ||
        (bundled && !identity && !moves && !controller && !layout &&
          !expected.restartUpdate)) &&
      prefs.getStringPref("nora.startup.mode", "") === "test" &&
      !prefs.getBoolPref("nora.dev.allow_http_loader", false) &&
      !prefs.getBoolPref("dom.ipc.processPrelaunch.enabled") &&
      (!identity ||
        (prefs.prefHasUserValue(trial) && prefs.getBoolPref(trial, false))) &&
      (!controller || (bundled && !moves)) &&
      (expected.restartUpdate !== true || layout) &&
      (!layout || (bundled && topRequested())) &&
      (!(moves || controller) ||
        (prefs.prefHasUserValue(moveTrial) &&
          prefs.getBoolPref(moveTrial, false) &&
          prefs.getBoolPref("floorp.workspaces.enabled", false))) &&
      Components.utils.isESModuleLoaded(glue) &&
      ["findbar_placement", "back_button_visibility"].every((name) =>
        ["feature", "process"].every((key) =>
          prefs.getBoolPref("nora.dev." + name + "_" + key, false)
        )
      ),
    "trial configuration",
  );
  const { featureRecovery } = ChromeUtils.importESModule(glue);
  /** @param {string} name */
  const load = (name) =>
    ChromeUtils.importESModule(base + "feature-host/" + name + ".sys.mjs");
  const {
    M0FeatureHost,
    FEATURE_HOST_TEST_BUILD,
    m0PayloadEvaluationsForTests,
  } = load("FeatureHost");
  check(FEATURE_HOST_TEST_BUILD === true, "test module build");
  const win = /** @type {import("./feature_host_trial_probe.types.ts").TrialWindow} */
    (Services.wm.getMostRecentWindow("navigator:browser"));
  /** @param {()=>unknown} predicate @param {string} label */
  async function until(predicate, label) {
    const end = Date.now() + 9000;
    while (!await predicate()) {
      if (Date.now() >= end) throw new Error(label);
      await new Promise((resolve) =>
        win.setTimeout(() => resolve(undefined), 25)
      );
    }
  }
  /** @param {typeof win} target */
  const bundleReady = (target) =>
    !target.closed &&
    prefs.getStringPref("nora.startup.loader", "") === "bundled" &&
    !prefs.getStringPref("nora.startup.error", "") &&
    target.performance.getEntriesByName(
        "floorp-test-bundled-chrome-ready",
        "mark",
      ).length === 1;
  if (bundled) {
    await until(
      () =>
        prefs.getStringPref("nora.startup.loader", "") ||
        prefs.getStringPref("nora.startup.error", ""),
      "bundled loader",
    );
    check(bundleReady(win), "bundled chrome in original window");
  }
  const find = "findbar-placement", back = "back-button-visibility";
  // Keep a per-tab witness. Reopening a replaced bar would hide a failure
  // during a policy transition. Private windows keep their local setting.
  /** @type {WeakMap<object, Awaited<ReturnType<typeof win.gBrowser.getFindBar>>>} */
  const bars = new WeakMap();
  /** @param {boolean} above @param {string} label @param {typeof win} [privateWindow] @param {typeof win} [peerWindow] */
  async function checkLayout(above, label, privateWindow, peerWindow) {
    if (!layout) return;
    /** @type {Array<() => boolean>} */
    const measurements = [];
    for (const target of [win, peerWindow, privateWindow]) {
      if (!target) continue;
      const gb = target.gBrowser;
      const tab = gb.selectedTab;
      const bar = bars.get(tab) ?? await gb.getFindBar();
      if (!bars.has(tab)) {
        bars.set(tab, bar);
        bar.open(bar.FIND_NORMAL);
      }
      const top = above || target === privateWindow;
      measurements.push(() => {
        const f = bar.getBoundingClientRect();
        const content = gb.selectedBrowser.getBoundingClientRect();
        return !target.closed && target.gBrowser === gb &&
          gb.selectedTab === tab && gb.getCachedFindBar() === bar &&
          !bar.hidden && bar.isConnected &&
          target.document.querySelectorAll("#floorp-searchbartop").length ===
            Number(top) &&
          [f.top, f.bottom, f.width, content.top, content.bottom, content.width]
            .every(
              Number.isFinite,
            ) &&
          f.width > 0 && content.width > 0 && f.bottom > f.top &&
          content.bottom > content.top &&
          (top ? f.bottom <= content.top : f.top >= content.bottom);
      });
    }
    // A later window can invalidate the first sample while its bar opens.
    const placed = () => measurements.every((measure) => measure());
    await until(placed, label);
    check(topRequested() && placed(), label);
  }
  /** @param {string} id */
  const status = (id) =>
    featureRecovery.snapshot().find(
      /** @param {{id:string}} item */ (item) => item.id === id,
    )?.status;
  await until(
    () =>
      win.gBrowserInit?.delayedStartupFinished &&
      [find, back].every((id) => status(id) && status(id) !== "starting"),
    "startup",
  );
  await win.SessionStore.promiseAllWindowsRestored;
  const initial = boot === "exercise" || induceStall ? "active" : "disabled";
  check(
    status(find) ===
        (afterStall
          ? "quarantined"
          : boot === "updated"
          ? "active"
          : initial) &&
      status(back) === (boot === "peer-restart" ? "active" : initial),
    "automatic startup selections",
  );
  if (identity) {
    check(
      Components.utils.isESModuleLoaded(
        base + "feature-host/TabSessionIdentity.sys.mjs",
      ),
      "explicit Core ID trial",
    );
  }
  if (moves) {
    check(!("workspacesFuncs" in win), "explicit workspace move trial");
  }
  const member = "floorpWorkspaceId";
  const from = "10000000-0000-4000-8000-000000000001";
  const to = "20000000-0000-4000-8000-000000000002";
  /** @param {typeof win} target */
  const owns = (target) => {
    const api = target.workspacesFuncs;
    return api?.ownsTabVisibility() && api.isWorkspaceID(to) &&
      api.getSelectedWorkspaceID() === from &&
      target.gBrowser.selectedTab.getAttribute(member) === from;
  };
  if (controller) {
    await until(() => owns(win), "workspace startup");
    check(
      owns(win) && Components.utils.isESModuleLoaded(
        base + "feature-host/WorkspaceTabSession.sys.mjs",
      ),
      "live workspace owner",
    );
  }
  const host = await M0FeatureHost.openFindbarPlacement();
  const peer = await M0FeatureHost.openBackButtonVisibility();
  /** @param {typeof win} target */
  async function recoveryItems(target) {
    const id = "floorp-feature-recovery";
    const menu = () => target.document.getElementById(id);
    await until(() => menu()?.querySelector("menupopup"), "Core recovery menu");
    const popup = menu()?.querySelector("menupopup");
    if (!popup) throw new Error("missing recovery popup");
    popup.dispatchEvent(new target.Event("popupshowing", { bubbles: true }));
    /** @param {string} action */
    function enabled(action) {
      const item = target.document.getElementById(id + "-" + action);
      return item?.isConnected && item.parentNode === popup &&
          !item.hasAttribute("disabled")
        ? item
        : null;
    }
    if (!enabled("startup") || !enabled("diagnostics")) {
      throw new Error("missing Core controls");
    }
    return {
      update: enabled("update-" + find),
      rollback: enabled("rollback-" + find),
      stop: enabled(find),
      stopBack: enabled(back),
      resume: enabled("enable-" + find),
    };
  }
  /** @type {{id:string,op:string,version:string,before:number,after:number}[]} */
  const receipts = [];
  const updateWitness = "floorp-trial-" + expected.buildID2 + "-menu-update";
  /** @param {string} id @param {string} op @param {number} [revision] */
  async function receipt(id, op, revision) {
    const record = (id === find ? host : peer).diagnostics;
    const saved = await platform.IOUtils.readUTF8(
      PathUtils.join(expected.profile, "floorp-feature-" + id, "state.json"),
      { decompress: false },
    );
    let outcome = record.lastOutcome;
    let after = record.stateRevision;
    // A successful boot archives the user's exact operation and commits
    // its own startup transaction. Keep the original witness within this
    // isolated profile, never in the report sent to the driver.
    if (boot === "updated" && id === find && op === "update") {
      const startup = outcome;
      outcome = record.recentOutcomes.at(-1);
      const witness = JSON.parse(
        win.SessionStore.getCustomWindowValue(win, updateWitness),
      );
      after = witness.after;
      check(
        startup?.request.op === "startup_recovery" &&
          startup.request.featureId === find &&
          startup.request.expectedRevision === null &&
          startup.request.recoveryEpoch &&
          startup.txId === startup.request.recoveryEpoch &&
          startup.status === "succeeded" && startup.selectedVersion === "v2" &&
          outcome?.selectedVersion === "v2" && outcome.txId !== startup.txId &&
          Number.isSafeInteger(after) && after < record.stateRevision &&
          JSON.stringify(witness.update) === JSON.stringify(outcome),
        "successful startup follows the exact menu update",
      );
    }
    const before = outcome?.request.expectedRevision;
    if (
      saved !== JSON.stringify(record) || record.featureId !== id ||
      record.pending || record.attempt || record.blockedReason ||
      record.selectedHealth !== "verified" ||
      record.desiredEnabled !== (op !== "disable") ||
      outcome?.request.op !== op || outcome.request.featureId !== id ||
      outcome.status !== "succeeded" ||
      outcome.selectedVersion !== record.selectedVersion ||
      (revision !== undefined && revision !== before) ||
      !Number.isSafeInteger(before) || !(after > before)
    ) {
      throw new Error("unconfirmed recovery command");
    }
    receipts.push({
      id,
      op,
      version: record.selectedVersion,
      before,
      after,
    });
    if (after !== record.stateRevision) {
      receipts.push({
        id,
        op: "startup_recovery",
        version: record.selectedVersion,
        before: after,
        after: record.stateRevision,
      });
    }
    return outcome;
  }
  /** @param {ReturnType<typeof win.document.getElementById>} item @param {string} id @param {string} op */
  async function menuCommand(item, id, op) {
    if (!item?.isConnected || item.hasAttribute("disabled")) {
      throw new Error("missing menu action");
    }
    const owner = id === find ? host : peer;
    const revision = owner.diagnostics.stateRevision;
    item.doCommand();
    if (!item.hasAttribute("disabled")) {
      throw new Error("menu action still enabled");
    }
    await until(() => {
      const state = owner.diagnostics;
      return state.stateRevision > revision && !state.pending &&
        !state.attempt &&
        state.lastOutcome?.request.op === op &&
        status(id) === (op === "disable" ? "disabled" : "active");
    }, "menu action settlement");
    return await receipt(id, op, revision);
  }
  const findbar = load("FindbarPlacement");
  const backButton = load("BackButtonVisibility");
  /** @type {unknown[]} */
  const placement = [];
  /** @type {unknown[]} */
  const visibility = [];
  const off = findbar.observeFindbarPlacement(
    win,
    /** @param {unknown} v */ (v) => placement.push(v),
  );
  const release = backButton.observeBackButtonVisibility(
    win,
    /** @param {unknown} v */ (v) => visibility.push(v),
  );
  /** @type {import("./feature_host_trial_probe.types.ts").TrialSample[]} */
  const children = [];
  /** @type {import("./feature_host_trial_probe.types.ts").TrialOwnership[]} */
  const ownership = [];
  // Snapshot only counters. The runner checks their values independently
  // of process exit, actor retirement and the visible policy callbacks.
  /** @param {string} phase @param {string} id */
  function snapshot(phase, id) {
    const target = id === find ? host : peer;
    const { resources, childScopes, pendingTasks, taskFailures } =
      target.runningScopeDiagnosticsForTests;
    const {
      observers,
      tracked,
      pendingStartup,
      readyWaiters,
      admissionTasks,
      pendingDetaches,
      cleanupFailures,
    } = target.windowLifecycleDiagnosticsForTests;
    ownership.push({
      phase,
      id,
      observers,
      windows: target.windowIdsForTests.length,
      tracked,
      resources,
      childScopes,
      pendingTasks,
      taskFailures,
      pendingStartup,
      readyWaiters,
      admissionTasks,
      pendingDetaches,
      cleanupFailures,
    });
  }
  /** @param {string} id */
  function live(id) {
    const type = id === back
      ? /^webIsolated=https:\/\/fh-back-[a-f0-9-]{36}\.invalid$/
      : /^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/;
    return ChromeUtils.getAllDOMProcesses().filter((p) =>
      type.test(p.remoteType)
    );
  }
  /** @param {string} id @param {string} version */
  async function verify(id, version) {
    const processes = live(id);
    check(processes.length === 1 && processes[0].canSend, "one live child");
    const proc = processes[0];
    const info = await ChromeUtils.requestProcInfo();
    const row = info.children.find((item) => item.pid === proc.osPid);
    check(
      info.pid === pid && proc.osPid > 0 && proc.osPid !== pid &&
        proc.childID > 0 &&
        row?.childID === proc.childID && row.type === "webIsolated" &&
        proc.remoteType === "webIsolated=" + row.origin &&
        row.windows.length === 0,
      "dedicated process without tabs",
    );
    const actor = proc.getExistingActor("NRWindowPolicyProcess");
    const state = (id === find ? host : peer).diagnostics;
    const catalog = id === find
      ? findbar.FINDBAR_PLACEMENT_DEFINITION
      : backButton.BACK_BUTTON_VISIBILITY_DEFINITION;
    check(
      await actor.sendQuery("Health") === version && status(id) === "active" &&
        state.selectedHealth === "verified" &&
        state.selectedVersion === version &&
        state.selectedDigest === catalog.fixtures[version].digest &&
        (id === find
          ? placement.at(-1) === (version === "v1" ? "top" : "browser-default")
          : visibility.at(-1) === "user-setting"),
      "child, journal and registration agree",
    );
    return { proc, actor };
  }
  /** @param {string} id @param {string} version */
  async function admit(id, version) {
    const current = await verify(id, version);
    const { osPid, childID } = current.proc;
    check(
      children.every((s) => s.pid !== osPid && s.childID !== childID),
      "new process identity",
    );
    children.push({ id, version, pid: osPid, childID });
    return { ...current, osPid, childID };
  }
  /** @param {Awaited<ReturnType<typeof admit>>} owned */
  async function gone({ proc, actor, osPid, childID }) {
    await until(
      async () =>
        !proc.canSend && !(await ChromeUtils.requestProcInfo()).children
          .some((row) => row.pid === osPid || row.childID === childID),
      "previous child exit",
    );
    let rejected = false;
    try {
      await actor.sendQuery("Health");
    } catch {
      rejected = true;
    }
    check(rejected, "old actor retired");
  }
  // UV-04. A restore in a running window can start after all global
  // startup promises have resolved. Request admission inside Gecko's event.
  /** @param {import("./feature_host_trial_probe.types.ts").TrialWindow} target */
  async function restoreAdmission(target) {
    const { openTabSession, isTabRestoreReady } = load("TabSession");
    const { isEligibleFeatureWindow } = load("WindowIdentity");
    check(
      isEligibleFeatureWindow(target),
      "trial uses an eligible ordinary window",
    );
    const stop = new target.AbortController();
    let next = 0, busy = false, ready = false;
    const uuid = () => expected.buildID2 + "-" + (++next);
    const open = (waitForRestore = false, owner = target) =>
      openTabSession(owner, {
        featureId: "trial",
        epoch: uuid(),
        generation: 1,
      }, {
        eligible: () => isEligibleFeatureWindow(owner),
        waitForRestore,
        signal: stop.signal,
        uuid,
        now: () => owner.performance.now(),
      });
    // Only the test driver joins the two signals. The real child knows
    // nothing about the tabs and never receives any window data.
    await until(() =>
      host.windowPolicyTrial(target)?.current() &&
      isTabRestoreReady(target), "normal Findbar publication before restore");
    const publication = host.windowPolicyTrial(target);
    const [proc] = live(find);
    const actor = proc.getExistingActor("NRWindowPolicyProcess");
    const answer = async () =>
      await actor.sendQuery("Health") === "v1" &&
      proc.canSend && proc.osPid > 0 && proc.osPid !== pid &&
      live(find).length === 1 && live(find)[0] === proc &&
      publication.version === "v1" && publication.current();
    check(
      await answer() && !busy && !ready,
      "dedicated Findbar reply before native restore",
    );
    const previous = await open();
    const before = previous.observe();
    const initialEpoch = previous.restoreEpoch;
    /** @type {Array<typeof target.gBrowser.selectedTab>} */
    let restored = [];
    let restoredEpoch = -1;
    let selection = -1;
    let matched = false;
    const request = async (waitForRestore = false, owner = target) => {
      try {
        const session = await open(waitForRestore, owner);
        try {
          const view = session.observe();
          const tabs = Array.from(owner.gBrowser.tabs);
          const selected = tabs.indexOf(owner.gBrowser.selectedTab);
          const refs = tabs.map((_, i) => view.tabs[i]?.ref);
          if (
            !ready || !session.current || !isTabRestoreReady(owner) ||
            view.tabs.length !== tabs.length || selected < 0 ||
            new Set(refs).size !== tabs.length ||
            !tabs.every((tab, i) =>
              typeof refs[i] === "string" && refs[i] &&
              view.tabs[i].selected === (i === selected) &&
              view.tabs[i].hidden === !!tab.hidden
            ) ||
            session.changes(view.cursor).length !== 0
          ) return "early";
          if (owner === target && waitForRestore) {
            restored = tabs;
            restoredEpoch = session.restoreEpoch;
            selection = selected;
          } else if (owner === target) {
            matched = session.restoreEpoch === restoredEpoch &&
              restoredEpoch > initialEpoch && selection === selected &&
              tabs.length === restored.length &&
              tabs.every((tab, i) => tab === restored[i]);
          }
          return "snapshot";
        } finally {
          session.close();
        }
      } catch (error) {
        return error instanceof Error
          ? error.message
          : String(error).replace(/^Error: /, "");
      }
    };
    const admission = Promise.withResolvers();
    const waiting = Promise.withResolvers();
    let denied = false, retired = false, earlyRead = false;
    // Gecko dispatches Restoring before Busy. Core's capture listener
    // must close admission even before the per-session teardown listener.
    target.addEventListener("SSWindowRestoring", () => {
      try {
        previous.changes(before.cursor);
        earlyRead = true;
      } catch (error) {
        denied = (error instanceof Error
              ? error.message
              : String(error).replace(/^Error: /, "")) === "NOT_READY" &&
          !isTabRestoreReady(target) && !previous.current && !busy && !ready &&
          publication.current();
      }
    }, { capture: true, once: true, signal: stop.signal });
    target.addEventListener("SSWindowStateBusy", () => {
      busy = true;
      try {
        previous.changes(before.cursor);
      } catch (error) {
        retired = (error instanceof Error
              ? error.message
              : String(error).replace(/^Error: /, "")) === "RETIRED" &&
          !isTabRestoreReady(target) && !previous.current && !ready &&
          publication.current();
      }
      admission.resolve(request());
      waiting.resolve(request(true));
    }, { once: true, signal: stop.signal });
    target.addEventListener("SSWindowStateReady", () => {
      ready = true;
    }, { once: true, signal: stop.signal });
    try {
      target.SessionStore.setWindowState(
        target,
        JSON.stringify({
          windows: [{ tabs: [{ entries: [] }], selected: 1 }],
        }),
        false,
      );
      await until(() => busy && ready, "window restore cycle");
      const result = await admission.promise;
      if (earlyRead) {
        throw new Error("old cursor returned during native replacement");
      }
      if (!retired) throw new Error("previous session not retired at Busy");
      check(
        denied && retired,
        "busy state refuses the old cursor despite a live Findbar",
      );
      check(
        result === "NOT_READY",
        "new request refused while native restore is busy",
      );
      check(
        result !== "early",
        "No usable tab snapshot before window readiness",
      );
      check(
        result === "NOT_READY" || result === "snapshot",
        "no early observation during window restore",
      );
      check(
        await waiting.promise === "snapshot",
        "bounded admission observes only after window readiness",
      );
      check(
        isTabRestoreReady(target) && await answer(),
        "same Findbar child replies after native restore",
      );
      const fresh = await request();
      check(
        matched,
        "early and late arrivals agree on the restored tab order and selection",
      );
      check(fresh === "snapshot", "fresh post-restore observation");
      if (controller) {
        const before = win.gBrowser.selectedTab;
        check(
          await request(true, win) === "RESOURCE_CONFLICT" &&
            owns(win) && win.gBrowser.selectedTab === before && !before.hidden,
          "competing admission leaves live workspace intact",
        );
      }
    } finally {
      stop.abort();
    }
  }
  /** @type {Array<()=>void>} */
  const disconnect = [];
  try {
    const browser = win.gBrowser;
    const marker = "floorp-trial-" + expected.buildID2;
    const privateMark = "private-" + expected.buildID2;
    const clean = () =>
      !JSON.stringify([
        featureRecovery.diagnostics(),
        featureRecovery.localHistory(),
        featureRecovery.localDetails(),
        host.diagnostics,
        peer.diagnostics,
      ]).includes(privateMark);
    const urls = ["about:blank#before-update", "about:blank#after-update"];
    const savedWork = marker + "-workspace";
    const otherURL = "about:robots#independent";
    const recentURL = "about:robots#recent";
    const workspaceTabs = (name = "second") =>
      Array.from(browser.tabs).filter((tab) =>
        win.SessionStore.getCustomTabValue(tab, savedWork) === name
      );
    // The witness belongs only to this disposable profile. Never return
    // identifiers to the driver or reconstruct them from the restored tabs.
    const key = "floorp-core-tab-id";
    const witness = marker + "-ordered-ids";
    const valid =
      /^v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    /** @param {typeof browser.selectedTab} tab */
    const read = (tab) => win.SessionStore.getCustomTabValue(tab, key);
    /** @type {string[]} */
    const orderedIds = [];
    /** @param {typeof browser.selectedTab} tab */
    const remember = async (tab) => {
      await until(() => valid.test(read(tab)), "ordinary tab ID");
      orderedIds.push(read(tab));
    };
    if (identity && boot !== "exercise") {
      const saved = JSON.parse(
        win.SessionStore.getCustomWindowValue(win, witness),
      );
      if (!Array.isArray(saved) || saved.length !== 2) {
        throw new Error("missing trial witness");
      }
      orderedIds.push(...saved);
    }
    const verifyWork = () => {
      const marked = Array.from(browser.tabs).filter((tab) =>
        win.SessionStore.getCustomTabValue(tab, marker)
      );
      check(
        marked.length === 2 && marked[1] === browser.selectedTab &&
          marked.every((tab, i) =>
            !tab.hidden &&
            win.SessionStore.getCustomTabValue(tab, marker) === String(i + 1) &&
            tab.linkedBrowser.currentURI.spec === urls[i]
          ),
        "both synthetic tabs, their order, URLs, markers and new selection survive",
      );
      if (identity) {
        check(
          orderedIds.length === 2 && orderedIds[0] !== orderedIds[1] &&
            marked.every((tab, i) =>
              valid.test(orderedIds[i]) && read(tab) === orderedIds[i]
            ) &&
            win.SessionStore.getCustomWindowValue(win, witness) ===
              JSON.stringify(orderedIds),
          "work retains ordered Core IDs",
        );
      }
      if (moves) {
        check(
          marked[0].getAttribute(member) === to &&
            marked[1].getAttribute(member) === from,
          "work retains committed workspace memberships",
        );
      }
      if (controller) {
        const other = workspaceTabs();
        const recent = workspaceTabs("recent");
        check(
          owns(win) && marked.every((tab) =>
            tab.getAttribute(member) === from
          ) &&
            other.length === 1 && other[0].hidden &&
            other[0].getAttribute(member) === to &&
            recent.length === 1 && recent[0].hidden &&
            recent[0].getAttribute(member) === to,
          "workspace selection and hidden work survive",
        );
      }
    };
    if (stallProfile) {
      const quarantine = /^findbar-process-unavailable(:cleanup-failure)?$/;
      const persisted = async () => {
        const state = host.diagnostics;
        return quarantine.test(state.blockedReason) && !state.pending &&
          JSON.stringify(state) === await platform.IOUtils.readUTF8(
              PathUtils.join(
                expected.profile,
                "floorp-feature-" + find,
                "state.json",
              ),
              { decompress: false },
            );
      };
      const peerWitness = marker + "-back-startup";
      const healthyPeer = async () => {
        const state = peer.diagnostics;
        const startup = state.lastOutcome;
        return state.desiredEnabled && !state.pending && !state.attempt &&
          !state.blockedReason && state.selectedVersion === "v1" &&
          startup?.request.op === "startup_recovery" &&
          startup.request.featureId === back &&
          startup.txId === startup.request.recoveryEpoch &&
          startup.status === "succeeded" && startup.selectedVersion === "v1" &&
          JSON.stringify(state) === await platform.IOUtils.readUTF8(
              PathUtils.join(
                expected.profile,
                "floorp-feature-" + back,
                "state.json",
              ),
              { decompress: false },
            );
      };
      let stall;
      if (induceStall) {
        const survivor = await admit(back, "v1");
        const target = await admit(find, "v1");
        snapshot("startup", back);
        snapshot("startup", find);
        const [first, second] = urls.map((url) => browser.addTrustedTab(url));
        browser.selectedTab = first;
        await until(() =>
          first.linkedBrowser.currentURI.spec === urls[0] &&
          second.linkedBrowser.currentURI.spec === urls[1], "two trial tabs");
        win.SessionStore.setCustomTabValue(first, marker, "1");
        win.SessionStore.setCustomTabValue(second, marker, "2");

        // Reuse the fixed, bounded actor in the temporary test profile.
        // Only the verified Findbar process receives the fixed request.
        const ci = Components.interfaces;
        const folder = Services.dirsvc.get("ProfD", ci.nsIFile);
        folder.append("extensions");
        folder.append("fh-stall");
        const resource = Services.io.getProtocolHandler("resource")
          .QueryInterface(ci.nsIResProtocolHandler);
        const alias = "fh-stall-" + expected.buildID2;
        const actorName = "FindbarStall";
        let abnormal = false;
        /** @param {Parameters<import("./feature_host_final_probe.types.ts").ProcessObserver>[0]} subject */
        const onExit = (subject) => {
          const bag = subject.QueryInterface(ci.nsIPropertyBag2);
          if (
            "get" in bag && typeof bag.get === "function" &&
            bag.get("childID") === target.childID
          ) {
            abnormal = bag.get("abnormal") === true;
          }
        };
        const cpu = async () =>
          (await ChromeUtils.requestProcInfo()).children
            .find((row) =>
              row.pid === target.osPid && row.childID === target.childID
            )?.cpuTime;
        resource.setSubstitution(alias, Services.io.newFileURI(folder));
        disconnect.push(() => resource.setSubstitution(alias, null));
        ChromeUtils.registerProcessActor(actorName, {
          remoteTypes: ["webIsolated"],
          safeForUntrustedWebProcess: true,
          child: {
            esModuleURI: "resource://" + alias + "/FindbarStallChild.sys.mjs",
          },
        });
        disconnect.push(() => ChromeUtils.unregisterProcessActor(actorName));
        Services.obs.addObserver(onExit, "ipc:content-shutdown");
        disconnect.push(() =>
          Services.obs.removeObserver(onExit, "ipc:content-shutdown")
        );
        const before = await cpu();
        const proc = target.proc;
        if (
          typeof before !== "number" || !("getActor" in proc) ||
          typeof proc.getActor !== "function"
        ) {
          throw new Error("missing process observation");
        }
        const fault = proc.getActor(actorName);
        const start = win.performance.now();
        /** @param {Promise<unknown>} pending */
        const rejected = (pending) => pending.then(() => false, () => true);
        const stopped = rejected(fault.sendQuery("Stall"));
        let cpuMs = 0;
        await until(async () => {
          const current = await cpu();
          if (current === undefined) return false;
          cpuMs = Math.floor((current - before) / 1e6);
          return cpuMs >= 100;
        }, "dedicated child busy");
        check(proc.canSend && cpuMs >= 100, "the stalled process consumed CPU");
        const health = rejected(target.actor.sendQuery("Health"));
        browser.selectedTab = second;
        const items = await recoveryItems(win);
        check(
          items.stopBack && proc.canSend && browser.selectedTab === second &&
            !first.hidden && !second.hidden && placement.at(-1) === "top",
          "Core menu and tab switch during the stall",
        );
        const prior = host.windowPolicyTrial(win);
        const healthy = peer.windowPolicyTrial(win);
        const offer = featureRecovery.updateAction(win, find);
        check(
          items.update && items.stop && typeof offer === "function" &&
            prior?.current() && healthy?.current() && proc.canSend,
          "live generation offers observed during the stall",
        );
        await gone(target);
        await until(() => abnormal, "abnormal process shutdown");
        const elapsedMs = Math.ceil(win.performance.now() - start);
        check(
          abnormal && await stopped && await health && elapsedMs > 0 &&
            elapsedMs < 12000,
          "abnormal child exit rejected both queries",
        );
        stall = { cpuMs, elapsedMs, abnormal };
        await until(
          () => quarantine.test(host.diagnostics.blockedReason),
          "confirmed process quarantine",
        );
        check(
          status(find) === "quarantined" && !live(find).length &&
            placement.at(-1) === null &&
            await persisted(),
          "only Findbar quarantined on disk",
        );
        // Keep the real controls and Core proposal that were offered while
        // the child could still receive queries. The replacement menu must
        // not lend its healthy peer's authority to any of them.
        const fresh = await recoveryItems(win);
        const beforeTabs = Array.from(browser.tabs);
        const registered = [placement.length, visibility.length];
        const state = () =>
          JSON.stringify([host.diagnostics, peer.diagnostics]);
        const journals = () =>
          Promise.all([find, back].map((id) =>
            platform.IOUtils.readUTF8(
              PathUtils.join(
                expected.profile,
                "floorp-feature-" + id,
                "state.json",
              ),
              { decompress: false },
            )
          ));
        const previous = state();
        const records = await journals();
        let changed = false, expired = false, denied = false;
        const observed = () => {
          changed = true;
        };
        const events = [
          "TabOpen",
          "TabClose",
          "TabShow",
          "TabHide",
          "TabSelect",
          "TabMove",
        ];
        try {
          for (const name of events) {
            browser.tabContainer.addEventListener(name, observed, true);
          }
          items.update?.dispatchEvent(
            new win.Event("command", { bubbles: true }),
          );
          items.stop?.dispatchEvent(
            new win.Event("command", { bubbles: true }),
          );
          try {
            prior.include(false);
          } catch (error) {
            denied = Error.isError(error) &&
              error.message === "window policy changed";
          }
          try {
            await offer();
          } catch (error) {
            expired = Error.isError(error) &&
              error.message === "Update no longer available";
          }
          const after = await journals();
          check(
            expired && denied && prior.signal.aborted && !prior.current() &&
              !items.update?.isConnected && !items.stop?.isConnected &&
              !fresh.update && !fresh.stop && !fresh.resume && fresh.stopBack &&
              !host.windowPolicyTrial(win) && healthy.current() &&
              !changed && browser.selectedTab === second &&
              beforeTabs.length === browser.tabs.length &&
              beforeTabs.every((tab, i) => browser.tabs[i] === tab) &&
              registered[0] === placement.length &&
              registered[1] === visibility.length &&
              previous === state() && records.every((data, i) =>
                data === after[i]
              ) &&
              !live(find).length && m0PayloadEvaluationsForTests() === 2,
            "retired controls leave both journals, tabs and registrations intact",
          );
        } finally {
          for (const name of events) {
            browser.tabContainer.removeEventListener(name, observed, true);
          }
        }
        healthy.include(false);
        const muted = visibility.at(-1) === null;
        healthy.include(true);
        check(
          muted && visibility.length === registered[1] + 2 &&
            visibility.at(-1) === "user-setting" &&
            placement.length === registered[0] && placement.at(-1) === null &&
            browser.selectedTab === second && await persisted(),
          "Back still controls only its own window effect",
        );
        const peerNow = await verify(back, "v1");
        check(
          peerNow.proc === survivor.proc && peerNow.actor === survivor.actor,
          "same Back process answers after the stall",
        );
        snapshot("peer-only", find);
        snapshot("peer-only", back);
        if (boot === "stall-active") {
          const state = peer.diagnostics;
          check(
            await healthyPeer() && survivor.proc.canSend &&
              !live(find).length && await persisted(),
            "verified Back remains active through normal quit",
          );
          // Stay inside the disposable profile. Compare the next boot to
          // this exact successful startup without reporting its transaction.
          win.SessionStore.setCustomWindowValue(
            win,
            peerWitness,
            JSON.stringify({
              revision: state.stateRevision,
              digest: state.selectedDigest,
              transaction: state.lastOutcome.txId,
            }),
          );
        } else {
          await featureRecovery.disable(back);
          await gone(survivor);
          check(
            status(back) === "disabled" && !live(back).length &&
              visibility.at(-1) === null &&
              status(find) === "quarantined" && !live(find).length,
            "Back stopped independently",
          );
        }
      } else if (boot === "peer-restart") {
        const child = await admit(back, "v1");
        const items = await recoveryItems(win);
        const prior = JSON.parse(
          win.SessionStore.getCustomWindowValue(win, peerWitness),
        );
        const state = peer.diagnostics;
        check(
          items.stopBack && !items.update && await persisted() &&
            !live(find).length && placement.at(-1) === null &&
            await healthyPeer() && Number.isSafeInteger(prior.revision) &&
            prior.revision > 0 && state.stateRevision > prior.revision &&
            state.selectedDigest === prior.digest && !!prior.transaction &&
            state.lastOutcome.txId !== prior.transaction,
          "only Back restarts from the previous selection",
        );
        snapshot("quarantined", find);
        snapshot("survivor", back);
        await menuCommand(items.stopBack, back, "disable");
        await gone(child);
        check(
          status(back) === "disabled" && !live(back).length &&
            visibility.at(-1) === null && status(find) === "quarantined" &&
            !live(find).length && await persisted(),
          "Core stops Back after independent restart",
        );
      } else {
        const items = await recoveryItems(win);
        check(
          await persisted() && !live(find).length && !live(back).length &&
            !items.update && !items.stopBack && placement.at(-1) === null &&
            visibility.at(-1) === null,
          "quarantine survived without reactivation",
        );
      }
      snapshot("quarantined", find);
      snapshot(boot === "stall-active" ? "survivor" : "disabled", back);
      verifyWork();
      const evaluations = m0PayloadEvaluationsForTests();
      check(
        evaluations === (induceStall ? 2 : boot === "peer-restart" ? 1 : 0),
        "exact evaluation count",
      );
      return {
        status: "passed",
        boot,
        channel,
        sandboxLevel,
        checks,
        ownership,
        children,
        evaluations,
        findbar: status(find),
        back: status(back),
        ...(stall ? { stall } : {}),
      };
    }
    // The extra tab is created only after the Recovery menu committed v2.
    // Preserve the original selection as well as newer work on rollback.
    const lateURL = "about:robots#after-menu-update";
    const lateWitness = marker + "-after-menu-update";
    const late = async (create = false) => {
      const selected = browser.selectedTab;
      if (create) {
        if (workspaceTabs("late").length) {
          throw new Error("unexpected late tab");
        }
        const tab = browser.addTrustedTab(lateURL);
        win.SessionStore.setCustomTabValue(tab, savedWork, "late");
      }
      const matches = workspaceTabs("late");
      const tab = matches[0];
      if (matches.length !== 1 || !tab || tab === selected || tab.hidden) {
        throw new Error("missing late tab");
      }
      browser.selectedTab = tab;
      const hasEntry = () => {
        const state = JSON.parse(win.SessionStore.getTabState(tab));
        return state.entries[(state.index || state.entries.length) - 1]?.url ===
          lateURL;
      };
      await until(
        () => tab.linkedBrowser.currentURI.spec === lateURL,
        "late tab navigation",
      );
      const { TabStateFlusher } = ChromeUtils.importESModule(
        "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs",
      );
      await until(async () => {
        await TabStateFlusher.flushWindow(win);
        return hasEntry();
      }, "late tab history");
      if (identity) {
        await until(() => valid.test(read(tab)), "late tab identity");
      }
      if (create && identity) {
        win.SessionStore.setCustomWindowValue(win, lateWitness, read(tab));
      }
      check(
        browser.selectedTab === tab &&
          tab.linkedBrowser.currentURI.spec === lateURL && hasEntry() &&
          (!controller || tab.getAttribute(member) === from) &&
          (!identity ||
            (!orderedIds.includes(read(tab)) &&
              win.SessionStore.getCustomWindowValue(win, lateWitness) ===
                read(tab))),
        "post-update tab and history remain reachable",
      );
      browser.selectedTab = selected;
    };
    if (boot === "exercise") {
      if (controller) {
        // UV-04 needs a successful admission. UV-16 requires the same
        // request to fail on the window already owned by Workspaces.
        const pref = "noraneko.features.enabled";
        const selection = prefs.getStringPref(pref, "");
        let control;
        try {
          prefs.setStringPref(pref, JSON.stringify({ common: [], static: [] }));
          control = win.OpenBrowserWindow();
          const target = control;
          await until(() =>
            target.gBrowserInit?.delayedStartupFinished &&
            bundleReady(target), "bundled restore control");
          check(
            !target.workspacesFuncs && owns(win),
            "bundled restore control without workspace owner",
          );
          await restoreAdmission(target);
        } finally {
          prefs.setStringPref(pref, selection);
          if (control && !control.closed) control.close();
        }
        const target = control;
        await until(
          () =>
            target.closed &&
            [host, peer].every((h) =>
              !h.windowIdForTests(target) &&
              !h.windowLifecycleDiagnosticsForTests.pendingDetaches &&
              !h.windowLifecycleDiagnosticsForTests.admissionTasks
            ),
          "restore control detached",
        );
      } else {
        await restoreAdmission(win);
      }
      if (controller) {
        const api = win.workspacesFuncs;
        if (!api) throw new Error("missing workspace owner after restore");
        const selected = browser.selectedTab;
        api.changeWorkspace(to);
        if (api.getSelectedWorkspaceID() !== to || !selected.hidden) {
          throw new Error("switch failed");
        }
        const independent = browser.addTrustedTab(otherURL);
        browser.selectedTab = independent;
        await until(
          () => independent.linkedBrowser.currentURI.spec === otherURL,
          "independent work loaded",
        );
        win.SessionStore.setCustomTabValue(independent, savedWork, "second");
        const { TabStateFlusher } = ChromeUtils.importESModule(
          "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs",
        );
        await until(async () => {
          await TabStateFlusher.flushWindow(win);
          const state = JSON.parse(win.SessionStore.getTabState(independent));
          return state.extData?.[savedWork] === "second" &&
            state.floorpWorkspaceId === to &&
            state.entries[(state.index || state.entries.length) - 1]?.url ===
              otherURL;
        }, "independent session recorded before hiding");
        // Exercise the other timing too. Hide this tab immediately after
        // navigation, without reading or flushing its SessionStore state.
        const recent = browser.addTrustedTab(recentURL);
        browser.selectedTab = recent;
        await until(
          () => recent.linkedBrowser.currentURI.spec === recentURL,
          "recent workspace navigation",
        );
        win.SessionStore.setCustomTabValue(recent, savedWork, "recent");
        browser.selectedTab = independent;
        api.changeWorkspace(from);
        check(
          owns(win) && browser.selectedTab === selected && !selected.hidden &&
            independent.getAttribute(member) === to && independent.hidden &&
            recent.getAttribute(member) === to && recent.hidden,
          "workspace switch keeps an independent tab",
        );
      }
      const firstWork = browser.addTrustedTab(urls[0]);
      browser.selectedTab = firstWork;
      win.SessionStore.setCustomTabValue(firstWork, marker, "1");
      await until(
        () => firstWork.linkedBrowser.currentURI.spec === urls[0],
        "first trial tab",
      );
      if (identity) await remember(firstWork);
      const tabs = Array.from(browser.tabs);
      /** @param {typeof firstWork} selected */
      const intact = (selected) => {
        check(
          browser.selectedTab === selected &&
            browser.tabs.length === tabs.length &&
            tabs.every((tab, index) => tab === browser.tabs[index]),
          "tab identity, order and selection preserved",
        );
      };
      const survivor = await admit(back, "v1");
      const first = await admit(find, "v1");
      snapshot("startup", back);
      snapshot("startup", find);
      // UV-06/24. Observe both normal windows and the excluded window
      // throughout replacement, including transient policy publications.
      const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
        "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
      );
      const other = win.OpenBrowserWindow();
      const pb = win.OpenBrowserWindow({ private: true });
      disconnect.push(() => {
        if (!other.closed) other.close();
      });
      disconnect.push(() => {
        if (!pb.closed) pb.close();
      });
      await until(
        () =>
          [other, pb].every((w) =>
            w.gBrowserInit?.delayedStartupFinished && w.gBrowser
          ),
        "ordinary and private startup",
      );
      const policies = [host, peer];
      if (bundled) {
        await until(
          () => bundleReady(other) && bundleReady(pb),
          "bundled secondary startup",
        );
        check(
          bundleReady(other) && bundleReady(pb),
          "bundled chrome in second and private windows",
        );
      }
      if (controller) {
        await until(() => owns(other), "other workspace owner");
        check(
          owns(win) && owns(other) && !pb.workspacesFuncs &&
            !pb.gBrowser.selectedTab.getAttribute(member),
          "live workspace window scopes",
        );
      }
      const ids = policies.map((h) => h.windowIdForTests(win));
      /** @type {unknown[]} */
      const placements = [];
      /** @type {unknown[]} */
      const visibilities = [];
      /** @type {unknown[]} */
      const excluded = [];
      disconnect.push(
        findbar.observeFindbarPlacement(
          other,
          /** @param {unknown} v */ (v) => placements.push(v),
        ),
      );
      disconnect.push(
        backButton.observeBackButtonVisibility(
          other,
          /** @param {unknown} v */ (v) => visibilities.push(v),
        ),
      );
      /** @param {unknown} v */
      const record = (v) => excluded.push(v);
      disconnect.push(findbar.observeFindbarPlacement(pb, record));
      disconnect.push(backButton.observeBackButtonVisibility(pb, record));
      const privateTab = pb.gBrowser.selectedTab;
      const store = win.SessionStore;
      store.setCustomTabValue(privateTab, marker, privateMark);
      const checkPrivate = () => {
        check(
          PrivateBrowsingUtils.isWindowPrivate(pb) &&
            excluded.length >= 2 && excluded.every((v) => v === null) &&
            policies.every((h) => !h.windowIdForTests(pb)) &&
            !pb.document.querySelector("#floorp-feature-recovery") &&
            !featureRecovery.windowPolicies(pb).length &&
            store.getCustomTabValue(privateTab, marker) === privateMark &&
            clean(),
          "private window excluded from both policies",
        );
        if (identity) {
          check(
            read(privateTab) === "" &&
              !Object.hasOwn(
                store.getInternalObjectState(privateTab) ?? {},
                key,
              ),
            "private tab has no Core ID",
          );
        }
        if (controller) {
          check(
            !pb.workspacesFuncs &&
              Array.from(pb.gBrowser.tabs).every((tab) =>
                !tab.getAttribute(member)
              ),
            "private workspace still excluded",
          );
        }
      };
      await until(
        () =>
          placements.at(-1) === "top" &&
          visibilities.at(-1) === "user-setting" &&
          policies.every((h) =>
            !h.windowLifecycleDiagnosticsForTests.admissionTasks
          ),
        "both hosts admitted the second window",
      );
      const otherIds = policies.map((h) => h.windowIdForTests(other));
      /** @param {string} phase */
      const twoWindows = (phase) => {
        check(
          policies.every((h, i) =>
            ids[i] && otherIds[i] && ids[i] !== otherIds[i] &&
            h.windowIdForTests(win) === ids[i] &&
            h.windowIdForTests(other) === otherIds[i] &&
            h.windowIdsForTests.includes(ids[i]) &&
            h.windowIdsForTests.includes(otherIds[i])
          ) &&
            placements.at(-1) === placement.at(-1) &&
            visibilities.at(-1) === "user-setting" &&
            visibility.at(-1) === "user-setting",
          "two ordinary policy windows",
        );
        snapshot(phase, find);
        snapshot(phase, back);
        checkPrivate();
      };
      twoWindows("two-windows");
      await checkLayout(true, "Findbar starts above content", pb, other);
      const main = await recoveryItems(win);
      const original = await recoveryItems(other);
      const oldOffer = featureRecovery.updateAction(other, find);
      check(
        main.update && main.stop && !main.resume && original.update &&
          original.stop && !original.resume && typeof oldOffer === "function",
        "ordinary recovery menus offer Findbar update and stop",
      );
      const revision = host.diagnostics.stateRevision;
      const result = layout
        ? await menuCommand(main.update, find, "update")
        : await host.update("native-trial-update", revision, "v2");
      check(
        result.status === "succeeded" &&
          host.diagnostics.stateRevision > revision,
        "update committed",
      );
      await gone(first);
      const second = await admit(find, "v2");
      twoWindows("update");
      await checkLayout(
        false,
        "Findbar moves below content after update",
        pb,
        other,
      );
      intact(firstWork);
      // A code rollback must preserve work started after the update.
      const latestWork = browser.addTrustedTab(urls[1]);
      browser.selectedTab = latestWork;
      win.SessionStore.setCustomTabValue(latestWork, marker, "2");
      await until(
        () => latestWork.linkedBrowser.currentURI.spec === urls[1],
        "second trial tab",
      );
      tabs.push(latestWork);
      if (identity) {
        await remember(latestWork);
        win.SessionStore.setCustomWindowValue(
          win,
          witness,
          JSON.stringify(orderedIds),
        );
      }
      if (moves) {
        // This is the Core adapter, without the legacy controller. The
        // two fixed IDs exist only in the temporary trial profile.
        const { admitWorkspaceTabs } = load("WorkspaceTabSession");
        const control = new win.AbortController();
        let denied = false;
        try {
          await admitWorkspaceTabs(pb, control.signal);
        } catch (error) {
          denied = Error.isError(error) &&
            error.message === "Workspaces tab session unavailable";
        }
        check(
          denied && !privateTab.getAttribute(member),
          "workspace moves denied in private",
        );
        firstWork.setAttribute(member, from);
        latestWork.setAttribute(member, from);
        const session = await admitWorkspaceTabs(win, control.signal);
        const index = tabs.indexOf(firstWork);
        let stale = false;
        try {
          const view = session.observe();
          session.apply(view.cursor, [view.tabs[index].ref]);
          const hidden = session.observe();
          const ref = hidden.tabs[index].ref;
          const receipt = session.moveMember(hidden.cursor, index, ref, to);
          check(
            hidden.tabs[index].hiddenByOwner && firstWork.hidden &&
              hidden.tabs[index].persistentId === null &&
              receipt.durability === "memory" &&
              receipt.revision === hidden.revision + 1 &&
              firstWork.getAttribute(member) === to &&
              latestWork.getAttribute(member) === from &&
              browser.selectedTab === latestWork,
            "workspace move on a hidden tab",
          );
          let resync = false;
          try {
            session.changes(hidden.cursor);
          } catch (error) {
            resync = Error.isError(error) &&
              error.message === "RESYNC_REQUIRED";
          }
          const current = session.observe();
          check(
            resync && current.tabs[index].membership === to &&
              current.tabs[index].hiddenByOwner &&
              current.revision === receipt.revision,
            "workspace move requires a fresh observation",
          );
          control.abort();
          check(
            !session.current && !firstWork.hidden &&
              firstWork.getAttribute(member) === to &&
              browser.selectedTab === latestWork,
            "workspace stop releases only the hide",
          );
          try {
            session.moveMember(
              current.cursor,
              index,
              current.tabs[index].ref,
              from,
            );
          } catch (error) {
            stale = Error.isError(error) && error.message === "RETIRED";
          }
        } finally {
          control.abort();
        }
        check(
          stale && firstWork.getAttribute(member) === to &&
            !privateTab.getAttribute(member),
          "retired workspace move refused",
        );
      }
      verifyWork();
      const rollback = featureRecovery.rollbackAction(win, find);
      check(typeof rollback === "function", "Core recovery offers rollback");
      if (layout) {
        await menuCommand(
          (await recoveryItems(win)).rollback,
          find,
          "rollback",
        );
      } else await rollback();
      await gone(second);
      const restored = await admit(find, "v1");
      twoWindows("rollback");
      await checkLayout(
        true,
        "Findbar returns above content on rollback",
        pb,
        other,
      );
      // The same window and version now own a different generation.
      const before = JSON.stringify(host.diagnostics);
      const fresh = await recoveryItems(other);
      original.update?.dispatchEvent(
        new other.Event("command", { bubbles: true }),
      );
      let expired = false;
      try {
        await oldOffer();
      } catch (error) {
        expired = Error.isError(error) &&
          error.message === "Update no longer available";
      }
      check(
        expired && fresh.update && !original.update?.isConnected &&
          live(find).length === 1 && live(find)[0] === restored.proc &&
          await restored.actor.sendQuery("Health") === "v1" &&
          JSON.stringify(host.diagnostics) === before &&
          m0PayloadEvaluationsForTests() === 4 &&
          placement.at(-1) === "top" && placements.at(-1) === "top",
        "old update cannot target a restored v1 generation",
      );
      intact(latestWork);
      verifyWork();
      other.close();
      await until(() =>
        other.closed && placements.at(-1) === null &&
        visibilities.at(-1) === null &&
        policies.every((h) =>
          !h.windowLifecycleDiagnosticsForTests.pendingDetaches
        ), "second window detached");
      check(
        policies.every((h, i) =>
          !h.windowIdForTests(other) && h.windowIdsForTests[0] === ids[i]
        ) &&
          placement.at(-1) === "top" && visibility.at(-1) === "user-setting" &&
          await restored.actor.sendQuery("Health") === "v1" &&
          await survivor.actor.sendQuery("Health") === "v1",
        "only the second window detached",
      );
      snapshot("after-close", find);
      snapshot("after-close", back);
      browser.selectedTab = firstWork;
      const selected = browser.selectedTab === firstWork;
      browser.selectedTab = latestWork;
      check(
        selected && browser.selectedTab === latestWork,
        "surviving window can still select both tabs",
      );
      if (layout) {
        await menuCommand((await recoveryItems(win)).stop, find, "disable");
      } else await featureRecovery.disable(find);
      await gone(restored);
      check(
        !live(find).length && status(find) === "disabled" &&
          placement.at(-1) === null &&
          (await verify(back, "v1")).proc === survivor.proc,
        "Back survives Findbar retirement",
      );
      await checkLayout(false, "Findbar is below content when disabled", pb);
      snapshot("peer-only", find);
      snapshot("peer-only", back);
      checkPrivate();

      // UV-05/06/24. A disabled policy releases its observers. An offer
      // from a later window is valid only while that document survives.
      const disabled = JSON.stringify(host.diagnostics);
      const later = win.OpenBrowserWindow();
      disconnect.push(() => {
        if (!later.closed) later.close();
      });
      await until(
        () =>
          later.gBrowserInit?.delayedStartupFinished &&
          peer.windowIdForTests(later) &&
          !peer.windowLifecycleDiagnosticsForTests.admissionTasks &&
          featureRecovery.enableAction(later, find),
        "later window with a resume action",
      );
      if (bundled) {
        await until(() => bundleReady(later), "bundled late startup");
        check(bundleReady(later), "bundled chrome in late window");
      }
      if (controller) {
        await until(() => owns(later), "later workspace owner");
        check(owns(later) && owns(win), "late workspace owner");
      }
      const stale = featureRecovery.enableAction(later, find);
      check(
        typeof stale === "function" && !host.windowIdForTests(later) &&
          !featureRecovery.enableAction(pb, find) &&
          !featureRecovery.enableAction(other, find) &&
          m0PayloadEvaluationsForTests() === 4 && !live(find).length,
        "a new normal window offers resume without owning Findbar",
      );
      snapshot("disabled-late", find);
      snapshot("disabled-late", back);
      later.close();
      await until(
        () =>
          later.closed && !peer.windowIdForTests(later) &&
          !peer.windowLifecycleDiagnosticsForTests.pendingDetaches,
        "later window detached",
      );
      let refused = false;
      try {
        await stale();
      } catch (error) {
        // Core and the Marionette script have distinct Error prototypes.
        refused = Error.isError(error) &&
          error.message === "Enable no longer available";
      }
      const resume = featureRecovery.enableAction(win, find);
      check(
        refused && !featureRecovery.enableAction(later, find) &&
          typeof resume === "function" && status(find) === "disabled" &&
          JSON.stringify(host.diagnostics) === disabled &&
          m0PayloadEvaluationsForTests() === 4 && !live(find).length,
        "a closed window cannot resume Findbar",
      );
      snapshot("closed-offer", find);
      snapshot("closed-offer", back);
      checkPrivate();
      if (layout) {
        await menuCommand((await recoveryItems(win)).resume, find, "enable");
      } else await resume();
      const resumed = await admit(find, "v1");
      check(
        host.windowIdForTests(win) && !host.windowIdForTests(other) &&
          !host.windowIdForTests(later) && placement.at(-1) === "top" &&
          host.diagnostics.lastOutcome?.request.op === "enable" &&
          host.diagnostics.lastOutcome.status === "succeeded" &&
          peer.windowIdForTests(win) === ids[1] &&
          live(back)[0] === survivor.proc &&
          await survivor.actor.sendQuery("Health") === "v1",
        "only surviving normal windows regain the policy",
      );
      await checkLayout(true, "Findbar returns above content on resume", pb);
      snapshot("resumed", find);
      snapshot("resumed", back);
      intact(latestWork);
      verifyWork();
      checkPrivate();
      const stopping = await recoveryItems(win);
      const activeRevision = host.diagnostics.stateRevision;
      if (!stopping.stop) throw new Error("missing Findbar stop");
      if (layout) await menuCommand(stopping.stop, find, "disable");
      else stopping.stop.doCommand();
      await until(() => status(find) === "disabled", "menu stop receipt");
      const stopped = host.diagnostics;
      check(
        stopped.stateRevision > activeRevision && !stopped.desiredEnabled &&
          !stopped.pending && stopped.lastOutcome?.status === "succeeded" &&
          stopped.lastOutcome.request.op === "disable" &&
          stopped.lastOutcome.request.expectedRevision === activeRevision &&
          (await recoveryItems(win)).resume,
        "Core menu confirms the resumed Findbar stop",
      );
      await gone(resumed);
      check(
        !live(find).length && status(find) === "disabled" &&
          placement.at(-1) === null && visibility.at(-1) === "user-setting" &&
          live(back).length === 1 && live(back)[0] === survivor.proc &&
          await survivor.actor.sendQuery("Health") === "v1",
        "second retirement preserves Back",
      );
      await checkLayout(false, "menu stop returns Findbar below content", pb);
      snapshot("retired-again", find);
      snapshot("retired-again", back);
      checkPrivate();
      if (layout) {
        await menuCommand((await recoveryItems(win)).stopBack, back, "disable");
      } else await featureRecovery.disable(back);
      await gone(survivor);
      checkPrivate();
      const session = "moz-src:///browser/components/sessionstore/";
      const { SessionSaver } = ChromeUtils.importESModule(
        session + "SessionSaver.sys.mjs",
      );
      const { SessionFile } = ChromeUtils.importESModule(
        session + "SessionFile.sys.mjs",
      );
      const checkpoint = marker + "-checkpoint";
      if (controller) {
        const { TabStateFlusher } = ChromeUtils.importESModule(
          session + "TabStateFlusher.sys.mjs",
        );
        store.setCustomWindowValue(win, checkpoint, "after-disable");
        await TabStateFlusher.flushWindow(win);
        const [independent] = workspaceTabs();
        const beforeSave = JSON.parse(store.getTabState(independent));
        if (
          beforeSave.extData?.[savedWork] !== "second" ||
          beforeSave.floorpWorkspaceId !== to ||
          beforeSave
              .entries[(beforeSave.index || beforeSave.entries.length) - 1]
              ?.url !== otherURL
        ) {
          throw new Error("hidden workspace tab lost before save");
        }
      }
      await SessionSaver.run();
      const disk = await platform.IOUtils.readUTF8(SessionFile.Paths.recovery, {
        decompress: true,
      });
      check(
        store.getBrowserState().includes(privateMark) &&
          !disk.includes(privateMark) && disk.includes(marker) &&
          urls.every((u) => disk.includes(u)) &&
          JSON.parse(disk).windows.length === 1,
        "private marker excluded from saved work",
      );
      if (identity) {
        /** @type {{extData?: Record<string,string>}[]} */
        const records = JSON.parse(disk).windows[0].tabs;
        const work = records.filter((row) => row.extData?.[marker]);
        check(
          work.length === 2 &&
            work.every((row, i) =>
              row.extData?.[marker] === String(i + 1) &&
              row.extData[key] === orderedIds[i]
            ),
          "saved tabs retain their Core IDs",
        );
      }
      if (moves) {
        /** @type {{floorpWorkspaceId?: string,extData?:Record<string,string>}[]} */
        const saved = JSON.parse(disk).windows[0].tabs;
        const work = saved.filter((row) => row.extData?.[marker]);
        check(
          work.length === 2 && work[0].floorpWorkspaceId === to &&
            work[1].floorpWorkspaceId === from,
          "saved tabs retain committed workspace memberships",
        );
      }
      if (controller) {
        if (
          JSON.parse(disk).windows[0].extData?.[checkpoint] !== "after-disable"
        ) {
          throw new Error("workspace checkpoint missing");
        }
        /** @type {{floorpWorkspaceId?:string,extData?:Record<string,string>,entries:{url:string}[]}[]} */
        const rows = JSON.parse(disk).windows[0].tabs;
        const independent = rows.filter((row) =>
          row.extData?.[savedWork] === "second"
        );
        const work = rows.filter((row) => row.extData?.[marker]);
        check(
          work.length === 2 && work.every((row) =>
            row.floorpWorkspaceId === from
          ) &&
            independent.length === 1 &&
            independent[0].floorpWorkspaceId === to &&
            independent[0].entries.some((entry) => entry.url === otherURL),
          "workspace membership on disk",
        );
        const recent = rows.filter((row) =>
          row.extData?.[savedWork] === "recent"
        );
        check(
          recent.length === 1 && recent[0].floorpWorkspaceId === to &&
            recent[0].entries.some((entry) => entry.url === recentURL) &&
            rows.indexOf(independent[0]) < rows.indexOf(recent[0]),
          "newly hidden page in the same checkpoint",
        );
      }
      pb.close();
      await until(
        () => pb.closed && !store.getBrowserState().includes(privateMark),
        "private window detached",
      );
      intact(latestWork);
    } else if (boot === "carry") {
      const items = await recoveryItems(win);
      check(
        items.resume && !items.update && !live(find).length &&
          !live(back).length &&
          m0PayloadEvaluationsForTests() === 0,
        "prior disable verified before resume",
      );
      await receipt(find, "disable");
      await receipt(back, "disable");
      await menuCommand(items.resume, find, "enable");
      const resumed = await admit(find, "v1");
      await checkLayout(true, "resumed Findbar above content");
      const update = await menuCommand(
        (await recoveryItems(win)).update,
        find,
        "update",
      );
      win.SessionStore.setCustomWindowValue(
        win,
        updateWitness,
        JSON.stringify({ update, after: host.diagnostics.stateRevision }),
      );
      await gone(resumed);
      await admit(find, "v2");
      await checkLayout(false, "updated Findbar below content before shutdown");
      await late(true);
      snapshot("carry", find);
      snapshot("carry", back);
    } else if (boot === "updated") {
      await receipt(back, "disable");
      await receipt(find, "update");
      const updated = await admit(find, "v2");
      await checkLayout(false, "restarted v2 below content");
      snapshot("restored", find);
      snapshot("restored", back);
      await late();
      await menuCommand((await recoveryItems(win)).rollback, find, "rollback");
      await gone(updated);
      const reverted = await admit(find, "v1");
      await checkLayout(true, "rollback restores Findbar above content");
      snapshot("reverted", find);
      snapshot("reverted", back);
      await late();
      await menuCommand((await recoveryItems(win)).stop, find, "disable");
      await gone(reverted);
      await checkLayout(false, "disabled Findbar after rollback");
      await late();
    } else if (boot === "settled") {
      const items = await recoveryItems(win);
      check(
        items.resume && !items.stop && !items.rollback && !items.update &&
          !live(find).length && !live(back).length &&
          m0PayloadEvaluationsForTests() === 0,
        "no automatic reactivation after rollback",
      );
      await checkLayout(false, "final disabled Findbar below content");
      await late();
    } else {
      const items = await recoveryItems(win);
      check(
        items.resume && !items.update && !items.stop &&
          !live(find).length && m0PayloadEvaluationsForTests() === 0,
        "restart offers resume without evaluating Findbar",
      );
      await checkLayout(false, "restarted Findbar remains below content");
      if (controller) {
        const api = win.workspacesFuncs;
        const [independent] = workspaceTabs();
        const selected = browser.selectedTab;
        if (!api || !independent?.hidden || !owns(win)) {
          throw new Error("missing restored work");
        }
        api.changeWorkspace(to);
        await until(
          () =>
            browser.selectedTab === independent && !independent.hidden &&
            independent.linkedBrowser.currentURI.spec === otherURL &&
            selected.hidden,
          "restored workspace selection",
        );
        const [recent] = workspaceTabs("recent");
        if (!recent || recent.hidden) throw new Error("missing recent work");
        browser.selectedTab = recent;
        await until(
          () => recent.linkedBrowser.currentURI.spec === recentURL,
          "recent workspace selection",
        );
        check(
          browser.selectedTab === recent &&
            recent.getAttribute(member) === to &&
            !independent.hidden && selected.hidden,
          "newly hidden page restores after restart",
        );
        api.changeWorkspace(from);
        check(
          owns(win) && independent.hidden && browser.selectedTab === selected &&
            !selected.hidden,
          "reopened workspace can reveal saved work",
        );
      }
    }
    if (cycle) {
      check(
        status(back) === "disabled" && !live(back).length &&
          visibility.at(-1) === null && !peer.diagnostics.desiredEnabled &&
          !peer.diagnostics.pending && !peer.diagnostics.attempt &&
          !peer.diagnostics.blockedReason,
        "Back remains stopped across update restart",
      );
    }
    check(
      clean() && !win.SessionStore.getBrowserState().includes(privateMark),
      "no private marker in normal session or diagnostics",
    );
    verifyWork();
    const evaluations = m0PayloadEvaluationsForTests();
    check(
      evaluations ===
        (boot === "exercise"
          ? 5
          : boot === "carry" || boot === "updated"
          ? 2
          : 0),
      "exact evaluation count",
    );
    if (boot === "carry") {
      const running = live(find);
      check(
        status(find) === "active" && running.length === 1 &&
          running[0].osPid === children.at(-1)?.pid &&
          running[0].canSend &&
          await running[0].getExistingActor("NRWindowPolicyProcess").sendQuery(
              "Health",
            ) === "v2" &&
          host.diagnostics.desiredEnabled &&
          host.diagnostics.selectedVersion === "v2" &&
          !host.diagnostics.pending && !host.diagnostics.attempt &&
          placement.at(-1) === "browser-default",
        "verified v2 remains active for normal shutdown",
      );
    } else {
      check(
        [host, peer].every((h) =>
          !h.diagnostics.desiredEnabled && !h.diagnostics.pending &&
          !h.diagnostics.attempt && !h.diagnostics.blockedReason &&
          h.diagnostics.lastOutcome?.status === "succeeded" &&
          h.diagnostics.lastOutcome.request.op === "disable"
        ) &&
          [find, back].every((id) =>
            !live(id).length && status(id) === "disabled"
          ) &&
          placement.at(-1) === null && visibility.at(-1) === null,
        "durable stops without process or registration",
      );
      snapshot("disabled", find);
      snapshot("disabled", back);
    }
    if (layout && (boot === "restart" || boot === "settled")) {
      await receipt(find, "disable");
      await receipt(back, "disable");
    }
    return {
      status: "passed",
      boot,
      channel,
      sandboxLevel,
      checks,
      ownership,
      ...(layout ? { receipts } : {}),
      children,
      evaluations,
      findbar: status(find),
      back: status(back),
    };
  } finally {
    for (const dispose of disconnect.reverse()) dispose();
    release();
    off();
  }
}
