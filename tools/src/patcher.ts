// SPDX-License-Identifier: MPL-2.0

import * as path from "@std/path";
import { exists, Logger, runCommandChecked, safeRemove } from "./utils.ts";
import { BIN_DIR, PLATFORM } from "./defines.ts";

const logger = new Logger("patcher");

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

function listPatchFiles(): string[] {
  if (!exists(PATCHES_DIR)) return [];
  return Array.from(Deno.readDirSync(PATCHES_DIR))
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

export function patchNeeded(): boolean {
  if (!exists(PATCHES_DIR)) return false;
  if (!exists(PATCHES_TMP)) return true;

  const patchesDirFiles = listPatchFiles();
  const patchesTmpFiles = Array.from(Deno.readDirSync(PATCHES_TMP))
    .map((e) => e.name)
    .filter((name) => patchAppliesToCurrentPlatform(name))
    .sort();

  if (JSON.stringify(patchesDirFiles) !== JSON.stringify(patchesTmpFiles)) {
    return true;
  }

  for (const patch of patchesDirFiles) {
    const patchInDir = Deno.readTextFileSync(path.join(PATCHES_DIR, patch));
    const patchInTmp = Deno.readTextFileSync(path.join(PATCHES_TMP, patch));
    if (patchInDir !== patchInTmp) return true;
  }

  return false;
}

// Reverse dependencies in the opposite order to installation. Git applies
// each file atomically across its hunks unless --reject is requested.
export function reverseCachedPatches(
  cache: string,
  runGit = runCommandChecked,
): void {
  const entries = Array.from(Deno.readDirSync(cache))
    .map((e) => e.name)
    .filter((name) => patchAppliesToCurrentPlatform(name))
    .sort().reverse();
  for (const patch of entries) {
    const patchPath = path.join(cache, patch);
    const result = runGit(
      "git",
      [
        "apply",
        "-R",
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
      throw new Error("Reverse Patch Failed: aborted");
    }
    // A later failure must not leave this patch recorded as installed.
    Deno.removeSync(patchPath);
  }
}

export function applyPatches(): void {
  if (!patchNeeded()) {
    logger.info("No patches needed to apply.");
    return;
  }

  // Reverse previously applied patches if any
  if (exists(PATCHES_TMP)) {
    logger.info("Reversing previously applied patches.");
    reverseCachedPatches(PATCHES_TMP);
    try {
      safeRemove(PATCHES_TMP);
    } catch {
      // ignore
    }
  }

  // Apply new patches
  logger.info("Applying new patches.");
  Deno.mkdirSync(PATCHES_TMP, { recursive: true });
  let aborted = false;
  for (const patch of listPatchFiles()) {
    const patchPath = path.join(PATCHES_DIR, patch);
    logger.info(`Applying patch: ${patchPath}`);
    const result = runCommandChecked(
      "git",
      [
        "apply",
        "--whitespace=fix",
        "--unsafe-paths",
        "--directory",
        binDir(),
        patchPath,
      ],
      undefined,
    );
    if (result.success) {
      try {
        Deno.copyFileSync(patchPath, path.join(PATCHES_TMP, patch));
        // deno-lint-ignore no-explicit-any
      } catch (e: any) {
        logger.warn(`Failed to copy patch to tmp: ${e?.message ?? e}`);
        aborted = true;
      }
    } else {
      logger.warn(`Failed to apply patch: ${patchPath}`);
      logger.warn(result.stderr);
      aborted = true;
    }
  }
  if (aborted) throw new Error("Patch failed: aborted");
  logger.success("All patches applied successfully.");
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
