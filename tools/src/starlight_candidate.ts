// SPDX-License-Identifier: MPL-2.0

import { createHash } from "node:crypto";
import * as path from "@std/path";
import {
  parsePrivateCandidatePin,
  PREVIEW_RUNTIME,
  PREVIEW_WORKFLOW,
  type PrivateCandidatePin,
  privateCandidateVersion,
} from "./experimental_candidate.ts";
import {
  type PackageVersionMetadata,
  readMetadataObject,
} from "./package_version_metadata.ts";
import { canonicalJson } from "./release_provenance.ts";
import { generateSnapshotUpdateXml } from "./update.ts";
import { checked, sha256File } from "./preview_io.ts";
import {
  assertSafeFilesystemTree,
  extractTarXzSafely,
} from "./runtime_archive.ts";

export const STARLIGHT_TARGET = "Linux/x86_64";
export const STARLIGHT_CHANNEL = "starlight";
export const STARLIGHT_MAR_CHANNEL = "floorp-starlight";
export const STARLIGHT_PACKAGE =
  "floorp-starlight-linux-x86_64-private-candidate.tar.xz";
export const STARLIGHT_UNSIGNED_MAR =
  "floorp-starlight-linux-x86_64-full.unsigned.mar";
export const STARLIGHT_DRAFT_UPDATE_XML = "starlight-update.draft.xml";
export const STARLIGHT_RECEIPT = "starlight-candidate.json";

export const STARLIGHT_PIN_SCHEMA = "starlight-linux-candidate-pin-v1";
export const STARLIGHT_APPROVAL_SCHEMA =
  "starlight-linux-candidate-approval-v1";
const STARLIGHT_RECEIPT_SCHEMA = "starlight-linux-candidate-v1";
const MAX_ARTIFACT_BYTES = 512 * 1024 * 1024;
const HEX_SHA256 = /^(?!0{64}$)[a-f0-9]{64}$/;
const HEX_SHA512 = /^(?!0{128}$)[a-f0-9]{128}$/;
const HEX_SHA = /^(?!0{40}$)[a-f0-9]{40}$/;
const FOREIGN_UPDATE_ROUTE =
  /browser\/(?:stable|beta|daylight|starlight|rc)\/|qualification-daylight|releases\/download\/beta\//i;

export interface StarlightFilePin {
  sha256: string;
  size: number;
}

export interface StarlightUpdateInput {
  feedUrlPrefix: string;
  patchUrl: string;
}

export interface StarlightMarToolsPin {
  mar: StarlightFilePin;
  commonSh: StarlightFilePin;
  makeFullUpdateSh: StarlightFilePin;
}

export interface StarlightCandidatePin extends PrivateCandidatePin {
  flavor: "starlight";
  update: StarlightUpdateInput;
  marTools: StarlightMarToolsPin;
}

export interface StarlightMarApproval extends StarlightFilePin {
  sha512: string;
}

export interface StarlightCandidateApproval {
  receipt: StarlightFilePin;
  artifacts: {
    package: StarlightFilePin;
    unsignedMar: StarlightMarApproval;
    draftUpdateXml: StarlightFilePin;
  };
}

interface Sha256Artifact {
  filename: string;
  sha256: string;
  size: number;
}

interface MarArtifact extends Sha256Artifact {
  sha512: string;
}

function requireValue(value: unknown, label: string): asserts value {
  if (value === undefined || value === null) {
    throw new Error(`Missing ${label}`);
  }
}

