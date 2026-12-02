// SPDX-License-Identifier: MPL-2.0

import { createWindowPlacementRegistry } from "./WindowPlacementRegistry.ts";
export { FORWARD_BUTTON_VISIBILITY_DEFINITION } from "../../../packages/forward-button-visibility/catalog.ts";

export type ForwardButtonVisibility = "user-setting" | "browser-default";
export type ForwardButtonVisibilityListener = (
  value: ForwardButtonVisibility | null,
) => void;

export const {
  experimentEnabled: forwardButtonVisibilityExperimentEnabled,
  usesHosted: usesHostedForwardButtonVisibility,
  isPlacement: isForwardButtonVisibility,
  publish: publishForwardButtonVisibility,
  observe: observeForwardButtonVisibility,
} = createWindowPlacementRegistry<ForwardButtonVisibility>(
  Symbol.for("floorp.featureHost.forwardButtonVisibility"),
  "nora.dev.forward_button_visibility_feature",
  "forward button",
  ["user-setting", "browser-default"],
  "visibility",
);
