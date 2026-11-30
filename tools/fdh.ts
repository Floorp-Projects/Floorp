#!/usr/bin/env -S deno run -A
// SPDX-License-Identifier: MPL-2.0

/**
 * `fdh` — thin CLI for the FDH Gate 3 local loop (KAN-113).
 *
 * This is not an agent loop: it has no interactive conversation or LLM calls.
 * Local commands record task state and run the
 * existing Floorp tools (dev-tool, feles-build, host tests) so an already
 * running agent (DSH/Codex/Claude) can drive: task -> edit -> build -> test ->
 * browser confirmation -> evidence. The separate qa collect route performs
 * bounded read-only GitHub collection and never authorizes publication.
 */

import * as path from "@std/path";
import { resolveTestProfilePath } from "./src/defines.ts";
import { encodeHex } from "@std/encoding/hex";
import { isTcpPortInUse, parsePortOffsetSpec } from "./src/port_offset.ts";
import {
  appendEvent,
  createTaskState,
  defaultGitRunner,
  devUpStreamOptions,
  fdhDir,
  nowIso,
  readTaskState,
  readTaskStateFor,
  recordAssertion,
  recordExternalOperation,
  requireWorktree,
  resolveBaseCommit,
  resolveCurrentWorktree,
  resolvePortOffset,
  resumeTaskState,
  runRecordedCommand,
  runStreamingCommand,
  taskStateExists,
  taskStatePath,
  validateTaskId,
  writeTaskState,
} from "./src/fdh_task.ts";
import {
  buildEvidenceManifest,
  EvidenceValidationError,
  validateEvidenceManifest,
  writeEvidenceManifest,
} from "./src/fdh_evidence.ts";
import {
  buildVerifyCommands,
  guardFailedBuildEventCommand,
  parseBuildPhase,
  refusedBuildEventCommand,
} from "./src/fdh_verify.ts";
import {
  assertSourceBuildAllowed,
  DevGuardRefusalError,
} from "./src/fdh_dev_guard.ts";
import {
  FDH_REVIEW_RECEIPT_MARKER,
  FDH_REVIEW_RECEIPT_SCHEMA_VERSION,
  receiptFileName,
  REVIEW_TIERS,
  REVIEW_VERDICTS,
  validateReceipt,
} from "./src/fdh_review.ts";
import type {
  ReviewReceipt,
  ReviewTier,
  ReviewVerdict,
} from "./src/fdh_review.ts";
// setup.ts reaches npm:fflate, so it is loaded lazily in `task prepare` after
// prepareDeps; a static import would break every command in a fresh worktree.
import { prepareDeps } from "./src/setup_deps.ts";
import type { SetupRecord } from "./src/setup.ts";
import {
  approveQuota,
  assertPendingExternalOp,
  assertQuotaStopReason,
  claimQuota,
  pendingQuota,
  quotaLedgerExists,
  quotaLedgerPath,
  readQuotaLedger,
  releaseQuota,
  requireAgent,
  resumeQuota,
  stopQuota,
  summarizeQuota,
  writeQuotaLedger,
} from "./src/fdh_quota.ts";
import type {
  PendingApproval,
  PendingExternalOp,
  QuotaStopReason,
} from "./src/fdh_quota.ts";
import {
  claimGuiLease,
  endGuiLease,
  guiLeasePathForWorktree,
  readGuiLease,
  summarizeGuiLease,
  writeGuiLease,
} from "./src/fdh_gui.ts";
import type { GuiLeaseEndReason } from "./src/fdh_gui.ts";
import { lockPathFor, withFileLock } from "./src/fdh_lock.ts";
import {
  assertNoSecretReferences,
  checkTaskSecrets,
} from "./src/fdh_secrets.ts";
import type { ExternalVerification, FdhTaskState } from "./src/fdh_task.ts";
import {
  cancelAndSettle,
  confirmJob,
  reconcileTaskJobs,
  resolveAndApprove,
  runExecutorProcess,
  startIntent,
  startStepJob,
  summarizeJob,
  waitForJob,
} from "./src/fdh_job.ts";
import type { PlatformStepOptions } from "./src/fdh_job.ts";
import {
  activePlatformJobs,
  parsePlatform,
  payloadKindFor,
  validateStartUrl,
} from "./src/fdh_platform_qa.ts";
import {
  INTENT_OPS,
  type IntentOp,
  listJobIds,
  readJob,
  type Resolution,
  validateJobId,
} from "./src/fdh_executor.ts";
import {
  FIELD_RULES,
  finishExtOp,
  ingestObservation,
  parseRef,
  planExt,
  resolveField,
  startExtOp,
  upsertLink,
  validateObservation,
  withExtLedger,
} from "./src/fdh_ext.ts";
import {
  pollAndIngest,
  repoSlugFromRemote,
  validateRepoSlug,
} from "./src/fdh_ext_poll.ts";
import {
  assertNotPublishOutput,
  evidenceCommentBody,
  manifestText,
  resolveEvidenceOut,
  traceEvidence,
  writeEvidenceOutputs,
} from "./src/fdh_evidence_publish.ts";
import type { ValidationError } from "./qa3/evidence/types.ts";

