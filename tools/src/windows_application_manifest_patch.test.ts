// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals } from "@std/assert";

const SOURCE_PATCH = new URL(
  "../../.github/patches/floorp-runtime/common/windows-application-manifest.patch",
  import.meta.url,
);
const CANONICAL_MANIFEST = new URL(
  "../../static/gecko/config/floorp.exe.manifest",
  import.meta.url,
);
const PACKAGE_WORKFLOW = new URL(
  "../../.github/workflows/package.yml",
  import.meta.url,
);

function manifestFromPatch(patch: string): string {
  const lines = patch.split("\n");
  const targetIndex = lines.indexOf("+++ b/browser/app/floorp.exe.manifest");
  assert(targetIndex >= 0, "the Runtime patch creates floorp.exe.manifest");

  const manifestLines: string[] = [];
  let inHunk = false;
  for (const line of lines.slice(targetIndex + 1)) {
    if (line.startsWith("diff --git ")) {
      break;
    }
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      continue;
    }
    if (line === "") {
      break;
    }
    assert(
      line.startsWith("+"),
      "the new-file hunk should contain only added manifest lines",
    );
    manifestLines.push(line.slice(1));
  }
  return `${manifestLines.join("\n")}\n`;
}

Deno.test("Windows application manifest source, Runtime patch, and packaging agree", async () => {
  const [patch, manifest, workflow] = await Promise.all([
    Deno.readTextFile(SOURCE_PATCH),
    Deno.readTextFile(CANONICAL_MANIFEST),
    Deno.readTextFile(PACKAGE_WORKFLOW),
  ]);

  assert(patch.includes("new file mode 100644"));
  assertEquals(manifestFromPatch(patch), manifest);

  for (
    const supportedOs of [
      "{8e0f7a12-bfb3-4fe8-b9a5-48fd50a15a9a}",
      "{1f676c76-80e1-4239-95bb-83d0f6d0da78}",
      "{4a2f28e3-53b9-4441-ba9c-d69d4a4a6e38}",
      "{35138b9a-5d96-4fbd-8e2d-a2440225f93a}",
    ]
  ) {
    assert(
      manifest.includes(supportedOs),
      `missing supportedOS ${supportedOs}`,
    );
  }
  assert(
    !manifest.includes("dpiAware"),
    "DPI awareness remains programmatically initialized by the Runtime",
  );

  assert(
    workflow.includes(
      'MANIFEST_PATH="./noraneko/static/gecko/config/floorp.exe.manifest"',
    ),
    "package.yml uses the canonical manifest",
  );
  assert(
    workflow.includes('--application-manifest "$MANIFEST_PATH"'),
    "package.yml embeds the manifest in the prebuilt Windows executable",
  );
  assert(
    workflow.includes(
      "https://github.com/electron/rcedit/releases/download/v2.0.0/rcedit-x64.exe",
    ),
    "package.yml pins the rcedit release",
  );
  assert(
    workflow.includes(
      "3e7801db1a5edbec91b49a24a094aad776cb4515488ea5a4ca2289c400eade2a",
    ),
    "package.yml verifies the pinned rcedit executable",
  );
});
