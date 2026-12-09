// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import * as path from "@std/path";
import { strToU8, zipSync } from "fflate";
import {
  copyDebugMacAppFromMountedDmg,
  debugRuntimeArchiveName,
  filterRuntimeEntries,
  type InitializerRunDependencies,
  installDebugRuntime,
  installLocalRuntime,
  installLockedRuntime,
  LOCAL_RUNTIME_MARKER,
  localRuntimeArtifactFormat,
  type LocalRuntimeMarker,
  type LocalRuntimeOperations,
  type LockedReleaseMetadata,
  lockedReleasePublicDownloadUrl,
  type LockedRuntimeOperations,
  materializeLocalRuntimeArtifact,
  type NativeRuntimeTarget,
  pickRuntimeEntry,
  prepareDebugMacInfoPlist,
  resolveNativeRuntimeTarget,
  run,
  runtimeLayoutFor,
  scoreRuntimeEntry,
  selectDebugRuntimeEntry,
  validateLockedRuntimeArtifact,
  validateLockedRuntimeReleaseMetadata,
} from "./initializer.ts";
import type { RuntimeArtifact, RuntimeLock } from "./runtime_lock.ts";
import { applyPatchesToTree } from "./patcher.ts";

// --- filterRuntimeEntries ---

Deno.test(
  "filterRuntimeEntries returns empty array for null/undefined data",
  () => {
    assertEquals(filterRuntimeEntries({}), []);
    assertEquals(filterRuntimeEntries({ data: undefined }), []);
    assertEquals(
      filterRuntimeEntries({ data: null as unknown as undefined }),
      [],
    );
  },
);

Deno.test("filterRuntimeEntries filters out non-file entries", () => {
  const index = {
    data: [
      { type: "file", name: "artifact.zip" },
      { type: "directory", name: "somedir" },
      { type: "file", name: "" },
      { type: "file", name: "another.tar.xz" },
    ],
  };
  const result = filterRuntimeEntries(index);
  assertEquals(result.length, 2);
  assertEquals(result[0].name, "artifact.zip");
  assertEquals(result[1].name, "another.tar.xz");
});

Deno.test("filterRuntimeEntries handles entries with missing name", () => {
  const index = {
    data: [
      { type: "file" } as unknown as { type: string; name: string },
      { type: "file", name: "valid.zip" },
    ],
  };
  const result = filterRuntimeEntries(index);
  assertEquals(result.length, 1);
  assertEquals(result[0].name, "valid.zip");
});

// --- scoreRuntimeEntry ---

Deno.test("scoreRuntimeEntry gives platform points for windows keyword", () => {
  const score = scoreRuntimeEntry("floorp-windows-x86_64-artifact.zip", {
    platform: "windows",
    architecture: "x86_64",
    filename: "test.zip",
    format: "zip",
  });
  // "windows" matches both "windows" and "win" keywords (50+50=100),
  // "x86_64" matches "x86_64" keyword (40), artifact bonus (5), .zip bonus (5)
  assertEquals(score, 150);
});

Deno.test("scoreRuntimeEntry gives platform points for darwin keyword", () => {
  const score = scoreRuntimeEntry("floorp-macos-universal.dmg", {
    platform: "darwin",
    architecture: "universal",
    filename: "test.dmg",
    format: "dmg",
  });
  // "macos" matches both "macos" and "mac" keywords (50+50=100),
  // "universal" matches "universal" keyword (40) = 140
  assertEquals(score, 140);
});

Deno.test("scoreRuntimeEntry gives zero for unmatched entry", () => {
  const score = scoreRuntimeEntry("readme.txt", {
    platform: "linux",
    architecture: "x86_64",
    filename: "test.tar.xz",
    format: "tar.xz",
  });
  assertEquals(score, 0);
});

Deno.test("scoreRuntimeEntry adds bonus for .zip extension", () => {
  const withZip = scoreRuntimeEntry("windows-x86_64.zip", {
    platform: "windows",
    architecture: "x86_64",
    filename: "test.zip",
    format: "zip",
  });
  const withoutZip = scoreRuntimeEntry("windows-x86_64.tar", {
    platform: "windows",
    architecture: "x86_64",
    filename: "test.zip",
    format: "zip",
  });
  assert(withZip > withoutZip, "zip extension should add bonus points");
});

Deno.test("scoreRuntimeEntry adds bonus for artifact keyword", () => {
  const withArtifact = scoreRuntimeEntry("linux-artifact.tar", {
    platform: "linux",
    architecture: "x86_64",
    filename: "test.tar.xz",
    format: "tar.xz",
  });
  const withoutArtifact = scoreRuntimeEntry("linux-build.tar", {
    platform: "linux",
    architecture: "x86_64",
    filename: "test.tar.xz",
    format: "tar.xz",
  });
  assert(withArtifact > withoutArtifact, "artifact keyword should add bonus");
});

// --- pickRuntimeEntry ---

Deno.test("pickRuntimeEntry picks the highest-scored entry", () => {
  const entries = [
    { type: "file", name: "readme.txt" },
    { type: "file", name: "floorp-windows-x86_64-artifact.zip" },
    { type: "file", name: "floorp-linux-x86_64.tar.xz" },
  ];
  const picked = pickRuntimeEntry(entries, {
    platform: "windows",
    architecture: "x86_64",
    filename: "test.zip",
    format: "zip",
  });
  assertEquals(picked.name, "floorp-windows-x86_64-artifact.zip");
});

Deno.test("pickRuntimeEntry throws when entries array is empty", () => {
  assertThrows(
    () =>
      pickRuntimeEntry([], {
        platform: "windows",
        architecture: "x86_64",
        filename: "test.zip",
        format: "zip",
      }),
    Error,
    "No runtime artifacts available",
  );
});

Deno.test("pickRuntimeEntry returns first entry when no strong match", () => {
  const entries = [
    { type: "file", name: "unknown-file.dat" },
    { type: "file", name: "other-file.dat" },
  ];
  const picked = pickRuntimeEntry(entries, {
    platform: "linux",
    architecture: "aarch64",
    filename: "test.tar.xz",
    format: "tar.xz",
  });
  assertEquals(picked.name, "unknown-file.dat");
});

Deno.test("Debug Runtime selection requires the exact FTP platform bundle", () => {
  const entries = [
    {
      type: "file",
      name: "linux-x86_64-artifacts.zip",
      size: 10,
      hash: "a".repeat(64),
    },
    {
      type: "file",
      name: "windows-x86_64-artifacts.zip",
      size: 11,
      hash: "b".repeat(64),
    },
  ];
  const archive = {
    filename: "floorp-linux-x86_64-moz-artifact.tar.xz",
    format: "tar.xz" as const,
    platform: "linux" as const,
    architecture: "x86_64" as const,
  };
  assertEquals(debugRuntimeArchiveName(archive), "linux-x86_64-artifacts.zip");
  assertEquals(selectDebugRuntimeEntry(entries, archive), entries[0]);
  assertThrows(
    () =>
      selectDebugRuntimeEntry(
        entries.filter((entry) => entry.name !== "linux-x86_64-artifacts.zip"),
        archive,
      ),
    Error,
    "Expected exactly one Debug Runtime FTP asset",
  );
});

const MAIN_SHA256 = "1".repeat(64);
const COMPANION_SHA256 = "2".repeat(64);

function lockedArtifact(): RuntimeArtifact {
  return {
    platform: "windows",
    architecture: "x86_64",
    format: "zip",
    extractionPolicy: "zip-direct-floorp",
    asset: {
      id: 101,
      name: "floorp-windows-x86_64-moz-artifact.zip",
      size: 4,
      sha256: MAIN_SHA256,
    },
    applicationIniAsset: {
      id: 102,
      name: "windows-x86_64-application-ini.zip",
      size: 3,
      sha256: COMPANION_SHA256,
    },
    version: "152.0.7",
    buildId: "20260718112318",
  };
}

function lockedMacArtifact(): RuntimeArtifact {
  return {
    platform: "macos",
    architecture: "universal",
    format: "dmg",
    extractionPolicy: "dmg-floorp-app",
    asset: {
      id: 201,
      name: "floorp-macos-universal.dmg",
      size: 4,
      sha256: MAIN_SHA256,
    },
    applicationIniAsset: {
      id: 202,
      name: "macos-universal-application-ini.zip",
      size: 3,
      sha256: COMPANION_SHA256,
    },
    version: "152.0.7",
    buildId: "20260718112318",
  };
}

function lockedRuntime(artifact = lockedArtifact()): RuntimeLock {
  return {
    schemaVersion: 1,
    source: {
      repository: "Floorp-Projects/Floorp-Runtime",
      trackingRef: "nora-test",
      ref: "daily-test",
      commit: "a".repeat(40),
      tree: "b".repeat(40),
      release: { id: 100, immutable: false },
      materials: { count: 0, totalBytes: 0, entries: [] },
      tests: {
        count: 0,
        totalTasks: 0,
        supportDependencyEdges: 0,
        entries: [],
        manifests: [],
      },
    },
    artifacts: [artifact],
  };
}

Deno.test("locked Runtime public download URLs encode locked path segments", () => {
  assertEquals(
    lockedReleasePublicDownloadUrl(
      "Floorp-Projects/Floorp-Runtime",
      "daily/test #1",
      "floorp build+#.zip",
    ),
    "https://github.com/Floorp-Projects/Floorp-Runtime/releases/download/daily%2Ftest%20%231/floorp%20build%2B%23.zip",
  );
});

Deno.test("locked Runtime public download URLs reject unsafe fields", () => {
  assertThrows(
    () => lockedReleasePublicDownloadUrl("invalid", "daily-test", "a.zip"),
    Error,
    "Invalid locked Runtime repository",
  );
  assertThrows(
    () =>
      lockedReleasePublicDownloadUrl(
        "Floorp-Projects/Floorp-Runtime",
        "..",
        "a.zip",
      ),
    Error,
    "release ref",
  );
  for (const assetName of ["", "..", "../a.zip", "dir\\a.zip"]) {
    assertThrows(
      () =>
        lockedReleasePublicDownloadUrl(
          "Floorp-Projects/Floorp-Runtime",
          "daily-test",
          assetName,
        ),
      Error,
      "plain file names",
    );
  }
});

function releaseMetadata(artifact: RuntimeArtifact): LockedReleaseMetadata {
  return {
    id: 100,
    tagName: "daily-test",
    immutable: false,
    assets: [
      {
        id: artifact.asset.id,
        name: artifact.asset.name,
        size: artifact.asset.size,
        digest: `sha256:${artifact.asset.sha256}`,
        browserDownloadUrl: "https://malicious.invalid/main",
      },
      {
        id: artifact.applicationIniAsset.id,
        name: artifact.applicationIniAsset.name,
        size: artifact.applicationIniAsset.size,
        digest: `sha256:${artifact.applicationIniAsset.sha256}`,
        browserDownloadUrl: "https://malicious.invalid/companion",
      },
    ],
  };
}

function releaseMetadataPayload(artifact: RuntimeArtifact): unknown {
  return {
    id: 100,
    tag_name: "daily-test",
    immutable: false,
    assets: [
      {
        id: artifact.asset.id,
        name: artifact.asset.name,
        size: artifact.asset.size,
        digest: `sha256:${artifact.asset.sha256}`,
        browser_download_url: "https://malicious.invalid/main",
      },
      {
        id: artifact.applicationIniAsset.id,
        name: artifact.applicationIniAsset.name,
        size: artifact.applicationIniAsset.size,
        digest: `sha256:${artifact.applicationIniAsset.sha256}`,
        browser_download_url: "https://malicious.invalid/companion",
      },
    ],
  };
}

interface FakeOperationOptions {
  nonce: string;
  digestMismatch?: boolean;
  buildIdMismatch?: boolean;
  extractionFailure?: boolean;
  missingExecutable?: boolean;
  downloadUrls?: string[];
  rename?: LockedRuntimeOperations["rename"];
  remove?: LockedRuntimeOperations["remove"];
  malformedMacInfoPlist?: boolean;
}