const HELP = `
Usage: deno run -A tools/fdh.ts <command> [options]

Commands:
  auth probe --help         Explicit Google Workspace OAuth code/refresh/logout probe (memory-only; not an AS/MCP grant)
  qa collect --help         Read-only QA collection (explicit pinned IDs/heads/policy)
  qa discover --help        Bounded read-only QA discovery (no publication authority)
  task start --task-id <id> --worktree <abs-dir> [--port-offset <n|auto>] [--base <sha>]
                            Create the local task state under
                            <worktree>/_dist/fdh/tasks/<id>.json
  task resume --task-id <id> [--worktree <abs-dir>]
                            Re-open the state and verify worktree, base
                            commit, port offset and recorded ports (local only)
  task prepare --task-id <id> [--runtime-source <abs-dir>]
                            Idempotent setup: deno install if fflate is missing,
                            copy the Debug runtime into _dist/bin (optional
                            registry source), relink the devdir mounts,
                            wipe the copied sessionstore and node_modules/.vite,
                            then record the profile path and setup.guardEnv for
                            'dev up'
  dev up --task-id <id>     Start dev-tool for the recorded worktree/offset
                            (the prepared profile path and setup.guardEnv are
                            passed to the child process)
  dev down --task-id <id>   Stop dev-tool for the recorded worktree
  verify build --task-id <id> [--phase <all|before-mach|after-mach>]
                            Run the source compile (before-mach) then the XHTML
                            inject (after-mach); default all. --phase after-mach
                            keeps the legacy inject-only fast path, and --phase
                            before-mach skips the Runtime-dependent inject.
                            all/before-mach are refused while this worktree's
                            dev server runs: 'dev down', build, then 'dev up'.
  verify test --task-id <id>
                            Run "deno task test:host"
  job start --task-id <id> --step <build|test> [--phase <all|before-mach|after-mach>]
            [--lease-ttl-ms <n>] [--max-attempts <n>]
                            Record a durable job (run/attempt/epoch and an
                            execution digest) and start a detached executor
                            that runs the same commands as 'verify build|test';
                            returns at once (B-02 ADR, D-23)
  job start --task-id <id> --step platform --platform <macos|linux>
            --target <config.json> --payload <packaged build>
            [--eval <js> [--expect <text>]] [--start-url <url>]
                            Cross-platform Agentic QA (KAN-145): run the
                            packaged build on the platform's QA target
                            ('fdh platform-qa run') as a durable job; records
                            assertion platform-qa-<platform>. An early check,
                            not QA3 or release qualification
  platform-qa <run|cleanup> --help
                            The QA run itself, and removing what a task left
                            on a QA target after its job gave up
  job wait --task-id <id> --job-id <id> [--timeout-ms <n>]
                            Reconcile until the job is terminal or awaits
                            approval; exits 1 unless it succeeded
  job status --task-id <id> [--job-id <id>]
  job reconcile --task-id <id>
                            Reconcile jobs: reconnect to a live executor, apply
                            a result left in the outbox, stop a lost step's
                            process tree and start the next epoch, or fail it
                            when its inputs changed or attempts ran out
  job intent --task-id <id> --op <push|pr|release|external> --target <text> --agent <name>
                            Record a non-idempotent operation before the agent
                            performs it outside fdh; prints the job id/epoch
  job confirm --task-id <id> --job-id <id> --epoch <n> --agent <name> --outcome <succeeded|failed>
                            Record the intent's outcome (fenced by epoch)
  job resolve --task-id <id> --job-id <id> --resolution <succeeded|failed|retry>
              [--agent <name>] [--note <text>]
                            Approver's decision on a job awaiting approval;
                            also approves its quota pending entry
  job cancel --task-id <id> --job-id <id> [--reason <text>]
                            Cancel; a running step stops at its next heartbeat
  ext link --task-id <id> --jira <KEY-n> [--pr <n>] [--branch <name>]
                            Link a Jira issue to its GitHub PR (D-19, KAN-131)
  ext observe --task-id <id> --ref <github:pr/<n>|jira:<KEY-n>> --field <f>
              --value <v> --version <iso> [--event-id <id>] [--deleted true]
                            Feed one polled value: applied, duplicate, stale
                            (older version), conflict or deleted
  ext poll --task-id <id> [--repo <owner/name>]
                            Read each linked PR with 'gh api' (state, URL, the
                            head's check runs) and take them as observations;
                            Jira is observed by the agent ('ext observe')
  ext plan --task-id <id>   Sync actions to perform, holds (concurrent edit,
                            deletion, in flight, awaiting a poll, mirror not
                            polled yet), kept edits and the I-04 field table;
                            first brings operations up to date with their jobs
  ext start --task-id <id> --key <k> --agent <name> [--op <push|pr|release|external>]
            [--target <text>]
                            Start a keyed external operation (an intent):
                            already-done if the key succeeded, refused while
                            one is in flight; a planned action's key also
                            stores what it writes
  ext done --task-id <id> --key <k> --epoch <n> --agent <name>
           --outcome <succeeded|failed>
                            Record its outcome; a succeeded planned action
                            becomes the field's baseline
  ext resolve --task-id <id> --link <KEY-n> --field <f> --keep <mirror|owner>
                            Settle a concurrent edit: keep the mirror's value,
                            or write the owner's value again
  verify browser --task-id <id> [--eval <js>] [--expect <text>]
                            Check dev-tool browser status; --eval output is
                            recorded verbatim, and --expect turns it into an
                            honest contains-check assertion
  evidence publish --task-id <id> --pr <n> --out <path> [--repo <owner/name>]
                            Build the manifest and render a PR comment that
                            carries it, bound to the repository, task, PR and
                            HEAD commit with its SHA-256. Neither <path> nor
                            the plain copy <path>.manifest.json may exist yet.
                            Read the plain copy, then post the comment with
                            'gh pr comment <n> --body-file <path>'
  evidence trace --pr <n> [--repo <owner/name>] [--require-merged true]
                            From a (merged) PR to its evidence and receipts.
                            Exits 1 unless the final head has evidence that
                            counts (trusted author, not edited, intact, this
                            repo/PR/head, no uncommitted changes, assertions
                            all passed) and a valid receipt set
  evidence --task-id <id> --out <path>
                            Build + validate the EvidenceManifest v0
                            (--out must stay under <worktree>/_dist/fdh)
  record --task-id <id> --command <text> --exit-code <n>
         --observation-file <path> --operator <name>
         [--cwd <abs-dir>] [--verification <build|host-test|browser|other>]
         [--attested-at <iso>]
                            Record a command run outside fdh: pin the observation
                            file's sha256/bytes and, with --verification, add an
                            external-<kind>-exit-code assertion
  quota claim --task-id <id> --agent <name>
                            Assign the task to an agent; a second active holder
                            is rejected (no double assignment)
  quota stop --task-id <id> --agent <name> --reason <quota|infra|manual> [--note <text>]
                            Stop a task for a quota/infra/manual reason
  quota resume --task-id <id> --agent <name> [--note <text>]
                            Resume a stopped task and re-assign it
  quota pending --task-id <id> --op <push|pr|release|external> [--note <text>]
                            Record a non-idempotent external op awaiting approval;
                            the same op and note already pending is not queued
                            again (the output then has "alreadyPending": true)
  quota approve --task-id <id> [--note <text>]
                            Approve and clear pending external operations
  quota release --task-id <id> --agent <name>
                            Release the active holder without stopping
  quota status --task-id <id>
                            Print the local quota/assignment ledger
  gui claim --task-id <id> --agent <name>
                            Acquire the shared GUI-desktop lease (one holder)
  gui end --task-id <id> --agent <name> --reason <ended|cancelled> [--note <text>]
                            End or cancel the lease; only the holder may release it
  gui status --task-id <id>
                            Print the shared GUI-desktop lease
  secrets check --task-id <id>
                            Deny evidence records that reference repository secrets
  secrets status
                            Print the secret-reference denial policy
  review record --task-id <id> --reviewer <id> --model <id> --commit <sha>
                --verdict <approve|approve_with_notes|request_changes>
                --scope <text> --tier <full_read|evidence_only|contract_spot>
                [--blocking <true|false>]
                            Write a review receipt under
                            <worktree>/_dist/fdh/reviews/ and print the PR
                            comment marker; post it with 'gh pr comment'.
  help, --help              Show this help

State: <worktree>/_dist/fdh/tasks/<id>.json (git-ignored via _dist/).
Quota ledger: <worktree>/_dist/fdh/quota/<id>.json (local-only).
Jobs: <worktree>/_dist/fdh/jobs/<id>/<job-id>.json (journal, outbox, logs).
Errors go to stderr and exit 1. The CLI never pushes, opens a PR, or calls a
shared service; pending push/PR/release ops wait for 'quota approve'.
`.trim();

interface ParsedArgs {
  positional: string[];
  options: Map<string, string>;
  flags: Set<string>;
}

function parseArgv(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const options = new Map<string, string>();
  const flags = new Set<string>();

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      flags.add("help");
      continue;
    }
    if (arg.startsWith("--")) {
      const body = arg.slice(2);
      if (body === "") {
        throw new Error("unexpected argument '--'");
      }
      const equals = body.indexOf("=");
      if (equals >= 0) {
        options.set(body.slice(0, equals), body.slice(equals + 1));
        continue;
      }
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`--${body} requires a value`);
      }
      options.set(body, value);
      index++;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      throw new Error(`unknown option '${arg}'`);
    }
    positional.push(arg);
  }

  return { positional, options, flags };
}

function assertAllowedOptions(
  parsed: ParsedArgs,
  allowed: readonly string[],
): void {
  const allowedSet = new Set(allowed);
  for (const name of parsed.options.keys()) {
    if (!allowedSet.has(name)) {
      throw new Error(`unknown option --${name}`);
    }
  }
}

function requireOption(parsed: ParsedArgs, name: string): string {
  const value = parsed.options.get(name);
  if (value === undefined) {
    throw new Error(`--${name} is required`);
  }
  if (value === "") {
    throw new Error(`--${name} must not be empty`);
  }
  return value;
}

function hasOption(parsed: ParsedArgs, name: string): boolean {
  return parsed.options.has(name);
}

function assertNoPositional(parsed: ParsedArgs, expected: number): void {
  if (parsed.positional.length !== expected) {
    throw new Error(
      `unexpected arguments: ${parsed.positional.slice(expected).join(" ")}`,
    );
  }
}

function printValidationErrors(errors: ValidationError[]): void {
  for (const error of errors) {
    console.error(
      `[fdh] evidence-invalid ${error.code} ${error.path}: ${error.message}`,
    );
  }
}

function streamToConsole(): {
  onStdout: (chunk: string) => void;
  onStderr: (chunk: string) => void;
} {
  const encoder = new TextEncoder();
  return {
    onStdout: (chunk) => Deno.stdout.writeSync(encoder.encode(chunk)),
    onStderr: (chunk) => Deno.stderr.writeSync(encoder.encode(chunk)),
  };
}

function summaryOf(state: FdhTaskState) {
  return {
    taskId: state.taskId,
    worktree: state.worktree,
    baseCommit: state.baseCommit,
    portOffset: state.portOffset,
    status: state.status,
    statePath: taskStatePath(state.worktree, state.taskId),
  };
}

