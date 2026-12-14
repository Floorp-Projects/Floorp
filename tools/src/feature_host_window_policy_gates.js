// SPDX-License-Identifier: MPL-2.0
// Chrome-context Marionette fragment shared by the distribution and
// unmodified final-package checks. Both supply the browser helpers.
/** @param {import("./feature_host_final_probe.types.ts").GateContext} context */
export async function checkBuiltinGates(context) {
  const {
    production,
    checkAcquisition,
    Services,
    Components,
    ChromeUtils,
    root,
    check,
    wait,
    win,
    m0PayloadEvaluationsForTests,
    IOUtils,
    PathUtils,
  } = context;
  const { M0FeatureHost } = ChromeUtils.importESModule(
    root + "FeatureHost.sys.mjs",
  );
  const prefs = Services.prefs;
  const mode = "nora.startup.mode";
  const saved = prefs.getStringPref(mode);
  check(
    prefs.getBoolPref("nora.dev.findbar_placement_feature") &&
      prefs.getBoolPref("nora.dev.findbar_placement_process"),
    "both Findbar opt-ins set at startup",
  );
  check(
    prefs.getBoolPref("nora.dev.back_button_visibility_feature") &&
      prefs.getBoolPref("nora.dev.back_button_visibility_process"),
    "both Back opt-ins set at startup",
  );
  const { featureRecovery } = ChromeUtils.importESModule(
    "resource://noraneko/modules/BrowserGlue.sys.mjs",
  );
  const findbar = ChromeUtils.importESModule(root + "FindbarPlacement.sys.mjs");
  const back = ChromeUtils.importESModule(
    root + "BackButtonVisibility.sys.mjs",
  );
  const adapter = root + "WindowPolicyProcess.sys.mjs";
  /** @type {import("./feature_host_final_probe.types.ts").GatePolicy[]} */
  const policies = [{
    id: "findbar-placement",
    expected: "top",
    digest: findbar.FINDBAR_PLACEMENT_DEFINITION.fixtures.v1.digest,
    isolated: /^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/,
    observe: findbar.observeFindbarPlacement,
    hosted: findbar.usesHostedFindbarPlacement,
    open: () => M0FeatureHost.openFindbarPlacement(),
    denial: "findbar placement requires dev/test opt-in",
  }, {
    id: "back-button-visibility",
    expected: "user-setting",
    digest: back.BACK_BUTTON_VISIBILITY_DEFINITION.fixtures.v1.digest,
    isolated: /^webIsolated=https:\/\/fh-back-[a-f0-9-]{36}\.invalid$/,
    observe: back.observeBackButtonVisibility,
    hosted: back.usesHostedBackButtonVisibility,
    open: () => M0FeatureHost.openBackButtonVisibility(),
    denial: "back button visibility requires dev/test opt-in",
  }];
  if (production) {
    for (
      const [name, key, pref, prefix] of [
        [
          "ForwardButtonVisibility",
          "FORWARD_BUTTON_VISIBILITY",
          "forward_button_visibility",
          "forward",
        ],
        [
          "MultirowNewtabPlacement",
          "MULTIROW_NEWTAB",
          "multirow_newtab",
          "multirow",
        ],
        [
          "TabStripWheelGuard",
          "TAB_STRIP_WHEEL_GUARD",
          "tab_strip_wheel_guard",
          "wheel",
        ],
      ]
    ) {
      const api = ChromeUtils.importESModule(root + name + ".sys.mjs");
      const item = api[key + "_DEFINITION"];
      check(
        prefs.getBoolPref("nora.dev." + pref + "_feature") &&
          prefs.getBoolPref("nora.dev." + pref + "_process"),
        name + " opt-ins set",
      );
      policies.push({
        id: item.featureId,
        digest: item.fixtures.v1.digest,
        isolated: new RegExp("^webIsolated=https://fh-" + prefix + "-"),
        observe: api["observe" + name],
        hosted: api["usesHosted" + name],
        open: () => M0FeatureHost["open" + name](),
        denial: item.featureId.replaceAll("-", " ") +
          " requires dev/test opt-in",
      });
    }
    const menu =
      ChromeUtils.importESModule(root + "HubPanelMenuFixtures.sys.mjs")
        .HUB_PANEL_MENU_DEFINITION;
    const bootstrap = ChromeUtils.importESModule(
      root + "HubPanelMenuBootstrap.sys.mjs",
    );
    check(
      prefs.getBoolPref("nora.dev.hub_menu_feature") &&
        prefs.getBoolPref("nora.dev.hub_menu_manual_host") &&
        prefs.getBoolPref("nora.dev.hub_panel_menu_process"),
      "all signed menu opt-ins set",
    );
    policies.push({
      id: menu.featureId,
      digest: menu.fixtures["hub-menu-v1"].digest,
      version: "hub-menu-v1",
      isolated: /^webIsolated=https:\/\/fh-menu-/,
      hosted: bootstrap.usesExperimentalHubPanelMenu,
      open: () => M0FeatureHost.openHubPanelMenu(true),
      denial: "M0 host is dev/test opt-in only",
    });
  }
  /** @returns {{id:string,status:string}[]} */
  const snapshot = () => featureRecovery.snapshot();
  /** @param {import("./feature_host_final_probe.types.ts").GatePolicy} policy */
  const status = (policy) =>
    snapshot().find((row) => row.id === policy.id)?.status;
  await wait("built-in startup settled", () =>
    policies.every(status) &&
    !snapshot().some((row) => row.status === "starting"));
  /** @param {{remoteType:string}} proc */
  const isolated = (proc) =>
    policies.some((policy) => policy.isolated.test(proc.remoteType));
  const children = () => ChromeUtils.getAllDOMProcesses().filter(isolated);
  let launches = 0, callbacks = 0, publications = 0;
  const placements = policies.filter((p) => p.id !== "hub-panel-menu");
  check(
    placements.length === (production ? 5 : 2),
    "every placement has an observer",
  );
  const releases = placements.map((policy) => {
    if (!policy.observe) throw new Error("missing placement observer");
    return policy.observe(win, (value) => {
      policy.value = value;
      if (value !== null) publications++;
    });
  });
  /** @param {import("./feature_host_final_probe.types.ts").GatePolicy} policy */
  async function active(policy) {
    const host = await policy.open();
    const live = children().filter((proc) =>
      policy.isolated.test(proc.remoteType)
    );
    const tag = "dev positive control " + policy.id;
    check(status(policy) === "active", tag + " status " + status(policy));
    check(
      host.diagnostics.selectedDigest === policy.digest,
      tag + " selected v1",
    );
    check(
      policy.value === policy.expected,
      tag + " published the expected value",
    );
    check(
      live.length === 1 && live[0].canSend &&
        live[0].osPid > 0 && live[0].osPid !== Services.appinfo.processID,
      tag + " requires one live child, found " + live.length,
    );
    check(
      await live[0].getExistingActor("NRWindowPolicyProcess").sendQuery(
        "Health",
      ) === "v1",
      tag + " child is healthy",
    );
    return live[0];
  }
  /** @type {import("./feature_host_final_probe.types.ts").ProcessObserver} */
  const created = (subject) => {
    if (
      isolated(
        subject.QueryInterface(Components.interfaces.nsIDOMProcessParent),
      )
    ) launches++;
  };
  Services.obs.addObserver(created, "ipc:content-created");
  Services.obs.addObserver(created, "process-type-set");
  try {
    if (production) {
      for (const policy of policies) {
        check(
          status(policy) === "disabled" && !policy.hosted(win) &&
            (policy.observe
              ? policy.value === null
              : !win.document.querySelector(
                "[data-floorp-feature-host-fallback]",
              )) &&
            !Components.utils.isESModuleLoaded(adapter) &&
            m0PayloadEvaluationsForTests() === 0,
          "production did not import or evaluate the opted-in " + policy.id +
            " process",
        );
      }
    } else {
      const [find, previous] = await Promise.all(policies.map(active));
      check(
        children().length === 2 && find.osPid !== previous.osPid &&
          find.childID !== previous.childID,
        "Findbar and Back run concurrently in distinct child processes",
      );
      await featureRecovery.disable(policies[0].id);
      await wait(
        "dev Findbar child exited",
        () => !find.canSend && children().length === 1,
      );
      const survivor = await active(policies[1]);
      check(
        policies[0].value === null && previous.canSend &&
          survivor.childID === previous.childID &&
          survivor.osPid === previous.osPid,
        "stopping Findbar left the original Back child and registration alive",
      );
      await featureRecovery.disable(policies[1].id);
      await wait(
        "dev Back child exited",
        () => !previous.canSend && !children().length,
      );
    }
    const unpublished = () => {
      if (!placements.every((p) => p.value === null)) return false;
      if (!production) return true;
      const { getSharedAppMenuRegistry } = ChromeUtils.importESModule(
        root + "AppMenuRegistry.sys.mjs",
      );
      const menu = policies.find((p) => p.id === "hub-panel-menu");
      if (!menu) throw new Error("missing HUB policy");
      const r = getSharedAppMenuRegistry().diagnosticsForTests;
      return !r.staged && !r.enabled && !r.published && !r.connections &&
        !r.pendingAcknowledgements && !menu.hosted(win);
    };
    check(
      unpublished() && !children().length,
      "no active policy before denial checks",
    );
    const before = m0PayloadEvaluationsForTests();
    const published = publications;
    const { WindowPolicyProcess } = ChromeUtils.importESModule(adapter);
    for (
      const value of production ? ["production", "dev", "test"] : ["production"]
    ) {
      prefs.setStringPref(mode, value);
      for (const policy of policies) {
        let normalError, directError;
        try {
          await policy.open();
        } catch (error) {
          normalError = error && typeof error === "object" && "message" in error
            ? error.message
            : null;
        }
        check(
          normalError ===
            (production ? policy.denial : "M0 host is dev/test opt-in only"),
          "built-in " + policy.id + " gate for " + value + " got " +
            normalError,
        );
        const direct = new WindowPolicyProcess(
          policy.id,
          policy.version ?? "v1",
          policy.digest,
          () => callbacks++,
        );
        try {
          await direct.activate(
            JSON.stringify({ epoch: "qa", generation: 1 }),
            () => {
              callbacks++;
              return JSON.stringify({ ok: true });
            },
          );
        } catch (error) {
          directError = error && typeof error === "object" && "message" in error
            ? error.message
            : null;
        } finally {
          await direct.deactivate();
        }
        check(
          directError ===
            (production
              ? "Window policy process unavailable in this build"
              : "invalid window policy generation"),
          "direct " + policy.id + " gate for " + value + " got " + directError,
        );
        check(
          !launches && !callbacks && !children().length && unpublished() &&
            publications === published &&
            m0PayloadEvaluationsForTests() === before,
          "denied " + policy.id +
            " produced no process, evaluation or publication for " + value,
        );
      }
      if (production) {
        const { m0IsolatedPolicyForTests } = ChromeUtils.importESModule(
          root + "FeatureHost.sys.mjs",
        );
        check(
          policies.length === 6 &&
            policies.every((p) => m0IsolatedPolicyForTests(p.id) === null),
          "production refuses all isolated catalog pins for " + value,
        );
        const { admitWorkspaceTabs } = ChromeUtils.importESModule(
          root + "WorkspaceTabSession.sys.mjs",
        );
        const { configureTabVisibilityForTests } = ChromeUtils.importESModule(
          root + "TabSession.sys.mjs",
        );
        check(
          prefs.getBoolPref("nora.dev.workspace_tab_session") &&
            prefs.getBoolPref("floorp.workspaces.enabled"),
          "workspace trial switches set",
        );
        let session, assignment;
        try {
          await admitWorkspaceTabs(win, new win.AbortController().signal);
        } catch (error) {
          session = error && typeof error === "object" && "message" in error
            ? error.message
            : null;
        }
        try {
          configureTabVisibilityForTests(win, ["workspaces"], "workspaces", 0);
        } catch (error) {
          assignment = error && typeof error === "object" && "message" in error
            ? error.message
            : null;
        }
        check(
          session === "Workspaces tab session unavailable" &&
            assignment === "UNAVAILABLE",
          "production refuses Workspaces admission and assignment for " + value,
        );
        if (checkAcquisition) {
          await checkAcquisition(value, {
            evaluations: m0PayloadEvaluationsForTests(),
            launches,
            publications,
          });
          check(
            !launches && !callbacks && !children().length && unpublished() &&
              publications === published &&
              m0PayloadEvaluationsForTests() === before,
            "denied local distribution produced no effects for " + value,
          );
        }
      }
    }
    if (production) {
      for (const { id } of policies) {
        check(
          !await IOUtils.exists(
            PathUtils.join(PathUtils.profileDir, "floorp-feature-" + id),
          ),
          "production created no built-in " + id + " storage",
        );
      }
    }
  } finally {
    prefs.setStringPref(mode, saved);
    Services.obs.removeObserver(created, "ipc:content-created");
    Services.obs.removeObserver(created, "process-type-set");
    for (const release of releases) release();
  }
}
