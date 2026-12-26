// SPDX-License-Identifier: MPL-2.0
import {
  derivePackageVersionMetadata,
  readMetadataObject,
} from "./package_version_metadata.ts";
import { validateBuildId, validateUuidV7 } from "./release_provenance.ts";

function required(value: unknown, pattern: RegExp, label: string): string {
  if (typeof value !== "string" || pattern.exec(value)?.[0] !== value) {
    throw new Error("Invalid " + label);
  }
  return value;
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid Runtime provenance");
  }
  return value as Record<string, unknown>;
}
const sha = /^(?!0{40})[a-f0-9]{40}$/;
export function validateLocalDaylight(
  value: unknown,
  provenance: unknown,
  checkout: string,
  tree: string,
  archive: string,
  base: string,
) {
  const p = readMetadataObject(value, "Daylight pin", [
    "schema",
    "floorpSha",
    "runtimeSha",
    "runtimeTree",
    "upstreamSha",
    "upstreamTree",
    "target",
    "train",
    "flavor",
    "buildId",
    "buildId2",
    "geckoVersion",
    "displayVersion",
    "archiveSha256",
    "snapshotSequence",
  ]);
  const source = object(provenance);
  const upstream = object(source.upstream);
  const geckoVersion = required(
    p.geckoVersion,
    /^[1-9]\d*\.0$/,
    "Gecko version",
  );
  const display = required(
    p.displayVersion,
    /^[1-9]\d*\.0b[1-9]\d*$/,
    "beta display version",
  );
  if (
    p.schema !== "local-daylight-linux-v1" || p.train !== "beta" ||
    p.flavor !== "daylight" ||
    p.target !== "Linux/x86_64" || display.split("b")[0] !== geckoVersion ||
    required(p.floorpSha, sha, "Floorp SHA") !== checkout ||
    required(p.runtimeTree, sha, "Runtime tree") !== tree ||
    required(p.archiveSha256, /^(?!0{64})[a-f0-9]{64}$/, "archive digest") !==
      archive ||
    source.schema_version !== 1 ||
    required(p.runtimeSha, sha, "Runtime SHA") !== source.runtime_commit ||
    upstream.repository !== "mozilla-firefox/firefox" ||
    upstream.tracking_ref !== "refs/heads/beta" ||
    upstream.version !== geckoVersion || upstream.display_version !== display ||
    required(p.upstreamSha, sha, "Mozilla SHA") !== upstream.commit ||
    required(p.upstreamTree, sha, "Mozilla tree") !== upstream.tree
  ) {
    throw new Error("Mixed Daylight Runtime, product or upstream inputs");
  }
  const buildId = validateBuildId(p.buildId, "Runtime BuildID");
  const buildId2 = validateUuidV7(p.buildId2, "Floorp BuildID2");
  const version = derivePackageVersionMetadata(base, {
    schemaVersion: 1,
    flavor: "daylight",
    geckoVersion,
    buildDate: buildId.slice(0, 4) + "-" + buildId.slice(4, 6) + "-" +
      buildId.slice(6, 8),
    snapshotSequence: p.snapshotSequence,
  });
  return {
    qualification: "local-linux-raw-unsigned",
    publicationAuthorized: false,
    updateWriterEligible: false,
    version,
    buildId,
    buildId2,
    geckoVersion,
    displayVersion: display,
    pin: p,
  };
}
