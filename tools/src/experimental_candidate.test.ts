// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  betaProduct,
  candidateReceipt,
  parseDaylightBetaPin,
  parsePrivateCandidatePin,
  previewPatchPaths,
  requirePreviewAssets,
  stagePreviewOutput,
  verifyPrivateRuntime,
} from "./experimental_candidate.ts";

const runtime = "a".repeat(40);
const floorp = "b".repeat(40);
const buildId = "20261209142318";
const archive = { id: 1432, digest: `sha256:${"a".repeat(64)}` };
const observation = { id: 1463, digest: `sha256:${"b".repeat(64)}` };
const pinValue = {
  schema: "experimental-v2-validation",
  floorpSha: floorp,
  runtimeSha: runtime,
  runtimeRunId: 844,
  runtimeRunAttempt: 1,
  train: "release",
  flavor: "starlight",
  target: "Linux/x86_64",
  buildId,
  buildId2: "019afa12-3456-7123-8123-0123456789ab",
  geckoVersion: "162.0",
  snapshotSequence: "25",
  archive,
  observation,
};

function restArtifact(name: string, item: { id: number; digest: string }) {
  return {
    ...item,
    name,
    expired: false,
    workflow_run: { id: 844, head_sha: runtime },
  };
}

const artifacts = {
  run: {
    id: 844,
    run_attempt: 1,
    head_sha: runtime,
    path: ".github/workflows/validate-runtime-source.yml",
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "success",
    created_at: "2026-12-09T14:23:18Z",
    repository: { full_name: "Floorp-Projects/Floorp-Runtime" },
    head_repository: { full_name: "Floorp-Projects/Floorp-Runtime" },
  },
  archive: restArtifact("floorp-linux-x86_64-moz-artifact", archive),
  observation: restArtifact(
    "runtime-product-observation-linux-x86_64",
    observation,
  ),
};
const native = {
  platform: "Linux",
  arch: "x86_64",
  artifact_id: archive.id,
  artifact_digest: archive.digest,
  observed_build_id: buildId,
  observed_update_channel: "starlight",
};
const source = {
  schema_version: 1,
  runtime_commit: runtime,
  upstream: {
    repository: "mozilla-firefox/firefox",
    tracking_ref: "refs/heads/release",
    version: "162.0",
    commit: "c".repeat(40),
    tree: "d".repeat(40),
  },
};

Deno.test("private preview attributes both separate artifact IDs and a native Starlight observation", () => {
  const pin = parsePrivateCandidatePin(pinValue, floorp);
  verifyPrivateRuntime(pin, artifacts, native, source);
  const record = candidateReceipt(pin, source, "12.21.5", {
    filename: "floorp-starlight-linux-x86_64-private.tar.xz",
    sha256: "c".repeat(64),
    size: 4321,
  });
  assertEquals(record.version.machineVersion, "0.1.0-starlight.25");
  assertEquals(record.qualification, "private-linux-raw-unsigned");
  assertEquals(record.updateWriterEligible, false);
  assertEquals(record.runtime.observation, observation);
});

Deno.test("private preview pins exact Floorp SHA, one Linux target, UUID, and distinct producer artifact IDs", () => {
  for (
    const changed of [
      { floorpSha: runtime },
      { target: "Windows/x86_64" },
      { buildId2: "uuid" },
      { observation: archive },
      { observation: { ...observation, digest: archive.digest } },
      { flavor: "daylight" },
      { snapshotSequence: "025" },
    ]
  ) {
    assertThrows(() =>
      parsePrivateCandidatePin({ ...pinValue, ...changed }, floorp)
    );
  }
});

