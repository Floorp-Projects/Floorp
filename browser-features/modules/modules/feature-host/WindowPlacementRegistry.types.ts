// SPDX-License-Identifier: MPL-2.0

export type Listener<P extends string> = (value: P | null) => void;

export interface WindowPlacement<P extends string> {
  value: P | null;
  notifying: boolean;
  listeners: Set<Listener<P>>;
}

export interface PlacementState<P extends string> {
  readonly enabled: boolean;
  readonly windows: WeakMap<Window, WindowPlacement<P>>;
}
