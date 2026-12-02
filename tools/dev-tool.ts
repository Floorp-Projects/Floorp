#!/usr/bin/env -S deno run -A
// SPDX-License-Identifier: MPL-2.0

import * as path from "@std/path";
import { parseArgs } from "@std/cli/parse-args";
import { withBrowser } from "./src/browser_connector.ts";
import { withDevStateLock } from "./src/dev_state_lock.ts";
import {
  DEV_STARTUP_FINALIZE_MS,
  DEV_STARTUP_STATUS_FILE,
  DEV_STARTUP_TIMEOUT_MS,
  DevStartupFailure,
  DevStartupReadinessUnknown,
  devStartupReady,
  hasDevStartupReady,
  nativeDevLogTarget,
  pollDevStartup,
  probeDevMarionettePort,
  reportDevStartupFailure,
  verifyDevStartupReady,
} from "./src/dev_launch.ts";
import { BIN_PATH_EXE, PATHS, PLATFORM, PROJECT_ROOT } from "./src/defines.ts";
import {
  matchesDevIdentity,
  selectDevProcesses,
} from "./src/dev_process_selection.ts";
import {
  describeLaunchPorts,
  OS_SERVER_PRODUCTION_DEFAULT_PORT,
  parsePortOffsetSpec,
  resolveAutoDevPortOffset,
} from "./src/port_offset.ts";
import {
  DEV_PROCESSES_FILE,
  devProcessExitConfirmed,
  listDevProcesses,
  readDevProcesses,
  recordDevProcess,
  registerWindowsBrowserListenerIdentity,
  reportDevPortConflict,
  reportDevStartupPortConflict,
  terminateDevProcesses,
} from "./src/dev_processes.ts";
import { settleWithin } from "./src/async_utils.ts";
// Lazy imports for rebuild — avoids type-checking injector.ts at dev-tool level
async function loadBuildModules() {
  const Builder = await import("./src/builder.ts");
  const Injector = await import("./src/injector.ts");
  const Update = await import("./src/update.ts");
  return { Builder, Injector, Update };
}

const PID_FILE = path.join(PROJECT_ROOT, "_dist", "dev-server.pid");

const HELP = `
Usage: deno run -A tools/dev-tool.ts <command> [options]

Process management:
  start                     Start feles-build dev (background)
  start --port-offset <n|auto>
                            Start with every dev/test server port (and
                            Marionette and OS-Server) shifted by n ports.
                            n must be 0 or at least the non-overlap span and
                            must leave port ${OS_SERVER_PRODUCTION_DEFAULT_PORT} for installed Floorp.
                            "auto" skips ports with TCP listeners. Windows
                            may also exclude ports without a listener.
  stop                      Stop dev processes for this checkout
  stop --all                Stop dev processes across ALL checkouts (recovery)
  restart                   Restart dev processes
  rebuild                   Rebuild assets without restarting browser
  smoke [options]           Run smoke test suite
  os-verify [args...]       Run OS API verification wrapper

Browser commands:
  status                    Check browser connection
  screenshot [options]      Take a screenshot
  eval <script>             Evaluate JavaScript in browser
  console [options]         Get browser console messages
  navigate <url>            Navigate to a URL
  dom <selector>            Inspect DOM elements
  title                     Get page title

Options:
  --context, -c <ctx>       Context: "chrome" or "content" (default: chrome)
  --selector, -s <sel>      Screenshot: capture a specific element
  --output, -o <path>       Screenshot: output file path (default: _dist/screenshot.png)
  --limit, -l <n>           Console: max messages (default: 50)
  --filter, -f <pattern>    Console: filter by text pattern
  --level <level>           Console: filter by level (error/warn/info/debug/all, default: all)
  --mode <all|unit|runtime> Smoke: choose smoke subset (default: all)
  --base-url <url>          OS API verify: server base URL
  --timeout <sec>           OS API verify: health wait timeout seconds
  --interval <sec>          OS API verify: health poll interval seconds
  --skip-start              OS API verify: do not start Floorp process
  --help, -h                Show this help
`.trim();

