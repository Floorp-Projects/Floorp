#!/usr/bin/env -S deno run -A
// SPDX-License-Identifier: MPL-2.0
//
// qa-drive.ts — Floorp QA harness CLI.
//
// Drives packaged or staged Floorp builds for QA:
//   - launch/stop browser instances on disposable profiles
//   - os-server HTTP API calls (loopback automation API built into Floorp)
//   - Marionette chrome/content eval + screenshots (dev/test builds)
//
// Usage:
//   deno run -A .agents/qa/tools/qa-drive.ts <command> [options]
//
// Commands:
//   launch   --binary <path> --profile <dir> [--os-port N] [--marionette-port N]
//            [--token T] [--pref name=value]... [--system-access] [--no-marionette] [--no-os-server]
//   stop     --profile <dir>
//   status   [--os-port N] [--marionette-port N] [--token T|--profile <dir>]
//   os       <METHOD> <path> [--data <json>] [--os-port N] [--token T|--profile <dir>]
//   os-token --profile <dir> [--os-port N]
//   eval     <js> [--marionette-port N] [--context chrome|content] [--async] [--timeout ms]
//   shot     [--out <path>] [--marionette-port N]
//   wait     [--os-port N] [--timeout <sec>] [--token T|--profile <dir>]
//
// Platform: macOS / Linux only. Process identity checks use /bin/ps and stop
// uses SIGTERM, so launch/stop refuse to run on Windows.
//
// All output is JSON on stdout so calling agents can parse it reliably.
// Errors go to stderr and produce a non-zero exit code.

import { MarionetteClient } from "../../../tools/src/browser_connector.ts";
import { matchesDevIdentity } from "../../../tools/src/dev_process_selection.ts";
import { listDevProcesses } from "../../../tools/src/dev_processes.ts";
import type { DevProcessIdentity, DevProcessInfo } from "../../../tools/src/dev_process_types.ts";
import { PROFILE_TOKEN_PREF } from "../../../libs/shared/os-server-token/defines.ts";
import { mergeLaunchPreferences } from "./qa-drive-launch-preferences.ts";

type JsonValue = Record<string, unknown> | string | number | boolean | null;

function out(value: JsonValue): void {
  // Always JSON-encode, including strings, so callers can parse stdout reliably
  // (a bare string like "true" would otherwise be misread as another type).
  console.log(JSON.stringify(value));
}

function fail(message: string, detail?: unknown): never {
  console.error(`[qa-drive] ERROR: ${message}`);
  if (detail !== undefined) {
    console.error(
      typeof detail === "string" ? detail : JSON.stringify(detail, null, 2),
    );
  }
  Deno.exit(1);
}

// -- arg parsing ---------------------------------------------------------------

// Switches that never take a value. Without this list, `eval --async 'script'`
// would swallow the script as the value of --async.
const BOOLEAN_OPTS = new Set(["async", "system-access", "no-marionette", "no-os-server"]);

