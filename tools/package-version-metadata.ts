// SPDX-License-Identifier: MPL-2.0

import { packageVersion } from "./src/builder.ts";
import { derivePackageVersionMetadata } from "./src/package_version_metadata.ts";
import { generateSnapshotUpdateXml } from "./src/update.ts";

const usage = `Usage:
  deno run --allow-read tools/package-version-metadata.ts metadata <version-input.json>
  deno run --allow-read tools/package-version-metadata.ts snapshot-xml <version-input.json> <artifact-input.json>`;

if (import.meta.main) {
  const [command, versionPath, artifactPath] = Deno.args;
  if (command === "--help" && Deno.args.length === 1) {
    console.log(usage);
  } else {
    try {
      const metadata = command === "metadata" && Deno.args.length === 2;
      const snapshotXml = command === "snapshot-xml" && Deno.args.length === 3;
      if (!metadata && !snapshotXml) throw new Error(usage);

      const versions = derivePackageVersionMetadata(
        packageVersion(),
        JSON.parse(Deno.readTextFileSync(versionPath)),
      );
      const result = snapshotXml
        ? generateSnapshotUpdateXml(
          versions,
          JSON.parse(Deno.readTextFileSync(artifactPath)),
        ).trimEnd()
        : JSON.stringify(versions, null, 2);
      console.log(result);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      Deno.exitCode = 1;
    }
  }
}