async function cmdTaskStart(parsed: ParsedArgs): Promise<void> {
  assertNoPositional(parsed, 2);
  assertAllowedOptions(parsed, ["task-id", "worktree", "port-offset", "base"]);

  const taskId = validateTaskId(requireOption(parsed, "task-id"));
  const worktreeArg = requireOption(parsed, "worktree");
  if (!path.isAbsolute(worktreeArg)) {
    throw new Error(`--worktree must be an absolute path, got ${worktreeArg}`);
  }
  if (
    hasOption(parsed, "base") && requireOption(parsed, "base").trim() === ""
  ) {
    throw new Error("--base must not be empty");
  }

  // Parse/validate the offset before any git or child process runs.
  const portOffset = await resolvePortOffset(
    hasOption(parsed, "port-offset")
      ? requireOption(parsed, "port-offset")
      : undefined,
  );

  const worktree = await requireWorktree(worktreeArg);
  const baseCommit = await resolveBaseCommit(
    worktree,
    hasOption(parsed, "base") ? requireOption(parsed, "base") : undefined,
  );

  if (taskStateExists(worktree, taskId)) {
    throw new Error(
      `task '${taskId}' already exists at ${
        taskStatePath(worktree, taskId)
      }; use 'fdh task resume --task-id ${taskId}'`,
    );
  }

  const state = createTaskState({ taskId, worktree, baseCommit, portOffset });
  writeTaskState(state);
  console.log(JSON.stringify(summaryOf(state)));
}

async function cmdTaskResume(parsed: ParsedArgs): Promise<void> {
  assertNoPositional(parsed, 2);
  assertAllowedOptions(parsed, ["task-id", "worktree"]);

  const taskId = validateTaskId(requireOption(parsed, "task-id"));
  const worktree = hasOption(parsed, "worktree")
    ? requireOption(parsed, "worktree")
    : undefined;

  // Validate the quota ledger before the resume event is recorded, so a broken
  // ledger cannot leave a successful resume in the task state.
  let approvalPending: PendingApproval[] = [];
  const { report } = await resumeTaskState({
    taskId,
    worktree,
    probePort: isTcpPortInUse,
    validate: (resumedState) => {
      approvalPending = quotaLedgerExists(resumedState.worktree, taskId)
        ? readQuotaLedger(resumedState.worktree, taskId).approvalPending
        : [];
    },
  });
  // Reconcile the task's jobs. Resume means the previous agent session is
  // gone (4-C), so an intent it left unconfirmed now awaits approval; a step
  // job is only taken over when its executor's lease really expired.
  const resumed = readTaskStateFor(report.worktree, taskId);
  const jobs = await reconcileTaskJobs({
    state: resumed,
    intentHoldersGone: true,
  });
  if (quotaLedgerExists(report.worktree, taskId)) {
    approvalPending = readQuotaLedger(report.worktree, taskId).approvalPending;
  }
  // Resume never reruns push/PR/release; it reports the pending approvals so the
  // agent waits for an explicit 'fdh quota approve' or 'fdh job resolve'.
  console.log(JSON.stringify({ ...report, approvalPending, jobs }));
}

/** Set on the child `task prepare` that runs after the parent's deno install. */
const DEPS_INSTALLED_ENV = "FDH_PREPARE_DEPS_INSTALLED";

/**
 * Idempotent setup preparation for one worktree (IMP-5).
 *
 * Runs deps/runtime/profile/vite steps in order, maps the SetupRecord onto the
 * task-state `setup` block, and records the event. The record keeps the
 * previous registry source and vite-clear time when a later replay is a no-op,
 * so a resume does not lose how the runtime was prepared.
 */
async function cmdTaskPrepare(parsed: ParsedArgs): Promise<void> {
  assertNoPositional(parsed, 2);
  assertAllowedOptions(parsed, ["task-id", "runtime-source"]);
  const profileOverride = Deno.env.get("FLOORP_TEST_PROFILE_DIR");
  if (profileOverride !== undefined) resolveTestProfilePath(profileOverride);
  const taskId = validateTaskId(requireOption(parsed, "task-id"));
  const state = await loadStateForCwd(taskId);

  const runtimeSource = hasOption(parsed, "runtime-source")
    ? requireOption(parsed, "runtime-source")
    : undefined;
  if (runtimeSource !== undefined && !path.isAbsolute(runtimeSource)) {
    throw new Error(
      `--runtime-source must be an absolute path, got ${runtimeSource}`,
    );
  }

  // Install npm deps before loading setup.ts: its import graph needs fflate.
  // Deno fixes the npm resolution of a process at startup, so a process that
  // has just run `deno install` still cannot load setup.ts. In that case the
  // rest of the prepare runs in a fresh child with the same arguments (W-05).
  // Read and clear the marker so nothing this process spawns inherits it.
  const parentInstalled = Deno.env.get(DEPS_INSTALLED_ENV) === "1";
  Deno.env.delete(DEPS_INSTALLED_ENV);
  let deps = prepareDeps({ projectRoot: state.worktree });
  if (deps.installed && parentInstalled) {
    // The parent's install did not make fflate visible to this child either;
    // never re-exec again.
    throw new Error(
      "task prepare: deno install ran again in the child process; refusing to re-exec",
    );
  }
  if (deps.installed) {
    appendEvent(state, {
      timestamp: nowIso(),
      command: "task prepare (deps)",
      note: "deno install ran; continuing in a new process",
      exitCode: 0,
    });
    writeTaskState(state);
    const child = new Deno.Command(Deno.execPath(), {
      args: ["run", "-A", path.fromFileUrl(import.meta.url), ...Deno.args],
      env: { [DEPS_INSTALLED_ENV]: "1" },
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    const status = await child.spawn().status;
    if (!status.success) {
      throw new Error(
        `task prepare after deno install failed with exit ${status.code}`,
      );
    }
    return;
  }
  if (parentInstalled && deps.status === "already") {
    // The parent installed the deps for this run; keep that fact. Only an
    // "already" result is upgraded, never a CI skip.
    deps = { ...deps, status: "prepared", installed: true };
  }
  const { prepareSetupWithProfileOverride } = await import(
    "./src/setup.ts"
  );
  const record: SetupRecord = await prepareSetupWithProfileOverride(
    profileOverride,
    {
      projectRoot: state.worktree,
      depsResult: deps,
      runtime: { sourcePath: runtimeSource },
    },
  );

  const previous = state.setup;
  state.setup = {
    guardEnv: record.guardEnv,
    runtimeSource: record.runtime.sourcePath ??
      previous?.runtimeSource ??
      record.runtime.binRootDir,
    profilePath: record.profile.profileDir,
    viteClearedAt: record.vite.removed
      ? record.preparedAt
      : previous?.viteClearedAt ?? null,
    commands: [
      `deps:${record.deps.status}`,
      `runtime:${record.runtime.status}`,
      `profile:${record.profile.status}`,
      `vite:${record.vite.status}`,
    ],
  };
  appendEvent(state, {
    timestamp: nowIso(),
    command: "task prepare",
    note: JSON.stringify({
      deps: record.deps.status,
      runtime: record.runtime.status,
      profile: record.profile.status,
      vite: record.vite.status,
      runtimeSource: state.setup.runtimeSource,
    }),
    exitCode: 0,
  });
  writeTaskState(state);

  console.log(JSON.stringify({
    taskId: state.taskId,
    setup: state.setup,
    steps: record,
  }));
}

async function cmdGui(
  parsed: ParsedArgs,
  sub: "claim" | "end" | "status",
): Promise<void> {
  assertNoPositional(parsed, 2);
  assertAllowedOptions(parsed, ["task-id", "agent", "reason", "note"]);

  const taskId = validateTaskId(requireOption(parsed, "task-id"));
  const state = await loadStateForCwd(taskId);
  const file = await guiLeasePathForWorktree(state.worktree);

  if (sub === "status") {
    const lease = readGuiLease(file);
    console.log(
      JSON.stringify({ ...summarizeGuiLease(lease), leasePath: file }),
    );
    return;
  }

  const agent = requireOption(parsed, "agent");
  const note = hasOption(parsed, "note") ? requireOption(parsed, "note") : "";
  const reason = sub === "end"
    ? requireOption(parsed, "reason") as GuiLeaseEndReason
    : undefined;
  // The lease is shared by every worktree of the repository: read, change and
  // write it under one lock so two concurrent claims cannot both succeed.
  const lease = await withFileLock(lockPathFor(file), () => {
    const current = readGuiLease(file);
    if (reason === undefined) {
      claimGuiLease(current, agent, taskId, state.worktree);
    } else {
      endGuiLease(current, agent, reason, note);
    }
    writeGuiLease(file, current);
    return current;
  });
  appendTaskEvent(state.worktree, taskId, {
    timestamp: nowIso(),
    command: reason === undefined ? "gui claim" : "gui end",
    note: reason === undefined
      ? `GUI desktop lease claimed by ${agent}`
      : `GUI desktop lease ${reason} by ${agent}`,
    exitCode: 0,
  });
  console.log(JSON.stringify({ ...summarizeGuiLease(lease), leasePath: file }));
}

/** Same file path after resolving; case-insensitive on Windows. */
function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    const resolved = path.resolve(p);
    return Deno.build.os === "windows" ? resolved.toLowerCase() : resolved;
  };
  return norm(a) === norm(b);
}