function parseArgs(argv: string[]): {
  cmd: string | undefined;
  positional: string[];
  opts: Record<string, string | boolean>;
  multi: Record<string, string[]>;
} {
  const positional: string[] = [];
  const opts: Record<string, string | boolean> = {};
  const multi: Record<string, string[]> = {};
  let cmd: string | undefined;
  let i = 0;
  if (argv.length > 0 && !argv[0].startsWith("--")) {
    cmd = argv[0];
    i = 1;
  }
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      if (BOOLEAN_OPTS.has(key)) {
        opts[key] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        if (key === "pref") {
          (multi.pref ??= []).push(next);
        } else {
          opts[key] = next;
        }
        i++;
      } else {
        opts[key] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { cmd, positional, opts, multi };
}

function numOpt(opts: Record<string, string | boolean>, key: string, dflt: number): number {
  const v = opts[key];
  if (v === undefined) return dflt;
  const n = parseInt(String(v), 10);
  if (Number.isNaN(n)) fail(`--${key} must be a number, got: ${v}`);
  return n;
}

function strOpt(opts: Record<string, string | boolean>, key: string): string | undefined {
  const v = opts[key];
  return v === undefined || v === true ? undefined : String(v);
}

// -- os-server helpers ----------------------------------------------------------

function extractToken(prefsText: string): string | undefined {
  const match = Array.from(prefsText.matchAll(/^\s*user_pref\("floorp\.os\.server\.token",\s*("(?:[^"\\]|\\.)*")\);/gm)).at(-1);
  if (!match) return undefined;
  return JSON.parse(match[1]);
}

async function readProfileTokens(profileDir: string): Promise<{ tokens: string[]; osPort?: number }> {
  // Startup metadata and user.js can be newer than prefs.js on a reused
  // profile. prefs.js can also carry a token rotated after startup.
  const tokens = new Set<string>();
  let osPort: number | undefined;
  try {
    const meta = JSON.parse(await Deno.readTextFile(`${profileDir}/qa-instance.json`));
    if (typeof meta.token === "string" && meta.token) tokens.add(meta.token);
    if (Number.isInteger(meta.osPort) && meta.osPort >= 1 && meta.osPort <= 65535) {
      osPort = meta.osPort;
    }
  } catch {
    // no instance metadata
  }
  for (const name of ["user.js", "prefs.js"]) {
    try {
      const text = await Deno.readTextFile(`${profileDir}/${name}`);
      const token = extractToken(text);
      if (token) tokens.add(token);
    } catch {
      // try next file
    }
  }
  return { tokens: [...tokens], osPort };
}

async function resolveOsTokens(opts: Record<string, string | boolean>, required = false): Promise<string[]> {
  if (opts.token === true) fail("--token requires a value");
  const explicit = strOpt(opts, "token");
  if (explicit) return [explicit];
  const profile = strOpt(opts, "profile");
  if (profile) {
    const { tokens } = await readProfileTokens(profile);
    if (tokens.length > 0) return tokens;
    if (required) fail(`os-server token not found in ${profile}`);
  }
  if (required) fail("os: provide --token or --profile (to read token from the profile)");
  return [];
}

async function osCall(
  port: number,
  tokens: string[],
  method: string,
  path: string,
  data?: unknown,
  timeoutMs = 30_000,
): Promise<{ status: number; body: unknown }> {
  if (!path.startsWith("/")) fail("os-server paths must start with /");
  const url = `http://127.0.0.1:${port}${path}`;
  const requestBody = data === undefined ? undefined : JSON.stringify(data);
  const signal = AbortSignal.timeout(timeoutMs);
  const request = (token: string) => fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: requestBody,
    redirect: "error",
    signal,
  });
  let res = await request(tokens[0] ?? "");
  for (const token of tokens.slice(1)) {
    // os-server rejects credentials before calling a route. Only retry 401
    // so a request that reached the route is not sent a second time.
    if (res.status !== 401) break;
    await res.body?.cancel();
    res = await request(token);
  }
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // leave as text
  }
  return { status: res.status, body };
}

// NOTE: never probe the os-server with bare TCP connect/close — each probe is an
// incomplete HTTP request on the server side and produces socket errors / stuck
// handlers on some versions. Readiness is checked with real HTTP GETs instead.
//
// When a token is supplied, readiness means HTTP 200. With no token a 401
// is accepted as unauthenticated liveness evidence only.
async function waitForOsServer(
  port: number,
  tokens: string[],
  timeoutSec: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    try {
      const res = await osCall(port, tokens, "GET", "/tabs/list", undefined, 4000);
      if (res.status === 200) return true;
      if (tokens.length === 0 && res.status === 401) return true;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 700));
  }
  return false;
}

