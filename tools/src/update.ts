// SPDX-License-Identifier: MPL-2.0

import * as path from "@std/path";
import { exists, runCommandChecked } from "./utils.ts";
import { PROJECT_ROOT } from "./defines.ts";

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
  const node = Deno.env.get("NODE_EXECUTABLE") ?? "node";
  const res = runCommandChecked(node, [scriptPath]);
  if (!res.success) {
    throw new Error(`Failed to generate UUIDv7: ${res.stderr}`);
  }
  console.log(res.stdout.trim());
  return res.stdout.trim();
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
    marSize = meta.mar?.size;
    marSha512 = meta.mar?.sha512;
    if (!Number.isSafeInteger(marSize) || marSize <= 0) {
      throw new Error(
        "Update metadata v2 mar.size must be a positive safe integer",
      );
    }
    if (typeof marSha512 !== "string" || !/^[0-9a-f]{128}$/.test(marSha512)) {
      throw new Error(
        "Update metadata v2 mar.sha512 must be a SHA-512 hex digest",
      );
    }
  }
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<updates>
  <update type="minor" displayVersion="${
    meta["version_display"]
  }" appVersion="${meta["version"]}" platformVersion="${
    meta["version"]
  }" buildID="${meta["buildid"]}" appVersion2="${meta["noraneko_version"]}">
    <patch type="complete" URL="${patchUrl}" size="${marSize}" hashFunction="sha512" hashValue="${marSha512}"/>
  </update>
</updates>
`;
  Deno.writeTextFileSync(outputPath, xml);
  console.log(`[update] update.xml generated at ${outputPath}`);
}
