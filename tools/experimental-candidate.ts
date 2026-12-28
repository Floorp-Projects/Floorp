// SPDX-License-Identifier: MPL-2.0

import * as path from "@std/path";
import { cp } from "node:fs/promises";
import * as Builder from "./src/builder.ts";
import { PROJECT_ROOT } from "./src/defines.ts";
import {
  betaProduct,
  candidateReceipt,
  parsePrivateCandidatePin,
  PREVIEW_PACKAGE,
  PREVIEW_RUNTIME_ARTIFACT,
  previewPatchPaths,
  type PrivateCandidatePin,
  privateCandidateVersion,
  requirePreviewAssets,
  stagePreviewOutput,
  verifyPrivateRuntime,
} from "./src/experimental_candidate.ts";
import { checked, sha256File } from "./src/preview_io.ts";
import { packageDaylight } from "./src/daylight_package.ts";
import { validateLocalDaylight } from "./src/local_daylight.ts";
import * as Injector from "./src/injector.ts";
import {
  assertSafeFilesystemTree,
  extractTarXzSafely,
  extractZipSafely,
} from "./src/runtime_archive.ts";
import * as Symlinker from "./src/symlinker.ts";

const NATIVE_PROBE = `
  const all = Services.dirsvc.get("GreD", Ci.nsIFile);
  all.append("chrome.manifest");
  Components.manager.QueryInterface(Ci.nsIComponentRegistrar).autoRegister(all);
  const {AppConstants} = ChromeUtils.importESModule("resource://gre/modules/AppConstants.sys.mjs");
  const {NoranekoConstants} = ChromeUtils.importESModule("resource://noraneko/modules/NoranekoConstants.sys.mjs");
  print("FLOORP_PREVIEW " + JSON.stringify([
    AppConstants.MOZ_UPDATE_CHANNEL,
    Services.prefs.getDefaultBranch("").getCharPref("app.update.channel", ""),
    NoranekoConstants.version2,
    NoranekoConstants.buildID2,
  ]));`;

async function readJson(file: string): Promise<unknown> {
  return JSON.parse(await Deno.readTextFile(file));
}

type ProductPin =
  & Pick<PrivateCandidatePin, "buildId" | "buildId2" | "geckoVersion">
  & ({ flavor: "daylight"; displayVersion: string } | {
    flavor: "starlight";
    train: PrivateCandidatePin["train"];
    displayVersion?: string;
  });

