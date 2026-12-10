// SPDX-License-Identifier: MPL-2.0

import type { FeatureDefinition } from "../../modules/modules/feature-host/FeatureHostTypes.ts";
import { BACK_BUTTON_VISIBILITY_FEATURE_ID } from "./identity.ts";
import v1 from "./v1.js.txt" with { type: "text" };
import v2 from "./v2.js.txt" with { type: "text" };

const compatibility = Object.freeze({
  hostSchema: 2,
  hostBuildId: "m0-schema-2",
  runtimeBuildIds: Object.freeze(["20261112140843"]),
  capabilities: Object.freeze([BACK_BUTTON_VISIBILITY_FEATURE_ID]),
});

export const BACK_BUTTON_VISIBILITY_DEFINITION = Object.freeze({
  featureId: BACK_BUTTON_VISIBILITY_FEATURE_ID,
  initialState: Object.freeze({ version: "v1", enabled: true }),
  fixtures: Object.freeze({
    v1: Object.freeze({
      version: "v1",
      source: v1,
      digest:
        "7d3e7042898888a070808b7f17e609150e301afb7451dbc8830c8b47baa02846",
      compatibility,
    }),
    v2: Object.freeze({
      version: "v2",
      source: v2,
      digest:
        "528e8ab42e8e1ebbe05d8f42a908d32b9176c137408e9a4f19d10b6daf7df08f",
      compatibility,
    }),
  }),
}) satisfies FeatureDefinition;
