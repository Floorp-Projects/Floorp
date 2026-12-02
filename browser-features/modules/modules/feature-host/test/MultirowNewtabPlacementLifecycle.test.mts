// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../../chrome/test/utils/test_harness.ts";
import type { MultirowNewtabPlacement } from "../MultirowNewtabPlacement.sys.mts";
import { signFeaturePackage } from "../package/FeaturePackageVerifier.ts";
import {
  authorizationFor,
  createSigningAuthority,
  hostModule,
  removeTestRoots,
  signedModule,
  testId,
} from "./M3cSignedExecutionAcceptance.test.mts";

const {
  MULTIROW_NEWTAB_DEFINITION,
  observeMultirowNewtabPlacement,
  publishMultirowNewtabPlacement,
} = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/MultirowNewtabPlacement.sys.mjs",
) as typeof import("../MultirowNewtabPlacement.sys.mts");
const { BrowserWindowTracker } = ChromeUtils.importESModule(
  "resource:///modules/BrowserWindowTracker.sys.mjs",
);
const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
  "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
);

function currentNormalWindow(): Window {
  const win = BrowserWindowTracker.getTopWindow({ private: false }) as
    | Window
    | null;
  assert(
    win && !win.closed && !PrivateBrowsingUtils.isWindowPrivate(win),
    "normal runner window",
  );
  return win;
}

async function openTestWindow(isPrivate: boolean): Promise<Window> {
  const args = Cc["@mozilla.org/supports-string;1"].createInstance(
    Ci.nsISupportsString,
  );
  args.data = "about:blank";
  const win = await BrowserWindowTracker.promiseOpenWindow({
    args,
    private: isPrivate,
    features: "width=640,height=480",
    remote: true,
    fission: true,
  }) as Window;
  if (PrivateBrowsingUtils.isWindowPrivate(win) !== isPrivate) {
    win.close();
    throw new Error("test window opened with the wrong privacy mode");
  }
  return win;
}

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

async function testSignedPlacement(): Promise<void> {
  const win = currentNormalWindow();
  const { featureId, fixtures } = MULTIROW_NEWTAB_DEFINITION;
  const authority = await createSigningAuthority();
  const auth = authorizationFor(authority, featureId);
  const id = testId();
  const host = await signedModule.createSignedFeatureHostForTests(
    id,
    featureId,
    true,
    {
      ...auth,
      policy: {
        ...auth.policy,
        allowedCapabilities: fixtures.v1.compatibility.capabilities,
      },
    },
  );
  const values: (MultirowNewtabPlacement | null)[] = [];
  let unsubscribe: (() => void) | undefined;
  try {
    unsubscribe = observeMultirowNewtabPlacement(
      win,
      (value) => values.push(value),
    );
    const stage = async (version: "v1" | "v2", releaseSequence: number) => {
      const fixture = fixtures[version];
      const bytes = await signFeaturePackage(
        {
          featureId,
          version,
          releaseSequence,
          compatibility: fixture.compatibility,
        },
        fixture.source,
        authority.keyId,
        authority.keyPair.privateKey,
      );
      const staged = await host.stage(bytes);
      assertEquals(
        staged.sourceSha256,
        fixture.digest,
        "signed source matches the pinned artifact",
      );
      return staged.packageSha256;
    };
    const revision = () => {
      const revision = host.diagnostics().revision;
      assert(
        typeof revision === "number",
        "signed host reports a numeric revision",
      );
      return revision;
    };
    const v1 = await stage("v1", 1);
    assertEquals(
      (await host.install("multirow-signed-install", revision(), v1)).status,
      "succeeded",
      "signed install",
    );
    assertEquals(
      values.length,
      1,
      "staging and installation publish no placement",
    );
    assertEquals(values[0], null, "initial observation is unowned");
    assertEquals(
      (await host.enable("multirow-signed-enable", revision())).status,
      "succeeded",
      "signed enable",
    );
    assertEquals(
      values.at(-1),
      "user-setting",
      "signed v1 follows the user's setting",
    );
    const v2 = await stage("v2", 2);
    assertEquals(
      (await host.update("multirow-signed-update", revision(), v2)).status,
      "succeeded",
      "signed update",
    );
    assertEquals(values.at(-1), "strip-end", "signed v2 selects the strip end");
    assertEquals(
      (await host.rollback("multirow-signed-rollback", revision())).status,
      "succeeded",
      "signed rollback",
    );
    assertEquals(
      host.diagnostics().selectedPackageSha256,
      v1,
      "rollback selects the original signed package",
    );
    assertEquals(
      values.at(-1),
      "user-setting",
      "signed rollback restores the setting",
    );
  } finally {
    try {
      await host.close();
      assert(
        host.cleanupDiagnosticsForTests().proven,
        "signed window scopes released",
      );
      if (unsubscribe) {
        assertEquals(
          values.at(-1),
          null,
          "closing the signed host releases placement",
        );
      }
      await removeTestRoots(id);
    } finally {
      unsubscribe?.();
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
    fn: testSignedPlacement,
  },
  {
    name: "another feature cannot claim multirow placement",
    fn: testWrongOwner,
  },
]);
