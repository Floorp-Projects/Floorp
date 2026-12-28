// SPDX-License-Identifier: MPL-2.0

import * as path from "@std/path";
import { PATHS, PROJECT_ROOT } from "./defines.ts";
import {
  createSymlink,
  exists,
  Logger,
  runCommandChecked,
  safeRemove,
} from "./utils.ts";
import { writeBuildid2 } from "./update.ts";
import { packagedQaEnabled, registerPackagedQa } from "./packaged_qa_build.ts";

const logger = new Logger("builder");

function errorToMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Get the full path to the deno executable.
 * This ensures we can find deno even if PATH resolution is problematic.
 */
function getDenoPath(): string {
  // First, check if DENO_EXECUTABLE_PATH is set (by CI/CD)
  const envPath = Deno.env.get("DENO_EXECUTABLE_PATH");
  if (envPath) {
    logger.debug(`Using Deno executable from DENO_EXECUTABLE_PATH: ${envPath}`);
    return envPath;
  }

  // Otherwise, use Deno.execPath() which gives us the current deno executable
  const denoPath = Deno.execPath();
  logger.debug(`Using Deno executable from Deno.execPath(): ${denoPath}`);
  return denoPath;
}

export function packageVersion(): string {
  const pkgPath = path.join(PROJECT_ROOT, "package.json");
  const content = Deno.readTextFileSync(pkgPath);
  return JSON.parse(content).version;
}

type CommandTuple = readonly [readonly string[], string];