function requireIniIdentity(
  applicationIni: string,
  pin: ProductPin,
): void {
  const section = /(?:^|\n)\[App\]\r?\n((?:(?!\r?\n\[).)*)/s.exec(
    applicationIni,
  )?.[1];
  if (!section) throw new Error("Runtime application.ini is missing [App]");
  const lines = section.trim().split(/\r?\n/);
  for (
    const [name, value] of Object.entries({
      Name: "Floorp",
      Vendor: "Ablaze",
      Profile: pin.flavor === "daylight"
        ? "Floorp-Daylight"
        : "Floorp-Starlight",
      RemotingName: `floorp-${pin.flavor}`,
      BuildID: pin.buildId,
      Version: pin.geckoVersion,
    })
  ) {
    const matching = lines.filter((line) => line.startsWith(`${name}=`));
    if (matching.length !== 1 || matching[0] !== `${name}=${value}`) {
      throw new Error(`Runtime application.ini has the wrong ${name}`);
    }
  }
}

async function unpackApprovedRuntime(
  input: string,
  workspace: string,
  pin: PrivateCandidatePin,
) {
  const archive = path.join(input, "archive.zip");
  const observation = path.join(input, "observation.zip");
  const primaryRoot = path.join(workspace, "primary");
  const observationRoot = path.join(workspace, "native");
  const appRoot = path.join(workspace, "app");
  await Deno.mkdir(primaryRoot);
  await Deno.mkdir(observationRoot);
  await Deno.mkdir(appRoot);
  await extractZipSafely(archive, primaryRoot, undefined, {
    approvedHostedDigest: pin.archive.digest,
  });
  await extractZipSafely(observation, observationRoot, undefined, {
    approvedHostedDigest: pin.observation.digest,
  });

  const primaryNames = Array.from(
    Deno.readDirSync(primaryRoot),
    (entry) => entry.name,
  ).sort();
  const approvedNames = [
    "dist-host",
    "floorp-application.ini",
    `${PREVIEW_RUNTIME_ARTIFACT}.tar.xz`,
    "runtime-source-provenance.json",
  ].sort();
  if (JSON.stringify(primaryNames) !== JSON.stringify(approvedNames)) {
    throw new Error(
      "Preview Runtime artifact has an unexpected root inventory",
    );
  }
  const observationNames = Array.from(
    Deno.readDirSync(observationRoot),
    (entry) => entry.name,
  );
  if (
    observationNames.length !== 1 ||
    observationNames[0] !== "runtime-product-observation.json"
  ) {
    throw new Error("Preview native observation has an unexpected inventory");
  }

  const source = await readJson(
    path.join(primaryRoot, "runtime-source-provenance.json"),
  );
  verifyPrivateRuntime(
    pin,
    {
      run: await readJson(path.join(input, "run.json")),
      archive: await readJson(path.join(input, "archive.json")),
      observation: await readJson(path.join(input, "observation.json")),
    },
    await readJson(
      path.join(observationRoot, "runtime-product-observation.json"),
    ),
    source,
  );

  await extractTarXzSafely(
    path.join(primaryRoot, `${PREVIEW_RUNTIME_ARTIFACT}.tar.xz`),
    appRoot,
    "floorp",
  );
  const floorp = path.join(appRoot, "floorp");
  const packedIni = await Deno.readTextFile(
    path.join(floorp, "application.ini"),
  );
  requireIniIdentity(packedIni, { ...pin, flavor: "starlight" });
  if (
    packedIni !==
      await Deno.readTextFile(path.join(primaryRoot, "floorp-application.ini"))
  ) {
    throw new Error(
      "Runtime packaged and diagnostic application.ini bytes differ",
    );
  }
  return { floorp, appRoot, source };
}

async function assembleProductFiles(
  floorp: string,
  pin: ProductPin,
  machineVersion: string,
  workspace: string,
) {
  const patchFiles = await previewPatchPaths(
    new URL("./", import.meta.url),
    pin,
  );
  for (const file of patchFiles) {
    const options = {
      cwd: floorp,
      env: { GIT_CEILING_DIRECTORIES: workspace },
    };
    try {
      await checked("git", ["apply", "--check", "--reverse", file], options);
    } catch {
      await checked("git", ["apply", "--whitespace=nowarn", file], options);
    }
  }
  const glue = await Deno.readTextFile(
    path.join(floorp, "moz-src/browser/components/BrowserGlue.sys.mjs"),
  );
  if (
    !glue.includes(
      'ChromeUtils.importESModule("resource://noraneko/modules/NoranekoStartup.sys.mjs")',
    )
  ) {
    throw Error("Missing Floorp startup import in packaged BrowserGlue");
  }
  Symlinker.run();
  await Builder.run("production", pin.buildId2, { machineVersion });
  const candidate = path.join(floorp, "noraneko-candidate");
  await cp(path.join(PROJECT_ROOT, "_dist/noraneko"), candidate, {
    recursive: true,
    dereference: true,
    force: false,
    errorOnExist: true,
  });
  await assertSafeFilesystemTree(candidate);
  await requirePreviewAssets(candidate);
  Injector.createManifest("production", candidate);
  await Deno.writeTextFile(
    path.join(floorp, "chrome.manifest"),
    "\nmanifest noraneko-candidate/noraneko.manifest\n",
    { append: true },
  );
  await checked(Deno.execPath(), [
    "run",
    "--allow-read",
    "--allow-write",
    path.join(PROJECT_ROOT, "tools/scripts/xhtml.ts"),
    floorp,
  ]);
  await Deno.writeTextFile(
    path.join(floorp, "browser/buildid2"),
    pin.buildId2,
    { createNew: true },
  );
  // A Windows checkout mounted in Linux may have CRLF even in shell scripts.
  for (const name of ["override.sh", "override.ini"]) {
    const text = await Deno.readTextFile(
      path.join(PROJECT_ROOT, "static/gecko/pref", name),
    );
    await Deno.writeTextFile(
      path.join(workspace, name),
      text.replaceAll("\r\n", "\n"),
      { createNew: true },
    );
  }
  const prefs = path.join(floorp, "browser/defaults/preferences/firefox.js");
  await checked("bash", [path.join(workspace, "override.sh"), prefs], {
    env: { TMPDIR: workspace },
  });
  // override.sh replaces the source with a private mktemp file.
  await Deno.chmod(prefs, 0o644);
}

async function applyFloorpProduct(
  floorp: string,
  pin: ProductPin,
  machineVersion: string,
  workspace: string,
) {
  await assembleProductFiles(floorp, pin, machineVersion, workspace);
  const distribution = path.join(floorp, "distribution");
  await Deno.mkdir(distribution, { recursive: true });
  await Deno.writeTextFile(
    path.join(distribution, "policies.json"),
    JSON.stringify({ policies: { DisableAppUpdate: true } }),
    { createNew: true },
  );
}

async function nativeBeta(
  flavor: "daylight" | "starlight",
  buildId: string,
  buildId2: string,
  sequence: string,
) {
  const lock = JSON.parse(
    await Deno.readTextFile(
      new URL("../.github/daylight/beta.json", import.meta.url),
    ),
  );
  return betaProduct(
    flavor,
    lock,
    Builder.packageVersion(),
    buildId,
    buildId2,
    sequence,
  );
}

/** Only for a freshly built, signature-verifying Runtime on the product train. */
export async function assembleDaylightProduct(
  floorp: string,
  buildId: string,
  buildId2: string,
  snapshotSequence: string,
  workspace: string,
) {
  const { pin, version } = await nativeBeta(
    "daylight",
    buildId,
    buildId2,
    snapshotSequence,
  );
  requireIniIdentity(
    await Deno.readTextFile(path.join(floorp, "application.ini")),
    pin,
  );
  await assembleProductFiles(floorp, pin, version.machineVersion, workspace);
  return version;
}

/** Only for a same-job Linux Runtime. Never accepted by the release writer. */
export async function assembleStarlightPreview(
  archive: string,
  buildId: string,
  buildId2: string,
  sequence: string,
  workspace: string,
  output: string,
) {
  if (Deno.build.os !== "linux" || Deno.build.arch !== "x86_64") {
    throw new Error("Starlight Beta preview requires Linux x86_64");
  }
  const { pin, version } = await nativeBeta(
    "starlight",
    buildId,
    buildId2,
    sequence,
  );
  const appRoot = path.join(workspace, "product");
  await Deno.mkdir(appRoot);
  await extractTarXzSafely(archive, appRoot, "floorp");
  const floorp = path.join(appRoot, "floorp");
  requireIniIdentity(
    await Deno.readTextFile(path.join(floorp, "application.ini")),
    pin,
  );
  await assertSafeFilesystemTree(floorp);
  await applyFloorpProduct(floorp, pin, version.machineVersion, workspace);
  await provePrivateBuild(floorp, pin, version.machineVersion, workspace);
  await assertSafeFilesystemTree(floorp);
  await stagePreviewOutput(output, async (staged) => {
    const file = path.join(staged, PREVIEW_PACKAGE);
    await checked("tar", ["-cJf", file, "-C", appRoot, "floorp"]);
    const report = {
      pin,
      version,
      archive: { filename: PREVIEW_PACKAGE, ...await sha256File(file) },
    };
    await Deno.writeTextFile(
      path.join(staged, "assembly.json"),
      JSON.stringify(report),
      { createNew: true },
    );
  });
}

async function provePrivateBuild(
  floorp: string,
  pin: ProductPin,
  machineVersion: string,
  workspace: string,
) {
  const binary = path.join(floorp, "floorp");
  const home = path.join(workspace, "private-home");
  await Deno.mkdir(home);
  const options: Deno.CommandOptions = {
    cwd: workspace,
    clearEnv: true,
    env: {
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, "config"),
      XDG_CACHE_HOME: path.join(home, "cache"),
      XDG_DATA_HOME: path.join(home, "data"),
      MOZ_HEADLESS: "1",
      MOZ_DISABLE_NONLOCAL_CONNECTIONS: "1",
    },
  };
  const version = await checked(binary, ["--full-version"], options);
  // Firefox Beta reports the display version on the CLI and the base in application.ini.
  const cliVersion = pin.displayVersion ?? pin.geckoVersion;
  const words = version.trim().split(/\s+/);
  if (
    (version.match(/(?<![0-9])[0-9]{14}(?![0-9])/g) ?? []).length !== 2 ||
    words.slice(-3).join(" ") !==
      `${cliVersion} ${pin.buildId} ${pin.buildId}`
  ) {
    throw new Error(
      "Assembled preview has a different Gecko version or BuildID pair",
    );
  }
  const probe = await checked(
    binary,
    ["--xpcshell", "-e", NATIVE_PROBE],
    options,
  );
  const observed = probe.split(/\r?\n/).filter((line) =>
    line.startsWith("FLOORP_PREVIEW ")
  );
  if (
    observed.length !== 1 ||
    JSON.stringify(JSON.parse(observed[0].slice("FLOORP_PREVIEW ".length))) !==
      JSON.stringify([
        pin.flavor,
        pin.flavor,
        machineVersion,
        pin.buildId2,
      ])
  ) {
    throw new Error(
      "Assembled preview compiled channel or Floorp version identity mismatch",
    );
  }
}

