// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals } from "@std/assert";
import { validateFeatureHostDistributionWorkflow } from "./feature_host_distribution_workflow.ts";

const WORKFLOW = new URL(
  "../../.github/workflows/colocated_runner_test.yml",
  import.meta.url,
);

const VALID_ACCEPTANCE_RUN = [
  "          set -euo pipefail",
  "          deno run -A tools/src/feature_distribution_acceptance.ts",
  '          (cd bridge/loader-modules && deno task build --env.MODE=production "--env.__BUILDID2__=$buildid")',
  "          deno run -A tools/src/feature_distribution_acceptance.ts --production-modules",
].join("\n");

function workflowFixture(options: {
  readonly matrix: readonly string[];
  readonly guard: string;
  readonly run?: string;
  readonly continueOnError?: boolean;
  readonly pushBranches?: string;
}): string {
  const run = options.run ?? VALID_ACCEPTANCE_RUN;
  const continueOnError = options.continueOnError === true
    ? "\n        continue-on-error: true"
    : "";
  const pushBranches = options.pushBranches ?? "[main, starlight]";
  return [
    "name: runner regression",
    "on:",
    "  push:",
    "    branches: " + pushBranches,
    "jobs:",
    "  native-runtime:",
    "    runs-on: ${{ matrix.runner }}",
    "    strategy:",
    "      matrix:",
    ...options.matrix,
    "    steps:",
    "      - name: Verify local-key FeatureHost distribution and production guard",
    "        if: " + options.guard + continueOnError,
    "        shell: bash",
    "        run: |",
    run,
    "",
  ].join("\n");
}

function dynamicWorkflow(options: {
  readonly guard?: string;
  readonly run?: string;
  readonly continueOnError?: boolean;
  readonly pushBranches?: string;
} = {}): string {
  return workflowFixture({
    matrix: ["        runner: ${{ fromJSON(needs.smoke.outputs.native) }}"],
    guard: options.guard ?? "matrix.runner == 'ubuntu-24.04'",
    run: options.run,
    continueOnError: options.continueOnError,
    pushBranches: options.pushBranches,
  });
}

function staticWorkflow(options: {
  readonly targetRunner?: string;
} = {}): string {
  const targetRunner = options.targetRunner ?? "ubuntu-24.04";
  return workflowFixture({
    matrix: [
      "        include:",
      `          - runner: ${targetRunner}`,
      "            platform: linux",
      "            architecture: x86_64",
      "            browser_suite: true",
      "          - runner: ubuntu-24.04-arm",
      "            platform: linux",
      "            architecture: aarch64",
      "            browser_suite: false",
    ],
    guard: "matrix.platform == 'linux' && matrix.browser_suite == true",
  });
}

function commentedAcceptanceRun(): string {
  return VALID_ACCEPTANCE_RUN.split("\n").map((line) =>
    line.includes("feature_distribution_acceptance.ts")
      ? line.replace(/^(\s*)/, "$1# ")
      : line
  ).join("\n");
}

function assertHasErrorContaining(
  errors: readonly string[],
  text: string,
): void {
  assert(
    errors.some((error) => error.includes(text)),
    `expected an error containing ${JSON.stringify(text)}, got ${
      JSON.stringify(errors)
    }`,
  );
}

Deno.test("starlight push keeps the Linux x86_64 FeatureHost dev and production guard executable", async () => {
  const result = validateFeatureHostDistributionWorkflow(
    await Deno.readTextFile(WORKFLOW),
  );

  assertEquals(result.errors, []);
  assertEquals(result.pushIncludesStarlight, true);
  assertEquals(result.selectedLinuxX86_64Runners, ["ubuntu-24.04"]);
  assertEquals(result.developmentAcceptanceCount, 1);
  assertEquals(result.productionAcceptanceCount, 1);
  assertEquals(result.productionBuildBeforeProductionAcceptance, true);
});

Deno.test("dynamic runner matrix passes with the ubuntu-24.04 guard", () => {
  const result = validateFeatureHostDistributionWorkflow(dynamicWorkflow());

  assertEquals(result.errors, []);
  assertEquals(result.pushIncludesStarlight, true);
  assertEquals(result.matrixKind, "dynamic");
  assertEquals(result.selectedLinuxX86_64Runners, ["ubuntu-24.04"]);
  assertEquals(result.developmentAcceptanceCount, 1);
  assertEquals(result.productionAcceptanceCount, 1);
  assertEquals(result.productionBuildBeforeProductionAcceptance, true);
});

Deno.test("dynamic runner matrix rejects the old platform browser_suite guard", () => {
  const result = validateFeatureHostDistributionWorkflow(dynamicWorkflow({
    guard: "matrix.platform == 'linux' && matrix.browser_suite == true",
  }));

  assert(result.errors.length > 0);
  assertEquals(result.selectedLinuxX86_64Runners, []);
  assertHasErrorContaining(result.errors, "matrix.runner == 'ubuntu-24.04'");
});

Deno.test("dynamic runner matrix rejects Ubuntu labels other than ubuntu-24.04", () => {
  const result = validateFeatureHostDistributionWorkflow(dynamicWorkflow({
    guard: "matrix.runner == 'ubuntu-99.04'",
  }));

  assert(result.errors.length > 0);
  assertEquals(result.selectedLinuxX86_64Runners, []);
  assertHasErrorContaining(result.errors, "ubuntu-24.04");
});

Deno.test("static include matrix passes with the ubuntu-24.04 browser row", () => {
  const result = validateFeatureHostDistributionWorkflow(staticWorkflow());

  assertEquals(result.errors, []);
  assertEquals(result.pushIncludesStarlight, true);
  assertEquals(result.matrixKind, "static");
  assertEquals(result.selectedLinuxX86_64Runners, ["ubuntu-24.04"]);
  assertEquals(result.developmentAcceptanceCount, 1);
  assertEquals(result.productionAcceptanceCount, 1);
  assertEquals(result.productionBuildBeforeProductionAcceptance, true);
});

Deno.test("static include matrix rejects a Linux x86_64 browser row outside ubuntu-24.04", () => {
  const result = validateFeatureHostDistributionWorkflow(staticWorkflow({
    targetRunner: "ubuntu-99.04",
  }));

  assert(result.errors.length > 0);
  assertEquals(result.matrixKind, "static");
  assertEquals(result.selectedLinuxX86_64Runners, []);
  assertHasErrorContaining(result.errors, "ubuntu-24.04");
});

Deno.test("commented-out acceptance commands do not count as executable guard runs", () => {
  const result = validateFeatureHostDistributionWorkflow(dynamicWorkflow({
    run: commentedAcceptanceRun(),
  }));

  assert(result.errors.length > 0);
  assertHasErrorContaining(result.errors, "acceptance");
});

Deno.test("continue-on-error invalidates the FeatureHost guard", () => {
  const result = validateFeatureHostDistributionWorkflow(dynamicWorkflow({
    continueOnError: true,
  }));

  assert(result.errors.length > 0);
  assertHasErrorContaining(result.errors, "continue-on-error");
});

Deno.test("dynamic runner matrix rejects a push trigger without starlight", () => {
  const result = validateFeatureHostDistributionWorkflow(dynamicWorkflow({
    pushBranches: "[main]",
  }));

  assert(result.errors.length > 0);
  assertEquals(result.pushIncludesStarlight, false);
  assertHasErrorContaining(result.errors, "starlight");
});
