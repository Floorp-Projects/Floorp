// SPDX-License-Identifier: MPL-2.0

import type { FeatureDefinition } from "../../modules/modules/feature-host/FeatureHostTypes.ts";
import { TAB_STRIP_WHEEL_GUARD_FEATURE_ID } from "./identity.ts";
import v1 from "./v1.js.txt" with { type: "text" };
import v2 from "./v2.js.txt" with { type: "text" };

const compatibility = Object.freeze({
  hostSchema: 2,
  hostBuildId: "m0-schema-2",
  runtimeBuildIds: Object.freeze(["20261112140843"]),
  capabilities: Object.freeze([TAB_STRIP_WHEEL_GUARD_FEATURE_ID]),
});

export const TAB_STRIP_WHEEL_GUARD_DEFINITION = Object.freeze({
  featureId: TAB_STRIP_WHEEL_GUARD_FEATURE_ID,
  initialState: Object.freeze({ version: "v1", enabled: true }),
  fixtures: Object.freeze({
    v1: Object.freeze({
      version: "v1",
      source: v1,
      digest:
        "382e23f29679fccfddea23e8e502fc4731ca69d7c2ed520c5254fcdd60466c52",
      compatibility,
    }),
    v2: Object.freeze({
      version: "v2",
      source: v2,
      digest:
        "fe94052ca08a070b70e9a40c8c5cdd9db491e0c8c17f4be83d15bb44497c4d91",
      compatibility,
    }),
  }),
}) satisfies FeatureDefinition;
