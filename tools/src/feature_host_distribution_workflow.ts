// SPDX-License-Identifier: MPL-2.0

// deno-lint-ignore no-import-prefix
import YAML from "npm:yaml@1.10.3";

type MatrixRow = Record<string, unknown>;
type MatrixShape =
  | { readonly kind: "static"; readonly rows: readonly MatrixRow[] }
  | { readonly kind: "dynamic" };

export interface FeatureHostDistributionWorkflowValidation {
  readonly errors: readonly string[];
  readonly pushIncludesStarlight: boolean;
  readonly matrixKind: "static" | "dynamic" | "unknown";
  readonly selectedLinuxX86_64Runners: readonly string[];
  readonly developmentAcceptanceCount: number;
  readonly productionAcceptanceCount: number;
  readonly productionBuildBeforeProductionAcceptance: boolean;
}

const TARGET_RUNNER = "ubuntu-24.04";
const RUNNER_GUARD = "matrix.runner == 'ubuntu-24.04'";
const STATIC_BROWSER_GUARD =
  "matrix.platform == 'linux' && matrix.browser_suite == true";
const ACCEPTANCE_COMMAND =
  /^deno\s+run\s+-A\s+tools\/src\/feature_distribution_acceptance\.ts(?:\s|$)/;
const PRODUCTION_BUILD_COMMAND =
  /^(?:\(cd\s+bridge\/loader-modules\s+&&\s+)?deno\s+task\s+build\s+--env\.MODE=production(?:\s|$)/;
const PRODUCTION_MODULES_FLAG = /(?:^|\s)--production-modules(?:\s|$)/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function includesStarlightPush(on: unknown): boolean {
  if (on === "push") return true;
  if (Array.isArray(on)) return on.includes("push");
  if (!isRecord(on) || !("push" in on)) return false;
  const push = on.push;
  if (push === null) return true;
  if (!isRecord(push)) return false;
  const ignored = push["branches-ignore"];
  if (Array.isArray(ignored) && ignored.includes("starlight")) return false;
  const branches = push.branches;
  return !Array.isArray(branches) || branches.includes("starlight");
}

function matrixShape(matrix: unknown): MatrixShape | null {
  if (!isRecord(matrix)) return null;
  const keys = Object.keys(matrix);
  if (
    keys.length === 1 && keys[0] === "include" && Array.isArray(matrix.include)
  ) {
    return matrix.include.every(isRecord)
      ? { kind: "static", rows: matrix.include as readonly MatrixRow[] }
      : null;
  }
  if (
    keys.length === 1 && keys[0] === "runner" &&
    typeof matrix.runner === "string" && matrix.runner.includes("${{")
  ) {
    return { kind: "dynamic" };
  }
  return null;
}

function normalizedCondition(expression: string): string {
  let text = expression.trim();
  if (text.startsWith("${{") && text.endsWith("}}")) {
    text = text.slice(3, -2).trim();
  }
  return text.replace(/\s+/g, "");
}

function executableShellLines(script: string): readonly string[] {
  return script.split(/\r?\n/).map((line) => line.trim()).filter((line) =>
    line !== "" && !line.startsWith("#")
  );
}

function isTargetBrowserRow(row: MatrixRow): boolean {
  return row.platform === "linux" && row.architecture === "x86_64" &&
    row.browser_suite === true;
}

function selectedStaticRunners(
  shape: Extract<MatrixShape, { readonly kind: "static" }>,
  condition: string,
  errors: string[],
): readonly string[] {
  if (condition !== normalizedCondition(STATIC_BROWSER_GUARD)) {
    errors.push(
      `static native-runtime matrix guard must be ${STATIC_BROWSER_GUARD}`,
    );
    return [];
  }

  const selectedRows = shape.rows.filter((row) =>
    row.platform === "linux" && row.browser_suite === true
  );
  const targetRows = shape.rows.filter(isTargetBrowserRow);
  if (
    targetRows.length !== 1 || targetRows[0].runner !== TARGET_RUNNER
  ) {
    errors.push(
      `static native-runtime matrix must contain exactly one Linux x86_64 browser_suite row pinned to ${TARGET_RUNNER}`,
    );
    return [];
  }
  if (selectedRows.length !== 1 || selectedRows[0] !== targetRows[0]) {
    errors.push(
      `FeatureHost distribution guard must select exactly the Linux x86_64 ${TARGET_RUNNER} matrix row`,
    );
    return [];
  }
  return [TARGET_RUNNER];
}

function selectedRunners(
  shape: MatrixShape,
  stepCondition: string,
  errors: string[],
): readonly string[] {
  const condition = normalizedCondition(stepCondition);
  if (shape.kind === "dynamic") {
    if (condition !== normalizedCondition(RUNNER_GUARD)) {
      errors.push(
        `dynamic native-runtime matrix guard must be exactly ${RUNNER_GUARD}`,
      );
      return [];
    }
    return [TARGET_RUNNER];
  }
  return selectedStaticRunners(shape, condition, errors);
}

function emptyResult(errors: readonly string[] = []) {
  return {
    errors,
    pushIncludesStarlight: false,
    matrixKind: "unknown" as const,
    selectedLinuxX86_64Runners: [],
    developmentAcceptanceCount: 0,
    productionAcceptanceCount: 0,
    productionBuildBeforeProductionAcceptance: false,
  };
}

export function validateFeatureHostDistributionWorkflow(
  source: string,
): FeatureHostDistributionWorkflowValidation {
  let workflow: unknown;
  try {
    workflow = YAML.parse(source) as unknown;
  } catch (error) {
    return emptyResult([
      `workflow YAML does not parse: ${
        error instanceof Error ? error.message : String(error)
      }`,
    ]);
  }
  if (!isRecord(workflow)) {
    return emptyResult(["workflow root is not a mapping"]);
  }

  const errors: string[] = [];
  const pushIncludesStarlight = includesStarlightPush(workflow.on);
  if (!pushIncludesStarlight) {
    errors.push("push trigger does not include the starlight branch");
  }

  const jobs = workflow.jobs;
  const nativeRuntime = isRecord(jobs) ? jobs["native-runtime"] : undefined;
  if (!isRecord(nativeRuntime)) {
    errors.push("native-runtime job is missing or is not a mapping");
    return { ...emptyResult(errors), pushIncludesStarlight };
  }

  const strategy = nativeRuntime.strategy;
  const shape = matrixShape(isRecord(strategy) ? strategy.matrix : undefined);
  if (shape === null) {
    errors.push(
      "native-runtime matrix must be either a static include matrix or a dynamic runner-only matrix",
    );
  }

  const steps = Array.isArray(nativeRuntime.steps)
    ? nativeRuntime.steps.filter(isRecord)
    : [];
  if (steps.length === 0) errors.push("native-runtime steps are missing");

  if (
    "continue-on-error" in nativeRuntime &&
    nativeRuntime["continue-on-error"] !== false
  ) {
    errors.push("native-runtime must not enable continue-on-error");
  }

  const acceptanceSteps = steps.flatMap((step) => {
    if (typeof step.run !== "string") return [];
    const lines = executableShellLines(step.run);
    const commands = lines.flatMap((line, index) =>
      ACCEPTANCE_COMMAND.test(line)
        ? [{ index, production: PRODUCTION_MODULES_FLAG.test(line) }]
        : []
    );
    if (commands.length === 0) return [];
    const productionBuildIndexes = lines.flatMap((line, index) =>
      PRODUCTION_BUILD_COMMAND.test(line) ? [index] : []
    );
    return [{ step, commands, productionBuildIndexes }];
  });

  let selectedLinuxX86_64Runners: readonly string[] = [];
  let developmentAcceptanceCount = 0;
  let productionAcceptanceCount = 0;
  let productionBuildBeforeProductionAcceptance = false;

  if (acceptanceSteps.length !== 1) {
    errors.push(
      `expected exactly one FeatureHost distribution acceptance step in native-runtime, found ${acceptanceSteps.length}`,
    );
  } else {
    const [{ step, commands, productionBuildIndexes }] = acceptanceSteps;
    const development = commands.filter((command) => !command.production);
    const production = commands.filter((command) => command.production);
    developmentAcceptanceCount = development.length;
    productionAcceptanceCount = production.length;

    if (development.length !== 1) {
      errors.push(
        `FeatureHost distribution guard has ${development.length} development acceptance invocations, expected 1`,
      );
    }
    if (production.length !== 1) {
      errors.push(
        `FeatureHost distribution guard has ${production.length} production acceptance invocations, expected 1`,
      );
    }
    if (productionBuildIndexes.length !== 1) {
      errors.push(
        `FeatureHost distribution guard has ${productionBuildIndexes.length} production build invocations, expected 1`,
      );
    }
    productionBuildBeforeProductionAcceptance = development.length === 1 &&
      production.length === 1 && productionBuildIndexes.length === 1 &&
      development[0].index < productionBuildIndexes[0] &&
      productionBuildIndexes[0] < production[0].index;
    if (!productionBuildBeforeProductionAcceptance) {
      errors.push(
        "FeatureHost distribution guard does not build production modules between the development and production acceptance runs",
      );
    }

    if (
      "continue-on-error" in step && step["continue-on-error"] !== false
    ) {
      errors.push(
        "FeatureHost distribution guard must not enable continue-on-error",
      );
    }

    if (typeof step.if !== "string") {
      errors.push("FeatureHost distribution guard has no matrix condition");
    } else if (shape !== null) {
      selectedLinuxX86_64Runners = selectedRunners(shape, step.if, errors);
    }
  }

  return {
    errors,
    pushIncludesStarlight,
    matrixKind: shape?.kind ?? "unknown",
    selectedLinuxX86_64Runners,
    developmentAcceptanceCount,
    productionAcceptanceCount,
    productionBuildBeforeProductionAcceptance,
  };
}
