// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertStringIncludes } from "@std/assert";

const PATCH_PATH = ".github/patches/floorp-runtime/starlight/snapshot.patch";

function addedLines(patch: string): string {
  return patch.split("\n").filter((line) =>
    line.startsWith("+") && !line.startsWith("+++")
  ).map((line) => line.slice(1)).join("\n");
}

function patchFiles(patch: string): string[][] {
  return [...patch.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)].map((
    match,
  ) => [match[1], match[2]]);
}

Deno.test("Starlight private snapshot Runtime patch is narrowly scoped", async () => {
  const patch = await Deno.readTextFile(PATCH_PATH);
  assertEquals(patchFiles(patch), [
    [
      "build/moz.configure/update-programs.configure",
      "build/moz.configure/update-programs.configure",
    ],
    [
      "toolkit/mozapps/update/updater/moz.build",
      "toolkit/mozapps/update/updater/moz.build",
    ],
    [
      "toolkit/mozapps/update/updater/updater.cpp",
      "toolkit/mozapps/update/updater/updater.cpp",
    ],
  ]);
  assertEquals(patch.includes("launchchild_osx.mm"), false);
  assertEquals(patch.includes("UpdateSettingsUtil.mm"), false);

  const added = addedLines(patch);
  assertStringIncludes(added, 'env="FLOORP_STARLIGHT_PRIVATE_SNAPSHOT_MAR"');
  assertStringIncludes(added, 'choices=("floorp-starlight",)');
  assertStringIncludes(
    added,
    'DEFINES["FLOORP_STARLIGHT_PRIVATE_SNAPSHOT_MAR"]',
  );
  assertStringIncludes(added, "floorp-starlight-private-primary.der");
  assertStringIncludes(added, "floorp-starlight-private-secondary.der");
  for (
    const forbidden of [
      "FLOORP_RUNTIME_SNAPSHOT_MAR",
      "FLOORP_RUNTIME_STAGING_MAR",
      "floorp-daylight",
      "floorp-starlight-private-mar.der",
      "test-floorp-starlight",
      "release_primary.der",
      "release_secondary.der",
      "nightly_aurora",
    ]
  ) {
    assertEquals(added.includes(forbidden), false, forbidden);
  }
});

Deno.test("Starlight private snapshot configure gate rejects wrong or unsigned update builds", async () => {
  const added = addedLines(await Deno.readTextFile(PATCH_PATH));
  for (
    const required of [
      'channel != "starlight"',
      "tuple(snapshot) != (expected,)",
      "tuple(mar_id) != (expected,)",
      "tuple(accepted_ids) != (expected,)",
      'target.kernel != "Linux" or target.cpu != "x86_64"',
      "not updater or unverified or not compile_env or artifact",
      "requires a native updater with signature verification",
    ]
  ) {
    assertStringIncludes(added, required);
  }
  assertStringIncludes(
    added,
    'set_config("FLOORP_STARLIGHT_PRIVATE_SNAPSHOT_MAR", floorp_starlight_private_snapshot_mar)',
  );
});

Deno.test("Starlight updater probe validates the executable product channel before reporting it", async () => {
  const patch = await Deno.readTextFile(PATCH_PATH);
  const candidate = await Deno.readTextFile("tools/src/starlight_candidate.ts");
  assertStringIncludes(candidate, 'STARLIGHT_MAR_CHANNEL = "floorp-starlight"');
  assertStringIncludes(
    patch,
    "#if defined(FLOORP_STARLIGHT_PRIVATE_SNAPSHOT_MAR) && !defined(MOZ_VERIFY_MAR_SIGNATURE)",
  );
  assertStringIncludes(
    patch,
    "strcmp(gMARStrings.MARChannelID.get(), FLOORP_STARLIGHT_PRIVATE_SNAPSHOT_MAR) != 0",
  );
  assertStringIncludes(patch, 'readlink("/proc/self/exe"');
  assertStringIncludes(patch, "--floorp-snapshot-mar-channel");
  assertEquals(
    patch.split(
      "int rv = PopulateStarlightSnapshotMARStringsFromExecutableDir();",
    )
      .length - 1,
    2,
    "both snapshot and channels-allowed probes use the validated executable directory",
  );

  const probeStart = patch.indexOf(
    "static int ProbeStarlightSnapshotMARChannel()",
  );
  assertEquals(probeStart >= 0, true);
  const probeEnd = patch.indexOf(
    "#endif  // FLOORP_STARLIGHT_PRIVATE_SNAPSHOT_MAR",
    probeStart,
  );
  assertEquals(probeEnd > probeStart, true);
  const probe = patch.slice(probeStart, probeEnd);
  assertStringIncludes(probe, "if (rv != OK)");
  const validation = probe.indexOf(
    "PopulateStarlightSnapshotMARStringsFromExecutableDir()",
  );
  const report = probe.indexOf('printf("Floorp snapshot MAR:');
  assertEquals(validation >= 0, true);
  assertEquals(report > validation, true, "validation precedes the report");
  assertStringIncludes(
    probe,
    "printf(\"Floorp snapshot MAR: '%s'\\n\", FLOORP_STARLIGHT_PRIVATE_SNAPSHOT_MAR);",
  );
});
