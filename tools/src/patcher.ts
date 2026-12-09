// SPDX-License-Identifier: MPL-2.0

import * as path from "@std/path";
import { exists, Logger, runCommandChecked, safeRemove } from "./utils.ts";
import { BIN_DIR, PLATFORM } from "./defines.ts";

const logger = new Logger("patcher");

// Git for Windows cannot open files beyond MAX_PATH unless long path support
// is enabled explicitly. Runtime staging directories add a UUID to the final
// install path, so patch application must not depend on the user's global
// core.longpaths setting.
const GIT_LONGPATH_ARGS = ["-c", "core.longpaths=true"];

const PATCHES_DIR = "tools/patches";
const PATCHES_TMP = "_dist/bin/applied_patches";
const PLATFORM_PATCH_SUFFIX_RE = /\.(darwin|linux|windows)\.patch$/;

function binDir(): string {
  return BIN_DIR;
}

export function patchAppliesToCurrentPlatform(filename: string): boolean {
  const match = filename.match(PLATFORM_PATCH_SUFFIX_RE);
  if (!match) return true;
  return match[1] === PLATFORM;
}

function listPatchFiles(patchesDir = PATCHES_DIR): string[] {
  if (!exists(patchesDir)) return [];
  return Array.from(Deno.readDirSync(patchesDir))
    .map((entry) => entry.name)
    .filter((name) =>
      name.endsWith(".patch") && patchAppliesToCurrentPlatform(name)
    )
    .sort();
}

function gitInitialized(dir: string): boolean {
  return exists(path.join(dir, ".git"));
}

export function initializeBinGit(): void {
  const dir = binDir();
  if (gitInitialized(dir)) {
    logger.info("Git repository is already initialized in _dist/bin.");
    return;
  }
  logger.info("Initializing Git repository in _dist/bin.");
  Deno.mkdirSync(dir, { recursive: true });
  Deno.writeTextFileSync(
    path.join(dir, ".gitignore"),
    [
      "./noraneko-devdir/*",
      "./browser/chrome/browser/res/activity-stream/data/content/abouthomecache/*",
    ].join("\n"),
  );

  let res = runCommandChecked("git", ["init"], dir);
  if (!res.success) throw new Error("Failed to initialize git repo");

  res = runCommandChecked("git", ["add", "."], dir);
  if (!res.success) throw new Error("Failed to add files to git repo");

  res = runCommandChecked("git", ["commit", "-m", "initialize"], dir);
  if (!res.success) throw new Error("Failed to commit initial state");

  logger.success("Git repository initialization complete.");
}

export function patchRecordMatches(
  appliedPatchesDir: string,
  patchesDir = PATCHES_DIR,
): boolean {
  if (!exists(patchesDir)) return true;
  if (!exists(appliedPatchesDir)) return false;

  const patchesDirFiles = listPatchFiles(patchesDir);
  const patchesTmpFiles = Array.from(Deno.readDirSync(appliedPatchesDir))
    .map((e) => e.name)
    .filter((name) => patchAppliesToCurrentPlatform(name))
    .sort();

  if (JSON.stringify(patchesDirFiles) !== JSON.stringify(patchesTmpFiles)) {
    return false;
  }

  for (const patch of patchesDirFiles) {
    const patchInDir = Deno.readTextFileSync(path.join(patchesDir, patch));
    const patchInTmp = Deno.readTextFileSync(
      path.join(appliedPatchesDir, patch),
    );
    if (patchInDir !== patchInTmp) return false;
  }

  return true;
}

export function patchNeeded(): boolean {
  if (!exists(PATCHES_DIR)) return false;
  return !patchRecordMatches(PATCHES_TMP, PATCHES_DIR);
}

export interface ApplyPatchesToTreeOptions {
  targetDir: string;
  appliedPatchesDir: string;
  patchesDir?: string;
  runCommand?: typeof runCommandChecked;
}

