// SPDX-License-Identifier: MPL-2.0

import {
  TAB_SCROLL_CONTINUOUS_COOLDOWN_MS,
  TAB_SCROLL_PIXEL_THRESHOLD,
  TAB_SCROLL_STREAM_GAP_MS,
  type TabScrollWheelDecision,
  type TabScrollWheelDirection,
  type TabScrollWheelInput,
  type TabScrollWheelState,
  WHEEL_DELTA_PIXEL,
} from "./types.ts";

export function emptyTabScrollWheelState(): TabScrollWheelState {
  return {
    lastTimestamp: null,
    accumulatedDelta: 0,
    lastContinuousSwitchTimestamp: null,
  };
}

function copyState(state: TabScrollWheelState): TabScrollWheelState {
  return { ...state };
}

function continuingStream(
  state: TabScrollWheelState,
  timestamp: number,
): TabScrollWheelState {
  if (
    state.lastTimestamp === null ||
    timestamp < state.lastTimestamp ||
    timestamp - state.lastTimestamp > TAB_SCROLL_STREAM_GAP_MS
  ) {
    return {
      lastTimestamp: null,
      accumulatedDelta: 0,
      lastContinuousSwitchTimestamp: state.lastContinuousSwitchTimestamp,
    };
  }
  return copyState(state);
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
  if (input.deltaMode !== WHEEL_DELTA_PIXEL) {
    return discreteDecision(input, previousState, direction, "discrete-mode");
  }
  if (Math.abs(delta) >= TAB_SCROLL_PIXEL_THRESHOLD) {
    return discreteDecision(input, previousState, direction, "discrete-pixel");
  }

  const state = continuingStream(previousState, input.timestamp);
  if (
    state.accumulatedDelta !== 0 &&
    Math.sign(state.accumulatedDelta) !== direction
  ) {
    state.accumulatedDelta = 0;
  }
  state.accumulatedDelta += delta;
  state.lastTimestamp = input.timestamp;

  const cooldownElapsed = state.lastContinuousSwitchTimestamp === null ||
    input.timestamp - state.lastContinuousSwitchTimestamp >=
      TAB_SCROLL_CONTINUOUS_COOLDOWN_MS;
  if (
    Math.abs(state.accumulatedDelta) >= TAB_SCROLL_PIXEL_THRESHOLD &&
    cooldownElapsed
  ) {
    return {
      shouldSwitch: true,
      direction,
      reason: "continuous-trigger",
      state: {
        lastTimestamp: input.timestamp,
        accumulatedDelta: 0,
        lastContinuousSwitchTimestamp: input.timestamp,
      },
    };
  }

  return {
    shouldSwitch: false,
    direction,
    reason: cooldownElapsed ? "continuous-accumulating" : "continuous-cooldown",
    state,
  };
}
