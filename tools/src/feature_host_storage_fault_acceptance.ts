// SPDX-License-Identifier: MPL-2.0

// UV-15/20. Linux test build, deno run -A tools/src/feature_host_storage_fault_acceptance.ts
// Default: obstruct IOUtils' temporary file with a non-empty directory.
// Optional --enospc: run unprivileged with /dev/fuse, mke2fs and fuse2fs
// (e2fsprogs 1.47). Only two private 4 MiB journal images may be filled.
// Optional --full-device: only the two QA journal temp files point at
// Linux /dev/full. This exercises ENOSPC on write without filling a disk.
// It does not test directory exhaustion or partially written sectors.
import { assert, assertEquals } from "@std/assert";
import { encodeHex } from "@std/encoding/hex";
import { join } from "@std/path";
import en from "../../i18n/en-US/browser-chrome.json" with { type: "json" };
import ja from "../../i18n/ja-JP/browser-chrome.json" with { type: "json" };
import { settleWithin } from "./async_utils.ts";
import { PROJECT_ROOT } from "./defines.ts";
import {
  checkFullDevice,
  mountJournal,
  storageMode,
} from "./feature_host_enospc.ts";
import {
  assertProcessRecoveryPlatform,
  buildTrace,
  killBrowser,
  recordTrace,
  reservePort,
  writePrivateProfile,
} from "./hotfix_process_recovery.ts";
import { launchFeatureBrowser } from "./feature_host_qa_environment.ts";