async function localDaylight(input: string, output: string, checkout: string) {
  const archive = path.join(input, "runtime.tar.xz");
  const hash = await sha256File(archive);
  const receipt = validateLocalDaylight(
    await readJson(path.join(input, "pin.json")),
    await readJson(path.join(input, "runtime-source-provenance.json")),
    checkout,
    (await Deno.readTextFile(path.join(input, "runtime-tree.txt"))).trim(),
    hash.sha256,
    Builder.packageVersion(),
  );
  const product = { ...receipt, flavor: "daylight" as const };
  await packageDaylight(output, receipt, async (workspace, appRoot) => {
    const copy = path.join(workspace, "runtime.tar.xz");
    await Deno.copyFile(archive, copy);
    if ((await sha256File(copy)).sha256 !== hash.sha256) {
      throw new Error("Runtime changed during staging");
    }
    await extractTarXzSafely(copy, appRoot, "floorp");
    const app = path.join(appRoot, "floorp");
    requireIniIdentity(
      await Deno.readTextFile(path.join(app, "application.ini")),
      product,
    );
  }, async (app, workspace) => {
    await applyFloorpProduct(
      app,
      product,
      receipt.version.machineVersion,
      workspace,
    );
    await provePrivateBuild(
      app,
      product,
      receipt.version.machineVersion,
      workspace,
    );
  });
}