function positiveSize(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function filePin(value: unknown, label: string): StarlightFilePin {
  const fields = readMetadataObject(value, label, ["sha256", "size"]);
  requireValue(fields.sha256, `${label}.sha256`);
  requireValue(fields.size, `${label}.size`);
  if (
    typeof fields.sha256 !== "string" || !HEX_SHA256.test(fields.sha256)
  ) {
    throw new Error(`Invalid ${label}.sha256`);
  }
  return {
    sha256: fields.sha256,
    size: positiveSize(fields.size, `${label}.size`),
  };
}

function marApprovalPin(value: unknown, label: string): StarlightMarApproval {
  const fields = readMetadataObject(value, label, [
    "sha256",
    "sha512",
    "size",
  ]);
  requireValue(fields.sha256, `${label}.sha256`);
  requireValue(fields.sha512, `${label}.sha512`);
  requireValue(fields.size, `${label}.size`);
  if (
    typeof fields.sha256 !== "string" || !HEX_SHA256.test(fields.sha256) ||
    typeof fields.sha512 !== "string" || !HEX_SHA512.test(fields.sha512)
  ) {
    throw new Error(`Invalid ${label} digest`);
  }
  return {
    sha256: fields.sha256,
    sha512: fields.sha512,
    size: positiveSize(fields.size, `${label}.size`),
  };
}

export function parseStarlightCandidateApproval(
  value: unknown,
): StarlightCandidateApproval {
  const fields = readMetadataObject(value, "Starlight candidate approval", [
    "schema",
    "receipt",
    "artifacts",
  ]);
  if (fields.schema !== STARLIGHT_APPROVAL_SCHEMA) {
    throw new Error("Unexpected Starlight candidate approval schema");
  }
  requireValue(fields.receipt, "Starlight approved receipt");
  requireValue(fields.artifacts, "Starlight approved artifacts");
  const artifacts = readMetadataObject(
    fields.artifacts,
    "Starlight approved artifacts",
    ["package", "unsignedMar", "draftUpdateXml"],
  );
  requireValue(artifacts.package, "approved Starlight package");
  requireValue(artifacts.unsignedMar, "approved unsigned Starlight MAR");
  requireValue(artifacts.draftUpdateXml, "approved Starlight draft update XML");
  return {
    receipt: filePin(fields.receipt, "approved Starlight receipt"),
    artifacts: {
      package: filePin(artifacts.package, "approved Starlight package"),
      unsignedMar: marApprovalPin(
        artifacts.unsignedMar,
        "approved unsigned Starlight MAR",
      ),
      draftUpdateXml: filePin(
        artifacts.draftUpdateXml,
        "approved Starlight draft update XML",
      ),
    },
  };
}

function validateHttpsUrl(
  value: unknown,
  label: string,
  requireTrailingSlash: boolean,
): string {
  if (
    typeof value !== "string" || value.length === 0 || /\s/.test(value) ||
    !URL.canParse(value)
  ) {
    throw new Error(`Invalid ${label}`);
  }
  const parsed = new URL(value);
  if (
    parsed.protocol !== "https:" || parsed.username || parsed.password ||
    parsed.hash || parsed.search || parsed.href !== value ||
    (requireTrailingSlash && !value.endsWith("/"))
  ) {
    throw new Error(`Invalid ${label}`);
  }
  if (FOREIGN_UPDATE_ROUTE.test(value)) {
    throw new Error(`${label} uses a foreign update route`);
  }
  return value;
}

function marToolsPin(value: unknown): StarlightMarToolsPin {
  const fields = readMetadataObject(value, "Starlight MAR tools", [
    "mar",
    "commonSh",
    "makeFullUpdateSh",
  ]);
  return {
    mar: filePin(fields.mar, "Starlight MAR tool"),
    commonSh: filePin(fields.commonSh, "Starlight MAR common script"),
    makeFullUpdateSh: filePin(
      fields.makeFullUpdateSh,
      "Starlight full-update script",
    ),
  };
}

export function parseStarlightCandidatePin(
  value: unknown,
  floorpHead: string,
): StarlightCandidatePin {
  const fields = readMetadataObject(value, "Starlight candidate pin", [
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
    "update",
    "marTools",
  ]);
  if (fields.schema !== STARLIGHT_PIN_SCHEMA) {
    throw new Error("Unexpected Starlight candidate pin schema");
  }
  const { update, marTools, ...baseValue } = fields;
  const base = parsePrivateCandidatePin(
    { ...baseValue, schema: "experimental-v2-validation" },
    floorpHead,
  );
  const updateFields = readMetadataObject(update, "Starlight update input", [
    "feedUrlPrefix",
    "patchUrl",
  ]);
  const feedUrlPrefix = validateHttpsUrl(
    updateFields.feedUrlPrefix,
    "Starlight update feed URL prefix",
    true,
  );
  const patchUrl = validateHttpsUrl(
    updateFields.patchUrl,
    "Starlight update MAR URL",
    false,
  );
  if (
    !patchUrl.startsWith(feedUrlPrefix) ||
    !new URL(patchUrl).pathname.endsWith(".mar")
  ) {
    throw new Error("Starlight update MAR URL is outside the exact feed route");
  }
  return {
    ...base,
    flavor: "starlight",
    update: {
      feedUrlPrefix,
      patchUrl,
    },
    marTools: marToolsPin(marTools),
  };
}

function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sha512Bytes(bytes: Uint8Array): string {
  return createHash("sha512").update(bytes).digest("hex");
}

export function parseApprovedStarlightPinBytes(
  bytes: Uint8Array,
  approvedSha256: unknown,
  floorpHead: string,
): StarlightCandidatePin {
  if (
    typeof approvedSha256 !== "string" || !HEX_SHA256.test(approvedSha256)
  ) {
    throw new Error("Missing or invalid approved Starlight pin SHA-256");
  }
  if (sha256Bytes(bytes) !== approvedSha256) {
    throw new Error("Starlight input pin does not match the approved pin");
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  return parseStarlightCandidatePin(JSON.parse(text), floorpHead);
}

const marker = "REPLACE_THIS_NORA_UPDATE_HOST_TARGET_PLACEHOLDER";
const slot =
  /case "NORA_UPDATE_HOST":\s*replacement = `\s*REPLACE_THIS_NORA_UPDATE_HOST_TARGET_PLACEHOLDER\s*`\.trim\(\);\s*break;/;

function starlightRoute(feedUrlPrefix: string): string {
  return `case "NORA_UPDATE_HOST": {
          const { OS, XPCOMABI } = Services.appinfo;
          const target = OS + "/" + XPCOMABI.split("-")[0];
          if (this.UpdateChannel !== "starlight" || target !== "Linux/x86_64") {
            throw new Error("Unexpected Starlight update target");
          }
          return ${JSON.stringify(feedUrlPrefix)};
        }`;
}

function validateBoundStarlightRoute(
  source: string,
  feedUrlPrefix: string,
): void {
  const route = starlightRoute(feedUrlPrefix);
  if (
    source.includes(marker) || !source.includes(route) ||
    source.indexOf(route) !== source.lastIndexOf(route) ||
    source.split(feedUrlPrefix).length !== 2 ||
    FOREIGN_UPDATE_ROUTE.test(source)
  ) {
    throw new Error("Unexpected Starlight update route");
  }
}

export function bindStarlightRoute(
  source: string,
  feedUrlPrefix: string,
): string {
  validateHttpsUrl(feedUrlPrefix, "Starlight update feed URL prefix", true);
  if (!source.includes(marker)) {
    validateBoundStarlightRoute(source, feedUrlPrefix);
    return source;
  }
  if (
    source.split('case "NORA_UPDATE_HOST":').length !== 2 ||
    FOREIGN_UPDATE_ROUTE.test(source)
  ) {
    throw new Error("Ambiguous Starlight update source");
  }
  const route = starlightRoute(feedUrlPrefix);
  const result = source.replace(slot, route);
  validateBoundStarlightRoute(result, feedUrlPrefix);
  return result;
}

export function validateStarlightInputNames(names: string[]): void {
  const expected = [
    "archive.json",
    "archive.zip",
    "mar-tools",
    "observation.json",
    "observation.zip",
    "pin.json",
    "run.json",
  ].sort();
  const actual = [...names].sort();
  if (canonicalJson(actual) !== canonicalJson(expected)) {
    throw new Error("Unexpected Starlight input inventory");
  }
}

export function validateStarlightUpdateSettings(text: string): void {
  let settingsSeen = false;
  let inSettings = false;
  const accepted: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      inSettings = line === "[Settings]";
      if (inSettings) {
        if (settingsSeen) {
          throw new Error("Duplicate Starlight update settings section");
        }
        settingsSeen = true;
      }
      continue;
    }
    if (!inSettings) continue;
    const field = /^([A-Za-z][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!field || field[1] !== "ACCEPTED_MAR_CHANNEL_IDS") {
      throw new Error("Unexpected Starlight update settings");
    }
    accepted.push(field[2]);
  }
  if (
    !settingsSeen || accepted.length !== 1 ||
    accepted[0] !== STARLIGHT_MAR_CHANNEL
  ) {
    throw new Error("Wrong Starlight MAR channel");
  }
}

function precompleteLine(pathname: string, kind: "remove" | "rmdir") {
  return `${kind} "${pathname}"`;
}

export function validateStarlightPrecomplete(text: string): void {
  const seen = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line) continue;
    const match = /^(remove|rmdir) "([^"\r\n\\]+)"$/.exec(line);
    if (!match || seen.has(line)) {
      throw new Error("Invalid precomplete instruction");
    }
    const [, kind, pathname] = match;
    if (
      pathname.endsWith("channel-prefs.js") ||
      pathname.endsWith("update-settings.ini") ||
      pathname === "distribution" || pathname.startsWith("distribution/") ||
      pathname.includes("/distribution/")
    ) {
      throw new Error("Precomplete contains update channel settings");
    }
    seen.add(line);
    if (kind === "rmdir" && !pathname.endsWith("/")) {
      throw new Error("Invalid precomplete directory instruction");
    }
  }
  for (
    const required of [
      precompleteLine("noraneko-candidate/noraneko.manifest", "remove"),
      precompleteLine("browser/buildid2", "remove"),
      precompleteLine("starlight-version.json", "remove"),
    ]
  ) {
    if (!seen.has(required)) {
      throw new Error("Precomplete misses an injected Starlight file");
    }
  }
}

