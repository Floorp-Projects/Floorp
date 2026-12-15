// SPDX-License-Identifier: MPL-2.0

// Owned Linux profiles only. Require the real legacy chrome loader, either
// from the dev servers or from the explicitly built local test bundle.
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { settleWithin } from "./async_utils.ts";
import { PROJECT_ROOT } from "./defines.ts";
import { run, stop } from "./dev_server.ts";
import { resolveAutoDevPortOffset } from "./port_offset.ts";
import {
  assertProcessRecoveryPlatform,
  buildTrace,
  killBrowser,
  recordTrace,
  reservePort,
  writePrivateProfile,
} from "./hotfix_process_recovery.ts";
import { launchFeatureBrowser } from "./feature_host_qa_environment.ts";

// Include only for suites which explicitly exercise the loader's full
// default selection. Do not record console entries or preference values.
export const defaultModuleChecks = String.raw`
  function checkCatalog(label) {
    if (!params.defaultModules) return;
    const all=prefs.getStringPref("noraneko.features.all");
    const {common,static:statics}=JSON.parse(all);
    check(prefs.prefIsLocked("noraneko.features.all") &&
      !prefs.prefHasUserValue("noraneko.features.enabled") &&
      prefs.getStringPref("noraneko.features.enabled")===all &&
      Array.isArray(common) && Array.isArray(statics) &&
      new Set(common).size===common.length && new Set(statics).size===statics.length &&
      ["workspaces","split-view","ui-custom","tab-strip-wheel-guard","hub-panel-menu","panel-sidebar","modal-parent"]
        .every(name=>common.includes("./"+name+"/index.ts")) &&
      ["overrides","prefs","downloadbar"].every(name=>statics.includes("./"+name+"/index.ts")),
      label+" uses the unfiltered catalog ("+common.length+" common, "+statics.length+" static)");
    check(!Services.console.getMessageArray().some(row=>typeof row.message==="string" &&
      /\[noraneko\] Failed to (load|prepare|init) module /.test(row.message)),
      label+" reports no legacy module initialization failure");
  }
`;

const preamble = `
const { boot, nonce, profile, pid, buildID2, params, bundled } = arguments[0];
const finish = arguments[arguments.length - 1];
const checks = [];
const check = (ok, label) => {
  if (!ok) throw new Error(label);
  checks.push(label);
};
const until = async (predicate, label) => {
  const deadline = Date.now() + 20000;
  while (!await predicate()) {
    if (Date.now() >= deadline) throw new Error("timeout " + label);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
};
(async () => {
  const base = "resource://noraneko/modules/";
  const prefs = Services.prefs;
  const { PrivateBrowsingUtils } = ChromeUtils.importESModule("resource://gre/modules/PrivateBrowsingUtils.sys.mjs");
  const windows = () => Array.from(Services.wm.getEnumerator("navigator:browser"));
  const ready = w => !w.closed && w.gBrowserInit?.delayedStartupFinished && w.gBrowser;
  const bundledReady = w => ready(w) &&
    w.performance.getEntriesByName("floorp-test-bundled-chrome-ready", "mark").length === 1;
  check(Services.appinfo.processID === pid &&
    Services.dirsvc.get("ProfD", Components.interfaces.nsIFile).path === profile, "owned profile and PID");
  await until(() => {
    check(!prefs.getStringPref("nora.startup.error", ""), "legacy loader has no startup error");
    return prefs.getStringPref("nora.startup.mode", "") === (bundled ? "test" : "dev") &&
      prefs.getStringPref("nora.startup.loader", "") === (bundled ? "bundled" : "loaded");
  }, "legacy chrome startup");
  if (bundled) {
    check(!prefs.getBoolPref("nora.dev.allow_http_loader", true) &&
      prefs.getIntPref("security.sandbox.content.level", 0) > 0,
      "packaged chrome with HTTP loader disabled and content sandbox enabled");
  }
  check(Components.utils.isESModuleLoaded(base + "BrowserGlue.sys.mjs") &&
    ChromeUtils.importESModule(base + "NoranekoConstants.sys.mjs").NoranekoConstants.buildID2 === buildID2,
    "current packaged Core was preloaded");
  const first = windows()[0];
  await until(() => ready(first) && first.SessionStore, "first window");
  if (bundled) {
    await until(() => bundledReady(first), "bundled chrome in this document");
    check(bundledReady(first), "fresh window-local completion");
  }
  const ss = first.SessionStore;
  await ss.promiseInitialized;
  await ss.promiseAllWindowsRestored;
`;