function fakeLockedOperations(
  artifact: RuntimeArtifact,
  options: FakeOperationOptions,
): LockedRuntimeOperations {
  return {
    fetchRelease: () => Promise.resolve(releaseMetadata(artifact)),
    download: async (url, destination) => {
      options.downloadUrls?.push(url);
      const size = url.endsWith(`/${encodeURIComponent(artifact.asset.name)}`)
        ? artifact.asset.size
        : artifact.applicationIniAsset.size;
      await Deno.writeFile(destination, new Uint8Array(size));
    },
    sha256: (filePath) => {
      if (filePath.endsWith(artifact.asset.name)) {
        return Promise.resolve(
          options.digestMismatch ? "0".repeat(64) : artifact.asset.sha256,
        );
      }
      return Promise.resolve(artifact.applicationIniAsset.sha256);
    },
    extractMain: async (_artifact, _archive, destination) => {
      if (options.extractionFailure) {
        throw new Error("injected extraction failure");
      }
      const layout = runtimeLayoutFor(destination, artifact);
      await Deno.mkdir(path.dirname(layout.applicationIni), {
        recursive: true,
      });
      await Deno.writeTextFile(
        layout.applicationIni,
        [
          "[App]",
          "Name=Floorp",
          `Version=${artifact.version}`,
          `BuildID=${
            options.buildIdMismatch ? "19990101000000" : artifact.buildId
          }`,
          "",
        ].join("\n"),
      );
      await Deno.mkdir(path.dirname(layout.executable), {
        recursive: true,
      });
      if (!options.missingExecutable) {
        await Deno.writeFile(layout.executable, new Uint8Array([1]));
        if (Deno.build.os !== "windows" && artifact.platform !== "windows") {
          await Deno.chmod(layout.executable, 0o755);
        }
      }
      if (artifact.platform === "macos") {
        const contentsRoot = path.dirname(path.dirname(layout.applicationIni));
        const stagingDeveloperPath = path.join(destination, "floorp");
        const infoPlist = options.malformedMacInfoPlist
          ? [
            '<?xml version="1.0" encoding="UTF-8"?>',
            "<plist><dict>",
            "<key>MozillaDeveloperRepoPath</key>",
            `<string>${stagingDeveloperPath}</string>`,
          ].join("\n")
          : [
            '<?xml version="1.0" encoding="UTF-8"?>',
            "<plist><dict>",
            "<key>MozillaDeveloperRepoPath</key>",
            `<string>${stagingDeveloperPath}</string>`,
            "<key>MozillaDeveloperObjPath</key>",
            `<string>${stagingDeveloperPath}</string>`,
            "</dict></plist>",
          ].join("\n");
        await Deno.writeTextFile(
          path.join(contentsRoot, "Info.plist"),
          infoPlist,
        );
      }
    },
    extractCompanion: async (_archive, destination) => {
      await Deno.writeTextFile(
        `${destination}/application.ini`,
        [
          "[App]",
          "Name=Floorp",
          `Version=${artifact.version}`,
          `BuildID=${artifact.buildId}`,
          "",
        ].join("\n"),
      );
    },
    rename: options.rename ?? ((from, to) => Deno.rename(from, to)),
    remove: options.remove ?? ((filePath) => Deno.remove(filePath)),
    nonce: () => options.nonce,
  };
}

function fakeLockedOperationsWithoutNetwork(
  artifact: RuntimeArtifact,
  options: FakeOperationOptions,
): Partial<LockedRuntimeOperations> {
  const operations = fakeLockedOperations(artifact, options);
  const {
    fetchRelease: _fetchRelease,
    download: _download,
    ...withoutNetwork
  } = operations;
  return withoutNetwork;
}

async function writeOldRuntime(binRoot: string): Promise<void> {
  await Deno.mkdir(`${binRoot}/floorp/.git`, { recursive: true });
  await Deno.mkdir(`${binRoot}/applied_patches`, { recursive: true });
  await Deno.writeTextFile(`${binRoot}/floorp/old.txt`, "old-runtime");
  await Deno.writeTextFile(`${binRoot}/floorp/.git/config`, "old-git");
  await Deno.writeTextFile(`${binRoot}/applied_patches/marker`, "old-patch");
}

interface RunProbe {
  dependencies: InitializerRunDependencies;
  calls: {
    loadLock: number;
    installLock: number;
    installDebug: number;
    savePrefs: number;
  };
}

function runProbe(): RunProbe {
  const calls = { loadLock: 0, installLock: 0, installDebug: 0, savePrefs: 0 };
  return {
    calls,
    dependencies: {
      loadLock: () => {
        calls.loadLock += 1;
        return Promise.resolve(lockedRuntime());
      },
      installLock: () => {
        calls.installLock += 1;
        return Promise.resolve();
      },
      installDebug: () => {
        calls.installDebug += 1;
        return Promise.resolve();
      },
      savePrefs: () => {
        calls.savePrefs += 1;
      },
    },
  };
}

Deno.test("run uses locked initialization by default", async () => {
  const probe = runProbe();
  await run(probe.dependencies);
  assertEquals(probe.calls, {
    loadLock: 1,
    installLock: 1,
    installDebug: 0,
    savePrefs: 1,
  });
});

Deno.test("run selects the Debug FTP initializer without loading the Release lock", async () => {
  const probe = runProbe();
  await run({ ...probe.dependencies, distribution: "debug" });
  assertEquals(probe.calls, {
    loadLock: 0,
    installLock: 0,
    installDebug: 1,
    savePrefs: 1,
  });
});

Deno.test("run ignores legacy environment and initializer hooks", async () => {
  const environmentReaders = [
    () => undefined,
    () => "1",
    () => {
      throw new Deno.errors.PermissionDenied("injected permission denial");
    },
    () => {
      throw new Deno.errors.NotCapable("injected env capability denial");
    },
  ];
  for (const readEnvironment of environmentReaders) {
    const probe = runProbe();
    let environmentReads = 0;
    let legacyRuns = 0;
    const legacyDependencies = {
      ...probe.dependencies,
      getEnv: () => {
        environmentReads += 1;
        return readEnvironment();
      },
      runLegacy: () => {
        legacyRuns += 1;
        return Promise.resolve();
      },
    };
    await run(legacyDependencies);
    assertEquals(environmentReads, 0);
    assertEquals(legacyRuns, 0);
    assertEquals(probe.calls, {
      loadLock: 1,
      installLock: 1,
      installDebug: 0,
      savePrefs: 1,
    });
  }
});

Deno.test("run does not save preferences when locked installation fails", async () => {
  const probe = runProbe();
  probe.dependencies.installLock = () => {
    probe.calls.installLock += 1;
    return Promise.reject(new Error("injected locked installation failure"));
  };
  await assertRejects(
    () => run(probe.dependencies),
    Error,
    "injected locked installation failure",
  );
  assertEquals(probe.calls, {
    loadLock: 1,
    installLock: 1,
    installDebug: 0,
    savePrefs: 0,
  });
});

Deno.test("run does not install or save when the Runtime lock fails to load", async () => {
  const probe = runProbe();
  probe.dependencies.loadLock = () => {
    probe.calls.loadLock += 1;
    return Promise.reject(new Error("injected Runtime lock load failure"));
  };
  await assertRejects(
    () => run(probe.dependencies),
    Error,
    "injected Runtime lock load failure",
  );
  assertEquals(probe.calls, {
    loadLock: 1,
    installLock: 0,
    installDebug: 0,
    savePrefs: 0,
  });
});

Deno.test("combined browser workflow does not require a Runtime opt-in", async () => {
  const workflow = await Deno.readTextFile(
    new URL(
      "../../.github/workflows/colocated_runner_test.yml",
      import.meta.url,
    ),
  );
  assertEquals(workflow.includes("FLOORP_RUNTIME_LOCKED"), false);
});

Deno.test("locked Runtime native target mapping fails closed", () => {
  assertEquals(resolveNativeRuntimeTarget("windows", "x86_64"), {
    platform: "windows",
    architecture: "x86_64",
  });
  assertEquals(resolveNativeRuntimeTarget("linux", "aarch64"), {
    platform: "linux",
    architecture: "aarch64",
  });
  assertEquals(resolveNativeRuntimeTarget("darwin", "aarch64"), {
    platform: "macos",
    architecture: "universal",
  });
  assertThrows(() => resolveNativeRuntimeTarget("windows", "aarch64"));
  assertThrows(() => resolveNativeRuntimeTarget("freebsd", "x86_64"));
});

