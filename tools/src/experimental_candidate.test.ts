// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertThrows } from "@std/assert";
import {
  candidateReceipt,
  parsePrivateCandidatePin,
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
