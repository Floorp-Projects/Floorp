// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../../chrome/test/utils/test_harness.ts";
import type { FeatureDefinition } from "../FeatureHostTypes.ts";
import type { ForwardButtonVisibility } from "../ForwardButtonVisibility.sys.mts";
import { hostModule } from "./M3cSignedExecutionAcceptance.test.mts";
import {
  currentNormalWindow,
  exerciseSignedWindowPolicy,
  openTestWindow,
} from "./WindowPolicyTestUtils.ts";

const forward = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/ForwardButtonVisibility.sys.mjs",
) as typeof import("../ForwardButtonVisibility.sys.mts");
const findbar = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/FindbarPlacement.sys.mjs",
) as typeof import("../FindbarPlacement.sys.mts");
const multirow = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/MultirowNewtabPlacement.sys.mjs",
) as typeof import("../MultirowNewtabPlacement.sys.mts");

type TestSession = Awaited<
  ReturnType<typeof hostModule.createFeatureHostForTests>
>;

async function testPinnedVisibility(): Promise<void> {
  const normal = currentNormalWindow();
  const privateWindow = await openTestWindow(true);
  const sessions: TestSession[] = [];
  const releases: (() => void)[] = [];
  const forwardValues: (ForwardButtonVisibility | null)[] = [];
  const privateValues: (ForwardButtonVisibility | null)[] = [];
  const findbarValues: (string | null)[] = [];
  const multirowValues: (string | null)[] = [];
  const open = async (definition: FeatureDefinition) => {
    const session = await hostModule.createFeatureHostForTests(
      definition,
      true,
      undefined,
      false,
      { onlyWindowsForTests: [normal, privateWindow] },
    );
    sessions.push(session);
    return session;
  };
  try {
    releases.push(
      forward.observeForwardButtonVisibility(
        normal,
        (value) => forwardValues.push(value),
      ),
    );
    releases.push(
      forward.observeForwardButtonVisibility(
        privateWindow,
        (value) => privateValues.push(value),
      ),
    );
    releases.push(
      findbar.observeFindbarPlacement(
        normal,
        (value) => findbarValues.push(value),
      ),
    );
    releases.push(
      multirow.observeMultirowNewtabPlacement(
        normal,
        (value) => multirowValues.push(value),
      ),
    );
    assertEquals(forwardValues.at(-1), null, "normal window starts unowned");
    await open(findbar.FINDBAR_PLACEMENT_DEFINITION);
    const { host: multi } = await open(multirow.MULTIROW_NEWTAB_DEFINITION);
    const definition = forward.FORWARD_BUTTON_VISIBILITY_DEFINITION;
    const session = await open(definition);
    const { host } = session;
    const revision = () => host.diagnostics.stateRevision;
    assertEquals(
      host.diagnostics.selectedDigest,
      definition.fixtures.v1.digest,
      "pinned v1 selected",
    );
    assertEquals(
      forwardValues.at(-1),
      "user-setting",
      "forward v1 follows the user setting",
    );
    assertEquals(
      findbarValues.at(-1),
      "top",
      "findbar owns the same normal window",
    );
    assertEquals(
      multirowValues.at(-1),
      "user-setting",
      "multirow owns the same normal window",
    );
    const forwardEvents = forwardValues.length;
    const findbarEvents = findbarValues.length;
    assertEquals(
      (await multi.update(
        "coexist-multirow",
        multi.diagnostics.stateRevision,
        "v2",
      )).status,
      "succeeded",
      "update only multirow",
    );
    assertEquals(multirowValues.at(-1), "strip-end", "multirow updated");
    assertEquals(
      forwardValues.length,
      forwardEvents,
      "multirow update does not notify forward",
    );
    const multirowEvents = multirowValues.length;
    assertEquals(
      (await host.update("forward-update", revision(), "v2")).status,
      "succeeded",
      "update forward",
    );
    assertEquals(
      host.diagnostics.selectedDigest,
      definition.fixtures.v2.digest,
      "pinned v2 selected",
    );
    assertEquals(
      forwardValues.at(-1),
      "browser-default",
      "v2 uses browser defaults",
    );
    assertEquals(
      (await host.rollback("forward-rollback", revision())).status,
      "succeeded",
      "rollback forward",
    );
    assertEquals(
      host.diagnostics.selectedDigest,
      definition.fixtures.v1.digest,
      "rollback restores pinned v1",
    );
    assertEquals(
      forwardValues.at(-1),
      "user-setting",
      "rollback restores the user's setting",
    );
    assertEquals(
      (await host.disable("forward-disable", revision())).status,
      "succeeded",
      "disable forward",
    );
    assertEquals(
      forwardValues.at(-1),
      null,
      "disabled has no forward visibility override",
    );
    assertEquals(
      (await host.enable("forward-enable", revision())).status,
      "succeeded",
      "re-enable forward",
    );
    assertEquals(forwardValues.at(-1), "user-setting", "enable restores v1");
    const stopped = await session.shutdown();
    assert(
      !stopped.timedOut && !stopped.errors.length,
      "forward shutdown succeeds",
    );
    assertEquals(
      forwardValues.at(-1),
      null,
      "shutdown releases forward visibility",
    );
    assertEquals(
      findbarValues.length,
      findbarEvents,
      "other operations preserve findbar ownership",
    );
    assertEquals(
      multirowValues.length,
      multirowEvents,
      "forward operations preserve multirow ownership",
    );
    assertEquals(
      privateValues.length,
      1,
      "private window receives only the initial notification",
    );
    assertEquals(privateValues[0], null, "private window stays unowned");
    assert(
      !forward.usesHostedForwardButtonVisibility(privateWindow),
      "private window stays on the normal settings path",
    );
  } finally {
    try {
      const results = await Promise.allSettled(
        sessions.map((session) => session.cleanup()),
      );
      const failure = results.find((result) => result.status === "rejected");
      assert(!failure, "all isolated hosts closed: " + String(failure?.reason));
    } finally {
      for (const release of releases.reverse()) release();
      privateWindow.close();
    }
  }
}