/**
 * Append one event to the task state. `writeTaskState` takes the task-state
 * lock and merges with the file's current content, so concurrent `quota` /
 * `gui` / build commands on one task keep each other's events. (It must not
 * be wrapped in another lock on the same file: a second handle in the same
 * process would wait for itself.)
 */
function appendTaskEvent(
  worktree: string,
  taskId: string,
  event: Parameters<typeof appendEvent>[1],
): void {
  const fresh = readTaskState(worktree, taskId);
  appendEvent(fresh, event);
  writeTaskState(fresh);
}

async function cmdSecrets(
  parsed: ParsedArgs,
  sub: "check" | "status",
): Promise<void> {
  if (sub === "status") {
    assertNoPositional(parsed, 2);
    assertAllowedOptions(parsed, []);
    console.log(JSON.stringify({
      policy: "evidence/task records must not reference repository secrets",
      secretsFile: ".secrets",
      secretsFileRead: false,
      enforcedBy: "fdh evidence + fdh secrets check",
    }));
    return;
  }
  assertNoPositional(parsed, 2);
  assertAllowedOptions(parsed, ["task-id"]);
  const taskId = validateTaskId(requireOption(parsed, "task-id"));
  const state = await loadStateForCwd(taskId);
  const result = checkTaskSecrets(state.worktree, taskId);
  console.log(JSON.stringify(result));
  if (result.denied) {
    throw new Error(
      `secrets reference denied: task ${taskId} references ${result.references.length} secret marker(s)`,
    );
  }
}

async function cmdQuota(
  parsed: ParsedArgs,
  sub:
    | "claim"
    | "stop"
    | "resume"
    | "pending"
    | "approve"
    | "release"
    | "status",
): Promise<void> {
  assertNoPositional(parsed, 2);
  assertAllowedOptions(parsed, ["task-id", "agent", "reason", "op", "note"]);
  const taskId = validateTaskId(requireOption(parsed, "task-id"));
  const state = await loadStateForCwd(taskId);
  const note = hasOption(parsed, "note") ? requireOption(parsed, "note") : "";

  if (sub === "status") {
    const ledger = readQuotaLedger(state.worktree, taskId, true);
    console.log(JSON.stringify(summarizeQuota(ledger)));
    return;
  }

  // Validate every option before the lock: a bad --op/--reason/--agent must
  // not create the quota directory, lock file or ledger.
  const agent = sub === "approve" || sub === "pending"
    ? ""
    : requireAgent(requireOption(parsed, "agent"));
  let reason: QuotaStopReason | undefined;
  if (sub === "stop") {
    const value = requireOption(parsed, "reason");
    assertQuotaStopReason(value);
    reason = value;
  }
  let op: PendingExternalOp | undefined;
  if (sub === "pending") {
    const value = requireOption(parsed, "op");
    assertPendingExternalOp(value);
    op = value;
  }

  // Read, change and write the ledger under one lock so two agents cannot
  // both claim the task, or lose each other's stop/approve.
  const ledgerFile = quotaLedgerPath(state.worktree, taskId);
  // A retried `quota pending` for an operation that is already pending leaves
  // the ledger unchanged (see pendingQuota); the task event is still recorded.
  let alreadyPending = false;
  const ledger = await withFileLock(lockPathFor(ledgerFile), () => {
    const current = readQuotaLedger(state.worktree, taskId, true);
    // writeQuotaLedger writes to the path recorded in the ledger itself; it
    // must be the locked file, or the lock would not protect the update.
    if (
      !samePath(quotaLedgerPath(current.worktree, current.taskId), ledgerFile)
    ) {
      throw new Error(
        `quota ledger ${ledgerFile} records another task or worktree (${current.taskId} in ${current.worktree}); refusing to update it`,
      );
    }
    switch (sub) {
      case "claim":
        claimQuota(current, agent);
        break;
      case "stop":
        stopQuota(current, agent, reason as QuotaStopReason, note);
        break;
      case "resume":
        resumeQuota(current, agent, note);
        break;
      case "pending":
        alreadyPending = !pendingQuota(
          current,
          op as PendingExternalOp,
          note,
        );
        break;
      case "approve":
        approveQuota(current, note);
        break;
      case "release":
        releaseQuota(current, agent);
        break;
    }
    if (!alreadyPending) writeQuotaLedger(current);
    return current;
  });
  const summary = alreadyPending
    ? { ...summarizeQuota(ledger), alreadyPending: true }
    : summarizeQuota(ledger);
  appendTaskEvent(state.worktree, taskId, {
    timestamp: nowIso(),
    command: `quota ${sub}`,
    note: JSON.stringify(summary),
    exitCode: 0,
  });
  console.log(JSON.stringify(summary));
}

async function loadStateForCwd(taskId: string): Promise<FdhTaskState> {
  const worktree = await resolveCurrentWorktree();
  return readTaskStateFor(worktree, taskId);
}

async function runDevCommand(
  parsed: ParsedArgs,
  action: "up" | "down",
): Promise<void> {
  assertNoPositional(parsed, 2);
  assertAllowedOptions(parsed, ["task-id"]);
  const taskId = validateTaskId(requireOption(parsed, "task-id"));
  const state = await loadStateForCwd(taskId);

  // dev up must reuse the recorded integer offset; never re-resolve "auto".
  const offset = parsePortOffsetSpec(state.portOffset);
  if (offset === "auto") {
    throw new Error("recorded port offset must be an integer, not 'auto'");
  }

  // `fdh task prepare` records the profile and Patcher guard; pass both
  // directly to the spawned dev-tool.
  const displayCommand = action === "up"
    ? `deno run -A tools/dev-tool.ts start --port-offset ${offset}`
    : "deno run -A tools/dev-tool.ts stop";
  const args = action === "up"
    ? [
      "run",
      "-A",
      "tools/dev-tool.ts",
      "start",
      "--port-offset",
      String(offset),
    ]
    : ["run", "-A", "tools/dev-tool.ts", "stop"];

  console.log(`[fdh] ${displayCommand}`);
  const result = await runRecordedCommand(
    state,
    {
      command: Deno.execPath(),
      args,
      cwd: state.worktree,
      displayCommand,
      stream: action === "up"
        ? devUpStreamOptions(state.setup, streamToConsole())
        : streamToConsole(),
    },
    runStreamingCommand,
  );

  if (action === "up") {
    state.cleanup = {
      result: result.code === 0 ? "partial" : "failed",
      notes: result.code === 0
        ? "Dev server started; run 'fdh dev down' to stop it."
        : `dev up failed with exit ${result.code}; inspect events[].`,
      details: ["dev-tool start"],
    };
  } else {
    state.cleanup = {
      result: result.code === 0 ? "completed" : "failed",
      notes: result.code === 0
        ? "Dev server stopped by 'fdh dev down'."
        : `dev down failed with exit ${result.code}; the dev server may still run.`,
      details: ["dev-tool stop"],
    };
  }
  appendEvent(state, {
    timestamp: nowIso(),
    command: "cleanup",
    note: `cleanup ${action}: ${state.cleanup.result}`,
    exitCode: result.code,
  });
  writeTaskState(state);

  if (result.code !== 0) {
    throw new Error(`${displayCommand} failed with exit ${result.code}`);
  }
}

async function runVerify(
  parsed: ParsedArgs,
  kind: "build" | "test",
): Promise<void> {
  assertNoPositional(parsed, 2);
  assertAllowedOptions(
    parsed,
    kind === "build" ? ["task-id", "phase"] : ["task-id"],
  );
  const taskId = validateTaskId(requireOption(parsed, "task-id"));
  const state = await loadStateForCwd(taskId);

  const phase = kind === "build"
    ? parseBuildPhase(
      hasOption(parsed, "phase") ? requireOption(parsed, "phase") : undefined,
    )
    : undefined;

  // W-04: a source build under this worktree's running dev browser wedges
  // Marionette sessions. Refuse before spawning, and keep the refusal visible.
  // A guard that cannot determine liveness also stops (fail closed), but is
  // labelled as a guard failure, not as a refusal.
  if (phase !== undefined) {
    try {
      await assertSourceBuildAllowed(state.worktree, phase);
    } catch (error) {
      appendEvent(state, {
        timestamp: nowIso(),
        command: error instanceof DevGuardRefusalError
          ? refusedBuildEventCommand(phase)
          : guardFailedBuildEventCommand(phase),
        note: error instanceof Error ? error.message : String(error),
        exitCode: 1,
      });
      writeTaskState(state);
      throw error;
    }
  }

  const specs = phase !== undefined ? buildVerifyCommands(phase) : [{
    displayCommand: "deno task test:host",
    args: ["task", "test:host"],
    assertionName: "host-test-exit-code",
    expected: "exit code 0",
  }];

  // Run the phases in order and stop at the first failure: a failed source
  // compile must leave the injector unrun, and the failing assertion is
  // already persisted by runRecordedCommand before the throw.
  for (const spec of specs) {
    console.log(`[fdh] ${spec.displayCommand}`);
    const result = await runRecordedCommand(
      state,
      {
        command: Deno.execPath(),
        args: spec.args,
        cwd: state.worktree,
        displayCommand: spec.displayCommand,
        assertionName: spec.assertionName,
        expected: spec.expected,
        stream: streamToConsole(),
      },
      runStreamingCommand,
    );

    if (result.code !== 0) {
      throw new Error(`${spec.displayCommand} failed with exit ${result.code}`);
    }
  }
}