export function runInParallel(commands: CommandTuple[]): void {
  const results = commands.map(([cmd, dir]) => {
    logger.info(`Running \`${cmd.join(" ")}\` in \`${dir}\``);
    // Use runCommandChecked (sync) to capture stdout/stderr concisely in Deno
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

export async function run(
  mode = "dev",
  buildid2: string,
  options: { machineVersion?: string } = {},
): Promise<void> {
  await Promise.resolve();
  const buildMode = mode.trim().toLowerCase();
  const packagedQa = packagedQaEnabled(
    buildMode,
    Deno.env.get("FLOORP_PACKAGED_QA"),
    Deno.env.get("FLOORP_QA_TEST_MODULES"),
  );
  const usePackagedAssets = buildMode === "production" || buildMode === "stage";
  logger.info(`Building features with mode=${buildMode}`);

  if (
    buildMode !== "dev" &&
    buildMode !== "test" &&
    !usePackagedAssets
  ) {
    throw new Error(
      `Unsupported build mode: ${mode}. Allowed: dev, test, stage, production`,
    );
  }

  // Ensure buildid2 is written to the expected path so other tools can read it.
  try {
    writeBuildid2(PATHS.buildid2, buildid2);
  } catch (error: unknown) {
    logger.error(`Failed to write buildid2: ${errorToMessage(error)}`);
  }

  const version = options.machineVersion ?? packageVersion();
  const deno = getDenoPath(); // Get the full path to deno executable

  const devCommands: CommandTuple[] = [
    [
      [deno, "task", "build", `--env.MODE=${buildMode}`],
      path.join(PROJECT_ROOT, "bridge/startup"),
    ],
    [
      [
        deno,
        "task",
        "build",
        `--env.__BUILDID2__=${buildid2}`,
        `--env.__VERSION2__=${version}`,
      ],
      path.join(PROJECT_ROOT, "bridge/loader-modules"),
    ],
    [
      [
        deno,
        "run",
        "-A",
        path.join(PROJECT_ROOT, "tools/vite-build.ts"),
        "--base",
        "chrome://noraneko/content",
      ],
      path.join(PROJECT_ROOT, "bridge/loader-features"),
    ],
    [
      [
        deno,
        "run",
        "-A",
        path.join(PROJECT_ROOT, "tools/vite-build.ts"),
        "--config",
        "vite.config.ts",
        "--base",
        "chrome://noraneko-pages-aboutdialog/content",
      ],
      path.join(PROJECT_ROOT, "browser-features/pages-aboutDialog"),
    ],
  ];

  const prodCommands: CommandTuple[] = [
    [
      [
        deno,
        "task",
        "build",
        `--env.MODE=${packagedQa ? "test-packaged" : buildMode}`,
      ],
      path.join(PROJECT_ROOT, "bridge/startup"),
    ],
    [
      [
        deno,
        "run",
        "-A",
        path.join(PROJECT_ROOT, "tools/vite-build.ts"),
        "--base",
        "chrome://noraneko/content",
      ],
      path.join(PROJECT_ROOT, "bridge/loader-features"),
    ],

    // Converted app builds
    [
      [
        deno,
        "run",
        "-A",
        path.join(PROJECT_ROOT, "tools/vite-build.ts"),
        "--config",
        "vite.config.ts",
        "--base",
        "chrome://noraneko-newtab/content",
      ],
      path.join(PROJECT_ROOT, "browser-features/pages-newtab"),
    ],
    [
      [
        deno,
        "run",
        "-A",
        path.join(PROJECT_ROOT, "tools/vite-build.ts"),
        "--config",
        "vite.config.ts",
        "--base",
        "chrome://noraneko-settings/content",
      ],
      path.join(PROJECT_ROOT, "browser-features/pages-settings"),
    ],
    [
      [
        deno,
        "run",
        "-A",
        path.join(PROJECT_ROOT, "tools/vite-build.ts"),
        "--config",
        "vite.config.ts",
        "--base",
        "chrome://noraneko-welcome/content",
      ],
      path.join(PROJECT_ROOT, "browser-features/pages-welcome"),
    ],
    [
      [
        deno,
        "run",
        "-A",
        path.join(PROJECT_ROOT, "tools/vite-build.ts"),
        "--config",
        "vite.config.ts",
        "--base",
        "chrome://noraneko-notes/content",
      ],
      path.join(PROJECT_ROOT, "browser-features/pages-notes"),
    ],
    [
      [
        deno,
        "run",
        "-A",
        path.join(PROJECT_ROOT, "tools/vite-build.ts"),
        "--config",
        "vite.config.ts",
        "--base",
        "chrome://noraneko-modal-child/content",
      ],
      path.join(PROJECT_ROOT, "browser-features/pages-modal-child"),
    ],

    [
      [
        deno,
        "run",
        "-A",
        path.join(PROJECT_ROOT, "tools/vite-build.ts"),
        "--config",
        "vite.config.ts",
        "--base",
        "chrome://noraneko-profile-manager/content",
      ],
      path.join(PROJECT_ROOT, "browser-features/pages-profile-manager"),
    ],

    [
      [
        deno,
        "run",
        "-A",
        path.join(PROJECT_ROOT, "tools/vite-build.ts"),
        "--config",
        "vite.config.ts",
        "--base",
        "chrome://noraneko-pages-aboutdialog/content",
      ],
      path.join(PROJECT_ROOT, "browser-features/pages-aboutDialog"),
    ],

    [
      [
        deno,
        "task",
        "build",
        `--env.__BUILDID2__=${buildid2}`,
        `--env.__VERSION2__=${version}`,
      ],
      path.join(PROJECT_ROOT, "bridge/loader-modules"),
    ],
    // [
    //   [
    //     deno,
    //     "run",
    //     "-A",
    //     "vite",
    //     "build",
    //     "--base",
    //     "chrome://noraneko-settings/content",
    //   ],
    //   path.join(PROJECT_ROOT, "src/ui/settings"),
    // ],
  ];

  if (buildMode === "dev" || buildMode === "test") {
    runInParallel(devCommands);
  } else {
    runInParallel(prodCommands);
    if (packagedQa) {
      const loaderDirectory = path.join(PROJECT_ROOT, "bridge/loader-features");
      runInParallel([[
        [
          deno,
          "run",
          "-A",
          "vite",
          "build",
          "--config",
          "vite.packaged-test.config.ts",
        ],
        loaderDirectory,
      ]]);
      registerPackagedQa(path.join(loaderDirectory, "_dist"));
    }
  }

  if (usePackagedAssets) {
    const mounts: Array<[string, string]> = [
      ["content", "bridge/loader-features/_dist"],
      ["startup", "bridge/startup/_dist"],
      ["skin", "browser-features/skin"],
      ["resource", "bridge/loader-modules/_dist"],
      ["pages-newtab", "browser-features/pages-newtab/_dist"],
      ["pages-settings", "browser-features/pages-settings/_dist"],
      ["pages-welcome", "browser-features/pages-welcome/_dist"],
      ["pages-notes", "browser-features/pages-notes/_dist"],
      ["pages-modal-child", "browser-features/pages-modal-child/_dist"],
      ["pages-profile-manager", "browser-features/pages-profile-manager/_dist"],
      ["pages-aboutDialog", "browser-features/pages-aboutDialog/_dist"],
    ];

    const dirPath = "_dist/noraneko";
    try {
      if (exists(dirPath)) {
        safeRemove(dirPath);
      }
    } catch {
      // ignore cleanup errors before creating the dist directory
    }
    Deno.mkdirSync(dirPath);

    for (const [subdir, target] of mounts) {
      const linkPath = path.resolve(dirPath, subdir);
      const targetPath = path.resolve(target);
      try {
        if (exists(linkPath)) {
          safeRemove(linkPath);
        }
      } catch {
        // ignore
      }

      try {
        createSymlink(linkPath, targetPath);
      } catch (error: unknown) {
        logger.warn(
          `Failed to create symlink ${linkPath} -> ${targetPath}: ${
            errorToMessage(error)
          }`,
        );
      }
    }
  }

  logger.success("Build complete.");
}
