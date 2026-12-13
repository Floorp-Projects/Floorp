// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../../chrome/test/utils/test_harness.ts";
import { currentNormalWindow } from "./WindowPolicyTestUtils.ts";

const { createFeatureHostForTests, m0PayloadEvaluationsForTests } = ChromeUtils
  .importESModule(
    "resource://noraneko/modules/feature-host/FeatureHost.sys.mjs",
  ) as typeof import("../FeatureHost.sys.mts");
const { BACK_BUTTON_VISIBILITY_DEFINITION: back } = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/BackButtonVisibility.sys.mjs",
) as typeof import("../BackButtonVisibility.sys.mts");
const { FORWARD_BUTTON_VISIBILITY_DEFINITION: forward } = ChromeUtils
  .importESModule(
    "resource://noraneko/modules/feature-host/ForwardButtonVisibility.sys.mjs",
  ) as typeof import("../ForwardButtonVisibility.sys.mts");
const { FINDBAR_PLACEMENT_DEFINITION: findbar, observeFindbarPlacement } =
  ChromeUtils.importESModule(
    "resource://noraneko/modules/feature-host/FindbarPlacement.sys.mjs",
  ) as typeof import("../FindbarPlacement.sys.mts");

export async function testDependencyAdmission(): Promise<void> {
  const win = currentNormalWindow();
  const options = { onlyWindowsForTests: [win] };
  const before = m0PayloadEvaluationsForTests();
  // The catalog has no inter-feature dependencies. Even a self-reference
  // or either half of a mutually required pair must fail at the schema
  // boundary, before creating any owner, journal or waiting generation.
  for (
    const [definition, required] of [
      [back, back],
      [back, forward],
      [forward, back],
    ] as const
  ) {
    const root = PathUtils.join(
      PathUtils.profileDir,
      "floorp-hotfix-m0-tests",
      "feature-" +
        Services.uuid.generateUUID().toString().slice(1, -1).toLowerCase(),
    );
    const candidate = { ...definition, dependencies: [required.featureId] };
    const failure = await createFeatureHostForTests(
      candidate,
      true,
      root,
      false,
      options,
    )
      .then(async (unexpected) => {
        await unexpected.cleanup();
        throw new Error("unsupported dependency admitted");
      }, (error: unknown) => error);
    assert(
      typeof failure === "object" && failure !== null &&
        "message" in failure &&
        failure.message === "invalid feature definition",
      definition.featureId + " must not ignore a dependency on " +
        required.featureId,
    );
    assertEquals(
      await IOUtils.exists(root),
      false,
      "no catalog root allocated",
    );
    assertEquals(m0PayloadEvaluationsForTests(), before, "no source evaluated");
  }

  const peer = await createFeatureHostForTests(
    findbar,
    true,
    undefined,
    false,
    options,
  );
  try {
    assertEquals(
      peer.host.recoveryStatus,
      "active",
      "independent peer started",
    );
    assertEquals(
      m0PayloadEvaluationsForTests(),
      before + 1,
      "peer alone evaluated",
    );
    const values: (string | null)[] = [];
    const stop = observeFindbarPlacement(win, (value) => values.push(value));
    stop();
    assertEquals(
      JSON.stringify(values),
      '["top"]',
      "late observer sees the current placement once",
    );
  } finally {
    await peer.cleanup();
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("M0DependencyAdmission.test.mts", [{
    name:
      "unsupported dependency declarations fail before startup and leave independent peers available",
    fn: testDependencyAdmission,
  }]);
}