function firstLine(text: string, max = 500): string {
  const line = text.trim().split(/\r?\n/)[0] ?? "";
  return line.length <= max ? line : `${line.slice(0, max)}…`;
}

async function cmdVerifyBrowser(parsed: ParsedArgs): Promise<void> {
  assertNoPositional(parsed, 2);
  assertAllowedOptions(parsed, ["task-id", "eval", "expect"]);
  const taskId = validateTaskId(requireOption(parsed, "task-id"));
  const evalScript = hasOption(parsed, "eval")
    ? requireOption(parsed, "eval")
    : undefined;
  const expectText = hasOption(parsed, "expect")
    ? requireOption(parsed, "expect")
    : undefined;
  if (expectText !== undefined && evalScript === undefined) {
    throw new Error(
      "--expect requires --eval (the expected text is compared to eval output)",
    );
  }
  const state = await loadStateForCwd(taskId);

  const statusDisplay = "deno run -A tools/dev-tool.ts status";
  const status = await runRecordedCommand(
    state,
    {
      command: Deno.execPath(),
      args: ["run", "-A", "tools/dev-tool.ts", "status"],
      cwd: state.worktree,
      displayCommand: statusDisplay,
      stream: streamToConsole(),
    },
    runStreamingCommand,
  );

  const connected = status.code === 0 &&
    /Connected to browser\./.test(status.output);
  recordAssertion(state, {
    name: "browser-connected",
    expected: "Connected to browser.",
    actual: connected
      ? "Connected to browser."
      : status.output.trim() === ""
      ? `exit ${status.code}; no output`
      : firstLine(status.output),
    passed: connected,
  });
  writeTaskState(state);

  if (!connected) {
    throw new Error(
      "browser is not connected; record UNVERIFIED in the evidence limitations and retry after 'fdh dev up' succeeds",
    );
  }

  if (evalScript === undefined) return;
  if (evalScript.trim() === "") {
    throw new Error("--eval must not be empty");
  }

  const evalDisplay = `deno run -A tools/dev-tool.ts eval ${evalScript}`;
  const evaluated = await runRecordedCommand(
    state,
    {
      command: Deno.execPath(),
      args: ["run", "-A", "tools/dev-tool.ts", "eval", evalScript],
      cwd: state.worktree,
      displayCommand: evalDisplay,
      maxOutputChars: Number.POSITIVE_INFINITY,
      stream: streamToConsole(),
    },
    runStreamingCommand,
  );
  // The eval output is always recorded verbatim. Without --expect it is never
  // turned into a passing assertion; with --expect, the recorded assertion is
  // an honest contains-check of the actual output.
  appendEvent(state, {
    timestamp: nowIso(),
    command: "browser eval output (verbatim)",
    note: evaluated.output,
    exitCode: evaluated.code,
  });
  if (expectText !== undefined) {
    const passed = evaluated.code === 0 &&
      evaluated.output.includes(expectText);
    recordAssertion(state, {
      name: "browser-eval-contains",
      expected: `eval output contains ${JSON.stringify(expectText)}`,
      actual: firstLine(evaluated.output),
      passed,
    });
  }
  writeTaskState(state);

  if (evaluated.code !== 0) {
    throw new Error(`browser eval failed with exit ${evaluated.code}`);
  }
  if (expectText !== undefined && !evaluated.output.includes(expectText)) {
    throw new Error(
      `browser eval output did not contain ${JSON.stringify(expectText)}`,
    );
  }
}

/**
 * Record a build/test run that happened outside the fdh CLI (IMP-2).
 *
 * The operator supplies the observation file and exit code; fdh pins the file
 * bytes by SHA-256, stores them under `_dist/fdh/observations/`, and adds an
 * `external-<kind>-exit-code` assertion when `--verification` is set. The
 * evidence manifest re-hashes the file and discloses the attestation limits.
 */
async function cmdRecord(parsed: ParsedArgs): Promise<void> {
  assertNoPositional(parsed, 1);
  assertAllowedOptions(parsed, [
    "task-id",
    "command",
    "exit-code",
    "observation-file",
    "cwd",
    "operator",
    "verification",
    "attested-at",
  ]);
  const taskId = validateTaskId(requireOption(parsed, "task-id"));
  const state = await loadStateForCwd(taskId);

  const exitCodeRaw = requireOption(parsed, "exit-code");
  const exitCode = Number(exitCodeRaw);
  if (!Number.isSafeInteger(exitCode)) {
    throw new Error(`--exit-code must be an integer, got ${exitCodeRaw}`);
  }

  const cwd = hasOption(parsed, "cwd")
    ? requireOption(parsed, "cwd")
    : state.worktree;
  if (!path.isAbsolute(cwd)) {
    throw new Error(`--cwd must be an absolute path, got ${cwd}`);
  }

  const verification = hasOption(parsed, "verification")
    ? requireOption(parsed, "verification") as ExternalVerification
    : undefined;

  const result = await recordExternalOperation(state, {
    command: requireOption(parsed, "command"),
    cwd,
    exitCode,
    observationFile: requireOption(parsed, "observation-file"),
    operator: requireOption(parsed, "operator"),
    verification,
    attestedAt: hasOption(parsed, "attested-at")
      ? requireOption(parsed, "attested-at")
      : undefined,
  });

  console.log(JSON.stringify({
    taskId: state.taskId,
    operation: result.operation,
    assertion: result.assertion ?? null,
  }));
}

/**
 * Record one independent-review receipt for the current PR head commit.
 *
 * The CLI is still local-only: it writes the receipt JSON under
 * `<worktree>/_dist/fdh/reviews/` and prints the exact comment body. The agent
 * (or human) posts that body to the PR; the `fdh-trusted-review-gate` workflow parses
 * the marker and checks distinct reviewers at the PR head.
 */
async function cmdReviewRecord(parsed: ParsedArgs): Promise<void> {
  assertNoPositional(parsed, 2);
  assertAllowedOptions(parsed, [
    "task-id",
    "reviewer",
    "model",
    "commit",
    "verdict",
    "scope",
    "tier",
    "blocking",
  ]);
  const taskId = validateTaskId(requireOption(parsed, "task-id"));
  const state = await loadStateForCwd(taskId);

  const verdict = requireOption(parsed, "verdict") as ReviewVerdict;
  if (!(REVIEW_VERDICTS as readonly string[]).includes(verdict)) {
    throw new Error(
      `--verdict must be one of ${REVIEW_VERDICTS.join("|")}, got ${
        JSON.stringify(verdict)
      }`,
    );
  }
  const tier = requireOption(parsed, "tier") as ReviewTier;
  if (!(REVIEW_TIERS as readonly string[]).includes(tier)) {
    throw new Error(
      `--tier must be one of ${REVIEW_TIERS.join("|")}, got ${
        JSON.stringify(tier)
      }`,
    );
  }

  let blocking = false;
  if (hasOption(parsed, "blocking")) {
    const raw = requireOption(parsed, "blocking");
    if (raw !== "true" && raw !== "false") {
      throw new Error(`--blocking must be true or false, got ${raw}`);
    }
    blocking = raw === "true";
  }

  const receipt: ReviewReceipt = {
    schemaVersion: FDH_REVIEW_RECEIPT_SCHEMA_VERSION,
    reviewer: requireOption(parsed, "reviewer"),
    model: requireOption(parsed, "model"),
    commit: requireOption(parsed, "commit").toLowerCase(),
    verdict,
    blocking,
    scope: requireOption(parsed, "scope"),
    tier,
  };
  // Validate against the same commit the receipt claims: the workflow later
  // checks it against the actual PR head SHA.
  const validated = validateReceipt(receipt, receipt.commit, {
    requireMergeable: false,
  });

  const reviewsDir = path.join(fdhDir(state.worktree), "reviews");
  await Deno.mkdir(reviewsDir, { recursive: true });
  // One file per reviewer and head: the gate needs two distinct reviewers at
  // the same commit, so their local receipts must not overwrite each other.
  const receiptPath = path.join(
    reviewsDir,
    receiptFileName(taskId, validated.commit, validated.reviewer),
  );
  await Deno.writeTextFile(
    receiptPath,
    `${JSON.stringify(validated, null, 2)}\n`,
  );

  const commentBody = `<!-- ${FDH_REVIEW_RECEIPT_MARKER} ${
    JSON.stringify(validated)
  } -->`;
  console.log(JSON.stringify({
    taskId: state.taskId,
    receiptPath,
    receipt: validated,
    commentBody,
  }));
}

