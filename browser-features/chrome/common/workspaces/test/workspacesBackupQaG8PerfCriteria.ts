// SPDX-License-Identifier: MPL-2.0

export const U02_MAX_GAP_TARGET_MS = 1000;
export const U02_MAX_GAP_FAILURE_MS = 2000;

export type U02MaxGapStatus = "pass" | "warning" | "failure";

export interface U02MaxGapMeasurement {
  maxGapMs: number;
  tickCount: number;
  invalidGapCount: number;
}

export interface U02MaxGapAssessment {
  status: U02MaxGapStatus;
  message: string;
}

/**
 * Applies the temporary U-02 gate to the unrounded measurement.
 *
 * The product target remains below one second. The warning band only keeps CI
 * moving while Review tracks the measurement; it is not a relaxed target.
 */
export function assessU02MaxGap(
  measurement: U02MaxGapMeasurement,
): U02MaxGapAssessment {
  const { maxGapMs, tickCount, invalidGapCount } = measurement;
  if (!Number.isSafeInteger(tickCount) || tickCount < 1) {
    return {
      status: "failure",
      message: `U-02 max event-loop gap measurement is invalid (tick count ` +
        `${tickCount}); the measurement cannot pass`,
    };
  }
  if (!Number.isSafeInteger(invalidGapCount) || invalidGapCount < 0) {
    return {
      status: "failure",
      message:
        `U-02 max event-loop gap measurement is invalid (invalid gap count ` +
        `${invalidGapCount}); the measurement cannot pass`,
    };
  }
  if (invalidGapCount > 0) {
    return {
      status: "failure",
      message:
        `U-02 max event-loop gap measurement observed ${invalidGapCount} ` +
        "invalid gap(s); the measurement cannot pass",
    };
  }
  if (!Number.isFinite(maxGapMs) || maxGapMs < 0) {
    return {
      status: "failure",
      message:
        `U-02 max event-loop gap measurement is invalid (${maxGapMs} ms); ` +
        "the measurement cannot pass",
    };
  }
  if (maxGapMs < U02_MAX_GAP_TARGET_MS) {
    return {
      status: "pass",
      message:
        `U-02 max event-loop gap meets the ${U02_MAX_GAP_TARGET_MS} ms ` +
        `target (${maxGapMs} ms before rounding)`,
    };
  }
  if (maxGapMs < U02_MAX_GAP_FAILURE_MS) {
    return {
      status: "warning",
      message:
        `U-02 max event-loop gap measured ${maxGapMs} ms before rounding; ` +
        `target is under ${U02_MAX_GAP_TARGET_MS} ms and the failure ` +
        `threshold is ${U02_MAX_GAP_FAILURE_MS} ms`,
    };
  }
  return {
    status: "failure",
    message:
      `U-02 max event-loop gap measured ${maxGapMs} ms before rounding; ` +
      `failure threshold is ${U02_MAX_GAP_FAILURE_MS} ms`,
  };
}
