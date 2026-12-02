// SPDX-License-Identifier: MPL-2.0

import { createWindowPlacementRegistry } from "./WindowPlacementRegistry.ts";
export { FINDBAR_PLACEMENT_DEFINITION } from "../../../packages/findbar-placement/catalog.ts";

export type FindbarPlacement = "top" | "browser-default";
export type FindbarPlacementListener = (value: FindbarPlacement | null) => void;

export const {
  experimentEnabled: findbarPlacementExperimentEnabled,
  usesHosted: usesHostedFindbarPlacement,
  isPlacement: isFindbarPlacement,
  publish: publishFindbarPlacement,
  observe: observeFindbarPlacement,
} = createWindowPlacementRegistry<FindbarPlacement>(
  Symbol.for("floorp.featureHost.findbarPlacement"),
  "nora.dev.findbar_placement_feature",
  "findbar",
  ["top", "browser-default"],
);
