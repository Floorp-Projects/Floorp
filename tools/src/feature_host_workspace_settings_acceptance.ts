// SPDX-License-Identifier: MPL-2.0

// Run in an owned Linux dev profile. Both React pages use the real NRSettings
// actor. Marionette must switch between content and chrome for each check.
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { devHttpOrigin } from "../../libs/shared/dev-ports/defines.ts";
import { settleWithin } from "./async_utils.ts";
import { PROJECT_ROOT } from "./defines.ts";
import { run, stop } from "./dev_server.ts";
import { launchFeatureBrowser } from "./feature_host_qa_environment.ts";
import {
  assertProcessRecoveryPlatform,
  buildTrace,
  killBrowser,
  recordTrace,
  reservePort,
  writePrivateProfile,
} from "./hotfix_process_recovery.ts";
import { resolveAutoDevPortOffset } from "./port_offset.ts";

const page = devHttpOrigin("settings", "/#/features/workspaces");
const config = "floorp.workspaces.v4.config";
const enabled = "floorp.workspaces.enabled";
const initial = {
  showWorkspaceNameOnToolbar: false,
  closePopupAfterClick: true,
  manageOnBms: false,
  exitOnLastTabClose: false,
};

function handle(result: unknown): string {
  if (typeof result === "string" && result) return result;
  if (result && typeof result === "object") {
    if ("handle" in result && typeof result.handle === "string") {
      return result.handle;
    }
    if ("value" in result && typeof result.value === "string") {
      return result.value;
    }
  }
  throw new Error("missing owned window handle");
}

assertProcessRecoveryPlatform(Deno.build.os);
const nonce = crypto.randomUUID();
const dir = join(
  PROJECT_ROOT,
  "_dist",
  "feature-host-workspace-settings-" + nonce,
);
const path = join(dir, "trace.json");
const profile = join(dir, "profile");
const port = reservePort();
let server = reservePort();
while (server === port) server = reservePort();
const trace = await buildTrace(nonce, port, server);
const buildID2 =
  (await Deno.readTextFile(join(PROJECT_ROOT, "_dist", "buildid2"))).trim();
await Deno.mkdir(dir, { mode: 0o700 });
console.log(path);
let stage = "initialization";

function check(ok: unknown, label: string) {
  stage = label;
  assert(ok, label);
  trace.assertions.push({
    id: label,
    detail: "Workspaces settings",
    passed: true,
  });
}

