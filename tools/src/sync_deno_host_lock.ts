// SPDX-License-Identifier: MPL-2.0
//
// Synchronize QA3's isolated Deno host inputs (tools/qa3/deno-host-imports.json
// and tools/qa3/deno-host.lock) from the repository root deno.json and deno.lock.
//
// Keeps QA3's JSR-only host test environment aligned with the strict contract
// enforced by tools/qa3/source.py (`validate_deno_inputs`) when dependencies are
// updated (e.g. via Renovate `postUpgradeTasks` in renovate.json).
//
// CLI usage (from repository root):
//   deno run --allow-read --allow-write tools/src/sync_deno_host_lock.ts

import { join } from "@std/path";

export const DENO_HOST_IMPORT_KEYS = [
  "@std/assert",
  "@std/cli",
  "@std/fs",
  "@std/path",
] as const;

export interface DenoHostImports {
  imports: Record<string, string>;
}

export interface DenoHostLock {
  version: string;
  specifiers: Record<string, string>;
  jsr: Record<string, unknown>;
}

export interface DenoHostArtifacts {
  hostImports: DenoHostImports;
  hostLock: DenoHostLock;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Derive QA3's isolated Deno host import map and JSR-only lockfile from the
 * repository root `deno.json` and `deno.lock`.
 */
export function buildDenoHostArtifacts(
  repoConfig: unknown,
  repoLock: unknown,
): DenoHostArtifacts {
  if (!isPlainObject(repoConfig) || !isPlainObject(repoConfig.imports)) {
    throw new Error("missing repository Deno config imports");
  }

  const hostImports: Record<string, string> = {};
  for (const key of DENO_HOST_IMPORT_KEYS) {
    const value = repoConfig.imports[key];
    if (typeof value !== "string" || !value.startsWith("jsr:@std/")) {
      throw new Error(
        `host import "${key}" must remain a jsr:@std/ specifier in deno.json`,
      );
    }
    hostImports[key] = value;
  }

  if (
    !isPlainObject(repoLock) ||
    typeof repoLock.version !== "string" ||
    !isPlainObject(repoLock.specifiers) ||
    !isPlainObject(repoLock.jsr)
  ) {
    throw new Error("missing repository Deno lockfile fields (version/specifiers/jsr)");
  }

  const specifiers: Record<string, string> = {};
  for (const [key, value] of Object.entries(repoLock.specifiers)) {
    if (!key.startsWith("jsr:")) {
      continue;
    }
    if (typeof value !== "string") {
      throw new Error(`expected string specifier for "${key}" in deno.lock`);
    }
    specifiers[key] = value;
  }

  return {
    hostImports: { imports: hostImports },
    hostLock: {
      version: repoLock.version,
      specifiers,
      jsr: repoLock.jsr,
    },
  };
}

/**
 * Read `deno.json` and `deno.lock` from `repoRoot` and write synchronized QA3
 * host inputs to `tools/qa3/deno-host-imports.json` and `tools/qa3/deno-host.lock`.
 */
export async function syncDenoHostLock(repoRoot: string): Promise<void> {
  const [rawConfig, rawLock] = await Promise.all([
    Deno.readTextFile(join(repoRoot, "deno.json")),
    Deno.readTextFile(join(repoRoot, "deno.lock")),
  ]);

  const { hostImports, hostLock } = buildDenoHostArtifacts(
    JSON.parse(rawConfig),
    JSON.parse(rawLock),
  );

  await Promise.all([
    Deno.writeTextFile(
      join(repoRoot, "tools", "qa3", "deno-host-imports.json"),
      `${JSON.stringify(hostImports, null, 2)}\n`,
    ),
    Deno.writeTextFile(
      join(repoRoot, "tools", "qa3", "deno-host.lock"),
      `${JSON.stringify(hostLock, null, 2)}\n`,
    ),
  ]);
}

if (import.meta.main) {
  await syncDenoHostLock(Deno.cwd());
}