Deno.test("no substitution of run, attempt, path, primary archive, or observation artifact", () => {
  const pin = parsePrivateCandidatePin(pinValue, floorp);
  for (
    const changed of [
      { run: { ...artifacts.run, head_sha: floorp } },
      { run: { ...artifacts.run, conclusion: "failure" } },
      { run: { ...artifacts.run, run_attempt: 2 } },
      { run: { ...artifacts.run, path: ".github/workflows/daily-build.yml" } },
      { archive: { ...artifacts.archive, expired: true } },
      { observation: { ...artifacts.observation, id: archive.id } },
      {
        observation: {
          ...artifacts.observation,
          workflow_run: { id: 845, head_sha: runtime },
        },
      },
    ]
  ) {
    assertThrows(() =>
      verifyPrivateRuntime(pin, { ...artifacts, ...changed }, native, source)
    );
  }
});

Deno.test("compiled channel and upstream train must agree with the approved preview", () => {
  const pin = parsePrivateCandidatePin(pinValue, floorp);
  for (
    const change of [
      { observed_update_channel: "release" },
      { artifact_id: observation.id },
      { observed_build_id: "20261209142319" },
    ]
  ) {
    assertThrows(() =>
      verifyPrivateRuntime(pin, artifacts, { ...native, ...change }, source)
    );
  }
  assertThrows(() =>
    verifyPrivateRuntime(pin, artifacts, native, {
      ...source,
      upstream: { ...source.upstream, tracking_ref: "refs/heads/beta" },
    })
  );
});

Deno.test("Starlight checks the pinned Beta display version separately from the INI base", () => {
  const beta = {
    ...pinValue,
    train: "beta",
    geckoVersion: "163.0",
    displayVersion: "163.0b5",
  };
  const betaSource = {
    ...source,
    upstream: {
      ...source.upstream,
      version: "163.0",
      tracking_ref: "refs/heads/beta",
      display_version: "163.0b5",
    },
  };
  const pin = parsePrivateCandidatePin(beta, floorp);
  verifyPrivateRuntime(pin, artifacts, native, betaSource);
  for (const displayVersion of ["163.0b6", "163.0", undefined]) {
    assertThrows(() =>
      verifyPrivateRuntime(pin, artifacts, native, {
        ...betaSource,
        upstream: { ...betaSource.upstream, display_version: displayVersion },
      })
    );
  }
  for (
    const displayVersion of [
      "162.0b5",
      "163.0b0",
      "163.0",
      "163.0b05",
      undefined,
    ]
  ) {
    assertThrows(() =>
      parsePrivateCandidatePin({ ...beta, displayVersion }, floorp)
    );
  }
  assertThrows(() =>
    parsePrivateCandidatePin({ ...pinValue, geckoVersion: "162.0b1" }, floorp)
  );
  assertThrows(() =>
    parsePrivateCandidatePin({ ...pinValue, displayVersion: "162.0b1" }, floorp)
  );
});

Deno.test("only the Runtime caller may request preview artifacts and mixed pins fail", () => {
  const text = Deno.readTextFileSync(
    new URL("../../.github/workflows/package.yml", import.meta.url),
  ).replaceAll("\r\n", "\n");
  const dispatch = text.split("  workflow_call:")[0];
  assertEquals(dispatch.includes("experimental-v2-validation"), false);
  assertEquals(dispatch.includes("experimental_candidate_pin"), false);
  const preview =
    text.split("  experimental-linux-preview:")[1].split("\n  main:")[0];
  for (
    const guard of [
      "inputs.provenance_mode == 'experimental-v2-validation' || inputs.experimental_candidate_pin != ''",
      '[[ "$MODE" == experimental-v2-validation ]]',
      '[[ "${GITHUB_REPOSITORY,,}" == floorp-projects/floorp-runtime ]]',
      "[[ \"$GITHUB_EVENT_NAME\" == 'workflow_dispatch' ]]",
    ]
  ) assertEquals(preview.includes(guard), true, guard);
});