const observe = `
const { boot, nonce, pid, profile, buildID2, labels } = arguments[0];
const finish = arguments[arguments.length - 1];
const checks = [];
function check(ok, label) {
  if (!ok) throw new Error(label);
  checks.push(label);
}
async function until(test, label) {
  const deadline = Date.now() + 12000;
  while (!test()) {
    if (Date.now() >= deadline) throw new Error("timeout " + label);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}
async function refusal(promise) {
  try { await promise; return null; } catch (error) { return error.message; }
}
(async () => {
  const prefs = Services.prefs;
  check(Services.appinfo.processID === pid &&
    Services.dirsvc.get("ProfD", Components.interfaces.nsIFile).path === profile, "owned profile and PID");
  check(prefs.getStringPref("nora.startup.mode") === "test" &&
    !prefs.getBoolPref("nora.dev.allow_http_loader") &&
    prefs.getBoolPref("nora.dev.findbar_placement_feature") &&
    prefs.getBoolPref("nora.dev.back_button_visibility_feature"), "test gates");
  const base = "resource://noraneko/modules/";
  const glue = base + "BrowserGlue.sys.mjs";
  check(Components.utils.isESModuleLoaded(glue) &&
    ChromeUtils.importESModule(base+"NoranekoConstants.sys.mjs").NoranekoConstants.buildID2 === buildID2,
    "current packaged Core preloaded");
  const { featureRecovery: core } = ChromeUtils.importESModule(glue);
  const find = "findbar-placement", back = "back-button-visibility";
  const status = id => core.snapshot().find(row => row.id === id)?.status;
  const ids = [find, back];
  const win = Services.wm.getMostRecentWindow("navigator:browser");
  const menu = "floorp-feature-recovery";
  const byId = id => win.document.getElementById(id);
  await until(() => win.gBrowserInit?.delayedStartupFinished && byId(menu) &&
    ids.every(id => status(id) && status(id) !== "starting"), "Core recovery menu and startup results");
  const blocked = boot === "blocked";
  const failed = boot === "unwritable" || boot === "corrupt";
  const expected = blocked ? "stopped" : failed ? "failed" : "active";
  check(core.blocked === blocked && ids.every(id => status(id) === expected), "automatic startup " + expected);
  const hostURI = base + "feature-host/FeatureHost.sys.mjs";
  if (blocked) check(!Components.utils.isESModuleLoaded(hostURI), "Core skip does not load any host");

  const g = win.gBrowser, ss = win.SessionStore;
  await ss.promiseInitialized;
  await ss.promiseAllWindowsRestored;
  if (boot === "prepare") {
    const a = g.selectedTab;
    const principal = Services.scriptSecurityManager.getSystemPrincipal();
    const uri = "about:robots#uv15-" + nonce;
    a.linkedBrowser.loadURI(Services.io.newURI(uri + "-a"), {triggeringPrincipal:principal});
    const b = g.addTab(uri + "-b", {triggeringPrincipal:principal});
    g.selectedTab = b;
    await until(() => a.linkedBrowser.currentURI.spec === uri + "-a" &&
      b.linkedBrowser.currentURI.spec === uri + "-b", "synthetic tabs loaded");
    ss.setCustomTabValue(a, nonce, "a");
    ss.setCustomTabValue(b, nonce, "b");
    const { TabStateFlusher } = ChromeUtils.importESModule(
      "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs");
    await TabStateFlusher.flushWindow(win);
  }
  const tabs = ["a", "b"].map(tag => Array.from(g.tabs).find(t => ss.getCustomTabValue(t, nonce) === tag));
  check(tabs.every(t => t && !t.hidden) && g.selectedTab === tabs[1], "both tabs and post-edit selection available");
  if (!blocked) {
    const { M0FeatureHost, m0PayloadEvaluationsForTests: count } = ChromeUtils.importESModule(hostURI);
    if (failed) {
      check(count() === 0, "no initial evaluation from failed recovery");
      const failure = await refusal(M0FeatureHost.openFindbarPlacement());
      check(boot === "unwritable" ? failure === "storage_failed" : Boolean(failure), "explicit reopen also fails");
      check(await refusal(core.disable(back)) === "Feature not active" && count() === 0,
        "no successful disable or evaluation from unavailable host");
    } else {
      const host = await M0FeatureHost.openFindbarPlacement();
      const { observeFindbarPlacement } = ChromeUtils.importESModule(base+"feature-host/FindbarPlacement.sys.mjs");
      const { observeBackButtonVisibility } = ChromeUtils.importESModule(base+"feature-host/BackButtonVisibility.sys.mjs");
      const values = [];
      let visibility;
      const release = observeFindbarPlacement(win, value => values.push(value));
      const releaseBack = observeBackButtonVisibility(win, value => visibility = value);
      try {
        await until(() => values.at(-1) === "top" && visibility === "user-setting", "both policies registered");
        const state = host.diagnostics;
        check(count() === 2 && state.selectedVersion === "v1", "both enabled from original selection");
        if (boot === "write" || boot === "repaired") {
          const tx = "uv15-" + boot;
          const history = () => core.localHistory().find(item => item.id === find)?.results;
          const report = () => core.diagnostics().features.find(item => item.id === find);
          const prior = history();
          const latest = prior?.at(-1);
          const initial = report();
          check(initial?.status === "active" && initial.version === "v1" &&
            initial.phase === "succeeded" && initial.reason === null &&
            latest?.operation === "startup_recovery" && latest.version === "v1" && latest.status === "succeeded",
            "Findbar starts with a confirmed v1 recovery and no prior storage fault");
          const update = await host.update(tx, state.stateRevision, "v2");
          if (boot === "write") {
            check(update.status === "storage_failed" && host.queryOutcome(tx) === "outcome_unknown_or_expired" &&
              JSON.stringify(host.diagnostics) === JSON.stringify(state), "update not acknowledged or recorded");
            // The report can explain volatile quarantine without inventing a
            // completed transaction or presenting the last success as current.
            function checkStorageFault(label) {
              const fault = report();
              check(JSON.stringify(history()) === JSON.stringify(prior),
                label + " leaves the confirmed Findbar history unchanged");
              check(fault?.status === "quarantined" && fault.version === "v1" &&
                fault.phase === "storage_failed" && fault.reason === "storage" &&
                Object.keys(fault).sort().join() === "id,phase,reason,status,version",
                label + " reports the storage failure without journal or request details");
            }
            checkStorageFault("unconfirmed update");
            check(await refusal(host.update("uv15-retry", state.stateRevision, "v2")) === "quarantined" &&
              count() === 2 && !values.includes("browser-default"), "no candidate evaluation, publication or repeated update");
            checkStorageFault("refused retry");
            check(await refusal(core.disable(back)) === "Feature disable not confirmed",
              "Core exposes failure to persist disable");
            const row = core.diagnostics().features.find(item => item.id === back);
            check(row.reason === "disable_unconfirmed" && row.status === "quarantined" && visibility === null,
              "live authority revoked and next startup unconfirmed");
          } else {
            check(update.status === "succeeded" && values.at(-1) === "browser-default" && count() === 3,
              "writable control updates once");
            const restored = report();
            const committed = history();
            const final = committed?.at(-1);
            check(restored?.status === "active" && restored.version === "v2" &&
              restored.phase === "succeeded" && restored.reason === null &&
              final?.operation === "update" && final.version === "v2" && final.status === "succeeded" &&
              JSON.stringify(committed.slice(0, -1)) === JSON.stringify(prior),
              "repair permits exactly one confirmed v2 update with no stale storage fault");
            await core.disable(back);
            check(status(back) === "disabled" && visibility === null, "writable control disables");
          }
        }
      } finally { release(); releaseBack(); }
    }
  }
  const popup = byId(menu).querySelector("menupopup");
  popup.dispatchEvent(new win.Event("popupshowing", {bubbles:true}));
  const strings = labels[Services.locale.appLocaleAsBCP47.startsWith("ja") ? "ja" : "en"];
  for (const id of ids) {
    const item = byId(menu + "-" + id);
    const shown = status(id);
    check(item.getAttribute("label") === id + " — " + strings[shown] &&
      (item.getAttribute("disabled") === "true") === (shown !== "active"), "Core menu " + id + " " + shown);
  }
  const toggle = byId(menu + "-startup");
  check(toggle && !toggle.disabled, "independent next-start control reachable");
  if (boot === "write" || blocked) {
    toggle.doCommand();
    check(core.blockedOnStartup === !blocked && core.blocked === blocked, "next-start switch persisted independently");
  }
  g.selectedTab = tabs[0];
  check(g.selectedTab === tabs[0] && !tabs[0].hidden, "tab switching available");
  g.selectedTab = tabs[1];
  return { checks, nonce, boot, runtime: Services.appinfo.version, states: ids.map(status) };
})().then(finish, error => finish({ checks, error: String(error) }));
`;

