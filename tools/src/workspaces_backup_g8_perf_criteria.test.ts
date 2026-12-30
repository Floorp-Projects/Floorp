// SPDX-License-Identifier: MPL-2.0

import { strict as assert } from "node:assert";
import {
  assessU02MaxGap,
  U02_MAX_GAP_FAILURE_MS,
  U02_MAX_GAP_TARGET_MS,
} from "../../browser-features/chrome/common/workspaces/test/workspacesBackupQaG8PerfCriteria.ts";
import { formatGitHubActionsWarning } from "./colocated_test_runner.ts";

Deno.test("U-02 max gap: unrounded boundary values select pass, warning, or failure", () => {
  assert.equal(U02_MAX_GAP_TARGET_MS, 1000);
  assert.equal(U02_MAX_GAP_FAILURE_MS, 2000);

  for (const value of [0, 999, 999.999]) {
    assert.equal(
      assessU02MaxGap({ maxGapMs: value, tickCount: 1, invalidGapCount: 0 })
        .status,
      "pass",
      `${value} ms`,
    );
  }
  for (const value of [1000, 1000.001, 1999.999]) {
    assert.equal(
      assessU02MaxGap({ maxGapMs: value, tickCount: 1, invalidGapCount: 0 })
        .status,
      "warning",
      `${value} ms`,
    );
  }
  for (const value of [2000, 2000.001]) {
    assert.equal(
      assessU02MaxGap({ maxGapMs: value, tickCount: 1, invalidGapCount: 0 })
        .status,
      "failure",
      `${value} ms`,
    );
  }
});

Deno.test("U-02 max gap: warning and failure messages keep the unrounded measurement", () => {
  const warning = assessU02MaxGap({
    maxGapMs: 1496.7648270000136,
    tickCount: 1,
    invalidGapCount: 0,
  });
  assert.equal(warning.status, "warning");
  assert.match(warning.message, /1496\.7648270000136 ms before rounding/);
  assert.match(warning.message, /target is under 1000 ms/);

  const failure = assessU02MaxGap({
    maxGapMs: 2000,
    tickCount: 1,
    invalidGapCount: 0,
  });
  assert.equal(failure.status, "failure");
  assert.match(failure.message, /2000 ms before rounding/);
  assert.match(failure.message, /failure threshold is 2000 ms/);
});

Deno.test("U-02 max gap: invalid measurements never pass", () => {
  for (const value of [Number.NaN, Infinity, -Infinity, -0.001]) {
    const assessment = assessU02MaxGap({
      maxGapMs: value,
      tickCount: 1,
      invalidGapCount: 0,
    });
    assert.equal(assessment.status, "failure", `${value} ms`);
    assert.match(assessment.message, /invalid/);
    assert.match(assessment.message, /cannot pass/);
  }
});

Deno.test("U-02 max gap: missing or invalid timer evidence never passes", () => {
  for (const tickCount of [0, -1, 0.5, Number.NaN, Infinity]) {
    const assessment = assessU02MaxGap({
      maxGapMs: 0,
      tickCount,
      invalidGapCount: 0,
    });
    assert.equal(assessment.status, "failure", `${tickCount} tick(s)`);
    assert.match(assessment.message, /tick count/);
    assert.match(assessment.message, /cannot pass/);
  }
});

Deno.test("U-02 max gap: invalid raw gaps never pass even when the maximum is masked", () => {
  for (const invalidGapCount of [1, 2]) {
    const assessment = assessU02MaxGap({
      maxGapMs: 0,
      tickCount: 1,
      invalidGapCount,
    });
    assert.equal(assessment.status, "failure", `${invalidGapCount} invalid`);
    assert.match(assessment.message, /invalid gap\(s\)/);
    assert.match(assessment.message, /cannot pass/);
  }
});

Deno.test("U-02 max gap: GitHub Actions warning escapes workflow-command control characters", () => {
  assert.equal(
    formatGitHubActionsWarning("100%\r\nnext"),
    "::warning::100%25%0D%0Anext",
  );
});

Deno.test("browser warning channel is wired from the browser loader to the host runner", async () => {
  const loader = await Deno.readTextFile(
    new URL(
      "../../bridge/loader-features/loader/test/index.ts",
      import.meta.url,
    ),
  );
  assert.ok(loader.includes("__NORA_TEST_WARNINGS__"));
  assert.ok(loader.includes("globalThis.__NORA_TEST_WARNINGS__ = warnings"));
  assert.ok(
    loader.includes(
      "warnings: warnings.length > 0 ? [...warnings] : undefined",
    ),
  );

  const collector = await Deno.readTextFile(
    new URL("./browser_test_collector.ts", import.meta.url),
  );
  assert.ok(collector.includes("warnings?: string[]"));

  const runner = await Deno.readTextFile(
    new URL("./colocated_test_runner.ts", import.meta.url),
  );
  assert.ok(runner.includes("for (const warning of result.warnings ?? [])"));
  assert.ok(runner.includes("writeBrowserWarning(warning)"));
  assert.ok(
    runner.includes("console.log(formatGitHubActionsWarning(message))"),
  );
});

Deno.test("U-02 browser test wiring keeps existing gates and reports the CI warning", async () => {
  const source = await Deno.readTextFile(
    new URL(
      "../../browser-features/chrome/common/workspaces/test/workspacesBackupQaG8Perf.test.ts",
      import.meta.url,
    ),
  );
  const start = source.indexOf("async function testRestore500TabsLazily");
  const end = source.indexOf("async function testList100Backups");
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const u02 = source.slice(start, end);

  assert.ok(u02.includes("measureJankWithTickCount"));
  assert.ok(u02.includes("assessU02MaxGap(run)"));
  assert.ok(u02.includes('maxGapAssessment.status === "warning"'));
  assert.ok(u02.includes("reportU02Warning(maxGapAssessment.message)"));
  assert.ok(!u02.includes("assert(run.maxGapMs < 1000"));

  assert.ok(
    u02.includes('assertEquals(restored.length, 500, "all tabs restored")'),
  );
  assert.ok(u02.includes("assert(inserted <= 5"));
  assert.ok(u02.includes("assert(run.durationMs < 30_000"));
  assert.ok(u02.includes("memDelta < 512 * 1048576"));
});
