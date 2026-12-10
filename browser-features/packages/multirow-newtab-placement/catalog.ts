// SPDX-License-Identifier: MPL-2.0

import type { FeatureDefinition } from "../../modules/modules/feature-host/FeatureHostTypes.ts";
import { MULTIROW_NEWTAB_FEATURE_ID } from "./identity.ts";
import v1 from "./v1.js.txt" with { type: "text" };
import v2 from "./v2.js.txt" with { type: "text" };

const compatibility = Object.freeze({
  hostSchema: 2,
  hostBuildId: "m0-schema-2",
  runtimeBuildIds: Object.freeze(["20261112140843"]),
  capabilities: Object.freeze([MULTIROW_NEWTAB_FEATURE_ID]),
});

export const MULTIROW_NEWTAB_DEFINITION = Object.freeze({
  featureId: MULTIROW_NEWTAB_FEATURE_ID,
  initialState: Object.freeze({ version: "v1", enabled: true }),
  fixtures: Object.freeze({
    v1: Object.freeze({
      version: "v1",
      source: v1,
      digest:
        "0ff43e71afac3f14bd9237296f34a79893470ab26c6cef48b609cf8eccee4273",
      compatibility,
    }),
    v2: Object.freeze({
      version: "v2",
      source: v2,
      digest:
        "e0999f5addaa6909f1808f563dc79e0113434ed5c0fa5728e2a94734b232d9a6",
      compatibility,
    }),
  }),
}) satisfies FeatureDefinition;