async function run() {
  assertProcessRecoveryPlatform(Deno.build.os);
  const mode = storageMode(Deno.args);
  const enospc = mode === "volume";
  const fullDevice = mode === "device";
  if (fullDevice) await checkFullDevice();
  const nonce = crypto.randomUUID();
  const dir = join(PROJECT_ROOT, "_dist", "feature-storage-fault-" + nonce);
  const profile = join(dir, "profile");
  const path = join(dir, "trace.json");
  const port = reservePort();
  let server = reservePort();
  while (server === port) server = reservePort();
  await Deno.mkdir(dir, { mode: 0o700 });
  await writePrivateProfile(profile, port, server);
  const userJS = join(profile, "user.js");
  const prefs = (await Deno.readTextFile(userJS)).split("\n").filter((line) =>
    !line.startsWith('user_pref("security.') &&
    !line.startsWith('user_pref("nora.startup.mode"')
  );
  await Deno.writeTextFile(
    userJS,
    prefs.join("\n") + `
user_pref("nora.dev.findbar_placement_feature",true);
user_pref("nora.dev.back_button_visibility_feature",true);
user_pref("browser.startup.page",3);
user_pref("browser.sessionstore.newTabOnRestore",false);
user_pref("browser.warnOnQuit",false);
user_pref("browser.tabs.warnOnClose",false);
`,
  );
  const trace = await buildTrace(nonce, port, server);
  const buildID2 =
    (await Deno.readTextFile(join(PROJECT_ROOT, "_dist", "buildid2"))).trim();
  const journals = ["findbar-placement", "back-button-visibility"].map((id) => {
    const root = join(profile, "floorp-feature-" + id);
    const file = join(root, "state.json");
    const temp = file + ".tmp";
    return {
      id,
      root,
      file,
      temp,
      marker: join(temp, nonce),
      saved: join(dir, id + "-original.json"),
    };
  });
  const expected = new Map<string, Uint8Array>();
  const packages = new Map<string, string>();
  console.log(path);
  try {
    assert(buildID2);
    await using cleanup = new AsyncDisposableStack();
    const volumes = new Map<string, Awaited<ReturnType<typeof mountJournal>>>();
    if (enospc) {
      for (const { id } of journals) {
        volumes.set(id, await mountJournal(cleanup, nonce, id));
      }
    }
    for (
      const [index, boot] of [
        "write",
        "blocked",
        "unwritable",
        "corrupt",
        "repaired",
      ].entries()
    ) {
      // Only move files created by this run. Keep all original and corrupt
      // journal bytes as evidence. The application performs no repair here.
      if (boot === "corrupt" || boot === "repaired") {
        for (const { id, file, temp, saved } of journals) {
          const volume = volumes.get(id);
          if (volume && boot === "corrupt") await volume.release();
          assertEquals(await Deno.realPath(file), file);
          assertEquals(await Deno.readFile(file), expected.get(id));
          const backup = boot === "corrupt"
            ? saved
            : join(dir, id + "-corrupt.json");
          if (volume) {
            // Preserve evidence outside the disposable mount. Rename locally
            // because the journal and the trace are on different devices.
            await Deno.writeFile(backup, await Deno.readFile(file), {
              createNew: true,
              mode: 0o600,
            });
            assertEquals(await Deno.readFile(backup), expected.get(id));
            await Deno.rename(file, file + "." + boot);
          } else {
            if (boot === "corrupt") {
              if (fullDevice) {
                assertEquals(await Deno.readLink(temp), "/dev/full");
              } else assertEquals(await Deno.realPath(temp), temp);
              await Deno.rename(temp, join(dir, id + "-obstruction"));
            }
            await Deno.rename(file, backup);
          }
          if (boot === "corrupt") {
            const current = JSON.parse(await Deno.readTextFile(saved));
            const raw = id === "findbar-placement"
              ? '{"schemaVersion":'
              : JSON.stringify({ ...current, selectedDigest: "0".repeat(64) });
            await Deno.writeTextFile(file, raw, {
              createNew: true,
              mode: 0o600,
            });
            expected.set(id, new TextEncoder().encode(raw));
          } else {
            assertEquals(await Deno.realPath(saved), saved);
            const original = await Deno.readFile(saved);
            await Deno.writeFile(file, original, {
              createNew: true,
              mode: 0o600,
            });
            assertEquals(await Deno.readFile(file), original);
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
      try {
        await launch.client.send("WebDriver:SetTimeouts", { script: 45000 });
        const exercise = async (step: string) => {
          const pid = launch.root.pid;
          const { value } = await launch.client.sendWithTimeout(
            "WebDriver:ExecuteAsyncScript",
            {
              script: observe,
              args: [{
                boot: step,
                pid,
                profile,
                nonce,
                buildID2,
                labels: { en: en.featureRecovery, ja: ja.featureRecovery },
              }],
            },
            50000,
          );
          trace.scenarios.push({
            step,
            pid,
            buildID2,
            environment: Deno.build.target,
            ...value,
          });
          assert(!value.error, step + " " + value.error);
          assertEquals(value.nonce, nonce);
          assertEquals(value.boot, step);
          assert(value.checks.length);
          for (const id of value.checks) {
            trace.assertions.push({ id, detail: step, passed: true });
          }
        };
        if (boot === "write") {
          await exercise("prepare");
          for (const { id, root, file, temp, marker } of journals) {
            assertEquals(await Deno.realPath(file), file);
            const bytes = await Deno.readFile(file);
            expected.set(id, bytes);
            const state = JSON.parse(new TextDecoder().decode(bytes));
            assertEquals(state.featureId, id);
            assertEquals(state.selectedVersion, "v1");
            assertEquals(state.desiredEnabled, true);
            assert(/^[a-f0-9]{64}$/.test(state.selectedDigest));
            packages.set(
              join(root, "packages", state.selectedDigest + ".js"),
              state.selectedDigest,
            );
            const volume = volumes.get(id);
            if (volume) {
              // Reach the journal commit, not an earlier package cache miss.
              if (id === "findbar-placement") {
                const { FINDBAR_PLACEMENT_DEFINITION } = await import(
                  "../../browser-features/packages/findbar-placement/catalog.ts"
                );
                const { source, digest } =
                  FINDBAR_PLACEMENT_DEFINITION.fixtures.v2;
                const cached = join(root, "packages", digest + ".js");
                assertEquals(
                  await Deno.realPath(join(root, "packages")),
                  join(root, "packages"),
                );
                await Deno.writeTextFile(cached, source, {
                  createNew: true,
                  mode: 0o600,
                });
                packages.set(cached, digest);
              }
              trace.scenarios.push({
                step: "enospc",
                id,
                ...await volume.fill(),
              });
              await volume.full();
              continue;
            }
            if (fullDevice) {
              // The only link is created exclusively beneath this run's
              // private profile. Never replace an existing temporary file.
              assertEquals(await Deno.realPath(root), root);
              await Deno.symlink("/dev/full", temp);
              assertEquals(await Deno.readLink(temp), "/dev/full");
              trace.scenarios.push({ step: "full-device", id });
              continue;
            }
            await Deno.mkdir(temp, { mode: 0o700 });
            await Deno.writeTextFile(marker, nonce, {
              createNew: true,
              mode: 0o600,
            });
          }
        }
        await exercise(boot);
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
        await killBrowser(launch);
      }
      for (const { id, file, marker } of journals) {
        assertEquals(await Deno.realPath(file), file);
        const bytes = await Deno.readFile(file);
        if (boot !== "repaired") {
          assertEquals(bytes, expected.get(id), "journal preserved");
          if (boot !== "corrupt") {
            const volume = volumes.get(id);
            if (volume) await volume.full();
            else if (fullDevice) {
              assertEquals(await Deno.readLink(file + ".tmp"), "/dev/full");
              await checkFullDevice();
            } else assertEquals(await Deno.readTextFile(marker), nonce);
          }
        } else {
          const state = JSON.parse(new TextDecoder().decode(bytes));
          assertEquals(state.lastOutcome.status, "succeeded");
          assertEquals(state.desiredEnabled, id === "findbar-placement");
          assertEquals(
            state.selectedVersion,
            id === "findbar-placement" ? "v2" : "v1",
          );
          if (enospc) {
            await Deno.writeFile(join(dir, id + "-repaired.json"), bytes, {
              createNew: true,
              mode: 0o600,
            });
          }
        }
      }
      for (const [file, hash] of packages) {
        assertEquals(await Deno.realPath(file), file);
        assertEquals(
          encodeHex(
            await crypto.subtle.digest("SHA-256", await Deno.readFile(file)),
          ),
          hash,
        );
      }
      trace.assertions.push({
        id: "journal and original package bytes after orderly exit",
        detail: boot,
        passed: true,
      });
      await recordTrace(path, trace);
    }
  } catch (error) {
    trace.failure = String(error);
    throw error;
  } finally {
    await recordTrace(path, trace);
  }
  console.log("Passed", trace.assertions.length, "checks");
}

if (import.meta.main) await run();