const args = parseArgs(Deno.args, {
  string: [
    "context",
    "selector",
    "output",
    "limit",
    "filter",
    "level",
    "mode",
    "base-url",
    "timeout",
    "interval",
    "port-offset",
  ],
  alias: {
    c: "context",
    s: "selector",
    o: "output",
    h: "help",
    l: "limit",
    f: "filter",
  },
  boolean: ["help", "skip-start", "all"],
  default: { context: "chrome" },
});

/** Read the literal `--port-offset` value from argv so a bare flag or a
 * negative value is rejected before spawning (parseArgs collapses both to ""). */
function rawPortOffsetArgument(argv: string[]): string | undefined {
  const idx = argv.indexOf("--port-offset");
  if (idx < 0) return undefined;
  const value = argv[idx + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error("--port-offset requires a value: <n|auto>");
  }
  return value;
}

const command = args._[0] as string | undefined;

if (!command || args.help) {
  console.log(HELP);
  Deno.exit(0);
}

// Validate --context
const VALID_CONTEXTS = ["chrome", "content"] as const;
if (!VALID_CONTEXTS.includes(args.context as (typeof VALID_CONTEXTS)[number])) {
  console.error(
    `Invalid --context "${args.context}". Allowed: chrome, content`,
  );
  Deno.exit(1);
}
const context = args.context as "chrome" | "content";

async function main() {
  switch (command) {
    case "start":
      await withDevStateLock(cmdStart);
      break;
    case "stop":
      await withDevStateLock(() => cmdStop(args.all));
      break;
    case "restart":
      await withDevStateLock(async () => {
        await cmdStop();
        await cmdStart();
      });
      break;
    case "rebuild":
      await withDevStateLock(cmdRebuild);
      break;
    case "smoke":
      await cmdSmoke();
      break;
    case "os-verify":
      await cmdOsVerify();
      break;
    case "status":
      await cmdStatus();
      break;
    case "screenshot":
      await cmdScreenshot();
      break;
    case "eval":
      await cmdEval();
      break;
    case "console":
      await cmdConsole();
      break;
    case "navigate":
      await cmdNavigate();
      break;
    case "dom":
      await cmdDom();
      break;
    case "title":
      await cmdTitle();
      break;
    default:
      console.error(`Unknown command: ${command}`);
      console.log(HELP);
      Deno.exit(1);
  }
}

function parsePidFromOutput(output: string): string {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\d+$/.test(lines[i])) {
      return lines[i];
    }
  }

  return "";
}

