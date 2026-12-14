// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  assertThrows,
  runTests,
} from "../../../../chrome/test/utils/test_harness.ts";
import type { FindbarPlacement } from "../FindbarPlacement.sys.mts";
import { reloadBrowserDocument } from "./WindowPolicyTestUtils.ts";
import { signFeaturePackage } from "../package/FeaturePackageVerifier.ts";
import {
  authorizationFor,
  createSigningAuthority,
  removeTestRoots,
  signedModule,
  testId,
} from "./M3cSignedExecutionAcceptance.test.mts";

const { createFeatureHostForTests, m0PayloadEvaluationsForTests } = ChromeUtils
  .importESModule(
    "resource://noraneko/modules/feature-host/FeatureHost.sys.mjs",
  ) as typeof import("../FeatureHost.sys.mts");
const {
  FINDBAR_PLACEMENT_DEFINITION,
  observeFindbarPlacement,
  publishFindbarPlacement,
} = ChromeUtils
  .importESModule(
    "resource://noraneko/modules/feature-host/FindbarPlacement.sys.mjs",
  ) as typeof import("../FindbarPlacement.sys.mts");
const { BrowserWindowTracker } = ChromeUtils.importESModule(
  "resource:///modules/BrowserWindowTracker.sys.mjs",
);
const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
  "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
);
const { setTimeout } = ChromeUtils.importESModule(
  "resource://gre/modules/Timer.sys.mjs",
);

