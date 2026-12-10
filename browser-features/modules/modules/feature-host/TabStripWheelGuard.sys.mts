// SPDX-License-Identifier: MPL-2.0

import { createWindowPlacementRegistry } from "./WindowPlacementRegistry.ts";
export { TAB_STRIP_WHEEL_GUARD_DEFINITION } from "../../../packages/tab-strip-wheel-guard/catalog.ts";

export type TabStripWheelGuardPolicy = "user-setting" | "axis-only";

export const {
  experimentEnabled: tabStripWheelGuardExperimentEnabled,
  usesHosted: usesHostedTabStripWheelGuard,
  isPlacement: isTabStripWheelGuardPolicy,
  publish: publishTabStripWheelGuard,
  observe: observeTabStripWheelGuard,
} = createWindowPlacementRegistry<TabStripWheelGuardPolicy>(
  Symbol.for("floorp.featureHost.tabStripWheelGuard"),
  "nora.dev.tab_strip_wheel_guard_feature",
  "tab strip wheel guard",
  ["user-setting", "axis-only"],
  "mode",
);