function precompleteExcluded(pathname: string): boolean {
  return pathname.endsWith("channel-prefs.js") ||
    pathname.endsWith("update-settings.ini") ||
    pathname.includes("/ChannelPrefs.framework/") ||
    pathname.startsWith("ChannelPrefs.framework/") ||
    pathname.includes("/UpdateSettings.framework/") ||
    pathname.startsWith("UpdateSettings.framework/") ||
    pathname.includes("distribution/");
}

async function expectedPrecompleteText(root: string): Promise<string> {
  const files: string[] = [];
  const directories: string[] = [];

  async function walk(directory: string, relative: string): Promise<void> {
    for await (const entry of Deno.readDir(directory)) {
      const entryPath = path.join(directory, entry.name);
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      const info = await Deno.lstat(entryPath);
      if (info.isSymlink) {
        throw new Error(
          "Cannot write precomplete for a symlinked product tree",
        );
      }
      if (info.isDirectory) {
        if (child !== "distribution" && !child.includes("distribution/")) {
          directories.push(child + "/");
          await walk(entryPath, child);
        }
      } else if (info.isFile) {
        if (!precompleteExcluded(child)) files.push(child);
      } else {
        throw new Error("Cannot write precomplete for a special product entry");
      }
    }
  }

  await walk(root, "");
  files.sort().reverse();
  directories.sort().reverse();
  return [
    ...files.map((file) => precompleteLine(file, "remove")),
    ...directories.map((directory) => precompleteLine(directory, "rmdir")),
  ].join("\n") + "\n";
}