async function openWindow(privateBrowsing: boolean): Promise<Window> {
  const args = Cc["@mozilla.org/supports-string;1"].createInstance(
    Ci.nsISupportsString,
  );
  args.data = "about:blank";
  const win = BrowserWindowTracker.openWindow({
    args,
    features: "width=640,height=480",
    remote: true,
    fission: true,
    private: privateBrowsing,
  }) as Window & { gBrowserInit?: { delayedStartupFinished: boolean } };
  const deadline = Date.now() + 15_000;
  try {
    while (!win.gBrowserInit?.delayedStartupFinished) {
      if (win.closed || Date.now() >= deadline) {
        throw new Error("findbar test window startup failed");
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    assertEquals(
      PrivateBrowsingUtils.isWindowPrivate(win),
      privateBrowsing,
      "browser privacy mode",
    );
    return win;
  } catch (error) {
    win.close();
    throw error;
  }
}

function checkObserverFailure(
  win: Window,
  values: (FindbarPlacement | null)[],
): void {
  const unsubscribe = observeFindbarPlacement(win, (placement) => {
    if (placement === "top") throw new Error("injected observer failure");
  });
  try {
    assertThrows(
      () => publishFindbarPlacement(win, "top"),
      "failed observer rejects publication",
    );
    assertEquals(
      values.at(-1),
      null,
      "observer failure clears the published value",
    );
  } finally {
    unsubscribe();
  }
  const release = publishFindbarPlacement(win, "browser-default");
  try {
    assertThrows(
      () => publishFindbarPlacement(win, "top"),
      "duplicate publication rejects",
    );
    assertEquals(
      values.at(-1),
      "browser-default",
      "the first publisher retains ownership",
    );
  } finally {
    release();
  }
  const releaseNext = publishFindbarPlacement(win, "top");
  try {
    release();
    assertEquals(
      values.at(-1),
      "top",
      "a stale release preserves the new owner",
    );
  } finally {
    releaseNext();
  }
  assertEquals(
    values.at(-1),
    null,
    "releasing the current owner clears placement",
  );
}

async function testPlacementLifecycle(): Promise<void> {
  const normal = await openWindow(false);
  let privateWindow: Window | undefined;
  let stopNormal: (() => void) | undefined;
  let stopPrivate: (() => void) | undefined;
  let session:
    | Awaited<ReturnType<typeof createFeatureHostForTests>>
    | undefined;
  let reopened: typeof session;
  try {
    privateWindow = await openWindow(true);
    const values: (FindbarPlacement | null)[] = [];
    const privateValues: (FindbarPlacement | null)[] = [];
    stopNormal = observeFindbarPlacement(
      normal,
      (placement) => values.push(placement),
    );
    stopPrivate = observeFindbarPlacement(
      privateWindow,
      (placement) => privateValues.push(placement),
    );
    assertEquals(
      values.at(-1),
      null,
      "unowned window starts without a placement",
    );
    checkObserverFailure(normal, values);
    session = await createFeatureHostForTests(
      FINDBAR_PLACEMENT_DEFINITION,
      true,
      undefined,
      false,
      {
        onlyWindowsForTests: [normal, privateWindow],
      },
    );
    let host = session.host;
    assertEquals(
      host.diagnostics.selectedVersion,
      "v1",
      "fresh profile selects v1",
    );
    assertEquals(values.at(-1), "top", "v1 publishes top in the normal window");

    const updated = await host.update(
      "findbar-update",
      host.diagnostics.stateRevision,
      "v2",
    );
    assertEquals(updated.status, "succeeded", "update succeeds");
    assertEquals(
      values.at(-1),
      "browser-default",
      "v2 restores browser placement",
    );
    const rolledBack = await host.rollback(
      "findbar-rollback",
      host.diagnostics.stateRevision,
    );
    assertEquals(rolledBack.status, "succeeded", "rollback succeeds");
    assertEquals(values.at(-1), "top", "rollback restores v1 placement");
    const disabled = await host.disable(
      "findbar-disable",
      host.diagnostics.stateRevision,
    );
    assertEquals(disabled.status, "succeeded", "disable succeeds");
    assertEquals(values.at(-1), null, "disable releases the placement");
    const stopped = await session.shutdownForRestartForTests();
    assert(
      !stopped.timedOut && !stopped.errors.length,
      "disabled host stops cleanly",
    );
    const beforeReopen = values.length;
    reopened = await createFeatureHostForTests(
      FINDBAR_PLACEMENT_DEFINITION,
      true,
      session.root,
      true,
      { onlyWindowsForTests: [normal, privateWindow] },
    );
    host = reopened.host;
    assertEquals(
      host.diagnostics.selectedVersion,
      "v1",
      "reopen retains the rollback selection",
    );
    assertEquals(
      host.diagnostics.desiredEnabled,
      false,
      "reopen preserves disabled intent over the catalog default",
    );
    assertEquals(
      values.length,
      beforeReopen,
      "reopening a disabled feature never publishes",
    );
    const enabled = await host.enable(
      "findbar-enable",
      host.diagnostics.stateRevision,
    );
    assertEquals(enabled.status, "succeeded", "re-enable succeeds");
    assertEquals(values.at(-1), "top", "re-enable publishes v1");

    const beforeFailure = values.length;
    reopened.failWindowAttachForTests("*");
    const failed = await host.update(
      "findbar-failure",
      host.diagnostics.stateRevision,
      "v2",
    );
    assertEquals(
      failed.status,
      "failed_restored",
      "failed candidate restores the healthy version",
    );
    assert(
      !values.slice(beforeFailure).includes("browser-default"),
      "a failed candidate never publishes",
    );
    assertEquals(values.at(-1), "top", "recovery restores top placement");
    assertEquals(
      privateValues.length,
      1,
      "private window receives no transitions",
    );
    assertEquals(
      privateValues[0],
      null,
      "private window retains legacy placement",
    );
  } finally {
    try {
      for (const opened of [reopened, session]) {
        if (!opened) continue;
        const report = await opened.cleanup();
        assert(
          !report.timedOut && !report.errors.length,
          "host cleanup succeeds",
        );
      }
    } finally {
      stopPrivate?.();
      stopNormal?.();
      privateWindow?.close();
      normal.close();
    }
  }
}

async function testSignedPlacementLifecycle(): Promise<void> {
  const window = BrowserWindowTracker.getTopWindow({ private: false }) as
    | Window
    | null;
  assert(
    window && !window.closed,
    "signed regression has a normal runner window",
  );
  const { featureId, fixtures } = FINDBAR_PLACEMENT_DEFINITION;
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
  const values: (FindbarPlacement | null)[] = [];
  let unsubscribe: (() => void) | undefined;
  const lateValues: (FindbarPlacement | null)[] = [];
  let lateWindow: Window | undefined;
  let unsubscribeLate: (() => void) | undefined;
  try {
    unsubscribe = observeFindbarPlacement(
      window,
      (value) => values.push(value),
    );
    const stage = async (version: "v1" | "v2", releaseSequence: number) => {
      const fixture = fixtures[version];
      const signed = await signFeaturePackage(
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
      const staged = await host.stage(signed);
      assertEquals(
        staged.sourceSha256,
        fixture.digest,
        "the signed package uses the pinned source",
      );
      return staged.packageSha256;
    };
    const revision = () => {
      const value = host.diagnostics().revision;
      assert(typeof value === "number", "signed host reports its revision");
      return value;
    };
    const first = await stage("v1", 1);
    const installed = await host.install(
      "findbar-signed-install",
      revision(),
      first,
    );
    assertEquals(installed.status, "succeeded", "signed v1 installs");
    assertEquals(values.at(-1), null, "install is inert until enable");
    const enabled = await host.enable("findbar-signed-enable", revision());
    assertEquals(enabled.status, "succeeded", "signed v1 enables");
    assertEquals(values.at(-1), "top", "signed v1 moves findbar to the top");
    const second = await stage("v2", 2);
    const updated = await host.update(
      "findbar-signed-update",
      revision(),
      second,
    );
    assertEquals(updated.status, "succeeded", "signed v2 updates");
    assertEquals(
      values.at(-1),
      "browser-default",
      "signed v2 restores browser placement",
    );
    lateWindow = await openWindow(false);
    unsubscribeLate = observeFindbarPlacement(
      lateWindow,
      (value) => lateValues.push(value),
    );
    const deadline = Date.now() + 10_000;
    while (lateValues.at(-1) !== "browser-default" && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    assertEquals(
      lateValues.at(-1),
      "browser-default",
      "late window receives the selected v2",
    );
    assert(
      !lateValues.includes("top"),
      "late window never receives obsolete v1",
    );
    const rolledBack = await host.rollback(
      "findbar-signed-rollback",
      revision(),
    );
    assertEquals(rolledBack.status, "succeeded", "signed update rolls back");
    assertEquals(
      host.diagnostics().selectedPackageSha256,
      first,
      "rollback selects the signed v1 envelope",
    );
    assertEquals(
      values.at(-1),
      "top",
      "signed rollback restores top placement",
    );
    assertEquals(
      lateValues.at(-1),
      "top",
      "rollback updates the late window too",
    );
  } finally {
    try {
      await host.close();
      assert(
        host.cleanupDiagnosticsForTests().proven,
        "signed host releases its window scopes",
      );
      await removeTestRoots(id);
      assertEquals(values.at(-1), null, "signed close releases the placement");
      if (unsubscribeLate) {
        assertEquals(
          lateValues.at(-1),
          null,
          "signed close releases the late window",
        );
      }
    } finally {
      unsubscribeLate?.();
      lateWindow?.close();
      unsubscribe?.();
    }
  }
}

async function testDocumentReadmission(duringUpdate: boolean): Promise<void> {
  const windows: Window[] = [];
  const unsubscribe: (() => void)[] = [];
  let session:
    | Awaited<ReturnType<typeof createFeatureHostForTests>>
    | undefined;
  try {
    const peer = await openWindow(false);
    windows.push(peer);
    // Keep the reload target above its peer. Firefox starts the delayed
    // phase on MozAfterPaint, which may not arrive in an occluded window.
    const win = await openWindow(false);
    windows.push(win);
    session = await createFeatureHostForTests(
      FINDBAR_PLACEMENT_DEFINITION,
      true,
      undefined,
      false,
      { onlyWindowsForTests: windows },
    );
    const { host } = session;
    const id = host.windowIdForTests(win);
    const peerId = host.windowIdForTests(peer);
    const old = host.windowPolicyTrial(win);
    const other = host.windowPolicyTrial(peer);
    assert(
      id && peerId && old && other && old.current() && other.current(),
      "both documents own their policies",
    );
    const previous: (FindbarPlacement | null)[] = [];
    const next: (FindbarPlacement | null)[] = [];
    unsubscribe.push(
      observeFindbarPlacement(win, (value) => previous.push(value)),
    );
    let retired = 0;
    const gate = duringUpdate
      ? session.deferWindowAttachCompletionForTests(id)
      : null;
    const updating = gate
      ? host.update(
        "replace-document",
        host.diagnostics.stateRevision,
        "v2",
      )
      : null;
    try {
      if (gate && updating) {
        const early = await Promise.race([gate.entered, updating]);
        assert(!early, "candidate attachment is waiting for its completion");
      }
      session.registerWindowCleanupForTests(id, () => {
        retired++;
      });
      // With the target occluded, readiness of the replacement must not
      // be a prerequisite for retiring the old document's capabilities.
      const cover = gate ? null : await openWindow(false);
      const original = win.document;
      let revokedBeforeStartup = false;
      const observeHide = (event: Event) => {
        if (!event.isTrusted || event.target !== original) return;
        revokedBeforeStartup = !host.windowIdsForTests.includes(id) &&
          host.windowIdForTests(win) === null && !old.current() &&
          old.signal.aborted && !host.windowPolicyTrial(win);
        cover?.close();
      };
      win.addEventListener("pagehide", observeHide, true);
      try {
        await reloadBrowserDocument(win);
      } finally {
        win.removeEventListener("pagehide", observeHide, true);
        if (cover && !cover.closed) cover.close();
      }
      const replacement = host.windowIdForTests(win);
      assert(replacement && replacement !== id, "a new document gets a new ID");
      assert(
        revokedBeforeStartup,
        "old document retired synchronously at pagehide",
      );
      assertEquals(
        retired,
        1,
        "previous document releases its scope exactly once",
      );
      assert(!old.current() && old.signal.aborted, "old trial is revoked");
      assertThrows(
        () => old.include(false),
        "stale trial cannot mute the new window",
      );
      assertEquals(host.windowIdForTests(peer), peerId, "peer ID stays stable");
      if (!gate) assert(other.current(), "unrelated trial remains active");
      assert(
        !host.windowIdsForTests.includes(id),
        "retired ID is no longer attached",
      );
      unsubscribe.push(
        observeFindbarPlacement(win, (value) => next.push(value)),
      );
    } finally {
      gate?.release();
    }
    if (updating) {
      assertEquals(
        (await updating).status,
        "succeeded",
        "new generation commits with the surviving peer",
      );
    }
    const expected = duringUpdate ? "browser-default" : "top";
    const deadline = Date.now() + 10_000;
    while (next.at(-1) !== expected) {
      if (Date.now() >= deadline) {
        throw new Error("new document never admitted");
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    assertEquals(
      retired,
      1,
      "late attachment did not retain a second resource",
    );
    assertEquals(
      host.windowIdsForTests.length,
      2,
      "both current windows attached",
    );
    assertEquals(
      host.runningScopeDiagnosticsForTests.childScopes,
      2,
      "no old scope",
    );
    const fresh = host.windowPolicyTrial(win);
    assert(fresh && fresh.current(), "new trial ready");
    fresh.include(false);
    assertEquals(next.at(-1), null, "new trial can mute the new document");
    fresh.include(true);
    assertEquals(
      next.at(-1),
      expected,
      "only the current version was restored",
    );
    assertEquals(
      JSON.stringify(previous),
      '["top",null]',
      "old observer retired with its document",
    );
    assertEquals(
      next.filter((value) => value && value !== expected).length,
      0,
      "old publication never reached new observer",
    );
  } finally {
    try {
      await session?.cleanup();
    } finally {
      for (const stop of unsubscribe) stop();
      for (const win of windows) if (!win.closed) win.close();
    }
  }
}

async function testPartialWindowPublication(): Promise<void> {
  const windows: Window[] = [];
  const histories = new Map<Window, (FindbarPlacement | null)[]>();
  const unsubscribe: (() => void)[] = [];
  let candidateWindows = 0;
  let session:
    | Awaited<ReturnType<typeof createFeatureHostForTests>>
    | undefined;
  try {
    windows.push(await openWindow(false));
    windows.push(await openWindow(false));
    for (const win of windows) {
      const values: (FindbarPlacement | null)[] = [];
      histories.set(win, values);
      unsubscribe.push(observeFindbarPlacement(win, (placement) => {
        values.push(placement);
        if (placement === "browser-default" && ++candidateWindows === 2) {
          throw new Error("second window rejected the candidate placement");
        }
      }));
    }
    session = await createFeatureHostForTests(
      FINDBAR_PLACEMENT_DEFINITION,
      true,
      undefined,
      false,
      { onlyWindowsForTests: windows },
    );
    for (const values of histories.values()) {
      assertEquals(
        values.at(-1),
        "top",
        "v1 owns each window before the update",
      );
    }

    const host = session.host;
    const result = await host.update(
      "partial-findbar-update",
      host.diagnostics.stateRevision,
      "v2",
    );
    assertEquals(
      candidateWindows,
      2,
      "the failure follows a successful publication in another window",
    );
    assertEquals(
      result.status,
      "failed_quarantined",
      "failure after the commit quarantines the update",
    );
    assertEquals(
      host.diagnostics.lastOutcome?.status,
      result.status,
      "the journal records the failed publication",
    );
    assert(
      host.diagnostics.blockedReason,
      "the failed publication blocks further operations",
    );
    for (const [win, values] of histories) {
      assert(
        values.includes("browser-default"),
        "each window saw the candidate",
      );
      assertEquals(
        values.at(-1),
        null,
        "cleanup removes the candidate from each window",
      );
      const release = publishFindbarPlacement(win, "top");
      try {
        assertEquals(values.at(-1), "top", "each window accepts a new owner");
      } finally {
        release();
      }
    }
  } finally {
    try {
      await session?.cleanup();
    } finally {
      for (const stop of unsubscribe) stop();
      for (const win of windows) win.close();
    }
  }
}

async function testShutdownDuringPublication(): Promise<void> {
  const windows: Window[] = [];
  try {
    windows.push(await openWindow(false));
    windows.push(await openWindow(false));
    for (const stopAt of [1, 2]) {
      const session = await createFeatureHostForTests(
        FINDBAR_PLACEMENT_DEFINITION,
        true,
        undefined,
        false,
        { onlyWindowsForTests: windows },
      );
      const unsubscribe: (() => void)[] = [];
      const values = new Map<Window, FindbarPlacement | null>();
      let publications = 0;
      let peers = 0;
      const snapshots: (FindbarPlacement | null)[] = [];
      try {
        for (const win of windows) {
          unsubscribe.push(observeFindbarPlacement(win, (value) => {
            values.set(win, value);
            // Revoke synchronously even when there is no next window
            // to trigger another generation check before the receipt.
            if (value === "browser-default" && ++publications === stopAt) {
              void session.shutdown();
              // A new subscriber in the same turn must not pick up the
              // retired value while the asynchronous teardown is queued.
              observeFindbarPlacement(
                win,
                (placement) => snapshots.push(placement),
              )();
            }
          }));
          unsubscribe.push(observeFindbarPlacement(win, (value) => {
            if (value === "browser-default") peers++;
          }));
          assertEquals(values.get(win), "top", "v1 owns the window");
        }
        const txId = `findbar-shutdown-${stopAt}`;
        const result = await session.host.update(
          txId,
          session.host.diagnostics.stateRevision,
          "v2",
        );
        const stopped = await session.shutdownForRestartForTests();
        assert(!stopped.timedOut && !stopped.errors.length, "shutdown drains");
        assertEquals(publications, stopAt, "no publication after shutdown");
        assertEquals(
          peers,
          stopAt - 1,
          "no later subscriber sees the revoked generation",
        );
        assertEquals(snapshots.length, 1, "one late initial snapshot");
        assertEquals(snapshots[0], null, "a late subscriber sees no placement");
        for (const win of windows) {
          assertEquals(values.get(win), null, "shutdown removes each owner");
          const release = publishFindbarPlacement(win, "top");
          try {
            assertEquals(values.get(win), "top", "new owner can publish");
          } finally {
            release();
          }
        }
        const record = await IOUtils.readJSON(
          PathUtils.join(session.root, "state.json"),
        ) as { lastOutcome: { txId: string; status: string } };
        assertEquals(record.lastOutcome.txId, txId, "durable update receipt");
        assertEquals(
          record.lastOutcome.status,
          "failed_quarantined",
          `shutdown in window ${stopAt} must not persist success`,
        );
        assertEquals(result.status, "failed_quarantined", "update revoked");
      } finally {
        for (const stop of unsubscribe) stop();
        await session.cleanup();
      }
    }
  } finally {
    for (const win of windows) win.close();
  }
}

async function testRecoveryPublicationDeadline(): Promise<void> {
  const windows: Window[] = [];
  const unsubscribe: (() => void)[] = [];
  const pref = "nora.dev.findbar_placement_process";
  const saved = Services.prefs.prefHasUserValue(pref)
    ? Services.prefs.getBoolPref(pref)
    : undefined;
  const session = await createFeatureHostForTests(
    FINDBAR_PLACEMENT_DEFINITION,
    true,
    undefined,
    false,
    { excludeWindowsForTests: true },
  );
  let reopened: typeof session | undefined;
  try {
    const stopped = await session.shutdownForRestartForTests();
    assert(!stopped.timedOut && !stopped.errors.length, "clean recovery seed");
    windows.push(await openWindow(false));
    windows.push(await openWindow(false));
    Services.prefs.setBoolPref(pref, true);
    const values = new Map<Window, FindbarPlacement | null>();
    // A preallocated child can become a new Findbar process without
    // changing its child ID. Exclude only existing Findbar owners.
    const findbarChildren = () =>
      ChromeUtils.getAllDOMProcesses()
        .filter((proc) =>
          proc.canSend && proc.osPid > 0 &&
          proc.osPid !== Services.appinfo.processID &&
          /^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/.test(
            proc.remoteType,
          )
        ).map((proc) => proc.childID);
    let existing = new Set<number>();
    const children = new Set<number>();
    let now = 0;
    let elapsed = 0;
    let publications = 0;
    let deliveries = 0;
    const snapshots: (FindbarPlacement | null)[] = [];
    for (const win of windows) {
      unsubscribe.push(observeFindbarPlacement(win, (value) => {
        values.set(win, value);
        // Window order is immaterial. Expire inside the first real publication,
        // after both initial windows have attached to the dedicated child.
        if (value === null) return;
        if (++publications === 1) {
          now = elapsed;
          observeFindbarPlacement(
            win,
            (placement) => snapshots.push(placement),
          )();
        }
        for (const id of findbarChildren()) {
          if (!existing.has(id)) children.add(id);
        }
      }));
      unsubscribe.push(observeFindbarPlacement(win, (placement) => {
        if (placement !== null) deliveries++;
      }));
    }

    // Leave the control ample time for the terminal journal write.
    for (elapsed of [20_000, 30_000]) {
      now = 0;
      publications = 0;
      deliveries = 0;
      snapshots.length = 0;
      existing = new Set(findbarChildren());
      children.clear();
      reopened = await createFeatureHostForTests(
        FINDBAR_PLACEMENT_DEFINITION,
        true,
        session.root,
        true,
        { onlyWindowsForTests: windows, recoveryNowForTests: () => now },
      );
      const { host } = reopened;
      const expired = elapsed === 30_000;
      assertEquals(
        now,
        elapsed,
        "first publication advanced the recovery clock",
      );
      assertEquals(children.size, 1, "a new dedicated Findbar child published");
      assertEquals(
        publications,
        expired ? 1 : 2,
        "no publication in another window after expiry",
      );
      assertEquals(
        deliveries,
        expired ? 0 : 2,
        "no later listener in the same window after expiry",
      );
      assertEquals(snapshots.length, 1, "one nested subscription");
      assertEquals(
        snapshots[0],
        expired ? null : "top",
        "no expired placement in the nested snapshot",
      );
      assertEquals(host.evaluationCountForTests, 1, "no additional attempt");
      assertEquals(
        host.recoveryStatus,
        expired ? "quarantined" : "active",
        "recovery result",
      );
      assertEquals(host.diagnostics.pending, null, "terminal transaction");
      assertEquals(
        host.diagnostics.lastOutcome?.status,
        expired ? "failed_quarantined" : "succeeded",
        "durable outcome",
      );
      assertEquals(
        host.diagnostics.blockedReason,
        expired ? "recovery-deadline" : null,
        "durable deadline reason",
      );
      assertEquals(
        host.runningScopeDiagnosticsForTests.resources,
        expired ? 0 : 2,
        "registration count",
      );
      assertEquals(
        host.runningScopeDiagnosticsForTests.childScopes,
        expired ? 0 : 2,
        "window scopes",
      );
      for (const win of windows) {
        assertEquals(
          values.get(win),
          expired ? null : "top",
          "final placement in each window",
        );
      }
      const report = await reopened.shutdownForRestartForTests();
      assert(!report.timedOut && !report.errors.length, "clean restart");
      for (const win of windows) {
        assertEquals(values.get(win), null, "placement released");
      }
    }
  } finally {
    try {
      await reopened?.cleanup();
      await session.cleanup();
    } finally {
      for (const stop of unsubscribe) stop();
      for (const win of windows) win.close();
      if (saved === undefined) Services.prefs.clearUserPref(pref);
      else Services.prefs.setBoolPref(pref, saved);
    }
  }
}

async function testExhaustedPlacementBudget(): Promise<void> {
  const win = await openWindow(false);
  const values: (FindbarPlacement | null)[] = [];
  let unsubscribe: (() => void) | undefined;
  try {
    const session = await createFeatureHostForTests(
      FINDBAR_PLACEMENT_DEFINITION,
      true,
      undefined,
      false,
      { onlyWindowsForTests: [win] },
    );
    try {
      const { host } = session;
      const id = host.windowIdForTests(win);
      assert(id !== null, "v1 owns the test window");
      unsubscribe = observeFindbarPlacement(win, (value) => values.push(value));
      assertEquals(values.at(-1), "top", "v1 is visible");

      // Fill the candidate's budget after attach and before publication.
      // A synchronous listener would observe even a promptly undone effect.
      const disposed = Array<number>(128).fill(0);
      const gate = session.deferWindowAttachCompletionForTests(id);
      const updating = host.update(
        "findbar-budget-update",
        host.diagnostics.stateRevision,
        "v2",
      );
      try {
        const early = await Promise.race([gate.entered, updating]);
        assert(!early, "the candidate reached the attachment gate");
        for (let i = 0; i < disposed.length; i++) {
          session.registerWindowCleanupForTests(id, () => {
            disposed[i]++;
          });
        }
        assertEquals(
          host.runningScopeDiagnosticsForTests.resources,
          disposed.length,
          "all slots are held before publication",
        );
        assertThrows(
          () => session.registerWindowCleanupForTests(id, () => {}),
          "the generation cannot reserve another cleanup",
        );
      } finally {
        gate.release();
      }
      const result = await updating;
      assertEquals(result.status, "failed_quarantined", "publication blocked");
      assertEquals(host.recoveryStatus, "quarantined", "candidate retired");
      assert(disposed.every((count) => count === 1), "each cleanup ran once");
      assertEquals(values.at(-1), null, "no owner after quarantine");
      assert(
        !values.includes("browser-default"),
        "a candidate without a cleanup slot must never reach chrome",
      );
      const release = publishFindbarPlacement(win, "top");
      try {
        assertEquals(values.at(-1), "top", "a new owner can publish");
      } finally {
        release();
      }
    } finally {
      await session.cleanup();
    }
  } finally {
    unsubscribe?.();
    win.close();
  }
}

async function testCorruptJournalReopen(): Promise<void> {
  const normal = await openWindow(false);
  const options = { onlyWindowsForTests: [normal] };
  const values: (FindbarPlacement | null)[] = [];
  let unsubscribe: (() => void) | undefined;
  let session:
    | Awaited<ReturnType<typeof createFeatureHostForTests>>
    | undefined;
  let reopened: typeof session;
  try {
    unsubscribe = observeFindbarPlacement(
      normal,
      (value) => values.push(value),
    );
    session = await createFeatureHostForTests(
      FINDBAR_PLACEMENT_DEFINITION,
      true,
      undefined,
      false,
      options,
    );
    assertEquals(values.at(-1), "top", "the healthy host owns the test window");
    const stopped = await session.shutdownForRestartForTests();
    assert(!stopped.timedOut && !stopped.errors.length, "healthy host stops");
    assertEquals(values.at(-1), null, "shutdown releases placement");

    const journal = PathUtils.join(session.root, "state.json");
    const record = await IOUtils.readJSON(journal) as Record<string, unknown>;
    const { featureId, fixtures } = FINDBAR_PLACEMENT_DEFINITION;
    assertEquals(record.featureId, featureId, "persisted findbar journal");
    assertEquals(record.selectedDigest, fixtures.v1.digest, "persisted v1");
    // Keep the real journal intact except for the selected version/digest pair.
    const corrupt = JSON.stringify({
      ...record,
      selectedDigest: fixtures.v2.digest,
    });
    await IOUtils.write(journal, new TextEncoder().encode(corrupt));
    const evaluations = m0PayloadEvaluationsForTests();
    const publications = values.length;
    let error = "";
    try {
      reopened = await createFeatureHostForTests(
        FINDBAR_PLACEMENT_DEFINITION,
        true,
        session.root,
        true,
        options,
      );
    } catch (cause) {
      error = String(cause);
    }
    assert(
      error.includes("invalid M0 state record"),
      "reopen rejects the mismatched digest",
    );
    assertEquals(
      m0PayloadEvaluationsForTests(),
      evaluations,
      "rejection evaluates no package",
    );
    assertEquals(
      values.length,
      publications,
      "rejection never publishes a placement",
    );
    assertEquals(
      new TextDecoder().decode(await IOUtils.read(journal)),
      corrupt,
      "reopen preserves the corrupt evidence",
    );
    const release = publishFindbarPlacement(normal, "browser-default");
    try {
      assertEquals(
        values.at(-1),
        "browser-default",
        "the window is available to a new owner",
      );
    } finally {
      release();
    }
  } finally {
    try {
      await reopened?.cleanup();
      await session?.cleanup();
    } finally {
      unsubscribe?.();
      normal.close();
    }
  }
}

async function testRecoveryEvidence(): Promise<void> {
  const normal = await openWindow(false);
  const values: (FindbarPlacement | null)[] = [];
  const options = { onlyWindowsForTests: [normal] };
  let unsubscribe: (() => void) | undefined;
  let session:
    | Awaited<ReturnType<typeof createFeatureHostForTests>>
    | undefined;
  let reopened: typeof session;
  try {
    unsubscribe = observeFindbarPlacement(
      normal,
      (value) => values.push(value),
    );
    const writes: Readonly<Record<string, unknown>>[] = [];
    session = await createFeatureHostForTests(
      FINDBAR_PLACEMENT_DEFINITION,
      true,
      undefined,
      false,
      {
        ...options,
        afterDurableWriteForTests(record) {
          writes.push(record);
          return Promise.resolve();
        },
      },
    );
    const { host, root } = session;
    const journal = PathUtils.join(root, "state.json");
    const phaseOf = (row: Readonly<Record<string, unknown>>) =>
      (row.pending as { phase: string } | null)?.phase;
    const stoppedWrites = writes.filter((row) =>
      phaseOf(row) === "OLD_STOPPED"
    );
    const ready = writes.find((row) => phaseOf(row) === "CANDIDATE_READY");
    assert(
      ready && stoppedWrites.length === 2,
      "reservation, attempt and candidate snapshots",
    );
    const attempt = ready.attempt as Record<string, unknown>;
    const update = await host.update(
      "update",
      host.diagnostics.stateRevision,
      "v2",
    );
    assertEquals(update.status, "succeeded", "v2 is selected");
    assertEquals(host.diagnostics.rollbackVersion, "v1", "v1 is available");
    writes.length = 0;
    const disable = await host.disable(
      "disable",
      host.diagnostics.stateRevision,
    );
    assertEquals(disable.status, "succeeded", "stop is durable");
    assertEquals(writes.length, 2, "capture PREPARED and terminal stop");
    const stopped = await session.shutdownForRestartForTests();
    assert(!stopped.timedOut && !stopped.errors.length, "disabled host stops");
    const evaluations = m0PayloadEvaluationsForTests();
    const publications = values.length;
    const open = () =>
      createFeatureHostForTests(
        FINDBAR_PLACEMENT_DEFINITION,
        true,
        root,
        true,
        options,
      );
    const reject = async (record: unknown, label: string) => {
      const corrupt = JSON.stringify(record);
      await IOUtils.write(journal, new TextEncoder().encode(corrupt));
      let error = "";
      try {
        reopened = await open();
      } catch (cause) {
        error = String(cause);
      }
      assert(
        error.includes("invalid M0 state record"),
        label,
      );
      assertEquals(
        new TextDecoder().decode(await IOUtils.read(journal)),
        corrupt,
        "the contradictory journal is not rewritten",
      );
      assertEquals(
        m0PayloadEvaluationsForTests(),
        evaluations,
        "no evaluation",
      );
      assertEquals(values.length, publications, "no publication");
    };
    // The first OLD_STOPPED is a reservation. The second consumes the
    // digest before evaluation. CANDIDATE_READY must keep that evidence.
    await reject(
      { ...stoppedWrites[1], attempt: null },
      "lost attempt at OLD_STOPPED",
    );
    await reject(
      { ...ready, attempt: null },
      "lost attempt at CANDIDATE_READY",
    );
    await reject(
      { ...ready, attempt: { ...attempt, attemptedDigests: [] } },
      "candidate missing its evaluation",
    );
    await reject({
      ...ready,
      attempt: {
        ...attempt,
        attemptedDigests: [FINDBAR_PLACEMENT_DEFINITION.fixtures.v2.digest],
      },
    }, "attempt for another version cannot account for this candidate");
    const prepared = writes[0];
    const pending = prepared.pending as Record<string, unknown>;
    const before = pending.before as Record<string, unknown>;
    const withBefore = (fields: Record<string, unknown>) => ({
      ...prepared,
      pending: { ...pending, before: { ...before, ...fields } },
    });
    assertEquals(pending.phase, "PREPARED", "stop saved before shutdown");
    assertEquals(before.desiredEnabled, true, "previously enabled");
    await reject(
      withBefore({
        selectedVersion: prepared.rollbackVersion,
        selectedDigest: prepared.rollbackDigest,
        rollbackVersion: prepared.selectedVersion,
        rollbackDigest: prepared.selectedDigest,
      }),
      "a stop cannot swap the selection and rollback package",
    );
    await reject(withBefore({ desiredEnabled: false }), "already disabled");
    await reject({
      ...prepared,
      pending: {
        ...pending,
        targetVersion: prepared.rollbackVersion,
        targetDigest: prepared.rollbackDigest,
      },
    }, "a stop cannot target the rollback package");
    const stopAttempt = {
      ...attempt,
      request: pending.request,
      originTxId: pending.txId,
      targetDigest: pending.targetDigest,
      attemptedDigests: [pending.targetDigest],
      rejectedDigests: [],
    };
    for (const phase of ["PREPARED", "OLD_STOPPED", "CANDIDATE_READY"]) {
      await reject({
        ...prepared,
        pending: { ...pending, phase },
        attempt: stopAttempt,
      }, "a stop never reserves an activation at " + phase);
    }
    const proof = before.selectedHealthBuild as Record<string, string>;
    const otherBuild = { ...proof, runtimeBuildId: "older-runtime" };
    await reject(
      withBefore({ selectedHealthBuild: otherBuild }),
      "wrong selected build",
    );
    await reject(
      withBefore({ rollbackHealthBuild: otherBuild }),
      "wrong rollback build",
    );
    const unverified = {
      selectedHealth: "unverified",
      selectedHealthBuild: null,
    };
    await reject(withBefore(unverified), "missing previous health");
    await reject(
      { ...prepared, ...unverified },
      "same revision cannot downgrade health",
    );
    // Older hosts could persist the loss of health after a build change
    // and stop again before completing the pending disable.
    const old = {
      ...withBefore({ selectedHealthBuild: otherBuild }),
      selectedHealthBuild: otherBuild,
    };
    const interrupted = {
      ...old,
      ...unverified,
      stateRevision: Number(prepared.stateRevision) + 1,
    };
    for (const state of [old, interrupted, { ...interrupted, pending }]) {
      await IOUtils.writeJSON(journal, state);
      reopened = await open();
      const result = reopened.host.diagnostics;
      assertEquals(
        result.selectedVersion,
        "v2",
        "preserve the stopped package",
      );
      assertEquals(result.rollbackVersion, "v1", "preserve fallback");
      assertEquals(
        result.selectedHealth,
        "unverified",
        "never promote old health",
      );
      assertEquals(result.selectedHealthBuild, null, "no obsolete proof");
      assertEquals(result.desiredEnabled, false, "stay disabled");
      assertEquals(result.pending, null, "complete the stop");
      assertEquals(result.lastOutcome?.txId, "disable", "same transaction");
      assertEquals(result.lastOutcome?.status, "succeeded", "stop persisted");
      assertEquals(m0PayloadEvaluationsForTests(), evaluations, "no retry");
      assertEquals(values.length, publications, "no placement");
      const report = await reopened.shutdownForRestartForTests();
      assert(
        !report.timedOut && !report.errors.length,
        "stopped after build change",
      );
    }
    for (const record of writes) {
      const phase = record.pending ? "prepared" : "completed";
      assertEquals(
        record.desiredEnabled,
        false,
        phase + " stop records intent",
      );
      await reject(
        { ...record, desiredEnabled: true },
        phase + " stop contradicts enabled intent",
      );

      await IOUtils.writeJSON(journal, record);
      reopened = await open();
      const result = reopened.host.diagnostics;
      assertEquals(result.desiredEnabled, false, phase + " stop wins over v1");
      assertEquals(result.pending, null, "stop is complete");
      assertEquals(result.lastOutcome?.txId, "disable", "same stop");
      assertEquals(
        result.lastOutcome?.status,
        "succeeded",
        "success preserved",
      );
      assertEquals(m0PayloadEvaluationsForTests(), evaluations, "no retry");
      assertEquals(values.length, publications, "no placement");
      const report = await reopened.shutdownForRestartForTests();
      assert(!report.timedOut && !report.errors.length, "reopened host stops");
    }
    await IOUtils.writeJSON(journal, ready);
    reopened = await open();
    assertEquals(
      reopened.host.recoveryStatus,
      "quarantined",
      "spent startup digest has no fallback",
    );
    assertEquals(
      m0PayloadEvaluationsForTests(),
      evaluations,
      "no second attempt",
    );
    assertEquals(
      values.length,
      publications,
      "no publication after exhaustion",
    );
    const report = await reopened.shutdownForRestartForTests();
    assert(!report.timedOut && !report.errors.length, "quarantined host stops");
    await IOUtils.writeJSON(journal, stoppedWrites[0]);
    reopened = await open();
    assertEquals(
      reopened.host.evaluationCountForTests,
      1,
      "a reservation does not consume an attempt",
    );
    assertEquals(values.at(-1), "top", "reserved v1 publishes once");
  } finally {
    try {
      await reopened?.cleanup();
      await session?.cleanup();
    } finally {
      unsubscribe?.();
      normal.close();
    }
  }
}

async function testInactiveRecoveryHealth(): Promise<void> {
  const { featureId, fixtures } = FINDBAR_PLACEMENT_DEFINITION;
  const definition = { featureId, fixtures };
  const options = { excludeWindowsForTests: true };
  const writes: Readonly<Record<string, unknown>>[] = [];
  const phases: string[] = [];
  const session = await createFeatureHostForTests(
    definition,
    true,
    undefined,
    false,
    {
      ...options,
      afterDurableWriteForTests(state) {
        const pending = state.pending as { txId: string; phase: string } | null;
        if (
          pending && !state.desiredEnabled &&
          ["install", "resume", "rollback", "update"].includes(pending.txId)
        ) {
          writes.push(state);
          phases.push(pending.txId + "/" + pending.phase);
        }
        return Promise.resolve();
      },
    },
  );
  const { host, root } = session;
  const revision = () => host.diagnostics.stateRevision;
  let reopened: typeof session | undefined;
  try {
    for (
      const result of [
        await host.install("install", revision(), "v1"),
        await host.enable("start", revision()),
        await host.update("upgrade", revision(), "v2"),
        await host.disable("stop", revision()),
        await host.enable("resume", revision()),
        await host.disable("stop-again", revision()),
        await host.rollback("rollback", revision()),
        await host.update("update", revision(), "v2"),
      ]
    ) assertEquals(result.status, "succeeded", "setup " + result.txId);
    assertEquals(
      phases.join(),
      [
        "install/PREPARED",
        "resume/PREPARED",
        "resume/OLD_STOPPED",
        "resume/OLD_STOPPED",
        "resume/CANDIDATE_READY",
        "rollback/PREPARED",
        "update/PREPARED",
      ].join(),
      "all disabled write boundaries",
    );
    await session.shutdownForRestartForTests();
    const evaluations = m0PayloadEvaluationsForTests();
    for (const [index, state] of writes.entries()) {
      const pending = state.pending as {
        txId: string;
        before: Record<string, unknown>;
      };
      const label = phases[index];
      const cases = [state];
      if (pending.txId === "install") {
        assertEquals(
          state.selectedVersion,
          null,
          "first install has no selection",
        );
      } else {
        assertEquals(state.selectedHealth, "verified", label);
        // A different build may invalidate the proof during this reopen,
        // or have already persisted the downgrade just before a crash.
        const old = {
          hostBuildId: "m0-schema-2",
          runtimeBuildId: "old-runtime",
        };
        cases.push({
          ...state,
          selectedHealthBuild: old,
          pending: {
            ...pending,
            before: { ...pending.before, selectedHealthBuild: old },
          },
        }, {
          ...state,
          selectedHealth: "unverified",
          selectedHealthBuild: null,
          stateRevision: Number(state.stateRevision) + 1,
        });
      }
      for (const record of cases) {
        await IOUtils.writeJSON(PathUtils.join(root, "state.json"), record);
        reopened = await createFeatureHostForTests(
          definition,
          true,
          root,
          true,
          options,
        );
        const result = reopened.host.diagnostics;
        assertEquals(result.lastOutcome?.txId, pending.txId, label);
        assertEquals(result.lastOutcome?.status, "failed_restored", label);
        assertEquals(result.pending, null, label);
        assertEquals(result.desiredEnabled, false, label);
        assertEquals(result.selectedDigest, state.selectedDigest, label);
        assertEquals(result.rollbackDigest, state.rollbackDigest, label);
        const valid = record === state && state.selectedHealth === "verified";
        assertEquals(
          result.selectedHealth,
          valid ? "verified" : "unverified",
          label + " current health",
        );
        if (!valid) {
          assertEquals(
            result.selectedHealthBuild,
            null,
            label + " cleared proof",
          );
        }
        assertEquals(
          m0PayloadEvaluationsForTests(),
          evaluations,
          label + " no activation",
        );
        await reopened.shutdownForRestartForTests();
      }
    }
  } finally {
    await reopened?.cleanup();
    await session.cleanup();
  }
}

async function testWrongOwner(): Promise<void> {
  let message = "";
  let session:
    | Awaited<ReturnType<typeof createFeatureHostForTests>>
    | undefined;
  try {
    session = await createFeatureHostForTests(
      { ...FINDBAR_PLACEMENT_DEFINITION, featureId: "unrelated-feature" },
      true,
      undefined,
      false,
      { excludeWindowsForTests: true },
    );
  } catch (error) {
    message = String(error);
  } finally {
    await session?.cleanup();
  }
  assert(
    message.includes("invalid feature compatibility metadata"),
    "another feature cannot claim findbar placement",
  );
}

await runTests("FindbarPlacementLifecycle.test.mts", [
  {
    name:
      "a reloaded document detaches its scope and joins the active generation",
    fn: () => testDocumentReadmission(false),
  },
  {
    name:
      "replacement during attach ignores its late completion and admits the current document",
    fn: () => testDocumentReadmission(true),
  },
  {
    name: "signed packages update and roll back live findbar placement",
    fn: testSignedPlacementLifecycle,
  },
  {
    name: "pinned placement lifecycle owns only eligible windows",
    fn: testPlacementLifecycle,
  },
  {
    name: "corrupt findbar journal prevents evaluation and window ownership",
    fn: testCorruptJournalReopen,
  },
  {
    name: "recovery respects attempted candidates and durable stop intent",
    fn: testRecoveryEvidence,
  },
  {
    name:
      "UV-13/15 interrupted inactive commands never reinstate invalidated build health",
    fn: testInactiveRecoveryHealth,
  },
  {
    name:
      "partial findbar publication releases both windows and quarantines the failing update",
    fn: testPartialWindowPublication,
  },
  {
    name: "shutdown in either Findbar window prevents a success receipt",
    fn: testShutdownDuringPublication,
  },
  {
    name:
      "recovery must still be within budget before publishing to each Findbar window",
    fn: testRecoveryPublicationDeadline,
  },
  {
    name: "findbar publication requires room for its cleanup before notifying",
    fn: testExhaustedPlacementBudget,
  },
  {
    name: "findbar capability is reserved for its feature",
    fn: testWrongOwner,
  },
]);
