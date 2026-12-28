// SPDX-License-Identifier: MPL-2.0

import * as path from "@std/path";
import {
  derivePackageVersionMetadata,
  readMetadataObject,
} from "./package_version_metadata.ts";
import { validateBuildId, validateUuidV7 } from "./release_provenance.ts";

export const PREVIEW_RUNTIME = "Floorp-Projects/Floorp-Runtime";
export const PREVIEW_WORKFLOW = ".github/workflows/validate-runtime-source.yml";
export const PREVIEW_RUNTIME_ARTIFACT = "floorp-linux-x86_64-moz-artifact";
export const PREVIEW_OBSERVATION = "runtime-product-observation-linux-x86_64";
export const PREVIEW_PACKAGE = "floorp-starlight-linux-x86_64-private.tar.xz";

const PREVIEW_TARGET = "Linux/x86_64";
const PIN_SCHEMA = "experimental-v2-validation";
const HEX_SHA = /^(?!0{40}$)[a-f0-9]{40}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;

interface ArtifactPin {
  id: number;
  digest: string;
}

export interface PrivateCandidatePin {
  floorpSha: string;
  runtimeSha: string;
  runtimeRunId: number;
  runtimeRunAttempt: number;
  train: "release" | "beta";
  buildId: string;
  buildId2: string;
  geckoVersion: string;
  displayVersion?: string;
  snapshotSequence: string;
  archive: ArtifactPin;
  observation: ArtifactPin;
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function exact(value: unknown, pattern: RegExp, label: string): string {
  if (typeof value !== "string" || pattern.exec(value)?.[0] !== value) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function positiveId(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

export function parseDaylightBetaPin(value: unknown): {
  version: string;
  display: string;
} {
  const pin = object(value, "Daylight Beta pin");
  const keys = Object.keys(pin).sort();
  if (
    keys.join(",") !==
      ["combined", "commit", "display", "tree", "version"].join(",")
  ) {
    throw new Error("Invalid Daylight Beta pin");
  }
  const version = exact(
    pin.version,
    /^[1-9][0-9]{1,3}\.0$/,
    "Daylight Beta version",
  );
  const display = exact(
    pin.display,
    new RegExp(`^${version.replaceAll(".", "\\.")}b[1-9][0-9]*$`),
    "Daylight Beta display version",
  );
  for (const key of ["commit", "tree", "combined"] as const) {
    exact(pin[key], HEX_SHA, `Daylight Beta ${key}`);
  }
  return { version, display };
}

/** Both native builds use the reviewed Beta snapshot, with separate sequence spaces. */
export function betaProduct(
  flavor: "daylight" | "starlight",
  lock: unknown,
  packageVersion: string,
  buildId: string,
  buildId2: string,
  snapshotSequence: string,
) {
  if (flavor !== "daylight" && flavor !== "starlight") {
    throw new Error("Unexpected Beta product");
  }
  const beta = parseDaylightBetaPin(lock);
  exact(snapshotSequence, /^[1-9][0-9]{0,4}$/, "snapshot sequence");
  if (Number(snapshotSequence) > 65535) {
    throw new Error("Invalid snapshot sequence");
  }
  const pin = {
    flavor,
    train: "beta" as const,
    geckoVersion: beta.version,
    displayVersion: beta.display,
    buildId: validateBuildId(buildId, "Beta BuildID"),
    buildId2: validateUuidV7(buildId2),
  };
  const version = derivePackageVersionMetadata(packageVersion, {
    schemaVersion: 1,
    flavor,
    geckoVersion: pin.geckoVersion,
    buildDate: buildId.slice(0, 4) + "-" + buildId.slice(4, 6) + "-" +
      buildId.slice(6, 8),
    snapshotSequence,
  });
  return { pin, version };
}

function expect(value: unknown, approved: unknown, label: string): void {
  if (value !== approved) throw new Error(`Unexpected ${label}`);
}

function artifactPin(value: unknown, label: string): ArtifactPin {
  const { id, digest } = readMetadataObject(value, label, ["id", "digest"]);
  return {
    id: positiveId(id, `${label} ID`),
    digest: exact(digest, DIGEST, `${label} digest`),
  };
}

export function parsePrivateCandidatePin(
  value: unknown,
  floorpHead: string,
): PrivateCandidatePin {
  const fields = readMetadataObject(value, "private candidate pin", [
    "schema",
    "floorpSha",
    "runtimeSha",
    "runtimeRunId",
    "runtimeRunAttempt",
    "train",
    "flavor",
    "target",
    "buildId",
    "buildId2",
    "geckoVersion",
    "displayVersion",
    "snapshotSequence",
    "archive",
    "observation",
  ]);
  expect(fields.schema, PIN_SCHEMA, "private candidate pin schema");
  expect(fields.flavor, "starlight", "private candidate flavor");
  expect(fields.target, PREVIEW_TARGET, "private candidate target");
  const floorpSha = exact(fields.floorpSha, HEX_SHA, "approved Floorp SHA");
  expect(floorpHead, floorpSha, "checked-out Floorp SHA");
  const train = fields.train;
  if (train !== "release" && train !== "beta") {
    throw new Error("Invalid Starlight Runtime train");
  }
  const geckoVersion = exact(
    fields.geckoVersion,
    /^\d+\.\d+(?:\.\d+)?$/,
    "Gecko base version",
  );
  const displayVersion = train === "beta"
    ? exact(
      fields.displayVersion,
      /^[1-9]\d*\.0b[1-9]\d*$/,
      "Gecko Beta display version",
    )
    : undefined;
  if (
    displayVersion?.split("b")[0] !==
      (train === "beta" ? geckoVersion : undefined) ||
    (train === "release" && fields.displayVersion !== undefined)
  ) {
    throw new Error(
      "Gecko display version does not match the approved train and base",
    );
  }
  const archive = artifactPin(fields.archive, "Runtime primary archive");
  const observation = artifactPin(
    fields.observation,
    "Runtime native observation",
  );
  if (archive.id === observation.id || archive.digest === observation.digest) {
    throw new Error(
      "Runtime primary and native observation must be distinct artifacts",
    );
  }
  return {
    floorpSha,
    runtimeSha: exact(fields.runtimeSha, HEX_SHA, "approved Runtime SHA"),
    runtimeRunId: positiveId(fields.runtimeRunId, "Runtime workflow run ID"),
    runtimeRunAttempt: positiveId(
      fields.runtimeRunAttempt,
      "Runtime workflow run attempt",
    ),
    train,
    buildId: validateBuildId(fields.buildId, "approved Runtime BuildID"),
    buildId2: validateUuidV7(fields.buildId2, "approved Floorp BuildID2"),
    geckoVersion,
    ...(displayVersion === undefined ? {} : { displayVersion }),
    snapshotSequence: exact(
      fields.snapshotSequence,
      /^[1-9][0-9]*$/,
      "snapshot sequence",
    ),
    archive,
    observation,
  };
}

function verifyRestArtifact(
  value: unknown,
  pin: PrivateCandidatePin,
  approved: ArtifactPin,
  name: string,
): void {
  const record = object(value, "REST artifact");
  expect(record.id, approved.id, `${name} ID`);
  expect(record.name, name, `${name} name`);
  expect(record.digest, approved.digest, `${name} digest`);
  expect(record.expired, false, `${name} expiry`);
  const run = object(record.workflow_run, "REST artifact's workflow run");
  expect(run.id, pin.runtimeRunId, `${name} workflow run`);
  expect(run.head_sha, pin.runtimeSha, `${name} workflow head SHA`);
}

export function verifyPrivateRuntime(
  pin: PrivateCandidatePin,
  snapshot: { run: unknown; archive: unknown; observation: unknown },
  nativeValue: unknown,
  sourceValue: unknown,
): void {
  const run = object(snapshot.run, "REST workflow run");
  expect(run.id, pin.runtimeRunId, "Runtime workflow run ID");
  expect(
    run.run_attempt,
    pin.runtimeRunAttempt,
    "Runtime workflow run attempt",
  );
  expect(run.head_sha, pin.runtimeSha, "Runtime workflow head SHA");
  expect(run.path, PREVIEW_WORKFLOW, "Runtime workflow path");
  expect(run.event, "workflow_dispatch", "Runtime workflow event");
  expect(run.status, "completed", "Runtime workflow status");
  expect(run.conclusion, "success", "Runtime workflow conclusion");
  for (const field of ["repository", "head_repository"]) {
    const repository = object(run[field], `Runtime run ${field}`).full_name;
    if (
      typeof repository !== "string" ||
      repository.toLowerCase() !== PREVIEW_RUNTIME.toLowerCase()
    ) {
      throw new Error(`Unexpected Runtime run ${field}`);
    }
  }
  const createdAt = exact(
    run.created_at,
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/,
    "Runtime workflow creation time",
  );
  expect(createdAt.replace(/\D/g, ""), pin.buildId, "Runtime workflow BuildID");
  verifyRestArtifact(
    snapshot.archive,
    pin,
    pin.archive,
    PREVIEW_RUNTIME_ARTIFACT,
  );
  verifyRestArtifact(
    snapshot.observation,
    pin,
    pin.observation,
    PREVIEW_OBSERVATION,
  );

  const native = object(nativeValue, "native Runtime observation");
  for (
    const [key, value] of Object.entries({
      platform: "Linux",
      arch: "x86_64",
      artifact_id: pin.archive.id,
      artifact_digest: pin.archive.digest,
      observed_build_id: pin.buildId,
      observed_update_channel: "starlight",
    })
  ) expect(native[key], value, `native Runtime observation ${key}`);

  const source = object(sourceValue, "compiled Runtime source provenance");
  expect(source.schema_version, 1, "compiled Runtime source schema");
  expect(source.runtime_commit, pin.runtimeSha, "compiled Runtime SHA");
  const upstream = object(source.upstream, "compiled upstream source");
  expect(
    upstream.repository,
    "mozilla-firefox/firefox",
    "compiled upstream repository",
  );
  expect(
    upstream.tracking_ref,
    `refs/heads/${pin.train}`,
    "compiled upstream train",
  );
  expect(upstream.version, pin.geckoVersion, "compiled upstream version");
  if (pin.train === "beta") {
    expect(
      upstream.display_version,
      pin.displayVersion,
      "compiled Beta display version",
    );
  }
  exact(upstream.commit, HEX_SHA, "compiled upstream SHA");
  exact(upstream.tree, HEX_SHA, "compiled upstream tree");
}

export function privateCandidateVersion(
  pin: PrivateCandidatePin,
  packageVersion: string,
) {
  const buildDate = `${pin.buildId.slice(0, 4)}-${pin.buildId.slice(4, 6)}-${
    pin.buildId.slice(6, 8)
  }`;
  return derivePackageVersionMetadata(packageVersion, {
    schemaVersion: 1,
    flavor: "starlight",
    geckoVersion: pin.geckoVersion,
    buildDate,
    snapshotSequence: pin.snapshotSequence,
  });
}

export function candidateReceipt(
  pin: PrivateCandidatePin,
  source: unknown,
  packageVersion: string,
  archive: { filename: string; sha256: string; size: number },
) {
  expect(archive.filename, PREVIEW_PACKAGE, "candidate archive filename");
  exact(archive.sha256, /^[a-f0-9]{64}$/, "candidate archive SHA-256");
  positiveId(archive.size, "candidate archive bytes");
  return {
    schema: PIN_SCHEMA,
    qualification: "private-linux-raw-unsigned",
    updateWriterEligible: false,
    publicationAuthorized: false,
    targets: [PREVIEW_TARGET],
    floorpSha: pin.floorpSha,
    buildId: pin.buildId,
    buildId2: pin.buildId2,
    version: privateCandidateVersion(pin, packageVersion),
    runtime: {
      repository: PREVIEW_RUNTIME,
      workflow: PREVIEW_WORKFLOW,
      sha: pin.runtimeSha,
      runId: pin.runtimeRunId,
      runAttempt: pin.runtimeRunAttempt,
      train: pin.train,
      archive: pin.archive,
      observation: pin.observation,
      upstream: object(source, "compiled Runtime source").upstream,
    },
    archive,
  };
}

export async function requirePreviewAssets(root: string) {
  for (
    const name of [
      "content",
      "startup",
      "skin",
      "resource",
      "pages-newtab",
      "pages-settings",
      "pages-welcome",
      "pages-notes",
      "pages-modal-child",
      "pages-profile-manager",
      "pages-aboutDialog",
    ]
  ) {
    const mount = path.join(root, name);
    if (
      !(await Deno.lstat(mount)).isDirectory ||
      Deno.readDirSync(mount).next().done
    ) {
      throw new Error("Incomplete preview mount: " + name);
    }
  }
}

export async function stagePreviewOutput(
  output: string,
  write: (directory: string) => Promise<void>,
) {
  async function requireAbsent() {
    try {
      await Deno.lstat(output);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return;
      throw error;
    }
    throw new Deno.errors.AlreadyExists(
      "Preview output already exists: " + output,
    );
  }
  await requireAbsent();
  const temp = await Deno.makeTempDir({
    dir: path.dirname(output),
    prefix: ".floorp-preview-",
  });
  try {
    await write(temp);
    await requireAbsent();
    await Deno.rename(temp, output);
  } catch (error) {
    await Deno.remove(temp, { recursive: true });
    throw error;
  }
}

// Use the regular Linux resource patches in package order. Snapshot builds
// never open the release blog, so leave Gecko's extension guards unchanged.
export async function previewPatchPaths(
  root: URL,
  pin:
    & { geckoVersion: string }
    & (
      | { flavor: "daylight" }
      | { flavor: "starlight"; train: PrivateCandidatePin["train"] }
    ),
): Promise<string[]> {
  const names: string[] = [];
  for await (const entry of Deno.readDir(new URL("patches/", root))) {
    if (
      !entry.name.endsWith(".patch") ||
      /\.(windows|darwin)\.patch$/.test(entry.name) ||
      entry.name === "release-notes-guards.patch"
    ) continue;
    if (!entry.isFile) throw Error("Unexpected preview patch entry");
    names.push(entry.name);
  }
  if (!names.includes("browser-modules-BrowserGlue.sys.patch")) {
    throw Error("Missing Floorp startup patch");
  }
  const variants = new Set<string>();
  const major = /^([1-9][0-9]*)\./.exec(pin.geckoVersion)?.[1];
  if (!major) throw new Error("Invalid preview Gecko version");
  const directory = `preview-patches/${major}/`;
  let useVariants = major === "163";
  const beta = pin.flavor === "daylight" || pin.train === "beta";
  if (beta && !useVariants) {
    for await (const entry of Deno.readDir(new URL("preview-patches/", root))) {
      if (entry.name === major) {
        if (!entry.isDirectory) throw new Error("Invalid Beta patch directory");
        useVariants = true;
      }
    }
  }
  if (useVariants) {
    for await (const entry of Deno.readDir(new URL(directory, root))) {
      if (!entry.isFile || !names.includes(entry.name)) {
        throw Error("Unmatched preview patch: " + entry.name);
      }
      variants.add(entry.name);
    }
  }
  const patches = names.sort().map((name) =>
    path.fromFileUrl(
      new URL(
        (variants.has(name) ? directory : "patches/") + name,
        root,
      ),
    )
  );
  // This delta depends on the workspace lifecycle methods in both trains.
  patches.push(
    path.fromFileUrl(new URL("preview-patches/preview-removal.patch", root)),
  );
  return patches;
}
