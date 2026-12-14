// SPDX-License-Identifier: MPL-2.0

// Chrome must apply and remove the effect before returning. A Promise
// cannot prove that a later generation can safely use the same document.
export type Listener<P extends string> = (value: P | null) => void;

export interface WindowPlacement<P extends string> {
  readonly document: Document;
  value: P | null;
  current?: () => boolean;
  muted: boolean;
  notifying: boolean;
  asyncNotification: boolean;
  listeners: Set<Listener<P>>;
}

export interface PlacementState<P extends string> {
  readonly enabled: boolean;
  readonly windows: WeakMap<Window, WindowPlacement<P>>;
  readonly unconfirmed: WeakSet<Document>;
}

// The original publication owns the slot even while its effect is hidden.
export interface WindowPolicyLease {
  (closedDocument?: Document): void;
  include(enabled: boolean): void;
}