async function cmdStart() {
  const startupDeadline = performance.now() + DEV_STARTUP_TIMEOUT_MS -
    DEV_STARTUP_FINALIZE_MS;
  const marionetteFile = path.join(
    PROJECT_ROOT,
    "_dist",
    "marionette-port.txt",
  );
  const checkReadiness = (
    signal: AbortSignal,
    remaining: () => number,
    priorReady?: (port: string) => Promise<boolean>,
  ) =>
    probeDevMarionettePort(
      () => Deno.readTextFileSync(marionetteFile),
      signal,
      remaining,
      async (port, signal, timeoutMs) => {
        if (PLATFORM === "windows") {
          try {
            await registerWindowsBrowserListenerIdentity({
              port,
              expectedBinaryPath: BIN_PATH_EXE,
              expectedProfilePath: PATHS.profile_test,
              recordedProcesses: readDevProcesses(),
              signal,
              timeoutMs,
            });
          } catch (error) {
            signal.throwIfAborted();
            console.error(
              "[dev-tool] Actual browser listener identity was not registered:",
              error,
            );
            throw new DevStartupFailure("registration-failed");
          }
        }
      },
      undefined,
      priorReady,
    );
  // A stale PID file must not mistake a reused PID for this dev server.
  let existingPid: number | null = null;
  try {
    existingPid = Number(Deno.readTextFileSync(PID_FILE).trim());
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  if (existingPid !== null) {
    const pid = existingPid;
    const processes = await listDevProcesses();
    const recordedProcesses = readDevProcesses();
    if (
      selectDevProcesses(processes, {
        platform: PLATFORM,
        projectRoot: PROJECT_ROOT,
        profilePath: PATHS.profile_test,
        serverPid: pid,
        recordedProcesses,
      }).includes(pid)
    ) {
      let confirmedInvalid = false;
      try {
        let readyPort = "";
        let priorReady = false;
        await pollDevStartup(
          async (signal, remaining) => {
            try {
              readyPort = await checkReadiness(
                signal,
                remaining,
                async (port) => {
                  const status: unknown = await Deno.readTextFile(
                    DEV_STARTUP_STATUS_FILE,
                  ).then(JSON.parse).catch(() => null);
                  priorReady = await verifyDevStartupReady(
                    status,
                    pid,
                    PATHS.profile_test,
                    port,
                    signal,
                    remaining,
                    async (signal, timeoutMs) => {
                      const processes = await listDevProcesses(
                        undefined,
                        signal,
                        timeoutMs,
                      );
                      if (
                        !await hasDevStartupReady(
                          status,
                          processes,
                          pid,
                          PATHS.profile_test,
                          port,
                        )
                      ) confirmedInvalid = true;
                      return processes;
                    },
                  );
                  return priorReady;
                },
              );
              return !!readyPort;
            } catch (error) {
              if (error instanceof DevStartupReadinessUnknown) return false;
              throw error;
            }
          },
          startupDeadline,
        );
        if (!priorReady) {
          const identities = readDevProcesses().filter((identity) =>
            processes.some((process) =>
              matchesDevIdentity(process, identity)
            ) || !recordedProcesses.some((previous) =>
              previous.pid === identity.pid &&
              previous.startTime === identity.startTime
            )
          );
          await Deno.writeTextFile(
            DEV_STARTUP_STATUS_FILE,
            JSON.stringify(
              await devStartupReady(
                identities,
                pid,
                PATHS.profile_test,
                readyPort,
              ),
            ),
            { mode: 0o600 },
          );
        }
      } catch (error) {
        if (confirmedInvalid) {
          await settleWithin(reportDevStartupFailure(error), 5000);
        }
        console.error(
          confirmedInvalid
            ? "Existing dev server did not prove browser readiness. Use 'dev-tool stop' or 'dev-tool restart'."
            : "Existing browser readiness is inconclusive. Retry 'dev-tool start'.",
        );
        throw error;
      }
      console.log(`Dev server already running (PID ${pid}).`);
      console.log(
        "Use 'dev-tool stop' to stop it first, or 'dev-tool restart'.",
      );
      return;
    }
  }

  console.log("Starting feles-build dev...");
  const previousProcesses = readDevProcesses();

  // Resolve the optional --port-offset before spawning so the log shows the
  // actual topology and the detached feles-build inherits a concrete number.
  const spec = parsePortOffsetSpec(rawPortOffsetArgument(Deno.args));
  const offset = spec === "auto" ? await resolveAutoDevPortOffset() : spec;
  console.log(`[dev-tool] Using ${describeLaunchPorts(offset)}`);
  const spawnCommandArgs = ` --port-offset ${offset}`;

  const nativeLaunch = !!Deno.env.get("FLOORP_M3E_LAUNCH_TOKEN");
  const recordStart = (stage: string) => {
    if (nativeLaunch) console.error(`[m3e-start] ${stage}`);
  };
  recordStart("launch-requested");
  const logFile = nativeLaunch
    ? nativeDevLogTarget(PLATFORM)
    : path.join(PROJECT_ROOT, "_dist", "dev-server.log");
  if (nativeLaunch) {
    await Deno.writeTextFile(
      path.join(PROJECT_ROOT, "_dist", "dev-server.log"),
      JSON.stringify({ omitted: "raw native browser output" }),
      { mode: 0o600 },
    );
  }
  // Remove stale state files
  for (const f of [marionetteFile, PID_FILE, DEV_STARTUP_STATUS_FILE]) {
    try {
      Deno.removeSync(f);
    } catch {
      /* ignore */
    }
  }

  Deno.mkdirSync(path.dirname(PID_FILE), { recursive: true });

  // Spawn a fully detached process that survives parent exit
  const denoPath = Deno.execPath();

  let out: Deno.CommandOutput;
  if (PLATFORM === "windows") {
    // On Windows, `bash` often resolves to the WSL launcher and cannot start
    // processes from non-WSL paths like F:\\. Use Start-Process instead.
    const denoPathPs = denoPath.replaceAll("'", "''");
    const logFilePs = logFile.replaceAll("'", "''");
    const projectRootPs = PROJECT_ROOT.replaceAll("'", "''");
    const psScript = [
      `$deno = '${denoPathPs}'`,
      `$log = '${logFilePs}'`,
      `$arg = '/d /s /c ""' + $deno + '" task feles-build dev${spawnCommandArgs} > "' + $log + '" 2>&1"'`,
      `$proc = Start-Process -FilePath 'cmd.exe' -ArgumentList $arg -WorkingDirectory '${projectRootPs}' -WindowStyle Hidden -PassThru`,
      "Write-Output $proc.Id",
    ].join("; ");

    out = await new Deno.Command("powershell", {
      args: ["-NoProfile", "-NonInteractive", "-Command", psScript],
      cwd: PROJECT_ROOT,
      stdout: "piped",
      stderr: "piped",
    }).output();
  } else {
    const cmd = new Deno.Command("bash", {
      args: [
        "-c",
        `nohup "${denoPath}" task feles-build dev${spawnCommandArgs} > "${logFile}" 2>&1 & echo $!`,
      ],
      cwd: PROJECT_ROOT,
      stdout: "piped",
      stderr: "piped",
    });
    out = await cmd.output();
  }

  const pid = parsePidFromOutput(new TextDecoder().decode(out.stdout));
  const stderrText = new TextDecoder().decode(out.stderr).trim();

  if (!pid || isNaN(Number(pid))) {
    recordStart("no-launcher-pid");
    if (stderrText) {
      console.error(stderrText);
    }
    console.error("Failed to start. Check log:", logFile);
    Deno.exit(1);
  }
  Deno.writeTextFileSync(PID_FILE, pid);
  await recordDevProcess(Number(pid));
  recordStart("launcher-spawned");
  console.log(`Started (PID ${pid}). Waiting for Marionette...`);

  let readyPort = "";
  try {
    await pollDevStartup(async (signal, remaining, i) => {
      const startup = await Deno.readTextFile(DEV_STARTUP_STATUS_FILE).then((
        text,
      ) => JSON.parse(text)).catch(() => null);
      signal.throwIfAborted();
      if (startup?.state === "failed") {
        const code =
          ["port-conflict", "registration-failed", "startup-timeout"].includes(
              startup.code,
            )
            ? startup.code
            : "startup-failed";
        const port = Number.isInteger(startup.port) && startup.port > 0 &&
            startup.port <= 65535
          ? startup.port
          : null;
        recordStart(code);
        if (code === "port-conflict") {
          await reportDevStartupPortConflict(port, nativeLaunch);
        }
        throw new Error(
          `Dev startup failed: ${code}; port=${port}; status=${DEV_STARTUP_STATUS_FILE}`,
        );
      }
      try {
        const port = await checkReadiness(signal, remaining);
        if (port) {
          readyPort = port;
          return true;
        }
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof DevStartupFailure) throw error;
        // not yet
      }
      const log = await Deno.readTextFile(logFile).catch(() => "");
      signal.throwIfAborted();
      if (await reportDevPortConflict(log, signal)) {
        signal.throwIfAborted();
        recordStart("port-conflict");
        Deno.exit(1);
      }
      if (
        i % 5 === 4 &&
        await devProcessExitConfirmed(
          Number(pid),
          listDevProcesses,
          signal,
          Math.min(5000, remaining()),
        )
      ) {
        signal.throwIfAborted();
        recordStart("launcher-exited-before-marionette");
        console.error(
          `[dev-tool] Dev server exited before Marionette was ready. Check ${
            nativeLaunch ? DEV_STARTUP_STATUS_FILE : logFile
          }.`,
        );
        throw new DevStartupFailure("startup-failed");
      }
      return false;
    }, startupDeadline);
    const identities = readDevProcesses().filter((identity) =>
      !previousProcesses.some((previous) =>
        previous.pid === identity.pid &&
        previous.startTime === identity.startTime
      )
    );
    await Deno.writeTextFile(
      DEV_STARTUP_STATUS_FILE,
      JSON.stringify(
        await devStartupReady(
          identities,
          Number(pid),
          PATHS.profile_test,
          readyPort,
        ),
      ),
      { mode: 0o600 },
    );
    recordStart("marionette-ready");
    console.log(`Browser ready! Marionette on port ${readyPort}.`);
    console.log(
      `Log: ${
        nativeLaunch
          ? path.join(PROJECT_ROOT, "_dist", "dev-server.log")
          : logFile
      }`,
    );
    return;
  } catch (error) {
    if (!(error instanceof DevStartupFailure)) throw error;
    await settleWithin(reportDevStartupFailure(error), 5000);
    if (error.code !== "startup-timeout") Deno.exit(1);
  }
  recordStart("startup-timeout");
  console.error(
    `Timed out within the ${
      DEV_STARTUP_TIMEOUT_MS / 1000
    }s startup budget. Check ${
      nativeLaunch ? DEV_STARTUP_STATUS_FILE : logFile
    } for errors.`,
  );
  Deno.exit(1);
}