export async function generatePrecomplete(root: string): Promise<void> {
  const output = path.join(root, "precomplete");
  await Deno.writeTextFile(output, "");
  await Deno.writeTextFile(output, await expectedPrecompleteText(root));
}

export function validateUnsignedStarlightMarHeader(
  header: Uint8Array,
  size: number,
  geckoVersion: string,
): void {
  if (
    header.length !== 128 || !Number.isSafeInteger(size) || size <= 0 ||
    new TextDecoder().decode(header.subarray(0, 4)) !== "MAR1"
  ) {
    throw new Error("Unexpected Starlight MAR header");
  }
  const view = new DataView(
    header.buffer,
    header.byteOffset,
    header.byteLength,
  );
  if (
    view.getBigUint64(8) !== BigInt(size) || view.getUint32(16) !== 0 ||
    view.getUint32(20) !== 1 || view.getUint32(24) !== 104 ||
    view.getUint32(28) !== 1
  ) {
    throw new Error("Unexpected unsigned Starlight MAR header");
  }
  const expected = new Uint8Array(96);
  expected.set(
    new TextEncoder().encode(`${STARLIGHT_MAR_CHANNEL}\0${geckoVersion}\0`),
  );
  for (let index = 0; index < 96; index += 1) {
    if (header[32 + index] !== expected[index]) {
      throw new Error("Unexpected Starlight MAR product identity");
    }
  }
}

