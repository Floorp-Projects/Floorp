// SPDX-License-Identifier: MPL-2.0

const STABLE_REF = "refs/heads/stable";
const ORIGIN_STABLE = "refs/remotes/origin/stable";
const ORIGIN_MAIN = "refs/remotes/origin/main";
const SHA = /^(?!0{40}$)[0-9a-f]{40}$/u;
const DIGEST = /^sha256:[0-9a-f]{64}$/u;

interface PromotionRepository {
  readRef(ref: typeof ORIGIN_MAIN | typeof ORIGIN_STABLE): Promise<string>;
  isAncestor(ancestor: string, descendant: string): Promise<boolean>;
}

function exactObject(
  value: unknown,
  keys: readonly string[],
  label: string,
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(record, key))
  ) {
    throw new Error(`${label} must have the expected fields`);
  }
  return record;
}

function checkString(value: unknown, format: RegExp, label: string): string {
  if (typeof value !== "string" || format.exec(value)?.[0] !== value) {
    throw new Error(`${label} has an invalid format`);
  }
  return value;
}

/** Check authenticated approval inputs against the fetched commit graph. */
export async function verifyStablePromotion(
  approval: unknown,
  repository: PromotionRepository,
) {
  const keys = [
    "schema",
    "mode",
    "approvalDigest",
    "candidateSha",
    "expectedStableSha",
    "checks",
  ];
  if (
    approval !== null && typeof approval === "object" &&
    "mode" in approval && approval.mode === "emergency"
  ) keys.push("publishedStableSha");
  const record = exactObject(approval, keys, "approval");
  const { mode } = record;
  if (
    record.schema !== "stable-promotion-v1" ||
    (mode !== "normal" && mode !== "emergency")
  ) throw new Error("invalid Stable promotion schema or mode");
  const sourceSha = checkString(record.candidateSha, SHA, "candidate SHA");
  const expectedOldSha = checkString(
    record.expectedStableSha,
    SHA,
    "expected stable SHA",
  );
  const approvalDigest = checkString(
    record.approvalDigest,
    DIGEST,
    "approval digest",
  );
  const requiredTrains = new Set(
    mode === "normal" ? ["release", "beta"] : ["release"],
  );
  if (
    !Array.isArray(record.checks) ||
    record.checks.length !== requiredTrains.size
  ) {
    throw new Error("checks must cover each required train exactly once");
  }
  const proofDigests = new Set<string>();
  for (const value of record.checks) {
    const check = exactObject(
      value,
      ["train", "sourceSha", "proofDigest"],
      "train checks",
    );
    if (
      typeof check.train !== "string" || !requiredTrains.delete(check.train) ||
      check.sourceSha !== sourceSha
    ) {
      throw new Error(
        "checks must bind each required train to the exact candidate SHA",
      );
    }
    const proofDigest = checkString(
      check.proofDigest,
      DIGEST,
      "checks proof digest",
    );
    if (proofDigests.has(proofDigest)) {
      throw new Error("checks must use independent evidence for each train");
    }
    proofDigests.add(proofDigest);
  }

  if (await repository.readRef(ORIGIN_STABLE) !== expectedOldSha) {
    throw new Error("stable tip changed since approval");
  }
  if (
    sourceSha === expectedOldSha ||
    !await repository.isAncestor(expectedOldSha, sourceSha)
  ) {
    throw new Error("stable promotion must fast-forward to the approved SHA");
  }

  let observedMainSha = null;
  if (mode === "normal") {
    observedMainSha = checkString(
      await repository.readRef(ORIGIN_MAIN),
      SHA,
      "main SHA",
    );
    if (!await repository.isAncestor(sourceSha, observedMainSha)) {
      throw new Error("approved source is missing from main history");
    }
  } else if (record.publishedStableSha !== expectedOldSha) {
    throw new Error(
      "stable tip differs from published Stable; reconcile this before a respin",
    );
  }

  return {
    schema: "stable-promotion-plan-v1",
    mode,
    ref: STABLE_REF,
    sourceSha,
    expectedOldSha,
    observedMainSha,
    approvalDigest,
  };
}

export function readPromotionRepository(
  directory: string,
): PromotionRepository {
  const run = (args: string[]) =>
    new Deno.Command("git", {
      args: ["--no-replace-objects", ...args],
      env: {
        GIT_GRAFT_FILE: Deno.build.os === "windows" ? "NUL" : "/dev/null",
      },
      cwd: directory,
      stdout: "piped",
      stderr: "piped",
    }).output();
  return {
    async readRef(ref) {
      const result = await run(["rev-parse", "--verify", ref]);
      if (!result.success) throw new Error(`missing local commit for ${ref}`);
      return new TextDecoder().decode(result.stdout).trim();
    },
    async isAncestor(ancestor, descendant) {
      for (const sha of [ancestor, descendant]) {
        const type = await run([
          "cat-file",
          "-t",
          checkString(sha, SHA, "commit SHA"),
        ]);
        if (
          !type.success ||
          new TextDecoder().decode(type.stdout).trim() !== "commit"
        ) {
          throw new Error("Stable promotion requires a commit object");
        }
      }
      const result = await run([
        "merge-base",
        "--is-ancestor",
        ancestor,
        descendant,
      ]);
      if (result.code !== 0 && result.code !== 1) {
        throw new Error("failed to read the Stable promotion commit graph");
      }
      return result.code === 0;
    },
  };
}
