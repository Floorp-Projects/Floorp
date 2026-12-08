// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../../chrome/test/utils/test_harness.ts";
import { signFeaturePackage } from "../package/FeaturePackageVerifier.ts";
import {
  authorizationFor,
  createSigningAuthority,
  hostModule,
  removeTestRoots,
  signedModule,
  testId,
} from "./M3cSignedExecutionAcceptance.test.mts";
import {
  currentNormalWindow,
  exerciseSignedWindowPolicy,
  openTestWindow,
} from "./WindowPolicyTestUtils.ts";

const back = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/BackButtonVisibility.sys.mjs",
) as typeof import("../BackButtonVisibility.sys.mts");
const forward = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/ForwardButtonVisibility.sys.mjs",
) as typeof import("../ForwardButtonVisibility.sys.mts");
const definition = back.BACK_BUTTON_VISIBILITY_DEFINITION;

async function testSignedBackCapability() {
  const { featureId, fixtures: { v1 } } = definition;
  const id = testId();
  const authority = await createSigningAuthority();
  const auth = authorizationFor(authority, featureId);
  const host = await signedModule.createSignedFeatureHostForTests(
    id,
    featureId,
    true,
    { ...auth, policy: { ...auth.policy, allowedCapabilities: [featureId] } },
  );
  let privateWindow: Window | undefined;
  const release: (() => void)[] = [];
  try {
    const normal = currentNormalWindow();
    privateWindow = await openTestWindow(true);
    const normalValues: (string | null)[] = [];
    const privateValues: (string | null)[] = [];
    const forwardValues: (string | null)[] = [];
    release.push(
      back.observeBackButtonVisibility(
        normal,
        (value) => normalValues.push(value),
      ),
      back.observeBackButtonVisibility(
        privateWindow,
        (value) => privateValues.push(value),
      ),
      forward.observeForwardButtonVisibility(
        normal,
        (value) => forwardValues.push(value),
      ),
    );
    const bytes = await signFeaturePackage(
      {
        featureId,
        version: v1.version,
        releaseSequence: 1,
        compatibility: v1.compatibility,
      },
      v1.source,
      authority.keyId,
      authority.keyPair.privateKey,
    );
    const staged = await host.stage(bytes);
    assertEquals(staged.sourceSha256, v1.digest, "signed authored v1");
    assertEquals(
      (await host.install("back-install", 0, staged.packageSha256)).status,
      "succeeded",
      "signed Back package installs",
    );
    const revision = () => {
      const rev = host.diagnostics().revision;
      assert(typeof rev === "number", "signed revision");
      return rev;
    };
    assertEquals(
      (await host.enable("back-enable", revision())).status,
      "succeeded",
      "signed Back package registers its visibility policy",
    );
    assertEquals(
      normalValues.at(-1),
      "user-setting",
      "Back policy reaches normal chrome",
    );
    assertEquals(
      (await host.disable("back-disable", revision())).status,
      "succeeded",
      "signed Back package disables",
    );
    assertEquals(
      normalValues.at(-1),
      null,
      "disabling releases Back visibility",
    );
    assert(
      !back.usesHostedBackButtonVisibility(privateWindow),
      "private chrome stays built in",
    );
    assertEquals(privateValues.length, 1, "private window receives no changes");
    assertEquals(privateValues[0], null, "private window has no Back owner");
    assertEquals(
      forwardValues.length,
      1,
      "Back operations never notify Forward",
    );
    assert(
      !hostModule.m0SignedCapabilitiesAllowedForTests(
        "forward-button-visibility",
        [featureId],
      ),
      "Forward packages cannot own Back visibility",
    );
    assert(
      !hostModule.m0SignedCapabilitiesAllowedForTests(featureId, [
        "forward-button-visibility",
      ]),
      "Back packages cannot own Forward visibility",
    );
  } finally {
    for (const unsubscribe of release) unsubscribe();
    privateWindow?.close();
    await host.close();
    await removeTestRoots(id);
  }
}

await runTests("BackButtonVisibilityLifecycle.test.mts", [
  {
    name:
      "the signed Back feature owns only Back in eligible windows and releases it on disable",
    fn: testSignedBackCapability,
  },
  {
    name:
      "signed Back updates and rolls back the authored policies in normal windows",
    fn: () =>
      exerciseSignedWindowPolicy(
        definition,
        back.observeBackButtonVisibility,
        "user-setting",
        "browser-default",
      ),
  },
]);