export function applyPatchesToTree(options: ApplyPatchesToTreeOptions): void {
  const patchesDir = options.patchesDir ?? PATCHES_DIR;
  const runCommandImpl = options.runCommand ?? runCommandChecked;
  logger.info("Applying new patches.");
  Deno.mkdirSync(options.appliedPatchesDir, { recursive: true });
  let aborted = false;
  for (const patch of listPatchFiles(patchesDir)) {
    const patchPath = path.join(patchesDir, patch);
    logger.info(`Applying patch: ${patchPath}`);
    const patchSnapshot = Deno.readFileSync(patchPath);
    const snapshotPath = Deno.makeTempFileSync({
      prefix: "floorp-patch-",
      suffix: ".patch",
    });
    try {
      Deno.writeFileSync(snapshotPath, patchSnapshot);
      const result = runCommandImpl(
        "git",
        [
          ...GIT_LONGPATH_ARGS,
          "apply",
          "--reject",
          "--whitespace=fix",
          "--unsafe-paths",
          "--directory",
          options.targetDir,
          snapshotPath,
        ],
        undefined,
      );
      if (result.success) {
        try {
          Deno.writeFileSync(
            path.join(options.appliedPatchesDir, patch),
            patchSnapshot,
          );
        } catch (error) {
          const message = error instanceof Error
            ? error.message
            : String(error);
          logger.warn(`Failed to copy patch to tmp: ${message}`);
          aborted = true;
        }
      } else {
        logger.warn(`Failed to apply patch: ${patchPath}`);
        logger.warn(result.stderr);
        aborted = true;
      }
    } finally {
      safeRemove(snapshotPath);
    }
  }
  if (aborted) throw new Error("Patch failed: aborted");
  logger.success("All patches applied successfully.");
}

export function applyPatches(): void {
  if (!patchNeeded()) {
    logger.info("No patches needed to apply.");
    return;
  }

  // Reverse previously applied patches if any
  if (exists(PATCHES_TMP)) {
    logger.info("Reversing previously applied patches.");
    let reverseIsAborted = false;
    const entries = Array.from(Deno.readDirSync(PATCHES_TMP))
      .map((e) => e.name)
      .filter((name) => patchAppliesToCurrentPlatform(name))
      .sort();
    for (const patch of entries) {
      const patchPath = path.join(PATCHES_TMP, patch);
      const result = runCommandChecked(
        "git",
        [
          ...GIT_LONGPATH_ARGS,
          "apply",
          "-R",
          "--reject",
          "--whitespace=fix",
          "--unsafe-paths",
          "--directory",
          binDir(),
          patchPath,
        ],
        undefined,
      );
      if (!result.success) {
        logger.warn(`Failed to reverse patch: ${patchPath}`);
        logger.warn(result.stderr);
        reverseIsAborted = true;
      }
    }
    if (reverseIsAborted) throw new Error("Reverse Patch Failed: aborted");
    try {
      safeRemove(PATCHES_TMP);
    } catch {
      // ignore
    }
  }

  applyPatchesToTree({
    targetDir: binDir(),
    appliedPatchesDir: PATCHES_TMP,
  });
}

export function createPatches(): void {
  initializeBinGit();

  const dir = binDir();
  const stdoutRes = runCommandChecked("git", ["diff", "--name-only"], dir);
  if (!stdoutRes.success) throw new Error("Failed to get changed files");

  const changedFiles = stdoutRes.stdout
    .split("\n")
    .filter((f: string) => f.trim().length > 0);

  if (changedFiles.length === 0) {
    logger.info("No changes detected.");
    return;
  }

  Deno.mkdirSync(PATCHES_DIR, { recursive: true });

  for (const file of changedFiles) {
    const diffRes = runCommandChecked("git", ["diff", file], dir);
    if (!diffRes.success) {
      logger.warn(`Failed to create patch for: ${file}`);
      logger.warn(diffRes.stderr);
      continue;
    }

    const modifiedDiff = diffRes.stdout
      .replace(/^--- a\//gm, "--- ./")
      .replace(/^\+\+\+ b\//gm, "+++ ./")
      .trim() + "\n";

    const patchName = file.replace(/\//g, "-").replace(/\.[^\/.]+$/, "") +
      ".patch";
    const patchPath = path.join(PATCHES_DIR, patchName);
    Deno.writeTextFileSync(patchPath, modifiedDiff);
    logger.info(`Created/Updated patch: ${patchPath}`);
  }
}

export function run(action = "apply"): void {
  switch (action) {
    case "apply":
      applyPatches();
      break;
    case "create":
      createPatches();
      break;
    case "init":
      initializeBinGit();
      break;
    default:
      logger.error(`Unknown patcher action: ${action}`);
  }
}