async function sha512File(file: string): Promise<string> {
  const info = await Deno.lstat(file);
  if (
    !info.isFile || info.isSymlink || !info.size ||
    info.size > 512 * 1024 * 1024
  ) {
    throw new Error(`Invalid Starlight artifact size or type: ${file}`);
  }
  const data = await Deno.readFile(file);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-512", data));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

function validateSha256Artifact(
  value: Sha256Artifact,
  filename: string,
  label: string,
): void {
  if (
    value.filename !== filename || !HEX_SHA256.test(value.sha256) ||
    !Number.isSafeInteger(value.size) || value.size <= 0
  ) {
    throw new Error(`Invalid ${label}`);
  }
}

function validateMarArtifact(value: MarArtifact): void {
  validateSha256Artifact(
    value,
    STARLIGHT_UNSIGNED_MAR,
    "unsigned Starlight MAR",
  );
  if (!/^[a-f0-9]{128}$/.test(value.sha512)) {
    throw new Error("Invalid unsigned Starlight MAR SHA-512");
  }
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function serializedPin(pin: StarlightCandidatePin) {
  return {
    schema: STARLIGHT_PIN_SCHEMA,
    floorpSha: pin.floorpSha,
    runtimeSha: pin.runtimeSha,
    runtimeRunId: pin.runtimeRunId,
    runtimeRunAttempt: pin.runtimeRunAttempt,
    train: pin.train,
    flavor: STARLIGHT_CHANNEL,
    target: STARLIGHT_TARGET,
    buildId: pin.buildId,
    buildId2: pin.buildId2,
    geckoVersion: pin.geckoVersion,
    ...(pin.displayVersion === undefined
      ? {}
      : { displayVersion: pin.displayVersion }),
    snapshotSequence: pin.snapshotSequence,
    archive: pin.archive,
    observation: pin.observation,
    update: pin.update,
    marTools: pin.marTools,
  };
}

function validatedUpstreamProvenance(
  source: unknown,
  pin: StarlightCandidatePin,
): unknown {
  const upstream = object(
    object(source, "compiled Runtime source").upstream,
    "compiled upstream source",
  );
  if (
    upstream.repository !== "mozilla-firefox/firefox" ||
    upstream.tracking_ref !== `refs/heads/${pin.train}` ||
    upstream.version !== pin.geckoVersion ||
    typeof upstream.commit !== "string" || !HEX_SHA.test(upstream.commit) ||
    typeof upstream.tree !== "string" || !HEX_SHA.test(upstream.tree)
  ) {
    throw new Error("Unexpected Starlight upstream provenance");
  }
  if (
    pin.train === "beta" && upstream.display_version !== pin.displayVersion
  ) {
    throw new Error("Unexpected Starlight Beta upstream display version");
  }
  if (pin.train === "release" && upstream.display_version !== undefined) {
    throw new Error("Unexpected Starlight release upstream display version");
  }
  return upstream;
}

export function createStarlightReceipt(
  pin: StarlightCandidatePin,
  source: unknown,
  packageVersion: string,
  packageArchive: Sha256Artifact,
  unsignedMar: MarArtifact,
) {
  validateSha256Artifact(
    packageArchive,
    STARLIGHT_PACKAGE,
    "Starlight package",
  );
  validateMarArtifact(unsignedMar);
  const version = privateCandidateVersion(pin, packageVersion);
  return {
    schema: STARLIGHT_RECEIPT_SCHEMA,
    qualification: "private-linux-candidate-unsigned",
    publicationAuthorized: false,
    updateWriterEligible: false,
    target: STARLIGHT_TARGET,
    channel: STARLIGHT_CHANNEL,
    pin: serializedPin(pin),
    floorpSha: pin.floorpSha,
    buildId: pin.buildId,
    buildId2: pin.buildId2,
    version,
    runtime: {
      repository: PREVIEW_RUNTIME,
      workflow: PREVIEW_WORKFLOW,
      sha: pin.runtimeSha,
      runId: pin.runtimeRunId,
      runAttempt: pin.runtimeRunAttempt,
      train: pin.train,
      archive: pin.archive,
      observation: pin.observation,
      upstream: validatedUpstreamProvenance(source, pin),
    },
    update: {
      ...pin.update,
      draftXml: STARLIGHT_DRAFT_UPDATE_XML,
      automaticUpdateRequired: true,
    },
    artifacts: {
      package: packageArchive,
      unsignedMar,
    },
    trust: {
      acceptedMarChannelIds: STARLIGHT_MAR_CHANNEL,
      updaterSnapshotProbe: STARLIGHT_MAR_CHANNEL,
      disableAppUpdatePolicy: "absent",
      productionSigning: "not-configured",
      productionDistribution: "not-approved",
      signedMarVerified: false,
      updateApplicationVerified: false,
    },
  };
}

export function validateStarlightReceipt(
  value: unknown,
  pin: StarlightCandidatePin,
  packageVersion: string,
  packageArchive: Sha256Artifact,
  unsignedMar: MarArtifact,
): void {
  const expected = createStarlightReceipt(
    pin,
    {
      upstream:
        object(object(value, "Starlight receipt").runtime, "receipt runtime")
          .upstream,
    },
    packageVersion,
    packageArchive,
    unsignedMar,
  );
  if (canonicalJson(value) !== canonicalJson(expected)) {
    throw new Error(
      "Starlight candidate receipt does not match its artifact identity",
    );
  }
}

export function starlightDraftUpdateXml(
  pin: StarlightCandidatePin,
  versions: PackageVersionMetadata,
  unsignedMar: MarArtifact,
): string {
  return generateSnapshotUpdateXml(versions, {
    schemaVersion: 1,
    buildID: pin.buildId,
    buildID2: pin.buildId2,
    mar: {
      url: pin.update.patchUrl,
      size: unsignedMar.size,
      sha512: unsignedMar.sha512,
    },
  });
}

function iniSections(text: string): Map<string, Map<string, string>> {
  const sections = new Map<string, Map<string, string>>();
  let current: Map<string, string> | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";") || line.startsWith("#")) continue;
    const section = /^\[([^\[\]]+)\]$/.exec(line);
    if (section) {
      if (sections.has(section[1])) {
        throw new Error("Duplicate application.ini section");
      }
      current = new Map();
      sections.set(section[1], current);
      continue;
    }
    const field = /^([A-Za-z][A-Za-z0-9]*)=(.*)$/.exec(line);
    if (!current || !field) throw new Error("Invalid application.ini field");
    if (current.has(field[1])) {
      throw new Error("Duplicate application.ini field");
    }
    current.set(field[1], field[2]);
  }
  return sections;
}

