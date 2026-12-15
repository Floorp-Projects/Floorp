// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertRejects } from "@std/assert";
import { createHash } from "node:crypto";
import {
  validateCandidateSigningInputs,
  validateSignedCandidateHandoff,
} from "./release_provenance.ts";

const sha256 = (value: string) =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;
const metadata = '{"validated":"candidate metadata"}\n';
const certificate = sha256("fixture certificate");
const windowsCertificate = sha256("fixture Authenticode certificate");
const teamId = "FLOORP1234";

function files(target: string, phase: "unsigned" | "verified") {
  const platformSigned = target === "windows" || target === "mac";
  return {
    mar: { name: `${target}.mar`, bytes: `${target}-${phase}-full-mar` },
    installer: {
      name: `${target}.installer`,
      bytes: `${target}-${platformSigned ? phase : "unchanged"}-installer`,
    },
  };
}

function fileIdentity({ name, bytes }: { name: string; bytes: string }) {
  return { name, size: bytes.length, digest: sha256(bytes) };
}

function identities(target: string, phase: "unsigned" | "verified") {
  const { mar, installer } = files(target, phase);
  return { mar: fileIdentity(mar), installer: fileIdentity(installer) };
}

function artifactPin(phase: "candidate" | "signed") {
  const artifactId = phase === "candidate" ? 301 : 401;
  return {
    repository: phase === "candidate"
      ? "Floorp-Projects/Floorp"
      : "Floorp-Projects/fixture-signing",
    workflow_path: `.github/workflows/test-${phase}.yml`,
    head_sha: (phase === "candidate" ? "a" : "b").repeat(40),
    workflow_run_id: artifactId + 1,
    run_attempt: 2,
    artifact: {
      id: artifactId,
      ...fileIdentity({ name: phase, bytes: `${phase} archive bytes` }),
    },
  };
}

type ArtifactPin = ReturnType<typeof artifactPin>;

function observation(pin: ArtifactPin) {
  return {
    repository: pin.repository,
    workflow_path: pin.workflow_path,
    run: {
      id: pin.workflow_run_id,
      run_attempt: pin.run_attempt,
      head_sha: pin.head_sha,
      status: "completed",
      conclusion: "success",
    },
    artifact: {
      id: pin.artifact.id,
      name: pin.artifact.name,
      digest: pin.artifact.digest,
      expired: false,
      workflow_run_id: pin.workflow_run_id,
      workflow_run_head_sha: pin.head_sha,
    },
    archive_size: pin.artifact.size,
  };
}

function approval() {
  const signer = artifactPin("signed");
  return {
    schema: "floorp-signing-approval-v1",
    channel: "starlight",
    candidate: artifactPin("candidate"),
    candidate_metadata_sha256: sha256(metadata),
    signing_executor: {
      repository: signer.repository,
      workflow_path: signer.workflow_path,
      head_sha: signer.head_sha,
    },
    policy: {
      mar_channel_id: "fixture-starlight",
      mar_certificate_sha256: certificate,
      windows_authenticode_certificate_sha256: windowsCertificate,
      macos_team_id: teamId,
    },
    targets: {
      linux: identities("linux", "unsigned"),
      windows: identities("windows", "unsigned"),
      mac: identities("mac", "unsigned"),
    },
  };
}

