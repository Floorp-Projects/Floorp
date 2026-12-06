// SPDX-License-Identifier: MPL-2.0

/**
 * Node.js dependency step of the FDH local setup (IMP-5).
 *
 * Kept apart from `setup.ts` on purpose: feature compilation now requires the
 * pnpm-owned workspace dependency tree, while this module must remain loadable
 * in a fresh worktree before that tree exists. `fdh task prepare` runs this
 * step first and only then loads `setup.ts`; when this step had to install,
 * the prepare continues in a new process so the child observes the finished
 * dependency state (W-05).
 *
 * This module must not import anything that resolves an npm package.
 */

import * as path from "@std/path";
import { PATHS } from "./defines.ts";
import { exists, runCommandChecked } from "./utils.ts";

export type PrepareStatus =
  | "already"
  | "prepared"
  | "removed"
  | "missing"
  | "ci-skip";

export interface PrepareDepsOptions {
  projectRoot?: string;
  nodeModulesDir?: string;
  /** Caller-recorded CI flag; falls back to a permission-safe `Deno.env` read. */
  isCI?: boolean;
  /** DI: returns the install command exit code (tests pass a fake). */
  runInstall?: () => number;
}

export interface PrepareDepsResult {
  status: PrepareStatus;
  nodeModulesDir: string;
  /** Whether this call actually ran the install command. */
  installed: boolean;
  isCI: boolean;
}

function envFlag(name: string): boolean {
  try {
    return Deno.env.get(name) === "true";
  } catch {
    // Tests run without --allow-env; treat an unreadable flag as not-CI.
    return false;
  }
}

/** Representative root package installed by the pnpm workspace toolchain. */
export function fflatePresent(nodeModulesDir: string): boolean {
  return exists(path.join(nodeModulesDir, "fflate", "package.json"));
}

function runPnpmInstall(projectRoot: string): number {
  const explicitPnpm = Deno.env.get("PNPM_EXECUTABLE");
  if (explicitPnpm) {
    return runCommandChecked(
      explicitPnpm,
      ["install", "--frozen-lockfile"],
      projectRoot,
    ).code;
  }

  const explicitCorepack = Deno.env.get("COREPACK_EXECUTABLE");
  const corepack = explicitCorepack ?? "corepack";
  let pinnedPnpmAvailable = false;
  try {
    const probe = runCommandChecked(corepack, [
      "pnpm",
      "--version",
    ], projectRoot);
    if (explicitCorepack && !probe.success) {
      throw new Error(
        `Configured Corepack failed to start pnpm: ${probe.stderr.trim()}`,
      );
    }
    pinnedPnpmAvailable = probe.success;
  } catch (error: unknown) {
    if (explicitCorepack || !(error instanceof Deno.errors.NotFound)) {
      throw error;
    }
  }
  if (pinnedPnpmAvailable) {
    return runCommandChecked(
      corepack,
      ["pnpm", "install", "--frozen-lockfile"],
      projectRoot,
    ).code;
  }
  return runCommandChecked(
    "pnpm",
    ["install", "--frozen-lockfile"],
    projectRoot,
  ).code;
}

export function prepareDeps(
  options: PrepareDepsOptions = {},
): PrepareDepsResult {
  const projectRoot = options.projectRoot ?? PATHS.root;
  const nodeModulesDir = options.nodeModulesDir ??
    path.join(projectRoot, "node_modules");
  const isCI = options.isCI ?? envFlag("CI");
  if (isCI) {
    return { status: "ci-skip", nodeModulesDir, installed: false, isCI };
  }
  if (fflatePresent(nodeModulesDir)) {
    return { status: "already", nodeModulesDir, installed: false, isCI };
  }
  const runInstall = options.runInstall ?? (() => runPnpmInstall(projectRoot));
  const code = runInstall();
  if (code !== 0) {
    throw new Error(`pnpm install failed with exit ${code}.`);
  }
  if (!fflatePresent(nodeModulesDir)) {
    throw new Error(
      `pnpm install completed but ${
        path.join(nodeModulesDir, "fflate")
      } is missing.`,
    );
  }
  return { status: "prepared", nodeModulesDir, installed: true, isCI };
}