async function waitForTcp(port: number, timeoutSec: number): Promise<boolean> {
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    try {
      const conn = await Deno.connect({ hostname: "127.0.0.1", port });
      conn.close();
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  return false;
}

async function waitForMarionette(
  profile: string,
  port: number,
  startedAt: number,
  timeoutMs = 15000,
): Promise<boolean> {
  const portFile = `${profile}/MarionetteActivePort`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const info = await Deno.stat(portFile);
      // Gecko publishes the bound port in the profile after listening.
      if ((info.mtime?.getTime() ?? 0) >= startedAt &&
        (await Deno.readTextFile(portFile)).trim() === String(port)) {
        return true;
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

function requireAvailablePort(port: number, service: string): void {
  if (port < 1 || port > 65535) fail(`${service} port must be between 1 and 65535`);
  try {
    Deno.listen({ hostname: "127.0.0.1", port }).close();
  } catch (error) {
    fail(`${service} cannot bind to port ${port}: ${(error as Error).message}`);
  }
}

// -- launch ---------------------------------------------------------------------

function typedPrefValue(raw: string): string {
  if (raw === "true" || raw === "false") return raw;
  if (/^-?\d+$/.test(raw)) return raw;
  return JSON.stringify(raw);
}

async function writePrivate(path: string, content: string | Uint8Array): Promise<void> {
  const temp = await Deno.makeTempFile({ dir: path.slice(0, path.lastIndexOf("/")), prefix: ".qa-" });
  try {
    await Deno.writeFile(temp, typeof content === "string" ? new TextEncoder().encode(content) : content);
    await Deno.rename(temp, path);
  } catch (error) {
    await Deno.remove(temp).catch(() => {});
    throw error;
  }
}

async function lockProfile(profile: string): Promise<Deno.FsFile> {
  const info = await Deno.lstat(profile);
  if (!info.isDirectory || info.uid !== Deno.uid() || info.mode === null || (info.mode & 0o077) !== 0) {
    fail(`use a private profile directory owned by the current user (mode 0700): ${profile}`);
  }
  const lock = await Deno.open(`${profile}/.qa-drive.lock`, { create: true, write: true, mode: 0o600 });
  try {
    await lock.lock(true);
    return lock;
  } catch (error) {
    lock.close();
    throw error;
  }
}

type InstanceRecord = Partial<DevProcessIdentity> & {
  binary?: string;
  osEnabled?: boolean;
  osPort?: number;
  marionettePort?: number | null;
  launchedAt?: string;
};

async function readInstance(profile: string): Promise<InstanceRecord> {
  const path = `${profile}/qa-instance.json`;
  const info = await Deno.lstat(path);
  if (!info.isFile || info.uid !== Deno.uid() || info.mode === null || (info.mode & 0o077) !== 0) {
    fail(`refusing to trust QA instance metadata that is not a private file: ${path}`);
  }
  const meta = JSON.parse(await Deno.readTextFile(path));
  if (meta.profile !== undefined && meta.profile !== profile) {
    fail(`QA instance metadata does not match ${profile}`);
  }
  return meta;
}

// Prefs that qa-drive owns. Overriding them through --pref would make the
// browser read a different value than the one recorded in qa-instance.json,
// so later os/stop/status calls would target the wrong token or port.
const RESERVED_PREFS: Record<string, string> = {
  "floorp.os.enabled": "--no-os-server",
  "floorp.mcp.enabled": "(disabled by launch)",
  "floorp.os.server.token": "--token",
  "floorp.os.server.port": "--os-port",
  [PROFILE_TOKEN_PREF]: "(always enabled by launch)",
  "marionette.enabled": "--no-marionette",
  "marionette.port": "--marionette-port",
};

function requirePosix(command: string): void {
  if (Deno.build.os === "windows") {
    fail(`qa-drive ${command} supports macOS and Linux only (process checks use /bin/ps and SIGTERM)`);
  }
}

function defaultBinary(): string {
  if (Deno.build.os === "darwin") return "/Applications/Floorp.app/Contents/MacOS/floorp";
  fail("--binary is required on this platform (the default path exists only on macOS)");
}

function isFloorpForProfile(process: DevProcessInfo, profile: string, binary: string): boolean {
  if (process.argv) {
    return process.argv[0] === binary && process.argv[1] === "--no-remote" &&
      process.argv[2] === "-profile" && process.argv[3] === profile;
  }
  const prefix = `${binary} --no-remote -profile ${profile}`;
  if (!process.commandLine.startsWith(prefix)) return false;
  const suffix = process.commandLine.slice(prefix.length);
  return suffix === "" || suffix === " --marionette" ||
    suffix === " --marionette --remote-allow-system-access";
}

async function cmdLaunch(opts: Record<string, string | boolean>, multi: Record<string, string[]>): Promise<void> {
  for (const p of multi.pref ?? []) {
    const name = p.slice(0, Math.max(p.indexOf("="), 0));
    if (Object.hasOwn(RESERVED_PREFS, name)) {
      fail(`--pref ${name} is managed by qa-drive; use ${RESERVED_PREFS[name]} instead`);
    }
  }
  requirePosix("launch");
  const binary = await Deno.realPath(strOpt(opts, "binary") ?? defaultBinary());
  const profilePath = strOpt(opts, "profile") ?? fail("--profile is required");
  await Deno.mkdir(profilePath, { recursive: true, mode: 0o700 });
  // Normalize symlinks (macOS /tmp -> /private/tmp) so the process command line
  // matches the path used for later stop/status operations.
  const profile = await Deno.realPath(profilePath);
  const osPort = numOpt(opts, "os-port", 58262);
  const marionettePort = numOpt(opts, "marionette-port", 28292);
  const token = strOpt(opts, "token") ?? crypto.randomUUID();
  const useOsServer = opts["no-os-server"] !== true;
  const useMarionette = opts["no-marionette"] !== true;
  const systemAccess = opts["system-access"] === true;

  const prefLines: string[] = [
    `user_pref("floorp.os.enabled", ${useOsServer});`,
    `user_pref("floorp.mcp.enabled", false);`,
    `user_pref(${JSON.stringify(PROFILE_TOKEN_PREF)}, true);`,
    `user_pref("floorp.os.server.port", ${osPort});`,
    `user_pref("floorp.os.server.token", ${JSON.stringify(token)});`,
    `user_pref("browser.shell.checkDefaultBrowser", false);`,
    `user_pref("browser.sessionstore.resume_from_crash", false);`,
    `user_pref("datareporting.policy.dataSubmissionEnabled", false);`,
    `user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);`,
    `user_pref("marionette.enabled", ${useMarionette});`,
  ];
  if (useMarionette) {
    prefLines.push(`user_pref("marionette.port", ${marionettePort});`);
  }
  for (const p of multi.pref ?? []) {
    const eq = p.indexOf("=");
    if (eq < 1) fail(`--pref must be name=value, got: ${p}`);
    prefLines.push(`user_pref(${JSON.stringify(p.slice(0, eq))}, ${typedPrefValue(p.slice(eq + 1))});`);
  }
  // Refuse to relaunch over a live instance: Gecko's profile lock would reject
  // the second browser, and overwriting qa-instance.json here would orphan the
  // real owner's PID so stop could no longer find it.
  using _profileLock = await lockProfile(profile);
  try {
    const existing = await readInstance(profile);
    if (typeof existing.pid === "number") {
      const live = await findProcess(existing.pid);
      if (live && (typeof existing.startTime !== "string" || live.startTime === existing.startTime)) {
        fail(
          `profile ${profile} is already owned by a running QA instance (pid ${existing.pid}) — stop it first`,
        );
      }
    }
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) {
      // no previous instance
    } else {
      throw e;
    }
  }

  if (useOsServer && useMarionette && osPort === marionettePort) {
    fail("os-server and Marionette must use different ports");
  }
  if (useOsServer) requireAvailablePort(osPort, "os-server");
  if (useMarionette) requireAvailablePort(marionettePort, "Marionette");

  const args = [
    "--no-remote",
    "-profile",
    profile,
  ];
  if (useMarionette) {
    args.push("--marionette");
    if (systemAccess) args.push("--remote-allow-system-access");
  }

  const env: Record<string, string> = {
    MOZ_CRASHREPORTER_DISABLE: "1",
  };
  if (systemAccess) env.MOZ_REMOTE_ALLOW_SYSTEM_ACCESS = "1";

  const command = new Deno.Command(binary, {
    args,
    env,
    stdout: "null",
    stderr: "null",
    stdin: "null",
  });
  const userJs = `${profile}/user.js`;
  const previousPrefs = await Deno.readFile(userJs).catch((error) => {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  });
  const restorePrefs = () => previousPrefs === undefined
    ? Deno.remove(userJs)
    : writePrivate(userJs, previousPrefs);
  await writePrivate(userJs, mergeLaunchPreferences(previousPrefs, prefLines));
  let child: Deno.ChildProcess;
  const startedAt = Date.now();
  try {
    child = command.spawn();
  } catch (error) {
    await restorePrefs();
    throw error;
  }
  // Detach: unref so this CLI can exit while the browser keeps running.
  child.unref();
  let childExited = false;
  const exited = child.status.then(() => {
    childExited = true;
    return false;
  });

  // Record instance identity before waiting so stop can target this exact
  // process instead of matching command-line substrings.
  const metaPath = `${profile}/qa-instance.json`;
  let identity: DevProcessIdentity;
  try {
    const live = await findProcess(child.pid);
    if (childExited || !live) throw new Error(`browser exited during launch (pid ${child.pid})`);
    if (!live.startTime || !isFloorpForProfile(live, profile, binary)) {
      throw new Error(`could not establish browser identity (pid ${child.pid})`);
    }
    identity = { pid: live.pid, startTime: live.startTime, commandLine: live.commandLine };
    await writePrivate(metaPath, JSON.stringify({
      ...identity,
      profile,
      osEnabled: useOsServer,
      osPort,
      marionettePort: useMarionette ? marionettePort : null,
      token,
      binary,
      launchedAt: new Date(startedAt).toISOString(),
    }, null, 2) + "\n");
  } catch (error) {
    const cleanupErrors = [];
    try {
      if (!childExited) {
        child.kill("SIGTERM");
        await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2000))]);
        if (!childExited) {
          child.kill("SIGKILL");
          await exited;
        }
      }
    } catch (killError) {
      if (!childExited && !(killError instanceof Deno.errors.NotFound) &&
        !(killError instanceof TypeError && killError.message === "Child process has already terminated")) {
        cleanupErrors.push(killError);
      }
    }
    try {
      await restorePrefs();
    } catch (restoreError) {
      cleanupErrors.push(restoreError);
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError([error, ...cleanupErrors], "launch and cleanup failed");
    }
    throw error;
  }

  const osReady = useOsServer && await Promise.race([waitForOsServer(osPort, [token], 40), exited]);
  const result: Record<string, unknown> = {
    launched: true,
    pid: child.pid,
    profile,
    osPort,
    osServerReady: osReady,
    token,
  };
  if (useMarionette) {
    result.marionettePort = marionettePort;
    result.marionetteListening = await Promise.race([
      waitForMarionette(profile, marionettePort, startedAt),
      exited,
    ]);
  }
  if (!useOsServer && !useMarionette) {
    await Promise.race([new Promise((resolve) => setTimeout(resolve, 750)), exited]);
  }
  const live = await findProcess(child.pid);
  if (childExited || !live || !matchesDevIdentity(live, identity)) {
    await Deno.remove(metaPath);
    await restorePrefs();
    fail(`browser exited during launch (pid ${child.pid})`);
  }
  if (useOsServer && !osReady) {
    result.warning =
      "os-server did not answer an authenticated request within 40s — the port may be owned by another instance, or floorp.os.enabled is not active";
  }
  out(result as JsonValue);
}

