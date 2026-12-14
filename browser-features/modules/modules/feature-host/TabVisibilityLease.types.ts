// SPDX-License-Identifier: MPL-2.0

export interface TabVisibilityOwner {
  readonly featureId: string;
  readonly epoch: string;
  readonly generation: number;
}

export interface TabVisibilityClaim {
  readonly current: boolean;
  acquire(): boolean;
  pause(): void;
  release(): void;
}
