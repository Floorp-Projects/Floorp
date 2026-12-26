// SPDX-License-Identifier: MPL-2.0

import * as path from "@std/path";
import * as Builder from "./src/builder.ts";
import { PROJECT_ROOT } from "./src/defines.ts";
import {
  privateCandidateVersion,
  stagePreviewOutput,
} from "./src/experimental_candidate.ts";
import { checked, sha256File } from "./src/preview_io.ts";
import {
  assembleProductFiles,
  provePrivateBuild,
  unpackApprovedRuntime,
} from "./experimental-candidate.ts";
import {
  bindStarlightRoute,
  createStarlightFullMar,
  createStarlightReceipt,
  generatePrecomplete,
  parseApprovedStarlightPinBytes,
  probeStarlightUpdater,
  STARLIGHT_DRAFT_UPDATE_XML,
  STARLIGHT_PACKAGE,
  STARLIGHT_RECEIPT,
  STARLIGHT_UNSIGNED_MAR,
  starlightDraftUpdateXml,
  validateStarlightInputNames,
  validateStarlightProductTree,
  verifyStarlightCandidateDirectory,
  verifyStarlightCandidateDirectoryStatic,
} from "./src/starlight_candidate.ts";

async function readJson(file: string): Promise<unknown> {
  return JSON.parse(await Deno.readTextFile(file));
}

async function validateInputInventory(input: string): Promise<void> {
  const entries = [];
  for await (const entry of Deno.readDir(input)) entries.push(entry);
  validateStarlightInputNames(entries.map((entry) => entry.name));
  const tools = entries.find((entry) => entry.name === "mar-tools");
  if (!tools?.isDirectory) {
    throw new Error("Starlight MAR tools input is not a directory");
  }
}

async function prepareStarlightCandidate(
  input: string,
  output: string,
  checkout: string,
  approvedPinSha256: unknown,
): Promise<void> {
  await validateInputInventory(input);
  const pin = parseApprovedStarlightPinBytes(
    await Deno.readFile(path.join(input, "pin.json")),
    approvedPinSha256,
    checkout,
  );
  const packageVersion = Builder.packageVersion();
  const version = privateCandidateVersion(pin, packageVersion);
  const workspace = await Deno.makeTempDir({
    prefix: "floorp-starlight-candidate-",
  });
  try {
    const { floorp, appRoot, source } = await unpackApprovedRuntime(
      input,
      workspace,
      pin,
    );
    await assembleProductFiles(
      floorp,
      pin,
      version.machineVersion,
      workspace,
    );
    await Deno.writeTextFile(
      path.join(floorp, "starlight-version.json"),
      JSON.stringify(version),
      { createNew: true },
    );
    const updateUtils = path.join(floorp, "modules/UpdateUtils.sys.mjs");
    await Deno.writeTextFile(
      updateUtils,
      bindStarlightRoute(
        await Deno.readTextFile(updateUtils),
        pin.update.feedUrlPrefix,
      ),
    );
    await generatePrecomplete(floorp);
    await validateStarlightProductTree(floorp, pin, version);
    await probeStarlightUpdater(floorp);
    await provePrivateBuild(floorp, pin, version.machineVersion, workspace);
    await validateStarlightProductTree(floorp, pin, version);

    const packageFile = path.join(workspace, STARLIGHT_PACKAGE);
    await checked("tar", ["-cJf", packageFile, "-C", appRoot, "floorp"]);
    const packageIdentity = {
      filename: STARLIGHT_PACKAGE,
      ...await sha256File(packageFile),
    };
    const unsignedMar = await createStarlightFullMar({
      app: floorp,
      toolsDirectory: path.join(input, "mar-tools"),
      toolsPin: pin.marTools,
      output: path.join(workspace, STARLIGHT_UNSIGNED_MAR),
      geckoVersion: pin.geckoVersion,
      workspace,
    });
    const receipt = createStarlightReceipt(
      pin,
      source,
      packageVersion,
      packageIdentity,
      unsignedMar,
    );
    const updateXml = starlightDraftUpdateXml(pin, version, unsignedMar);
    await stagePreviewOutput(output, async (staged) => {
      await Deno.copyFile(
        packageFile,
        path.join(staged, STARLIGHT_PACKAGE),
      );
      await Deno.copyFile(
        path.join(workspace, STARLIGHT_UNSIGNED_MAR),
        path.join(staged, STARLIGHT_UNSIGNED_MAR),
      );
      await Deno.writeTextFile(
        path.join(staged, STARLIGHT_DRAFT_UPDATE_XML),
        updateXml,
        { createNew: true },
      );
      await Deno.writeTextFile(
        path.join(staged, STARLIGHT_RECEIPT),
        JSON.stringify(receipt, null, 2) + "\n",
        { createNew: true },
      );
    });
    console.log(JSON.stringify(
      {
        output,
        qualification: receipt.qualification,
        channel: receipt.channel,
        machineVersion: version.machineVersion,
        publicationAuthorized: receipt.publicationAuthorized,
        updateWriterEligible: receipt.updateWriterEligible,
      },
      null,
      2,
    ));
  } finally {
    await Deno.remove(workspace, { recursive: true });
  }
}