// -- stop -----------------------------------------------------------------------
//
// Never use pkill -f with a profile substring: it matches this CLI's own
// --profile argument (since "-profile" is a substring of "--profile") and any
// browser whose profile path merely shares a prefix. Instead the launch
// command records the child PID in qa-instance.json and stop verifies the
// process identity before signaling it.

async function findProcess(pid: number): Promise<DevProcessInfo | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  return (await listDevProcesses(pid, undefined, undefined, { unicodeArguments: true }))[0];
}

async function cmdStatus(opts: Record<string, string | boolean>): Promise<void> {
  const profilePath = strOpt(opts, "profile");
  let profile: string | undefined;
  let instance: InstanceRecord | undefined;
  if (profilePath) {
    try {
      profile = await Deno.realPath(profilePath);
      instance = await readInstance(profile);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }

  let instanceAlive: boolean | undefined;
  if (typeof instance?.pid === "number" && instance.startTime && instance.commandLine) {
    const { pid, startTime, commandLine } = instance;
    const live = await findProcess(pid);
    instanceAlive = live !== undefined && matchesDevIdentity(live, { pid, startTime, commandLine });
  }

  const osEnabled = instance?.osEnabled !== false;
  const marionetteEnabled = instance?.marionettePort !== null;
  const osPort = numOpt(opts, "os-port", instance?.osPort ?? 58262);
  const marionettePort = numOpt(opts, "marionette-port", instance?.marionettePort ?? 28292);
  const osOpen = instanceAlive !== false && osEnabled &&
    await waitForOsServer(osPort, await resolveOsTokens(opts), 4);
  const marionetteOpen = instanceAlive !== false && marionetteEnabled &&
    (profile && instance?.launchedAt
      ? await waitForMarionette(profile, marionettePort, Date.parse(instance.launchedAt), 1000)
      : await waitForTcp(marionettePort, 1));

  out({ osPort, osOpen, osEnabled, marionettePort, marionetteOpen, marionetteEnabled, instanceAlive });
  const ready = osEnabled ? osOpen : marionetteEnabled ? marionetteOpen : instanceAlive;
  if (!ready) Deno.exit(2);
}

async function cmdStop(opts: Record<string, string | boolean>): Promise<void> {
  requirePosix("stop");
  const profilePath = strOpt(opts, "profile") ?? fail("--profile is required");
  const profile = await Deno.realPath(profilePath);
  using _profileLock = await lockProfile(profile);
  const metaPath = `${profile}/qa-instance.json`;
  let meta: InstanceRecord;
  try {
    meta = await readInstance(profile);
  } catch {
    fail(
      `no qa-instance.json in ${profile} — refusing to guess processes. ` +
        `Only instances launched by "qa-drive launch" can be stopped safely.`,
    );
  }
  const pid = meta.pid;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
    fail(`qa-instance.json in ${profile} has no valid pid`);
  }

  const process = await findProcess(pid);
  if (!process || (typeof meta.startTime === "string" && process.startTime !== meta.startTime)) {
    try {
      await Deno.remove(metaPath);
    } catch {
      // best effort
    }
    out({ stopped: false, alreadyExited: true, pid, profile });
    return;
  }
  if (typeof meta.binary !== "string" || !meta.startTime || !meta.commandLine ||
    !isFloorpForProfile(process, profile, meta.binary) ||
    !matchesDevIdentity(process, { pid, startTime: meta.startTime, commandLine: meta.commandLine })) {
    fail(
      `pid ${pid} does not look like the Floorp instance for ${profile} — refusing to signal it`,
    );
  }
  const identity = { pid, startTime: meta.startTime, commandLine: meta.commandLine };
  const isSameProcess = async () => {
    const live = await findProcess(pid);
    return live !== undefined && matchesDevIdentity(live, identity);
  };

  try {
    Deno.kill(pid, "SIGTERM");
  } catch (e) {
    fail(`failed to signal pid ${pid}: ${(e as Error).message}`);
  }
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (!await isSameProcess()) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  let killed = false;
  if (await isSameProcess()) {
    try {
      Deno.kill(pid, "SIGKILL");
      killed = true;
    } catch {
      // already gone
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  const gone = !await isSameProcess();
  if (gone) {
    try {
      await Deno.remove(metaPath);
    } catch {
      // best effort
    }
  }
  out({ stopped: gone, pid, sigkill: killed, profile });
}

// -- main -----------------------------------------------------------------------

const { cmd, positional, opts, multi } = parseArgs(Deno.args);

switch (cmd) {
  case "launch":
    await cmdLaunch(opts, multi);
    break;

  case "stop":
    await cmdStop(opts);
    break;

  case "status":
    await cmdStatus(opts);
    break;

  case "os": {
    const [method, path] = positional;
    if (!method || !path) fail("usage: os <METHOD> <path> [--data json] [--os-port N] [--token T|--profile dir]");
    const osPort = numOpt(opts, "os-port", 58262);
    const tokens = await resolveOsTokens(opts, true);
    if (opts.data === true) fail("--data requires a JSON value");
    let data: unknown;
    const rawData = strOpt(opts, "data");
    if (rawData !== undefined) {
      try {
        data = JSON.parse(rawData);
      } catch {
        fail(`--data is not valid JSON: ${rawData}`);
      }
    }
    const res = await osCall(osPort, tokens, method.toUpperCase(), path, data);
    out({ status: res.status, body: res.body } as JsonValue);
    if (res.status >= 400) Deno.exit(3);
    break;
  }

  case "os-token": {
    const profile = strOpt(opts, "profile") ?? fail("--profile is required");
    const { tokens, osPort } = await readProfileTokens(profile);
    if (tokens.length === 0) fail(`os-server token not found in ${profile}`);
    let token = tokens[0];
    if (tokens.length > 1) {
      const port = numOpt(opts, "os-port", osPort ?? 58262);
      for (const candidate of tokens) {
        try {
          const res = await osCall(port, [candidate], "GET", "/tabs/list", undefined, 1500);
          if (res.status === 200) token = candidate;
          if (res.status !== 401) break;
        } catch {
          break;
        }
      }
    }
    out({ token });
    break;
  }

  case "eval": {
    const script = positional.join(" ");
    if (!script) {
      fail(
        "usage: eval <js> [--marionette-port N] [--context chrome|content] [--async] [--timeout ms]\n" +
          "  sync mode wraps the input as `return (<js>)` — pass a single expression; use --async for statements",
      );
    }
    const marionettePort = numOpt(opts, "marionette-port", 28292);
    const context = strOpt(opts, "context") === "content" ? "content" : "chrome";
    const timeoutMs = numOpt(opts, "timeout", 30000);
    const client = await MarionetteClient.connect(marionettePort);
    try {
      await client.setContext(context);
      // The session's own script timeout defaults to ~30s in the browser;
      // without this, --timeout only extends the client-side socket deadline.
      await client.send("WebDriver:SetTimeouts", { script: timeoutMs });
      if (opts.async === true) {
        // WebDriver:ExecuteAsyncScript — the script body's last argument is a
        // finish callback. The script is wrapped so the user writes a body that
        // ends by calling resolve(value) or reject(error).
        const wrapped =
          `const resolve = arguments[arguments.length - 1];\n` +
          `const reject = (e) => resolve({__qaError: String((e && e.message) || e)});\n` +
          script;
        const result = await client.sendWithTimeout(
          "WebDriver:ExecuteAsyncScript",
          { script: wrapped, args: [], newSandbox: true },
          timeoutMs + 5000,
        );
        out((result?.value === undefined ? null : result?.value) as JsonValue);
      } else {
        // Bypass executeScript's fixed 30s client deadline so --timeout applies
        // to synchronous evaluations as well.
        const result = await client.sendWithTimeout(
          "WebDriver:ExecuteScript",
          { script: `return (${script})`, args: [] },
          timeoutMs + 5000,
        );
        out((result?.value === undefined ? null : result?.value) as JsonValue);
      }
    } finally {
      await client.close();
    }
    break;
  }

  case "shot": {
    const marionettePort = numOpt(opts, "marionette-port", 28292);
    const outPath = strOpt(opts, "out") ?? `qa-shot-${Date.now()}.png`;
    const client = await MarionetteClient.connect(marionettePort);
    try {
      await client.setContext("chrome");
      const bytes = await client.takeScreenshot({ full: true });
      await Deno.writeFile(outPath, bytes);
      out({ screenshot: outPath });
    } finally {
      await client.close();
    }
    break;
  }

  case "wait": {
    const timeoutSec = numOpt(opts, "timeout", 30);
    const osPort = numOpt(opts, "os-port", 58262);
    // Real HTTP readiness — a bare TCP probe can wedge the os-server on some
    // builds (see harness.md) and does not prove the API answers.
    const tokens = await resolveOsTokens(opts);
    const ready = await waitForOsServer(osPort, tokens, timeoutSec);
    out({ osPort, ready });
    if (!ready) Deno.exit(2);
    break;
  }

  default:
    fail(
      `unknown command: ${cmd ?? "(none)"}. Expected: launch|stop|status|os|os-token|eval|shot|wait`,
    );
}

// MarionetteClient leaves socket-read timers referenced even after close();
// exiting explicitly keeps successful eval/shot commands from stalling ~30s.
Deno.exit(0);
