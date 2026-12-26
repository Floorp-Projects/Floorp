// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertRejects } from "@std/assert";
import {
  readPromotionRepository,
  verifyStablePromotion,
} from "./stable_promotion.ts";

const stable = "1".repeat(40);
const candidate = "2".repeat(40);
const laterMain = "3".repeat(40);
const released = "4".repeat(40);
const proof = `sha256:${"a".repeat(64)}`;
const betaProof = `sha256:${"b".repeat(64)}`;

const normal = {
  schema: "stable-promotion-v1",
  mode: "normal",
  approvalDigest: proof,
  candidateSha: candidate,
  expectedStableSha: stable,
  checks: [
    { train: "release", sourceSha: candidate, proofDigest: proof },
    { train: "beta", sourceSha: candidate, proofDigest: betaProof },
  ],
};

const emergency = {
  ...normal,
  mode: "emergency",
  publishedStableSha: stable,
  checks: normal.checks.slice(0, 1),
};

function repository(
  options: {
    stableTip?: string;
    mainContainsCandidate?: boolean;
    candidateBasedOnStable?: boolean;
    forbidMain?: boolean;
  } = {},
) {
  return {
    readRef(ref: "refs/remotes/origin/main" | "refs/remotes/origin/stable") {
      if (ref === "refs/remotes/origin/stable") {
        return Promise.resolve(options.stableTip ?? stable);
      }
      if (options.forbidMain) throw new Error("main consulted during respin");
      return Promise.resolve(laterMain);
    },
    isAncestor(base: string, target: string) {
      return Promise.resolve(
        (base === stable && target === candidate &&
          options.candidateBasedOnStable !== false) ||
          (base === candidate && target === laterMain &&
            options.mainContainsCandidate !== false),
      );
    },
  };
}

Deno.test("normal promotion pins the reviewed SHA even if main has advanced", async () => {
  const result = await verifyStablePromotion(normal, repository());
  assertEquals(result, {
    schema: "stable-promotion-plan-v1",
    mode: "normal",
    ref: "refs/heads/stable",
    sourceSha: candidate,
    expectedOldSha: stable,
    observedMainSha: laterMain,
    approvalDigest: proof,
  });
});

Deno.test("normal promotion refuses stale base, foreign commits and missing ancestry", async () => {
  await assertRejects(
    () => verifyStablePromotion(normal, repository({ stableTip: released })),
    Error,
    "stable tip changed",
  );
  await assertRejects(
    () =>
      verifyStablePromotion(
        normal,
        repository({ mainContainsCandidate: false }),
      ),
    Error,
    "main history",
  );
  await assertRejects(
    () =>
      verifyStablePromotion(
        normal,
        repository({ candidateBasedOnStable: false }),
      ),
    Error,
    "fast-forward",
  );
});

Deno.test("normal promotion requires exact, separate release and beta evidence", async () => {
  for (
    const checks of [
      normal.checks.slice(0, 1),
      [normal.checks[0], normal.checks[0]],
      [normal.checks[0], { ...normal.checks[1], sourceSha: laterMain }],
      [normal.checks[0], { ...normal.checks[1], proofDigest: "bad" }],
      [normal.checks[0], { ...normal.checks[1], proofDigest: proof }],
    ]
  ) {
    await assertRejects(
      () => verifyStablePromotion({ ...normal, checks }, repository()),
      Error,
      "checks",
    );
  }
});

Deno.test("emergency promotion uses the deployed Stable base without main or beta", async () => {
  const result = await verifyStablePromotion(
    emergency,
    repository({ forbidMain: true }),
  );
  assertEquals(result.sourceSha, candidate);
  assertEquals(result.mode, "emergency");
  assertEquals(result.observedMainSha, null);
  await assertRejects(
    () =>
      verifyStablePromotion(
        { ...emergency, publishedStableSha: released },
        repository(),
      ),
    Error,
    "published Stable",
  );
  await assertRejects(
    () => verifyStablePromotion({ ...emergency, checks: [] }, repository()),
    Error,
    "checks",
  );
});

Deno.test("unapproved replacement values cannot change the promotion target", async () => {
  for (
    const record of [
      { ...normal, candidateSha: "main" },
      { ...normal, candidateSha: candidate.slice(0, 12) },
      { ...normal, ref: "refs/heads/main" },
      { ...normal, publishedStableSha: released },
      { ...normal, approvalDigest: "missing" },
    ]
  ) {
    await assertRejects(() => verifyStablePromotion(record, repository()));
  }
});

Deno.test({
  name: "promotion reads exact commit objects and original commit ancestry",
  ignore:
    (await Deno.permissions.query({ name: "run", command: "git" })).state !==
      "granted",
  async fn(t) {
    const cwd = await Deno.makeTempDir();
    const git = async (...args: string[]) => {
      const r = await new Deno.Command("git", {
        cwd,
        args: [
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=test@example.invalid",
          "-c",
          "commit.gpgSign=false",
          "-c",
          "tag.gpgSign=false",
          ...args,
        ],
      }).output();
      if (!r.success) throw new Error(new TextDecoder().decode(r.stderr));
      return new TextDecoder().decode(r.stdout).trim();
    };
    try {
      await git("init", "-q");
      await git("commit", "--allow-empty", "-m", "base");
      const base = await git("rev-parse", "HEAD");
      await git("commit", "--allow-empty", "-m", "candidate");
      const tip = await git("rev-parse", "HEAD");
      await git("tag", "-a", "fixture", "-m", "label");
      const tag = await git("rev-parse", "refs/tags/fixture");
      const repo = readPromotionRepository(cwd);
      assertEquals(await repo.isAncestor(base, tip), true);
      await t.step("reject annotated tags", async () => {
        await assertRejects(
          () => repo.isAncestor(base, tag),
          Error,
          "commit object",
        );
      });
      await t.step("ignore local grafts", async () => {
        await Deno.writeTextFile(cwd + "/.git/info/grafts", tip + "\n");
        assertEquals(await repo.isAncestor(base, tip), true);
      });
    } finally {
      await Deno.remove(cwd, { recursive: true });
    }
  },
});