async function cmdStop(all = false) {
  let serverPid: number | undefined;
  try {
    const value = Number(Deno.readTextFileSync(PID_FILE).trim());
    if (Number.isSafeInteger(value) && value > 0) serverPid = value;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }

  console.log(
    all
      ? "Stopping dev processes across ALL checkouts..."
      : "Stopping dev processes for this checkout...",
  );
  const processes = await listDevProcesses();
  // Never stop this command or the shell/task invoking it, including with --all.
  const excludePids: number[] = [];
  let ancestor: number | undefined = Deno.pid;
  while (ancestor && !excludePids.includes(ancestor)) {
    excludePids.push(ancestor);
    ancestor = processes.find((process) => process.pid === ancestor)?.ppid;
  }
  const pids = selectDevProcesses(processes, {
    platform: PLATFORM,
    projectRoot: PROJECT_ROOT,
    profilePath: PATHS.profile_test,
    serverPid,
    recordedProcesses: readDevProcesses(),
    all,
    excludePids,
  });
  const byPid = new Map(processes.map((process) => [process.pid, process]));
  const targets = pids.flatMap((pid) => {
    const process = byPid.get(pid);
    return process ? [process] : [];
  });
  await terminateDevProcesses(targets);
  const remaining = (await listDevProcesses()).filter((process) =>
    targets.some((target) => matchesDevIdentity(process, target))
  );
  if (remaining.length > 0) {
    throw new Error(
      `Failed to stop PIDs: ${
        remaining.map((process) => process.pid).join(", ")
      }. State files retained; retry stop.`,
    );
  }

  for (
    const file of [
      PID_FILE,
      DEV_PROCESSES_FILE,
      path.join(PROJECT_ROOT, "_dist", "marionette-port.txt"),
    ]
  ) {
    try {
      Deno.removeSync(file);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  console.log(`Stopped (${targets.length} processes).`);
}

async function cmdRebuild() {
  // In dev mode, Vite dev servers handle HMR for loader-features.
  // Only rebuild startup + loader-modules + inject XHTML.
  // (Rebuilding loader-features overwrites symlinked files and crashes Marionette)
  console.log("Rebuilding assets (startup + modules + inject)...");
  const { Injector, Update } = await loadBuildModules();
  const { packageVersion, runInParallel } = await import("./src/builder.ts");
  const { writeBuildid2 } = await import("./src/update.ts");

  const buildid2 = Update.generateUuidV7();
  const buildid2Path = path.join(PROJECT_ROOT, "_dist", "buildid2");
  writeBuildid2(buildid2Path, buildid2);

  const denoPath = Deno.execPath();
  const version = packageVersion();

  await runInParallel([
    [
      [denoPath, "task", "build", "--env.MODE=dev"],
      path.join(PROJECT_ROOT, "bridge/startup"),
    ],
    [
      [
        denoPath,
        "task",
        "build",
        "--env.MODE=dev",
        `--env.__BUILDID2__=${buildid2}`,
        `--env.__VERSION2__=${version}`,
      ],
      path.join(PROJECT_ROOT, "bridge/loader-modules"),
    ],
  ]);

  Injector.run("dev");
  await Injector.injectXhtmlFromTs({
    devPages: true,
    allowBrowserHttpLoader: true,
  });
  console.log("Rebuild complete. (loader-features is handled by HMR)");
}

async function cmdSmoke() {
  const mode = typeof args.mode === "string" ? args.mode : "all";
  const denoPath = Deno.execPath();

  const child = new Deno.Command(denoPath, {
    args: ["run", "-A", "tools/src/smoke_runner.ts", "--mode", mode],
    cwd: PROJECT_ROOT,
    stdout: "inherit",
    stderr: "inherit",
  }).spawn();

  const status = await child.status;
  if (!status.success) {
    Deno.exit(status.code);
  }
}

async function cmdOsVerify() {
  const wrapperArgs = [
    "run",
    "-A",
    "tools/os-test/run_verify_os_server_full_wrapper.ts",
  ];

  const baseUrl = args["base-url"];
  if (typeof baseUrl === "string" && baseUrl.length > 0) {
    wrapperArgs.push("--base-url", baseUrl);
  }

  const timeout = args.timeout;
  if (typeof timeout === "string" && timeout.length > 0) {
    wrapperArgs.push("--timeout", timeout);
  }

  const interval = args.interval;
  if (typeof interval === "string" && interval.length > 0) {
    wrapperArgs.push("--interval", interval);
  }

  if (args["skip-start"] === true) {
    wrapperArgs.push("--skip-start");
  }

  const passthrough = args._.slice(1).map(String);
  if (passthrough.length > 0) {
    wrapperArgs.push("--", ...passthrough);
  }

  const child = new Deno.Command(Deno.execPath(), {
    args: wrapperArgs,
    cwd: PROJECT_ROOT,
    stdout: "inherit",
    stderr: "inherit",
  }).spawn();

  const status = await child.status;
  if (!status.success) {
    Deno.exit(status.code);
  }
}

async function cmdConsole() {
  const limit = parseInt(args.limit ?? "50", 10);
  const filter = args.filter ?? "";
  const level = args.level ?? "all";

  await withBrowser(async (client) => {
    await client.setContext("chrome");
    const raw = await client.executeScript(`
      const messages = Services.console.getMessageArray();
      return JSON.stringify(messages.slice(-${limit * 3}).map(m => {
        if (m instanceof Ci.nsIScriptError) {
          return {
            level: m.flags & 0x1 ? 'error' : m.flags & 0x2 ? 'warn' : 'info',
            message: m.errorMessage,
            source: m.sourceName,
            line: m.lineNumber,
            category: m.category,
            time: m.timeStamp,
          };
        }
        return {
          level: 'info',
          message: m.message || String(m),
          source: '',
          line: 0,
          category: '',
          time: 0,
        };
      }));
    `);

    let messages: Array<{
      level: string;
      message: string;
      source: string;
      line: number;
      category: string;
      time: number;
    }> = JSON.parse(raw);

    // Filter by level
    if (level !== "all") {
      messages = messages.filter((m) => m.level === level);
    }

    // Filter by text
    if (filter) {
      const pat = filter.toLowerCase();
      messages = messages.filter(
        (m) =>
          m.message.toLowerCase().includes(pat) ||
          m.source.toLowerCase().includes(pat),
      );
    }

    // Limit
    messages = messages.slice(-limit);

    if (messages.length === 0) {
      console.log("No matching console messages.");
      return;
    }

    for (const m of messages) {
      const src = m.source ? ` (${m.source}${m.line ? ":" + m.line : ""})` : "";
      const tag = m.level.toUpperCase().padEnd(5);
      console.log(`[${tag}] ${m.message}${src}`);
    }

    console.log(`\n${messages.length} message(s) shown.`);
  });
}

async function cmdStatus() {
  await withBrowser(
    async (client) => {
      await client.setContext("chrome");
      const info = await client.executeScript(`
      return JSON.stringify({
        title: document.title,
        url: document.documentURI,
        tabCount: typeof gBrowser !== 'undefined' ? gBrowser.tabs.length : 'N/A',
        activeTab: typeof gBrowser !== 'undefined' ? gBrowser.selectedTab.getAttribute('label') : 'N/A',
      })
    `);
      const data = JSON.parse(info);
      console.log("Connected to browser.");
      console.log(`  Title: ${data.title}`);
      console.log(`  URL: ${data.url}`);
      console.log(`  Tabs: ${data.tabCount}`);
      console.log(`  Active tab: ${data.activeTab}`);
    },
    Deno.env.get("FLOORP_M3E_STATUS_DIAGNOSTICS") === "1"
      ? (stage) => console.error(`[m3e-status] ${stage}`)
      : undefined,
  );
}

async function cmdTitle() {
  await withBrowser(async (client) => {
    await client.setContext(context);
    const title = await client.getTitle();
    console.log(title);
  });
}

async function cmdScreenshot() {
  const outputPath = args.output ??
    path.join(PROJECT_ROOT, "_dist", "screenshot.png");

  await withBrowser(async (client) => {
    await client.setContext(context);

    let data: Uint8Array;
    if (args.selector) {
      // Find element by selector, then screenshot it
      const elements = await client.findElements(String(args.selector));
      if (elements.length === 0) {
        console.error(`Element not found: ${args.selector}`);
        Deno.exit(1);
      }
      data = await client.takeScreenshot({ element: elements[0] });
    } else {
      data = await client.takeScreenshot({ full: true });
    }

    Deno.writeFileSync(outputPath, data);
    console.log(`Screenshot saved to ${outputPath} (${data.length} bytes)`);
  });
}

async function cmdEval() {
  const script = args._.slice(1).join(" ");
  if (!script) {
    console.error("Usage: dev-tool eval <script>");
    Deno.exit(1);
  }

  await withBrowser(async (client) => {
    await client.setContext(context);
    const result = await client.executeScript(`return (${script})`);
    if (typeof result === "string") {
      console.log(result);
    } else {
      console.log(JSON.stringify(result, null, 2));
    }
  });
}

async function cmdNavigate() {
  const url = args._[1] as string | undefined;
  if (!url) {
    console.error("Usage: dev-tool navigate <url>");
    Deno.exit(1);
  }

  await withBrowser(async (client) => {
    await client.setContext(context);
    await client.navigate(String(url));
    const title = await client.getTitle();
    console.log(`Navigated to ${url}`);
    console.log(`Title: ${title}`);
  });
}

async function cmdDom() {
  const selector = args._[1] as string | undefined;
  if (!selector) {
    console.error("Usage: dev-tool dom <selector>");
    Deno.exit(1);
  }

  await withBrowser(async (client) => {
    await client.setContext(context);

    const elementIds = await client.findElements(String(selector));
    if (elementIds.length === 0) {
      console.log(`No elements found for: ${selector}`);
      return;
    }

    console.log(`Found ${elementIds.length} element(s):\n`);

    for (const [i, id] of elementIds.entries()) {
      const info = await client.executeScript(
        `
        const el = arguments[0];
        return JSON.stringify({
          tagName: el.tagName?.toLowerCase(),
          id: el.id || undefined,
          className: el.className || undefined,
          textContent: el.textContent?.slice(0, 200),
          childCount: el.children?.length,
          attributes: Object.fromEntries(
            Array.from(el.attributes ?? []).map(a => [a.name, a.value])
          ),
        });
      `,
        [{ "element-6066-11e4-a52e-4f735466cecf": id }],
      );
      console.log(`[${i}]`, JSON.parse(info));
    }
  });
}

main()
  .then(() => Deno.exit(0))
  .catch((error: unknown) => {
    console.error("[dev-tool]", error instanceof Error ? error.message : error);
    Deno.exit(1);
  });