Deno.test("debug macOS Runtime copies only the expected app from the DMG root", async () => {
  const root = await Deno.makeTempDir();
  try {
    const mountRoot = path.join(root, "mount");
    const executable = path.join(
      mountRoot,
      "Floorp.app",
      "Contents",
      "MacOS",
      "floorp",
    );
    const destinationRoot = path.join(root, "stage");
    const applicationsRoot = path.join(root, "outside-applications");
    const applicationsSentinel = path.join(applicationsRoot, "sentinel.txt");
    await Deno.mkdir(path.dirname(executable), { recursive: true });
    await Deno.mkdir(applicationsRoot);
    await Deno.writeTextFile(executable, "binary");
    await Deno.writeTextFile(applicationsSentinel, "outside");
    await Deno.symlink(
      applicationsRoot,
      path.join(mountRoot, "Applications"),
      { type: "dir" },
    );

    await copyDebugMacAppFromMountedDmg(mountRoot, destinationRoot);

    assertEquals(
      await Deno.readTextFile(
        path.join(
          destinationRoot,
          "floorp",
          "Floorp.app",
          "Contents",
          "MacOS",
          "floorp",
        ),
      ),
      "binary",
    );
    await assertRejects(() =>
      Deno.stat(path.join(destinationRoot, "floorp", "Applications"))
    );
    assertEquals(await Deno.readTextFile(applicationsSentinel), "outside");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("debug macOS Runtime plist commits final paths before staging swap", async () => {
  const root = await Deno.makeTempDir();
  try {
    const stageRoot = path.resolve(root, "runtime-debug-staging-test");
    const finalBinRoot = path.resolve(root, "dist", "bin");
    const stagingDeveloperPath = path.join(stageRoot, "floorp");
    const infoPlist = path.join(
      stageRoot,
      "floorp",
      "Floorp.app",
      "Contents",
      "Info.plist",
    );
    await Deno.mkdir(path.dirname(infoPlist), { recursive: true });
    await Deno.writeTextFile(
      infoPlist,
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        "<plist><dict>",
        "<key>MozillaDeveloperRepoPath</key>",
        `<string>${stagingDeveloperPath}</string>`,
        "<key>MozillaDeveloperObjPath</key>",
        `<string>${stagingDeveloperPath}</string>`,
        "</dict></plist>",
      ].join("\n"),
    );

    await prepareDebugMacInfoPlist(stageRoot, finalBinRoot);

    const content = await Deno.readTextFile(infoPlist);
    const finalDeveloperPath = path.join(finalBinRoot, "floorp");
    assertEquals(
      content.split(`<string>${finalDeveloperPath}</string>`).length - 1,
      2,
    );
    assertEquals(content.includes(stagingDeveloperPath), false);
    assertEquals(
      content.split("MozillaDeveloperRepoPath").length - 1,
      1,
    );
    assertEquals(
      content.split("MozillaDeveloperObjPath").length - 1,
      1,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("locked Runtime install validates then swaps and retains recovery state", async () => {
  const root = await Deno.makeTempDir();
  try {
    const artifact = lockedArtifact();
    const binRoot = `${root}/bin`;
    const profile = `${root}/profile/test`;
    await writeOldRuntime(binRoot);
    await Deno.mkdir(profile, { recursive: true });
    await Deno.writeTextFile(`${root}/marionette-port.txt`, "2828");
    await Deno.writeTextFile(`${profile}/nora-tests-control.json`, "stale");
    await Deno.writeTextFile(`${profile}/prefs.js`, "current-prefs");

    const result = await installLockedRuntime({
      lock: lockedRuntime(artifact),
      target: { platform: "windows", architecture: "x86_64" },
      binRootDir: binRoot,
      profileDir: profile,
      operations: fakeLockedOperations(artifact, { nonce: "success" }),
    });

    assertEquals(result.reused, false);
    assert(result.backupPath);
    assert(result.controlBackupPath);
    assertEquals(
      await Deno.readTextFile(`${result.backupPath}/floorp/old.txt`),
      "old-runtime",
    );
    assert(await Deno.stat(`${result.backupPath}/applied_patches/marker`));
    assert(await Deno.stat(`${result.backupPath}/floorp/.git/config`));
    const layout = runtimeLayoutFor(binRoot, artifact);
    assertEquals((await Deno.stat(layout.executable)).isFile, true);
    assertEquals(await Deno.readTextFile(layout.legacyVersionFile), "002");
    assertEquals(
      (await Deno.readTextFile(`${binRoot}/.floorp-runtime-lock.json`))
        .includes(
          artifact.buildId,
        ),
      true,
    );
    await assertRejects(() => Deno.stat(`${binRoot}/applied_patches`));
    await assertRejects(() => Deno.stat(`${binRoot}/floorp/.git`));
    assertEquals(
      await Deno.readTextFile(
        `${result.controlBackupPath}/marionette-port.txt`,
      ),
      "2828",
    );
    await assertRejects(() => Deno.stat(`${root}/marionette-port.txt`));
    assertEquals(
      await Deno.readTextFile(`${profile}/nora-tests-control.json`),
      "stale",
    );
    assertEquals(
      await Deno.readTextFile(`${profile}/prefs.js`),
      "current-prefs",
    );
    await assertRejects(() =>
      Deno.stat(
        `${result.controlBackupPath}/profile/test/nora-tests-control.json`,
      )
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("locked macOS Runtime commits only final developer paths", async () => {
  const root = await Deno.makeTempDir();
  try {
    const artifact = lockedMacArtifact();
    const binRoot = path.resolve(`${root}/bin`);
    const nonce = "mac-final-path";

    await installLockedRuntime({
      lock: lockedRuntime(artifact),
      target: { platform: "macos", architecture: "universal" },
      binRootDir: binRoot,
      profileDir: `${root}/profile/test`,
      operations: fakeLockedOperations(artifact, { nonce }),
    });

    const layout = runtimeLayoutFor(binRoot, artifact);
    const infoPlistPath = path.join(
      path.dirname(path.dirname(layout.applicationIni)),
      "Info.plist",
    );
    const content = await Deno.readTextFile(infoPlistPath);
    const finalDeveloperPath = path.join(binRoot, "floorp");
    assertEquals(
      content.split("MozillaDeveloperRepoPath").length - 1,
      1,
    );
    assertEquals(
      content.split("MozillaDeveloperObjPath").length - 1,
      1,
    );
    assertEquals(
      content.split(`<string>${finalDeveloperPath}</string>`).length - 1,
      2,
    );
    assertEquals(content.includes(`runtime-staging-${nonce}`), false);
    await assertRejects(() => Deno.stat(`${binRoot}.runtime-staging-${nonce}`));

    const noDownload = fakeLockedOperations(artifact, {
      nonce: "mac-reuse",
    });
    noDownload.download = () =>
      Promise.reject(new Error("stale macOS plist triggered replacement"));
    const reused = await installLockedRuntime({
      lock: lockedRuntime(artifact),
      target: { platform: "macos", architecture: "universal" },
      binRootDir: binRoot,
      profileDir: `${root}/profile/test`,
      operations: noDownload,
    });
    assertEquals(reused.reused, true);

    await Deno.writeTextFile(
      infoPlistPath,
      content.replace(
        `<string>${finalDeveloperPath}</string>`,
        "<string>/stale/runtime-staging-path/floorp</string>",
      ),
    );
    await assertRejects(
      () =>
        installLockedRuntime({
          lock: lockedRuntime(artifact),
          target: { platform: "macos", architecture: "universal" },
          binRootDir: binRoot,
          profileDir: `${root}/profile/test`,
          operations: noDownload,
        }),
      Error,
      "stale macOS plist triggered replacement",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("locked macOS Runtime preserves dollar replacement tokens in final developer paths", async () => {
  const root = await Deno.makeTempDir();
  try {
    const artifact = lockedMacArtifact();
    const binRoot = path.resolve(root, "$1-$&", "bin");

    await installLockedRuntime({
      lock: lockedRuntime(artifact),
      target: { platform: "macos", architecture: "universal" },
      binRootDir: binRoot,
      profileDir: path.resolve(root, "profile/test"),
      operations: fakeLockedOperations(artifact, {
        nonce: "mac-dollar-path",
      }),
    });

    const layout = runtimeLayoutFor(binRoot, artifact);
    const infoPlistPath = path.join(
      path.dirname(path.dirname(layout.applicationIni)),
      "Info.plist",
    );
    const content = await Deno.readTextFile(infoPlistPath);
    const finalDeveloperPath = path.join(binRoot, "floorp");
    const escapedFinalDeveloperPath = finalDeveloperPath.replaceAll(
      "&",
      "&amp;",
    );
    assertEquals(
      content.split(`<string>${escapedFinalDeveloperPath}</string>`).length - 1,
      2,
    );
    assertEquals(content.includes("$1-$&amp;"), true);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("locked macOS plist patch failure aborts before swap and invalidates control", async () => {
  const root = await Deno.makeTempDir();
  try {
    const artifact = lockedMacArtifact();
    const binRoot = path.resolve(`${root}/bin`);
    const profile = path.resolve(`${root}/profile/test`);
    const nonce = "mac-plist-failure";
    await writeOldRuntime(binRoot);
    await Deno.mkdir(profile, { recursive: true });
    await Deno.writeTextFile(`${root}/marionette-port.txt`, "2828");
    await Deno.writeTextFile(
      `${profile}/nora-tests-control.json`,
      "current-control",
    );
    await Deno.writeTextFile(`${profile}/prefs.js`, "current-prefs");

    await assertRejects(
      () =>
        installLockedRuntime({
          lock: lockedRuntime(artifact),
          target: { platform: "macos", architecture: "universal" },
          binRootDir: binRoot,
          profileDir: profile,
          operations: fakeLockedOperations(artifact, {
            nonce,
            malformedMacInfoPlist: true,
          }),
        }),
      Error,
      "missing its closing </dict>",
    );
    assertEquals(
      await Deno.readTextFile(`${binRoot}/floorp/old.txt`),
      "old-runtime",
    );
    assertEquals(
      await Deno.readTextFile(`${root}/marionette-port.txt`),
      "2828",
    );
    await assertRejects(() => Deno.stat(`${profile}/nora-tests-control.json`));
    assertEquals(
      await Deno.readTextFile(
        `${profile}/nora-tests-control.runtime-quarantine-${nonce}.json`,
      ),
      "current-control",
    );
    assertEquals(
      await Deno.readTextFile(`${profile}/prefs.js`),
      "current-prefs",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("locked Runtime ignores release metadata download URLs", async () => {
  const root = await Deno.makeTempDir();
  try {
    const artifact = lockedArtifact();
    const downloadUrls: string[] = [];
    const operations = fakeLockedOperations(artifact, {
      nonce: "verified-public-urls",
      downloadUrls,
    });
    operations.fetchRelease = () => {
      throw new Error("public native validation must not fetch metadata");
    };
    await installLockedRuntime({
      lock: lockedRuntime(artifact),
      target: { platform: "windows", architecture: "x86_64" },
      binRootDir: `${root}/bin`,
      profileDir: `${root}/profile/test`,
      operations,
    });
    assertEquals(
      downloadUrls.toSorted(),
      [
        `https://github.com/Floorp-Projects/Floorp-Runtime/releases/download/daily-test/${artifact.asset.name}`,
        `https://github.com/Floorp-Projects/Floorp-Runtime/releases/download/daily-test/${artifact.applicationIniAsset.name}`,
      ].toSorted(),
    );
    assertEquals(
      downloadUrls.some((url) => url.includes("malicious.invalid")),
      false,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("trusted Runtime metadata validation uses scoped optional auth", async () => {
  const artifact = lockedArtifact();
  const token = "runtime-token-value";
  let authenticated = false;
  const release = await validateLockedRuntimeReleaseMetadata({
    lock: lockedRuntime(artifact),
    githubToken: `  ${token}  `,
    fetchImpl: (input, init) => {
      assertEquals(
        String(input),
        "https://api.github.com/repos/Floorp-Projects/Floorp-Runtime/releases/100",
      );
      const headers = new Headers(init?.headers);
      assertEquals(headers.get("authorization"), `Bearer ${token}`);
      assertEquals(headers.get("accept"), "application/vnd.github+json");
      assertEquals(init?.redirect, "manual");
      authenticated = true;
      return Promise.resolve(
        new Response(JSON.stringify(releaseMetadataPayload(artifact)), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    },
  });
  assertEquals(authenticated, true);
  assertEquals(release.id, 100);

  await validateLockedRuntimeReleaseMetadata({
    lock: lockedRuntime(artifact),
    fetchImpl: (_input, init) => {
      assertEquals(new Headers(init?.headers).get("authorization"), null);
      return Promise.resolve(
        new Response(JSON.stringify(releaseMetadataPayload(artifact)), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    },
  });
});

Deno.test("trusted Runtime metadata validation fails closed on lock drift", async () => {
  const artifact = lockedArtifact();
  const lock = lockedRuntime(artifact);
  const driftCases: Array<{
    name: string;
    mutate: (release: LockedReleaseMetadata) => void;
    expectedMessage: string;
  }> = [
    {
      name: "release id",
      mutate: (release) => release.id += 1,
      expectedMessage: "release identity",
    },
    {
      name: "release tag",
      mutate: (release) => release.tagName = "other-tag",
      expectedMessage: "release identity",
    },
    {
      name: "release immutable flag",
      mutate: (release) => release.immutable = !release.immutable,
      expectedMessage: "release identity",
    },
    {
      name: "asset id",
      mutate: (release) => release.assets[0].id += 1,
      expectedMessage: "Expected exactly one GitHub release asset",
    },
    {
      name: "asset name",
      mutate: (release) => release.assets[0].name = "other.zip",
      expectedMessage: "does not match the lock",
    },
    {
      name: "asset size",
      mutate: (release) => release.assets[0].size += 1,
      expectedMessage: "does not match the lock",
    },
    {
      name: "asset digest",
      mutate: (release) => {
        release.assets[0].digest = `sha256:${"0".repeat(64)}`;
      },
      expectedMessage: "does not match the lock",
    },
  ];

  for (const driftCase of driftCases) {
    const mismatch = structuredClone(releaseMetadata(artifact));
    driftCase.mutate(mismatch);
    await assertRejects(
      () =>
        validateLockedRuntimeReleaseMetadata({
          lock,
          operations: {
            fetchRelease: () => Promise.resolve(mismatch),
          },
        }),
      Error,
      driftCase.expectedMessage,
      driftCase.name,
    );
  }
});

Deno.test("trusted Runtime metadata errors redact token and redirect URL", async () => {
  const artifact = lockedArtifact();
  const token = "runtime-secret-token";
  const signedQuery = "signed-query-secret";
  const error = await assertRejects(
    () =>
      validateLockedRuntimeReleaseMetadata({
        lock: lockedRuntime(artifact),
        githubToken: token,
        fetchImpl: () =>
          Promise.resolve(
            new Response(null, {
              status: 302,
              headers: {
                location:
                  `https://release-assets.githubusercontent.com/file?sig=${signedQuery}`,
              },
            }),
          ),
      }),
    Error,
    "Unexpected redirect",
  );
  assertEquals(error.message.includes(token), false);
  assertEquals(error.message.includes(signedQuery), false);
});

Deno.test("public Runtime downloads support direct and redirected HTTPS responses", async () => {
  const root = await Deno.makeTempDir();
  try {
    const artifact = lockedArtifact();
    const calls: Array<{ url: string; authorization: string | null }> = [];
    const destinationRoot = path.resolve(`${root}/validated`);
    await validateLockedRuntimeArtifact({
      lock: lockedRuntime(artifact),
      destinationRoot,
      target: { platform: "windows", architecture: "x86_64" },
      operations: fakeLockedOperationsWithoutNetwork(artifact, {
        nonce: "public-network",
      }),
      fetchImpl: (input, init) => {
        const url = new URL(String(input));
        const headers = new Headers(init?.headers);
        calls.push({
          url: url.toString(),
          authorization: headers.get("authorization"),
        });
        assertEquals(init?.redirect, "manual");
        if (url.hostname === "github.com") {
          if (url.pathname.endsWith(`/${artifact.asset.name}`)) {
            return Promise.resolve(
              new Response(new Uint8Array(artifact.asset.size), {
                status: 200,
              }),
            );
          }
          return Promise.resolve(
            new Response(null, {
              status: 302,
              headers: {
                location:
                  `https://release-assets.githubusercontent.com/${artifact.applicationIniAsset.name}?sig=temporary`,
              },
            }),
          );
        }
        assertEquals(url.hostname, "release-assets.githubusercontent.com");
        return Promise.resolve(
          new Response(
            new Uint8Array(artifact.applicationIniAsset.size),
            { status: 200 },
          ),
        );
      },
    });
    assertEquals(calls.length, 3);
    assertEquals(calls.every((call) => call.authorization === null), true);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("public Runtime download failures redact signed redirect URLs", async () => {
  const root = await Deno.makeTempDir();
  try {
    const artifact = lockedArtifact();
    const signedQuery = "signed-query-secret";
    const error = await assertRejects(
      () =>
        validateLockedRuntimeArtifact({
          lock: lockedRuntime(artifact),
          destinationRoot: path.resolve(`${root}/validated`),
          target: { platform: "windows", architecture: "x86_64" },
          operations: fakeLockedOperationsWithoutNetwork(artifact, {
            nonce: "public-network-error",
          }),
          fetchImpl: () =>
            Promise.resolve(
              new Response(null, {
                status: 302,
                headers: {
                  location: `http://example.invalid/file?sig=${signedQuery}`,
                },
              }),
            ),
        }),
      AggregateError,
      "after all parallel operations settled",
    );
    assertEquals(error.message.includes(signedQuery), false);
    assertEquals(error.message.includes("example.invalid"), false);
    assert(error.message.includes("must use HTTPS"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("browser CI keeps Runtime downloads tokenless", async () => {
  const workflow = await Deno.readTextFile(
    new URL(
      "../../.github/workflows/colocated_runner_test.yml",
      import.meta.url,
    ),
  );
  const nativeValidationStart = workflow.indexOf(
    "- name: Validate locked native Runtime artifact",
  );
  const browserInstallStart = workflow.indexOf(
    "- name: Install locked Runtime for browser suite",
  );
  const sourceReadStart = workflow.indexOf(
    "- name: Read locked Runtime source",
  );
  assert(nativeValidationStart >= 0);
  assert(browserInstallStart > nativeValidationStart);
  assert(sourceReadStart > browserInstallStart);
  const publicRuntimeSteps = workflow.slice(
    nativeValidationStart,
    sourceReadStart,
  );
  assertEquals(publicRuntimeSteps.includes("GITHUB_TOKEN"), false);
  assert(publicRuntimeSteps.includes("validate-native"));
  assert(publicRuntimeSteps.includes("install-native"));

  const trustedMetadataStart = workflow.indexOf(
    "- name: Validate locked Runtime release metadata",
  );
  const smokeStart = workflow.indexOf("- run: deno task test:smoke");
  assert(trustedMetadataStart >= 0);
  assert(smokeStart > trustedMetadataStart);
  const trustedMetadataStep = workflow.slice(
    trustedMetadataStart,
    smokeStart,
  );
  assert(trustedMetadataStep.includes("github.event_name != 'pull_request'"));
  assert(trustedMetadataStep.includes("FLOORP_RUNTIME_GITHUB_TOKEN"));
  assert(trustedMetadataStep.includes("validate-release-metadata"));
});

Deno.test("locked Runtime waits for all failed downloads before cleanup", async () => {
  const root = await Deno.makeTempDir();
  try {
    const artifact = lockedArtifact();
    const nonce = "download-all-settled";
    const destinationRoot = path.resolve(`${root}/validated`);
    const operations = fakeLockedOperations(artifact, { nonce });
    operations.download = (url, destination) => {
      if (url.endsWith(`/${encodeURIComponent(artifact.asset.name)}`)) {
        throw new Error("fast main download failure");
      }
      return (async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        await Deno.writeFile(
          destination,
          new Uint8Array(artifact.applicationIniAsset.size),
        );
        throw new Error("delayed companion download failure");
      })();
    };

    const error = await assertRejects(
      () =>
        validateLockedRuntimeArtifact({
          lock: lockedRuntime(artifact),
          destinationRoot,
          target: { platform: "windows", architecture: "x86_64" },
          operations,
        }),
      AggregateError,
      "after all parallel operations settled",
    );
    assert(error.message.includes("fast main download failure"));
    assert(error.message.includes("delayed companion download failure"));
    await new Promise((resolve) => setTimeout(resolve, 80));
    await assertRejects(() => Deno.stat(destinationRoot));
    await assertRejects(() =>
      Deno.stat(
        `${root}/.runtime-download-${nonce}-${artifact.asset.name}`,
      )
    );
    await assertRejects(() =>
      Deno.stat(
        `${root}/.runtime-download-${nonce}-${artifact.applicationIniAsset.name}`,
      )
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("locked Runtime waits for all failed hashes before cleanup", async () => {
  const root = await Deno.makeTempDir();
  try {
    const artifact = lockedArtifact();
    const nonce = "hash-all-settled";
    const destinationRoot = path.resolve(`${root}/validated`);
    let delayedHashObservedArchive = false;
    const operations = fakeLockedOperations(artifact, { nonce });
    operations.sha256 = (filePath) => {
      if (filePath.endsWith(artifact.asset.name)) {
        throw new Error("fast main hash failure");
      }
      return (async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        await Deno.readFile(filePath);
        delayedHashObservedArchive = true;
        throw new Error("delayed companion hash failure");
      })();
    };

    const error = await assertRejects(
      () =>
        validateLockedRuntimeArtifact({
          lock: lockedRuntime(artifact),
          destinationRoot,
          target: { platform: "windows", architecture: "x86_64" },
          operations,
        }),
      AggregateError,
      "after all parallel operations settled",
    );
    assert(error.message.includes("fast main hash failure"));
    assert(error.message.includes("delayed companion hash failure"));
    assertEquals(delayedHashObservedArchive, true);
    await assertRejects(() => Deno.stat(destinationRoot));
    await assertRejects(() =>
      Deno.stat(
        `${root}/.runtime-download-${nonce}-${artifact.asset.name}`,
      )
    );
    await assertRejects(() =>
      Deno.stat(
        `${root}/.runtime-download-${nonce}-${artifact.applicationIniAsset.name}`,
      )
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

for (
  const failure of [
    { name: "digest mismatch", digestMismatch: true },
    { name: "BuildID mismatch", buildIdMismatch: true },
    { name: "extraction failure", extractionFailure: true },
    { name: "missing executable", missingExecutable: true },
  ] as const
) {
  Deno.test(`locked Runtime ${failure.name} leaves the live tree untouched`, async () => {
    const root = await Deno.makeTempDir();
    try {
      const artifact = lockedArtifact();
      const binRoot = `${root}/bin`;
      const profile = `${root}/profile/test`;
      const nonce = failure.name.replaceAll(" ", "-");
      await writeOldRuntime(binRoot);
      await Deno.mkdir(profile, { recursive: true });
      await Deno.writeTextFile(`${root}/marionette-port.txt`, "2828");
      await Deno.writeTextFile(
        `${profile}/nora-tests-control.json`,
        "current-control",
      );
      await Deno.writeTextFile(`${profile}/prefs.js`, "current-prefs");
      await assertRejects(
        () =>
          installLockedRuntime({
            lock: lockedRuntime(artifact),
            target: { platform: "windows", architecture: "x86_64" },
            binRootDir: binRoot,
            profileDir: profile,
            operations: fakeLockedOperations(artifact, {
              nonce,
              digestMismatch: failure.digestMismatch,
              buildIdMismatch: failure.buildIdMismatch,
              extractionFailure: failure.extractionFailure,
              missingExecutable: failure.missingExecutable,
            }),
          }),
      );
      assertEquals(
        await Deno.readTextFile(`${binRoot}/floorp/old.txt`),
        "old-runtime",
      );
      assertEquals(
        await Deno.readTextFile(`${root}/marionette-port.txt`),
        "2828",
      );
      assertEquals(
        await Deno.readTextFile(
          `${profile}/nora-tests-control.runtime-quarantine-${nonce}.json`,
        ),
        "current-control",
      );
      await assertRejects(() =>
        Deno.stat(`${profile}/nora-tests-control.json`)
      );
      assertEquals(
        await Deno.readTextFile(`${profile}/prefs.js`),
        "current-prefs",
      );
      await assertRejects(() =>
        Deno.stat(`${root}/runtime-control-backup-${nonce}`)
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

Deno.test("locked Runtime control backup collision rejects without deleting preexisting recovery data", async () => {
  const root = await Deno.makeTempDir();
  try {
    const artifact = lockedArtifact();
    const binRoot = `${root}/bin`;
    const profile = `${root}/profile/test`;
    const nonce = "control-backup-collision";
    const controlBackupRoot = `${root}/runtime-control-backup-${nonce}`;
    const sentinel = `${controlBackupRoot}/recovery-sentinel`;
    await writeOldRuntime(binRoot);
    await Deno.mkdir(profile, { recursive: true });
    await Deno.mkdir(controlBackupRoot);
    await Deno.writeTextFile(sentinel, "preserve");
    await Deno.writeTextFile(`${root}/marionette-port.txt`, "2828");

    await assertRejects(
      () =>
        installLockedRuntime({
          lock: lockedRuntime(artifact),
          target: { platform: "windows", architecture: "x86_64" },
          binRootDir: binRoot,
          profileDir: profile,
          operations: fakeLockedOperations(artifact, { nonce }),
        }),
      Deno.errors.AlreadyExists,
    );
    assertEquals(await Deno.readTextFile(sentinel), "preserve");
    assertEquals(
      await Deno.readTextFile(`${root}/marionette-port.txt`),
      "2828",
    );
    assertEquals(
      await Deno.readTextFile(`${binRoot}/floorp/old.txt`),
      "old-runtime",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("locked Runtime transaction collision invalidates control without deleting recovery data", async () => {
  const root = await Deno.makeTempDir();
  try {
    const artifact = lockedArtifact();
    const binRoot = `${root}/bin`;
    const profile = `${root}/profile/test`;
    const nonce = "transaction-collision";
    const stageRoot = `${binRoot}.runtime-staging-${nonce}`;
    await writeOldRuntime(binRoot);
    await Deno.mkdir(profile, { recursive: true });
    await Deno.mkdir(stageRoot, { recursive: true });
    await Deno.writeTextFile(`${stageRoot}/recovery-sentinel`, "preserve");
    await Deno.writeTextFile(`${root}/marionette-port.txt`, "2828");
    await Deno.writeTextFile(
      `${profile}/nora-tests-control.json`,
      "current-control",
    );
    await Deno.writeTextFile(`${profile}/prefs.js`, "current-prefs");

    await assertRejects(
      () =>
        installLockedRuntime({
          lock: lockedRuntime(artifact),
          target: { platform: "windows", architecture: "x86_64" },
          binRootDir: binRoot,
          profileDir: profile,
          operations: fakeLockedOperations(artifact, { nonce }),
        }),
      Error,
      "Refusing to reuse an existing locked Runtime transaction path",
    );
    await assertRejects(() => Deno.stat(`${profile}/nora-tests-control.json`));
    assertEquals(
      await Deno.readTextFile(
        `${profile}/nora-tests-control.runtime-quarantine-${nonce}.json`,
      ),
      "current-control",
    );
    assertEquals(
      await Deno.readTextFile(`${stageRoot}/recovery-sentinel`),
      "preserve",
    );
    assertEquals(
      await Deno.readTextFile(`${binRoot}/floorp/old.txt`),
      "old-runtime",
    );
    assertEquals(
      await Deno.readTextFile(`${root}/marionette-port.txt`),
      "2828",
    );
    assertEquals(
      await Deno.readTextFile(`${profile}/prefs.js`),
      "current-prefs",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("locked Runtime swap failure restores the previous live tree", async () => {
  const root = await Deno.makeTempDir();
  try {
    const artifact = lockedArtifact();
    const binRoot = `${root}/bin`;
    const profile = `${root}/profile/test`;
    const nonce = "swap-failure";
    await writeOldRuntime(binRoot);
    await Deno.mkdir(profile, { recursive: true });
    await Deno.writeTextFile(`${root}/marionette-port.txt`, "2828");
    await Deno.writeTextFile(
      `${profile}/nora-tests-control.json`,
      "current-control",
    );
    await Deno.writeTextFile(`${profile}/prefs.js`, "current-prefs");
    const rename: LockedRuntimeOperations["rename"] = (from, to) => {
      if (
        from.endsWith(`bin.runtime-staging-${nonce}`) &&
        path.resolve(to) === path.resolve(binRoot)
      ) {
        return Promise.reject(new Error("injected swap failure"));
      }
      return Deno.rename(from, to);
    };
    await assertRejects(
      () =>
        installLockedRuntime({
          lock: lockedRuntime(artifact),
          target: { platform: "windows", architecture: "x86_64" },
          binRootDir: binRoot,
          profileDir: profile,
          operations: fakeLockedOperations(artifact, { nonce, rename }),
        }),
      Error,
      "injected swap failure",
    );
    assertEquals(
      await Deno.readTextFile(`${binRoot}/floorp/old.txt`),
      "old-runtime",
    );
    await assertRejects(() => Deno.stat(`${binRoot}.runtime-backup-${nonce}`));
    assertEquals(
      await Deno.readTextFile(`${root}/marionette-port.txt`),
      "2828",
    );
    assertEquals(
      await Deno.readTextFile(
        `${profile}/nora-tests-control.runtime-quarantine-${nonce}.json`,
      ),
      "current-control",
    );
    await assertRejects(() => Deno.stat(`${profile}/nora-tests-control.json`));
    assertEquals(
      await Deno.readTextFile(`${profile}/prefs.js`),
      "current-prefs",
    );
    await assertRejects(() =>
      Deno.stat(`${root}/runtime-control-backup-${nonce}`)
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("locked Runtime failure removes live control when quarantine rename fails", async () => {
  const root = await Deno.makeTempDir();
  try {
    const artifact = lockedArtifact();
    const binRoot = `${root}/bin`;
    const profile = `${root}/profile/test`;
    const nonce = "quarantine-fallback";
    const liveControl = path.resolve(
      `${profile}/nora-tests-control.json`,
    );
    await writeOldRuntime(binRoot);
    await Deno.mkdir(profile, { recursive: true });
    await Deno.writeTextFile(`${root}/marionette-port.txt`, "2828");
    await Deno.writeTextFile(liveControl, "current-control");
    await Deno.writeTextFile(`${profile}/prefs.js`, "current-prefs");
    const rename: LockedRuntimeOperations["rename"] = (from, to) => {
      if (path.resolve(from) === liveControl) {
        return Promise.reject(new Error("injected quarantine failure"));
      }
      return Deno.rename(from, to);
    };

    await assertRejects(
      () =>
        installLockedRuntime({
          lock: lockedRuntime(artifact),
          target: { platform: "windows", architecture: "x86_64" },
          binRootDir: binRoot,
          profileDir: profile,
          operations: fakeLockedOperations(artifact, {
            nonce,
            digestMismatch: true,
            rename,
          }),
        }),
      Error,
      "SHA-256 mismatch",
    );
    await assertRejects(() => Deno.stat(liveControl));
    await assertRejects(() =>
      Deno.stat(
        `${profile}/nora-tests-control.runtime-quarantine-${nonce}.json`,
      )
    );
    assertEquals(
      await Deno.readTextFile(`${binRoot}/floorp/old.txt`),
      "old-runtime",
    );
    assertEquals(
      await Deno.readTextFile(`${root}/marionette-port.txt`),
      "2828",
    );
    assertEquals(
      await Deno.readTextFile(`${profile}/prefs.js`),
      "current-prefs",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("locked Runtime failure reports live and recovery paths when control invalidation fails", async () => {
  const root = await Deno.makeTempDir();
  try {
    const artifact = lockedArtifact();
    const binRoot = `${root}/bin`;
    const profile = `${root}/profile/test`;
    const nonce = "quarantine-and-removal-failure";
    const liveControl = path.resolve(
      `${profile}/nora-tests-control.json`,
    );
    const quarantinePath = path.resolve(
      `${profile}/nora-tests-control.runtime-quarantine-${nonce}.json`,
    );
    await writeOldRuntime(binRoot);
    await Deno.mkdir(profile, { recursive: true });
    await Deno.writeTextFile(`${root}/marionette-port.txt`, "2828");
    await Deno.writeTextFile(liveControl, "current-control");
    await Deno.writeTextFile(`${profile}/prefs.js`, "current-prefs");
    const rename: LockedRuntimeOperations["rename"] = (from, to) => {
      if (path.resolve(from) === liveControl) {
        return Promise.reject(new Error("injected quarantine failure"));
      }
      return Deno.rename(from, to);
    };
    const remove: LockedRuntimeOperations["remove"] = () =>
      Promise.reject(new Error("injected removal failure"));

    const error = await assertRejects(
      () =>
        installLockedRuntime({
          lock: lockedRuntime(artifact),
          target: { platform: "windows", architecture: "x86_64" },
          binRootDir: binRoot,
          profileDir: profile,
          operations: fakeLockedOperations(artifact, {
            nonce,
            digestMismatch: true,
            rename,
            remove,
          }),
        }),
      Error,
      "browser-test control invalidation also failed",
    );
    assert(error.message.includes(liveControl));
    assert(error.message.includes(quarantinePath));
    assert(error.message.includes("injected quarantine failure"));
    assert(error.message.includes("injected removal failure"));
    assertEquals(await Deno.readTextFile(liveControl), "current-control");
    assertEquals(
      await Deno.readTextFile(`${binRoot}/floorp/old.txt`),
      "old-runtime",
    );
    assertEquals(
      await Deno.readTextFile(`${root}/marionette-port.txt`),
      "2828",
    );
    assertEquals(
      await Deno.readTextFile(`${profile}/prefs.js`),
      "current-prefs",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("matching locked Runtime reuse preserves current test control state", async () => {
  const root = await Deno.makeTempDir();
  try {
    const artifact = lockedArtifact();
    const binRoot = `${root}/bin`;
    const profile = `${root}/profile/test`;
    await installLockedRuntime({
      lock: lockedRuntime(artifact),
      target: { platform: "windows", architecture: "x86_64" },
      binRootDir: binRoot,
      profileDir: profile,
      operations: fakeLockedOperations(artifact, { nonce: "initial" }),
    });

    const control = '{"testFiles":["targeted.test.ts"]}';
    const marionettePort = "2828";
    const prefs = "current-prefs";
    await Deno.mkdir(profile, { recursive: true });
    await Deno.writeTextFile(
      `${profile}/nora-tests-control.json`,
      control,
    );
    await Deno.writeTextFile(`${profile}/prefs.js`, prefs);
    await Deno.writeTextFile(`${root}/marionette-port.txt`, marionettePort);

    const noDownload = fakeLockedOperations(artifact, { nonce: "reuse" });
    noDownload.download = () =>
      Promise.reject(new Error("matching Runtime unexpectedly downloaded"));
    const reused = await installLockedRuntime({
      lock: lockedRuntime(artifact),
      target: { platform: "windows", architecture: "x86_64" },
      binRootDir: binRoot,
      profileDir: profile,
      operations: noDownload,
    });

    assertEquals(reused.reused, true);
    assertEquals(reused.controlBackupPath, undefined);
    assertEquals(
      await Deno.readTextFile(`${profile}/nora-tests-control.json`),
      control,
    );
    assertEquals(await Deno.readTextFile(`${profile}/prefs.js`), prefs);
    assertEquals(
      await Deno.readTextFile(`${root}/marionette-port.txt`),
      marionettePort,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("matching locked Runtime marker still validates the installed tree", async () => {
  const root = await Deno.makeTempDir();
  try {
    const artifact = lockedArtifact();
    const binRoot = `${root}/bin`;
    await installLockedRuntime({
      lock: lockedRuntime(artifact),
      target: { platform: "windows", architecture: "x86_64" },
      binRootDir: binRoot,
      profileDir: `${root}/profile/test`,
      operations: fakeLockedOperations(artifact, { nonce: "initial" }),
    });

    const noDownload = fakeLockedOperations(artifact, { nonce: "reuse" });
    noDownload.download = () =>
      Promise.reject(new Error("matching Runtime unexpectedly downloaded"));
    const reused = await installLockedRuntime({
      lock: lockedRuntime(artifact),
      target: { platform: "windows", architecture: "x86_64" },
      binRootDir: binRoot,
      profileDir: `${root}/profile/test`,
      operations: noDownload,
    });
    assertEquals(reused.reused, true);

    const layout = runtimeLayoutFor(binRoot, artifact);
    await Deno.writeFile(layout.executable, new Uint8Array());
    await assertRejects(
      () =>
        installLockedRuntime({
          lock: lockedRuntime(artifact),
          target: { platform: "windows", architecture: "x86_64" },
          binRootDir: binRoot,
          profileDir: `${root}/profile/test`,
          operations: noDownload,
        }),
      Error,
      "matching Runtime unexpectedly downloaded",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("Debug initializer retries FTP index failures", async () => {
  const root = await Deno.makeTempDir();
  try {
    let fetchCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      fetchCalls += 1;
      return Promise.reject(new Error("FTP index fetch failed"));
    }) as unknown as typeof fetch;
    try {
      await assertRejects(
        () => installDebugRuntime(root),
        Error,
        "FTP index fetch failed",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
    assertEquals(fetchCalls, 5);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("Debug initializer swap target uses the explicit binRootDir", async () => {
  const source = await Deno.readTextFile(
    new URL("./initializer.ts", import.meta.url),
  );
  const start = source.indexOf("export async function installDebugRuntime");
  const end = source.indexOf("export async function run(", start);
  const debugSource = source.slice(start, end);
  const match = /swapLockedRuntime\(\s*stageRoot,\s*([A-Za-z_][A-Za-z0-9_]*),/
    .exec(debugSource);
  assertEquals(match?.[1], "binRootDir");
});

Deno.test("locked Runtime rollback failure retains the recovery backup path", async () => {
  const root = await Deno.makeTempDir();
  try {
    const artifact = lockedArtifact();
    const binRoot = path.resolve(`${root}/bin`);
    const nonce = "rollback-failure";
    const backupRoot = `${binRoot}.runtime-backup-${nonce}`;
    await writeOldRuntime(binRoot);
    const rename: LockedRuntimeOperations["rename"] = (from, to) => {
      if (
        from.endsWith(`bin.runtime-staging-${nonce}`) && to === binRoot
      ) {
        return Promise.reject(new Error("injected swap failure"));
      }
      if (from === backupRoot && to === binRoot) {
        return Promise.reject(new Error("injected rollback failure"));
      }
      return Deno.rename(from, to);
    };
    await assertRejects(
      () =>
        installLockedRuntime({
          lock: lockedRuntime(artifact),
          target: { platform: "windows", architecture: "x86_64" },
          binRootDir: binRoot,
          profileDir: `${root}/profile/test`,
          operations: fakeLockedOperations(artifact, { nonce, rename }),
        }),
      Error,
      backupRoot,
    );
    assertEquals(
      await Deno.readTextFile(`${backupRoot}/floorp/old.txt`),
      "old-runtime",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

const LOCAL_ARTIFACT_SHA256 = "c".repeat(64);
const LOCAL_RUNTIME_VERSION = "152.0.7";
const LOCAL_RUNTIME_BUILD_ID = "20260718112318";

function localSyntheticArtifact(
  target: NativeRuntimeTarget,
): RuntimeArtifact {
  const format = target.platform === "windows"
    ? "zip" as const
    : target.platform === "linux"
    ? "tar.xz" as const
    : "dmg" as const;
  const extractionPolicy = target.platform === "windows"
    ? "zip-direct-floorp" as const
    : target.platform === "linux"
    ? "tar-xz-floorp" as const
    : "dmg-floorp-app" as const;
  const asset = {
    id: 0,
    name: `local-runtime.${format}`,
    size: 0,
    sha256: "",
  };
  return {
    platform: target.platform,
    architecture: target.architecture,
    format,
    extractionPolicy,
    asset,
    applicationIniAsset: { ...asset },
    version: "",
    buildId: "",
  };
}

type FakeMachOHeader =
  | "thin-x86_64"
  | "thin-arm64"
  | "universal-x86_64"
  | "universal-arm64"
  | "universal-both"
  | "truncated"
  | "incompatible-cpu";

interface FakeLocalOperationOptions {
  nonce: string;
  sha256?: string;
  extractionFailure?: boolean;
  extractCalls?: { count: number };
  preexistingVersion?: string;
  preexistingMarker?: string;
  forbiddenState?: "applied_patches" | "floorp-git";
  packagedTree?: boolean;
  wrongExecutableArchitecture?: boolean;
  hostArchitecture?: string;
  machOHeader?: FakeMachOHeader;
  truncatedElf?: boolean;
  runtimeVersion?: string;
  runtimeBuildId?: string;
  patchApplicationCalls?: { count: number };
  writePatchState?: boolean;
}

const MACHO_CPU_X86_64 = 0x01000007;
const MACHO_CPU_ARM64 = 0x0100000c;

/** Thin 64-bit Mach-O header (magic + cputype in the given byte order). */
function machOThinBytes(
  cpuType: number,
  bigEndian = false,
  truncated = false,
): Uint8Array {
  if (truncated) {
    return bigEndian
      ? Uint8Array.of(0xfe, 0xed, 0xfa, 0xcf)
      : Uint8Array.of(0xcf, 0xfa, 0xed, 0xfe);
  }
  const bytes = new Uint8Array(32);
  new DataView(bytes.buffer).setUint32(0, 0xfeedfacf, !bigEndian);
  new DataView(bytes.buffer).setUint32(4, cpuType, !bigEndian);
  return bytes;
}

/** Universal (fat) big-endian Mach-O header with the given slices. */
function machOUniversalBytes(...cpuTypes: number[]): Uint8Array {
  const bytes = new Uint8Array(8 + cpuTypes.length * 20);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0xcafebabe, false); // fat magic
  view.setUint32(4, cpuTypes.length, false); // nfat_arch
  cpuTypes.forEach((cpuType, index) => {
    view.setUint32(8 + index * 20, cpuType, false);
  });
  return bytes;
}

function fakeMachOExecutableBytes(header: FakeMachOHeader): Uint8Array {
  switch (header) {
    case "thin-x86_64":
      return machOThinBytes(MACHO_CPU_X86_64);
    case "thin-arm64":
      return machOThinBytes(MACHO_CPU_ARM64);
    case "universal-x86_64":
      return machOUniversalBytes(MACHO_CPU_X86_64);
    case "universal-arm64":
      return machOUniversalBytes(MACHO_CPU_ARM64);
    case "universal-both":
      return machOUniversalBytes(MACHO_CPU_X86_64, MACHO_CPU_ARM64);
    case "truncated":
      return machOThinBytes(MACHO_CPU_ARM64, false, true);
    case "incompatible-cpu":
      return machOThinBytes(18);
  }
}

/** Minimal valid executable headers so the architecture sniff accepts them. */
function syntheticExecutableBytes(target: NativeRuntimeTarget): Uint8Array {
  const view = (
    bytes: Uint8Array,
  ): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (target.platform === "windows") {
    // "MZ" + PE signature + machine 0x8664 (x86_64).
    const bytes = new Uint8Array(0x46);
    bytes[0] = 0x4d;
    bytes[1] = 0x5a;
    const peOffset = 0x40;
    view(bytes).setUint32(0x3c, peOffset, true);
    bytes[peOffset] = 0x50;
    bytes[peOffset + 1] = 0x45;
    view(bytes).setUint16(peOffset + 4, 0x8664, true);
    return bytes;
  }
  if (target.platform === "linux") {
    // ELF64 with the target machine (x86-64: 62, AArch64: 183).
    const bytes = new Uint8Array(64);
    bytes[0] = 0x7f;
    bytes[1] = 0x45;
    bytes[2] = 0x4c;
    bytes[3] = 0x46;
    bytes[4] = 2;
    view(bytes).setUint16(
      18,
      target.architecture === "aarch64" ? 183 : 62,
      true,
    );
    return bytes;
  }
  // Thin 64-bit Mach-O with an x86_64 CPU type.
  return machOThinBytes(MACHO_CPU_X86_64);
}

function fakeLocalOperations(
  target: NativeRuntimeTarget,
  options: FakeLocalOperationOptions,
): Partial<LocalRuntimeOperations> {
  const artifact = localSyntheticArtifact(target);
  return {
    sha256: () => Promise.resolve(options.sha256 ?? LOCAL_ARTIFACT_SHA256),
    hostArchitecture: () => options.hostArchitecture ?? Deno.build.arch,
    applyPatches: (_resourceRoot, appliedPatchesDir) => {
      if (options.patchApplicationCalls) {
        options.patchApplicationCalls.count += 1;
      }
      if (options.writePatchState) {
        Deno.mkdirSync(appliedPatchesDir, { recursive: true });
        Deno.writeTextFileSync(
          path.join(appliedPatchesDir, "fake.patch"),
          "fake patch",
        );
      }
    },
    extract: async (_artifactPath, destinationRoot) => {
      if (options.extractCalls) options.extractCalls.count += 1;
      if (options.extractionFailure) {
        throw new Error("injected local extraction failure");
      }
      const layout = runtimeLayoutFor(destinationRoot, artifact);
      await Deno.mkdir(path.dirname(layout.applicationIni), {
        recursive: true,
      });
      await Deno.writeTextFile(
        layout.applicationIni,
        [
          "[App]",
          "Name=Floorp",
          `Version=${options.runtimeVersion ?? LOCAL_RUNTIME_VERSION}`,
          `BuildID=${options.runtimeBuildId ?? LOCAL_RUNTIME_BUILD_ID}`,
          "",
        ].join("\n"),
      );
      await Deno.mkdir(path.dirname(layout.executable), {
        recursive: true,
      });
      if (options.machOHeader) {
        await Deno.writeFile(
          layout.executable,
          fakeMachOExecutableBytes(options.machOHeader),
        );
      } else if (options.truncatedElf) {
        await Deno.writeFile(
          layout.executable,
          syntheticExecutableBytes(target).subarray(0, 20),
        );
      } else if (options.wrongExecutableArchitecture) {
        await Deno.writeFile(
          layout.executable,
          syntheticExecutableBytes(
            target.platform === "linux"
              ? { platform: "linux", architecture: "x86_64" }
              : { platform: "linux", architecture: "aarch64" },
          ),
        );
      } else {
        await Deno.writeFile(
          layout.executable,
          syntheticExecutableBytes(target),
        );
      }
      if (target.platform !== "windows") {
        await Deno.chmod(layout.executable, 0o755);
      }
      if (!options.packagedTree) {
        const unpackedXhtml = path.join(
          path.dirname(layout.applicationIni),
          "browser",
          "chrome",
          "browser",
          "content",
          "browser",
          "browser.xhtml",
        );
        await Deno.mkdir(path.dirname(unpackedXhtml), { recursive: true });
        await Deno.writeTextFile(
          unpackedXhtml,
          '<window id="main-window"/>',
        );
      }
      if (options.preexistingVersion !== undefined) {
        await Deno.writeTextFile(
          layout.legacyVersionFile,
          options.preexistingVersion,
        );
      }
      if (options.preexistingMarker !== undefined) {
        await Deno.writeTextFile(
          path.join(destinationRoot, LOCAL_RUNTIME_MARKER),
          options.preexistingMarker,
        );
      }
      if (options.forbiddenState === "applied_patches") {
        await Deno.mkdir(path.join(destinationRoot, "applied_patches"));
      } else if (options.forbiddenState === "floorp-git") {
        await Deno.mkdir(path.join(destinationRoot, "floorp", ".git"));
      }
      if (target.platform === "macos") {
        const contentsRoot = path.dirname(
          path.dirname(layout.applicationIni),
        );
        const stagingDeveloperPath = path.join(destinationRoot, "floorp");
        await Deno.writeTextFile(
          path.join(contentsRoot, "Info.plist"),
          [
            '<?xml version="1.0" encoding="UTF-8"?>',
            "<plist><dict>",
            "<key>MozillaDeveloperRepoPath</key>",
            `<string>${stagingDeveloperPath}</string>`,
            "<key>MozillaDeveloperObjPath</key>",
            `<string>${stagingDeveloperPath}</string>`,
            "</dict></plist>",
          ].join("\n"),
        );
      }
    },
    rename: (from, to) => Deno.rename(from, to),
    nonce: () => options.nonce,
  };
}

function applyRealPatchSetWithStubbedGit(
  resourceRoot: string,
  appliedPatchesDir: string,
): void {
  applyPatchesToTree({
    targetDir: resourceRoot,
    appliedPatchesDir,
    runCommand: () => ({ stdout: "", stderr: "", success: true, code: 0 }),
  });
}

function runGitTestCommand(cwd: string, args: string[]): string {
  const output = new Deno.Command("git", {
    args,
    cwd,
    stdout: "piped",
    stderr: "piped",
  }).outputSync();
  const stderr = new TextDecoder().decode(output.stderr);
  assertEquals(output.code, 0, stderr);
  return new TextDecoder().decode(output.stdout).trim();
}

async function writeLocalArtifact(
  root: string,
  fileName = "floorp-runtime.zip",
): Promise<string> {
  const artifactPath = path.join(root, fileName);
  await Deno.writeFile(artifactPath, new Uint8Array([1, 2, 3]));
  return artifactPath;
}

Deno.test("local Runtime rejects unsupported artifact extensions before hashing", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "linux",
      architecture: "x86_64",
    };
    const artifactPath = await writeLocalArtifact(root, "runtime.rar");
    let sha256Calls = 0;
    const operations = fakeLocalOperations(target, { nonce: "unused" });

    await assertRejects(
      () =>
        installLocalRuntime({
          artifactPath,
          target,
          binRootDir: path.join(root, "bin"),
          operations: {
            ...operations,
            sha256: () => {
              sha256Calls += 1;
              return Promise.resolve(LOCAL_ARTIFACT_SHA256);
            },
          },
        }),
      Error,
      "Unsupported local Runtime artifact",
    );
    assertEquals(sha256Calls, 0);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("local Runtime install writes its marker and version file", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "windows",
      architecture: "x86_64",
    };
    const artifactPath = await writeLocalArtifact(root);
    const binRoot = path.join(root, "bin");
    const extractCalls = { count: 0 };

    const result = await installLocalRuntime({
      artifactPath,
      target,
      binRootDir: binRoot,
      operations: fakeLocalOperations(target, {
        nonce: "local-install",
        extractCalls,
      }),
    });

    assertEquals(result.reused, false);
    assertEquals(result.artifactPath, artifactPath);
    assertEquals(result.marker.artifactPath, artifactPath);
    assertEquals(result.marker.artifactSize, 3);
    assertEquals(result.marker.artifactSha256, LOCAL_ARTIFACT_SHA256);
    assertEquals(result.marker.version, LOCAL_RUNTIME_VERSION);
    assertEquals(result.marker.buildId, LOCAL_RUNTIME_BUILD_ID);
    assertEquals(extractCalls.count, 1);

    const marker = JSON.parse(
      await Deno.readTextFile(path.join(binRoot, LOCAL_RUNTIME_MARKER)),
    ) as LocalRuntimeMarker;
    assertEquals(marker.distribution, "local");
    assertEquals(marker.platform, "windows");
    assertEquals(marker.architecture, "x86_64");
    assertEquals(marker.artifactPath, artifactPath);
    assertEquals(marker.artifactSha256, LOCAL_ARTIFACT_SHA256);
    assertEquals(marker.version, LOCAL_RUNTIME_VERSION);
    assertEquals(marker.buildId, LOCAL_RUNTIME_BUILD_ID);

    const layout = runtimeLayoutFor(binRoot, localSyntheticArtifact(target));
    assertEquals(await Deno.readTextFile(layout.legacyVersionFile), "002");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("local Runtime install reuses a matching artifact without extracting again", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "windows",
      architecture: "x86_64",
    };
    const artifactPath = await writeLocalArtifact(root);
    const binRoot = path.join(root, "bin");
    const extractCalls = { count: 0 };

    const first = await installLocalRuntime({
      artifactPath,
      target,
      binRootDir: binRoot,
      operations: {
        ...fakeLocalOperations(target, {
          nonce: "local-first",
          extractCalls,
        }),
        applyPatches: applyRealPatchSetWithStubbedGit,
      },
    });
    assertEquals(first.reused, false);

    const second = await installLocalRuntime({
      artifactPath,
      target,
      binRootDir: binRoot,
      operations: {
        ...fakeLocalOperations(target, {
          nonce: "local-second",
          extractCalls,
        }),
        applyPatches: applyRealPatchSetWithStubbedGit,
      },
    });
    assertEquals(second.reused, true);
    assertEquals(second.marker.version, LOCAL_RUNTIME_VERSION);
    assertEquals(second.marker.buildId, LOCAL_RUNTIME_BUILD_ID);
    assertEquals(extractCalls.count, 1);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("local Runtime reinstalls in staging when the installed patch record is stale", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "windows",
      architecture: "x86_64",
    };
    const artifactPath = await writeLocalArtifact(root);
    const binRoot = path.join(root, "bin");
    const extractCalls = { count: 0 };
    let patchApplications = 0;
    const applyPatches = (resourceRoot: string, appliedPatchesDir: string) => {
      patchApplications += 1;
      applyRealPatchSetWithStubbedGit(resourceRoot, appliedPatchesDir);
    };

    const first = await installLocalRuntime({
      artifactPath,
      target,
      binRootDir: binRoot,
      operations: {
        ...fakeLocalOperations(target, {
          nonce: "local-stale-patch-first",
          extractCalls,
        }),
        applyPatches,
      },
    });
    assertEquals(first.reused, false);

    const appliedPatchesDir = path.join(binRoot, "applied_patches");
    const patchName = Array.from(Deno.readDirSync(appliedPatchesDir))[0]?.name;
    assert(patchName, "expected an applied patch record");
    const recordedPatchPath = path.join(appliedPatchesDir, patchName);
    const expectedPatch = await Deno.readTextFile(
      path.join("tools/patches", patchName),
    );
    await Deno.writeTextFile(recordedPatchPath, "stale patch record\n");

    const second = await installLocalRuntime({
      artifactPath,
      target,
      binRootDir: binRoot,
      operations: {
        ...fakeLocalOperations(target, {
          nonce: "local-stale-patch-second",
          extractCalls,
        }),
        applyPatches,
      },
    });

    assertEquals(second.reused, false);
    assertEquals(extractCalls.count, 2);
    assertEquals(patchApplications, 2);
    assertEquals(await Deno.readTextFile(recordedPatchPath), expectedPatch);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("local Runtime protects and preserves the patch Git worktree across reinstall", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "windows",
      architecture: "x86_64",
    };
    const artifactPath = await writeLocalArtifact(root);
    const binRoot = path.join(root, "bin");
    const resourceRoot = path.join(binRoot, "floorp");

    await installLocalRuntime({
      artifactPath,
      target,
      binRootDir: binRoot,
      operations: fakeLocalOperations(target, {
        nonce: "local-preserve-git-first",
        writePatchState: true,
      }),
    });

    await Deno.writeTextFile(
      path.join(resourceRoot, ".gitignore"),
      "noraneko-devdir/\n",
    );
    runGitTestCommand(resourceRoot, ["init"]);
    runGitTestCommand(resourceRoot, ["add", "."]);
    runGitTestCommand(resourceRoot, [
      "-c",
      "user.name=Floorp Test",
      "-c",
      "user.email=floorp-test@example.com",
      "commit",
      "-m",
      "initialize",
    ]);

    const recordedPatchPath = path.join(
      binRoot,
      "applied_patches",
      "fake.patch",
    );
    await Deno.writeTextFile(recordedPatchPath, "stale patch record\n");
    await Deno.writeTextFile(
      path.join(resourceRoot, "local-note.txt"),
      "patch work\n",
    );

    await assertRejects(
      () =>
        installLocalRuntime({
          artifactPath,
          target,
          binRootDir: binRoot,
          operations: fakeLocalOperations(target, {
            nonce: "local-preserve-git-dirty",
            writePatchState: true,
          }),
        }),
      Error,
      "uncommitted or untracked files",
    );
    assertEquals(
      await Deno.readTextFile(path.join(resourceRoot, "local-note.txt")),
      "patch work\n",
    );

    runGitTestCommand(resourceRoot, ["add", "local-note.txt"]);
    runGitTestCommand(resourceRoot, [
      "-c",
      "user.name=Floorp Test",
      "-c",
      "user.email=floorp-test@example.com",
      "commit",
      "-m",
      "local patch work",
    ]);
    const head = runGitTestCommand(resourceRoot, ["rev-parse", "HEAD"]);

    const result = await installLocalRuntime({
      artifactPath,
      target,
      binRootDir: binRoot,
      operations: fakeLocalOperations(target, {
        nonce: "local-preserve-git-second",
        writePatchState: true,
      }),
    });

    assertEquals(result.reused, false);
    assertEquals(
      runGitTestCommand(resourceRoot, ["rev-parse", "HEAD^"]),
      head,
    );
    runGitTestCommand(resourceRoot, [
      "cat-file",
      "-e",
      `${head}:local-note.txt`,
    ]);
    assertEquals(
      runGitTestCommand(resourceRoot, ["status", "--porcelain=v1"]),
      "",
    );
    assertEquals(
      await Deno.readTextFile(path.join(resourceRoot, ".gitignore")),
      "noraneko-devdir/\n",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("local Runtime rebases the preserved patch index onto a replacement artifact", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "windows",
      architecture: "x86_64",
    };
    const artifactPath = await writeLocalArtifact(root);
    const binRoot = path.join(root, "bin");
    const resourceRoot = path.join(binRoot, "floorp");

    await installLocalRuntime({
      artifactPath,
      target,
      binRootDir: binRoot,
      operations: fakeLocalOperations(target, {
        nonce: "local-rebase-git-first",
        sha256: "1".repeat(64),
        runtimeBuildId: "20260101000000",
      }),
    });
    runGitTestCommand(resourceRoot, ["init"]);
    runGitTestCommand(resourceRoot, ["add", "."]);
    runGitTestCommand(resourceRoot, [
      "-c",
      "user.name=Floorp Test",
      "-c",
      "user.email=floorp-test@example.com",
      "commit",
      "-m",
      "initialize",
    ]);

    const result = await installLocalRuntime({
      artifactPath,
      target,
      binRootDir: binRoot,
      operations: fakeLocalOperations(target, {
        nonce: "local-rebase-git-second",
        sha256: "2".repeat(64),
        runtimeBuildId: "20260202000000",
      }),
    });

    assertEquals(result.reused, false);
    assertEquals(
      runGitTestCommand(resourceRoot, ["status", "--porcelain=v1"]),
      "",
    );
    assertEquals(
      runGitTestCommand(resourceRoot, ["log", "-1", "--pretty=%s"]),
      "Import replacement Runtime baseline",
    );

    const xhtmlPath = path.join(
      resourceRoot,
      "browser",
      "chrome",
      "browser",
      "content",
      "browser",
      "browser.xhtml",
    );
    await Deno.writeTextFile(xhtmlPath, '<window id="edited"/>');
    assertEquals(
      runGitTestCommand(resourceRoot, ["diff", "--name-only"]),
      "browser/chrome/browser/content/browser/browser.xhtml",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("local Runtime install overwrites a pre-existing version marker", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "windows",
      architecture: "x86_64",
    };
    const artifactPath = await writeLocalArtifact(root);
    const binRoot = path.join(root, "bin");

    const result = await installLocalRuntime({
      artifactPath,
      target,
      binRootDir: binRoot,
      operations: fakeLocalOperations(target, {
        nonce: "local-stale-version",
        preexistingVersion: "stale",
      }),
    });

    assertEquals(result.reused, false);
    const layout = runtimeLayoutFor(binRoot, localSyntheticArtifact(target));
    assertEquals(await Deno.readTextFile(layout.legacyVersionFile), "002");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("local Runtime install overwrites a pre-existing local marker", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "windows",
      architecture: "x86_64",
    };
    const artifactPath = await writeLocalArtifact(root);
    const binRoot = path.join(root, "bin");

    const result = await installLocalRuntime({
      artifactPath,
      target,
      binRootDir: binRoot,
      operations: fakeLocalOperations(target, {
        nonce: "local-stale-marker",
        preexistingMarker: `${
          JSON.stringify(
            {
              schemaVersion: 1,
              distribution: "local",
              artifactPath: "/previous/artifact.zip",
              artifactSize: 1,
              artifactSha256: "a".repeat(64),
              platform: "windows",
              architecture: "x86_64",
              version: "1.0.0",
              buildId: "19990101000000",
            },
            null,
            2,
          )
        }\n`,
      }),
    });

    assertEquals(result.reused, false);
    const marker = JSON.parse(
      await Deno.readTextFile(path.join(binRoot, LOCAL_RUNTIME_MARKER)),
    ) as LocalRuntimeMarker;
    assertEquals(marker.artifactPath, artifactPath);
    assertEquals(marker.artifactSha256, LOCAL_ARTIFACT_SHA256);
    assertEquals(marker.version, LOCAL_RUNTIME_VERSION);
    assertEquals(marker.buildId, LOCAL_RUNTIME_BUILD_ID);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("local Runtime rejects omnijar-packaged artifacts", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "windows",
      architecture: "x86_64",
    };
    const artifactPath = await writeLocalArtifact(root);
    const binRoot = path.join(root, "bin");
    await Deno.mkdir(path.join(binRoot, "floorp"), { recursive: true });
    await Deno.writeTextFile(
      path.join(binRoot, "floorp", "old.txt"),
      "old-runtime",
    );

    await assertRejects(
      () =>
        installLocalRuntime({
          artifactPath,
          target,
          binRootDir: binRoot,
          operations: fakeLocalOperations(target, {
            nonce: "local-packaged",
            packagedTree: true,
          }),
        }),
      Error,
      "omnijar-packaged",
    );

    assertEquals(
      await Deno.readTextFile(path.join(binRoot, "floorp", "old.txt")),
      "old-runtime",
    );
    await assertRejects(() =>
      Deno.stat(path.join(root, ".runtime-local-staging-local-packaged"))
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("local Runtime rejects executables with a mismatched architecture", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "linux",
      architecture: "aarch64",
    };
    const artifactPath = await writeLocalArtifact(root);
    const binRoot = path.join(root, "bin");
    await Deno.mkdir(path.join(binRoot, "floorp"), { recursive: true });
    await Deno.writeTextFile(
      path.join(binRoot, "floorp", "old.txt"),
      "old-runtime",
    );

    await assertRejects(
      () =>
        installLocalRuntime({
          artifactPath,
          target,
          binRootDir: binRoot,
          operations: fakeLocalOperations(target, {
            nonce: "local-wrong-arch",
            wrongExecutableArchitecture: true,
          }),
        }),
      Error,
      "does not match aarch64",
    );

    assertEquals(
      await Deno.readTextFile(path.join(binRoot, "floorp", "old.txt")),
      "old-runtime",
    );
    await assertRejects(() =>
      Deno.stat(path.join(root, ".runtime-local-staging-local-wrong-arch"))
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("local Runtime rejects a truncated ELF header without replacing the existing install", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "linux",
      architecture: "x86_64",
    };
    const artifactPath = await writeLocalArtifact(root);
    const binRoot = path.join(root, "bin");
    await Deno.mkdir(path.join(binRoot, "floorp"), { recursive: true });
    await Deno.writeTextFile(
      path.join(binRoot, "floorp", "old.txt"),
      "old-runtime",
    );

    await assertRejects(
      () =>
        installLocalRuntime({
          artifactPath,
          target,
          binRootDir: binRoot,
          operations: fakeLocalOperations(target, {
            nonce: "local-truncated-elf",
            truncatedElf: true,
          }),
        }),
      Error,
      "not an ELF binary",
    );

    assertEquals(
      await Deno.readTextFile(path.join(binRoot, "floorp", "old.txt")),
      "old-runtime",
    );
    await assertRejects(() =>
      Deno.stat(path.join(root, ".runtime-local-staging-local-truncated-elf"))
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("local Runtime accepts Mach-O slices runnable on the macOS host", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "macos",
      architecture: "universal",
    };
    const artifactPath = await writeLocalArtifact(root);
    const cases = [
      ["x86_64", "thin-x86_64"],
      ["x86_64", "universal-x86_64"],
      ["x86_64", "universal-both"],
      ["aarch64", "thin-arm64"],
      ["aarch64", "universal-arm64"],
      ["aarch64", "universal-both"],
      ["aarch64", "thin-x86_64"],
    ] as const;

    for (const [hostArchitecture, machOHeader] of cases) {
      const binRoot = path.join(root, `bin-${hostArchitecture}-${machOHeader}`);
      const result = await installLocalRuntime({
        artifactPath,
        target,
        binRootDir: binRoot,
        operations: fakeLocalOperations(target, {
          nonce: `local-${hostArchitecture}-${machOHeader}`,
          hostArchitecture,
          machOHeader,
        }),
      });
      assertEquals(result.reused, false);
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("local Runtime rejects arm64-only Mach-O slices on x86_64 macOS", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "macos",
      architecture: "universal",
    };
    const artifactPath = await writeLocalArtifact(root);

    for (const machOHeader of ["thin-arm64", "universal-arm64"] as const) {
      const binRoot = path.join(root, `bin-x86_64-${machOHeader}`);
      await Deno.mkdir(path.join(binRoot, "floorp"), { recursive: true });
      await Deno.writeTextFile(
        path.join(binRoot, "floorp", "old.txt"),
        "old-runtime",
      );
      const nonce = `local-x86_64-${machOHeader}`;
      await assertRejects(
        () =>
          installLocalRuntime({
            artifactPath,
            target,
            binRootDir: binRoot,
            operations: fakeLocalOperations(target, {
              nonce,
              hostArchitecture: "x86_64",
              machOHeader,
            }),
          }),
        Error,
        "runnable on macOS host x86_64",
      );
      assertEquals(
        await Deno.readTextFile(path.join(binRoot, "floorp", "old.txt")),
        "old-runtime",
      );
      await assertRejects(() =>
        Deno.stat(path.join(root, `.runtime-local-staging-${nonce}`))
      );
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("local Runtime rejects truncated and unsupported thin Mach-O headers", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "macos",
      architecture: "universal",
    };
    const artifactPath = await writeLocalArtifact(root);

    for (
      const [machOHeader, message] of [
        ["truncated", "truncated Mach-O header"],
        ["incompatible-cpu", "is not runnable on macOS"],
      ] as const
    ) {
      const binRoot = path.join(root, `bin-${machOHeader}`);
      await Deno.mkdir(path.join(binRoot, "floorp"), { recursive: true });
      await Deno.writeTextFile(
        path.join(binRoot, "floorp", "old.txt"),
        "old-runtime",
      );
      await assertRejects(
        () =>
          installLocalRuntime({
            artifactPath,
            target,
            binRootDir: binRoot,
            operations: fakeLocalOperations(target, {
              nonce: `local-${machOHeader}`,
              machOHeader,
            }),
          }),
        Error,
        message,
      );
      assertEquals(
        await Deno.readTextFile(path.join(binRoot, "floorp", "old.txt")),
        "old-runtime",
      );
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("local Runtime reinstalls when the installed identity differs from the marker", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "windows",
      architecture: "x86_64",
    };
    const artifactPath = await writeLocalArtifact(root);
    const binRoot = path.join(root, "bin");
    const extractCalls = { count: 0 };

    await installLocalRuntime({
      artifactPath,
      target,
      binRootDir: binRoot,
      operations: fakeLocalOperations(target, {
        nonce: "local-drift-install",
        extractCalls,
      }),
    });

    // Tamper only the recorded identity of the installed marker.
    const markerPath = path.join(binRoot, LOCAL_RUNTIME_MARKER);
    const installed = JSON.parse(
      await Deno.readTextFile(markerPath),
    ) as LocalRuntimeMarker;
    await Deno.writeTextFile(
      markerPath,
      `${
        JSON.stringify(
          { ...installed, version: "9.9.9", buildId: "19990101000000" },
          null,
          2,
        )
      }\n`,
    );

    const result = await installLocalRuntime({
      artifactPath,
      target,
      binRootDir: binRoot,
      operations: fakeLocalOperations(target, {
        nonce: "local-drift-reinstall",
        extractCalls,
      }),
    });

    assertEquals(result.reused, false);
    assertEquals(extractCalls.count, 2);
    const rewritten = JSON.parse(
      await Deno.readTextFile(markerPath),
    ) as LocalRuntimeMarker;
    assertEquals(rewritten.version, LOCAL_RUNTIME_VERSION);
    assertEquals(rewritten.buildId, LOCAL_RUNTIME_BUILD_ID);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("local Runtime rejects artifacts inside the Runtime install directory", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "windows",
      architecture: "x86_64",
    };
    const binRoot = path.join(root, "bin");
    await Deno.mkdir(path.join(binRoot, "floorp"), { recursive: true });
    await Deno.writeTextFile(
      path.join(binRoot, "floorp", "old.txt"),
      "old-runtime",
    );
    const artifactPath = await writeLocalArtifact(binRoot);

    await assertRejects(
      () =>
        installLocalRuntime({
          artifactPath,
          target,
          binRootDir: binRoot,
          operations: fakeLocalOperations(target, { nonce: "local-inside" }),
        }),
      Error,
      "outside the Runtime install directory",
    );

    assertEquals(
      await Deno.readTextFile(path.join(binRoot, "floorp", "old.txt")),
      "old-runtime",
    );
    await assertRejects(() =>
      Deno.stat(path.join(root, ".runtime-local-staging-local-inside"))
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("local Runtime rejects dot-dot-prefixed artifacts inside the Runtime install directory", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "windows",
      architecture: "x86_64",
    };
    const binRoot = path.join(root, "bin");
    await Deno.mkdir(path.join(binRoot, "floorp"), { recursive: true });
    await Deno.writeTextFile(
      path.join(binRoot, "floorp", "old.txt"),
      "old-runtime",
    );
    const artifactPath = await writeLocalArtifact(
      binRoot,
      "..runtime.tar.xz",
    );

    await assertRejects(
      () =>
        installLocalRuntime({
          artifactPath,
          target,
          binRootDir: binRoot,
          operations: fakeLocalOperations(target, {
            nonce: "local-dotdot-inside",
          }),
        }),
      Error,
      "outside the Runtime install directory",
    );

    assertEquals(
      await Deno.readTextFile(path.join(binRoot, "floorp", "old.txt")),
      "old-runtime",
    );
    assertEquals(
      (await Deno.stat(artifactPath)).isFile,
      true,
    );
    await assertRejects(() =>
      Deno.stat(path.join(root, ".runtime-local-staging-local-dotdot-inside"))
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

for (const forbiddenState of ["applied_patches", "floorp-git"] as const) {
  Deno.test(
    `local Runtime artifact control state (${forbiddenState}) is rejected`,
    async () => {
      const root = await Deno.makeTempDir();
      try {
        const target: NativeRuntimeTarget = {
          platform: "windows",
          architecture: "x86_64",
        };
        const artifactPath = await writeLocalArtifact(root);
        const binRoot = path.join(root, "bin");
        const nonce = `local-control-state-${forbiddenState}`;
        await Deno.mkdir(path.join(binRoot, "floorp"), { recursive: true });
        await Deno.writeTextFile(
          path.join(binRoot, "floorp", "old.txt"),
          "old-runtime",
        );

        await assertRejects(
          () =>
            installLocalRuntime({
              artifactPath,
              target,
              binRootDir: binRoot,
              operations: fakeLocalOperations(target, {
                nonce,
                forbiddenState,
              }),
            }),
          Error,
          "contains local control state",
        );

        assertEquals(
          await Deno.readTextFile(path.join(binRoot, "floorp", "old.txt")),
          "old-runtime",
        );
        await assertRejects(() =>
          Deno.stat(path.join(root, `.runtime-local-staging-${nonce}`))
        );
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    },
  );
}

Deno.test("local Runtime rejects artifacts reached through a symlinked install parent", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "windows",
      architecture: "x86_64",
    };
    const binRoot = path.join(root, "real-bin");
    await Deno.mkdir(path.join(binRoot, "floorp"), { recursive: true });
    await Deno.writeTextFile(
      path.join(binRoot, "floorp", "old.txt"),
      "old-runtime",
    );
    const aliasRoot = path.join(root, "runtime-alias");
    await Deno.symlink(
      binRoot,
      aliasRoot,
      { type: Deno.build.os === "windows" ? "junction" : "dir" },
    );
    const artifactPath = path.join(aliasRoot, "floorp-runtime.zip");
    await Deno.writeFile(artifactPath, new Uint8Array([1, 2, 3]));

    await assertRejects(
      () =>
        installLocalRuntime({
          artifactPath,
          target,
          binRootDir: binRoot,
          operations: fakeLocalOperations(target, { nonce: "unused" }),
        }),
      Error,
      "outside the Runtime install directory",
    );

    assertEquals(
      await Deno.stat(artifactPath).then((stat) => stat.isFile),
      true,
    );
    assertEquals(
      await Deno.readTextFile(path.join(binRoot, "floorp", "old.txt")),
      "old-runtime",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("local Runtime applies patches in staging before install", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "windows",
      architecture: "x86_64",
    };
    const artifactPath = await writeLocalArtifact(root);
    const binRoot = path.join(root, "bin");
    const patchApplicationCalls = { count: 0 };

    await installLocalRuntime({
      artifactPath,
      target,
      binRootDir: binRoot,
      operations: fakeLocalOperations(target, {
        nonce: "local-patches",
        patchApplicationCalls,
        writePatchState: true,
      }),
    });

    assertEquals(patchApplicationCalls.count, 1);
    assertEquals(
      await Deno.readTextFile(
        path.join(binRoot, "applied_patches", "fake.patch"),
      ),
      "fake patch",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("local Runtime can skip patch application for prepared artifacts", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "windows",
      architecture: "x86_64",
    };
    const artifactPath = await writeLocalArtifact(root);
    const binRoot = path.join(root, "bin");
    const patchApplicationCalls = { count: 0 };

    await installLocalRuntime({
      artifactPath,
      target,
      binRootDir: binRoot,
      skipPatchApplication: true,
      operations: fakeLocalOperations(target, {
        nonce: "local-skip-patches",
        patchApplicationCalls,
        writePatchState: true,
      }),
    });

    assertEquals(patchApplicationCalls.count, 0);
    await assertRejects(() =>
      Deno.stat(path.join(binRoot, "applied_patches", "fake.patch"))
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("local Runtime missing patch target leaves the existing install untouched", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "windows",
      architecture: "x86_64",
    };
    const artifactPath = await writeLocalArtifact(root);
    const binRoot = path.join(root, "bin");
    await Deno.mkdir(path.join(binRoot, "floorp"), { recursive: true });
    await Deno.writeTextFile(
      path.join(binRoot, "floorp", "old.txt"),
      "old-runtime",
    );
    const patchesDir = path.join(root, "patches");
    await Deno.mkdir(patchesDir, { recursive: true });
    await Deno.writeTextFile(
      path.join(patchesDir, "missing-target.patch"),
      `--- a/moz-src/missing.txt
+++ b/moz-src/missing.txt
@@ -1 +1 @@
-before
+after
`,
    );
    const operations = fakeLocalOperations(target, {
      nonce: "local-patch-failure",
    });

    await assertRejects(
      () =>
        installLocalRuntime({
          artifactPath,
          target,
          binRootDir: binRoot,
          operations: {
            ...operations,
            applyPatches: (resourceRoot, appliedPatchesDir) =>
              applyPatchesToTree({
                targetDir: resourceRoot,
                appliedPatchesDir,
                patchesDir,
                runCommand: () => {
                  try {
                    Deno.lstatSync(
                      path.join(resourceRoot, "moz-src", "missing.txt"),
                    );
                    return {
                      stdout: "",
                      stderr: "",
                      success: true,
                      code: 0,
                    };
                  } catch {
                    return {
                      stdout: "",
                      stderr: "missing patch target",
                      success: false,
                      code: 1,
                    };
                  }
                },
              }),
          },
        }),
      Error,
      "Patch failed: aborted",
    );

    assertEquals(
      await Deno.readTextFile(path.join(binRoot, "floorp", "old.txt")),
      "old-runtime",
    );
    await assertRejects(() =>
      Deno.stat(path.join(root, ".runtime-local-staging-local-patch-failure"))
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("local Runtime extraction failure leaves the existing install untouched", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "windows",
      architecture: "x86_64",
    };
    const artifactPath = await writeLocalArtifact(root);
    const binRoot = path.join(root, "bin");
    await Deno.mkdir(path.join(binRoot, "floorp"), { recursive: true });
    await Deno.writeTextFile(
      path.join(binRoot, "floorp", "old.txt"),
      "old-runtime",
    );

    await assertRejects(
      () =>
        installLocalRuntime({
          artifactPath,
          target,
          binRootDir: binRoot,
          operations: fakeLocalOperations(target, {
            nonce: "local-failure",
            extractionFailure: true,
          }),
        }),
      Error,
      "injected local extraction failure",
    );

    assertEquals(
      await Deno.readTextFile(path.join(binRoot, "floorp", "old.txt")),
      "old-runtime",
    );
    await assertRejects(() =>
      Deno.stat(path.join(root, ".runtime-local-staging-local-failure"))
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("local Runtime macOS install commits the final app plist paths", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "macos",
      architecture: "universal",
    };
    const artifactPath = await writeLocalArtifact(root, "floorp-runtime.dmg");
    const binRoot = path.join(root, "bin");

    const result = await installLocalRuntime({
      artifactPath,
      target,
      binRootDir: binRoot,
      operations: fakeLocalOperations(target, { nonce: "local-macos" }),
    });

    assertEquals(result.reused, false);
    assertEquals(result.artifactPath, artifactPath);

    const layout = runtimeLayoutFor(binRoot, localSyntheticArtifact(target));
    const version = await Deno.readTextFile(layout.legacyVersionFile);
    assertEquals(version, "000");

    const infoPlistPath = path.join(
      path.dirname(path.dirname(layout.applicationIni)),
      "Info.plist",
    );
    const content = await Deno.readTextFile(infoPlistPath);
    const finalDeveloperPath = path.join(binRoot, "floorp");
    assertEquals(
      content.split(`<string>${finalDeveloperPath}</string>`).length - 1,
      2,
    );
    assertEquals(
      content.includes(
        path.join(root, ".runtime-local-staging-local-macos", "floorp"),
      ),
      false,
    );

    const marker = JSON.parse(
      await Deno.readTextFile(path.join(binRoot, LOCAL_RUNTIME_MARKER)),
    ) as LocalRuntimeMarker;
    assertEquals(marker.platform, "macos");
    assertEquals(marker.architecture, "universal");
    assertEquals(marker.version, LOCAL_RUNTIME_VERSION);
    assertEquals(marker.buildId, LOCAL_RUNTIME_BUILD_ID);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("local Runtime Linux install writes the target layout and marker", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "linux",
      architecture: "x86_64",
    };
    const artifactPath = await writeLocalArtifact(
      root,
      "floorp-runtime.tar.xz",
    );
    const binRoot = path.join(root, "bin");

    const result = await installLocalRuntime({
      artifactPath,
      target,
      binRootDir: binRoot,
      operations: fakeLocalOperations(target, { nonce: "local-linux" }),
    });

    assertEquals(result.reused, false);

    const layout = runtimeLayoutFor(binRoot, localSyntheticArtifact(target));
    assertEquals(await Deno.readTextFile(layout.legacyVersionFile), "002");
    const executableInfo = await Deno.stat(layout.executable);
    assertEquals(executableInfo.isFile, true);

    const marker = JSON.parse(
      await Deno.readTextFile(path.join(binRoot, LOCAL_RUNTIME_MARKER)),
    ) as LocalRuntimeMarker;
    assertEquals(marker.platform, "linux");
    assertEquals(marker.architecture, "x86_64");
    assertEquals(marker.version, LOCAL_RUNTIME_VERSION);
    assertEquals(marker.buildId, LOCAL_RUNTIME_BUILD_ID);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("local Runtime missing artifact path fails before creating the bin root", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target: NativeRuntimeTarget = {
      platform: "windows",
      architecture: "x86_64",
    };
    const binRoot = path.join(root, "bin");

    await assertRejects(
      () =>
        installLocalRuntime({
          artifactPath: path.join(root, "missing.zip"),
          target,
          binRootDir: binRoot,
          operations: fakeLocalOperations(target, { nonce: "missing" }),
        }),
      Error,
      "does not exist",
    );

    await assertRejects(() => Deno.stat(binRoot));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("run installs a local Runtime artifact without the lock or network installers", async () => {
  const probe = runProbe();
  const localPaths: string[] = [];
  probe.dependencies.installLocal = (artifactPath) => {
    localPaths.push(artifactPath);
    return Promise.resolve();
  };

  await run({
    ...probe.dependencies,
    distribution: "debug",
    localArtifactPath: "  /tmp/runtime.zip  ",
  });

  assertEquals(localPaths, ["/tmp/runtime.zip"]);
  assertEquals(probe.calls, {
    loadLock: 0,
    installLock: 0,
    installDebug: 0,
    savePrefs: 1,
  });
});

Deno.test("run rejects an explicitly empty local Runtime artifact path", async () => {
  const probe = runProbe();
  const localPaths: string[] = [];
  probe.dependencies.installLocal = (artifactPath) => {
    localPaths.push(artifactPath);
    return Promise.resolve();
  };

  await assertRejects(
    () => run({ ...probe.dependencies, localArtifactPath: "   " }),
    Error,
    "must not be empty",
  );

  assertEquals(localPaths, []);
  assertEquals(probe.calls, {
    loadLock: 0,
    installLock: 0,
    installDebug: 0,
    savePrefs: 0,
  });
});

Deno.test("local Runtime format detection matches platform artifact extensions", () => {
  assertEquals(
    localRuntimeArtifactFormat("floorp-runtime.zip", {
      platform: "windows",
      architecture: "x86_64",
    }),
    { format: "zip", extractionPolicy: "zip-direct-floorp" },
  );
  assertEquals(
    localRuntimeArtifactFormat("floorp-runtime.tar.xz", {
      platform: "linux",
      architecture: "x86_64",
    }),
    { format: "tar.xz", extractionPolicy: "tar-xz-floorp" },
  );
  assertEquals(
    localRuntimeArtifactFormat("floorp-runtime.dmg", {
      platform: "macos",
      architecture: "universal",
    }),
    { format: "dmg", extractionPolicy: "dmg-floorp-app" },
  );
  for (
    const [artifactPath, target] of [
      [
        "floorp-runtime.zip",
        { platform: "linux", architecture: "x86_64" },
      ],
      [
        "floorp-runtime.tar.xz",
        { platform: "windows", architecture: "x86_64" },
      ],
      [
        "floorp-runtime.dmg",
        { platform: "windows", architecture: "x86_64" },
      ],
      [
        "floorp-runtime.zip",
        { platform: "macos", architecture: "universal" },
      ],
    ] as const
  ) {
    assertThrows(
      () => localRuntimeArtifactFormat(artifactPath, target),
      Error,
      "Unsupported local Runtime artifact",
    );
  }
});

Deno.test("materializeLocalRuntimeArtifact extracts the inner artifact from a container zip", async () => {
  const root = await Deno.makeTempDir();
  try {
    const containerPath = path.join(root, "linux-artifacts.zip");
    await Deno.writeFile(
      containerPath,
      zipSync({
        "inner-runtime.tar.xz": strToU8("inner-runtime"),
      }),
    );

    const materialized = await materializeLocalRuntimeArtifact(
      containerPath,
      { platform: "linux", architecture: "x86_64" },
      root,
    );

    assertEquals(path.basename(materialized.path), "inner-runtime.tar.xz");
    assertEquals(await Deno.readTextFile(materialized.path), "inner-runtime");
    assert(materialized.cleanupRoot);
    assertEquals(
      path.dirname(path.dirname(materialized.path)),
      materialized.cleanupRoot,
    );
    await Deno.remove(materialized.cleanupRoot, { recursive: true });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