export function validateStarlightApplicationIni(
  text: string,
  pin: StarlightCandidatePin,
): void {
  const sections = iniSections(text);
  const app = sections.get("App");
  const update = sections.get("AppUpdate");
  if (!app || !update) throw new Error("Incomplete Starlight application.ini");
  for (
    const [key, expected] of Object.entries({
      Name: "Floorp",
      Vendor: "Ablaze",
      Profile: "Floorp-Starlight",
      RemotingName: "floorp-starlight",
      BuildID: pin.buildId,
      Version: pin.geckoVersion,
    })
  ) {
    if (app.get(key) !== expected) {
      throw new Error(`Wrong Starlight application.ini ${key}`);
    }
  }
  if (update.get("URL") !== "https://%NORA_UPDATE_HOST%update.xml") {
    throw new Error("Wrong Starlight update URL template");
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await Deno.lstat(file);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

export async function validateStarlightProductTree(
  app: string,
  pin: StarlightCandidatePin,
  version: PackageVersionMetadata,
): Promise<void> {
  await assertSafeFilesystemTree(app);
  if (await exists(path.join(app, "omni.ja"))) {
    throw new Error("Starlight update route cannot be verified inside omni.ja");
  }
  validateStarlightApplicationIni(
    await Deno.readTextFile(path.join(app, "application.ini")),
    pin,
  );
  const metadata = JSON.parse(
    await Deno.readTextFile(path.join(app, "starlight-version.json")),
  );
  if (canonicalJson(metadata) !== canonicalJson(version)) {
    throw new Error("Wrong starlight-version.json metadata");
  }
  validateStarlightUpdateSettings(
    await Deno.readTextFile(path.join(app, "update-settings.ini")),
  );
  validateBoundStarlightRoute(
    await Deno.readTextFile(path.join(app, "modules/UpdateUtils.sys.mjs")),
    pin.update.feedUrlPrefix,
  );
  const precomplete = await Deno.readTextFile(path.join(app, "precomplete"));
  validateStarlightPrecomplete(precomplete);
  if (precomplete !== await expectedPrecompleteText(app)) {
    throw new Error("Starlight precomplete does not match the product tree");
  }
  if (await exists(path.join(app, "distribution"))) {
    throw new Error("Starlight candidate ships distribution overrides");
  }
  const updater = await Deno.lstat(path.join(app, "updater"));
  if (!updater.isFile || updater.isSymlink || (updater.mode! & 0o111) === 0) {
    throw new Error("Starlight updater is missing or not executable");
  }
}

export async function probeStarlightUpdater(app: string): Promise<void> {
  const output = await checked(path.join(app, "updater"), [
    "--floorp-snapshot-mar-channel",
  ], { cwd: app, env: { LD_LIBRARY_PATH: app } });
  if (output !== `Floorp snapshot MAR: '${STARLIGHT_MAR_CHANNEL}'\n`) {
    throw new Error("Starlight updater snapshot MAR probe failed");
  }
}

interface VerifyOptions {
  prove: (
    app: string,
    pin: StarlightCandidatePin,
    version: PackageVersionMetadata,
    workspace: string,
  ) => Promise<void>;
  probe?: (app: string) => Promise<void>;
}

function requireSameFilePin(
  actual: StarlightFilePin,
  approved: StarlightFilePin,
  label: string,
): void {
  if (actual.sha256 !== approved.sha256 || actual.size !== approved.size) {
    throw new Error(`${label} does not match its approved byte pin`);
  }
}

function requireSameMarPin(
  actual: MarArtifact,
  approved: StarlightMarApproval,
  label: string,
): void {
  requireSameFilePin(actual, approved, label);
  if (actual.sha512 !== approved.sha512) {
    throw new Error(`${label} does not match its approved byte pin`);
  }
}

async function readArtifactBytes(
  file: string,
  label: string,
): Promise<Uint8Array> {
  const info = await Deno.lstat(file);
  if (!info.isFile || info.isSymlink) {
    throw new Error(`${label} is not a regular file`);
  }
  if (!info.size || info.size > MAX_ARTIFACT_BYTES) {
    throw new Error(`Invalid ${label} size`);
  }
  const bytes = await Deno.readFile(file);
  if (!bytes.length || bytes.length > MAX_ARTIFACT_BYTES) {
    throw new Error(`Invalid ${label} size`);
  }
  return bytes;
}

function sha256ArtifactFromBytes(
  filename: string,
  bytes: Uint8Array,
): Sha256Artifact {
  return {
    filename,
    sha256: sha256Bytes(bytes),
    size: bytes.length,
  };
}

async function writeAll(file: Deno.FsFile, data: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < data.length) {
    const written = await file.write(data.subarray(offset));
    if (written <= 0) {
      throw new Error("Unable to write approved artifact bytes");
    }
    offset += written;
  }
}

async function copyFileWithSha256(
  source: string,
  destination: string,
  label: string,
): Promise<StarlightFilePin> {
  const info = await Deno.lstat(source);
  if (!info.isFile || info.isSymlink) {
    throw new Error(`${label} is not a regular file`);
  }
  const input = await Deno.open(source, { read: true });
  let output: Deno.FsFile | undefined;
  try {
    output = await Deno.open(destination, { write: true, createNew: true });
    const hash = createHash("sha256");
    const chunk = new Uint8Array(1024 * 1024);
    let size = 0;
    while (true) {
      const read = await input.read(chunk);
      if (read === null) break;
      if (read <= 0) {
        throw new Error(`Unable to read ${label}`);
      }
      size += read;
      if (size > MAX_ARTIFACT_BYTES) {
        throw new Error(`Invalid ${label} size`);
      }
      const part = chunk.subarray(0, read);
      hash.update(part);
      await writeAll(output, part);
    }
    if (size === 0) {
      throw new Error(`Invalid ${label} size`);
    }
    return { sha256: hash.digest("hex"), size };
  } finally {
    input.close();
    output?.close();
  }
}

function artifactPinFromBytes(
  filename: string,
  bytes: Uint8Array,
): Sha256Artifact {
  const artifact = sha256ArtifactFromBytes(filename, bytes);
  positiveSize(artifact.size, `${filename} size`);
  return artifact;
}

async function verifyApprovedStarlightCandidateDirectory(
  directory: string,
  approvedPinValue: unknown,
  approvedFloorpSha: string,
  packageVersion: string,
  approvalValue: unknown,
  execution?: VerifyOptions,
) {
  const approval = parseStarlightCandidateApproval(approvalValue);
  const approvedPin = parseStarlightCandidatePin(
    approvedPinValue,
    approvedFloorpSha,
  );
  const expectedNames = [
    STARLIGHT_DRAFT_UPDATE_XML,
    STARLIGHT_PACKAGE,
    STARLIGHT_RECEIPT,
    STARLIGHT_UNSIGNED_MAR,
  ].sort();
  const actualNames: string[] = [];
  for await (const entry of Deno.readDir(directory)) {
    actualNames.push(entry.name);
  }
  actualNames.sort();
  if (canonicalJson(actualNames) !== canonicalJson(expectedNames)) {
    throw new Error("Unexpected Starlight candidate directory inventory");
  }

  const workspace = await Deno.makeTempDir({ prefix: "starlight-verify-" });
  try {
    const text = new TextDecoder("utf-8", { fatal: true });
    const receiptBytes = await readArtifactBytes(
      path.join(directory, STARLIGHT_RECEIPT),
      "Starlight receipt",
    );
    requireSameFilePin(
      artifactPinFromBytes(STARLIGHT_RECEIPT, receiptBytes),
      approval.receipt,
      "Starlight receipt",
    );
    const receiptValue = JSON.parse(text.decode(receiptBytes));
    const pinValue = object(receiptValue, "Starlight receipt").pin;
    const receiptPin = parseStarlightCandidatePin(pinValue, approvedFloorpSha);
    if (
      canonicalJson(serializedPin(approvedPin)) !==
        canonicalJson(serializedPin(receiptPin))
    ) {
      throw new Error(
        "Starlight receipt does not match the approved candidate pin",
      );
    }
    const pin = approvedPin;
    const version = privateCandidateVersion(pin, packageVersion);

    const packageCopy = path.join(workspace, STARLIGHT_PACKAGE);
    const packageIdentity = {
      filename: STARLIGHT_PACKAGE,
      ...await copyFileWithSha256(
        path.join(directory, STARLIGHT_PACKAGE),
        packageCopy,
        "Starlight package",
      ),
    };
    requireSameFilePin(
      packageIdentity,
      approval.artifacts.package,
      "Starlight package",
    );

    const marBytes = await readArtifactBytes(
      path.join(directory, STARLIGHT_UNSIGNED_MAR),
      "unsigned Starlight MAR",
    );
    const marIdentity = {
      ...artifactPinFromBytes(STARLIGHT_UNSIGNED_MAR, marBytes),
      sha512: sha512Bytes(marBytes),
    };
    requireSameMarPin(
      marIdentity,
      approval.artifacts.unsignedMar,
      "unsigned Starlight MAR",
    );

    const updateXmlBytes = await readArtifactBytes(
      path.join(directory, STARLIGHT_DRAFT_UPDATE_XML),
      "Starlight draft update XML",
    );
    requireSameFilePin(
      artifactPinFromBytes(STARLIGHT_DRAFT_UPDATE_XML, updateXmlBytes),
      approval.artifacts.draftUpdateXml,
      "Starlight draft update XML",
    );

    const expected = createStarlightReceipt(
      pin,
      {
        upstream: object(
          object(receiptValue, "Starlight receipt").runtime,
          "receipt runtime",
        ).upstream,
      },
      packageVersion,
      packageIdentity,
      marIdentity,
    );
    validateStarlightReceipt(
      receiptValue,
      pin,
      packageVersion,
      packageIdentity,
      marIdentity,
    );
    const expectedXml = starlightDraftUpdateXml(pin, version, marIdentity);
    if (text.decode(updateXmlBytes) !== expectedXml) {
      throw new Error("Starlight draft update XML mismatch");
    }
    validateUnsignedStarlightMarHeader(
      marBytes.subarray(0, 128),
      marBytes.length,
      pin.geckoVersion,
    );

    const extraction = path.join(workspace, "app");
    await Deno.mkdir(extraction);
    await extractTarXzSafely(packageCopy, extraction, "floorp");
    const app = path.join(extraction, "floorp");
    await validateStarlightProductTree(app, pin, version);
    if (execution) {
      await (execution.probe ?? probeStarlightUpdater)(app);
      await execution.prove(app, pin, version, workspace);
    }
    return expected;
  } finally {
    await Deno.remove(workspace, { recursive: true });
  }
}

export function verifyStarlightCandidateDirectoryStatic(
  directory: string,
  approvedPinValue: unknown,
  approvedFloorpSha: string,
  packageVersion: string,
  approvalValue: unknown,
) {
  return verifyApprovedStarlightCandidateDirectory(
    directory,
    approvedPinValue,
    approvedFloorpSha,
    packageVersion,
    approvalValue,
  );
}

export function verifyStarlightCandidateDirectory(
  directory: string,
  approvedPinValue: unknown,
  approvedFloorpSha: string,
  packageVersion: string,
  approvalValue: unknown,
  options: VerifyOptions,
) {
  if (!options || typeof options.prove !== "function") {
    throw new Error("Missing Starlight candidate execution proof");
  }
  return verifyApprovedStarlightCandidateDirectory(
    directory,
    approvedPinValue,
    approvedFloorpSha,
    packageVersion,
    approvalValue,
    options,
  );
}

interface CreateMarOptions {
  app: string;
  toolsDirectory: string;
  toolsPin: StarlightMarToolsPin;
  output: string;
  geckoVersion: string;
  workspace: string;
}

export async function createStarlightFullMar(
  options: CreateMarOptions,
): Promise<MarArtifact> {
  if (path.basename(options.output) !== STARLIGHT_UNSIGNED_MAR) {
    throw new Error("Unexpected unsigned Starlight MAR filename");
  }
  await assertSafeFilesystemTree(options.app);
  const precomplete = await Deno.lstat(path.join(options.app, "precomplete"));
  if (!precomplete.isFile || precomplete.isSymlink) {
    throw new Error("Starlight product is missing precomplete");
  }
  if (await exists(options.output)) {
    throw new Error("Unsigned Starlight MAR output already exists");
  }
  const names = [];
  for await (const entry of Deno.readDir(options.toolsDirectory)) {
    names.push(entry.name);
  }
  names.sort();
  if (
    canonicalJson(names) !==
      canonicalJson(["common.sh", "make_full_update.sh", "mar"].sort())
  ) {
    throw new Error("Unexpected Starlight MAR tools inventory");
  }
  const tools = await Deno.makeTempDir({
    dir: options.workspace,
    prefix: "mar-tools-",
  });
  for (
    const [name, pin, label] of [
      ["mar", options.toolsPin.mar, "Starlight MAR tool"],
      ["common.sh", options.toolsPin.commonSh, "Starlight MAR common script"],
      [
        "make_full_update.sh",
        options.toolsPin.makeFullUpdateSh,
        "Starlight full-update script",
      ],
    ] as const
  ) {
    const copied = await copyFileWithSha256(
      path.join(options.toolsDirectory, name),
      path.join(tools, name),
      label,
    );
    requireSameFilePin(copied, pin, label);
  }
  await Deno.chmod(path.join(tools, "mar"), 0o755);
  await checked("bash", [
    path.join(tools, "make_full_update.sh"),
    "-q",
    options.output,
    options.app,
    "floorp",
  ], {
    cwd: tools,
    env: {
      MAR: path.join(tools, "mar"),
      MAR_CHANNEL_ID: STARLIGHT_MAR_CHANNEL,
      MOZ_PRODUCT_VERSION: options.geckoVersion,
    },
  });
  const bytes = await Deno.readFile(options.output);
  validateUnsignedStarlightMarHeader(
    bytes.subarray(0, 128),
    bytes.length,
    options.geckoVersion,
  );
  await checked(path.join(tools, "mar"), ["-t", options.output]);
  return {
    filename: STARLIGHT_UNSIGNED_MAR,
    ...await sha256File(options.output),
    sha512: await sha512File(options.output),
  };
}
