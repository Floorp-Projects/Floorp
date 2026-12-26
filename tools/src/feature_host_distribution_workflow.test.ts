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
const VERIFY_GUARD = "env.FEATURE_HOST_DISTRIBUTION == 'verify'";
const VALID_MODE_EXPRESSION =
  "${{ inputs.release_context == true && 'release' || 'verify' }}";
const VALID_RELEASE_INPUT = [
  "    inputs:",
  "      release_context:",
  "        type: boolean",
  "        default: false",
];
const VALID_MATRIX_ENV =
  "          RELEASE_CONTEXT: ${{ inputs.release_context == true && 'true' || 'false' }}";

function workflowFixture(options: {
  readonly matrix: readonly string[];
  readonly guard: string;
  readonly run?: string;
  readonly continueOnError?: boolean;
  readonly pushBranches?: string;
  readonly releaseInputLines?: readonly string[];
  readonly dispatchReleaseInput?: boolean;
  readonly modeExpression?: string;
  readonly dependencyIf?: string;
  readonly dependencyRun?: string | null;
  readonly matrixEnv?: string;
}): string {
  const run = options.run ?? VALID_ACCEPTANCE_RUN;
  const continueOnError = options.continueOnError === true
    ? "\n        continue-on-error: true"
    : "";
  const pushBranches = options.pushBranches ?? "[main, starlight]";
  const releaseInputLines = options.releaseInputLines ?? VALID_RELEASE_INPUT;
  const dispatchInput = options.dispatchReleaseInput === true
    ? [
      "    inputs:",
      "      release_context:",
      "        type: boolean",
      "        default: false",
    ]
    : [];
  const dependencyRun = options.dependencyRun === undefined
    ? "          sudo apt-get install -y -qq openssl libnss3-tools"
    : options.dependencyRun;
  const dependencyStep = dependencyRun === null ? [] : [
    "      - name: Install FeatureHost distribution verification dependencies",
    "        if: " + (options.dependencyIf ?? options.guard),
    "        shell: bash",
    "        run: |",
    dependencyRun,
  ];
  return [
    "name: runner regression",
    "on:",
    "  workflow_call:",
    ...releaseInputLines,
    "  workflow_dispatch:",
    ...dispatchInput,
    "  push:",
    "    branches: " + pushBranches,
    "jobs:",
    "  smoke:",
    "    steps:",
    "      - name: Select native platforms",
    "        env:",
    options.matrixEnv ?? VALID_MATRIX_ENV,
    "        run: python3 .github/scripts/native_ci.py",
    "  native-runtime:",
    "    runs-on: ${{ matrix.runner }}",
    "    env:",
    "      FEATURE_HOST_DISTRIBUTION: " +
    (options.modeExpression ?? VALID_MODE_EXPRESSION),
    "    strategy:",
    "      matrix:",
    ...options.matrix,
    "    steps:",
    ...dependencyStep,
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
  readonly releaseInputLines?: readonly string[];
  readonly dispatchReleaseInput?: boolean;
  readonly modeExpression?: string;
  readonly dependencyIf?: string;
  readonly dependencyRun?: string | null;
  readonly matrixEnv?: string;
} = {}): string {
  return workflowFixture({
    matrix: ["        runner: ${{ fromJSON(needs.smoke.outputs.native) }}"],
    guard: options.guard ??
      `matrix.runner == 'ubuntu-24.04' && ${VERIFY_GUARD}`,
    run: options.run,
    continueOnError: options.continueOnError,
    pushBranches: options.pushBranches,
    releaseInputLines: options.releaseInputLines,
    dispatchReleaseInput: options.dispatchReleaseInput,
    modeExpression: options.modeExpression,
    dependencyIf: options.dependencyIf,
    dependencyRun: options.dependencyRun,
    matrixEnv: options.matrixEnv,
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
    guard:
      `matrix.platform == 'linux' && matrix.browser_suite == true && ${VERIFY_GUARD}`,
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

Deno.test("starlight push keeps the Linux x86_64 FeatureHost dev and production guard executable outside releases", async () => {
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

Deno.test("dynamic runner matrix passes with the positive non-release ubuntu-24.04 guard", () => {
  const result = validateFeatureHostDistributionWorkflow(dynamicWorkflow());

  assertEquals(result.errors, []);
  assertEquals(result.pushIncludesStarlight, true);
  assertEquals(result.matrixKind, "dynamic");
  assertEquals(result.selectedLinuxX86_64Runners, ["ubuntu-24.04"]);
  assertEquals(result.developmentAcceptanceCount, 1);
  assertEquals(result.productionAcceptanceCount, 1);
  assertEquals(result.productionBuildBeforeProductionAcceptance, true);
});

Deno.test("dynamic runner matrix rejects a release-unconditional guard", () => {
  const result = validateFeatureHostDistributionWorkflow(dynamicWorkflow({
    guard: "matrix.runner == 'ubuntu-24.04'",
    dependencyIf: "matrix.runner == 'ubuntu-24.04'",
  }));

  assert(result.errors.length > 0);
  assertEquals(result.selectedLinuxX86_64Runners, []);
  assertHasErrorContaining(result.errors, VERIFY_GUARD);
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
    guard: `matrix.runner == 'ubuntu-99.04' && ${VERIFY_GUARD}`,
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

Deno.test("workflow_call must define release_context as a positive boolean defaulting false", () => {
  for (
    const releaseInputLines of [
      [],
      [
        "    inputs:",
        "      release_context:",
        "        type: string",
        "        default: false",
      ],
      [
        "    inputs:",
        "      release_context:",
        "        type: boolean",
        "        default: true",
      ],
      [
        "    inputs:",
        "      release_context:",
        "        type: boolean",
        "        default: false",
        "        required: true",
      ],
    ]
  ) {
    const result = validateFeatureHostDistributionWorkflow(dynamicWorkflow({
      releaseInputLines,
    }));

    assert(result.errors.length > 0);
    assertHasErrorContaining(result.errors, "release_context");
  }
});

Deno.test("workflow_dispatch must not expose a release skip choice", () => {
  const result = validateFeatureHostDistributionWorkflow(dynamicWorkflow({
    dispatchReleaseInput: true,
  }));

  assert(result.errors.length > 0);
  assertHasErrorContaining(result.errors, "workflow_dispatch");
});

Deno.test("the release decision must not use the inherited workflow_call event name", () => {
  const result = validateFeatureHostDistributionWorkflow(dynamicWorkflow({
    modeExpression:
      "${{ github.event_name != 'workflow_call' && 'verify' || 'release' }}",
  }));

  assert(result.errors.length > 0);
  assertHasErrorContaining(result.errors, "workflow_call");
});

Deno.test("the release decision must not treat a missing input as false", () => {
  const result = validateFeatureHostDistributionWorkflow(dynamicWorkflow({
    modeExpression:
      "${{ inputs.release_context != false && 'release' || 'verify' }}",
  }));

  assert(result.errors.length > 0);
  assertHasErrorContaining(result.errors, "inputs.release_context != false");
});

Deno.test("openssl and libnss3-tools installs follow the same non-release guard", () => {
  const result = validateFeatureHostDistributionWorkflow(dynamicWorkflow({
    dependencyIf: "matrix.runner == 'ubuntu-24.04'",
  }));

  assert(result.errors.length > 0);
  assertHasErrorContaining(result.errors, "dependencies");
});

Deno.test("openssl and libnss3-tools are required for normal FeatureHost verification", () => {
  const result = validateFeatureHostDistributionWorkflow(dynamicWorkflow({
    dependencyRun: null,
  }));

  assert(result.errors.length > 0);
  assertHasErrorContaining(result.errors, "openssl");
});

Deno.test("the native matrix planner receives the explicit release context", () => {
  const result = validateFeatureHostDistributionWorkflow(dynamicWorkflow({
    matrixEnv: "          RELEASE_CONTEXT: ${{ inputs.release_context }}",
  }));

  assert(result.errors.length > 0);
  assertHasErrorContaining(result.errors, "RELEASE_CONTEXT");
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
