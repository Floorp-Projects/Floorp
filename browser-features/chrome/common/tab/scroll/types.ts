// SPDX-License-Identifier: MPL-2.0

export const WHEEL_DELTA_PIXEL = 0;
export const WHEEL_DELTA_LINE = 1;
export const WHEEL_DELTA_PAGE = 2;
export const WHEEL_DELTA_PER_TICK = 120;
export const TAB_SCROLL_PIXEL_THRESHOLD = 100;
export const TAB_SCROLL_TICK_THRESHOLD = 1;
export const TAB_SCROLL_CONTINUOUS_COOLDOWN_MS = 200;
export const TAB_SCROLL_STREAM_GAP_MS = 400;

export type TabScrollWheelDirection = -1 | 1;
export type TabScrollWheelDecisionReason =
  | "zero-delta"
  | "discrete-mode"
  | "discrete-pixel"
  | "continuous-accumulating"
  | "continuous-cooldown"
  | "continuous-trigger";

export interface TabScrollWheelInput {
  deltaMode: number;
  deltaX: number;
  deltaY: number;
  wheelDeltaX: number;
  wheelDeltaY: number;
  timestamp: number;
  isTrusted: boolean;
  os: string;
}

export interface TabScrollWheelState {
  lastTimestamp: number | null;
  lastDeltaMode: number | null;
  accumulatedDelta: number;
  lastContinuousSwitchTimestamp: number | null;
}

export interface TabScrollWheelDecision {
  shouldSwitch: boolean;
  direction: TabScrollWheelDirection | null;
  reason: TabScrollWheelDecisionReason;
  state: TabScrollWheelState;
}