async function until(label: string, condition: () => Promise<boolean>) {
  stage = label;
  const deadline = performance.now() + 20_000;
  while (!await condition()) {
    if (performance.now() >= deadline) throw new Error("timeout " + label);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  check(true, label);
}

try {
  assertEquals(
    await resolveAutoDevPortOffset(),
    0,
    "default Vite ports must be free",
  );
  await run(console.log);
  await writePrivateProfile(profile, port, server);
  const prefs = {
    "nora.dev.allow_http_loader": true,
    "security.chrome_baseline_csp.enabled": false,
    "browser.startup.homepage": "about:blank",
    "browser.startup.page": 0,
    "browser.warnOnQuit": false,
    "browser.tabs.warnOnClose": false,
    "noraneko.features.enabled": JSON.stringify({ common: [], static: [] }),
    [config]: JSON.stringify(initial),
    [enabled]: true,
  };
  await Deno.writeTextFile(
    join(profile, "user.js"),
    Object.entries(prefs).map(
      ([key, value]) =>
        "user_pref(" + JSON.stringify(key) + ", " + JSON.stringify(value) +
        ");\n",
    ).join(""),
    { append: true },
  );
  stage = "owned launch";
  const launch = await launchFeatureBrowser(
    trace,
    profile,
    port,
    1,
    dir,
    trace.runtimeExpectedBuildId,
  );
  try {
    const { client } = launch;
    trace.scenarios.push({
      boot: "two-windows",
      pid: launch.root.pid,
      buildID2,
      environment: Deno.build.target,
      mode: "dev",
    });
    const chrome = async (script: string, args: unknown[] = []) => {
      await client.setContext("chrome");
      return await client.executeScript(script, args);
    };
    const ui = async (script: string, args: unknown[] = []) => {
      await client.setContext("content");
      return await client.executeScript(
        `
        if (window.location.href !== arguments[0]) return false;
        const byId = id => document.getElementById(id);
        const fields = byId("show-name")?.closest("fieldset");
        const alert = document.querySelector('#settings-content [role="alert"]');
        const idle = fields && !fields.disabled && fields.getAttribute("aria-busy") === "false";
        ${script}`,
        [page, ...args],
      );
    };
    const initialForm =
      `return !!idle && !alert && byId("enable-workspaces").checked &&
      !byId("show-name").checked && byId("close-popup").checked &&
      !byId("manage-bms").checked && !byId("exit-on-last-tab-close").checked;`;
    const read = async () =>
      await chrome(
        `
      return {config: Services.prefs.getStringPref(arguments[0]),
        enabled: Services.prefs.getBoolPref(arguments[1])};`,
        [config, enabled],
      ) as { config: string; enabled: boolean };
    await until("dev assembly loaded in the owned profile", () =>
      chrome(
        `
      const prefs = Services.prefs;
      return Services.appinfo.processID === arguments[0] &&
        Services.dirsvc.get("ProfD", Components.interfaces.nsIFile).path === arguments[1] &&
        prefs.getStringPref("nora.startup.mode","") === "dev" &&
        prefs.getStringPref("nora.startup.loader","") === "loaded" &&
        !prefs.getStringPref("nora.startup.error","") &&
        Components.utils.isESModuleLoaded("resource://noraneko/modules/BrowserGlue.sys.mjs") &&
        ChromeUtils.importESModule("resource://noraneko/modules/NoranekoConstants.sys.mjs").NoranekoConstants.buildID2 === arguments[2];`,
        [launch.root.pid, profile, buildID2],
      ));
    await client.setContext("content");
    const first = handle(await client.send("WebDriver:GetWindowHandle"));
    await client.navigate(page);
    await until("first settings form loaded", () => ui(initialForm));
    await chrome(`
      Services.wm.getMostRecentWindow("navigator:browser").OpenBrowserWindow();
      return true;`);
    await until("second native window initialized", () =>
      chrome(`
      const wins = Array.from(Services.wm.getEnumerator("navigator:browser"));
      return wins.length===2 && wins.every(w => w.gBrowserInit?.delayedStartupFinished);
    `));
    await client.setContext("content");
    const result = await client.send("WebDriver:GetWindowHandles", {});
    const handles = result?.value ?? result;
    assert(
      Array.isArray(handles) && handles.length === 2 && handles.includes(first),
    );
    const second = handle(handles.find((h) => h !== first));
    check(first !== second, "distinct settings handles");
    await client.send("WebDriver:SwitchToWindow", {
      handle: second,
      focus: true,
    });
    await client.navigate(page);
    await until("second settings form loaded", () => ui(initialForm));
    check(
      await chrome(
        `
      const {PrivateBrowsingUtils} = ChromeUtils.importESModule("resource://gre/modules/PrivateBrowsingUtils.sys.mjs");
      const windows = Array.from(Services.wm.getEnumerator("navigator:browser"));
      return windows.length === 2 && windows.every(win => !PrivateBrowsingUtils.isWindowPrivate(win) &&
        win.gBrowser.selectedBrowser.currentURI.spec === arguments[0] && !win.workspacesFuncs);`,
        [page],
      ),
      "two ordinary settings windows without legacy Workspaces",
    );
    check(
      await ui('byId("show-name").click(); return true;'),
      "peer toggled toolbar label",
    );
    await until(
      "peer label saved via Gecko",
      async () =>
        JSON.parse((await read()).config).showWorkspaceNameOnToolbar === true,
    );
    await until(
      "peer label save settled",
      () => ui('return !!idle && !alert && byId("show-name").checked;'),
    );
    check(
      await ui('byId("enable-workspaces").click(); return true;'),
      "peer disabled Workspaces",
    );
    await until(
      "peer disable saved via Gecko",
      async () => !(await read()).enabled,
    );
    await until(
      "peer disable save settled",
      () =>
        ui('return !!idle && !alert && !byId("enable-workspaces").checked;'),
    );
    // Future fields may be introduced by another writer at any time.
    const marker = { version: 7, label: nonce };
    await chrome(
      `
      const state = JSON.parse(Services.prefs.getStringPref(arguments[0]));
      state.future = arguments[1];
      Services.prefs.setStringPref(arguments[0],JSON.stringify(state));`,
      [config, marker],
    );
    await client.setContext("content");
    // Deliberately avoid a focus refresh. Verify the actual stale values in
    // the same page task as the edit, without replacing the page RPC or DOM.
    await client.send("WebDriver:SwitchToWindow", {
      handle: first,
      focus: false,
    });
    check(
      await ui(`
      if (!idle || alert || byId("show-name").checked || !byId("enable-workspaces").checked ||
        !byId("close-popup").checked) return false;
      byId("close-popup").click();
      return true;`),
      "stale window edited only popup behavior",
    );
    await until(
      "stale edit saved",
      async () =>
        JSON.parse((await read()).config).closePopupAfterClick === false,
    );
    await until(
      "stale edit settled",
      () => ui('return !!idle && !alert && !byId("close-popup").checked;'),
    );
    const saved = await read();
    const merged = JSON.parse(saved.config);
    check(
      merged.showWorkspaceNameOnToolbar === true,
      "peer label survived stale save",
    );
    check(!saved.enabled, "peer disable survived stale save");
    check(
      merged.future?.version === marker.version &&
        merged.future?.label === nonce,
      "unknown settings survived stale save",
    );
    check(
      merged.manageOnBms === false && merged.exitOnLastTabClose === false &&
        merged.closePopupAfterClick === false,
      "unrelated fields and intended edit preserved",
    );
    await client.setContext("content");
    await client.send("WebDriver:Refresh");
    await until("merged values visible on real reload", () =>
      ui(`
      return !!idle && !alert && byId("show-name").checked &&
        !byId("enable-workspaces").checked && !byId("close-popup").checked;`));
    // An incompatible known field arriving while the form is mounted
    // must block writes. A reload must not replace it with defaults either.
    const incompatible = JSON.stringify(
      { ...merged, exitOnLastTabClose: "future" },
      null,
      2,
    );
    await chrome("Services.prefs.setStringPref(arguments[0],arguments[1]);", [
      config,
      incompatible,
    ]);
    check(
      await ui('byId("manage-bms").click(); return true;'),
      "edited after incompatible peer update",
    );
    await until(
      "page reports blocked write",
      () => ui('return !!idle && !!alert && byId("manage-bms").checked;'),
    );
    check(
      (await read()).config === incompatible,
      "failed save preserved exact incompatible bytes",
    );
    await client.setContext("content");
    await client.send("WebDriver:Refresh");
    await until(
      "incompatible settings require recovery on reload",
      () => ui("return !!alert && !!fields?.disabled;"),
    );
    const after = await read();
    check(
      after.config === incompatible && !after.enabled,
      "reload did not repair or enable settings",
    );
    stage = "orderly shutdown";
    await chrome(
      "Services.tm.dispatchToMainThread(() => Services.startup.quit(Components.interfaces.nsIAppStartup.eAttemptQuit));return true;",
    );
    client.abort();
    assert(
      await settleWithin(launch.child.status, 30_000),
      "orderly quit deadline",
    );
    check((await launch.child.status).success, "orderly shutdown");
  } finally {
    await killBrowser(launch);
  }
  console.log("Passed", trace.assertions.length, "checks");
} catch (error) {
  trace.failure = stage;
  throw error;
} finally {
  await recordTrace(path, trace);
  await stop();
}
