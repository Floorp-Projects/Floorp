// SPDX-License-Identifier: MPL-2.0

import type { FeaturePackagePolicy } from "./package/types.ts";

export function featurePackagePolicyFingerprint(
  policy: FeaturePackagePolicy,
): string {
  return JSON.stringify({
    featureId: policy.featureId,
    hostSchema: policy.hostSchema,
    hostBuildId: policy.hostBuildId,
    runtimeBuildId: policy.runtimeBuildId,
    allowedCapabilities: [...policy.allowedCapabilities].sort(),
    minimumReleaseSequence: policy.minimumReleaseSequence,
    trustedKeys: [...policy.trustedKeys].sort((left, right) =>
      left.keyId.localeCompare(right.keyId)
    ),
  });
}