async function cmdEvidencePublish(parsed: ParsedArgs): Promise<void> {
  assertNoPositional(parsed, 2);
  assertAllowedOptions(parsed, ["task-id", "pr", "out", "repo"]);
  const taskId = validateTaskId(requireOption(parsed, "task-id"));
  const pr = requireInteger(parsed, "pr", 1);
  const repoOption = hasOption(parsed, "repo")
    ? validateRepoSlug(requireOption(parsed, "repo"))
    : undefined;
  const state = await loadStateForCwd(taskId);
  const repo = repoOption ?? repoSlugFromRemote(
    await defaultGitRunner(state.worktree, ["remote", "get-url", "origin"]),
  );
  const outPath = resolveEvidenceOut(
    fdhDir(state.worktree),
    state.worktree,
    requireOption(parsed, "out"),
  );
  assertNoSecretReferences(state);
  // Platform QA results count only at this commit (KAN-146), the same one
  // the comment is bound to.
  const commit = (await defaultGitRunner(state.worktree, ["rev-parse", "HEAD"]))
    .trim();
  let manifest;
  try {
    manifest = await buildEvidenceManifest(state, { head: commit });
  } catch (error) {
    if (error instanceof EvidenceValidationError) {
      printValidationErrors(error.errors);
      Deno.exit(1);
    }
    throw error;
  }
  const errors = validateEvidenceManifest(manifest);
  if (errors.length > 0) {
    printValidationErrors(errors);
    Deno.exit(1);
  }
  const uncommitted = (await defaultGitRunner(state.worktree, [
    "status",
    "--porcelain",
  ])).trim() !== "";
  const { body, binding } = await evidenceCommentBody(manifest, {
    repo,
    taskId,
    pr,
    commit,
    uncommitted,
    builtAt: nowIso(),
  });
  // The comment carries the manifest as base64; the plain copy next to it
  // is what the agent reads before posting.
  const reviewPath = await writeEvidenceOutputs(
    outPath,
    manifestText(manifest),
    body,
  );
  appendEvent(state, {
    timestamp: nowIso(),
    command: "evidence publish",
    note: `PR #${pr} at ${commit}: ${outPath} (sha256 ${binding.sha256})`,
    exitCode: 0,
  });
  writeTaskState(state);
  console.log(JSON.stringify({
    ...binding,
    out: outPath,
    review: reviewPath,
    chars: body.length,
    next:
      `read ${reviewPath}; if it holds nothing sensitive: gh pr comment ${pr} --body-file ${outPath}`,
  }));
}

async function cmdEvidenceTrace(parsed: ParsedArgs): Promise<void> {
  assertNoPositional(parsed, 2);
  assertAllowedOptions(parsed, ["pr", "repo", "require-merged"]);
  const pr = requireInteger(parsed, "pr", 1);
  const requireMergedRaw = hasOption(parsed, "require-merged")
    ? requireOption(parsed, "require-merged")
    : undefined;
  if (requireMergedRaw !== undefined && requireMergedRaw !== "true") {
    throw new Error("--require-merged takes only the value true");
  }
  const repo = hasOption(parsed, "repo")
    ? validateRepoSlug(requireOption(parsed, "repo"))
    : repoSlugFromRemote(
      await defaultGitRunner(Deno.cwd(), ["remote", "get-url", "origin"]),
    );
  const report = await traceEvidence(repo, pr, undefined, {
    requireMerged: requireMergedRaw === "true",
  });
  console.log(JSON.stringify(report));
  if (!report.complete) {
    throw new Error(`PR #${pr}: ${report.problems.join("; ")}`);
  }
}

async function cmdEvidence(parsed: ParsedArgs): Promise<void> {
  assertNoPositional(parsed, 1);
  assertAllowedOptions(parsed, ["task-id", "out"]);
  const taskId = validateTaskId(requireOption(parsed, "task-id"));
  const state = await loadStateForCwd(taskId);
  const outPath = resolveEvidenceOut(
    fdhDir(state.worktree),
    state.worktree,
    requireOption(parsed, "out"),
  );
  assertNotPublishOutput(outPath);

  assertNoSecretReferences(state);

  appendEvent(state, {
    timestamp: nowIso(),
    command: "evidence",
    note: `building manifest at ${outPath}`,
    exitCode: 0,
  });
  writeTaskState(state);

  const head = (await defaultGitRunner(state.worktree, ["rev-parse", "HEAD"]))
    .trim();
  let manifest;
  try {
    manifest = await buildEvidenceManifest(state, { head });
  } catch (error) {
    if (error instanceof EvidenceValidationError) {
      printValidationErrors(error.errors);
      Deno.exit(1);
    }
    throw error;
  }

  const errors = validateEvidenceManifest(manifest);
  if (errors.length > 0) {
    printValidationErrors(errors);
    Deno.exit(1);
  }

  const written = await writeEvidenceManifest(outPath, manifest);
  console.log(JSON.stringify({
    taskId: state.taskId,
    out: written.path,
    bytes: written.bytes,
    state: manifest.envelope.taskStatus.state,
    assertions: manifest.assertions.length,
    limitations: manifest.limitations.length,
  }));
}

function requireInteger(
  parsed: ParsedArgs,
  name: string,
  min: number,
): number {
  const raw = requireOption(parsed, name);
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min) {
    throw new Error(`--${name} must be an integer >= ${min}, got ${raw}`);
  }
  return value;
}

function optionalInteger(
  parsed: ParsedArgs,
  name: string,
  min: number,
): number | undefined {
  return hasOption(parsed, name)
    ? requireInteger(parsed, name, min)
    : undefined;
}

const JOB_SUBCOMMANDS = [
  "start",
  "exec",
  "status",
  "wait",
  "reconcile",
  "intent",
  "confirm",
  "resolve",
  "cancel",
] as const;
type JobSubcommand = (typeof JOB_SUBCOMMANDS)[number];

type ExtSubcommand =
  | "link"
  | "observe"
  | "plan"
  | "start"
  | "done"
  | "resolve"
  | "poll";

