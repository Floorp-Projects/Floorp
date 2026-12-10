// SPDX-License-Identifier: MPL-2.0

import { createWindowPlacementRegistry } from "./WindowPlacementRegistry.ts";
export { BACK_BUTTON_VISIBILITY_DEFINITION } from "../../../packages/back-button-visibility/catalog.ts";

export type BackButtonVisibility = "user-setting" | "browser-default";

export const {
  experimentEnabled: backButtonVisibilityExperimentEnabled,
  usesHosted: usesHostedBackButtonVisibility,
  isPlacement: isBackButtonVisibility,
  publish: publishBackButtonVisibility,
  observe: observeBackButtonVisibility,
} = createWindowPlacementRegistry<BackButtonVisibility>(
  Symbol.for("floorp.featureHost.backButtonVisibility"),
  "nora.dev.back_button_visibility_feature",
  "back button",
  ["user-setting", "browser-default"],
  "visibility",
);