async function withStage(
  phase: "candidate" | "signed",
  callback: (source: {
    snapshot: ReturnType<typeof observation>;
    archivePath: string;
    directory: string;
  }) => Promise<void>,
) {
  const root = await Deno.makeTempDir({ prefix: "floorp-signing-handoff-" });
  try {
    const archivePath = `${root}/artifact.zip`;
    const directory = `${root}/payload`;
    await Deno.writeTextFile(archivePath, `${phase} archive bytes`);
    await Deno.mkdir(directory);
    for (const target of ["linux", "windows", "mac"]) {
      const payload = files(
        target,
        phase === "candidate" ? "unsigned" : "verified",
      );
      for (const { name, bytes } of Object.values(payload)) {
        await Deno.writeTextFile(`${directory}/${name}`, bytes);
      }
    }
    if (phase === "candidate") {
      await Deno.writeTextFile(
        `${directory}/candidate-metadata.json`,
        metadata,
      );
    }
    await callback({
      snapshot: observation(artifactPin(phase)),
      archivePath,
      directory,
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("candidate signing inputs bind approved payload files to the exact producer run", async () => {
  await withStage("candidate", async (source) => {
    const record = await validateCandidateSigningInputs(approval(), source);
    assertEquals(record.approval.channel, "starlight");
    assertEquals(record.approval.candidate.artifact.id, 301);
    assertEquals(
      record.approval.targets.linux?.mar.digest,
      sha256("linux-unsigned-full-mar"),
    );
  });
});

Deno.test("candidate signing inputs reject prior attempts, wrong SHA and unsuccessful runs", async () => {
  await withStage("candidate", async (source) => {
    const original = source.snapshot.run;
    for (
      const [run, failure] of [
        [{ ...original, run_attempt: 1 }, "run_attempt"],
        [{ ...original, head_sha: "e".repeat(40) }, "head_sha"],
        [{ ...original, conclusion: "failure" }, "conclusion"],
      ] as const
    ) {
      source.snapshot.run = run;
      await assertRejects(
        () => validateCandidateSigningInputs(approval(), source),
        Error,
        failure,
      );
    }
  });
});

Deno.test("candidate signing inputs reject substituted archive identities and archive bytes", async () => {
  await withStage("candidate", async (source) => {
    source.snapshot.artifact.id++;
    await assertRejects(
      () => validateCandidateSigningInputs(approval(), source),
      Error,
      "artifact.id",
    );
    source.snapshot.artifact.id--;
    await Deno.writeTextFile(source.archivePath, "tampered archive bytes");
    await assertRejects(
      () => validateCandidateSigningInputs(approval(), source),
      Error,
      "artifact.zip",
    );
  });
});

Deno.test("candidate signing inputs reject same-size archive substitutions", async () => {
  await withStage("candidate", async (source) => {
    const bytes = await Deno.readFile(source.archivePath);
    bytes[0] ^= 1;
    await Deno.writeFile(source.archivePath, bytes);
    await assertRejects(
      () => validateCandidateSigningInputs(approval(), source),
      Error,
      "artifact.zip",
    );
  });
});

Deno.test("candidate signing inputs reject modified approved metadata and MAR bytes", async () => {
  await withStage("candidate", async (source) => {
    const metadataPath = `${source.directory}/candidate-metadata.json`;
    await Deno.writeTextFile(
      metadataPath,
      metadata.replace("validated", "modified!"),
    );
    await assertRejects(
      () => validateCandidateSigningInputs(approval(), source),
      Error,
      "candidate-metadata.json",
    );
    await Deno.writeTextFile(metadataPath, metadata);
    await Deno.writeTextFile(
      `${source.directory}/linux.mar`,
      "linux-modified-full-mar",
    );
    await assertRejects(
      () => validateCandidateSigningInputs(approval(), source),
      Error,
      "linux.mar",
    );
  });
});

Deno.test("candidate signing inputs reject out-of-policy payloads and ambiguous filenames", async () => {
  await withStage("candidate", async (source) => {
    const expected = approval();
    expected.targets.linux.mar.name = "../linux.mar";
    await assertRejects(
      () => validateCandidateSigningInputs(expected, source),
      Error,
      "name",
    );
    expected.targets.linux.mar.name = "WINDOWS.MAR";
    await assertRejects(
      () => validateCandidateSigningInputs(expected, source),
      Error,
      "duplicate",
    );
    expected.targets.linux.mar.name = "NUL.mar";
    await assertRejects(
      () => validateCandidateSigningInputs(expected, source),
      Error,
      "name",
    );
    await Deno.writeTextFile(`${source.directory}/tool`, "extra file");
    await assertRejects(
      () => validateCandidateSigningInputs(approval(), source),
      Error,
      "payload files",
    );
  });
});

async function withSignedStage(
  perturb: (
    receipt: ReturnType<typeof receiptFixture>,
    signer: ArtifactPin,
  ) => void,
  callback: (
    source: Parameters<Parameters<typeof withStage>[1]>[0],
    expected: { schema: string; signer: ArtifactPin; receipt_sha256: string },
  ) => Promise<void>,
) {
  let approvalDigest = "";
  await withStage("candidate", async (source) => {
    approvalDigest = (await validateCandidateSigningInputs(approval(), source))
      .approval_sha256;
  });
  await withStage("signed", async (source) => {
    const signer = artifactPin("signed");
    const receipt = receiptFixture(approvalDigest, signer);
    perturb(receipt, signer);
    const bytes = `${JSON.stringify(receipt)}\n`;
    await Deno.writeTextFile(`${source.directory}/signing-receipt.json`, bytes);
    await callback(source, {
      schema: "floorp-signing-execution-v1",
      signer,
      receipt_sha256: sha256(bytes),
    });
  });
}

function receiptFixture(approvalDigest: string, pin: ArtifactPin) {
  return {
    schema: "floorp-signing-receipt-v1",
    approval_sha256: approvalDigest,
    signer: {
      repository: pin.repository,
      workflow_path: pin.workflow_path,
      head_sha: pin.head_sha,
      workflow_run_id: pin.workflow_run_id,
      run_attempt: pin.run_attempt,
    },
    targets: {
      linux: {
        ...identities("linux", "verified"),
        mar_verification: {
          channel_id: "fixture-starlight",
          certificate_sha256: certificate,
        },
        installer_verification: { kind: "unchanged" },
      },
      windows: {
        ...identities("windows", "verified"),
        mar_verification: {
          channel_id: "fixture-starlight",
          certificate_sha256: certificate,
        },
        installer_verification: {
          kind: "authenticode",
          certificate_sha256: windowsCertificate,
        },
      },
      mac: {
        ...identities("mac", "verified"),
        mar_verification: {
          channel_id: "fixture-starlight",
          certificate_sha256: certificate,
        },
        installer_verification: {
          kind: "notarized-macos",
          team_id: teamId,
          stapled: true,
        },
      },
    },
  };
}

Deno.test("signed handoff returns the final digest set from the pinned executor's verified receipt", async () => {
  await withSignedStage(() => {}, async (source, expected) => {
    const record = await validateSignedCandidateHandoff(
      approval(),
      expected,
      source,
    );
    assertEquals(record.signer.head_sha, "b".repeat(40));
    assertEquals(
      record.targets.mac?.mar.digest,
      sha256("mac-verified-full-mar"),
    );
    assertEquals(record.receipt_sha256, expected.receipt_sha256);
  });
});

Deno.test("signed handoff rejects a different workflow in the candidate repository", async () => {
  await withSignedStage((receipt, signer) => {
    receipt.signer.repository = signer.repository = "floorp-projects/floorp";
  }, async (source, expected) => {
    source.snapshot.repository = expected.signer.repository;
    await assertRejects(
      () => validateSignedCandidateHandoff(approval(), expected, source),
      Error,
      "signing repository",
    );
  });
});

Deno.test("signed handoff rejects a different executor even if its run, artifact, and receipt agree", async () => {
  for (
    const [key, replacement] of [
      ["repository", "Floorp-Projects/other-fixture-signing"],
      ["workflow_path", ".github/workflows/other-sign.yml"],
      ["head_sha", "d".repeat(40)],
    ] as const
  ) {
    await withSignedStage((receipt, signer) => {
      receipt.signer[key] = signer[key] = replacement;
    }, async (source, expected) => {
      source.snapshot.repository = expected.signer.repository;
      source.snapshot.workflow_path = expected.signer.workflow_path;
      source.snapshot.run.head_sha = expected.signer.head_sha;
      source.snapshot.artifact.workflow_run_head_sha = expected.signer.head_sha;
      await assertRejects(
        () => validateSignedCandidateHandoff(approval(), expected, source),
        Error,
        `signing executor.${key}`,
      );
    });
  }
});

Deno.test("signed handoff rejects a different candidate, stale receipt and output byte substitution", async () => {
  await withSignedStage(() => {}, async (source, expected) => {
    const differentCandidate = approval();
    differentCandidate.candidate.head_sha = "c".repeat(40);
    await assertRejects(
      () =>
        validateSignedCandidateHandoff(differentCandidate, expected, source),
      Error,
      "approval_sha256",
    );
    await assertRejects(
      () =>
        validateSignedCandidateHandoff(approval(), {
          ...expected,
          receipt_sha256: sha256("old receipt"),
        }, source),
      Error,
      "receipt digest",
    );
    await Deno.writeTextFile(
      `${source.directory}/mac.mar`,
      "mac-modified-full-mar",
    );
    await assertRejects(
      () => validateSignedCandidateHandoff(approval(), expected, source),
      Error,
      "mac.mar",
    );
  });
});

Deno.test("signed handoff rejects another MAR channel or certificate despite a matching receipt digest", async () => {
  for (
    const [key, replacement] of [
      ["channel_id", "fixture-daylight"],
      ["certificate_sha256", sha256("another certificate")],
    ] as const
  ) {
    await withSignedStage((receipt) => {
      receipt.targets.linux.mar_verification[key] = replacement;
    }, async (source, expected) => {
      await assertRejects(
        () => validateSignedCandidateHandoff(approval(), expected, source),
        Error,
        key,
      );
    });
  }
});

Deno.test("signed handoff rejects missing platform coverage and unverified OS signing checks", async () => {
  await withSignedStage((receipt) => {
    Reflect.deleteProperty(receipt.targets, "mac");
  }, async (source, expected) => {
    await assertRejects(
      () => validateSignedCandidateHandoff(approval(), expected, source),
      Error,
      "missing: mac",
    );
  });
  await withSignedStage((receipt) => {
    receipt.targets.mac.installer_verification.stapled = false;
  }, async (source, expected) => {
    await assertRejects(
      () => validateSignedCandidateHandoff(approval(), expected, source),
      Error,
      "stapled",
    );
  });
  await withSignedStage((receipt) => {
    receipt.targets.windows.installer_verification.certificate_sha256 =
      certificate;
  }, async (source, expected) => {
    await assertRejects(
      () => validateSignedCandidateHandoff(approval(), expected, source),
      Error,
      "certificate_sha256",
    );
  });
});

Deno.test("signed handoff rejects a receipt treating unchanged MAR bytes or replaced Linux installer as verified", async () => {
  await withSignedStage((receipt) => {
    receipt.targets.linux.mar = approval().targets.linux.mar;
  }, async (source, expected) => {
    await assertRejects(
      () => validateSignedCandidateHandoff(approval(), expected, source),
      Error,
      "unchanged MAR",
    );
  });
  await withSignedStage((receipt) => {
    receipt.targets.linux.installer.digest = sha256("unrelated installer");
  }, async (source, expected) => {
    await assertRejects(
      () => validateSignedCandidateHandoff(approval(), expected, source),
      Error,
      "unchanged installer",
    );
  });
});
