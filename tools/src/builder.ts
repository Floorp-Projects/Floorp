// SPDX-License-Identifier: MPL-2.0

import * as path from "@std/path";
import { PATHS, PROJECT_ROOT } from "./defines.ts";
import { Logger, runCommandChecked } from "./utils.ts";
import { writeBuildid2 } from "./update.ts";

const logger = new Logger("builder");

function errorToMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function nodeExecutable(): string {
  return Deno.env.get("NODE_EXECUTABLE") ?? "node";
}

export function packageVersion(): string {
  const pkgPath = path.join(PROJECT_ROOT, "package.json");
  const content = Deno.readTextFileSync(pkgPath);
  return JSON.parse(content).version;
}

type CommandTuple = readonly [readonly string[], string];

/** Run command tuples sequentially and include child output in failures. */
export function runInParallel(commands: CommandTuple[]): void {
  const results = commands.map(([cmd, dir]) => {
    logger.info(`Running \`${cmd.join(" ")}\` in \`${dir}\``);
    const res = runCommandChecked(cmd[0], cmd.slice(1), dir);
    return {
      success: res.code === 0,
      cmd,
      dir,
      out: res.stdout,
      err: res.stderr,
    };
  });

  for (const res of results) {
    if (!res.success) {
      throw new Error(
        `Build command \`${
          res.cmd.join(" ")
        }\` in \`${res.dir}\` failed\nSTDOUT:\n${res.out}\nSTDERR:\n${res.err}`,
      );
    }
  }
}

/**
 * Build browser feature assets through the Node.js compiler entry point.
 *
 * The Deno process remains responsible only for orchestration: validating the
 * mode, writing the launch-visible build ID, spawning Node, and surfacing the
 * result. Component compilation must not invoke Deno tasks from here.
 */
export async function run(mode = "dev", buildid2: string): Promise<void> {
  await Promise.resolve();
  const buildMode = mode.trim().toLowerCase();
  if (
    buildMode !== "dev" && buildMode !== "test" &&
    buildMode !== "stage" && buildMode !== "production"
  ) {
    throw new Error(
      `Unsupported build mode: ${mode}. Allowed: dev, test, stage, production`,
    );
  }

  logger.info(`Building features with Node.js mode=${buildMode}`);
  try {
    writeBuildid2(PATHS.buildid2, buildid2);
  } catch (error: unknown) {
    logger.error(`Failed to write buildid2: ${errorToMessage(error)}`);
  }

  const result = runCommandChecked(
    nodeExecutable(),
    [
      path.join(PROJECT_ROOT, "tools/node-build.ts"),
      "--mode",
      buildMode,
      "--buildid2",
      buildid2,
      "--version",
      packageVersion(),
    ],
    PROJECT_ROOT,
  );

  if (result.stdout.trim()) console.log(result.stdout.trimEnd());
  if (result.stderr.trim()) console.error(result.stderr.trimEnd());
  if (!result.success) {
    throw new Error(`Node.js feature build failed with exit ${result.code}`);
  }

  logger.success("Build complete.");
}
