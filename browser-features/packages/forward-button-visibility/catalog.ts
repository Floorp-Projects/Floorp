// SPDX-License-Identifier: MPL-2.0

import type { FeatureDefinition } from "../../modules/modules/feature-host/FeatureHostTypes.ts";
import { FORWARD_BUTTON_VISIBILITY_FEATURE_ID } from "./identity.ts";
import v1 from "./v1.js.txt" with { type: "text" };
import v2 from "./v2.js.txt" with { type: "text" };

const compatibility = Object.freeze({
  hostSchema: 2,
  hostBuildId: "m0-schema-2",
  runtimeBuildIds: Object.freeze(["20261112140843"]),
  capabilities: Object.freeze([FORWARD_BUTTON_VISIBILITY_FEATURE_ID]),
});

export const FORWARD_BUTTON_VISIBILITY_DEFINITION = Object.freeze({
  featureId: FORWARD_BUTTON_VISIBILITY_FEATURE_ID,
  initialState: Object.freeze({ version: "v1", enabled: true }),
  fixtures: Object.freeze({
    v1: Object.freeze({
      version: "v1",
      source: v1,
      digest:
        "a4bbfdd0858b3287058e0a21113620d446b8360bf069c174b15e1d62917c291c",
      compatibility,
    }),
    v2: Object.freeze({
      version: "v2",
      source: v2,
      digest:
        "dff452973ecb96087b9d9ddf701bcf6a40e220714ee93cbae75ea23bc2eac625",
      compatibility,
    }),
  }),
}) satisfies FeatureDefinition;
