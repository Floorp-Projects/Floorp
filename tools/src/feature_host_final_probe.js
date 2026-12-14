// SPDX-License-Identifier: MPL-2.0
// Run only in the final-package runner's fresh, owned chrome session.
/**
 * @param {import("./feature_host_final_probe.types.ts").ProbePlatform} platform
 * @param {string} origin
 * @param {typeof import("./feature_host_window_policy_gates.js").checkBuiltinGates} gate
 */
export async function runFinalProbe(platform, origin, gate) {
  const { Services, Components, ChromeUtils } = platform;
  /** @type {string[]} */
  const checks = [];
  /** @param {unknown} ok @param {string} label */
  function check(ok, label) {
    if (!ok) throw new Error(label);
    checks.push(label);
  }
  const base = "resource://noraneko/modules/";
  const root = base + "feature-host/";
  const prefs = Services.prefs;
  const modePref = "nora.startup.mode";
  const { NoranekoConstants } = ChromeUtils.importESModule(
    base + "NoranekoConstants.sys.mjs",
  );
  const identity = {
    version: Services.appinfo.version,
    appBuildID: Services.appinfo.appBuildID,
    platformBuildID: Services.appinfo.platformBuildID,
    floorpVersion: NoranekoConstants.version2,
    buildID2: NoranekoConstants.buildID2,
    startupMode: prefs.getStringPref(modePref, ""),
    httpLoaderAllowed: prefs.getBoolPref("nora.dev.allow_http_loader", false),
    sandboxLevel: prefs.getIntPref("security.sandbox.content.level"),
    channel: prefs.getDefaultBranch("").getStringPref(
      "app.update.channel",
      "default",
    ),
  };
  check(
    identity.startupMode === "production" && !identity.httpLoaderAllowed &&
      identity.sandboxLevel > 0 &&
      Components.utils.isESModuleLoaded(base + "BrowserGlue.sys.mjs"),
    "shipped startup without an HTTP loader",
  );
  check(
    /^https:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(origin),
    "local test listener",
  );
  const win = Services.wm.getMostRecentWindow("navigator:browser");
  /** @param {string} label @param {()=>unknown} predicate */
  async function wait(label, predicate) {
    const end = Date.now() + 12000;
    while (!predicate()) {
      if (Date.now() >= end) throw new Error(label);
      await new Promise((resolve) =>
        win.setTimeout(() => resolve(undefined), 40)
      );
    }
  }
  await wait(
    "browser ready",
    () => win.gBrowserInit?.delayedStartupFinished && win.gBrowser,
  );
  const {
    m0PayloadEvaluationsForTests,
    m0SignedPolicyBindingForTests,
  } = ChromeUtils.importESModule(root + "FeatureHost.sys.mjs");
  const { downloadTestDistributedPackage } = ChromeUtils.importESModule(
    root + "package/FeaturePackageDownloader.sys.mjs",
  );
  const { hostSchema, hostBuildId, runtimeBuildId } =
    m0SignedPolicyBindingForTests();
  /** @type {(import("./feature_host_final_probe.types.ts").GateCounts & {mode:string,acquisitionDenials:number})[]} */
  const modeResults = [];
  /** @param {string} mode @param {import("./feature_host_final_probe.types.ts").GateCounts} counters */
  async function verifyAcquisition(mode, counters) {
    let code;
    let read = false;
    check(prefs.getStringPref(modePref) === mode, "observed mode " + mode);
    // Distinct 32-byte fixture keys. A bad policy may itself return
    // invalid-policy. The build must reject before even reading the origin.
    try {
      await downloadTestDistributedPackage({
        get origin() {
          read = true;
          return origin;
        },
        distributionPublicKey: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE",
        policy: {
          hostSchema,
          hostBuildId,
          runtimeBuildId,
          featureId: "hub-panel-menu",
          minimumReleaseSequence: 1,
          allowedCapabilities: ["app-menu"],
          trustedKeys: [{
            keyId: "qa-package",
            publicKey: "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI",
          }],
        },
      });
    } catch (error) {
      code = error && typeof error === "object" && "code" in error
        ? error.code
        : null;
    }
    check(
      !read && code === "invalid-policy",
      "local distribution rejected before acquisition for " + mode,
    );
    check(
      counters.evaluations === 0 && counters.launches === 0 &&
        counters.publications === 0 &&
        m0PayloadEvaluationsForTests() === 0,
      "no payload or child for " + mode,
    );
    modeResults.push({ mode, ...counters, acquisitionDenials: 1 });
  }
  try {
    await gate({
      ...platform,
      production: true,
      checkAcquisition: verifyAcquisition,
      root,
      win,
      check,
      wait,
      m0PayloadEvaluationsForTests,
    });
  } finally {
    prefs.setStringPref(modePref, identity.startupMode);
  }
  const modes = modeResults.map((item) => item.mode);
  check(modes.join(",") === "production,dev,test", "all runtime modes checked");
  return {
    status: "passed",
    identity,
    checks,
    modes,
    modeResults,
    evaluations: m0PayloadEvaluationsForTests(),
    launches: modeResults[modeResults.length - 1].launches,
    publications: modeResults[modeResults.length - 1].publications,
    acquisitionDenials: modeResults.length,
  };
}
