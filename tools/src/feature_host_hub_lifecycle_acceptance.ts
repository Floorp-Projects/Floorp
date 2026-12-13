// SPDX-License-Identifier: MPL-2.0

// Linux test assembly with static settings mounted before launch.
// deno run -A tools/src/feature_host_hub_lifecycle_acceptance.ts
// Each suite runs in a fresh profile. No development server or test patches.
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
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

const suites = [
  { name: "M0HubLifecycle", cases: 18 },
  { name: "test/M1HubWindowAdmissionAcceptance", cases: 1 },
] as const;

export function hubLifecycleScript(index: number) {
  assert(Number.isInteger(index) && suites[index], "Unknown HUB suite");
  const { name, cases } = suites[index];
  return `
const { pid, profile, buildID2, nonce } = arguments[0];
const finish = arguments[arguments.length - 1];
const suite = ${JSON.stringify(name)};
const checks = [];
function check(condition, label) {
  if (!condition) throw new Error(label);
  checks.push(label);
}
(async () => {
  const { prefs, appinfo } = Services;
  const Ci = Components.interfaces;
  check(appinfo.processID === pid && Services.dirsvc.get("ProfD", Ci.nsIFile).path === profile,
    "owned profile and PID");
  check(prefs.getStringPref("nora.startup.mode", "") === "test" &&
    !prefs.getBoolPref("nora.dev.allow_http_loader"), "test startup without HTTP loader");
  const base = "resource://noraneko/modules/";
  const glue = base + "BrowserGlue.sys.mjs";
  check(Components.utils.isESModuleLoaded(glue) &&
    ChromeUtils.importESModule(base + "NoranekoConstants.sys.mjs").NoranekoConstants.buildID2 === buildID2,
    "current Core preloaded");
  const { featureRecovery } = ChromeUtils.importESModule(glue);
  const snapshot = featureRecovery.snapshot();
  check(!featureRecovery.blocked && snapshot.length === 6 &&
    snapshot.every(row => row.status === "disabled"), "unblocked Core with no automatic hosts");
  const win = Services.wm.getMostRecentWindow("navigator:browser");
  await (win.delayedStartupPromise ?? win.gBrowserInit.delayedStartupPromise);
  await win.SessionStore.promiseInitialized;
  await win.SessionStore.promiseAllWindowsRestored;
  const root = base + "feature-host/";
  const { isEligibleFeatureWindow, getFeatureWindowIdentity } =
    ChromeUtils.importESModule(root + "WindowIdentity.sys.mjs");
  check(win.gBrowserInit.delayedStartupFinished && isEligibleFeatureWindow(win),
    "normal browser window ready");
  const about = Components.classes["@mozilla.org/network/protocol/about;1?what=hub"]
    .getService(Ci.nsIAboutModule);
  check(about.getChromeURI(Services.io.newURI("about:hub")).spec ===
    "chrome://noraneko-settings/content/index.html", "about:hub uses packaged settings");
  check(ChromeUtils.importESModule(root + "FeatureHost.sys.mjs").FEATURE_HOST_TEST_BUILD,
    "test host available");
  const { HubPageDiscoveryService: discovery } =
    ChromeUtils.importESModule(root + "HubPageDiscovery.sys.mjs");
  check(discovery.usesConfiguredDiscoveryForTests(), "Core configured HUB discovery");
  const registry = discovery.sharedRegistryForTests();
  const windowId = getFeatureWindowIdentity(win);
  function idle() {
    const d = registry.diagnosticsForTests;
    return registry.captureW0([windowId]).length === 0 && d.clients === 0 &&
      d.pendingAcknowledgements === 0 && d.pendingTimers === 0 && d.claims === 0 &&
      d.leases === 0 && d.stagedEntries === 0 && d.publishedEntries === 0;
  }
  check(idle(), "empty initial HUB registry and W0");
  const { runAllTests } = ChromeUtils.importESModule(root + suite + ".test.mjs");
  check(typeof runAllTests === "function", "colocated suite entry");
  // Keep the existing browser runner's 120 s per-suite budget. runTests
  // sets done even on failure, so require a successful return as well.
  const scope = Components.utils.getGlobalForObject(runAllTests);
  const start = Date.now();
  let timer;
  try {
    const expiry = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("suite deadline: " +
        (scope.__NORA_TEST_PROGRESS__?.testName ?? suite))), 120000);
    });
    check(await Promise.race([runAllTests(), expiry]) !== false, "runAllTests succeeded");
  } finally {
    clearTimeout(timer);
  }
  const progress = scope.__NORA_TEST_PROGRESS__;
  check(progress?.moduleName === suite.split("/").at(-1) + ".test.mts" &&
    progress.status === "done" && progress.index === progress.total &&
    progress.total === ${cases}, "all expected harness cases completed");
  check(!win.closed && idle(), "primary window survived and registry returned to baseline");
  return { suite, checks, nonce, cases: progress.total, elapsedMs: Date.now() - start,
    runtime: appinfo.version };
})().then(finish, error => finish({ suite, nonce, checks, error: String(error).slice(0, 4096) }));
`;
}

async function run() {
  assertProcessRecoveryPlatform(Deno.build.os);
  assertEquals(Deno.args, [], "runs both fixed HUB suites without arguments");
  const nonce = crypto.randomUUID();
  const dir = join(PROJECT_ROOT, "_dist", "feature-hub-lifecycle-" + nonce);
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
    const failures: string[] = [];
    for (const [i, { name, cases }] of suites.entries()) {
      const profile = join(dir, "profile-" + (i + 1));
      const evidence: Record<string, unknown> = {
        suite: name,
        environment: Deno.build.target,
        buildID2,
      };
      trace.scenarios.push(evidence);
      try {
        await writePrivateProfile(profile, port, server);
        // The real startup must supply its mode. Retain security defaults.
        const userFile = join(profile, "user.js");
        const prefs = (await Deno.readTextFile(userFile)).split("\n")
          .filter((line) =>
            !line.startsWith('user_pref("security.') &&
            !line.startsWith('user_pref("nora.startup.mode"')
          );
        await Deno.writeTextFile(userFile, prefs.join("\n"));
        const launch = await launchFeatureBrowser(
          trace,
          profile,
          port,
          i + 1,
          dir,
          trace.runtimeExpectedBuildId,
        );
        try {
          const pid = launch.root.pid;
          evidence.pid = pid;
          await launch.client.send("WebDriver:SetTimeouts", { script: 150000 });
          const { value } = await launch.client.sendWithTimeout(
            "WebDriver:ExecuteAsyncScript",
            {
              script: hubLifecycleScript(i),
              args: [{ pid, profile, buildID2, nonce }],
            },
            155000,
          );
          assertEquals(value.nonce, nonce);
          assertEquals(value.suite, name);
          Object.assign(evidence, value);
          assert(!value.error, value.error);
          assertEquals(value.cases, cases);
          assert(value.checks.length);
          for (const id of value.checks) {
            trace.assertions.push({ id, detail: name, passed: true });
          }
        } finally {
          await killBrowser(launch);
        }
        console.log("PASS", name, cases);
      } catch (error) {
        evidence.error = String(error);
        failures.push(name + ": " + error);
        trace.assertions.push({
          id: name,
          detail: String(error),
          passed: false,
        });
      }
      await recordTrace(path, trace);
    }
    if (failures.length) throw new Error(failures.join("\n"));
  } catch (error) {
    trace.failure = String(error);
    throw error;
  } finally {
    await recordTrace(path, trace);
  }
}

if (import.meta.main) await run();
