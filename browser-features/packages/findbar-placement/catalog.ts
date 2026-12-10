// SPDX-License-Identifier: MPL-2.0

import type { FeatureDefinition } from "../../modules/modules/feature-host/FeatureHostTypes.ts";
import { FINDBAR_PLACEMENT_FEATURE_ID } from "./identity.ts";
import v1 from "./v1.js.txt" with { type: "text" };
import v2 from "./v2.js.txt" with { type: "text" };

const compatibility = Object.freeze({
  hostSchema: 2,
  hostBuildId: "m0-schema-2",
  runtimeBuildIds: Object.freeze(["20261112140843"]),
  capabilities: Object.freeze(["findbar-placement"]),
});

export const FINDBAR_PLACEMENT_DEFINITION = Object.freeze({
  featureId: FINDBAR_PLACEMENT_FEATURE_ID,
  initialState: Object.freeze({ version: "v1", enabled: true }),
  fixtures: Object.freeze({
    v1: Object.freeze({
      version: "v1",
      source: v1,
      digest:
        "f542ff80d495453f68309af8bff77508737468dbb982ab91e5d300d3f99de655",
      compatibility,
    }),
    v2: Object.freeze({
      version: "v2",
      source: v2,
      digest:
        "efa96313de416dc4432affc6c535b67e7d1f14cdf847303500d1e02ae3f9a526",
      compatibility,
    }),
  }),
}) satisfies FeatureDefinition;