async function cmdExt(parsed: ParsedArgs, sub: ExtSubcommand): Promise<void> {
  assertNoPositional(parsed, 2);
  const allowed: Record<ExtSubcommand, string[]> = {
    link: ["task-id", "jira", "pr", "branch"],
    observe: [
      "task-id",
      "ref",
      "field",
      "value",
      "version",
      "event-id",
      "deleted",
    ],
    plan: ["task-id"],
    start: ["task-id", "key", "agent", "op", "target"],
    done: ["task-id", "key", "epoch", "agent", "outcome"],
    resolve: ["task-id", "link", "field", "keep"],
    poll: ["task-id", "repo"],
  };
  assertAllowedOptions(parsed, allowed[sub]);
  const taskId = validateTaskId(requireOption(parsed, "task-id"));
  // Validate every option before anything is read or written.
  const optional = (name: string) =>
    hasOption(parsed, name) ? requireOption(parsed, name) : undefined;
  switch (sub) {
    case "link": {
      const jira = requireOption(parsed, "jira");
      parseRef(`jira:${jira}`);
      const pr = optionalInteger(parsed, "pr", 1);
      const branch = optional("branch");
      const state = await loadStateForCwd(taskId);
      const link = await withExtLedger(
        state.worktree,
        taskId,
        (ledger) => upsertLink(ledger, jira, pr, branch),
      );
      console.log(JSON.stringify({ link }));
      return;
    }
    case "observe": {
      const deletedRaw = optional("deleted");
      if (deletedRaw !== undefined && deletedRaw !== "true") {
        throw new Error("--deleted takes only the value true");
      }
      const deleted = deletedRaw === "true";
      if (deleted && hasOption(parsed, "value")) {
        throw new Error("--deleted true takes no --value");
      }
      if (!deleted && !hasOption(parsed, "value")) {
        throw new Error("--value is required unless --deleted true");
      }
      const input = {
        ref: requireOption(parsed, "ref"),
        field: requireOption(parsed, "field"),
        value: deleted ? null : requireOption(parsed, "value"),
        version: requireOption(parsed, "version"),
        eventId: optional("event-id"),
        deleted,
      };
      validateObservation(input);
      const state = await loadStateForCwd(taskId);
      const result = await withExtLedger(
        state.worktree,
        taskId,
        (ledger) => ingestObservation(ledger, input),
      );
      console.log(
        JSON.stringify({ ref: input.ref, field: input.field, result }),
      );
      return;
    }
    case "plan": {
      const state = await loadStateForCwd(taskId);
      console.log(JSON.stringify({
        plan: await planExt(state.worktree, taskId),
        fields: FIELD_RULES.map((r) => ({
          field: r.field,
          owner: r.owner,
          mirror: r.mirror,
          order: r.order,
          retry: r.retry,
          note: r.note,
        })),
      }));
      return;
    }
    case "start": {
      const key = requireOption(parsed, "key");
      const agent = requireOption(parsed, "agent");
      const op = optional("op") ?? "external";
      if (!INTENT_OPS.includes(op as IntentOp)) {
        throw new Error(`--op must be one of ${INTENT_OPS.join("|")}`);
      }
      const target = optional("target");
      const state = await loadStateForCwd(taskId);
      const result = await startExtOp(
        state,
        key,
        agent,
        op as IntentOp,
        target,
      );
      console.log(JSON.stringify(result));
      return;
    }
    case "done": {
      const key = requireOption(parsed, "key");
      const epoch = requireInteger(parsed, "epoch", 1);
      const agent = requireOption(parsed, "agent");
      const outcome = requireOption(parsed, "outcome");
      if (outcome !== "succeeded" && outcome !== "failed") {
        throw new Error("--outcome must be succeeded or failed");
      }
      const state = await loadStateForCwd(taskId);
      const op = await finishExtOp(state, { key, epoch, agent, outcome });
      console.log(JSON.stringify({ op }));
      return;
    }
    case "poll": {
      const repo = optional("repo");
      if (repo !== undefined) validateRepoSlug(repo);
      const state = await loadStateForCwd(taskId);
      const slug = repo ??
        repoSlugFromRemote(
          await defaultGitRunner(state.worktree, [
            "remote",
            "get-url",
            "origin",
          ]),
        );
      const { observed, errors } = await pollAndIngest(
        state.worktree,
        taskId,
        slug,
      );
      console.log(JSON.stringify({ repo: slug, observed, errors }));
      if (errors.length > 0) {
        throw new Error(
          `${errors.length} linked PR(s) could not be polled: ${
            errors.map((e) => `${e.ref}: ${e.error}`).join("; ")
          }`,
        );
      }
      return;
    }
    case "resolve": {
      const link = requireOption(parsed, "link");
      const field = requireOption(parsed, "field");
      const keep = requireOption(parsed, "keep");
      if (keep !== "mirror" && keep !== "owner") {
        throw new Error("--keep must be mirror or owner");
      }
      const state = await loadStateForCwd(taskId);
      await withExtLedger(
        state.worktree,
        taskId,
        (ledger) => resolveField(ledger, link, field, keep),
      );
      console.log(JSON.stringify({ link, field, kept: keep }));
      return;
    }
  }
}

/** Platform step inputs, with the payload and target hashes fixed now. */
async function platformStepOptions(
  parsed: ParsedArgs,
): Promise<PlatformStepOptions> {
  const platform = parsePlatform(requireOption(parsed, "platform"));
  const targetFile = path.resolve(requireOption(parsed, "target"));
  const payloadFile = path.resolve(requireOption(parsed, "payload"));
  payloadKindFor(platform, payloadFile);
  const evalScript = hasOption(parsed, "eval")
    ? requireOption(parsed, "eval")
    : undefined;
  const expect = hasOption(parsed, "expect")
    ? requireOption(parsed, "expect")
    : undefined;
  if (expect !== undefined && evalScript === undefined) {
    throw new Error("--expect needs --eval");
  }
  const sha256 = async (file: string) =>
    encodeHex(await crypto.subtle.digest("SHA-256", await Deno.readFile(file)));
  return {
    platform,
    targetFile,
    targetSha256: await sha256(targetFile),
    payloadFile,
    payloadSha256: await sha256(payloadFile),
    evalScript,
    expect,
    startUrl: hasOption(parsed, "start-url")
      ? validateStartUrl(requireOption(parsed, "start-url"))
      : undefined,
  };
}