Deno.test("preview packaging rejects a missing or empty settings mount", async () => {
  const root = await Deno.makeTempDir();
  try {
    for (
      const name of [
        "startup",
        "content",
        "resource",
        "skin",
        "pages-newtab",
        "pages-welcome",
        "pages-notes",
        "pages-modal-child",
        "pages-profile-manager",
        "pages-aboutDialog",
      ]
    ) {
      await Deno.mkdir(root + "/" + name);
      await Deno.writeTextFile(root + "/" + name + "/asset", "fixture");
    }
    await assertRejects(() => requirePreviewAssets(root));
    await Deno.mkdir(root + "/pages-settings");
    await assertRejects(
      () => requirePreviewAssets(root),
      Error,
      "pages-settings",
    );
    await Deno.writeTextFile(root + "/pages-settings/index.html", "fixture");
    await requirePreviewAssets(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
Deno.test("preview output is absent on receipt failure and never replaces an existing directory", async () => {
  const root = await Deno.makeTempDir();
  try {
    const output = root + "/result";
    await assertRejects(
      () =>
        stagePreviewOutput(output, async (tmp) => {
          await Deno.writeTextFile(tmp + "/archive", "test");
          throw Error("receipt failed");
        }),
      Error,
      "receipt failed",
    );
    assertEquals(Array.from(Deno.readDirSync(root)), []);
    await Deno.mkdir(output);
    await assertRejects(
      () => stagePreviewOutput(output, () => Promise.resolve()),
      Deno.errors.AlreadyExists,
    );
    const ok = root + "/ok";
    await stagePreviewOutput(ok, async (tmp) => {
      await Deno.writeTextFile(tmp + "/archive", "test");
      await Deno.writeTextFile(tmp + "/receipt", "ok");
    });
    assertEquals(await Deno.readTextFile(ok + "/receipt"), "ok");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("Linux previews include startup hooks and keep 163 changes isolated", async () => {
  const root = new URL("../", import.meta.url);
  const release = { flavor: "starlight", train: "release" } as const;
  const normalize = (file: string) => file.replaceAll("\\", "/");
  const standard = (await previewPatchPaths(root, {
    ...release,
    geckoVersion: "162.0",
  })).map(normalize);
  const beta = (await previewPatchPaths(root, {
    flavor: "starlight",
    train: "beta",
    geckoVersion: "163.0",
  })).map(normalize);
  const legacy = await previewPatchPaths(root, {
    ...release,
    geckoVersion: "163.0",
  });
  assertEquals(legacy.map(normalize), beta);
  for (const files of [standard, beta]) {
    assertEquals(
      files.at(-1)?.endsWith("/preview-patches/preview-removal.patch"),
      true,
    );
    assertEquals(
      files.filter((x) => x.endsWith("/browser-modules-BrowserGlue.sys.patch"))
        .length,
      1,
    );
    assertEquals(
      files.some((x) =>
        /\.(windows|darwin)\.patch$/.test(x) ||
        x.endsWith("release-notes-guards.patch")
      ),
      false,
    );
  }
  assertEquals(
    standard.slice(0, -1).every((x) => x.includes("/patches/")),
    true,
  );
  assertEquals(
    beta.filter((x) => x.includes("/preview-patches/163/")).length,
    5,
  );
  assertEquals(
    beta.map((x) => x.split("/").pop()),
    standard.map((x) => x.split("/").pop()),
  );
  await assertRejects(() =>
    previewPatchPaths(new URL("./missing/", root), {
      ...release,
      geckoVersion: "163.0",
    })
  );
});

Deno.test("Gecko 163 session restore sanitizes the parsed root before restoring windows", async () => {
  const patch = await Deno.readTextFile(
    new URL(
      "../preview-patches/163/browser-modules-sessionstore-SessionStore.sys.patch",
      import.meta.url,
    ),
  );
  const calls = patch.split(
    "+    this._sanitizeFloorpPrivateContainerRootState(root);",
  );
  assertEquals(calls.length, 2);
  assertEquals(
    calls[0].endsWith(
      "     lazy.TabState.upgradeLegacyUrlbarOverrideInSession(root);\n",
    ),
    true,
  );
  assertEquals(calls[1].includes("// Restore closed windows if any."), true);
});

Deno.test("Daylight Beta identity requires the exact reviewed lock shape", () => {
  const pin = {
    version: "164.0",
    display: "164.0b1",
    commit: "a".repeat(40),
    tree: "b".repeat(40),
    combined: "c".repeat(40),
  };
  assertEquals(parseDaylightBetaPin(pin), {
    version: "164.0",
    display: "164.0b1",
  });
  for (
    const change of [
      { display: "164.0b0" },
      { display: "164.0" },
      { version: "163.0" },
      { commit: "0".repeat(40) },
      { extra: true },
    ]
  ) {
    assertThrows(
      () => parseDaylightBetaPin({ ...pin, ...change }),
      Error,
      "Daylight Beta",
    );
  }
});

Deno.test("Daylight and Starlight Beta select only matching major overrides", async () => {
  const root = await Deno.makeTempDir();
  try {
    const name = "browser-modules-BrowserGlue.sys.patch";
    for (const folder of ["patches", "preview-patches/164"]) {
      await Deno.mkdir(`${root}/${folder}`, { recursive: true });
      await Deno.writeTextFile(`${root}/${folder}/${name}`, "");
    }
    const base = new URL(
      "file:///" + root.replaceAll("\\", "/").replace(/^\//, "") + "/",
    );
    const daylight = { flavor: "daylight" } as const;
    const beta = { flavor: "starlight", train: "beta" } as const;
    const release = { flavor: "starlight", train: "release" } as const;
    for (
      const [geckoVersion, product, expected] of [
        ["164.0", daylight, "preview-patches/164"],
        ["164.0", beta, "preview-patches/164"],
        ["164.0", release, "patches"],
        ["165.0", daylight, "patches"],
        ["165.0", beta, "patches"],
      ] as const
    ) {
      const files = await previewPatchPaths(base, { ...product, geckoVersion });
      assertEquals(
        files[0].replaceAll("\\", "/").endsWith(`/${expected}/${name}`),
        true,
      );
    }
    await Deno.writeTextFile(`${root}/preview-patches/164/unknown.patch`, "");
    await assertRejects(
      () => previewPatchPaths(base, { ...beta, geckoVersion: "164.0" }),
      Error,
      "Unmatched preview patch",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("native previews share one Beta pin and keep separate product identities", () => {
  const lock = {
    version: "163.0",
    display: "163.0b5",
    tree: runtime,
    commit: floorp,
    combined: "c".repeat(40),
  };
  for (const flavor of ["daylight", "starlight"] as const) {
    const make = (
      seq: string,
      pin = lock,
      stamp = buildId,
      uuid = pinValue.buildId2,
    ) => betaProduct(flavor, pin, "12.21.6", stamp, uuid, seq);
    const { pin, version } = make("65535");
    assertEquals(pin.flavor, flavor);
    assertEquals(pin.train, "beta");
    assertEquals(pin.displayVersion, lock.display);
    assertEquals(version.geckoVersion, lock.version);
    assertEquals(
      version.machineVersion,
      flavor === "daylight"
        ? "12.21.6-daylight.65535"
        : "0.1.0-starlight.65535",
    );
    for (const invalid of ["", "0", "01", "-1", "1.0", "65536", "1\n"]) {
      assertThrows(() => make(invalid));
    }
    assertThrows(() => make("1", { ...lock, display: "164.0b1" }));
    assertThrows(() => make("1", lock, "bad"));
    assertThrows(() => make("1", lock, buildId, "bad"));
    const next = make("1", { ...lock, version: "164.0", display: "164.0b1" });
    assertEquals(next.pin.geckoVersion, "164.0");
    assertEquals(next.pin.displayVersion, "164.0b1");
  }
});
