// SPDX-License-Identifier: MPL-2.0

import { createWindowPlacementRegistry } from "./WindowPlacementRegistry.ts";
export { MULTIROW_NEWTAB_DEFINITION } from "../../../packages/multirow-newtab-placement/catalog.ts";

export type MultirowNewtabPlacement = "user-setting" | "strip-end";
export type MultirowNewtabPlacementListener = (
  value: MultirowNewtabPlacement | null,
) => void;

export const {
  experimentEnabled: multirowNewtabPlacementExperimentEnabled,
  usesHosted: usesHostedMultirowNewtabPlacement,
  isPlacement: isMultirowNewtabPlacement,
  publish: publishMultirowNewtabPlacement,
  observe: observeMultirowNewtabPlacement,
} = createWindowPlacementRegistry<MultirowNewtabPlacement>(
  Symbol.for("floorp.featureHost.multirowNewtabPlacement"),
  "nora.dev.multirow_newtab_feature",
  "multirow newtab",
  ["user-setting", "strip-end"],
);