if (import.meta.main) {
  const [mode, inputPath, outputPath, approvedFloorpSha] = Deno.args;
  try {
    if (
      (mode !== "inspect" && mode !== "package" && mode !== "local-daylight") ||
      !inputPath || !outputPath ||
      !approvedFloorpSha || Deno.args.length !== 4
    ) {
      throw new Error(
        "Usage: experimental-candidate.ts inspect|package|local-daylight <input-dir> <new-output-dir> <approved Floorp SHA>",
      );
    }
    if (Deno.build.os !== "linux" || Deno.build.arch !== "x86_64") {
      throw new Error("This private candidate is Linux x86_64 only");
    }
    const checkout =
      (await checked("git", ["rev-parse", "HEAD"], { cwd: PROJECT_ROOT }))
        .trim();
    if (checkout !== approvedFloorpSha) {
      throw new Error("Candidate checkout differs from approved Floorp SHA");
    }
    if (mode !== "inspect") {
      const status = await checked("git", [
        "status",
        "--porcelain",
        "--untracked-files=all",
      ], {
        cwd: PROJECT_ROOT,
      });
      if (status.trim()) {
        throw new Error(
          "Private packaging requires a clean approved Floorp checkout",
        );
      }
    }
    const input = path.resolve(inputPath);
    const output = path.resolve(outputPath);
    Deno.chdir(PROJECT_ROOT);
    if (mode === "local-daylight") {
      await localDaylight(input, output, checkout);
      Deno.exit(0);
    }
    const pin = parsePrivateCandidatePin(
      await readJson(path.join(input, "pin.json")),
      checkout,
    );
    const baseVersion = Builder.packageVersion();
    const version = privateCandidateVersion(pin, baseVersion);
    const workspace = await Deno.makeTempDir({
      prefix: "floorp-experimental-preview-",
    });
    try {
      const { floorp, appRoot, source } = await unpackApprovedRuntime(
        input,
        workspace,
        pin,
      );
      if (mode === "inspect") {
        console.log(
          JSON.stringify(
            { phase: "runtime-intake-only", pin, version },
            null,
            2,
          ),
        );
      } else {
        const product = { ...pin, flavor: "starlight" as const };
        await applyFloorpProduct(
          floorp,
          product,
          version.machineVersion,
          workspace,
        );
        await provePrivateBuild(
          floorp,
          product,
          version.machineVersion,
          workspace,
        );
        const packageFile = path.join(workspace, PREVIEW_PACKAGE);
        await checked("tar", ["-cJf", packageFile, "-C", appRoot, "floorp"]);
        const archive = {
          filename: PREVIEW_PACKAGE,
          ...await sha256File(packageFile),
        };
        const receipt = candidateReceipt(pin, source, baseVersion, archive);
        await stagePreviewOutput(output, async (staged) => {
          await Deno.copyFile(packageFile, path.join(staged, PREVIEW_PACKAGE));
          await Deno.writeTextFile(
            path.join(staged, "experimental-candidate.json"),
            JSON.stringify(receipt, null, 2) + "\n",
            { createNew: true },
          );
        });
      }
    } finally {
      await Deno.remove(workspace, { recursive: true });
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    Deno.exitCode = 1;
  }
}