export function nativeQAArguments(input: readonly string[]) {
  const args = input.filter((arg) => arg !== "--bundled-test");
  const count = input.length - args.length;
  if (count > 1) throw new Error("Repeated --bundled-test");
  return { args, assembly: count === 1 ? "bundled-test" as const : undefined };
}

export async function runNativeQA(
  name: string,
  script: string,
  cases: (nonce: string) => {
    boot: string;
    prefs: Record<string, string | boolean | number>;
    params?: Record<string, unknown>;
    restartPrevious?: boolean;
    crashAfter?: string;
    afterCrash?: (profile: string) => Promise<void>;
    runInRestoredWindow?: string;
    copySessionFromFirst?: boolean;
    copySessionFromPrevious?: boolean;
    seedProfile?: (profile: string) => Promise<void>;
    verifyLog?: (output: string) => string;
  }[],
  assembly?: "bundled-test",
) {
  const bundled = assembly === "bundled-test";
  assertProcessRecoveryPlatform(Deno.build.os);
  const nonce = crypto.randomUUID();
  const dir = join(PROJECT_ROOT, "_dist", name + "-" + nonce);
  const path = join(dir, "trace.json");
  const port = reservePort();
  let server = reservePort();
  while (server === port) server = reservePort();
  await Deno.mkdir(dir, { mode: 0o700 });
  const trace = await buildTrace(nonce, port, server);
  const buildID2 =
    (await Deno.readTextFile(join(PROJECT_ROOT, "_dist", "buildid2"))).trim();
  console.log(path);
  try {
    if (!bundled) {
      assertEquals(
        await resolveAutoDevPortOffset(),
        0,
        "default Vite ports must be free",
      );
      await run(console.log);
    }
    let previous: {
      profile: string;
      prefs: Record<string, string | boolean | number>;
    } | undefined;
    const plan = cases(nonce);
    for (const [index, test] of plan.entries()) {
      const { boot, params } = test;
      if (test.afterCrash) {
        assert(test.crashAfter, "fixture requires a confirmed crash");
      }
      if (test.crashAfter !== undefined) {
        assert(
          test.crashAfter &&
            test.prefs["browser.sessionstore.resume_from_crash"] === true &&
            plan[index + 1]?.restartPrevious,
          "crash requires a checkpoint and recovery of the same profile",
        );
      }
      if (bundled) {
        assert(
          !Object.keys(test.prefs).some((key) =>
            key.startsWith("nora.startup.") ||
            key.startsWith("security.") || key === "nora.dev.allow_http_loader"
          ),
          "bundled test uses the assembly's loader and security defaults",
        );
      }
      if (test.seedProfile) {
        assert(
          !test.restartPrevious && !test.copySessionFromFirst &&
            !test.copySessionFromPrevious,
        );
      }
      let profile: string;
      if (test.restartPrevious) {
        assert(
          previous && !test.copySessionFromFirst &&
            !test.copySessionFromPrevious,
        );
        assertEquals(test.prefs, previous.prefs);
        profile = previous.profile;
        assertEquals(await Deno.realPath(profile), profile);
      } else {
        profile = join(dir, "profile-" + index);
        await writePrivateProfile(profile, port, server, assembly);
        await test.seedProfile?.(profile);
      }
      if (test.copySessionFromFirst || test.copySessionFromPrevious) {
        assert(
          index > 0 &&
            !(test.copySessionFromFirst && test.copySessionFromPrevious),
        );
        // A restart reuses its predecessor's profile. Launch numbers no
        // longer identify the session that actually completed shutdown.
        const source = test.copySessionFromPrevious
          ? previous?.profile
          : join(dir, "profile-0");
        assert(source && source !== profile);
        for (const file of ["sessionstore.jsonlz4", "prefs.js"]) {
          const from = join(source, file);
          assertEquals(await Deno.realPath(from), from);
          assert((await Deno.stat(from)).size > 0);
          await Deno.copyFile(from, join(profile, file));
        }
      }
      const prefs = {
        ...(bundled ? {} : {
          "nora.dev.allow_http_loader": true,
          "security.chrome_baseline_csp.enabled": false,
        }),
        "browser.startup.homepage": "about:blank",
        "browser.startup.page": 3,
        "browser.sessionstore.newTabOnRestore": false,
        "browser.warnOnQuit": false,
        "browser.tabs.warnOnClose": false,
        ...test.prefs,
      };
      if (!test.restartPrevious) {
        await Deno.writeTextFile(
          join(profile, "user.js"),
          Object.entries(prefs).map(
            ([key, value]) =>
              "user_pref(" + JSON.stringify(key) + ", " +
              JSON.stringify(value) +
              ");\n",
          ).join(""),
          { append: true },
        );
      }
      console.log("Boot", boot);
      const launch = await launchFeatureBrowser(
        trace,
        profile,
        port,
        index + 1,
        dir,
        trace.runtimeExpectedBuildId,
      );
      const pid = launch.root.pid;
      let terminated = false;
      try {
        await launch.client.send("WebDriver:SetTimeouts", { script: 70000 });
        const args = [{ boot, nonce, profile, pid, buildID2, params, bundled }];
        // Closing the chrome window hosting an async Marionette command
        // unloads the command's document. Pick the surviving window by
        // its test marker, never by OS focus or handle order.
        if (test.runInRestoredWindow) {
          const marker = test.runInRestoredWindow;
          const { value: count } = await launch.client.sendWithTimeout(
            "WebDriver:ExecuteAsyncScript",
            {
              script: preamble + `
                return windows().filter(w=>ss.getCustomWindowValue(w,nonce)===arguments[1]).length;
              })().then(finish, error=>finish(String(error)));`,
              args: [...args, marker],
            },
            75000,
          );
          assertEquals(count, 1, "unique restored test window");
          const result = await launch.client.send(
            "WebDriver:GetWindowHandles",
            {},
          );
          const handles = result?.value ?? result;
          assert(Array.isArray(handles));
          let found = false;
          for (const handle of handles) {
            await launch.client.send("WebDriver:SwitchToWindow", {
              handle,
              focus: false,
            });
            if (
              await launch.client.executeScript(
                "return window.SessionStore?.getCustomWindowValue(window, arguments[0]) === arguments[1];",
                [nonce, marker],
              )
            ) {
              found = true;
              break;
            }
          }
          assert(found, "Marionette is in the surviving window");
        }
        const { value } = await launch.client.sendWithTimeout(
          "WebDriver:ExecuteAsyncScript",
          {
            script: preamble + script + `
            return {checks, runtime: Services.appinfo.version};
          })().then(finish, error => finish({checks, error: String(error)}));`,
            args,
          },
          75000,
        );
        const scenario = {
          boot,
          pid,
          restartedPrevious: !!test.restartPrevious,
          buildID2,
          environment: Deno.build.target,
          mode: bundled ? "test" : "dev",
          loader: bundled ? "bundled" : "vite",
          ...value,
        };
        trace.scenarios.push(scenario);
        assert(!value.error, boot + " " + value.error);
        assert(value.checks.length > 2);
        for (const id of value.checks) {
          trace.assertions.push({ id, detail: boot, passed: true });
        }
        if (test.crashAfter) {
          assertEquals(
            value.crashCheckpoint,
            test.crashAfter,
            "explicit crash checkpoint",
          );
          const killed = await killBrowser(launch);
          terminated = true;
          scenario.exit = killed.exit;
          scenario.portClosed = killed.portClosed;
          assertEquals(killed.exit.signal, "SIGKILL");
          assert(killed.portClosed);
          if (test.afterCrash) {
            assertEquals(await Deno.realPath(profile), profile);
            await test.afterCrash(profile);
          }
        } else {
          await launch.client.executeScript(
            "Services.tm.dispatchToMainThread(() => Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit)); return true;",
          );
          launch.client.abort();
          assert(
            await settleWithin(launch.child.status, 30000),
            "orderly quit deadline",
          );
          assert((await launch.child.status).success, "orderly quit failed");
        }
        previous = { profile, prefs: test.prefs };
      } finally {
        if (!terminated) await killBrowser(launch);
      }
      if (test.verifyLog) {
        const logs = await Promise.all(
          ["stdout", "stderr"].map((channel) =>
            Deno.readTextFile(join(dir, `browser-${index + 1}.${channel}.log`))
          ),
        );
        const id = test.verifyLog(logs.join("\n"));
        trace.assertions.push({ id, detail: boot, passed: true });
      }
      trace.assertions.push({
        id: test.crashAfter
          ? "forced exit after " + test.crashAfter
          : "orderly shutdown",
        detail: boot,
        passed: true,
      });
      await recordTrace(path, trace);
    }
    console.log("Passed", trace.assertions.length, "checks");
  } catch (error) {
    trace.failure = String(error);
    throw error;
  } finally {
    await recordTrace(path, trace);
    if (!bundled) await stop();
  }
}
