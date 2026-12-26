// SPDX-License-Identifier: MPL-2.0

import * as path from "@std/path";
import { exists, runCommandChecked } from "./utils.ts";
import { PROJECT_ROOT } from "./defines.ts";
import {
  type PackageVersionMetadata,
  readMetadataObject,
} from "./package_version_metadata.ts";
import { validateBuildId, validateUuidV7 } from "./release_provenance.ts";

export function writeVersion(geckoDir: string): void {
  const pkgPath = path.join(PROJECT_ROOT, "package.json");
  const pkg = JSON.parse(Deno.readTextFileSync(pkgPath));
  const version = pkg.version;
  const configDir = path.join(geckoDir, "config");
  Deno.mkdirSync(configDir, { recursive: true });
  ["version.txt", "version_display.txt"].forEach((file) => {
    Deno.writeTextFileSync(path.join(configDir, file), String(version));
  });
  console.log(`[update] Version files written to ${configDir}`);
}

export function writeBuildid2(pathBuildid2: string, buildid2: string): void {
  const dir = path.dirname(pathBuildid2);
  Deno.mkdirSync(dir, { recursive: true });
  Deno.writeTextFileSync(pathBuildid2, buildid2);
  console.log(`[update] Build ID written to ${pathBuildid2}`);
}

export function readBuildid2(pathBuildid2: string): string | null {
  if (!exists(pathBuildid2)) return null;
  return Deno.readTextFileSync(pathBuildid2).trim();
}

export function generateUuidV7(): string {
  const scriptPath = path.join(PROJECT_ROOT, "tools", "scripts", "gen-uuid.ts");
  const res = runCommandChecked("deno", ["run", "--allow-net", scriptPath]);
  if (!res.success) {
    throw new Error(`Failed to generate UUIDv7: ${res.stderr}`);
  }
  console.log(res.stdout.trim());
  return res.stdout.trim();
}

const XML_ATTRIBUTE_ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
  "\t": "&#9;",
  "\n": "&#10;",
  "\r": "&#13;",
};

function xmlAttribute(value: string | number): string {
  const text = String(value);
  // XML 1.0 excludes these controls and unpaired surrogate code points.
  // deno-lint-ignore no-control-regex
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]/u.test(text)) {
    throw new Error("Update XML attribute contains an invalid XML character");
  }
  return text.replace(
    /[&<>"'\t\n\r]/g,
    (character) => XML_ATTRIBUTE_ENTITIES[character],
  );
}

function validateMarIntegrity(size: unknown, sha512: unknown, path: string) {
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) {
    throw new Error(`${path}.size must be a positive safe integer`);
  }
  if (
    typeof sha512 !== "string" || sha512.length !== 128 ||
    !/^[0-9a-f]+$/.test(sha512)
  ) {
    throw new Error(`${path}.sha512 must be a SHA-512 hex digest`);
  }
  return { size, sha512 };
}

interface UpdateXmlMetadata {
  displayVersion: string;
  geckoVersion: string;
  machineVersion: string;
  buildID: string;
  buildID2?: string;
  patchUrl: string;
  marSize: string | number;
  marSha512: string;
}

function renderUpdateXml(meta: UpdateXmlMetadata): string {
  const buildID2 = meta.buildID2 === undefined
    ? ""
    : ` buildID2="${xmlAttribute(meta.buildID2)}"`;
  const geckoVersion = xmlAttribute(meta.geckoVersion);
  return `<?xml version="1.0" encoding="UTF-8"?>
<updates>
  <update type="minor" displayVersion="${
    xmlAttribute(meta.displayVersion)
  }" appVersion="${geckoVersion}" platformVersion="${geckoVersion}" buildID="${
    xmlAttribute(meta.buildID)
  }" appVersion2="${xmlAttribute(meta.machineVersion)}"${buildID2}>
    <patch type="complete" URL="${xmlAttribute(meta.patchUrl)}" size="${
    xmlAttribute(meta.marSize)
  }" hashFunction="sha512" hashValue="${xmlAttribute(meta.marSha512)}"/>
  </update>
</updates>
`;
}

/** Build a draft snapshot update entry for a local file or dry run. */
export function generateSnapshotUpdateXml(
  versions: PackageVersionMetadata,
  artifact: unknown,
): string {
  if (versions.flavor === "stable") {
    throw new Error(
      "Draft snapshot XML requires Daylight or Starlight metadata",
    );
  }
  const input = readMetadataObject(artifact, "snapshot artifact", [
    "schemaVersion",
    "buildID",
    "buildID2",
    "mar",
  ]);
  if (input.schemaVersion !== 1) {
    throw new Error("snapshot artifact schemaVersion must be 1");
  }
  const buildID = validateBuildId(input.buildID, "snapshot artifact buildID");
  const buildID2 = validateUuidV7(input.buildID2, "snapshot artifact buildID2");
  const mar = readMetadataObject(input.mar, "snapshot artifact mar", [
    "url",
    "size",
    "sha512",
  ]);
  const { url } = mar;
  if (typeof url !== "string" || /\s/.test(url) || !URL.canParse(url)) {
    throw new Error("snapshot artifact mar.url must be an HTTPS URL");
  }
  const parsedUrl = new URL(url);
  if (
    parsedUrl.protocol !== "https:" || parsedUrl.username ||
    parsedUrl.password ||
    url.includes("#")
  ) {
    throw new Error(
      "snapshot artifact mar.url must be HTTPS without credentials or fragment",
    );
  }
  const { size, sha512 } = validateMarIntegrity(
    mar.size,
    mar.sha512,
    "snapshot artifact mar",
  );
  return renderUpdateXml({
    ...versions,
    buildID,
    buildID2,
    patchUrl: url,
    marSize: size,
    marSha512: sha512,
  });
}

export function generateUpdateXml(
  metaPath: string,
  outputPath: string,
  patchUrl =
    "http://github.com/nyanrus/noraneko/releases/download/alpha/noraneko-win-x86_64-full.mar",
): void {
  const meta = JSON.parse(Deno.readTextFileSync(metaPath));
  let marSize = meta.mar_size;
  let marSha512 = meta.mar_shasum;
  if (meta.schema_version === 2) {
    const { size, sha512 } = validateMarIntegrity(
      meta.mar?.size,
      meta.mar?.sha512,
      "Update metadata v2 mar",
    );
    marSize = size;
    marSha512 = sha512;
  }
  const xml = renderUpdateXml({
    displayVersion: meta.version_display,
    geckoVersion: meta.version,
    machineVersion: meta.noraneko_version,
    buildID: meta.buildid,
    patchUrl,
    marSize,
    marSha512,
  });
  Deno.writeTextFileSync(outputPath, xml);
  console.log(`[update] update.xml generated at ${outputPath}`);
}