async function verifyStarlightCandidate(
  candidate: string,
  approvedPinFile: string,
  checkout: string,
  approvalFile: string,
  execute: boolean,
): Promise<void> {
  const pinValue = await readJson(approvedPinFile);
  const approvalValue = await readJson(approvalFile);
  const packageVersion = Builder.packageVersion();
  const receipt = execute
    ? await verifyStarlightCandidateDirectory(
      candidate,
      pinValue,
      checkout,
      packageVersion,
      approvalValue,
      {
        prove: (app, pin, version, workspace) =>
          provePrivateBuild(
            app,
            pin,
            version.machineVersion,
            workspace,
          ),
      },
    )
    : await verifyStarlightCandidateDirectoryStatic(
      candidate,
      pinValue,
      checkout,
      packageVersion,
      approvalValue,
    );
  console.log(JSON.stringify(
    {
      candidate,
      qualification: receipt.qualification,
      channel: receipt.channel,
      machineVersion: receipt.version.machineVersion,
      publicationAuthorized: receipt.publicationAuthorized,
      updateWriterEligible: receipt.updateWriterEligible,
    },
    null,
    2,
  ));
}

if (import.meta.main) {
  const [mode, first, second, third, fourth] = Deno.args;
  try {
    const prepare = mode === "prepare" && Deno.args.length === 5;
    const verify = mode === "verify" && Deno.args.length === 5;
    const verifyStatic = mode === "verify-static" && Deno.args.length === 5;
    if ((!prepare && !verify && !verifyStatic) || !first) {
      throw new Error(
        "Usage: starlight-candidate.ts prepare <input-dir> <new-output-dir> <approved Floorp SHA> <approved pin SHA256>\n" +
          "       starlight-candidate.ts verify <candidate-dir> <approved-pin.json> <approved Floorp SHA> <approval.json>\n" +
          "       starlight-candidate.ts verify-static <candidate-dir> <approved-pin.json> <approved Floorp SHA> <approval.json>",
      );
    }
    if (Deno.build.os !== "linux" || Deno.build.arch !== "x86_64") {
      throw new Error("This private Starlight candidate is Linux x86_64 only");
    }
    const approvedFloorpSha = third;
    if (!approvedFloorpSha || !/^[0-9a-f]{40}$/.test(approvedFloorpSha)) {
      throw new Error("Approved Floorp SHA must be a lowercase commit SHA");
    }
    const checkout =
      (await checked("git", ["rev-parse", "HEAD"], { cwd: PROJECT_ROOT }))
        .trim();
    if (checkout !== approvedFloorpSha) {
      throw new Error("Candidate checkout differs from approved Floorp SHA");
    }
    const status = await checked("git", [
      "status",
      "--porcelain",
      "--untracked-files=all",
    ], { cwd: PROJECT_ROOT });
    if (status.trim()) {
      throw new Error(
        "Starlight candidate preparation or verification requires a clean approved Floorp checkout",
      );
    }
    Deno.chdir(PROJECT_ROOT);
    if (prepare) {
      if (!second) throw new Error("Missing Starlight output directory");
      await prepareStarlightCandidate(
        path.resolve(first),
        path.resolve(second),
        checkout,
        fourth,
      );
    } else {
      if (!second) throw new Error("Missing approved Starlight pin file");
      if (!fourth) throw new Error("Missing approved Starlight artifact file");
      await verifyStarlightCandidate(
        path.resolve(first),
        path.resolve(second),
        checkout,
        fourth,
        verify,
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    Deno.exitCode = 1;
  }
}