async function cmdJob(parsed: ParsedArgs, sub: JobSubcommand): Promise<void> {
  assertNoPositional(parsed, 2);
  const allowed: Record<JobSubcommand, string[]> = {
    start: [
      "task-id",
      "step",
      "phase",
      "lease-ttl-ms",
      "max-attempts",
      "platform",
      "target",
      "payload",
      "eval",
      "expect",
      "start-url",
    ],
    exec: ["task-id", "job-id", "epoch"],
    status: ["task-id", "job-id"],
    wait: ["task-id", "job-id", "timeout-ms"],
    reconcile: ["task-id"],
    intent: ["task-id", "op", "target", "agent", "lease-ttl-ms"],
    confirm: ["task-id", "job-id", "epoch", "agent", "outcome"],
    resolve: ["task-id", "job-id", "resolution", "agent", "note"],
    cancel: ["task-id", "job-id", "reason"],
  };
  assertAllowedOptions(parsed, allowed[sub]);
  const taskId = validateTaskId(requireOption(parsed, "task-id"));
  // Validate every option before anything is read or written.
  const jobId = hasOption(parsed, "job-id")
    ? validateJobId(requireOption(parsed, "job-id"))
    : undefined;
  const needJob = sub !== "start" && sub !== "status" &&
    sub !== "reconcile" && sub !== "intent";
  if (needJob && jobId === undefined) {
    throw new Error(`job ${sub} requires --job-id`);
  }
  const state = await loadStateForCwd(taskId);

  switch (sub) {
    case "start": {
      const step = requireOption(parsed, "step");
      if (step !== "build" && step !== "test" && step !== "platform") {
        throw new Error(
          `--step must be build, test or platform, got ${JSON.stringify(step)}`,
        );
      }
      const platformOnly = [
        "platform",
        "target",
        "payload",
        "eval",
        "expect",
        "start-url",
      ];
      if (step !== "platform") {
        const extra = platformOnly.find((name) => hasOption(parsed, name));
        if (extra !== undefined) {
          throw new Error(`--${extra} applies to --step platform only`);
        }
      }
      const platform = step === "platform"
        ? await platformStepOptions(parsed)
        : undefined;
      if (platform !== undefined) {
        const active = activePlatformJobs(
          state.worktree,
          taskId,
          platform.platform,
        );
        if (active.length > 0) {
          throw new Error(
            `platform job ${
              active.join(", ")
            } of this task is not finished on ${platform.platform}; wait for it or cancel it first`,
          );
        }
      }
      const phase = step === "build"
        ? parseBuildPhase(
          hasOption(parsed, "phase")
            ? requireOption(parsed, "phase")
            : undefined,
        )
        : undefined;
      if (step !== "build" && hasOption(parsed, "phase")) {
        throw new Error("--phase applies to --step build only");
      }
      // 3 s at least: a respawn's stop and executor start take ~1-2 s.
      const leaseTtlMs = optionalInteger(parsed, "lease-ttl-ms", 3_000);
      const maxAttempts = optionalInteger(parsed, "max-attempts", 1);
      // Same W-04 guard as 'verify build': no source build under this
      // worktree's running dev browser.
      if (phase !== undefined) {
        try {
          await assertSourceBuildAllowed(state.worktree, phase);
        } catch (error) {
          appendEvent(state, {
            timestamp: nowIso(),
            command: error instanceof DevGuardRefusalError
              ? refusedBuildEventCommand(phase)
              : guardFailedBuildEventCommand(phase),
            note: error instanceof Error ? error.message : String(error),
            exitCode: 1,
          });
          writeTaskState(state);
          throw error;
        }
      }
      const job = await startStepJob({
        state,
        kind: step,
        phase,
        platform,
        leaseTtlMs,
        maxAttempts,
      });
      console.log(JSON.stringify(summarizeJob(job)));
      return;
    }
    case "exec": {
      const epoch = requireInteger(parsed, "epoch", 1);
      const outcome = await runExecutorProcess(
        state.worktree,
        taskId,
        jobId!,
        epoch,
      );
      console.log(JSON.stringify({ jobId, epoch, outcome }));
      return;
    }
    case "status":
    case "reconcile": {
      const ids = jobId !== undefined
        ? [jobId]
        : listJobIds(state.worktree, taskId);
      const reports = await reconcileTaskJobs({ state, jobIds: ids });
      console.log(JSON.stringify({
        reconciled: reports,
        jobs: ids.map((id) => {
          try {
            return summarizeJob(readJob(state.worktree, taskId, id));
          } catch (error) {
            return {
              jobId: id,
              error: error instanceof Error ? error.message : String(error),
            };
          }
        }),
      }));
      const failed = reports.filter((r) => r.error !== undefined);
      if (failed.length > 0) {
        throw new Error(
          `${failed.length} job(s) could not be reconciled: ${
            failed.map((r) => `${r.jobId}: ${r.error}`).join("; ")
          }`,
        );
      }
      return;
    }
    case "wait": {
      const timeoutMs = optionalInteger(parsed, "timeout-ms", 0) ?? 3_600_000;
      const job = await waitForJob({
        state,
        jobId: jobId!,
        timeoutMs,
        onError: (message) => console.error(`[fdh] reconcile: ${message}`),
      });
      console.log(JSON.stringify(summarizeJob(job)));
      if (job.state !== "succeeded") {
        throw new Error(`job ${jobId} is ${job.state}`);
      }
      return;
    }
    case "intent": {
      const op = requireOption(parsed, "op");
      if (!INTENT_OPS.includes(op as IntentOp)) {
        throw new Error(
          `--op must be one of ${INTENT_OPS.join("|")}, got ${
            JSON.stringify(op)
          }`,
        );
      }
      const target = requireOption(parsed, "target");
      const agent = requireOption(parsed, "agent");
      const leaseTtlMs = optionalInteger(parsed, "lease-ttl-ms", 1_000);
      const job = await startIntent(
        state,
        op as IntentOp,
        target,
        agent,
        leaseTtlMs,
      );
      console.log(JSON.stringify(summarizeJob(job)));
      return;
    }
    case "confirm": {
      const epoch = requireInteger(parsed, "epoch", 1);
      const agent = requireOption(parsed, "agent");
      const outcome = requireOption(parsed, "outcome");
      if (outcome !== "succeeded" && outcome !== "failed") {
        throw new Error(
          `--outcome must be succeeded or failed, got ${
            JSON.stringify(outcome)
          }`,
        );
      }
      const { job, value } = await confirmJob(
        state,
        jobId!,
        epoch,
        agent,
        outcome,
      );
      console.log(JSON.stringify({ ...summarizeJob(job), confirm: value }));
      if (!value.applied) {
        throw new Error(`confirm not applied: ${value.reason}`);
      }
      return;
    }
    case "resolve": {
      const resolution = requireOption(parsed, "resolution");
      if (
        resolution !== "succeeded" && resolution !== "failed" &&
        resolution !== "retry"
      ) {
        throw new Error(
          `--resolution must be succeeded, failed or retry, got ${
            JSON.stringify(resolution)
          }`,
        );
      }
      const note = hasOption(parsed, "note")
        ? requireOption(parsed, "note")
        : "";
      const agent = hasOption(parsed, "agent")
        ? requireOption(parsed, "agent")
        : undefined;
      const job = await resolveAndApprove(
        state,
        jobId!,
        resolution as Resolution,
        note,
        agent,
      );
      console.log(JSON.stringify(summarizeJob(job)));
      return;
    }
    case "cancel": {
      const reason = hasOption(parsed, "reason")
        ? requireOption(parsed, "reason")
        : "";
      const { job, reports } = await cancelAndSettle(state, jobId!, reason);
      console.log(
        JSON.stringify({ ...summarizeJob(job), reconciled: reports }),
      );
      const failed = reports.filter((r) => r.error !== undefined);
      if (failed.length > 0) {
        throw new Error(
          `job ${jobId} is ${job.state}, but reconciling it failed: ${
            failed.map((r) => r.error).join("; ")
          }`,
        );
      }
      return;
    }
  }
}

async function main(argv: string[]): Promise<void> {
  // Intercept RAW argv: the generic parser below collapses duplicate options.
  // Neither this module nor the QA CLI imports the collector for help/invalid.
  if (argv[0] === "auth") {
    const { runWorkspaceAuthCli } = await import(
      "./src/fdh_workspace_auth_cli.ts"
    );
    const result = await runWorkspaceAuthCli(argv);
    console.log(result.stdout);
    Deno.exit(result.exitCode);
  }
  if (argv[0] === "platform-qa") {
    const { runPlatformQaCli } = await import("./src/fdh_platform_qa.ts");
    const result = await runPlatformQaCli(argv.slice(1));
    console.log(result.stdout);
    Deno.exit(result.exitCode);
  }
  if (argv[0] === "qa") {
    const { runQaCli } = await import("./src/fdh_qa_cli.ts");
    const result = await runQaCli(argv);
    console.log(result.stdout);
    Deno.exit(result.exitCode);
  }
  const parsed = parseArgv(argv);
  if (
    parsed.flags.has("help") || parsed.positional.length === 0 ||
    parsed.positional[0] === "help"
  ) {
    console.log(HELP);
    return;
  }

  const [group, sub] = parsed.positional;
  switch (group) {
    case "task":
      if (sub === "start") return await cmdTaskStart(parsed);
      if (sub === "resume") return await cmdTaskResume(parsed);
      if (sub === "prepare") return await cmdTaskPrepare(parsed);
      throw new Error(`unknown task command ${JSON.stringify(sub ?? "")}`);
    case "dev":
      if (sub === "up") return await runDevCommand(parsed, "up");
      if (sub === "down") return await runDevCommand(parsed, "down");
      throw new Error(`unknown dev command ${JSON.stringify(sub ?? "")}`);
    case "verify":
      if (sub === "build") return await runVerify(parsed, "build");
      if (sub === "test") return await runVerify(parsed, "test");
      if (sub === "browser") return await cmdVerifyBrowser(parsed);
      throw new Error(`unknown verify command ${JSON.stringify(sub ?? "")}`);
    case "evidence":
      if (sub === "publish") return await cmdEvidencePublish(parsed);
      if (sub === "trace") return await cmdEvidenceTrace(parsed);
      assertNoPositional(parsed, 1);
      return await cmdEvidence(parsed);
    case "record":
      return await cmdRecord(parsed);
    case "quota":
      if (
        sub === "claim" || sub === "stop" || sub === "resume" ||
        sub === "pending" || sub === "approve" || sub === "release" ||
        sub === "status"
      ) {
        return await cmdQuota(parsed, sub);
      }
      throw new Error(`unknown quota command ${JSON.stringify(sub ?? "")}`);
    case "gui":
      if (sub === "claim" || sub === "end" || sub === "status") {
        return await cmdGui(parsed, sub);
      }
      throw new Error(`unknown gui command ${JSON.stringify(sub ?? "")}`);
    case "secrets":
      if (sub === "check" || sub === "status") {
        return await cmdSecrets(parsed, sub);
      }
      throw new Error(`unknown secrets command ${JSON.stringify(sub ?? "")}`);
    case "job":
      if (JOB_SUBCOMMANDS.includes(sub as JobSubcommand)) {
        return await cmdJob(parsed, sub as JobSubcommand);
      }
      throw new Error(`unknown job command ${JSON.stringify(sub ?? "")}`);
    case "ext":
      if (
        sub === "link" || sub === "observe" || sub === "plan" ||
        sub === "start" || sub === "done" || sub === "resolve" ||
        sub === "poll"
      ) {
        return await cmdExt(parsed, sub);
      }
      throw new Error(`unknown ext command ${JSON.stringify(sub ?? "")}`);
    case "review":
      if (sub === "record") return await cmdReviewRecord(parsed);
      throw new Error(`unknown review command ${JSON.stringify(sub ?? "")}`);
    default:
      throw new Error(`unknown command ${JSON.stringify(group)}`);
  }
}

main(Deno.args)
  .then(() => Deno.exit(0))
  .catch((error: unknown) => {
    console.error(
      `[fdh] ${error instanceof Error ? error.message : String(error)}`,
    );
    Deno.exit(1);
  });
