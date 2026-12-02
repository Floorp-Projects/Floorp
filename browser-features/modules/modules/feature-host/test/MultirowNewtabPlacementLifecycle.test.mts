// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../../chrome/test/utils/test_harness.ts";
import type { MultirowNewtabPlacement } from "../MultirowNewtabPlacement.sys.mts";
import { hostModule } from "./M3cSignedExecutionAcceptance.test.mts";
import {
  currentNormalWindow,
  exerciseSignedWindowPolicy,
  openTestWindow,
} from "./WindowPolicyTestUtils.ts";

const {
  MULTIROW_NEWTAB_DEFINITION,
  observeMultirowNewtabPlacement,
  publishMultirowNewtabPlacement,
} = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/MultirowNewtabPlacement.sys.mjs",
) as typeof import("../MultirowNewtabPlacement.sys.mts");
async function testPinnedPlacement(): Promise<void> {
  const target = currentNormalWindow();
  const outside = await openTestWindow(false);
  let privateWindow: Window | undefined;
  let session:
    | Awaited<ReturnType<typeof hostModule.createFeatureHostForTests>>
    | undefined;
  const cleanups: (() => void)[] = [];
  const values: (MultirowNewtabPlacement | null)[] = [];
  const outsideValues: (MultirowNewtabPlacement | null)[] = [];
  const privateValues: (MultirowNewtabPlacement | null)[] = [];
  try {
    privateWindow = await openTestWindow(true);
    cleanups.push(
      observeMultirowNewtabPlacement(target, (value) => values.push(value)),
    );
    cleanups.push(
      observeMultirowNewtabPlacement(
        outside,
        (value) => outsideValues.push(value),
      ),
    );
    cleanups.push(
      observeMultirowNewtabPlacement(
        privateWindow,
        (value) => privateValues.push(value),
      ),
    );
    cleanups.push(publishMultirowNewtabPlacement(outside, "strip-end"));
    assertEquals(values.at(-1), null, "target starts unowned");
    assertEquals(
      outsideValues.at(-1),
      "strip-end",
      "excluded normal window has an independent owner",
    );
    const outsideEvents = outsideValues.length;

    session = await hostModule.createFeatureHostForTests(
      MULTIROW_NEWTAB_DEFINITION,
      true,
      undefined,
      false,
      { onlyWindowsForTests: [target, privateWindow] },
    );
    const { host } = session;
    const revision = () => host.diagnostics.stateRevision;
    assertEquals(
      host.diagnostics.selectedVersion,
      "v1",
      "fresh profile selects pinned v1",
    );
    assertEquals(
      values.at(-1),
      "user-setting",
      "v1 follows the user's setting",
    );
    assertEquals(
      (await host.update("multirow-update", revision(), "v2")).status,
      "succeeded",
      "update v2",
    );
    assertEquals(values.at(-1), "strip-end", "v2 selects the strip end");
    assertEquals(
      (await host.rollback("multirow-rollback", revision())).status,
      "succeeded",
      "rollback v1",
    );
    assertEquals(
      values.at(-1),
      "user-setting",
      "rollback restores the setting",
    );
    assertEquals(
      (await host.disable("multirow-disable", revision())).status,
      "succeeded",
      "disable",
    );
    assertEquals(values.at(-1), null, "disable releases placement");
    assertEquals(
      (await host.enable("multirow-enable", revision())).status,
      "succeeded",
      "re-enable",
    );
    assertEquals(values.at(-1), "user-setting", "enable uses the selected v1");
    const stopped = await session.shutdown();
    assert(
      !stopped.timedOut && !stopped.errors.length,
      "pinned host shuts down cleanly",
    );
    assertEquals(values.at(-1), null, "shutdown releases the target");
    assertEquals(
      outsideValues.length,
      outsideEvents,
      "target lifecycle preserves the independent owner",
    );
    assertEquals(
      privateValues.length,
      1,
      "private window never receives a placement change",
    );
    assertEquals(
      privateValues[0],
      null,
      "private window remains on the legacy path",
    );
  } finally {
    try {
      await session?.cleanup();
    } finally {
      for (const release of cleanups.reverse()) release();
      privateWindow?.close();
      outside.close();
    }
  }
}

async function testWrongOwner(): Promise<void> {
  const before = hostModule.m0PayloadEvaluationsForTests();
  let error = "";
  let session:
    | Awaited<ReturnType<typeof hostModule.createFeatureHostForTests>>
    | undefined;
  try {
    session = await hostModule.createFeatureHostForTests(
      { ...MULTIROW_NEWTAB_DEFINITION, featureId: "unrelated-feature" },
      true,
      undefined,
      false,
      { excludeWindowsForTests: true },
    );
  } catch (cause) {
    error = String(cause);
  } finally {
    await session?.cleanup();
  }
  assert(
    error.includes("invalid feature compatibility metadata"),
    "another feature cannot claim multirow placement",
  );
  assertEquals(
    hostModule.m0PayloadEvaluationsForTests(),
    before,
    "wrong owner evaluates no package",
  );
}

await runTests("MultirowNewtabPlacementLifecycle.test.mts", [
  {
    name: "pinned multirow placement updates only its eligible window",
    fn: testPinnedPlacement,
  },
  {
    name: "signed multirow packages update and roll back the live placement",
    fn: () =>
      exerciseSignedWindowPolicy(
        MULTIROW_NEWTAB_DEFINITION,
        observeMultirowNewtabPlacement,
        "user-setting",
        "strip-end",
      ),
  },
  {
    name: "another feature cannot claim multirow placement",
    fn: testWrongOwner,
  },
]);