async function testWrongOwner(): Promise<void> {
  const definition = forward.FORWARD_BUTTON_VISIBILITY_DEFINITION;
  const id = definition.featureId;
  assert(
    hostModule.m0SignedCapabilitiesAllowedForTests(id, [id]),
    "signed forward may request its own visibility policy",
  );
  for (
    const other of [
      "findbar-placement",
      "multirow-newtab-placement",
      "app-menu",
      "hub-pages",
      "window-marker",
    ]
  ) {
    assert(
      !hostModule.m0SignedCapabilitiesAllowedForTests(id, [id, other]),
      "forward cannot also request " + other,
    );
    assert(
      !hostModule.m0SignedCapabilitiesAllowedForTests(other, [id]),
      other + " cannot request forward visibility",
    );
  }
  const before = hostModule.m0PayloadEvaluationsForTests();
  let error = "";
  let session: TestSession | undefined;
  try {
    session = await hostModule.createFeatureHostForTests(
      { ...definition, featureId: "unrelated-feature" },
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
    "pinned foreign owner is rejected",
  );
  assertEquals(
    hostModule.m0PayloadEvaluationsForTests(),
    before,
    "foreign owner evaluates no package",
  );
}

await runTests("ForwardButtonVisibilityLifecycle.test.mts", [
  {
    name:
      "pinned forward visibility coexists with findbar and multirow in normal windows",
    fn: testPinnedVisibility,
  },
  {
    name:
      "signed forward visibility stages exact authored versions and rolls back",
    fn: () =>
      exerciseSignedWindowPolicy(
        forward.FORWARD_BUTTON_VISIBILITY_DEFINITION,
        forward.observeForwardButtonVisibility,
        "user-setting",
        "browser-default",
      ),
  },
  {
    name:
      "forward visibility accepts only its own capability before evaluation",
    fn: testWrongOwner,
  },
]);
