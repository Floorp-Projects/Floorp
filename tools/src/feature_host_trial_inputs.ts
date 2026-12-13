// SPDX-License-Identifier: MPL-2.0

import { verifySignedFeaturePackage } from "../../browser-features/modules/modules/feature-host/package/FeaturePackageVerifier.ts";
import type { FeaturePackagePolicy } from "../../browser-features/modules/modules/feature-host/package/types.ts";
import { FINDBAR_PLACEMENT_DEFINITION as findbar } from "../../browser-features/packages/findbar-placement/catalog.ts";
import { HUB_PANEL_MENU_DEFINITION as menu } from "../../browser-features/packages/hub-panel-menu/catalog.ts";
import { TAB_STRIP_WHEEL_GUARD_DEFINITION as wheel } from "../../browser-features/packages/tab-strip-wheel-guard/catalog.ts";

const pairs = new Map<string, readonly { version: string; digest: string }[]>([
  [findbar.featureId, [findbar.fixtures.v1, findbar.fixtures.v2]],
  [menu.featureId, [
    menu.fixtures["hub-menu-v1"],
    menu.fixtures["hub-menu-v2"],
  ]],
  [wheel.featureId, [wheel.fixtures.v1, wheel.fixtures.v2]],
]);

// Baseline and candidate authored for this trial, including boots that supply
// no bytes, reject the signer, or evaluate nothing. Never infer admission here.
export async function signedTrialInputs(
  policy: FeaturePackagePolicy,
  baseline: Uint8Array,
  candidate: Uint8Array,
) {
  const pins = pairs.get(policy.featureId);
  if (!pins) throw new Error("Unknown trial catalog");
  const inputs = await Promise.all(
    [baseline, candidate].map(async (bytes, i) => {
      const { manifest, packageSha256 } = await verifySignedFeaturePackage(
        bytes,
        policy,
      );
      const { featureId, version, sourceSha256 } = manifest;
      if (version !== pins[i].version || sourceSha256 !== pins[i].digest) {
        throw new Error("Signed trial input differs from catalog");
      }
      return Object.freeze({ featureId, version, packageSha256, sourceSha256 });
    }),
  );
  return Object.freeze(inputs);
}
