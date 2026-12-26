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
const FEATURE_HOST_ENV = "FEATURE_HOST_DISTRIBUTION";
const VERIFY_GUARD = `env.${FEATURE_HOST_ENV} == 'verify'`;
const RUNNER_GUARD = `matrix.runner == 'ubuntu-24.04' && ${VERIFY_GUARD}`;
const STATIC_BROWSER_GUARD =
  `matrix.platform == 'linux' && matrix.browser_suite == true && ${VERIFY_GUARD}`;
const MODE_EXPRESSION =
  "${{ inputs.release_context == true && 'release' || 'verify' }}";
const MATRIX_CONTEXT_EXPRESSION =
  "${{ inputs.release_context == true && 'true' || 'false' }}";
const ACCEPTANCE_COMMAND =
  /^deno\s+run\s+-A\s+tools\/src\/feature_distribution_acceptance\.ts(?:\s|$)/;
const PRODUCTION_BUILD_COMMAND =
  /^(?:\(cd\s+bridge\/loader-modules\s+&&\s+)?deno\s+task\s+build\s+--env\.MODE=production(?:\s|$)/;
const PRODUCTION_MODULES_FLAG = /(?:^|\s)--production-modules(?:\s|$)/;
const APT_INSTALL = /\bapt-get\s+install\b/;
const OPENSSL_PACKAGE = /(?:^|\s)openssl(?:\s|$)/;
const LIBNSS3_PACKAGE = /(?:^|\s)libnss3-tools(?:\s|$)/;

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

function normalizedExpression(expression: unknown): string {
  return typeof expression === "string" ? expression.replace(/\s+/g, "") : "";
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

function validateReleaseContextInput(on: unknown, errors: string[]): void {
  if (!isRecord(on) || !isRecord(on.workflow_call)) {
    errors.push("workflow_call trigger is missing release_context input");
    return;
  }
  const inputs = on.workflow_call.inputs;
  const releaseContext = isRecord(inputs) ? inputs.release_context : undefined;
  if (
    !isRecord(releaseContext) || releaseContext.type !== "boolean" ||
    releaseContext.default !== false || releaseContext.required === true
  ) {
    errors.push(
      "workflow_call must define release_context as a boolean input defaulting to false",
    );
  }

  const dispatch = on.workflow_dispatch;
  if (
    isRecord(dispatch) && isRecord(dispatch.inputs) &&
    "release_context" in dispatch.inputs
  ) {
    errors.push(
      "workflow_dispatch must not expose release_context or another release skip choice",
    );
  }
}

function validateReleaseDecisionSource(source: string, errors: string[]): void {
  const compact = source.replace(/\s+/g, "");
  if (
    /github\.event_name(?:!==|!=|===|==)["']workflow_call["']/.test(compact)
  ) {
    errors.push(
      "release separation must not use the caller-inherited github.event_name workflow_call comparison",
    );
  }
  if (
    compact.includes("inputs.release_context!=false") ||
    compact.includes("inputs.release_context!==false") ||
    /!\(?inputs\.release_context/.test(compact)
  ) {
    errors.push(
      "release separation must use positive inputs.release_context == true, not inputs.release_context != false or negation",
    );
  }
}

function validateMatrixPlannerContext(
  jobs: unknown,
  errors: string[],
): void {
  const smoke = isRecord(jobs) ? jobs.smoke : undefined;
  const steps = isRecord(smoke) && Array.isArray(smoke.steps)
    ? smoke.steps.filter(isRecord)
    : [];
  const plannerSteps = steps.filter((step) =>
    typeof step.run === "string" &&
    step.run.includes(".github/scripts/native_ci.py")
  );
  if (plannerSteps.length !== 1) {
    errors.push(
      `expected exactly one native_ci planner step in smoke, found ${plannerSteps.length}`,
    );
    return;
  }
  const env = plannerSteps[0].env;
  if (
    !isRecord(env) ||
    normalizedExpression(env.RELEASE_CONTEXT) !==
      normalizedExpression(MATRIX_CONTEXT_EXPRESSION)
  ) {
    errors.push(
      "native_ci planner RELEASE_CONTEXT must be the positive inputs.release_context == true mapping",
    );
  }
}

function validateNativeModeExpression(
  nativeRuntime: Record<string, unknown>,
  errors: string[],
): void {
  const env = nativeRuntime.env;
  if (
    !isRecord(env) ||
    normalizedExpression(env[FEATURE_HOST_ENV]) !==
      normalizedExpression(MODE_EXPRESSION)
  ) {
    errors.push(
      `native-runtime must derive ${FEATURE_HOST_ENV} with positive inputs.release_context == true`,
    );
  }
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
  validateReleaseContextInput(workflow.on, errors);
  validateReleaseDecisionSource(source, errors);

  const jobs = workflow.jobs;
  validateMatrixPlannerContext(jobs, errors);
  const nativeRuntime = isRecord(jobs) ? jobs["native-runtime"] : undefined;
  if (!isRecord(nativeRuntime)) {
    errors.push("native-runtime job is missing or is not a mapping");
    return { ...emptyResult(errors), pushIncludesStarlight };
  }
  validateNativeModeExpression(nativeRuntime, errors);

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

  const acceptanceSteps = steps.flatMap((step, stepIndex) => {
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
    return [{ step, stepIndex, commands, productionBuildIndexes }];
  });

  const dependencyInstalls = steps.flatMap((step, stepIndex) => {
    if (typeof step.run !== "string") return [];
    return executableShellLines(step.run).flatMap((line, lineIndex) => {
      if (!APT_INSTALL.test(line)) return [];
      const openssl = OPENSSL_PACKAGE.test(line);
      const libnss3 = LIBNSS3_PACKAGE.test(line);
      return openssl || libnss3
        ? [{ step, stepIndex, lineIndex, openssl, libnss3 }]
        : [];
    });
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
    const [{ step, stepIndex, commands, productionBuildIndexes }] =
      acceptanceSteps;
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

    if (dependencyInstalls.length !== 1) {
      errors.push(
        `expected exactly one openssl/libnss3-tools FeatureHost distribution dependencies install in native-runtime, found ${dependencyInstalls.length}`,
      );
    } else {
      const [dependency] = dependencyInstalls;
      if (!dependency.openssl || !dependency.libnss3) {
        errors.push(
          "FeatureHost distribution dependencies install must include both openssl and libnss3-tools",
        );
      }
      if (typeof dependency.step.if !== "string") {
        errors.push(
          "FeatureHost distribution dependencies have no matrix condition",
        );
      } else if (
        typeof step.if === "string" &&
        normalizedCondition(dependency.step.if) !== normalizedCondition(step.if)
      ) {
        errors.push(
          "FeatureHost distribution dependencies must use the same non-release matrix condition as the acceptance step",
        );
      }
      if (dependency.stepIndex > stepIndex) {
        errors.push(
          "FeatureHost distribution dependencies must install before the acceptance step",
        );
      }
      if (
        "continue-on-error" in dependency.step &&
        dependency.step["continue-on-error"] !== false
      ) {
        errors.push(
          "FeatureHost distribution dependencies must not enable continue-on-error",
        );
      }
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
