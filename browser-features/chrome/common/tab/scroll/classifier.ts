// SPDX-License-Identifier: MPL-2.0

import {
  TAB_SCROLL_CONTINUOUS_COOLDOWN_MS,
  TAB_SCROLL_PIXEL_THRESHOLD,
  TAB_SCROLL_STREAM_GAP_MS,
  TAB_SCROLL_TICK_THRESHOLD,
  type TabScrollWheelDecision,
  type TabScrollWheelDirection,
  type TabScrollWheelInput,
  type TabScrollWheelState,
  WHEEL_DELTA_LINE,
  WHEEL_DELTA_PAGE,
  WHEEL_DELTA_PER_TICK,
  WHEEL_DELTA_PIXEL,
} from "./types.ts";

export function emptyTabScrollWheelState(): TabScrollWheelState {
  return {
    lastTimestamp: null,
    lastDeltaMode: null,
    accumulatedDelta: 0,
    lastContinuousSwitchTimestamp: null,
  };
}

function copyState(state: TabScrollWheelState): TabScrollWheelState {
  return { ...state };
}

function resetStream(state: TabScrollWheelState): TabScrollWheelState {
  return {
    lastTimestamp: null,
    lastDeltaMode: null,
    accumulatedDelta: 0,
    lastContinuousSwitchTimestamp: state.lastContinuousSwitchTimestamp,
  };
}

function continuingStream(
  state: TabScrollWheelState,
  input: TabScrollWheelInput,
): TabScrollWheelState {
  if (
    state.lastTimestamp === null ||
    state.lastDeltaMode !== input.deltaMode ||
    input.timestamp < state.lastTimestamp ||
    input.timestamp - state.lastTimestamp > TAB_SCROLL_STREAM_GAP_MS
  ) {
    return resetStream(state);
  }
  return copyState(state);
}

function normalizedDelta(
  input: TabScrollWheelInput,
  direction: TabScrollWheelDirection,
): number {
  // Legacy wheelDelta can preserve native wheel ticks even when line deltas
  // are scaled. It is zero when the platform or event has no tick information.
  if (input.deltaMode === WHEEL_DELTA_LINE) {
    const legacyWheelDelta = input.wheelDeltaY || input.wheelDeltaX;
    if (legacyWheelDelta !== 0) {
      return direction * Math.abs(legacyWheelDelta) / WHEEL_DELTA_PER_TICK;
    }
  }
  return input.deltaY || input.deltaX;
}

function continuousThreshold(input: TabScrollWheelInput): number {
  return input.deltaMode === WHEEL_DELTA_LINE
    ? TAB_SCROLL_TICK_THRESHOLD
    : TAB_SCROLL_PIXEL_THRESHOLD;
}

function discreteDecision(
  input: TabScrollWheelInput,
  state: TabScrollWheelState,
  direction: TabScrollWheelDirection,
  reason: "discrete-mode" | "discrete-pixel",
): TabScrollWheelDecision {
  return {
    shouldSwitch: true,
    direction,
    reason,
    state: {
      lastTimestamp: input.timestamp,
      lastDeltaMode: input.deltaMode,
      accumulatedDelta: 0,
      lastContinuousSwitchTimestamp: state.lastContinuousSwitchTimestamp,
    },
  };
}

export function classifyTabScrollWheel(
  input: TabScrollWheelInput,
  previousState: TabScrollWheelState,
): TabScrollWheelDecision {
  const delta = input.deltaY || input.deltaX;
  if (delta === 0) {
    return {
      shouldSwitch: false,
      direction: null,
      reason: "zero-delta",
      state: copyState(previousState),
    };
  }

  const direction: TabScrollWheelDirection = delta > 0 ? 1 : -1;
  if (input.deltaMode === WHEEL_DELTA_PAGE) {
    return discreteDecision(input, previousState, direction, "discrete-mode");
  }

  const normalized = normalizedDelta(input, direction);
  const threshold = continuousThreshold(input);
  if (Math.abs(normalized) >= threshold) {
    return discreteDecision(
      input,
      previousState,
      direction,
      input.deltaMode === WHEEL_DELTA_PIXEL
        ? "discrete-pixel"
        : "discrete-mode",
    );
  }

  const state = continuingStream(previousState, input);
  const cooldownElapsed = state.lastContinuousSwitchTimestamp === null ||
    input.timestamp - state.lastContinuousSwitchTimestamp >=
      TAB_SCROLL_CONTINUOUS_COOLDOWN_MS;

  if (!cooldownElapsed) {
    return {
      shouldSwitch: false,
      direction,
      reason: "continuous-cooldown",
      state: {
        lastTimestamp: input.timestamp,
        lastDeltaMode: input.deltaMode,
        accumulatedDelta: 0,
        lastContinuousSwitchTimestamp: state.lastContinuousSwitchTimestamp,
      },
    };
  }

  if (
    state.accumulatedDelta !== 0 &&
    Math.sign(state.accumulatedDelta) !== direction
  ) {
    state.accumulatedDelta = 0;
  }
  state.accumulatedDelta += normalized;
  state.lastTimestamp = input.timestamp;
  state.lastDeltaMode = input.deltaMode;

  if (Math.abs(state.accumulatedDelta) >= threshold) {
    return {
      shouldSwitch: true,
      direction,
      reason: "continuous-trigger",
      state: {
        lastTimestamp: input.timestamp,
        lastDeltaMode: input.deltaMode,
        accumulatedDelta: 0,
        lastContinuousSwitchTimestamp: input.timestamp,
      },
    };
  }

  return {
    shouldSwitch: false,
    direction,
    reason: "continuous-accumulating",
    state,
  };
}
