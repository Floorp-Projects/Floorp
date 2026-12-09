// SPDX-License-Identifier: MPL-2.0

import type { FeaturePackagePolicy } from "../../browser-features/modules/modules/feature-host/package/types.ts";

export type Binding = Pick<
  FeaturePackagePolicy,
  "hostSchema" | "hostBuildId" | "runtimeBuildId"
>;

export type Candidate = {
  featureId: string;
  version: string;
  sourceSha256: string;
  packageSha256: string;
};
