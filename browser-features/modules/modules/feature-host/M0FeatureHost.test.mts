// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  assertThrows,
  runTests,
  type TestCase,
} from "../../../chrome/test/utils/test_harness.ts";
import type { M0TestHostHandle } from "./FeatureHost.sys.mts";
import { type FixtureVersion, M0_FIXTURES } from "./M0Fixtures.sys.mts";
import type { M0Lifecycle } from "./M0ModuleHost.sys.mts";

type FeatureHostModule = typeof import("./FeatureHost.sys.mts");
const {
  M0FeatureHost,
  createFeatureHostForTests,
  createM0FeatureHostForTests,
  hasUnfinishedM0FinalizationForTests,
  isEligibleM0MainWindowForTests,
  isM0FixtureCompatibleForTests,
  m0PayloadEvaluationsForTests,
} = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/FeatureHost.sys.mjs",
) as FeatureHostModule;
type M0ModuleHostModule = typeof import("./M0ModuleHost.sys.mts");
const {
  activeM0DeadlineTimersForTests,
  M0ModuleHost,
  ResourceScope,
} = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/M0ModuleHost.sys.mjs",
) as M0ModuleHostModule;
const { BrowserWindowTracker } = ChromeUtils.importESModule(
  "resource:///modules/BrowserWindowTracker.sys.mjs",
);
const { setTimeout, clearTimeout } = ChromeUtils.importESModule(
  "resource://gre/modules/Timer.sys.mjs",
);

function within<T>(promise: Promise<T>, milliseconds: number, label: string) {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label} timed out`)),
      milliseconds,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function errorMessage(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("message" in error)) {
    return null;
  }
  return String(error.message);
}

function openTestBrowserWindow(
  features = "width=640,height=480",
  privateBrowsing = false,
): Window {
  const args = Cc["@mozilla.org/supports-string;1"].createInstance(
    Ci.nsISupportsString,
  );
  args.data = "about:blank";
  return BrowserWindowTracker.openWindow({
    args,
    features,
    remote: true,
    fission: true,
    private: privateBrowsing,
  }) as Window;
}

function openTestPopupWindow(): Window {
  const parent = Services.wm.getMostRecentWindow("navigator:browser");
  if (!parent) throw new Error("test runner browser window unavailable");
  const args = Cc["@mozilla.org/supports-string;1"].createInstance(
    Ci.nsISupportsString,
  );
  args.data = "about:blank";
  return Services.ww.openWindow(
    parent,
    "chrome://browser/content/browser.xhtml",
    "_blank",
    "chrome,popup,dialog=no,toolbar=no,menubar=no,location=no,width=640,height=480",
    args,
  ) as Window;
}

async function waitForDelayedStartup(window: Window): Promise<void> {
  if (
    (window as Window & {
      gBrowserInit?: { delayedStartupFinished?: boolean };
    }).gBrowserInit?.delayedStartupFinished
  ) return;
  await new Promise<void>((resolve, reject) => {
    let timer: number | null = null;
    const observer: nsIObserver = {
      observe: (subject: nsISupports | null) => {
        if (subject !== window) return;
        Services.obs.removeObserver(
          observer,
          "browser-delayed-startup-finished",
        );
        if (timer !== null) clearTimeout(timer);
        resolve();
      },
    };
    timer = setTimeout(() => {
      Services.obs.removeObserver(observer, "browser-delayed-startup-finished");
      reject(new Error("browser delayed startup timed out"));
    }, 30_000);
    Services.obs.addObserver(observer, "browser-delayed-startup-finished");
  });
}

async function waitForCondition(
  condition: () => boolean,
  label: string,
  milliseconds = 10_000,
): Promise<void> {
  const deadline = Date.now() + milliseconds;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`${label} timed out`);
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}

function createTestGate(): {
  entered: Promise<void>;
  wait: Promise<void>;
  enter(): void;
  release(): void;
} {
  let markEntered!: () => void;
  let releaseWait!: () => void;
  return {
    entered: new Promise<void>((resolve) => markEntered = resolve),
    wait: new Promise<void>((resolve) => releaseWait = resolve),
    enter: () => markEntered(),
    release: () => releaseWait(),
  };
}

function pendingTransactionId(
  snapshot: Readonly<Record<string, unknown>>,
): string | null {
  const pending = snapshot.pending;
  if (typeof pending !== "object" || pending === null) return null;
  const txId = (pending as { txId?: unknown }).txId;
  return typeof txId === "string" ? txId : null;
}

async function testFreshGenerationLifecycle(): Promise<void> {
  let session: M0TestHostHandle | null = null;
  try {
    session = await createM0FeatureHostForTests(true);
    const host = session.host;
    const install = await host.install("m0-install", 0, "v1");
    assertEquals(
      install.status,
      "succeeded",
      "install stores but does not run v1",
    );
    assertEquals(
      host.diagnostics.desiredEnabled,
      false,
      "install remains disabled",
    );
    assertEquals(
      host.runningLifecycleForTests,
      null,
      "install performs zero evaluation",
    );
    install.request.target = "broken";
    install.request.normalizedInput = "caller-mutation";
    install.selectedVersion = "broken";
    assertEquals(
      host.diagnostics.lastOutcome?.request.target,
      "v1",
      "initial operation result is detached from the canonical record",
    );
    assertEquals(
      host.diagnostics.lastOutcome?.selectedVersion,
      "v1",
      "outcome fields are detached from the canonical record",
    );
    const queried = host.queryOutcome("m0-install");
    assert(
      queried !== "outcome_unknown_or_expired",
      "install outcome is retained",
    );
    queried.request.target = "broken";
    assertEquals(
      host.diagnostics.lastOutcome?.request.target,
      "v1",
      "query result is detached from the canonical record",
    );

    const enableRevision = host.diagnostics.stateRevision;
    const firstEnable = host.enable("m0-enable-1", enableRevision);
    const queuedDuplicate = host.enable("m0-enable-1", enableRevision);
    const [enabled, duplicate] = await Promise.all([
      firstEnable,
      queuedDuplicate,
    ]);
    assertEquals(
      duplicate.status,
      "succeeded",
      "queued duplicate returns stored result",
    );
    assertEquals(
      enabled.status,
      "succeeded",
      "enable evaluates the selected fixture",
    );
    const first = host.runningLifecycleForTests;
    assert(first !== null, "enable starts a generation");
    assertEquals(first.health(), "v1:1", "fixture state starts fresh");
    await host.disable("m0-disable-1", host.diagnostics.stateRevision);
    assertThrows(() => first.health(), "nuked generation wrapper is inert");

    const reenabled = await host.enable(
      "m0-enable-2",
      host.diagnostics.stateRevision,
    );
    assertEquals(
      reenabled.status,
      "succeeded",
      "re-enable starts the selected fixture",
    );
    const second = host.runningLifecycleForTests;
    assert(
      second !== null && second !== first,
      "re-enable creates a fresh module instance",
    );
    assertEquals(
      second.health(),
      "v1:1",
      "same bytes have fresh mutable state",
    );
    const updated = await host.update(
      "m0-update-v2",
      host.diagnostics.stateRevision,
      "v2",
    );
    assertEquals(updated.status, "succeeded", "active update evaluates v2");
    assertEquals(
      host.runningLifecycleForTests?.health(),
      "v2:1",
      "update evaluates v2",
    );
    const repeatedUpdate = await host.update(
      "m0-update-v2-same-digest",
      host.diagnostics.stateRevision,
      "v2",
    );
    assertEquals(
      repeatedUpdate.status,
      "succeeded",
      "updating the active digest succeeds",
    );
    assertEquals(
      host.diagnostics.rollbackVersion,
      "v1",
      "same-digest update retains the distinct healthy rollback target",
    );
    assert(
      host.diagnostics.rollbackDigest !== host.diagnostics.selectedDigest,
      "same-digest update never points rollback at the selected digest",
    );
    const rolledBack = await host.rollback(
      "m0-rollback-v1",
      host.diagnostics.stateRevision,
    );
    assertEquals(
      rolledBack.status,
      "succeeded",
      "rollback requires and uses current-build proof",
    );
    assertEquals(
      host.runningLifecycleForTests?.health(),
      "v1:1",
      "rollback loads v1 fresh",
    );
    assertEquals(host.diagnostics.selectedVersion, "v1", "rollback selects v1");
    assertEquals(
      host.diagnostics.rollbackVersion,
      "v2",
      "normal rollback retains the displaced healthy selection",
    );
  } finally {
    if (session) {
      const report = await session.cleanup();
      assertEquals(
        report.errors.length,
        0,
        `test host shuts down cleanly: ${JSON.stringify(report.errors)}`,
      );
      assertEquals(report.timedOut, false, "test host cleanup completes");
    }
  }
}

async function testDisabledUpdateToRollbackKeepsDistinctTarget(): Promise<
  void
> {
  let session: M0TestHostHandle | null = null;
  try {
    session = await createM0FeatureHostForTests(true);
    session.excludeWindowsForTests();
    const host = session.host;
    await host.install("disabled-rollback-install", 0, "v1");
    await host.enable(
      "disabled-rollback-enable",
      host.diagnostics.stateRevision,
    );
    await host.update(
      "disabled-rollback-update-v2",
      host.diagnostics.stateRevision,
      "v2",
    );
    await host.disable(
      "disabled-rollback-disable",
      host.diagnostics.stateRevision,
    );
    assertEquals(host.diagnostics.selectedVersion, "v2", "v2 remains selected");
    assertEquals(host.diagnostics.rollbackVersion, "v1", "v1 is rollback");

    const evaluationsBefore = host.evaluationCountForTests;
    const updated = await host.update(
      "disabled-rollback-update-v1",
      host.diagnostics.stateRevision,
      "v1",
    );
    assertEquals(
      updated.status,
      "succeeded",
      "disabled update selects rollback v1",
    );
    assertEquals(host.diagnostics.selectedVersion, "v1", "v1 becomes selected");
    assertEquals(
      host.diagnostics.rollbackVersion,
      "v2",
      "healthy prior v2 replaces the now-selected rollback pointer",
    );
    assert(
      host.diagnostics.rollbackDigest !== host.diagnostics.selectedDigest,
      "disabled update leaves a distinct rollback digest",
    );
    assertEquals(
      host.evaluationCountForTests,
      evaluationsBefore,
      "disabled update performs no payload evaluation",
    );

    const rolledBack = await host.rollback(
      "disabled-rollback-use-v2",
      host.diagnostics.stateRevision,
    );
    assertEquals(rolledBack.status, "succeeded", "rollback selects v2");
    assertEquals(
      host.diagnostics.selectedVersion,
      "v2",
      "rollback is not a no-op",
    );
    assertEquals(
      host.diagnostics.rollbackVersion,
      null,
      "rollback consumes the pointer back to its just-selected version",
    );
    assertEquals(
      host.evaluationCountForTests,
      evaluationsBefore,
      "disabled rollback performs no payload evaluation",
    );
  } finally {
    if (session) await finishTestHosts(session);
  }
}

async function testResourceScopeRevocation(): Promise<void> {
  const scope = new ResourceScope();
  const disposed: string[] = [];
  const old = scope.register(() => {
    disposed.push("old");
  });
  scope.revoke();
  let rejected = false;
  try {
    scope.register(() => {
      disposed.push("new");
    });
  } catch {
    rejected = true;
  }
  assert(rejected, "revoked scope rejects new registrations");
  await Promise.all([old.dispose(), old.dispose(), scope.disposeAll(100)]);
  assertEquals(disposed.join(","), "old", "cleanup handle is idempotent");
  const reentrantScope = new ResourceScope();
  let selfHandle: { dispose(): Promise<void> } | null = null;
  selfHandle = reentrantScope.register(async () => {
    disposed.push("self");
    await selfHandle?.dispose();
  });
  const report = await reentrantScope.disposeAll(100);
  assertEquals(
    report.errors.length,
    0,
    "reentrant self-disposal is a non-awaiting no-op",
  );
  assertEquals(disposed.join(","), "old,self", "reentrant cleanup runs once");
  const nestedScope = new ResourceScope();
  nestedScope.child("window").register(() => {});
  assertEquals(
    nestedScope.resourceCount,
    1,
    "resource count includes children",
  );
  assertEquals(nestedScope.childCount, 1, "child count includes nested scopes");
  await nestedScope.disposeAll(100);
  const delayedScope = new ResourceScope();
  const delayedControl: { finish?: () => void } = {};
  const delayed = delayedScope.register(() =>
    new Promise<void>((resolve) => {
      delayedControl.finish = resolve;
    })
  );
  const delayedDisposal = delayed.dispose();
  const timerBaseline = activeM0DeadlineTimersForTests();
  const timeoutReport = await delayedScope.disposeAll(1);
  assertEquals(
    timeoutReport.timedOut,
    true,
    "drain reports pending manual disposal",
  );
  assert(
    timeoutReport.errors.some((error) =>
      error.includes("resource cleanup deadline")
    ),
    "drain reports its deadline instead of clean success",
  );
  assertEquals(
    activeM0DeadlineTimersForTests(),
    timerBaseline,
    "resource deadline timer is cleared after timeout",
  );
  delayedControl.finish?.();
  await delayedDisposal;
  const failedScope = new ResourceScope();
  const manuallyFailing = failedScope.register(() => {
    throw new Error("manual disposer failure");
  });
  let manualFailureObserved = false;
  try {
    await manuallyFailing.dispose();
  } catch {
    manualFailureObserved = true;
  }
  assert(manualFailureObserved, "manual disposer rejects on cleanup failure");
  const failedDrain = await failedScope.disposeAll(100);
  assert(
    failedDrain.errors.some((error) =>
      error.includes("manual disposer failure")
    ),
    "drain includes prior manual disposal failures",
  );

  const concurrentScope = new ResourceScope();
  let startCleanup!: () => void;
  let finishCleanup!: () => void;
  const started = new Promise<void>((resolve) => startCleanup = resolve);
  const finished = new Promise<void>((resolve) => finishCleanup = resolve);
  let releaseCleanup!: () => void;
  const cleanupGate = new Promise<void>((resolve) => releaseCleanup = resolve);
  const concurrentHandle = concurrentScope.register(async () => {
    startCleanup();
    await cleanupGate;
    finishCleanup();
    throw new Error("concurrent manual disposal failure");
  });
  const originalDisposal = concurrentHandle.dispose().catch(() => {});
  await started;
  let drainSettled = false;
  const concurrentDrain = concurrentScope.disposeAll(100).then((value) => {
    drainSettled = true;
    return value;
  });
  await Promise.resolve();
  assert(!drainSettled, "root drain awaits the original manual disposal");
  releaseCleanup();
  await finished;
  const concurrentReport = await concurrentDrain;
  await originalDisposal;
  assert(
    concurrentReport.errors.some((error) =>
      error.includes("concurrent manual disposal failure")
    ),
    "root drain reports concurrent manual disposal failure",
  );

  const failedChildRoot = new ResourceScope();
  failedChildRoot.child("closed").register(() => {
    throw new Error("closed child cleanup failure");
  });
  const childReport = await failedChildRoot.disposeChild("closed", 100);
  assert(
    childReport.errors.some((error) =>
      error.includes("closed child cleanup failure")
    ),
    "child disposal reports its failure",
  );
  const failedChildDrain = await failedChildRoot.disposeAll(100);
  assert(
    failedChildDrain.errors.some((error) =>
      error.includes("closed child cleanup failure")
    ),
    "root retains completed child disposal failures",
  );

  const pendingChildRoot = new ResourceScope();
  let startChildCleanup!: () => void;
  let finishChildCleanup!: () => void;
  let releaseChildCleanup!: () => void;
  const childStarted = new Promise<void>((resolve) =>
    startChildCleanup = resolve
  );
  const childFinished = new Promise<void>((resolve) =>
    finishChildCleanup = resolve
  );
  const childCleanupGate = new Promise<void>((resolve) => {
    releaseChildCleanup = resolve;
  });
  pendingChildRoot.child("pending").register(async () => {
    startChildCleanup();
    await childCleanupGate;
    finishChildCleanup();
  });
  const childTimeoutPromise = pendingChildRoot.disposeChild("pending", 5);
  await childStarted;
  const childTimeout = await childTimeoutPromise;
  assertEquals(childTimeout.timedOut, true, "child timeout is reported");
  assertEquals(
    pendingChildRoot.childCount,
    1,
    "a timed-out pending child remains counted",
  );
  const pendingChildDrain = await pendingChildRoot.disposeAll(100);
  assertEquals(pendingChildDrain.timedOut, true, "root retains child timeout");
  releaseChildCleanup();
  await childFinished;
  await waitForCondition(
    () => pendingChildRoot.childCount === 0,
    "pending child cleanup settles",
  );
}

async function testFailedEnableKeepsDisabledSelection(): Promise<void> {
  let session: M0TestHostHandle | null = null;
  try {
    session = await createM0FeatureHostForTests(true);
    const host = session.host;
    await host.install("m0-broken-install", 0, "broken");
    assertEquals(
      host.lastActivationFailureForTests,
      null,
      "no activation attempted",
    );
    const failed = await host.enable(
      "m0-broken-enable",
      host.diagnostics.stateRevision,
    );
    assertEquals(
      failed.status,
      "failed_restored",
      `broken fixture is rejected: ${host.diagnostics.blockedReason ?? "none"}`,
    );
    assertEquals(
      host.lastActivationFailureForTests,
      "other",
      "restored enable retains only a local category",
    );
    assert(
      !JSON.stringify(host.diagnostics).includes("M0 broken fixture"),
      "no feature message in the journal",
    );
    assertEquals(
      host.diagnostics.desiredEnabled,
      false,
      "failed enable stays disabled",
    );
    assertEquals(
      host.diagnostics.selectedVersion,
      "broken",
      "selection is preserved",
    );
    assertEquals(
      host.runningLifecycleForTests,
      null,
      "failed fixture is not retained",
    );
  } finally {
    if (session) {
      const report = await session.cleanup();
      assertEquals(
        report.errors.length,
        0,
        `failed enable host shuts down cleanly: ${
          JSON.stringify(report.errors)
        }`,
      );
      assertEquals(report.timedOut, false, "failed enable cleanup completes");
    }
  }
}

function testWindowEligibilityAndFinalizationGuard(): void {
  assert(
    isEligibleM0MainWindowForTests("navigator:browser", true, false, false),
    "visible, non-private browser main window is eligible",
  );
  assert(
    !isEligibleM0MainWindowForTests("navigator:browser", false, false, false),
    "hidden-toolbar browser popup is excluded",
  );
  assert(
    !isEligibleM0MainWindowForTests("navigator:browser", true, false, true),
    "web panel is excluded",
  );
  assert(
    !isEligibleM0MainWindowForTests("navigator:browser", true, true, false),
    "private window is excluded",
  );
  assert(
    !isEligibleM0MainWindowForTests("navigator:popup", true, false, false),
    "non-browser popup is excluded",
  );
  assert(
    hasUnfinishedM0FinalizationForTests("tx", null, null, "tx"),
    "pending transaction is unfinished",
  );
  assert(
    hasUnfinishedM0FinalizationForTests(null, "tx", "pending", "tx"),
    "pending outcome is unfinished",
  );
  assert(
    !hasUnfinishedM0FinalizationForTests(null, "tx", "succeeded", "tx"),
    "durable success is preserved during finalization failure",
  );
  assert(
    !hasUnfinishedM0FinalizationForTests(null, "tx", "failed_restored", "tx"),
    "durable restoration is preserved during finalization failure",
  );
  assert(
    !hasUnfinishedM0FinalizationForTests("tx", "tx", "succeeded", "tx"),
    "terminal success takes precedence over stale pending metadata",
  );
  assert(
    !hasUnfinishedM0FinalizationForTests("tx", "tx", "failed_restored", "tx"),
    "terminal restoration takes precedence over stale pending metadata",
  );
}

async function testSingletonInitializationWaitsForOpen(): Promise<void> {
  const suffix = Services.uuid.generateUUID().toString().replace(/[{}]/g, "")
    .toLowerCase();
  const root = PathUtils.join(
    PathUtils.profileDir,
    "floorp-hotfix-m0-tests",
    `m0-${suffix}`,
  );
  const [first, second] = await Promise.all([
    createM0FeatureHostForTests(true, root),
    createM0FeatureHostForTests(true, root),
  ]);
  assert(first.host === second.host, "concurrent open calls share one owner");
  assertEquals(
    first.host.diagnostics.stateRevision,
    0,
    "open resolves after record load",
  );
  const report = await first.cleanup();
  assertEquals(
    report.errors.length,
    0,
    "singleton test host shuts down cleanly",
  );
}

async function testShutdownRejectsQueuedOperations(): Promise<void> {
  let session: M0TestHostHandle | null = null;
  try {
    session = await createM0FeatureHostForTests(true);
    const host = session.host;
    await host.install("m0-shutdown-install", 0, "v1");
    const revision = host.diagnostics.stateRevision;
    const rollback = host.rollback("m0-shutdown-rollback", revision);
    const enable = host.enable("m0-shutdown-enable", revision);
    const shutdown = host.shutdown();
    const results = await Promise.allSettled([rollback, enable]);
    const resultsText = results.map((result) =>
      result.status === "rejected" ? String(result.reason) : "fulfilled"
    ).join(", ");
    assert(
      results.every((result) =>
        result.status === "rejected" &&
        errorMessage(result.reason) === "M0 host closed"
      ),
      `dequeued operations reject after shutdown starts: ${resultsText}`,
    );
    const report = await shutdown;
    assertEquals(report.errors.length, 0, "queued shutdown drains cleanly");
    assertEquals(
      host.runningLifecycleForTests,
      null,
      "shutdown did not activate queued work",
    );
  } finally {
    if (session) await session.cleanup();
  }
}

async function testPreparedWriteFailurePreservesActiveWindowMap(): Promise<
  void
> {
  let session: M0TestHostHandle | null = null;
  try {
    session = await createM0FeatureHostForTests(true);
    const host = session.host;
    await host.install("m0-w0-install", 0, "v1");
    await host.enable("m0-w0-enable", host.diagnostics.stateRevision);
    const original = host.runningLifecycleForTests;
    assert(original !== null, "v1 is active before failed prepare");
    const windowsBefore = host.windowIdsForTests;
    assert(
      windowsBefore.length > 0,
      "native test captures an eligible main window",
    );
    const recordPath = PathUtils.join(session.root, "state.json");
    await IOUtils.remove(recordPath);
    await IOUtils.makeDirectory(recordPath, { permissions: 0o700 });
    const failed = await host.update(
      "m0-w0-failed-prepare",
      host.diagnostics.stateRevision,
      "v2",
    );
    assertEquals(
      failed.status,
      "storage_failed",
      "failed PREPARED write is reported",
    );
    assert(
      host.runningLifecycleForTests === original,
      "old generation remains active",
    );
    assertEquals(original.health(), "v1:1", "old generation remains usable");
    assertEquals(host.recoveryStatus, "active", "no ambiguous write began");
    assertEquals(
      (await IOUtils.stat(recordPath)).type,
      "directory",
      "an unexpected target is not replaced",
    );
    assert(
      !await IOUtils.exists(recordPath + ".tmp"),
      "invalid destination refused before staging bytes",
    );
    assertEquals(
      host.windowIdsForTests.join("|"),
      windowsBefore.join("|"),
      "failed PREPARED write leaves old broker window IDs unchanged",
    );
  } finally {
    if (session) await session.cleanup();
  }
}

async function testNativeFiftyUpdatesStayBounded(): Promise<void> {
  let session: M0TestHostHandle | null = null;
  try {
    session = await createM0FeatureHostForTests(true);
    const host = session.host;
    await host.install("m0-50-install", 0, "v1");
    await host.enable("m0-50-enable", host.diagnostics.stateRevision);
    const baseline = host.runningScopeDiagnosticsForTests;
    assert(baseline.resources > 0, "native window resources are tracked");
    assertEquals(
      baseline.pendingTasks,
      0,
      "active generation has no pending tasks",
    );
    const timerBaseline = activeM0DeadlineTimersForTests();
    for (let cycle = 0; cycle < 50; cycle += 1) {
      const previous = host.runningLifecycleForTests;
      assert(previous !== null, "generation is active before each update");
      const target = cycle % 2 === 0 ? "v2" : "v1";
      const result = await host.update(
        `m0-50-update-${cycle}`,
        host.diagnostics.stateRevision,
        target,
      );
      assertEquals(
        result.status,
        "succeeded",
        `update ${cycle} succeeds; blockedReason=${
          host.diagnostics.blockedReason ?? "none"
        }`,
      );
      assertThrows(
        () => previous.health(),
        `update ${cycle} revokes prior wrapper`,
      );
      const current = host.runningLifecycleForTests;
      assert(current !== null, `update ${cycle} leaves a generation active`);
      assertEquals(
        current.health(),
        `${target}:1`,
        `update ${cycle} has fresh state`,
      );
      const diagnostics = host.runningScopeDiagnosticsForTests;
      assertEquals(
        diagnostics.resources,
        baseline.resources,
        "resource count stays bounded",
      );
      assertEquals(
        diagnostics.childScopes,
        baseline.childScopes,
        "window scopes stay bounded",
      );
      assertEquals(
        diagnostics.tasks,
        baseline.tasks,
        "managed task count stays bounded",
      );
      assertEquals(
        diagnostics.pendingTasks,
        baseline.pendingTasks,
        "pending managed tasks stay bounded",
      );
      assertEquals(
        diagnostics.observedTaskRejections,
        baseline.observedTaskRejections,
        "observed task rejections stay bounded",
      );
      assertEquals(
        diagnostics.taskFailures,
        baseline.taskFailures,
        "task failures stay bounded",
      );
      assertEquals(
        activeM0DeadlineTimersForTests(),
        timerBaseline,
        "lifecycle/disposal timers do not accumulate",
      );
    }
    const last = host.runningLifecycleForTests;
    assert(last !== null, "final generation remains active");
    await host.disable("m0-50-disable", host.diagnostics.stateRevision);
    assertThrows(() => last.health(), "disable revokes the final wrapper");
    assertEquals(
      host.runningScopeDiagnosticsForTests.resources,
      0,
      "disable drains resources",
    );
    assertEquals(
      host.runningScopeDiagnosticsForTests.pendingTasks,
      0,
      "disable drains managed tasks",
    );
    assertEquals(
      activeM0DeadlineTimersForTests(),
      timerBaseline,
      "disable clears timers",
    );
  } finally {
    if (session) {
      const host = session.host;
      const report = await session.cleanup();
      assertEquals(
        report.errors.length,
        0,
        `50-update host shuts down cleanly: ${JSON.stringify(report.errors)}`,
      );
      assertEquals(report.timedOut, false, "50-update cleanup completes");
      assertEquals(
        host.windowLifecycleDiagnosticsForTests.observers,
        false,
        "50-update shutdown removes window observers",
      );
      assertEquals(
        host.windowLifecycleDiagnosticsForTests.tracked,
        0,
        "50-update shutdown releases browser windows",
      );
      assertEquals(
        host.windowLifecycleDiagnosticsForTests.admissionTasks,
        0,
        "50-update shutdown drains admission callbacks",
      );
      assertEquals(
        host.windowLifecycleDiagnosticsForTests.readyWaiters,
        0,
        "50-update shutdown clears readiness waiters",
      );
    }
  }
}

async function testPendingRequestRetryReturnsRecordedOutcome(): Promise<void> {
  let session: M0TestHostHandle | null = null;
  const gate = createTestGate();
  const txId = "pending-identical-retry";
  let writes = 0;
  let held = false;
  let operation: Promise<unknown> | null = null;
  try {
    session = await createM0FeatureHostForTests(
      true,
      undefined,
      false,
      undefined,
      {
        afterDurableWriteForTests: (snapshot) => {
          writes += 1;
          if (!held && pendingTransactionId(snapshot) === txId) {
            held = true;
            gate.enter();
            return gate.wait;
          }
          return Promise.resolve();
        },
      },
    );
    const host = session.host;
    const revision = host.diagnostics.stateRevision;
    const evaluations = host.evaluationCountForTests;
    const pendingOperation = host.install(txId, revision, "v1");
    operation = pendingOperation;
    void pendingOperation.catch(() => {});
    await within(gate.entered, 10_000, "pending request write gate");

    const writesAtPending = writes;
    const original = {
      featureId: host.diagnostics.featureId,
      op: "install" as const,
      expectedRevision: revision,
      target: "v1",
    };
    const inquiry = host.retryExisting(txId, original);
    assert(inquiry !== "outcome_unknown_or_expired", "pending write is known");
    assertEquals(inquiry.status, "pending", "inquiry cannot claim success");
    assertThrows(
      () => host.retryExisting(txId, { ...original, target: "v2" }),
      "a different pending request cannot claim the original outcome",
    );
    const retry = await host.install(txId, revision, "v1");
    assertEquals(retry.status, "pending", "identical retry returns pending");
    assertEquals(
      JSON.stringify(retry.request),
      JSON.stringify(operationRequest("install", revision, "v1")),
      "pending retry returns the recorded request descriptor",
    );
    assertEquals(writes, writesAtPending, "pending retry performs no writes");
    assertEquals(
      host.evaluationCountForTests,
      evaluations,
      "pending retry performs no evaluation",
    );

    gate.release();
    const terminal = await pendingOperation;
    assertEquals(terminal.status, "succeeded", "original install completes");
  } finally {
    gate.release();
    if (operation) await Promise.allSettled([operation]);
    if (session) await finishTestHosts(session);
  }
}

async function testTxIdDescriptorConflictPrecedesStaleRevision(): Promise<
  void
> {
  let session: M0TestHostHandle | null = null;
  let writes = 0;
  try {
    session = await createM0FeatureHostForTests(
      true,
      undefined,
      false,
      undefined,
      {
        afterDurableWriteForTests: () => {
          writes += 1;
          return Promise.resolve();
        },
      },
    );
    const host = session.host;
    const installed = await host.install("descriptor-conflict", 0, "v1");
    assertEquals(installed.status, "succeeded", "initial request succeeds");
    const revision = host.diagnostics.stateRevision;
    const writesBeforeConflict = writes;
    const evaluationsBeforeConflict = host.evaluationCountForTests;
    const conflict = await host.update("descriptor-conflict", 0, "v2").then(
      () => null,
      (error: unknown) => errorMessage(error),
    );
    assertEquals(
      conflict,
      "transaction ID payload conflict",
      "full descriptor conflict is reported before stale revision",
    );
    assertEquals(
      host.diagnostics.stateRevision,
      revision,
      "conflicting descriptor leaves revision unchanged",
    );
    assertEquals(writes, writesBeforeConflict, "conflict performs no writes");
    assertEquals(
      host.evaluationCountForTests,
      evaluationsBeforeConflict,
      "conflict performs no evaluation",
    );
  } finally {
    if (session) await finishTestHosts(session);
  }
}

async function testTerminalReplayIsDetachedAfterRevisionAdvance(): Promise<
  void
> {
  let session: M0TestHostHandle | null = null;
  let writes = 0;
  try {
    session = await createM0FeatureHostForTests(
      true,
      undefined,
      false,
      undefined,
      {
        afterDurableWriteForTests: () => {
          writes += 1;
          return Promise.resolve();
        },
      },
    );
    const host = session.host;
    const txId = "terminal-lost-response";
    const initial = await host.install(txId, 0, "v1");
    assertEquals(initial.status, "succeeded", "initial request succeeds");
    initial.request.expectedRevision = 99;
    initial.request.target = "broken";
    initial.request.normalizedInput = "caller mutation";
    initial.selectedVersion = "broken";

    const advance = await host.update(
      "terminal-replay-advance",
      host.diagnostics.stateRevision,
      "v2",
    );
    assertEquals(
      advance.status,
      "succeeded",
      "later request advances revision",
    );
    const replayRevision = host.diagnostics.stateRevision;
    const writesBeforeReplay = writes;
    const evaluationsBeforeReplay = host.evaluationCountForTests;
    const expectedRequest = JSON.stringify(
      operationRequest("install", 0, "v1"),
    );

    const replay = await host.install(txId, 0, "v1");
    assertEquals(replay.status, "succeeded", "terminal request is replayed");
    assertEquals(
      JSON.stringify(replay.request),
      expectedRequest,
      "replay returns the original detached descriptor",
    );
    assertEquals(
      replay.selectedVersion,
      "v1",
      "replay returns stored selection",
    );
    assertEquals(
      host.diagnostics.stateRevision,
      replayRevision,
      "stale original revision does not execute the replay",
    );
    assertEquals(writes, writesBeforeReplay, "replay performs no writes");
    assertEquals(
      host.evaluationCountForTests,
      evaluationsBeforeReplay,
      "replay performs no evaluation",
    );

    replay.request.target = "broken";
    replay.request.expectedRevision = 100;
    const queried = host.retryExisting(txId);
    assert(
      queried !== "outcome_unknown_or_expired",
      "terminal result is retained",
    );
    assertEquals(
      JSON.stringify(queried.request),
      expectedRequest,
      "mutating replay request cannot change stored descriptor",
    );
    queried.request.normalizedInput = "query mutation";
    const replayAgain = await host.install(txId, 0, "v1");
    assertEquals(
      replayAgain.status,
      "succeeded",
      "descriptor matching is unchanged",
    );
    assertEquals(
      JSON.stringify(replayAgain.request),
      expectedRequest,
      "subsequent replay remains detached from caller mutations",
    );
    assertEquals(
      writes,
      writesBeforeReplay,
      "repeated replay performs no writes",
    );
    assertEquals(
      host.evaluationCountForTests,
      evaluationsBeforeReplay,
      "repeated replay performs no evaluation",
    );
  } finally {
    if (session) await finishTestHosts(session);
  }
}

async function testQueuedRequestsRecheckExpectedRevision(): Promise<void> {
  let session: M0TestHostHandle | null = null;
  let writes = 0;
  try {
    session = await createM0FeatureHostForTests(
      true,
      undefined,
      false,
      undefined,
      {
        afterDurableWriteForTests: () => {
          writes += 1;
          return Promise.resolve();
        },
      },
    );
    const host = session.host;
    const revision = host.diagnostics.stateRevision;
    const writesBefore = writes;
    const first = host.install("same-revision-first", revision, "v1");
    const later = host.update("same-revision-later", revision, "v2");
    const [firstResult, laterResult] = await Promise.allSettled([first, later]);
    if (firstResult.status !== "fulfilled") {
      throw new Error(
        `first admitted request failed: ${String(firstResult.reason)}`,
      );
    }
    assertEquals(
      firstResult.value.status,
      "succeeded",
      "first request succeeds",
    );
    if (laterResult.status !== "rejected") {
      throw new Error("later admitted request unexpectedly succeeded");
    }
    assertEquals(
      errorMessage(laterResult.reason),
      "stale_revision",
      "later request rechecks revision when dequeued",
    );
    assertEquals(
      host.diagnostics.stateRevision,
      revision + 2,
      "only first request advances the journal",
    );
    assertEquals(writes - writesBefore, 2, "stale request performs no writes");
  } finally {
    if (session) await finishTestHosts(session);
  }
}

async function testBoundedQueueReturnsBusyWhileHeld(): Promise<void> {
  let session: M0TestHostHandle | null = null;
  const gate = createTestGate();
  const activeTxId = "bounded-queue-active";
  let writes = 0;
  let held = false;
  let activeOperation: Promise<unknown> | null = null;
  const queuedOperations: Promise<unknown>[] = [];
  try {
    session = await createM0FeatureHostForTests(
      true,
      undefined,
      false,
      undefined,
      {
        afterDurableWriteForTests: (snapshot) => {
          writes += 1;
          if (!held && pendingTransactionId(snapshot) === activeTxId) {
            held = true;
            gate.enter();
            return gate.wait;
          }
          return Promise.resolve();
        },
      },
    );
    const host = session.host;
    const active = host.install(
      activeTxId,
      host.diagnostics.stateRevision,
      "v1",
    );
    activeOperation = active;
    void active.catch(() => {});
    await within(gate.entered, 10_000, "bounded queue write gate");

    const revision = host.diagnostics.stateRevision;
    const writesAtGate = writes;
    for (let index = 0; index < 15; index += 1) {
      queuedOperations.push(
        host.update(`bounded-queue-${index}`, revision, "v2"),
      );
    }
    const overflow = host.update("bounded-queue-overflow", revision, "v2").then(
      () => "fulfilled",
      (error: unknown) => errorMessage(error),
    );
    const settled = Promise.allSettled([active, ...queuedOperations]);
    assertEquals(await overflow, "busy", "queue rejects overflow as busy");
    assertEquals(
      writes,
      writesAtGate,
      "busy admission performs no journal write",
    );

    gate.release();
    const results = await settled;
    if (results[0]?.status !== "fulfilled") {
      throw new Error("held request failed before queue drained");
    }
    assertEquals(
      (results[0].value as { status: string }).status,
      "succeeded",
      "held request completes after release",
    );
    for (const result of results.slice(1)) {
      if (result.status !== "rejected") {
        throw new Error("queued request unexpectedly executed");
      }
      assertEquals(
        errorMessage(result.reason),
        "stale_revision",
        "queued request rechecks revision after the held write",
      );
    }
    assertEquals(
      writes,
      writesAtGate + 1,
      "only held request writes terminal state",
    );
    assertEquals(
      host.evaluationCountForTests,
      0,
      "held install and stale queued requests do not evaluate payloads",
    );
  } finally {
    gate.release();
    if (activeOperation) {
      await Promise.allSettled([activeOperation, ...queuedOperations]);
    }
    if (session) await finishTestHosts(session);
  }
}

// UV-18. Hold the writer at a real durable boundary. A stop at PREPARED
// becomes stale when enable completes. At its terminal write the revision
// is stable, so the stop must win over all waiting updates.
export async function testDisableWithSaturatedQueue(): Promise<void> {
  for (const atTerminal of [true, false]) {
    let session: M0TestHostHandle | null = null;
    const gate = createTestGate();
    const enableId = "uv18-enable";
    const stopId = "uv18-disable";
    let writes = 0;
    const status = (operation: Promise<{ status: string }>) =>
      operation.then((outcome) => outcome.status, errorMessage);
    try {
      session = await createM0FeatureHostForTests(
        true,
        undefined,
        false,
        undefined,
        {
          afterDurableWriteForTests(snapshot) {
            writes++;
            const outcome = snapshot.lastOutcome as JsonRecord | null;
            const boundary = atTerminal
              ? outcome?.txId === enableId && outcome.status === "succeeded" &&
                snapshot.pending === null
              : pendingTransactionId(snapshot) === enableId;
            if (!boundary) return Promise.resolve();
            gate.enter();
            return gate.wait;
          },
        },
      );
      session.excludeWindowsForTests();
      const { host } = session;
      await host.install("uv18-install", 0, "v1");
      const active = status(
        host.enable(enableId, host.diagnostics.stateRevision),
      );
      await within(gate.entered, 10_000, "held enable write");
      const revision = host.diagnostics.stateRevision;
      const updates = Array.from(
        { length: 15 },
        (_, index) =>
          status(host.update(`uv18-update-${index}`, revision, "v2")),
      );
      const extraUpdate = status(host.update("uv18-overflow", revision, "v2"));
      const stop = status(host.disable(stopId, revision));
      const duplicate = status(host.disable(stopId, revision));
      const extraStop = status(host.disable("uv18-stop-overflow", revision));
      const conflict = status(host.disable("uv18-update-0", revision));
      const overflow = await within(
        Promise.all([extraUpdate, extraStop, conflict]),
        10_000,
        "bounded admission under load",
      );
      assertEquals(overflow[0], "busy", "normal admission stays bounded");
      assertEquals(overflow[1], "busy", "stop admission stays bounded");
      assertEquals(writes, revision, "no concurrent journal writes");
      gate.release();

      assertEquals(await active, "succeeded", "active write finishes first");
      const expected = atTerminal ? "succeeded" : "stale_revision";
      assertEquals(
        await within(stop, 10_000, "reserved stop"),
        expected,
        "stop admission and revision check",
      );
      assertEquals(
        await duplicate,
        expected,
        "identical stop never executes twice",
      );
      assertEquals(
        overflow[2],
        "transaction ID payload conflict",
        "stop cannot take a queued transaction ID",
      );
      for (const update of updates) {
        assertEquals(
          await update,
          "stale_revision",
          "queued updates recheck the revision",
        );
      }
      assertEquals(host.evaluationCountForTests, 1, "only enable evaluated");
      assertEquals(host.diagnostics.selectedVersion, "v1", "no replacement");
      if (atTerminal) {
        assertEquals(writes, revision + 2, "one disable transaction");
        assertEquals(host.recoveryStatus, "disabled", "stop is durable");
        assertEquals(host.runningLifecycleForTests, null, "runtime released");
      } else {
        assertEquals(host.recoveryStatus, "active", "stale stop is inert");
        assertEquals(
          await status(host.disable(stopId, host.diagnostics.stateRevision)),
          "succeeded",
          "stop can be retried with the current revision",
        );
      }
    } finally {
      gate.release();
      if (session) await finishTestHosts(session);
    }
  }
}

async function testOutcomeRetentionSurvivesReopenAndEvictsOldEntries(): Promise<
  void
> {
  let first: M0TestHostHandle | null = null;
  let reopened: M0TestHostHandle | null = null;
  let writes = 0;
  const testOptions = {
    afterDurableWriteForTests: () => {
      writes += 1;
      return Promise.resolve();
    },
  };
  try {
    first = await createM0FeatureHostForTests(
      true,
      undefined,
      false,
      undefined,
      testOptions,
    );
    const host = first.host;
    const initialRevision = host.diagnostics.stateRevision;
    const initialWrites = writes;
    const initialEvaluations = m0PayloadEvaluationsForTests();
    const install = await host.install(
      "retention-install",
      initialRevision,
      "v1",
    );
    assertEquals(
      install.status,
      "succeeded",
      "initial disabled install succeeds",
    );
    for (let index = 1; index <= 34; index += 1) {
      const target: FixtureVersion = index % 2 === 1 ? "v2" : "v1";
      const result = await host.update(
        `retention-update-${index}`,
        host.diagnostics.stateRevision,
        target,
      );
      assertEquals(
        result.status,
        "succeeded",
        `disabled pointer update ${index} succeeds`,
      );
    }
    assertEquals(
      host.diagnostics.stateRevision - initialRevision,
      70,
      "35 pointer-only requests emit their real pending and terminal writes",
    );
    assertEquals(
      writes - initialWrites,
      70,
      "durable observer sees both writes for every pointer-only request",
    );
    assertEquals(
      m0PayloadEvaluationsForTests(),
      initialEvaluations,
      "disabled pointer updates perform no payload evaluation",
    );
    assertEquals(
      host.diagnostics.recentOutcomes.length,
      32,
      "only the bounded archived history is retained",
    );
    assertEquals(
      host.diagnostics.recentOutcomes[0]?.txId,
      "retention-update-2",
      "oldest retained archive is naturally selected by the limit",
    );
    assertEquals(
      host.diagnostics.recentOutcomes[31]?.txId,
      "retention-update-33",
      "newest archived outcome precedes lastOutcome",
    );
    assertEquals(
      host.diagnostics.lastOutcome?.txId,
      "retention-update-34",
      "lastOutcome is retained separately from the 32-entry archive",
    );
    const persisted = await IOUtils.readJSON(
      PathUtils.join(first.root, "state.json"),
    ) as JsonRecord;
    const persistedRecent = persisted.recentOutcomes as JsonRecord[];
    assertEquals(
      persistedRecent.length,
      32,
      "journal stores 32 archived outcomes",
    );
    assertEquals(
      (persistedRecent[0] as JsonRecord).txId,
      "retention-update-2",
      "journal stores natural oldest retained outcome",
    );
    assertEquals(
      (persisted.lastOutcome as JsonRecord).txId,
      "retention-update-34",
      "journal stores latest outcome separately",
    );

    const root = first.root;
    const retainedRevision = host.diagnostics.stateRevision;
    const shutdown = await first.shutdownForRestartForTests();
    assertEquals(
      shutdown.errors.length,
      0,
      "retention host shuts down cleanly",
    );
    assertEquals(shutdown.timedOut, false, "retention host shutdown completes");
    reopened = await createM0FeatureHostForTests(
      true,
      root,
      true,
      undefined,
      testOptions,
    );
    assertEquals(
      reopened.host.diagnostics.stateRevision,
      retainedRevision,
      "state revision survives reopen",
    );
    assertEquals(
      reopened.host.diagnostics.recentOutcomes.length,
      32,
      "32 archived outcomes survive reopen",
    );
    assertEquals(
      reopened.host.diagnostics.recentOutcomes[0]?.txId,
      "retention-update-2",
      "archive bounds survive reopen exactly",
    );
    assertEquals(
      reopened.host.diagnostics.lastOutcome?.txId,
      "retention-update-34",
      "lastOutcome survives reopen",
    );
    assertEquals(
      reopened.host.retryExisting("retention-install"),
      "outcome_unknown_or_expired",
      "evicted install retry is unknown",
    );
    assertEquals(
      reopened.host.retryExisting("retention-update-1"),
      "outcome_unknown_or_expired",
      "evicted first update retry is unknown",
    );
    const oldestRetained = reopened.host.retryExisting("retention-update-2");
    assert(
      oldestRetained !== "outcome_unknown_or_expired",
      "oldest retained archive remains queryable",
    );
    assertEquals(
      oldestRetained.txId,
      "retention-update-2",
      "oldest retained tx matches",
    );
    const latestRetained = reopened.host.retryExisting("retention-update-34");
    assert(
      latestRetained !== "outcome_unknown_or_expired",
      "lastOutcome remains queryable",
    );
    assertEquals(
      latestRetained.txId,
      "retention-update-34",
      "latest tx matches",
    );

    const writesBeforeUnknown = writes;
    const revisionBeforeUnknown = reopened.host.diagnostics.stateRevision;
    const evaluationsBeforeUnknown = m0PayloadEvaluationsForTests();
    // UV-19. Reconcile the original request after losing the response.
    // Each disabled update above advances the revision by exactly two.
    const current = reopened.host;
    const original = {
      featureId: current.diagnostics.featureId,
      op: "update" as const,
      expectedRevision: initialRevision + 6,
      target: "v2",
    };
    // Also exercise the mutation entry point after reconnecting. A retained
    // request must replay before revision validation. An evicted request
    // cannot be resubmitted with its original stale revision.
    const journal = PathUtils.join(root, "state.json");
    const beforeReplay = await IOUtils.readUTF8(journal);
    const submit = (index: number, revision: number, target: FixtureVersion) =>
      current.update(`retention-update-${index}`, revision, target);
    const [exact, changed, expired] = await Promise.allSettled([
      submit(3, original.expectedRevision, "v2"),
      submit(3, original.expectedRevision, "v1"),
      submit(1, initialRevision + 2, "v2"),
    ]);
    assert(
      exact.status === "fulfilled" && exact.value.status === "succeeded" &&
        exact.value.selectedVersion === "v2",
      "retained update returns its original success after reopen",
    );
    assert(
      changed.status === "rejected" &&
        errorMessage(changed.reason) === "transaction ID payload conflict",
      "changed target cannot borrow a retained result",
    );
    assert(
      expired.status === "rejected" &&
        errorMessage(expired.reason) === "stale_revision",
      "evicted request cannot overwrite the current selection",
    );
    assertEquals(
      await IOUtils.readUTF8(journal),
      beforeReplay,
      "replaying updates preserves the exact journal bytes",
    );
    const replay = current.retryExisting("retention-update-3", original);
    assert(replay !== "outcome_unknown_or_expired", "retained exact replay");
    assertEquals(replay.status, "succeeded", "retained result after restart");
    assertEquals(
      replay.selectedVersion,
      "v2",
      "returns the original selection",
    );
    assertEquals(
      current.diagnostics.selectedVersion,
      "v1",
      "current selection is untouched",
    );
    for (
      const conflict of [
        { ...original, target: "v1" },
        { ...original, expectedRevision: revisionBeforeUnknown },
        { ...original, op: "install" as const },
        { ...original, featureId: "another-feature" },
      ]
    ) {
      assertThrows(
        () => current.retryExisting("retention-update-3", conflict),
        "an unrelated result must never be reported as an exact replay",
      );
    }
    for (
      const expectedRevision of [initialRevision + 2, revisionBeforeUnknown]
    ) {
      assertEquals(
        current.retryExisting("retention-update-1", {
          ...original,
          expectedRevision,
        }),
        "outcome_unknown_or_expired",
        "an evicted ID never authorizes another update, even at the current revision",
      );
    }
    assertEquals(
      current.diagnostics.stateRevision,
      revisionBeforeUnknown,
      "inquiries do not change state",
    );
    assertEquals(
      reopened.host.retryExisting("retention-install"),
      "outcome_unknown_or_expired",
      "expired retry returns unknown",
    );
    assertEquals(
      writes,
      writesBeforeUnknown,
      "unknown retry performs no writes",
    );
    assertEquals(
      m0PayloadEvaluationsForTests(),
      evaluationsBeforeUnknown,
      "unknown retry performs no evaluation",
    );
    const fresh = await reopened.host.update(
      "retention-after-expiry",
      revisionBeforeUnknown,
      "v2",
    );
    assertEquals(
      fresh.status,
      "succeeded",
      "new current-revision request succeeds",
    );
    assertEquals(
      reopened.host.diagnostics.stateRevision,
      revisionBeforeUnknown + 2,
      "new request writes its pending and terminal state",
    );
    assertEquals(
      writes,
      writesBeforeUnknown + 2,
      "new request emits real writes",
    );
    assertEquals(
      m0PayloadEvaluationsForTests(),
      evaluationsBeforeUnknown,
      "new disabled update remains pointer-only",
    );
  } finally {
    await finishTestHosts(first, reopened);
  }
}

async function testConcurrentModuleHostStopsShareReport(): Promise<void> {
  const fixture = M0_FIXTURES.v1;
  const runtime = new M0ModuleHost(
    "test-epoch",
    1,
    fixture.digest,
    fixture.source,
    () => JSON.stringify({ ok: true }),
  );
  await runtime.start([]);
  const first = runtime.stop("test-stop");
  const second = runtime.stop("test-stop");
  assert(first === second, "concurrent stop callers share one promise");
  const report = await first;
  assertEquals(
    report.errors.length,
    0,
    `shared stop report includes no cleanup errors: ${
      report.errors.join(" | ")
    }`,
  );
  assertEquals(report.timedOut, false, "shared stop report completes");
  assertEquals(
    runtime.lifecycleForTests,
    null,
    "stop releases the fixture wrapper",
  );
  assertEquals(
    runtime.scopeDiagnosticsForTests.resources,
    0,
    "stop clears resources",
  );
  assertEquals(
    runtime.scopeDiagnosticsForTests.childScopes,
    0,
    "stop clears child scopes",
  );
}

async function testManagedTaskReleaseAndReentrantStop(): Promise<void> {
  const source =
    `(() => { let release; const gate = new Promise(resolve => release = resolve); globalThis.__floorpM0 = { activate() {}, attachWindow() {}, waitForRelease() { return gate; }, release() { release(); }, health() { return "ok"; }, deactivate() { release(); } }; })();`;
  const runtime = new M0ModuleHost(
    "task-epoch",
    1,
    "a".repeat(64),
    source,
    () => "{}",
  );
  await runtime.start();
  const lifecycle = runtime.lifecycleForTests as M0Lifecycle & {
    waitForRelease(): Promise<void>;
    deactivate(reason: string): void | Promise<void>;
  };
  const originalDeactivate = lifecycle.deactivate;
  const order: string[] = [];
  const reentrant: { stop?: Promise<unknown> } = {};
  runtime.scope.signal.addEventListener("abort", () => {
    order.push("abort");
    reentrant.stop = runtime.stop("reentrant");
  });
  lifecycle.deactivate = function (reason) {
    order.push(`deactivate:${runtime.scope.signal.aborted}`);
    return originalDeactivate.call(this, reason);
  };
  const task = runtime.scope.runTask(async (signal) => {
    assert(signal === runtime.scope.signal, "task receives its scope signal");
    await lifecycle.waitForRelease();
    try {
      runtime.scope.register(() => {});
    } catch {
      order.push("stale-effect-rejected");
    }
  });
  const stop = runtime.stop("replace");
  assert(reentrant.stop === stop, "abort reentrancy shares the stop promise");
  const report = await stop;
  await task;
  assertEquals(
    order.join(","),
    "abort,deactivate:true,stale-effect-rejected",
    "abort, deactivate, and task drain order",
  );
  assertEquals(
    report.timedOut,
    false,
    "deactivate releases the task before deadline",
  );
  assertEquals(report.pendingTasks, 0, "released task is drained");
  assertEquals(report.taskCount, 1, "managed task is counted separately");
  assertEquals(
    runtime.scopeDiagnosticsForTests.resources,
    0,
    "stale task cannot register resources",
  );
}

async function testManagedTaskRejectionsAreObserved(): Promise<void> {
  const cancelledScope = new ResourceScope();
  const cancelled = cancelledScope.runTask((signal) =>
    new Promise<void>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
    })
  );
  cancelledScope.revoke();
  await cancelled.catch(() => {});
  const cancelledReport = await cancelledScope.disposeAll(100);
  assertEquals(
    cancelledReport.observedTaskRejections,
    1,
    "expected cancellation is observed",
  );
  assertEquals(
    cancelledReport.taskFailures,
    0,
    "only exact signal reason is expected cancellation",
  );
  assertEquals(
    cancelledReport.errors.length,
    0,
    "expected cancellation is not an error",
  );

  const failedScope = new ResourceScope();
  const failure = new Error("managed task failure");
  await failedScope.runTask(() => Promise.reject(failure)).catch(() => {});
  let invoked = false;
  failedScope.revoke();
  let rejected = false;
  try {
    failedScope.runTask(() => {
      invoked = true;
    });
  } catch {
    rejected = true;
  }
  const failedReport = await failedScope.disposeAll(100);
  assert(
    rejected && !invoked,
    "revoked scope rejects task creation before factory execution",
  );
  assertEquals(
    failedReport.observedTaskRejections,
    1,
    "task rejection remains observed",
  );
  assertEquals(
    failedReport.taskFailures,
    1,
    "non-cancellation rejection remains a failure",
  );
  assert(
    failedReport.errors.some((error) => error.includes("managed task failure")),
    "task error is reported",
  );
}

async function testManagedTaskDeadlineAggregatesCleanup(): Promise<void> {
  const source =
    'globalThis.__floorpM0 = { activate() {}, attachWindow() {}, health() { return "ok"; }, deactivate() { throw new Error("deactivate failure"); } };';
  const runtime = new M0ModuleHost(
    "deadline-epoch",
    1,
    "b".repeat(64),
    source,
    () => "{}",
  );
  await runtime.start();
  let globalDisposed = false;
  let windowDisposed = false;
  runtime.scope.register(() => {
    globalDisposed = true;
    throw new Error("global disposer failure");
  });
  runtime.scope.child("window").register(() => {
    windowDisposed = true;
    throw new Error("window disposer failure");
  });
  await runtime.scope.runTask(() =>
    Promise.reject(new Error("managed failure"))
  ).catch(() => {});
  runtime.scope.runTask(() => new Promise<void>(() => {}));
  const baseline = activeM0DeadlineTimersForTests();
  const lifecycle = runtime.lifecycleForTests;
  const report = await runtime.stop("deadline");
  assertEquals(
    report.timedOut,
    true,
    "pending task reaches shared stop deadline",
  );
  assertEquals(
    report.pendingTasks,
    1,
    "timeout reports the actual pending task count",
  );
  assert(
    globalDisposed && windowDisposed,
    "global and window disposers run despite task timeout",
  );
  for (
    const message of [
      "deactivate failure",
      "managed failure",
      "global disposer failure",
      "window disposer failure",
    ]
  ) {
    assert(
      report.errors.some((error) => error.includes(message)),
      `${message} is aggregated`,
    );
  }
  assertEquals(
    runtime.lifecycleForTests,
    null,
    "sandbox lifecycle is released after timeout",
  );
  assert(lifecycle !== null, "test retained the lifecycle before teardown");
  assertThrows(
    () => lifecycle.health(),
    "sandbox is nuked after task deadline",
  );
  assertEquals(
    activeM0DeadlineTimersForTests(),
    baseline,
    "shared stop deadline timer is cleared",
  );
}

async function testReentrantScopeRevocationAbortsCapturedTree(): Promise<void> {
  const root = new ResourceScope();
  const branch = root.child("branch");
  const entries = [
    { name: "first", scope: branch.child("first") },
    { name: "nested-sibling", scope: branch.child("nested-sibling") },
    { name: "root-sibling", scope: root.child("root-sibling") },
  ];
  const aborted = new Set<string>();
  const fallbackReleases: (() => void)[] = [];
  const reentrant: { dispose?: Promise<unknown> } = {};
  const tasks = entries.map(({ name, scope }) =>
    scope.runTask((signal) =>
      new Promise<void>((resolve) => {
        let settled = false;
        const release = (): void => {
          if (settled) return;
          settled = true;
          resolve();
        };
        fallbackReleases.push(release);
        signal.addEventListener("abort", () => {
          aborted.add(name);
          if (name === "first") reentrant.dispose = root.disposeAll(100);
          release();
        }, { once: true });
      })
    )
  );
  const baseline = activeM0DeadlineTimersForTests();

  root.revoke();
  assert(
    reentrant.dispose !== undefined,
    "first abort listener reenters disposal",
  );
  const disposal = root.disposeAll(100);
  assert(
    reentrant.dispose === disposal,
    "reentrant disposal shares its promise",
  );
  const report = await disposal;
  for (const release of fallbackReleases) release();
  await Promise.all(tasks);

  assertEquals(
    [...aborted].sort().join(","),
    entries.map(({ name }) => name).sort().join(","),
    "every captured nested and sibling scope receives abort",
  );
  assertEquals(report.timedOut, false, "all abort-waiting tasks drain cleanly");
  assertEquals(report.pendingTasks, 0, "reentrant disposal drains all tasks");
  assertEquals(report.taskFailures, 0, "abort-waiting tasks do not fail");
  assertEquals(
    activeM0DeadlineTimersForTests(),
    baseline,
    "reentrant disposal clears its deadline timer",
  );
}

async function testChildManagedTaskEvidenceSurvivesClose(): Promise<void> {
  const failedRoot = new ResourceScope();
  const failedChild = failedRoot.child("failed-window");
  await failedChild.runTask(() =>
    Promise.reject(new Error("prior child task failure"))
  ).catch(() => {});
  let aborted = false;
  const aborting = failedChild.runTask((signal) =>
    new Promise<void>((_, reject) => {
      signal.addEventListener("abort", () => {
        aborted = signal.aborted;
        reject(signal.reason);
      }, { once: true });
    })
  );
  const failedClose = await failedRoot.disposeChild("failed-window", 100);
  await aborting.catch(() => {});
  assert(aborted, "closing a child aborts its managed task");
  assert(
    failedClose.errors.some((error) =>
      error.includes("prior child task failure")
    ),
    "child report retains prior task failure",
  );
  const failedRootReport = await failedRoot.disposeAll(100);
  assert(
    failedRootReport.errors.some((error) =>
      error.includes("prior child task failure")
    ),
    "root retains child task failure",
  );

  const root = new ResourceScope();
  const child = root.child("window");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => release = resolve);
  const task = child.runTask(async () => {
    await gate;
    throw new Error("late child task failure");
  });
  void task.catch(() => {});
  const closed = await root.disposeChild("window", 5);
  assertEquals(
    closed.timedOut,
    true,
    "closed child reports pending task timeout",
  );
  assertEquals(
    root.pendingTaskCount,
    1,
    "root retains pending closed-child task count",
  );
  assertEquals(
    root.childCount,
    1,
    "closed child evidence remains while its task is unsettled",
  );
  release();
  await task.catch(() => {});
  await waitForCondition(
    () => root.childCount === 0,
    "closed child task settles",
  );
  const report = await root.disposeAll(100);
  assertEquals(report.taskCount, 1, "root retains the child task count");
  assertEquals(
    report.observedTaskRejections,
    1,
    "root observes late child rejection",
  );
  assert(
    report.errors.some((error) => error.includes("late child task failure")),
    "late child failure remains in root evidence",
  );
}

type JsonRecord = Record<string, unknown>;

function recordCopy(session: M0TestHostHandle): JsonRecord {
  return JSON.parse(JSON.stringify(session.host.diagnostics)) as JsonRecord;
}

function recordSnapshot(record: JsonRecord): JsonRecord {
  return {
    selectedVersion: record.selectedVersion,
    selectedDigest: record.selectedDigest,
    selectedHealth: record.selectedHealth,
    selectedHealthBuild: record.selectedHealthBuild,
    rollbackVersion: record.rollbackVersion,
    rollbackDigest: record.rollbackDigest,
    rollbackHealthBuild: record.rollbackHealthBuild,
    desiredEnabled: record.desiredEnabled,
  };
}

function operationRequest(
  op: string,
  expectedRevision: number | null,
  target: FixtureVersion | null,
  recoveryEpoch: string | null = null,
): JsonRecord {
  return {
    featureId: "experimental-local-sample",
    op,
    expectedRevision,
    target,
    recoveryEpoch,
    normalizedInput: op === "startup_recovery"
      ? `startup_recovery:${recoveryEpoch}`
      : `${op}:${target ?? "none"}`,
  };
}

async function seedRecord(root: string, record: JsonRecord): Promise<void> {
  const path = PathUtils.join(root, "state.json");
  await IOUtils.writeJSON(path, record, {
    tmpPath: `${path}.seed.tmp`,
    flush: true,
  });
}

async function finishTestHosts(
  first: M0TestHostHandle | null,
  second: M0TestHostHandle | null = null,
): Promise<void> {
  if (second) {
    const result = await second.shutdownForRestartForTests();
    assertEquals(
      result.errors.length,
      0,
      `reopened host stops cleanly: ${JSON.stringify(result.errors)}`,
    );
    await second.cleanup();
  }
  if (first) {
    const result = await first.shutdownForRestartForTests();
    assertEquals(
      result.errors.length,
      0,
      `test host stops cleanly: ${JSON.stringify(result.errors)}`,
    );
    await first.cleanup();
  }
}

// A retained ID must name one request across all three parts of the journal.
// The separate committed-publication tests cover the legitimate overlap
// between a commit and its own recovery attempt.
async function testInconsistentJournal(
  conflict:
    | "recent/recent"
    | "recent/last"
    | "recent/pending"
    | "last/pending"
    | "recent revision"
    | "last revision"
    | "pending revision",
): Promise<void> {
  const options = { excludeWindowsForTests: true };
  const first = await createM0FeatureHostForTests(
    true,
    undefined,
    false,
    undefined,
    options,
  );
  let reopened: M0TestHostHandle | null = null;
  try {
    const { host, root } = first;
    const revision = () => host.diagnostics.stateRevision;
    await host.install("install", 0, "v1");
    await host.update("update", revision(), "v2");
    await host.enable("enable", revision());
    first.failNextWriteForTests("after_replace");
    const interrupted = await host.update("interrupted", revision(), "v1");
    assertEquals(
      interrupted.status,
      "storage_failed",
      "captured PREPARED write",
    );
    await first.shutdownForRestartForTests();

    const path = PathUtils.join(root, "state.json");
    const record = await IOUtils.readJSON(path) as JsonRecord;
    const recent = record.recentOutcomes as JsonRecord[];
    const last = record.lastOutcome as JsonRecord;
    const pending = record.pending as JsonRecord;
    assertEquals(recent[0].txId, "install", "first retained result");
    assertEquals(recent[1].txId, "update", "second retained result");
    assertEquals(last.txId, "enable", "terminal result");
    assertEquals(last.status, "succeeded", "no publication in progress");
    assertEquals(pending.txId, "interrupted", "pending transaction");
    assertEquals(pending.phase, "PREPARED", "before any attempt");

    // Change just one ID or revision. All individual descriptors remain
    // well-formed, but no write could have persisted this combination.
    switch (conflict) {
      case "recent/recent":
        recent[0].txId = recent[1].txId;
        break;
      case "recent/last":
        recent[0].txId = last.txId;
        break;
      case "recent/pending":
        recent[0].txId = pending.txId;
        break;
      case "last/pending":
        last.txId = pending.txId;
        break;
      case "recent revision":
        (recent[0].request as JsonRecord).expectedRevision =
          record.stateRevision;
        break;
      case "last revision":
        (last.request as JsonRecord).expectedRevision =
          Number(record.stateRevision) + 1;
        break;
      case "pending revision":
        (pending.request as JsonRecord).expectedRevision = record.stateRevision;
        break;
    }
    await seedRecord(root, record);
    const original = await IOUtils.readUTF8(path);
    const evaluations = m0PayloadEvaluationsForTests();
    let writes = 0;
    let rejected = false;
    try {
      reopened = await createM0FeatureHostForTests(
        true,
        root,
        true,
        undefined,
        {
          ...options,
          afterDurableWriteForTests() {
            writes++;
            return Promise.resolve();
          },
        },
      );
    } catch (error) {
      rejected = errorMessage(error) === "invalid M0 state record";
    }
    assert(rejected, "open must reject inconsistent journal " + conflict);
    assertEquals(m0PayloadEvaluationsForTests(), evaluations, "no evaluation");
    assertEquals(writes, 0, "no recovery writes");
    assertEquals(await IOUtils.readUTF8(path), original, "journal preserved");
  } finally {
    await finishTestHosts(first, reopened);
  }
}

async function testDisableReceiptVersion(
  scenario:
    | "missing"
    | "different"
    | "archived"
    | "archived-enabled"
    | "archived-rollback-enabled"
    | "archived-reenabled",
): Promise<void> {
  const options = { excludeWindowsForTests: true };
  const first = await createM0FeatureHostForTests(
    true,
    undefined,
    false,
    undefined,
    options,
  );
  let reopened: M0TestHostHandle | null = null;
  try {
    const { host, root } = first;
    const revision = () => host.diagnostics.stateRevision;
    await host.install("install", 0, "v1");
    await host.enable("enable", revision());
    const result = await host.disable("stop", revision());
    assertEquals(result.status, "succeeded", "confirmed stop");
    assertEquals(result.selectedVersion, "v1", "stopped v1");
    const archived = scenario.startsWith("archived");
    const resume = scenario === "archived-reenabled";
    if (archived) {
      const change = await host.update("offline-update", revision(), "v2");
      assertEquals(change.status, "succeeded", "update while disabled");
      assertEquals(host.diagnostics.desiredEnabled, false, "update kept stop");
      if (resume) {
        const enabled = await host.enable("explicit-restart", revision());
        assertEquals(enabled.status, "succeeded", "user enabled v2");
      }
      if (resume || scenario === "archived-rollback-enabled") {
        const rollback = await host.rollback("restore-v1", revision());
        assertEquals(rollback.status, "succeeded", "restore v1");
        assertEquals(rollback.selectedVersion, "v1", "restored selection");
      }
      assertEquals(host.diagnostics.desiredEnabled, resume, "user intent");
      const prior = host.queryOutcome("stop");
      assert(prior !== "outcome_unknown_or_expired", "stop still recorded");
      assertEquals(prior.status, "succeeded", "confirmed stop retained");
    }
    await first.shutdownForRestartForTests();
    const path = PathUtils.join(root, "state.json");
    if (!archived) {
      const record = await IOUtils.readJSON(path) as JsonRecord;
      const receipt = record.lastOutcome as JsonRecord;
      assertEquals(receipt.txId, "stop", "terminal stop");
      assertEquals(record.selectedVersion, "v1", "selection unchanged");
      receipt.selectedVersion = scenario === "missing" ? null : "v2";
      await seedRecord(root, record);
    } else if (
      scenario === "archived-enabled" ||
      scenario === "archived-rollback-enabled"
    ) {
      // Only the intent bit changes. Neither selection supersedes the stop.
      const record = await IOUtils.readJSON(path) as JsonRecord;
      assertEquals(record.desiredEnabled, false, "durably stopped");
      assertEquals(record.pending, null, "completed transaction");
      await seedRecord(root, { ...record, desiredEnabled: true });
    }
    const original = await IOUtils.readUTF8(path);
    const evaluations = m0PayloadEvaluationsForTests();
    let writes = 0;
    let rejected = false;
    try {
      reopened = await createM0FeatureHostForTests(
        true,
        root,
        true,
        undefined,
        {
          ...options,
          afterDurableWriteForTests() {
            writes++;
            return Promise.resolve();
          },
        },
      );
    } catch (error) {
      rejected = errorMessage(error) === "invalid M0 state record";
    }
    if (resume) {
      assert(reopened, "explicit restart supersedes the stop");
      assertEquals(reopened.host.recoveryStatus, "active", "running again");
      assertEquals(
        reopened.host.diagnostics.selectedVersion,
        "v1",
        "rolled back",
      );
      const enabled = reopened.host.queryOutcome("explicit-restart");
      assert(enabled !== "outcome_unknown_or_expired", "restart retained");
      assertEquals(enabled.status, "succeeded", "restart still confirmed");
      assertEquals(
        m0PayloadEvaluationsForTests(),
        evaluations + 1,
        "one startup",
      );
      return;
    }
    if (scenario === "archived") {
      assert(reopened, "a previous stop is not a constraint on a later update");
      assertEquals(
        reopened.host.diagnostics.selectedVersion,
        "v2",
        "updated selection",
      );
      const prior = reopened.host.queryOutcome("stop");
      assert(prior !== "outcome_unknown_or_expired", "stop retained");
      assertEquals(
        prior.selectedVersion,
        "v1",
        "history names the older version",
      );
    } else {
      assert(rejected, "rejected contradictory terminal stop " + scenario);
    }
    assertEquals(m0PayloadEvaluationsForTests(), evaluations, "no evaluation");
    assertEquals(writes, 0, "no recovery writes");
    assertEquals(await IOUtils.readUTF8(path), original, "journal preserved");
  } finally {
    await finishTestHosts(first, reopened);
  }
}

async function testJournalReadBoundary(
  kind: "oversized" | "null",
): Promise<void> {
  // A built-in with an enabled initial selection would overwrite a record
  // mistaken for a first launch. Keep the test independent of live windows.
  const { FINDBAR_PLACEMENT_DEFINITION: definition } = ChromeUtils
    .importESModule(
      "resource://noraneko/modules/feature-host/FindbarPlacement.sys.mjs",
    ) as typeof import("./FindbarPlacement.sys.mts");
  const options = { excludeWindowsForTests: true };
  const first = await createFeatureHostForTests(
    definition,
    true,
    undefined,
    false,
    options,
  );
  let reopened: M0TestHostHandle | null = null;
  try {
    assertEquals(first.host.recoveryStatus, "active", "fresh selection starts");
    const { root } = first;
    await first.shutdownForRestartForTests();
    const path = PathUtils.join(root, "state.json");
    const limit = 256 * 1024;
    let invalid = "null";
    if (kind === "oversized") {
      const text = await IOUtils.readUTF8(path);
      const padded = text +
        " ".repeat(limit - new TextEncoder().encode(text).byteLength);
      await IOUtils.writeUTF8(path, padded);
      assertEquals(
        (await IOUtils.read(path)).byteLength,
        limit,
        "exact byte limit",
      );
      reopened = await createFeatureHostForTests(
        definition,
        true,
        root,
        true,
        options,
      );
      assertEquals(
        reopened.host.recoveryStatus,
        "active",
        "boundary is readable",
      );
      assertEquals(
        reopened.host.evaluationCountForTests,
        1,
        "one normal recovery",
      );
      await reopened.shutdownForRestartForTests();
      reopened = null;
      // Both the prefix and the entire file are valid JSON. A truncated
      // read followed by JSON.parse alone would accept this larger record.
      invalid = padded + " ";
    }

    await IOUtils.writeUTF8(path, invalid);
    assertEquals(
      (await IOUtils.read(path)).byteLength,
      kind === "oversized" ? limit + 1 : 4,
      "invalid journal size",
    );
    const evaluations = m0PayloadEvaluationsForTests();
    let writes = 0;
    let rejected = false;
    try {
      reopened = await createFeatureHostForTests(definition, true, root, true, {
        ...options,
        afterDurableWriteForTests() {
          writes++;
          return Promise.resolve();
        },
      });
    } catch (error) {
      rejected = errorMessage(error) === "invalid M0 state record";
    }
    const preserved = await IOUtils.readUTF8(path) === invalid;
    const evaluated = m0PayloadEvaluationsForTests() - evaluations;
    assert(
      rejected,
      kind + " journal must reject open: " +
        JSON.stringify({ writes, evaluated, preserved }),
    );
    assertEquals(evaluated, 0, "no evaluation");
    assertEquals(writes, 0, "no recovery writes");
    assert(preserved, "original file preserved");
  } finally {
    await finishTestHosts(first, reopened);
  }
}

async function testTrailingPinnedFixtureByte(): Promise<void> {
  const first = await createM0FeatureHostForTests(true);
  let reopened: M0TestHostHandle | null = null;
  try {
    first.excludeWindowsForTests();
    const { root, host } = first;
    await host.install("cache-install", 0, "v1");
    await host.enable("cache-enable", host.diagnostics.stateRevision);
    const runtime = host.runningLifecycleForTests;
    assert(runtime && runtime.health() === "v1:1", "valid original generation");
    const revision = host.diagnostics.stateRevision;
    const fixture = M0_FIXTURES.v1;
    const path = PathUtils.join(root, "packages", fixture.digest + ".js");
    const original = await IOUtils.readUTF8(path);
    assertEquals(
      original,
      fixture.source,
      "cache starts with exact pinned bytes",
    );
    const extra = original + " ";
    await IOUtils.writeUTF8(path, extra);
    const evaluations = m0PayloadEvaluationsForTests();

    // ensure() verifies the existing copy before preparing the update.
    const failure = await host.update("cache-update", revision, "v1").then(
      () => null,
      errorMessage,
    );
    assertEquals(
      failure,
      "content-addressed fixture cache is corrupt",
      "update refuses the valid prefix",
    );
    assertEquals(host.diagnostics.stateRevision, revision, "no update writes");
    assert(
      host.runningLifecycleForTests === runtime,
      "existing generation retained",
    );
    assertEquals(
      m0PayloadEvaluationsForTests(),
      evaluations,
      "no candidate evaluation",
    );
    assertEquals(
      await IOUtils.readUTF8(path),
      extra,
      "update leaves cache intact",
    );
    await first.shutdownForRestartForTests();

    // load() must apply the same check when no healthy fallback exists.
    reopened = await createM0FeatureHostForTests(true, root, true, undefined, {
      excludeWindowsForTests: true,
    });
    assertEquals(
      reopened.host.recoveryStatus,
      "quarantined",
      "startup refuses the valid prefix",
    );
    assertEquals(
      m0PayloadEvaluationsForTests(),
      evaluations,
      "no startup evaluation",
    );
    assertEquals(
      await IOUtils.readUTF8(path),
      extra,
      "startup leaves cache intact",
    );
  } finally {
    await finishTestHosts(first, reopened);
  }
}

async function testDisabledUpdateCrashRecovery(): Promise<void> {
  let first: M0TestHostHandle | null = null;
  let reopened: M0TestHostHandle | null = null;
  try {
    first = await createM0FeatureHostForTests(true);
    await first.host.install("recovery-install", 0, "v1");
    first.failNextWriteForTests("after_replace");
    const failure = await first.host.update(
      "disabled-update-crash",
      first.host.diagnostics.stateRevision,
      "v2",
    );
    assertEquals(
      failure.status,
      "storage_failed",
      "uncertain PREPARED write fails closed",
    );
    const root = first.root;
    await first.shutdownForRestartForTests();
    reopened = await createM0FeatureHostForTests(true, root, true);
    assertEquals(
      reopened.host.evaluationCountForTests,
      0,
      "disabled update recovery does not evaluate",
    );
    assertEquals(
      reopened.host.diagnostics.selectedVersion,
      "v1",
      "disabled recovery restores before pointer",
    );
    assertEquals(
      reopened.host.diagnostics.desiredEnabled,
      false,
      "disabled recovery remains disabled",
    );
    assertEquals(
      reopened.host.diagnostics.pending,
      null,
      "recovery clears pending",
    );
    const recovered = reopened.host.queryOutcome("disabled-update-crash");
    assertEquals(
      recovered === "outcome_unknown_or_expired" ? null : recovered.status,
      "failed_restored",
      "original transaction receives restored outcome",
    );
  } finally {
    await finishTestHosts(first, reopened);
  }
}

async function testNormalStartupAndInterruptedUpdateRecovery(): Promise<void> {
  let first: M0TestHostHandle | null = null;
  let reopened: M0TestHostHandle | null = null;
  try {
    first = await createM0FeatureHostForTests(true);
    await first.host.install("startup-install", 0, "v1");
    await first.host.enable(
      "startup-enable",
      first.host.diagnostics.stateRevision,
    );
    const root = first.root;
    await first.shutdownForRestartForTests();
    reopened = await createM0FeatureHostForTests(true, root, true);
    assertEquals(
      reopened.host.evaluationCountForTests,
      1,
      "normal startup evaluates selected once in a fresh host",
    );
    assertEquals(
      reopened.host.runningLifecycleForTests?.health(),
      "v1:1",
      "startup uses a fresh generation",
    );
    assertEquals(
      reopened.host.diagnostics.attempt,
      null,
      "terminal startup clears its episode",
    );
    await reopened.shutdownForRestartForTests();

    const state = recordCopy(reopened);
    const request = operationRequest(
      "update",
      Number(state.stateRevision),
      "v2",
    );
    const txId = "interrupted-enabled-update";
    const before = recordSnapshot(state);
    const targetDigest = M0_FIXTURES.v2.digest;
    state.pending = {
      op: "update",
      txId,
      request,
      before,
      targetVersion: "v2",
      targetDigest,
      phase: "CANDIDATE_READY",
    };
    state.attempt = {
      recoveryEpoch: "interrupted-update-episode",
      originTxId: txId,
      request,
      targetDigest,
      attemptedDigests: [targetDigest],
      rejectedDigests: [],
    };
    state.stateRevision = Number(state.stateRevision) + 1;
    await seedRecord(root, state);
    reopened = await createM0FeatureHostForTests(true, root, true);
    assertEquals(
      reopened.host.evaluationCountForTests,
      1,
      "interrupted update restores only the verified before generation",
    );
    assertEquals(
      reopened.host.runningLifecycleForTests?.health(),
      "v1:1",
      "interrupted target is not resumed",
    );
    assertEquals(
      reopened.host.diagnostics.selectedVersion,
      "v1",
      "before selection is restored",
    );
    assertEquals(
      reopened.host.diagnostics.lastOutcome?.status,
      "failed_restored",
      "origin update ends restored",
    );
    assertEquals(
      reopened.host.diagnostics.attempt,
      null,
      "restored terminal clears episode",
    );
  } finally {
    await finishTestHosts(first, reopened);
  }
}

async function testAttemptBudgetAndBuildMismatch(): Promise<void> {
  let first: M0TestHostHandle | null = null;
  let reopened: M0TestHostHandle | null = null;
  try {
    first = await createM0FeatureHostForTests(true);
    await first.host.install("budget-install", 0, "v1");
    await first.host.enable(
      "budget-enable",
      first.host.diagnostics.stateRevision,
    );
    const v1Proof = first.host.diagnostics.selectedHealthBuild;
    await first.host.update(
      "budget-update-v2",
      first.host.diagnostics.stateRevision,
      "v2",
    );
    await first.host.rollback(
      "budget-rollback-v1",
      first.host.diagnostics.stateRevision,
    );
    const root = first.root;
    await first.shutdownForRestartForTests();
    const state = recordCopy(first);
    const txId = "startup-budget-episode";
    const epoch = "startup-budget-episode";
    const request = operationRequest("startup_recovery", null, null, epoch);
    const before = recordSnapshot(state);
    const proof = v1Proof as JsonRecord;
    state.pending = {
      op: "startup_recovery",
      txId,
      request,
      before: {
        ...before,
      },
      targetVersion: "v1",
      targetDigest: M0_FIXTURES.v1.digest,
      phase: "OLD_STOPPED",
    };
    state.attempt = {
      recoveryEpoch: epoch,
      originTxId: txId,
      request,
      targetDigest: M0_FIXTURES.v1.digest,
      attemptedDigests: [M0_FIXTURES.v1.digest],
      rejectedDigests: [],
    };
    state.stateRevision = Number(state.stateRevision) + 1;
    await seedRecord(root, state);
    reopened = await createM0FeatureHostForTests(true, root, true);
    assertEquals(
      reopened.host.evaluationCountForTests,
      1,
      "attempted selected is skipped in favor of one eligible fallback",
    );
    assertEquals(
      reopened.host.runningLifecycleForTests?.health(),
      "v2:1",
      "fallback generation is active",
    );
    assertEquals(
      reopened.host.diagnostics.selectedVersion,
      "v2",
      "fallback selection is committed",
    );
    assertEquals(
      reopened.host.diagnostics.rollbackVersion,
      null,
      "consumed fallback proof is cleared",
    );

    await reopened.shutdownForRestartForTests();
    const exhausted = recordCopy(reopened);
    exhausted.lastOutcome = {
      txId,
      request,
      status: "committed_pending_publish",
      selectedVersion: "v2",
    };
    exhausted.attempt = {
      recoveryEpoch: epoch,
      originTxId: txId,
      request,
      targetDigest: M0_FIXTURES.v2.digest,
      attemptedDigests: [M0_FIXTURES.v1.digest, M0_FIXTURES.v2.digest],
      rejectedDigests: [],
    };
    exhausted.rollbackVersion = "v1";
    exhausted.rollbackDigest = M0_FIXTURES.v1.digest;
    exhausted.rollbackHealthBuild = proof;
    exhausted.stateRevision = Number(exhausted.stateRevision) + 1;
    await seedRecord(root, exhausted);
    reopened = await createM0FeatureHostForTests(true, root, true);
    assertEquals(
      reopened.host.evaluationCountForTests,
      0,
      "exhausted episode is quarantined without repeating a digest",
    );
    assertEquals(
      reopened.host.diagnostics.desiredEnabled,
      true,
      "quarantine preserves enabled intent",
    );
    assert(
      reopened.host.diagnostics.blockedReason !== null,
      "attempt exhaustion remains durably blocked",
    );
    await reopened.shutdownForRestartForTests();
    reopened = await createM0FeatureHostForTests(true, root, true);
    assertEquals(
      reopened.host.evaluationCountForTests,
      0,
      "persistent quarantine is not automatically cleared on another open",
    );
    assert(
      reopened.host.diagnostics.blockedReason !== null,
      "blocked reason remains durable across repeated open",
    );
  } finally {
    await finishTestHosts(first, reopened);
  }
}

async function testActualPendingPhaseRecovery(): Promise<void> {
  for (
    const [phase, skip, expectedEvaluations] of [
      ["PREPARED", 0, 1],
      ["OLD_STOPPED", 1, 1],
      ["CANDIDATE_READY", 3, 2],
    ] as const
  ) {
    let first: M0TestHostHandle | null = null;
    let reopened: M0TestHostHandle | null = null;
    try {
      first = await createM0FeatureHostForTests(true);
      await first.host.install(`phase-install-${phase}`, 0, "v1");
      await first.host.enable(
        `phase-enable-${phase}`,
        first.host.diagnostics.stateRevision,
      );
      const evaluationsBefore = m0PayloadEvaluationsForTests();
      first.failNextWriteForTests("after_replace", skip);
      const result = await first.host.update(
        `phase-update-${phase}`,
        first.host.diagnostics.stateRevision,
        "v2",
      );
      assertEquals(
        result.status,
        "storage_failed",
        `${phase} write uncertainty is reported`,
      );
      const persisted = await IOUtils.readJSON(
        PathUtils.join(first.root, "state.json"),
      ) as JsonRecord;
      assertEquals(
        (persisted.pending as JsonRecord).phase,
        phase,
        `${phase} phase is the actual replaced journal state`,
      );
      const root = first.root;
      await first.shutdownForRestartForTests();
      reopened = await createM0FeatureHostForTests(true, root, true);
      assertEquals(
        reopened.host.diagnostics.selectedVersion,
        "v1",
        `${phase} recovery restores the before selection`,
      );
      assertEquals(
        reopened.host.diagnostics.lastOutcome?.status,
        "failed_restored",
        `${phase} recovery terminates the original transaction`,
      );
      assertEquals(
        m0PayloadEvaluationsForTests() - evaluationsBefore,
        expectedEvaluations,
        `${phase} has the expected candidate and restore evaluations`,
      );
    } finally {
      await finishTestHosts(first, reopened);
    }
  }

  let first: M0TestHostHandle | null = null;
  let reopened: M0TestHostHandle | null = null;
  try {
    first = await createM0FeatureHostForTests(true);
    await first.host.install("rollback-pair-install", 0, "v1");
    await first.host.enable(
      "rollback-pair-enable",
      first.host.diagnostics.stateRevision,
    );
    await first.host.update(
      "rollback-pair-update-v2",
      first.host.diagnostics.stateRevision,
      "v2",
    );
    const root = first.root;
    const rollbackTxId = "rollback-pair-interrupted";
    const evaluationsBefore = m0PayloadEvaluationsForTests();
    first.failNextWriteForTests("after_replace", 0);
    const result = await first.host.rollback(
      rollbackTxId,
      first.host.diagnostics.stateRevision,
    );
    assertEquals(
      result.status,
      "storage_failed",
      "rollback write is uncertain",
    );
    const persisted = await IOUtils.readJSON(
      PathUtils.join(root, "state.json"),
    ) as JsonRecord;
    const pending = persisted.pending as JsonRecord;
    assertEquals(pending.phase, "PREPARED", "rollback PREPARED is emitted");
    assertEquals(pending.txId, rollbackTxId, "rollback keeps its original tx");
    await first.shutdownForRestartForTests();

    reopened = await createM0FeatureHostForTests(true, root, true);
    assertEquals(
      reopened.host.diagnostics.selectedVersion,
      "v2",
      "interrupted rollback restores the before selection",
    );
    assertEquals(
      reopened.host.diagnostics.rollbackVersion,
      "v1",
      "failed_restored keeps the original healthy rollback pair",
    );
    assertEquals(
      reopened.host.diagnostics.lastOutcome?.status,
      "failed_restored",
      "interrupted normal rollback is recorded as restored",
    );
    const outcome = reopened.host.queryOutcome(rollbackTxId);
    assert(
      outcome !== "outcome_unknown_or_expired",
      "interrupted rollback outcome remains retained",
    );
    assertEquals(outcome.status, "failed_restored", "rollback tx is restored");
    assertEquals(
      m0PayloadEvaluationsForTests() - evaluationsBefore,
      1,
      "rollback recovery evaluates only the before selection",
    );
  } finally {
    await finishTestHosts(first, reopened);
  }
}

async function testDurableWriteObserverIsolation(): Promise<void> {
  let session: M0TestHostHandle | null = null;
  const changedSnapshots: number[] = [];
  try {
    let productionRejectedObserver = false;
    try {
      await M0FeatureHost.open(
        "not-a-test-root",
        true,
        false,
        false,
        undefined,
        { afterDurableWriteForTests: () => Promise.resolve() },
      );
    } catch (error) {
      productionRejectedObserver = String(error) ===
        "Error: M0 test write observers require a test root";
    }
    assert(
      productionRejectedObserver,
      "the production singleton rejects test write observers",
    );

    session = await createM0FeatureHostForTests(
      true,
      undefined,
      false,
      undefined,
      {
        afterDurableWriteForTests: (snapshot) => {
          if (snapshot.selectedVersion === "v1") {
            const changed = Reflect.set(snapshot, "selectedVersion", "v2");
            assert(changed, "test observer can mutate its detached snapshot");
            changedSnapshots.push(Number(snapshot.stateRevision));
          }
          return Promise.resolve();
        },
      },
    );
    await session.host.install("observer-install", 0, "v1");
    await session.host.enable(
      "observer-enable",
      session.host.diagnostics.stateRevision,
    );

    assert(
      changedSnapshots.length > 0,
      "observer receives a detached snapshot after a durable write",
    );
    assertEquals(
      session.host.diagnostics.selectedVersion,
      "v1",
      "mutating the observer snapshot cannot mutate the canonical record",
    );
    const persisted = await IOUtils.readJSON(
      PathUtils.join(session.root, "state.json"),
    ) as JsonRecord;
    assertEquals(
      persisted.selectedVersion,
      "v1",
      "mutating the observer snapshot cannot mutate the journal",
    );
  } finally {
    if (session) await session.cleanup();
  }
}

// No sleeps. Advance Core's monotonic clock after an actual durable write.
// Reopening must not reset a previously exhausted recovery.
export async function testStartupRecoveryBudget(): Promise<void> {
  const { FINDBAR_PLACEMENT_DEFINITION: definition, observeFindbarPlacement } =
    ChromeUtils.importESModule(
      "resource://noraneko/modules/feature-host/FindbarPlacement.sys.mjs",
    ) as typeof import("./FindbarPlacement.sys.mts");
  const win = BrowserWindowTracker.getTopWindow({ private: false }) as
    | Window
    | null;
  assert(win && !win.closed, "normal browser window available");
  for (
    const boundary of [
      "initial-selection",
      "PREPARED",
      "OLD_STOPPED",
      "CANDIDATE_READY",
      "committed_pending_publish",
      "control",
    ]
  ) {
    let first: M0TestHostHandle | null = null;
    let reopened: M0TestHostHandle | null = null;
    const shown: (string | null)[] = [];
    const release = observeFindbarPlacement(win, (value) => shown.push(value));
    let now = 150;
    let passed = false;
    let lateReservations = 0;
    try {
      first = await createFeatureHostForTests(
        definition,
        true,
        undefined,
        false,
        {
          onlyWindowsForTests: [win],
          recoveryNowForTests: () => now,
          afterDurableWriteForTests(record) {
            const phase = (record.pending as JsonRecord | null)?.phase ??
              (record.lastOutcome as JsonRecord | null)?.status ??
              "initial-selection";
            if (passed && phase === "PREPARED") lateReservations++;
            if (phase === boundary) {
              now += 30_000;
              passed = true;
            }
            return Promise.resolve();
          },
        },
      );
      const { host, root } = first;
      if (boundary === "control") {
        assertEquals(host.recoveryStatus, "active", "normal startup");
        now += 60_000;
        assertEquals(
          (await host.update("later", host.diagnostics.stateRevision, "v2"))
            .status,
          "succeeded",
          "elapsed session time does not consume a later update",
        );
        assertEquals(shown.at(-1), "browser-default", "v2 visible");
        continue;
      }
      assert(passed, "observed boundary " + boundary);
      assertEquals(lateReservations, 0, "no new reservation after expiry");
      assertEquals(
        host.recoveryStatus,
        "quarantined",
        "expired at " + boundary,
      );
      assertEquals(
        host.diagnostics.blockedReason,
        "recovery-deadline",
        "stable reason",
      );
      assertEquals(
        host.diagnostics.lastOutcome?.status,
        "failed_quarantined",
        "durable outcome",
      );
      assertEquals(
        host.evaluationCountForTests,
        ["initial-selection", "PREPARED", "OLD_STOPPED"].includes(boundary)
          ? 0
          : 1,
        "no evaluation after deadline",
      );
      assertEquals(
        host.runningScopeDiagnosticsForTests.resources,
        0,
        "no remaining ownership",
      );
      assertEquals(
        JSON.stringify(shown),
        "[null]",
        "no intermediate publication",
      );
      const revision = host.diagnostics.stateRevision;
      await first.shutdownForRestartForTests();
      reopened = await createFeatureHostForTests(definition, true, root, true, {
        onlyWindowsForTests: [win],
      });
      assertEquals(
        reopened.host.recoveryStatus,
        "quarantined",
        "no automatic recovery after exhaustion",
      );
      assertEquals(reopened.host.evaluationCountForTests, 0, "no retry");
      assertEquals(
        reopened.host.diagnostics.stateRevision,
        revision,
        "restart was read-only",
      );
      assertEquals(
        JSON.stringify(shown),
        "[null]",
        "no registration after restart",
      );
    } finally {
      release();
      await finishTestHosts(first, reopened);
    }
  }
}

// UV-09. Exercise the actual pinned catalog, window registry and schema-2
// journal. Capture durable writes, never manufacture a successful publication.
export async function testCommittedWindowPolicyPublication(): Promise<void> {
  const { FINDBAR_PLACEMENT_DEFINITION: definition, observeFindbarPlacement } =
    ChromeUtils.importESModule(
      "resource://noraneko/modules/feature-host/FindbarPlacement.sys.mjs",
    ) as typeof import("./FindbarPlacement.sys.mts");
  const win = BrowserWindowTracker.getTopWindow({ private: false }) as
    | Window
    | null;
  assert(win && !win.closed, "normal browser window available");
  const options = { onlyWindowsForTests: [win] };
  const values: (string | null)[] = [];
  const release = observeFindbarPlacement(win, (value) => values.push(value));
  const txId = "uv09-update";
  let first: M0TestHostHandle | null = null;
  let reopened: M0TestHostHandle | null = null;
  try {
    first = await createFeatureHostForTests(
      definition,
      true,
      undefined,
      false,
      options,
    );
    assertEquals(values.at(-1), "top", "v1 is live before the update");
    const revision = first.host.diagnostics.stateRevision;
    const result = await first.host.update(txId, revision, "v2");
    assertEquals(result.status, "succeeded", "control update succeeds");
    const committed = first.committedPendingPublishRecordForTests();
    assert(committed !== null, "captured the actual commit");
    const { root } = first;
    const path = PathUtils.join(root, "state.json");
    await first.shutdownForRestartForTests();
    assertEquals(values.at(-1), null, "old registration released");

    const writes: Readonly<JsonRecord>[] = [];
    const reopen = async (snapshot: JsonRecord) => {
      await reopened?.shutdownForRestartForTests();
      reopened = null;
      await seedRecord(root, snapshot);
      values.length = 0;
      writes.length = 0;
      reopened = await createFeatureHostForTests(definition, true, root, true, {
        ...options,
        afterDurableWriteForTests(record) {
          writes.push(record);
          return Promise.resolve();
        },
      });
      return reopened.host;
    };
    const host = await reopen(committed);
    assertEquals(
      host.diagnostics.selectedVersion,
      "v2",
      "keeps committed code",
    );
    assertEquals(host.diagnostics.rollbackVersion, "v1", "keeps eligible LKG");
    assertEquals(host.diagnostics.pending, null, "publication finalized");
    assertEquals(host.diagnostics.attempt, null, "attempt finalized");
    assertEquals(host.diagnostics.lastOutcome?.txId, txId, "same transaction");
    const replay = await host.update(txId, revision, "v2");
    assertEquals(replay.status, "succeeded", "lost response is replayable");
    assertEquals(host.evaluationCountForTests, 1, "one fresh generation");
    assertEquals(
      JSON.stringify(values),
      '["browser-default"]',
      "one publication",
    );
    const interrupted = writes.filter((record) => record.pending !== null);
    assert(interrupted.length > 0, "retry is durably fenced");
    assertEquals(
      writes.length,
      interrupted.length + 1,
      "no second open commit",
    );
    const disabled = await host.disable(
      "uv09-disable",
      host.diagnostics.stateRevision,
    );
    assertEquals(disabled.status, "succeeded", "disable remains available");
    assertEquals(
      JSON.stringify(values),
      '["browser-default",null]',
      "one removal",
    );

    for (const snapshot of interrupted) {
      const stopped = await reopen(snapshot);
      assertEquals(stopped.evaluationCountForTests, 0, "no repeated retry");
      assertEquals(
        stopped.recoveryStatus,
        "quarantined",
        "interrupted retry stops",
      );
      assertEquals(values.length, 0, "no transient window effects");
    }
    const off = await reopen({ ...committed, desiredEnabled: false });
    assertEquals(off.evaluationCountForTests, 0, "disabled intent wins");
    assertEquals(values.length, 0, "no publication while disabled");

    const inconsistent = {
      ...committed,
      lastOutcome: {
        ...committed.lastOutcome as JsonRecord,
        selectedVersion: "v1",
      },
    };
    const evaluations = m0PayloadEvaluationsForTests();
    let rejected = false;
    try {
      await reopen(inconsistent);
    } catch (error) {
      rejected = errorMessage(error) === "invalid M0 state record";
    }
    assert(rejected, "contradictory selection is rejected");
    assertEquals(m0PayloadEvaluationsForTests(), evaluations, "no evaluation");
    assertEquals(writes.length, 0, "invalid journal is not rewritten");
    assertEquals(
      JSON.stringify(await IOUtils.readJSON(path)),
      JSON.stringify(inconsistent),
      "original journal preserved",
    );

    const cache = PathUtils.join(
      root,
      "packages",
      definition.fixtures.v2.digest + ".js",
    );
    await IOUtils.writeUTF8(cache, "corrupt");
    const fallback = await reopen(committed);
    assertEquals(
      fallback.diagnostics.selectedVersion,
      "v1",
      "verified fallback",
    );
    assertEquals(
      fallback.diagnostics.lastOutcome?.status,
      "failed_restored",
      "update not reported as successful",
    );
    assertEquals(fallback.evaluationCountForTests, 1, "only LKG evaluated");
    assertEquals(JSON.stringify(values), '["top"]', "only LKG published");
  } finally {
    release();
    await finishTestHosts(first, reopened);
  }
}

async function testReservedFallbackBuildProof(
  origin: "committed" | "startup" | "reenabled",
): Promise<void> {
  const first = await createM0FeatureHostForTests(true);
  let reopened: M0TestHostHandle | null = null;
  try {
    first.excludeWindowsForTests();
    const { host, root } = first;
    await host.install("proof-install", 0, "v1");
    await host.enable("proof-enable", host.diagnostics.stateRevision);
    await host.update("proof-update", host.diagnostics.stateRevision, "v2");
    if (origin === "reenabled") {
      assertEquals(
        (await host.disable("proof-stop", host.diagnostics.stateRevision))
          .status,
        "succeeded",
        "stop v2 before re-enabling",
      );
      assertEquals(
        (await host.enable("proof-resume", host.diagnostics.stateRevision))
          .status,
        "succeeded",
        "v2 enabled again",
      );
    }
    const committed = first.committedPendingPublishRecordForTests();
    await first.shutdownForRestartForTests();
    if (origin !== "startup") {
      assert(committed, "captured the v2 commit before publication");
      await seedRecord(root, committed);
    } else {
      // Normal startup rejects v2 before reserving the healthy v1 reader.
      await IOUtils.writeUTF8(
        PathUtils.join(root, "packages", M0_FIXTURES.v2.digest + ".js"),
        "corrupt v2",
      );
    }

    const fallback = M0_FIXTURES.v1.digest;
    const reservations: JsonRecord[] = [];
    const options = { excludeWindowsForTests: true };
    reopened = await createM0FeatureHostForTests(true, root, true, undefined, {
      ...options,
      afterDurableWriteForTests(record) {
        const pending = record.pending as JsonRecord | null;
        if (pending?.targetDigest === fallback) {
          reservations.push(record);
        }
        return Promise.resolve();
      },
    });
    assertEquals(
      reopened.host.evaluationCountForTests,
      1,
      "one valid fallback",
    );
    assertEquals(
      reopened.host.diagnostics.selectedDigest,
      fallback,
      "v1 restored",
    );
    assertEquals(
      reopened.host.recoveryStatus,
      "active",
      "current proof accepted",
    );
    const uninterrupted = reopened.host.diagnostics;
    await reopened.shutdownForRestartForTests();

    // Replay the first real durable reservation, before its attempt mark.
    const [record] = reservations;
    assert(record, "captured a fallback reservation");
    const pending = record.pending as JsonRecord;
    const before = pending.before as JsonRecord;
    const proof = record.rollbackHealthBuild as JsonRecord;
    const attempt = record.attempt as JsonRecord;
    const operation = {
      committed: "update",
      startup: "startup_recovery",
      reenabled: "enable",
    }[origin];
    assert(
      pending.phase === "OLD_STOPPED" &&
        pending.op === operation &&
        record.rollbackDigest === fallback &&
        before.rollbackDigest === fallback &&
        proof &&
        JSON.stringify(before.rollbackHealthBuild) === JSON.stringify(proof) &&
        !(attempt.attemptedDigests as string[]).includes(fallback) &&
        !(attempt.rejectedDigests as string[]).includes(fallback),
      "reservation is untried and refers to the verified fallback",
    );
    const path = PathUtils.join(root, "state.json");
    const open = () =>
      createM0FeatureHostForTests(true, root, true, undefined, options);
    if (origin === "reenabled") {
      assertEquals(pending.txId, "proof-resume", "original enable transaction");
      assertEquals(
        before.desiredEnabled,
        true,
        "fallback follows committed enable",
      );
      assertEquals(record.desiredEnabled, true, "new enabled intent durable");
      assertEquals(
        uninterrupted.desiredEnabled,
        true,
        "uninterrupted fallback stays enabled",
      );
      assertEquals(
        uninterrupted.lastOutcome?.status,
        "failed_restored",
        "uninterrupted restoration",
      );

      // A current stop always wins over the old enabled snapshot.
      await seedRecord(root, { ...record, desiredEnabled: false });
      reopened = await open();
      assertEquals(
        reopened.host.diagnostics.desiredEnabled,
        false,
        "honor current stop",
      );
      assertEquals(
        reopened.host.evaluationCountForTests,
        0,
        "no disabled fallback",
      );
      await reopened.shutdownForRestartForTests();

      await seedRecord(root, record);
      reopened = await open();
      const resumed = reopened.host.diagnostics;
      assertEquals(
        resumed.desiredEnabled,
        true,
        "interruption cannot undo committed enable",
      );
      assertEquals(
        resumed.selectedDigest,
        uninterrupted.selectedDigest,
        "same fallback",
      );
      assertEquals(
        resumed.rollbackDigest,
        null,
        "abandoned v2 not retained as LKG",
      );
      assertEquals(resumed.lastOutcome?.txId, pending.txId, "same transaction");
      assertEquals(
        resumed.lastOutcome?.status,
        "failed_restored",
        "same receipt",
      );
      assertEquals(
        reopened.host.evaluationCountForTests,
        1,
        "one resumed fallback",
      );
      assertEquals(reopened.host.recoveryStatus, "active", "v1 is active");
      await reopened.shutdownForRestartForTests();

      const spent = reservations.find(({ attempt }) =>
        (attempt as { attemptedDigests: string[] }).attemptedDigests.includes(
          fallback,
        )
      );
      assert(spent, "fallback attempt was consumed");
      await seedRecord(root, spent);
      reopened = await open();
      assertEquals(
        reopened.host.recoveryStatus,
        "quarantined",
        "spent fallback remains blocked",
      );
      assertEquals(
        reopened.host.diagnostics.desiredEnabled,
        true,
        "no fabricated user stop",
      );
      assertEquals(
        reopened.host.evaluationCountForTests,
        0,
        "no second attempt",
      );
      await reopened.shutdownForRestartForTests();
    }
    // Only the build proof changes, including its copy in pending.before.
    const evaluations = m0PayloadEvaluationsForTests();
    for (const field of ["hostBuildId", "runtimeBuildId"]) {
      const stale = { ...proof, [field]: "previous-build" };
      await seedRecord(root, {
        ...record,
        rollbackHealthBuild: stale,
        pending: {
          ...pending,
          before: { ...before, rollbackHealthBuild: stale },
        },
      });
      reopened = await open();
      const state = reopened.host.diagnostics;
      assertEquals(
        m0PayloadEvaluationsForTests(),
        evaluations,
        field + " mismatch prevents evaluation",
      );
      assertEquals(
        reopened.host.recoveryStatus,
        "quarantined",
        "no eligible fallback",
      );
      assertEquals(
        state.selectedDigest,
        M0_FIXTURES.v2.digest,
        "v1 not selected",
      );
      assertEquals(state.desiredEnabled, true, "intent preserved");
      assertEquals(
        state.lastOutcome?.txId,
        pending.txId,
        "same recovery request",
      );
      assertEquals(
        state.lastOutcome?.status,
        "failed_quarantined",
        "durable quarantine",
      );
      assertEquals(state.pending, null, "no pending fallback");
      const quarantined = await IOUtils.readUTF8(path);
      await reopened.shutdownForRestartForTests();
      reopened = await open();
      assertEquals(
        reopened.host.recoveryStatus,
        "quarantined",
        "restart remains blocked",
      );
      assertEquals(
        m0PayloadEvaluationsForTests(),
        evaluations,
        "no restart retry",
      );
      assertEquals(
        await IOUtils.readUTF8(path),
        quarantined,
        "restart leaves the journal untouched",
      );
      await reopened.shutdownForRestartForTests();
    }
  } finally {
    await finishTestHosts(first, reopened);
  }
}

async function testCommittedFallbackResumesAcrossInterruptions(): Promise<
  void
> {
  let first: M0TestHostHandle | null = null;
  let reopened: M0TestHostHandle | null = null;
  try {
    first = await createM0FeatureHostForTests(true);
    first.excludeWindowsForTests();
    await first.host.install("committed-fallback-install", 0, "v1");
    await first.host.enable(
      "committed-fallback-enable",
      first.host.diagnostics.stateRevision,
    );
    await first.host.update(
      "committed-fallback-update-v2",
      first.host.diagnostics.stateRevision,
      "v2",
    );
    const committed = first.committedPendingPublishRecordForTests();
    assert(
      committed !== null,
      "capture actual committed-pending journal write",
    );
    const committedOutcome = committed.lastOutcome as JsonRecord;
    assertEquals(
      committedOutcome.status,
      "committed_pending_publish",
      "captured state is the emitted committed-pending write",
    );
    const txId = committedOutcome.txId;
    assert(typeof txId === "string", "committed write retains its transaction");
    const root = first.root;
    const committedRevision = Number(committed.stateRevision);
    await first.shutdownForRestartForTests();
    await seedRecord(root, committed);

    const evaluationsBeforeRecovery = m0PayloadEvaluationsForTests();
    for (let interruption = 0; interruption < 2; interruption += 1) {
      let interrupted = false;
      try {
        await createM0FeatureHostForTests(true, root, true, {
          mode: "after_replace",
        });
      } catch {
        interrupted = true;
      }
      assert(
        interrupted,
        `interruption ${interruption + 1} follows the actual fallback write`,
      );
      const persisted = await IOUtils.readJSON(
        PathUtils.join(root, "state.json"),
      ) as JsonRecord;
      const pending = persisted.pending as JsonRecord;
      const attempt = persisted.attempt as JsonRecord;
      assertEquals(
        persisted.stateRevision,
        committedRevision + interruption + 1,
        "each interruption leaves one incremented emitted journal revision",
      );
      assertEquals(
        persisted.lastOutcome &&
          (persisted.lastOutcome as JsonRecord).status,
        "committed_pending_publish",
        "committed selection remains authoritative",
      );
      assertEquals(persisted.selectedVersion, "v2", "committed v2 is retained");
      assertEquals(
        persisted.desiredEnabled,
        true,
        "enabled intent is retained",
      );
      assertEquals(pending.phase, "OLD_STOPPED", "fallback is durably pending");
      assertEquals(
        pending.txId,
        txId,
        "fallback keeps the original transaction",
      );
      assertEquals(pending.targetVersion, "v1", "fallback target is persisted");
      assertEquals(
        pending.targetDigest,
        M0_FIXTURES.v1.digest,
        "persisted target has the exact v1 digest",
      );
      assertEquals(
        attempt.originTxId,
        txId,
        "attempt episode keeps original tx",
      );
      assertEquals(
        attempt.targetDigest,
        M0_FIXTURES.v1.digest,
        "attempt target matches the emitted pending target",
      );
      assertEquals(
        JSON.stringify(attempt.request),
        JSON.stringify(committedOutcome.request),
        "attempt request remains the original update descriptor",
      );
      const attemptedDigests = attempt.attemptedDigests as string[];
      assert(
        attemptedDigests.includes(M0_FIXTURES.v2.digest),
        "the committed candidate remains counted in the episode",
      );
      assert(
        !attemptedDigests.includes(M0_FIXTURES.v1.digest),
        "the interrupted fallback is still unattempted",
      );
    }
    assertEquals(
      m0PayloadEvaluationsForTests(),
      evaluationsBeforeRecovery,
      "repeated interruption before marking evaluates no fallback",
    );

    reopened = await createM0FeatureHostForTests(true, root, true);
    assertEquals(
      reopened.host.diagnostics.selectedVersion,
      "v1",
      "next open resumes the unattempted fallback",
    );
    assertEquals(
      reopened.host.diagnostics.desiredEnabled,
      true,
      "fallback recovery preserves enabled intent",
    );
    assertEquals(
      reopened.host.diagnostics.lastOutcome?.txId,
      txId,
      "fallback finalization reports the original transaction",
    );
    assertEquals(
      reopened.host.diagnostics.lastOutcome?.status,
      "failed_restored",
      "fallback finalization reports the original update as restored",
    );
    const recoveredOutcome = reopened.host.queryOutcome(txId);
    assert(
      recoveredOutcome !== "outcome_unknown_or_expired",
      "original transaction outcome remains retained",
    );
    assertEquals(
      recoveredOutcome.status,
      "failed_restored",
      "original transaction outcome is queryable after recovery",
    );
    assertEquals(reopened.host.diagnostics.pending, null, "pending is cleared");
    assertEquals(reopened.host.diagnostics.attempt, null, "episode is cleared");
    assertEquals(
      m0PayloadEvaluationsForTests() - evaluationsBeforeRecovery,
      1,
      "the unattempted v1 fallback is evaluated exactly once",
    );
    assertEquals(
      reopened.host.diagnostics.rollbackVersion,
      null,
      "unpublished v2 is not restored as v1's rollback target",
    );
    assertEquals(
      reopened.host.diagnostics.rollbackDigest,
      null,
      "unpublished v2 digest is not retained for rollback",
    );
    const evaluationsBeforeRollback = m0PayloadEvaluationsForTests();
    let rollbackError: unknown = null;
    try {
      await reopened.host.rollback(
        "committed-fallback-cannot-reselect-v2",
        reopened.host.diagnostics.stateRevision,
      );
    } catch (error) {
      rollbackError = error;
    }
    assertEquals(
      errorMessage(rollbackError),
      "missing target version",
      "rollback cannot reselect the abandoned committed v2",
    );
    assertEquals(
      reopened.host.diagnostics.selectedVersion,
      "v1",
      "rejected rollback keeps the restored v1 selection",
    );
    assertEquals(
      m0PayloadEvaluationsForTests(),
      evaluationsBeforeRollback,
      "rejected rollback does not evaluate the abandoned candidate",
    );

    assertEquals(
      (await reopened.host.update(
        "committed-rollback-update-v2",
        reopened.host.diagnostics.stateRevision,
        "v2",
      )).status,
      "succeeded",
      "adjacent rollback scenario prepares v2",
    );
    const rollbackTxId = "committed-rollback-v1";
    assertEquals(
      (await reopened.host.rollback(
        rollbackTxId,
        reopened.host.diagnostics.stateRevision,
      )).status,
      "succeeded",
      "normal rollback commits v1",
    );
    assertEquals(
      reopened.host.diagnostics.rollbackVersion,
      "v2",
      "normal rollback first retains displaced v2",
    );
    const rollbackCommitted = reopened.committedPendingPublishRecordForTests();
    assert(
      rollbackCommitted !== null,
      "capture actual committed-pending rollback write",
    );
    assertEquals(
      (rollbackCommitted.lastOutcome as JsonRecord).status,
      "committed_pending_publish",
      "adjacent recovery seed is an emitted committed rollback",
    );
    const rollbackRoot = reopened.root;
    const rollbackRecoveryEvaluations = m0PayloadEvaluationsForTests();
    await reopened.shutdownForRestartForTests();
    await seedRecord(rollbackRoot, rollbackCommitted);
    reopened = await createM0FeatureHostForTests(true, rollbackRoot, true);
    assertEquals(
      reopened.host.diagnostics.selectedVersion,
      "v2",
      "committed rollback recovery restores the prior v2 selection",
    );
    assertEquals(
      reopened.host.diagnostics.rollbackVersion,
      null,
      "unpublished rollback candidate is not retained as rollback",
    );
    assertEquals(
      reopened.host.diagnostics.lastOutcome?.txId,
      rollbackTxId,
      "adjacent recovery retains the original rollback transaction",
    );
    assertEquals(
      reopened.host.diagnostics.lastOutcome?.status,
      "failed_restored",
      "adjacent committed rollback recovery is restored",
    );
    const rollbackRecoveryOutcome = reopened.host.queryOutcome(rollbackTxId);
    assert(
      rollbackRecoveryOutcome !== "outcome_unknown_or_expired",
      "adjacent rollback transaction outcome remains retained",
    );
    assertEquals(
      rollbackRecoveryOutcome.status,
      "failed_restored",
      "adjacent rollback transaction remains queryable as restored",
    );
    assertEquals(
      m0PayloadEvaluationsForTests() - rollbackRecoveryEvaluations,
      1,
      "adjacent committed rollback evaluates one fallback candidate",
    );
    const rollbackEvaluationsAfterRecovery = m0PayloadEvaluationsForTests();
    let adjacentRollbackError: unknown = null;
    try {
      await reopened.host.rollback(
        "committed-rollback-cannot-reselect-v1",
        reopened.host.diagnostics.stateRevision,
      );
    } catch (error) {
      adjacentRollbackError = error;
    }
    assertEquals(
      errorMessage(adjacentRollbackError),
      "missing target version",
      "rollback cannot reselect the abandoned committed v1",
    );
    assertEquals(
      m0PayloadEvaluationsForTests(),
      rollbackEvaluationsAfterRecovery,
      "adjacent rejected rollback does not evaluate the abandoned candidate",
    );
  } finally {
    await finishTestHosts(first, reopened);
  }
}

function testPinnedCompatibilityPreflight(): void {
  const evaluationsBefore = m0PayloadEvaluationsForTests();
  assert(
    isM0FixtureCompatibleForTests(
      "v1",
      "m0-schema-2",
      Services.appinfo.appBuildID,
      ["window-marker"],
    ),
    "pinned host/runtime/capability tuple is accepted",
  );
  assert(
    !isM0FixtureCompatibleForTests(
      "v1",
      "m0-schema-1",
      Services.appinfo.appBuildID,
      ["window-marker"],
    ),
    "unsupported host schema is rejected",
  );
  assert(
    !isM0FixtureCompatibleForTests(
      "v1",
      "m0-schema-2",
      `${Services.appinfo.appBuildID}-other`,
      ["window-marker"],
    ),
    "unsupported runtime build is rejected",
  );
  assert(
    !isM0FixtureCompatibleForTests(
      "v1",
      "m0-schema-2",
      Services.appinfo.appBuildID,
      [],
    ),
    "missing required capability is rejected",
  );
  assertEquals(
    m0PayloadEvaluationsForTests(),
    evaluationsBefore,
    "compatibility preflight performs no payload evaluation",
  );
}

async function testInvalidSelectedFallbackAndCorruptRecord(): Promise<void> {
  let first: M0TestHostHandle | null = null;
  let reopened: M0TestHostHandle | null = null;
  try {
    first = await createM0FeatureHostForTests(true);
    await first.host.install("invalid-install", 0, "v1");
    await first.host.enable(
      "invalid-enable",
      first.host.diagnostics.stateRevision,
    );
    await first.host.disable(
      "invalid-disable-to-cache-broken",
      first.host.diagnostics.stateRevision,
    );
    await first.host.update(
      "invalid-cache-broken",
      first.host.diagnostics.stateRevision,
      "broken",
    );
    await first.host.update(
      "invalid-restore-pointer",
      first.host.diagnostics.stateRevision,
      "v1",
    );
    await first.host.enable(
      "invalid-reenable-v1",
      first.host.diagnostics.stateRevision,
    );
    const root = first.root;
    await first.shutdownForRestartForTests();
    const state = recordCopy(first);
    const proof = state.selectedHealthBuild;
    state.selectedVersion = "broken";
    state.selectedDigest = M0_FIXTURES.broken.digest;
    state.selectedHealth = "unverified";
    state.selectedHealthBuild = null;
    state.rollbackVersion = "v1";
    state.rollbackDigest = M0_FIXTURES.v1.digest;
    state.rollbackHealthBuild = proof;
    state.stateRevision = Number(state.stateRevision) + 1;
    await seedRecord(root, state);
    reopened = await createM0FeatureHostForTests(true, root, true);
    assertEquals(
      reopened.host.evaluationCountForTests,
      2,
      "selected failure uses one fallback evaluation",
    );
    assertEquals(
      reopened.host.diagnostics.selectedVersion,
      "v1",
      "fallback becomes selected",
    );
    assertEquals(
      reopened.host.diagnostics.rollbackVersion,
      null,
      "failed selection is not promoted to rollback",
    );

    await reopened.shutdownForRestartForTests();
    const corrupt = {
      schemaVersion: 1,
      featureId: "experimental-local-sample",
    };
    await seedRecord(root, corrupt);
    const evaluations = m0PayloadEvaluationsForTests();
    let rejected = false;
    try {
      await createM0FeatureHostForTests(true, root, true);
    } catch {
      rejected = true;
    }
    assert(rejected, "incompatible schema is rejected");
    assertEquals(
      m0PayloadEvaluationsForTests(),
      evaluations,
      "corrupt record is rejected before payload evaluation",
    );
  } finally {
    await finishTestHosts(first, reopened);
  }
}

async function testPreflightRejectedDigestFallback(): Promise<void> {
  let first: M0TestHostHandle | null = null;
  let reopened: M0TestHostHandle | null = null;
  try {
    first = await createM0FeatureHostForTests(true);
    await first.host.install("preflight-install", 0, "v1");
    await first.host.enable(
      "preflight-enable",
      first.host.diagnostics.stateRevision,
    );
    await first.host.update(
      "preflight-update",
      first.host.diagnostics.stateRevision,
      "v2",
    );
    await first.host.rollback(
      "preflight-rollback",
      first.host.diagnostics.stateRevision,
    );
    const root = first.root;
    await first.shutdownForRestartForTests();
    await IOUtils.writeUTF8(
      PathUtils.join(root, "packages", `${M0_FIXTURES.v1.digest}.js`),
      "not the pinned fixture",
    );
    reopened = await createM0FeatureHostForTests(true, root, true);
    assertEquals(
      reopened.host.evaluationCountForTests,
      1,
      "preflight-rejected selected digest is never evaluated",
    );
    assertEquals(
      reopened.host.runningLifecycleForTests?.health(),
      "v2:1",
      "one independently verified fallback is activated",
    );
    assertEquals(
      reopened.host.diagnostics.selectedVersion,
      "v2",
      "fallback is durably selected",
    );
    assertEquals(
      reopened.host.diagnostics.rollbackVersion,
      null,
      "fallback consumes the stale pointer",
    );
  } finally {
    await finishTestHosts(first, reopened);
  }
}

// Expiring a recovery must stop preflight itself. Counting evaluations alone
// cannot distinguish an untouched package from a second failed verification.
export async function testRecoveryPreflightBudget(): Promise<void> {
  let first: M0TestHostHandle | null = null;
  let reopened: M0TestHostHandle | null = null;
  try {
    first = await createM0FeatureHostForTests(true);
    first.excludeWindowsForTests();
    const { host, root } = first;
    await host.install("budget-install", 0, "v1");
    await host.enable("budget-enable", host.diagnostics.stateRevision);
    await host.update("budget-update", host.diagnostics.stateRevision, "v2");
    const initial = recordCopy(first);
    assertEquals(initial.selectedVersion, "v2", "selected candidate");
    assertEquals(initial.rollbackVersion, "v1", "verified fallback");
    await first.shutdownForRestartForTests();
    const selected = M0_FIXTURES.v2.digest;
    const fallback = M0_FIXTURES.v1.digest;
    for (const digest of [selected, fallback]) {
      await IOUtils.writeUTF8(
        PathUtils.join(root, "packages", `${digest}.js`),
        "not the pinned fixture",
      );
    }

    const reservations: JsonRecord[] = [];
    for (
      const phase of ["rejected", "prepared", "reserved", "control", "resume"]
    ) {
      // Replay only the real durable write immediately before fallback
      // preflight. The restarted process must account for both rejections.
      if (phase === "resume") {
        assert(reservations.length === 1, "control reserved v1");
      }
      await seedRecord(root, phase === "resume" ? reservations[0] : initial);
      let now = 0;
      let lateWrites = 0;
      let bothRejected = 0;
      reopened = await createM0FeatureHostForTests(
        true,
        root,
        true,
        undefined,
        {
          recoveryNowForTests: () => now,
          afterDurableWriteForTests(record) {
            const pending = record.pending as JsonRecord | null;
            if (pending) {
              if (now) lateWrites++;
              const attempt = record.attempt as JsonRecord;
              const rejected = attempt.rejectedDigests as string[];
              if (rejected.length === 2) bothRejected++;
              const step = pending.targetDigest === fallback
                ? "reserved"
                : rejected.length === 1
                ? "rejected"
                : "prepared";
              if (
                phase === "control" && step === "reserved" &&
                rejected.length === 1
              ) {
                reservations.push(record);
              }
              if (step === phase) now = 30_000;
            }
            return Promise.resolve();
          },
        },
      );
      const state = reopened.host.diagnostics;
      const timedOut = phase !== "control" && phase !== "resume";
      assertEquals(Boolean(now), timedOut, "observed " + phase);
      assertEquals(
        lateWrites,
        0,
        "no pending write after " + phase + " expired",
      );
      assertEquals(
        bothRejected,
        timedOut ? 0 : 1,
        "no repeated fallback after " + phase,
      );
      assertEquals(
        state.attempt?.rejectedDigests.join(),
        (phase === "prepared"
          ? []
          : timedOut
          ? [selected]
          : [selected, fallback]).join(),
        "only packages actually rejected at " + phase,
      );
      if (timedOut) {
        assertEquals(state.blockedReason, "recovery-deadline", phase);
      }
      assertEquals(state.lastOutcome?.status, "failed_quarantined", phase);
      assertEquals(state.pending, null, phase);
      assertEquals(reopened.host.evaluationCountForTests, 0, phase);
      await reopened.shutdownForRestartForTests();
      reopened = await createM0FeatureHostForTests(true, root, true);
      assertEquals(reopened.host.recoveryStatus, "quarantined", phase);
      assertEquals(
        reopened.host.diagnostics.stateRevision,
        state.stateRevision,
        "restart is read-only",
      );
      assertEquals(
        reopened.host.evaluationCountForTests,
        0,
        "no restart retry",
      );
      await reopened.shutdownForRestartForTests();
    }
  } finally {
    await finishTestHosts(first, reopened);
  }
}

async function testDisableQuarantineDiagnostics(
  fault: "before_replace" | "after_replace" | null,
): Promise<void> {
  const session = await createM0FeatureHostForTests(true);
  try {
    const { host } = session;
    await host.install("stop-install", 0, "v1");
    await host.enable("stop-enable", host.diagnostics.stateRevision);
    const [id] = host.windowIdsForTests;
    assert(id, "a normal window is attached");
    const secret = "https://example.invalid/?form=private";
    let releases = 0;
    session.registerWindowCleanupForTests(id, () => {
      releases++;
      throw new Error(secret);
    });
    const revision = host.diagnostics.stateRevision;
    // Let PREPARED succeed and fail only the quarantine write.
    if (fault) session.failNextWriteForTests(fault, 1);
    const result = await host.disable("stop-request", revision);
    assertEquals(releases, 1, "one cleanup attempt");
    assertEquals(
      result.status,
      fault ? "storage_failed" : "failed_quarantined",
      "no durable receipt is inferred from cleanup",
    );
    assertEquals(host.recoveryStatus, "quarantined", "no live owner");
    assertEquals(host.runningLifecycleForTests, null, "runtime retired");
    const disk = await IOUtils.readJSON(
      PathUtils.join(session.root, "state.json"),
    ) as JsonRecord;
    const replaced = fault !== "before_replace";
    assertEquals(
      disk.stateRevision,
      revision + (replaced ? 2 : 1),
      "no diagnostic write or retry",
    );
    const reason = "disable-cleanup-failure";
    assertEquals(
      disk.blockedReason,
      replaced ? reason : null,
      "disk reflects the actual replacement",
    );
    assert(!JSON.stringify(disk).includes(secret), "no exception in journal");
    assertEquals(
      host.diagnostics.blockedReason,
      fault ? null : reason,
      "unconfirmed writes do not alter the in-memory journal",
    );
    assertEquals(
      host.recoveryQuarantineReason,
      reason,
      "Core retains the exact cleanup category even without a durable receipt",
    );
    assertEquals(host.recoveryStorageFailure, !!fault, "separate storage flag");
  } finally {
    await session.cleanup();
  }
}

async function testWriteFailureBoundaries(): Promise<void> {
  let session: M0TestHostHandle | null = null;
  try {
    session = await createM0FeatureHostForTests(true);
    await session.host.install("write-install", 0, "v1");
    await session.host.enable(
      "write-enable",
      session.host.diagnostics.stateRevision,
    );
    const runtime = session.host.runningLifecycleForTests;
    const revision = session.host.diagnostics.stateRevision;
    let badTransactionRejected = false;
    try {
      await session.host.disable("", revision);
    } catch {
      badTransactionRejected = true;
    }
    assert(
      badTransactionRejected,
      "empty transaction ID is rejected before writes",
    );
    let unsafeRevisionRejected = false;
    try {
      await session.host.disable(
        "unsafe-revision",
        Number.MAX_SAFE_INTEGER + 1,
      );
    } catch {
      unsafeRevisionRejected = true;
    }
    assert(unsafeRevisionRejected, "unsafe revision is rejected before writes");
    assertEquals(
      session.host.diagnostics.stateRevision,
      revision,
      "invalid descriptors do not mutate state",
    );
    session.failNextWriteForTests("before_replace");
    const disabled = await session.host.disable(
      "disable-before-write",
      session.host.diagnostics.stateRevision,
    );
    assertEquals(
      disabled.status,
      "storage_failed",
      "pre-replace disable failure is reported",
    );
    assert(
      session.host.runningLifecycleForTests === runtime,
      "pre-replace disable failure leaves old runtime untouched",
    );
    assertEquals(runtime?.health(), "v1:1", "old generation remains callable");

    session.failNextWriteForTests("after_replace");
    const uncertain = await session.host.disable("disable-uncertain", revision);
    assertEquals(
      uncertain.status,
      "storage_failed",
      "no success on uncertain write",
    );
    assertEquals(session.host.recoveryStatus, "quarantined", "runtime blocked");
    assertEquals(
      session.host.runningLifecycleForTests,
      null,
      "no live runtime",
    );
    assertThrows(() => runtime?.health(), "uncertain stop retires the wrapper");
    assertEquals(
      session.host.windowIdsForTests.length,
      0,
      "all windows detached",
    );
    const pending = await IOUtils.readJSON(
      PathUtils.join(session.root, "state.json"),
    ) as JsonRecord;
    assertEquals(
      pending.desiredEnabled,
      false,
      "durable disable intent preserved",
    );
    assertEquals(
      (pending.pending as JsonRecord).txId,
      "disable-uncertain",
      "restart resolves the pending operation",
    );
    assertEquals(pending.stateRevision, revision + 1, "no compensating write");
  } finally {
    if (session) await finishTestHosts(session);
  }
}

async function testTerminalWriteUncertainty(): Promise<void> {
  for (const mode of ["before_replace", "after_replace"] as const) {
    let session: M0TestHostHandle | null = null;
    let reopened: M0TestHostHandle | null = null;
    try {
      session = await createM0FeatureHostForTests(true);
      await session.host.install(`terminal-install-${mode}`, 0, "v1");
      session.failNextWriteForTests(mode, 5);
      const result = await session.host.enable(
        `terminal-enable-${mode}`,
        session.host.diagnostics.stateRevision,
      );
      assertEquals(
        result.status,
        "storage_failed",
        `${mode} terminal write never reports success`,
      );
      assertEquals(
        session.host.runningLifecycleForTests,
        null,
        "uncertain terminal write stops runtime",
      );
      if (mode === "after_replace") {
        assertEquals(
          session.host.diagnostics.lastOutcome?.status,
          "succeeded",
          "durable success is preserved after replace error",
        );
        assertEquals(
          session.host.diagnostics.attempt,
          null,
          "durable terminal success cleared episode atomically",
        );
      } else {
        assertEquals(
          session.host.diagnostics.lastOutcome?.status,
          "failed_quarantined",
          "unfinished transaction is best-effort quarantined",
        );
        assert(
          session.host.diagnostics.attempt !== null,
          "quarantine retains attempt budget",
        );
        assertEquals(
          session.host.diagnostics.desiredEnabled,
          true,
          "quarantine preserves enabled intent",
        );
      }
      const root = session.root;
      await session.shutdownForRestartForTests();
      reopened = await createM0FeatureHostForTests(true, root, true);
      const durableOutcome = reopened.host.queryOutcome(
        `terminal-enable-${mode}`,
      );
      assertEquals(
        durableOutcome === "outcome_unknown_or_expired"
          ? null
          : durableOutcome.status,
        mode === "after_replace" ? "succeeded" : "failed_quarantined",
        `${mode} finalization state survives actual reopen`,
      );
      assertEquals(
        reopened.host.evaluationCountForTests,
        mode === "after_replace" ? 1 : 0,
        `${mode} reopen respects durable terminal or quarantine`,
      );
    } finally {
      await finishTestHosts(session, reopened);
    }
  }
}

async function testDurableDisableAndBuildMismatch(
  reenable: boolean,
): Promise<void> {
  let first: M0TestHostHandle | null = null;
  let reopened: M0TestHostHandle | null = null;
  try {
    first = await createM0FeatureHostForTests(true);
    await first.host.install("disable-restart-install", 0, "v1");
    await first.host.enable(
      "disable-restart-enable",
      first.host.diagnostics.stateRevision,
    );
    const root = first.root;
    await first.host.disable(
      "disable-restart",
      first.host.diagnostics.stateRevision,
    );
    await first.shutdownForRestartForTests();
    reopened = await createM0FeatureHostForTests(true, root, true);
    assertEquals(
      reopened.host.evaluationCountForTests,
      0,
      "durable disable startup performs zero evaluation",
    );
    assertEquals(
      reopened.host.diagnostics.desiredEnabled,
      false,
      "durable disable remains authoritative",
    );
    if (reenable) {
      // Exercise the build proof independently, with a real enable receipt.
      const resumed = await reopened.host.enable(
        "disable-restart-resume",
        reopened.host.diagnostics.stateRevision,
      );
      assertEquals(resumed.status, "succeeded", "explicitly enabled again");
      assertEquals(reopened.host.diagnostics.desiredEnabled, true, "enabled");
    }
    await reopened.shutdownForRestartForTests();

    const state = recordCopy(reopened);
    if (!reenable) state.desiredEnabled = true;
    state.selectedVersion = "v1";
    state.selectedDigest = M0_FIXTURES.v1.digest;
    state.selectedHealth = "unverified";
    state.selectedHealthBuild = null;
    state.rollbackVersion = "v2";
    state.rollbackDigest = M0_FIXTURES.v2.digest;
    state.rollbackHealthBuild = {
      hostBuildId: "old-host",
      runtimeBuildId: "old-runtime",
    };
    const request = operationRequest(
      "update",
      Number(state.stateRevision),
      "broken",
    );
    const txId = "build-mismatch-update";
    const targetDigest = M0_FIXTURES.broken.digest;
    state.pending = {
      op: "update",
      txId,
      request,
      before: recordSnapshot(state),
      targetVersion: "broken",
      targetDigest,
      phase: "OLD_STOPPED",
    };
    state.attempt = {
      recoveryEpoch: "build-mismatch-episode",
      originTxId: txId,
      request,
      targetDigest,
      attemptedDigests: [targetDigest],
      rejectedDigests: [],
    };
    state.stateRevision = Number(state.stateRevision) + 1;
    await seedRecord(root, state);
    const path = PathUtils.join(root, "state.json");
    if (!reenable) {
      // The original fixture also flipped the stopped bit and put the
      // invented enabled state in pending.before. Preserve this case: it
      // must be rejected even before build proofs can trigger a write.
      const original = await IOUtils.readUTF8(path);
      const evaluations = m0PayloadEvaluationsForTests();
      let rejected = false, writes = 0;
      try {
        reopened = await createM0FeatureHostForTests(
          true,
          root,
          true,
          undefined,
          {
            afterDurableWriteForTests() {
              writes++;
              return Promise.resolve();
            },
          },
        );
      } catch (error) {
        rejected = errorMessage(error) === "invalid M0 state record";
      }
      assert(rejected, "an interrupted update cannot undo the prior stop");
      assertEquals(
        m0PayloadEvaluationsForTests(),
        evaluations,
        "no evaluation",
      );
      assertEquals(writes, 0, "no repair writes");
      assertEquals(
        await IOUtils.readUTF8(path),
        original,
        "kept original bytes",
      );
      return;
    }
    reopened = await createM0FeatureHostForTests(true, root, true);
    assertEquals(
      reopened.host.evaluationCountForTests,
      0,
      "wrong-build before and rollback proofs are not evaluated",
    );
    assert(
      reopened.host.diagnostics.blockedReason !== null,
      "unrecoverable build mismatch is durably blocked",
    );
    assertEquals(
      reopened.host.diagnostics.desiredEnabled,
      true,
      "quarantine keeps desired-enabled for diagnosis",
    );
    const durable = await IOUtils.readJSON(path) as JsonRecord;
    assertEquals(
      durable.blockedReason,
      reopened.host.diagnostics.blockedReason,
      "build mismatch persisted",
    );
    assertEquals(durable.desiredEnabled, true, "durable quarantine intent");
  } finally {
    await finishTestHosts(first, reopened);
  }
}

// Hold only the test windows at "created". Deliver readiness to the new
// host without re-running Gecko startup in the runner or another host.
function holdWindowReadiness(windows: readonly Window[]) {
  const topic = "browser-delayed-startup-finished";
  const observers = () => {
    const result = new Set<nsISupports>();
    const list = Services.obs.enumerateObservers(topic);
    while (list.hasMoreElements()) result.add(list.getNext());
    return result;
  };
  const before = observers();
  const restores: (() => void)[] = [];
  const restore = () => {
    for (const reset of restores.splice(0)) reset();
  };
  try {
    for (const win of windows) {
      const init = (win as Window & { gBrowserInit: object }).gBrowserInit;
      const key = "delayedStartupFinished";
      const original = Object.getOwnPropertyDescriptor(init, key);
      Object.defineProperty(init, key, { value: false, configurable: true });
      restores.push(() => {
        if (original) Object.defineProperty(init, key, original);
        else Reflect.deleteProperty(init, key);
      });
    }
  } catch (error) {
    restore();
    throw error;
  }
  return {
    restore,
    ownedObserver() {
      const added = [...observers()].filter((item) => !before.has(item));
      assertEquals(added.length, 1, "only the owned host subscribes");
      const observer = added[0].QueryInterface?.(Ci.nsIObserver);
      if (!observer || typeof observer === "function") {
        throw new Error("expected the host's object observer");
      }
      return (win: Window) =>
        observer.observe(win as unknown as nsISupports, topic, "");
    },
  };
}

async function testLateReadinessDuringEnable(): Promise<void> {
  const late = openTestBrowserWindow();
  let session: M0TestHostHandle | undefined;
  let startup: ReturnType<typeof holdWindowReadiness> | undefined;
  try {
    await waitForDelayedStartup(late);
    startup = holdWindowReadiness([late]);
    session = await createM0FeatureHostForTests(
      true,
      undefined,
      false,
      undefined,
      {
        onlyWindowsForTests: [late],
      },
    );
    const ready = startup.ownedObserver();
    const host = session.host;
    await host.install("late-ui-install", 0, "v1");
    const enabled = await within(
      host.enable("late-ui-enable", host.diagnostics.stateRevision),
      5_000,
      "enable while UI is pending",
    );
    assertEquals(
      enabled.status,
      "succeeded",
      "window readiness is not profile readiness",
    );
    assertEquals(
      host.windowIdsForTests.length,
      0,
      "no window reference before readiness",
    );
    assertEquals(
      host.windowLifecycleDiagnosticsForTests.admissionTasks,
      0,
      "no admission before readiness",
    );
    assertEquals(
      host.windowLifecycleDiagnosticsForTests.pendingStartup,
      1,
      "one pending window",
    );
    assertEquals(
      host.runningScopeDiagnosticsForTests.childScopes,
      0,
      "no scope before readiness",
    );
    const root = late.document.documentElement;
    assert(
      !root.hasAttribute("data-floorp-hotfix-m0"),
      "no effects before readiness",
    );
    const next = await host.update(
      "late-ui-update",
      host.diagnostics.stateRevision,
      "v2",
    );
    assertEquals(
      next.status,
      "succeeded",
      "replacement succeeds before readiness",
    );
    assertEquals(
      host.windowIdsForTests.length,
      0,
      "replacement still excludes the unready window",
    );
    startup.restore();
    for (let i = 0; i < 2; i++) ready(late);
    await waitForCondition(
      () =>
        host.windowLifecycleDiagnosticsForTests.admissionTasks === 0 &&
        root.hasAttribute("data-floorp-hotfix-m0"),
      "current generation admitted on readiness",
    );
    assertEquals(host.windowIdsForTests.length, 1, "exactly one reference");
    assertEquals(
      host.runningScopeDiagnosticsForTests.childScopes,
      1,
      "one child scope",
    );
    assertEquals(
      host.runningLifecycleForTests?.health(),
      "v2:1",
      "only the latest generation attached",
    );
    assertEquals(
      host.windowLifecycleDiagnosticsForTests.pendingStartup,
      0,
      "startup observer released the pending window",
    );
    assertEquals(
      host.diagnostics.blockedReason,
      null,
      "delay did not quarantine the feature",
    );
    const disabled = await host.disable(
      "late-ui-disable",
      host.diagnostics.stateRevision,
    );
    assertEquals(disabled.status, "succeeded", "disable succeeds");
    assert(
      !root.hasAttribute("data-floorp-hotfix-m0"),
      "disable removes the single registration",
    );
  } finally {
    startup?.restore();
    if (!late.closed) late.close();
    await session?.cleanup();
  }
}

async function testBoundedWindowAdmissions(): Promise<void> {
  const windows: Window[] = [];
  const gates: ReturnType<M0TestHostHandle["deferWindowAttachForTests"]>[] = [];
  let startup: ReturnType<typeof holdWindowReadiness> | undefined;
  let session: M0TestHostHandle | undefined;
  try {
    for (let i = 0; i < 6; i++) windows.push(openTestBrowserWindow());
    await Promise.all(windows.map(waitForDelayedStartup));
    startup = holdWindowReadiness(windows);
    session = await createM0FeatureHostForTests(
      true,
      undefined,
      false,
      undefined,
      { onlyWindowsForTests: windows },
    );
    const ready = startup.ownedObserver();
    const host = session.host;
    await host.install("burst-install", 0, "v1");
    const enabled = await host.enable(
      "burst-enable",
      host.diagnostics.stateRevision,
    );
    assertEquals(enabled.status, "succeeded", "enable before the ready burst");
    const ids = windows.map((win) => {
      const id = host.windowIdForTests(win);
      assert(id !== null, "each unready main window is tracked");
      return id;
    });
    const runtime = host.runningLifecycleForTests;
    assert(runtime !== null, "ready generation");
    const calls: string[] = [];
    const attach = runtime.attachWindow;
    runtime.attachWindow = function (context, request) {
      calls.push((JSON.parse(context) as { windowId: string }).windowId);
      return attach.call(this, context, request);
    };
    // A readiness gate is consumed synchronously before attachWindow runs.
    // Keep all four pending without holding a lifecycle deadline open.
    startup.restore();
    for (let i = 0; i < windows.length; i++) {
      if (i < 4) gates.push(session.deferWindowAttachForTests(ids[i]));
      ready(windows[i]);
      ready(windows[i]);
    }
    assertEquals(
      host.windowLifecycleDiagnosticsForTests.admissionTasks,
      4,
      "six windows ready in one turn allocate only four admission tasks",
    );
    await within(
      Promise.all(gates.map((g) => g.entered)),
      5_000,
      "first four admissions",
    );
    assertEquals(
      host.windowLifecycleDiagnosticsForTests.readyWaiters,
      4,
      "only admitted windows hold gates",
    );
    assertEquals(
      host.runningScopeDiagnosticsForTests.childScopes,
      0,
      "no scopes allocated before gates open",
    );
    windows[4].close();
    await waitForCondition(
      () => host.windowIdForTests(windows[4]) === null,
      "closed deferred window forgotten",
    );
    assertEquals(
      host.windowLifecycleDiagnosticsForTests.tracked,
      5,
      "surviving deferred window retained",
    );
    assertEquals(
      host.windowLifecycleDiagnosticsForTests.admissionTasks,
      4,
      "close cannot steal an admission",
    );
    assertEquals(
      calls.length,
      0,
      "neither deferred window started an attachment",
    );
    gates[0].release();
    await waitForCondition(
      () =>
        host.windowIdsForTests.includes(ids[5]) &&
        host.windowLifecycleDiagnosticsForTests.admissionTasks === 3,
      "one free slot automatically admits the remaining ready window",
    );
    assertEquals(
      calls.join(),
      [ids[0], ids[5]].join(),
      "only the released and deferred windows attached",
    );
    for (const gate of gates.slice(1)) gate.release();
    await waitForCondition(
      () => host.windowLifecycleDiagnosticsForTests.admissionTasks === 0,
      "all admission slots returned",
    );
    const survivors = ids.filter((_, i) => i !== 4).sort().join();
    assertEquals(
      calls.sort().join(),
      survivors,
      "each surviving window attached exactly once",
    );
    assertEquals(
      host.windowIdsForTests.sort().join(),
      survivors,
      "closed window never published",
    );
    assertEquals(
      host.runningScopeDiagnosticsForTests.childScopes,
      5,
      "one scope for each live window",
    );
    assertEquals(
      host.runningScopeDiagnosticsForTests.resources,
      5,
      "one marker per live window",
    );
    assertEquals(
      host.windowLifecycleDiagnosticsForTests.readyWaiters,
      0,
      "no waiters retained",
    );
    assertEquals(
      host.diagnostics.blockedReason,
      null,
      "capacity never quarantines the owner",
    );
    const live = windows.filter((_, i) => i !== 4);
    const marked = (win: Window) =>
      win.document.documentElement.hasAttribute("data-floorp-hotfix-m0");
    assert(live.every(marked), "all admitted windows published");
    const disabled = await host.disable(
      "burst-disable",
      host.diagnostics.stateRevision,
    );
    assertEquals(
      disabled.status,
      "succeeded",
      "stop after saturated admission",
    );
    assert(!live.some(marked), "all five markers removed");
    assertEquals(
      host.runningScopeDiagnosticsForTests.childScopes,
      0,
      "stop reclaimed every scope",
    );
  } finally {
    startup?.restore();
    for (const gate of gates) gate.release();
    for (const win of windows) if (!win.closed) win.close();
    await session?.cleanup();
  }
}

async function testNativeWindowAdmissionAndClose(): Promise<void> {
  let session: M0TestHostHandle | null = null;
  const ownedWindows: Window[] = [];
  try {
    session = await createM0FeatureHostForTests(true);
    const host = session.host;
    await host.install("m0-window-install", 0, "v1");
    assertEquals(
      (await host.enable("m0-window-enable", host.diagnostics.stateRevision))
        .status,
      "succeeded",
      "first window enables through the parent system module",
    );
    // Packaged test modules run in an ESM global with no ambient window.
    const originalWindow = BrowserWindowTracker.getTopWindow({
      private: false,
    }) as Window | null;
    assert(originalWindow && !originalWindow.closed, "normal runner window");
    const originalId = host.windowIdForTests(originalWindow);
    assert(originalId !== null, "the runner window has a stable host ID");

    const second = openTestBrowserWindow();
    ownedWindows.push(second);
    await waitForDelayedStartup(second);
    await waitForCondition(
      () =>
        host.windowIdForTests(second) !== null &&
        host.windowIdsForTests.includes(host.windowIdForTests(second) ?? ""),
      "new normal window admission",
    );
    const secondId = host.windowIdForTests(second);
    assert(secondId !== null, "new normal window receives a stable ID");
    const marker = second.document.documentElement.getAttribute(
      "data-floorp-hotfix-m0",
    );
    assert(
      marker !== null && !marker.endsWith(":staged"),
      "new window marker is published after core attach succeeds",
    );
    const scopeCounts = host.runningScopeDiagnosticsForTests;
    assertEquals(
      scopeCounts.childScopes,
      2,
      "both browser child scopes attach",
    );
    second.close();
    await waitForCondition(
      () =>
        host.windowIdForTests(second) === null &&
        !host.windowIdsForTests.includes(secondId),
      "closed window detach",
    );
    assertEquals(
      host.runningScopeDiagnosticsForTests.childScopes,
      1,
      "close disposes only the closed window child scope",
    );
    const updated = await host.update(
      "m0-window-update-after-close",
      host.diagnostics.stateRevision,
      "v2",
    );
    assertEquals(updated.status, "succeeded", "remaining window updates");
    assert(
      host.windowIdsForTests.includes(originalId),
      "original window ID is stable across generations",
    );
    assertEquals(
      host.runningLifecycleForTests?.health(),
      "v2:1",
      "closing one window leaves the global generation active",
    );

    const popup = openTestPopupWindow();
    ownedWindows.push(popup);
    await waitForDelayedStartup(popup);
    const popupRoot = popup.document.documentElement;
    const popupWindow = popup as Window & { toolbar?: { visible?: boolean } };
    assertEquals(
      popupWindow.toolbar?.visible,
      false,
      "test popup actually hides the toolbar",
    );
    assertEquals(
      host.windowIdForTests(popup),
      null,
      `popup remains ineligible: ${
        JSON.stringify({
          windowtype: popupRoot.getAttribute("windowtype"),
          toolbarVisible: popupWindow.toolbar?.visible ?? null,
          chromehidden: popupRoot.getAttribute("chromehidden"),
          webPanelId: new URL(popup.location.href).searchParams.get(
            "floorpWebPanelId",
          ),
        })
      }`,
    );
    const privateWindow = openTestBrowserWindow("width=640,height=480", true);
    ownedWindows.push(privateWindow);
    await waitForDelayedStartup(privateWindow);
    const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
      "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
    );
    assert(
      PrivateBrowsingUtils.isWindowPrivate(privateWindow),
      "test window is actually private",
    );
    assertEquals(
      host.windowIdForTests(privateWindow),
      null,
      "private browser window is never admitted",
    );
  } finally {
    for (const owned of ownedWindows) if (!owned.closed) owned.close();
    if (session) {
      const host = session.host;
      await session.cleanup();
      assertEquals(
        host.windowLifecycleDiagnosticsForTests.observers,
        false,
        "shutdown removes host window observers",
      );
      assertEquals(
        host.windowLifecycleDiagnosticsForTests.tracked,
        0,
        "shutdown releases tracked window references",
      );
      assertEquals(
        host.windowLifecycleDiagnosticsForTests.pendingStartup,
        0,
        "shutdown removes load callbacks",
      );
    }
  }
}

async function testLateWindowAttachCannotDeleteReplacement(): Promise<void> {
  let session: M0TestHostHandle | null = null;
  let gate:
    | ReturnType<
      M0TestHostHandle["deferWindowAttachCompletionForTests"]
    >
    | null = null;
  const ownedWindows: Window[] = [];
  try {
    session = await createM0FeatureHostForTests(true);
    const host = session.host;
    await host.install("m0-late-window-install", 0, "v1");
    await host.enable("m0-late-window-enable", host.diagnostics.stateRevision);
    await waitForCondition(
      () => host.windowLifecycleDiagnosticsForTests.admissionTasks === 0,
      "initial admissions settle",
    );

    gate = session.deferWindowAttachCompletionForTests();
    const later = openTestBrowserWindow();
    ownedWindows.push(later);
    await waitForDelayedStartup(later);
    const laterId = host.windowIdForTests(later);
    assert(laterId !== null, "late window has stable ID");
    await within(gate.entered, 15_000, "old generation attach completion");
    assert(
      !host.windowIdsForTests.includes(laterId),
      "a pending window must not appear in the attached window list",
    );
    assert(
      !later.document.documentElement.hasAttribute("data-floorp-hotfix-m0"),
      "a pending window must not publish a marker",
    );

    const updated = await within(
      host.update(
        "m0-late-window-update",
        host.diagnostics.stateRevision,
        "v2",
      ),
      30_000,
      "replacement generation update",
    );
    assertEquals(updated.status, "succeeded", "replacement generation commits");
    assert(
      host.windowIdsForTests.includes(laterId),
      "replacement generation owns the admitted window before old attach settles",
    );
    assertEquals(
      host.runningScopeDiagnosticsForTests.childScopes,
      2,
      "replacement has both window scopes",
    );

    gate.release();
    await waitForCondition(
      () => host.windowLifecycleDiagnosticsForTests.admissionTasks === 0,
      "old admission settles",
    );
    assert(
      host.windowIdsForTests.includes(laterId),
      "stale attach completion cannot delete the replacement map entry",
    );
    assertEquals(
      host.runningScopeDiagnosticsForTests.childScopes,
      2,
      "stale attach completion leaves replacement scopes intact",
    );
  } finally {
    gate?.release();
    for (const owned of ownedWindows) if (!owned.closed) owned.close();
    if (session) await session.cleanup();
  }
}

async function testNativeWindowCloseDuringGatedUpdate(): Promise<void> {
  let session: M0TestHostHandle | null = null;
  let gate: ReturnType<M0TestHostHandle["deferWindowAttachForTests"]> | null =
    null;
  const ownedWindows: Window[] = [];
  try {
    session = await createM0FeatureHostForTests(true);
    const host = session.host;
    await host.install("m0-window-gate-install", 0, "v1");
    await host.enable("m0-window-gate-enable", host.diagnostics.stateRevision);
    const gatedWindow = openTestBrowserWindow();
    ownedWindows.push(gatedWindow);
    await waitForDelayedStartup(gatedWindow);
    await waitForCondition(
      () =>
        host.windowIdForTests(gatedWindow) !== null &&
        host.windowIdsForTests.includes(
          host.windowIdForTests(gatedWindow) ?? "",
        ),
      "gated window initial admission",
    );
    const gatedId = host.windowIdForTests(gatedWindow);
    assert(gatedId !== null, "gated window has stable ID");
    gate = session.deferWindowAttachForTests(gatedId);
    const update = host.update(
      "m0-window-gated-update",
      host.diagnostics.stateRevision,
      "v2",
    );
    await within(gate.entered, 15_000, "gated W0 attachment");

    const during = openTestBrowserWindow();
    ownedWindows.push(during);
    await waitForDelayedStartup(during);
    const duringId = host.windowIdForTests(during);
    assert(duringId !== null, "during-operation window is tracked");
    assert(
      !host.windowIdsForTests.includes(duringId),
      "new window is not added to finite W0 mid-operation",
    );
    gatedWindow.close();
    const result = await within(update, 15_000, "update after W0 close");
    assertEquals(
      result.status,
      "succeeded",
      "closing W0 member releases attach",
    );
    gate.release();
    await waitForCondition(
      () => host.windowIdsForTests.includes(duringId),
      "post-commit admission of during-operation window",
    );
    assert(
      !host.windowIdsForTests.includes(gatedId),
      "closed W0 member is detached",
    );
  } finally {
    gate?.release();
    for (const owned of ownedWindows) if (!owned.closed) owned.close();
    if (session) await session.cleanup();
  }
}

async function testOnlyWindowsForTestsSnapshotsInputAndRejectsReuse(): Promise<
  void
> {
  let session: M0TestHostHandle | null = null;
  const ownedWindows: Window[] = [];
  try {
    const selected = openTestBrowserWindow();
    ownedWindows.push(selected);
    const callerExcluded = openTestBrowserWindow();
    ownedWindows.push(callerExcluded);
    await waitForDelayedStartup(selected);
    await waitForDelayedStartup(callerExcluded);
    const callerWindows = [selected];
    session = await createM0FeatureHostForTests(
      true,
      undefined,
      false,
      undefined,
      { onlyWindowsForTests: callerWindows },
    );
    callerWindows[0] = callerExcluded;

    const openedAfterSnapshot = openTestBrowserWindow();
    ownedWindows.push(openedAfterSnapshot);
    await waitForDelayedStartup(openedAfterSnapshot);

    const host = session.host;
    const selectedId = host.windowIdForTests(selected);
    assert(selectedId !== null, "snapshotted window remains in host scope");
    assertEquals(
      host.windowIdForTests(callerExcluded),
      null,
      "mutating the caller array does not replace the snapshotted window",
    );
    assertEquals(
      host.windowIdForTests(openedAfterSnapshot),
      null,
      "new windows outside the snapshotted scope are not admitted",
    );
    assertEquals(
      host.windowLifecycleDiagnosticsForTests.tracked,
      1,
      "window capture remains limited to the owned snapshot",
    );

    let reuseError = "";
    try {
      await createM0FeatureHostForTests(
        true,
        session.root,
        false,
        undefined,
        { onlyWindowsForTests: [selected] },
      );
    } catch (error) {
      reuseError = error instanceof Error ? error.message : String(error);
    }
    assert(
      reuseError.includes("test observer must be installed before open"),
      "owned-window scope cannot be added when reusing an open host",
    );
  } finally {
    for (const window of ownedWindows) if (!window.closed) window.close();
    if (session) await session.cleanup();
  }
}

async function testParentModuleSurvivesOwnedInitialWindowClose(): Promise<
  void
> {
  let session: M0TestHostHandle | null = null;
  let initial: Window | null = null;
  try {
    session = await createM0FeatureHostForTests(true);
    const host = session.host;
    initial = openTestBrowserWindow();
    await waitForDelayedStartup(initial);
    session.useOnlyWindowForTests(initial);
    await host.install("m0-owned-initial-install", 0, "v1");
    assertEquals(
      (await host.enable(
        "m0-owned-initial-enable",
        host.diagnostics.stateRevision,
      )).status,
      "succeeded",
      "parent system ESM host starts on a test-owned initial window",
    );
    const initialId = host.windowIdForTests(initial);
    assert(initialId !== null, "test-owned initial window has a host ID");
    initial.close();
    await waitForCondition(
      () => !host.windowIdsForTests.includes(initialId),
      "test-owned initial window detach",
    );
    assertEquals(
      host.runningLifecycleForTests?.health(),
      "v1:1",
      "closing the first attached window leaves global generation alive",
    );
    const update = await host.update(
      "m0-owned-initial-update",
      host.diagnostics.stateRevision,
      "v2",
    );
    assertEquals(
      update.status,
      "succeeded",
      "host remains operable after close",
    );
    assertEquals(
      host.runningLifecycleForTests?.health(),
      "v2:1",
      "surviving parent host attaches to remaining normal windows",
    );
  } finally {
    if (initial && !initial.closed) initial.close();
    if (session) await session.cleanup();
  }
}

async function testPostcommitWindowFailureQuarantines(): Promise<void> {
  let session: M0TestHostHandle | null = null;
  let extra: Window | null = null;
  try {
    session = await createM0FeatureHostForTests(true);
    const host = session.host;
    await host.install("m0-window-failure-install", 0, "v1");
    await host.enable(
      "m0-window-failure-enable",
      host.diagnostics.stateRevision,
    );
    const previous = host.runningLifecycleForTests;
    assert(previous !== null, "published generation is active");
    session.failWindowAttachForTests("*");
    extra = openTestBrowserWindow();
    await waitForDelayedStartup(extra);
    await waitForCondition(
      () =>
        host.diagnostics.blockedReason !== null &&
        host.runningLifecycleForTests === null,
      "post-commit attach quarantine",
    );
    assertEquals(
      host.diagnostics.desiredEnabled,
      true,
      "post-commit failure preserves desired intent",
    );
    assertEquals(
      host.diagnostics.lastOutcome?.status,
      "succeeded",
      "completed terminal outcome is not overwritten",
    );
    assertThrows(() => previous.health(), "failed generation is stopped");
    assertEquals(
      host.runningLifecycleForTests,
      null,
      "old generation is not revived after admission failure",
    );
  } finally {
    if (extra && !extra.closed) extra.close();
    if (session) await session.cleanup();
  }
}

async function testWindowPolicyDocumentLifetime(): Promise<void> {
  const { observeFindbarPlacement, publishFindbarPlacement } = ChromeUtils
    .importESModule(
      "resource://noraneko/modules/feature-host/FindbarPlacement.sys.mjs",
    ) as typeof import("./FindbarPlacement.sys.mts");
  const win = openTestBrowserWindow();
  const releases: (() => void)[] = [];
  try {
    await waitForDelayedStartup(win);
    const original = win.document;
    const old = publishFindbarPlacement(win, "top");
    releases.push(old);
    const values: (string | null)[] = [];
    const observer = (value: string | null) => values.push(value);
    const unsubscribe = observeFindbarPlacement(win, observer);
    releases.push(unsubscribe);
    assertEquals(JSON.stringify(values), '["top"]', "original publication");
    win.location.reload();
    await waitForCondition(
      () =>
        !win.closed && win.document !== original &&
        win.document.readyState === "complete",
      "secondary browser document replacement",
    );
    await waitForDelayedStartup(win);
    assertThrows(() => old.include(false), "preview belongs to old document");
    releases.push(observeFindbarPlacement(win, observer));
    assertEquals(
      JSON.stringify(values),
      '["top",null]',
      "new observer starts empty",
    );
    const fresh = publishFindbarPlacement(win, "browser-default");
    releases.push(fresh);
    unsubscribe();
    old();
    fresh.include(false);
    fresh.include(true);
    fresh();
    assertEquals(
      JSON.stringify(values),
      '["top",null,"browser-default",null,"browser-default",null]',
      "old operations cannot retire the observer or affect the new owner",
    );
  } finally {
    for (const release of releases.reverse()) release();
    if (!win.closed) win.close();
  }
}

async function testWindowBrokerLifetime(): Promise<void> {
  const forwarded: string[] = [];
  const runtime = new M0ModuleHost(
    "window-broker-epoch",
    1,
    "e".repeat(64),
    `globalThis.__floorpM0 = {
      activate() {},
      attachWindow(_context, request) { this.lastRequest = request; },
      health() { return "ok"; },
      deactivate() {}
    };`,
    (_epoch, _generation, json) => {
      forwarded.push(json);
      return "{}";
    },
  );
  try {
    await runtime.start();
    const fixture = runtime.lifecycleForTests as M0Lifecycle & {
      lastRequest: (json: string) => string;
    };
    const attach = async (id: string) => {
      assert(await runtime.attachWindow(id), `attached ${id}`);
      return fixture.lastRequest;
    };
    const first = await attach("first");
    const sibling = await attach("sibling");
    const message = JSON.stringify({ type: "marker", windowId: "first" });
    assertEquals(first(message), "{}", "live attachment can reach the broker");

    const detaching = runtime.detachWindow("first");
    assertThrows(() => first(message), "detach revokes before cleanup settles");
    const other = JSON.stringify({ type: "marker", windowId: "sibling" });
    assertThrows(() => first(other), "a live target cannot revive a callback");
    assertEquals(sibling(other), "{}", "sibling remains attached");
    await detaching;

    const replacement = await attach("first");
    assertThrows(() => first(message), "reattachment cannot revive a callback");
    assertEquals(replacement(message), "{}", "replacement owns a fresh scope");
    const stopping = runtime.stop("replace");
    assertThrows(() => replacement(message), "stop revokes the replacement");
    assertThrows(() => sibling(other), "stop revokes the sibling");
    await stopping;
    assertEquals(
      forwarded.join("\n"),
      [message, other, message].join("\n"),
      "only requests from live attachments reached the broker",
    );
  } finally {
    await runtime.stop("cleanup");
  }
}

async function testEmptyWindowSetAndSandboxCleanupFailures(): Promise<void> {
  let session: M0TestHostHandle | null = null;
  try {
    session = await createM0FeatureHostForTests(true);
    session.excludeWindowsForTests();
    await session.host.install("m0-empty-w0-install", 0, "v1");
    const enabled = await session.host.enable(
      "m0-empty-w0-enable",
      session.host.diagnostics.stateRevision,
    );
    assertEquals(enabled.status, "succeeded", "empty W0 activates fixture");
    assertEquals(
      session.host.windowIdsForTests.length,
      0,
      "empty W0 stays empty",
    );
    assertEquals(
      session.host.runningLifecycleForTests?.health(),
      "v1:1",
      "empty W0 still runs the fixture lifecycle",
    );
  } finally {
    if (session) await session.cleanup();
  }

  const makeRuntime = (deactivate: string) =>
    new M0ModuleHost(
      "cleanup-test-epoch",
      1,
      "e".repeat(64),
      "globalThis.__floorpM0 = { activate() {}, attachWindow() {}, " +
        'health() { return "ok"; }, deactivate() { ' + deactivate + " } };",
      () => "{}",
    );
  for (
    const [name, deactivate] of [
      ["throws", 'throw new Error("deactivate failure");'],
      ["times out", "return new Promise(() => {});"],
    ] as const
  ) {
    const runtime = makeRuntime(deactivate);
    let disposed = false;
    runtime.scope.register(() => {
      disposed = true;
    });
    await runtime.start();
    const report = await runtime.stop(name);
    assert(disposed, `host disposer runs when deactivate ${name}`);
    assert(
      report.errors.length > 0,
      `deactivate ${name} is reported to the host`,
    );
    if (name === "times out") {
      assert(
        report.errors.some((error) => error.includes("lifecycle deadline")),
        "async deactivate timeout is reported",
      );
    }
  }

  let activeGeneration = 1;
  let currentResourceMutations = 0;
  const staleSource =
    'globalThis.__floorpM0 = { activate(_context, request) { this.retainedRequest = request; }, attachWindow() {}, health() { return "ok"; }, deactivate() {} };';
  const staleRuntime = new M0ModuleHost(
    "stale-callback-epoch",
    1,
    "f".repeat(64),
    staleSource,
    (_epoch, generation) => {
      if (generation !== activeGeneration) throw new Error("stale token");
      currentResourceMutations += 1;
      return "{}";
    },
  );
  await staleRuntime.start();
  const lifecycle = staleRuntime.lifecycleForTests as M0Lifecycle & {
    retainedRequest?: (json: string) => string;
  };
  const retainedRequest = lifecycle.retainedRequest;
  assert(retainedRequest, "fixture retained its broker callback");
  await staleRuntime.stop("replace");
  activeGeneration = 2;
  try {
    retainedRequest(JSON.stringify({ type: "marker", windowId: "old" }));
  } catch (error) {
    assert(error !== undefined, "stale broker callback rejects after stop");
  }
  assertEquals(
    currentResourceMutations,
    0,
    "old retained broker callback cannot mutate the current token resource",
  );
}

async function testStagedWindowCloseCleanupFailureQuarantines(): Promise<void> {
  let session: M0TestHostHandle | null = null;
  let ownedWindow: Window | null = null;
  let gate:
    | ReturnType<
      M0TestHostHandle["deferWindowAttachCompletionForTests"]
    >
    | null = null;
  try {
    ownedWindow = openTestBrowserWindow();
    await waitForDelayedStartup(ownedWindow);
    session = await createM0FeatureHostForTests(true);
    session.useOnlyWindowForTests(ownedWindow);
    const host = session.host;
    await host.install("m0-staged-close-install", 0, "v1");
    const windowId = host.windowIdForTests(ownedWindow);
    assert(windowId !== null, "staged test window has a stable ID");
    gate = session.deferWindowAttachCompletionForTests(windowId);
    const enabling = host.enable(
      "m0-staged-close-enable",
      host.diagnostics.stateRevision,
    );
    await within(gate.entered, 15_000, "staged window core attach");
    session.registerWindowCleanupForTests(windowId, () => {
      throw new Error("staged child cleanup failure");
    });
    ownedWindow.close();
    await waitForCondition(
      () => host.windowLifecycleDiagnosticsForTests.cleanupFailures > 0,
      "staged child cleanup failure is observed",
    );
    gate.release();
    const outcome = await within(enabling, 30_000, "staged failure quarantine");
    assertEquals(
      outcome.status,
      "failed_quarantined",
      "staged child cleanup failure prevents candidate commit",
    );
    assertEquals(
      host.diagnostics.blockedReason,
      "candidate-window-cleanup-failure",
      "staged cleanup failure is durably diagnosed",
    );
    assertEquals(
      host.lastActivationFailureForTests,
      "cleanup",
      "candidate cleanup category",
    );
    assertEquals(
      host.runningLifecycleForTests,
      null,
      "staged candidate does not remain active after cleanup failure",
    );
    assertEquals(
      host.diagnostics.pending,
      null,
      "quarantine clears the unfinished pending operation",
    );
  } finally {
    gate?.release();
    if (ownedWindow && !ownedWindow.closed) ownedWindow.close();
    if (session) await session.cleanup();
  }
}

async function testCandidateLeavesBrowserUntouched(): Promise<void> {
  const win = openTestBrowserWindow();
  const attribute = "data-floorp-hotfix-m0";
  let session: M0TestHostHandle | undefined;
  let gate:
    | ReturnType<M0TestHostHandle["deferWindowAttachCompletionForTests"]>
    | undefined;
  try {
    await waitForDelayedStartup(win);
    const root = win.document.documentElement;
    root.setAttribute(attribute, "browser-owned");
    session = await createM0FeatureHostForTests(true);
    session.useOnlyWindowForTests(win);
    const host = session.host;
    await host.install("candidate-install", 0, "v1");
    const id = host.windowIdForTests(win);
    assert(id !== null, "window admitted");
    gate = session.deferWindowAttachCompletionForTests(id);
    const enabling = host.enable(
      "candidate-enable",
      host.diagnostics.stateRevision,
    );
    await within(gate.entered, 15000, "candidate attachment");
    assertEquals(
      root.getAttribute(attribute),
      "browser-owned",
      "candidate must not alter browser DOM",
    );
    root.setAttribute(attribute, "newer-browser-value");
    gate.release();
    assertEquals((await enabling).status, "succeeded", "enable succeeded");
    const visible = root.getAttribute(attribute);
    assert(
      visible && visible !== "newer-browser-value" &&
        !visible.endsWith(":staged"),
      "active generation publishes",
    );
    assertEquals(
      (await host.disable("candidate-disable", host.diagnostics.stateRevision))
        .status,
      "succeeded",
      "disable succeeded",
    );
    assertEquals(
      root.getAttribute(attribute),
      "newer-browser-value",
      "restore the value observed at publication",
    );
  } finally {
    gate?.release();
    if (session) await session.cleanup();
    if (!win.closed) win.close();
  }
}

async function testShutdownDuringMarkerPublication(): Promise<void> {
  const win = openTestBrowserWindow();
  const attribute = "data-floorp-hotfix-m0";
  const restore: (() => void)[] = [];
  let session: M0TestHostHandle | undefined;
  try {
    await waitForDelayedStartup(win);
    const root = win.document.documentElement;
    root.setAttribute(attribute, "browser-owned");
    session = await createM0FeatureHostForTests(true);
    session.useOnlyWindowForTests(win);
    const host = session.host;
    await host.install("closing-install", 0, "v1");
    const read = root.getAttribute.bind(root);
    const write = root.setAttribute.bind(root);
    let retired = false;
    let writes = 0;
    for (const name of ["getAttribute", "setAttribute"]) {
      const descriptor = Object.getOwnPropertyDescriptor(root, name);
      restore.push(() => {
        if (descriptor) Object.defineProperty(root, name, descriptor);
        else Reflect.deleteProperty(root, name);
      });
    }
    Object.defineProperty(root, "getAttribute", {
      configurable: true,
      value(name: string) {
        const value = read(name);
        if (name === attribute && !retired) {
          retired = true;
          void host.shutdown();
        }
        return value;
      },
    });
    Object.defineProperty(root, "setAttribute", {
      configurable: true,
      value(name: string, value: string) {
        if (name === attribute) writes++;
        write(name, value);
      },
    });
    const [result] = await Promise.allSettled([
      host.enable("closing-enable", host.diagnostics.stateRevision),
    ]);
    assert(retired, "shutdown during the publication read");
    const report = await host.shutdown();
    assertEquals(
      writes,
      0,
      "a retired generation must never touch the browser marker",
    );
    assertEquals(
      read(attribute),
      "browser-owned",
      "retain the original browser value",
    );
    assert(
      result.status === "rejected" || result.value.status !== "succeeded",
      "the interrupted enable did not succeed",
    );
    assert(
      !report.timedOut && report.errors.length === 0,
      "retired generation cleaned up",
    );
    assertEquals(host.runningLifecycleForTests, null, "no retained runtime");
  } finally {
    for (const undo of restore) undo();
    if (session) await session.cleanup();
    if (!win.closed) win.close();
  }
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "window eligibility and finalization guards",
      fn: testWindowEligibilityAndFinalizationGuard,
    },
    {
      name: "concurrent singleton initialization waits for open",
      fn: testSingletonInitializationWaitsForOpen,
    },
    {
      name: "shutdown rejects queued operations",
      fn: testShutdownRejectsQueuedOperations,
    },
    {
      name: "failed PREPARED write preserves active W0",
      fn: testPreparedWriteFailurePreservesActiveWindowMap,
    },
    {
      name: "disabled update PREPARED crash restores before without evaluation",
      fn: testDisabledUpdateCrashRecovery,
    },
    {
      name: "normal startup and interrupted enabled update recovery",
      fn: testNormalStartupAndInterruptedUpdateRecovery,
    },
    {
      name: "durable attempt budget and repeated recovery quarantine",
      fn: testAttemptBudgetAndBuildMismatch,
    },
    {
      name: "actual journal phases and rollback pair recovery",
      fn: testActualPendingPhaseRecovery,
    },
    {
      name:
        "startup recovery expires across durable phases and stays quarantined",
      fn: testStartupRecoveryBudget,
    },
    {
      name: "durable write observer is test-root-only and detached",
      fn: testDurableWriteObserverIsolation,
    },
    {
      name: "committed fallback resumes after repeated pre-mark interruption",
      fn: testCommittedFallbackResumesAcrossInterruptions,
    },
    {
      name: "resuming a committed fallback requires current build proof",
      fn: () => testReservedFallbackBuildProof("committed"),
    },
    {
      name:
        "UV-08/09/13 fallback after a committed re-enable preserves current intent and attempt limits",
      fn: () => testReservedFallbackBuildProof("reenabled"),
    },
    {
      name: "resuming a startup fallback requires current build proof",
      fn: () => testReservedFallbackBuildProof("startup"),
    },
    {
      name:
        "committed pinned policy publishes once or stops after interruption",
      fn: testCommittedWindowPolicyPublication,
    },
    {
      name: "pinned host runtime and capability preflight",
      fn: testPinnedCompatibilityPreflight,
    },
    {
      name:
        "invalid selected startup falls back once and corrupt state is inert",
      fn: testInvalidSelectedFallbackAndCorruptRecord,
    },
    {
      name:
        "journal recovery accepts 256 KiB but rejects one more valid JSON byte",
      fn: () => testJournalReadBoundary("oversized"),
    },
    {
      name:
        "an existing JSON null journal cannot trigger first-install defaults",
      fn: () => testJournalReadBoundary("null"),
    },
    {
      name:
        "a trailing byte invalidates pinned source during update and startup",
      fn: testTrailingPinnedFixtureByte,
    },
    {
      name: "preflight-rejected digest is persisted before fallback",
      fn: testPreflightRejectedDigestFallback,
    },
    {
      name:
        "preflight observes the recovery deadline and the latest fallback rejection",
      fn: testRecoveryPreflightBudget,
    },
    {
      name: "durable disable intent and current-build proof gate recovery",
      fn: () => testDurableDisableAndBuildMismatch(true),
    },
    {
      name: "an interrupted update cannot supersede a confirmed disable",
      fn: () => testDurableDisableAndBuildMismatch(false),
    },
    {
      name: "terminal write uncertainty preserves durable success",
      fn: testTerminalWriteUncertainty,
    },
    {
      name:
        "disable preserves a known pre-replace owner and retires an uncertain one",
      fn: testWriteFailureBoundaries,
    },
    ...([null, "before_replace", "after_replace"] as const).map((fault) => ({
      name: "disable cleanup diagnosis with " + (fault ?? "confirmed write"),
      fn: () => testDisableQuarantineDiagnostics(fault),
    })),
    {
      name: "native 50-update lifecycle remains bounded",
      fn: testNativeFiftyUpdatesStayBounded,
    },
    {
      name: "pending identical request retry returns recorded outcome",
      fn: testPendingRequestRetryReturnsRecordedOutcome,
    },
    {
      name: "transaction descriptor conflict precedes stale revision",
      fn: testTxIdDescriptorConflictPrecedesStaleRevision,
    },
    {
      name: "terminal lost-response replay is detached after revision advance",
      fn: testTerminalReplayIsDetachedAfterRevisionAdvance,
    },
    {
      name: "queued requests recheck expected revision at dequeue",
      fn: testQueuedRequestsRecheckExpectedRevision,
    },
    {
      name: "bounded management queue returns busy while held",
      fn: testBoundedQueueReturnsBusyWhileHeld,
    },
    {
      name: "disable retains bounded priority under a saturated update queue",
      fn: testDisableWithSaturatedQueue,
    },
    {
      name: "outcome retention survives reopen and evicts old entries",
      fn: testOutcomeRetentionSurvivesReopenAndEvictsOldEntries,
    },
    ...([
      "recent/recent",
      "recent/last",
      "recent/pending",
      "last/pending",
    ] as const)
      .map((collision) => ({
        name: "reject conflicting journal transaction IDs " + collision,
        fn: () => testInconsistentJournal(collision),
      })),
    ...(["recent revision", "last revision", "pending revision"] as const)
      .map((conflict) => ({
        name: "reject impossible journal " + conflict,
        fn: () => testInconsistentJournal(conflict),
      })),
    ...([
      "missing",
      "different",
      "archived",
      "archived-enabled",
      "archived-rollback-enabled",
      "archived-reenabled",
    ] as const).map((scenario) => ({
      name: "disable receipt version " + scenario,
      fn: () => testDisableReceiptVersion(scenario),
    })),
    {
      name: "fresh sandbox lifecycle across enable/update/rollback",
      fn: testFreshGenerationLifecycle,
    },
    {
      name: "disabled update to rollback target preserves distinct version",
      fn: testDisabledUpdateToRollbackKeepsDistinctTarget,
    },
    {
      name: "resource scope revokes synchronously and disposes once",
      fn: testResourceScopeRevocation,
    },
    {
      name: "failed enable preserves the disabled selected package",
      fn: testFailedEnableKeepsDisabledSelection,
    },
    {
      name: "concurrent module host stops share one report",
      fn: testConcurrentModuleHostStopsShareReport,
    },
    {
      name:
        "managed task drain aborts before deactivate and shares reentrant stop",
      fn: testManagedTaskReleaseAndReentrantStop,
    },
    {
      name:
        "managed task rejections are observed and classified by exact reason",
      fn: testManagedTaskRejectionsAreObserved,
    },
    {
      name:
        "managed task deadline aggregates failures and keeps disposers running",
      fn: testManagedTaskDeadlineAggregatesCleanup,
    },
    {
      name: "reentrant scope disposal aborts the captured nested tree",
      fn: testReentrantScopeRevocationAbortsCapturedTree,
    },
    {
      name: "child managed task evidence survives close and reaches root",
      fn: testChildManagedTaskEvidenceSurvivesClose,
    },
    {
      name: "a created window joins only the latest generation on UI readiness",
      fn: testLateReadinessDuringEnable,
    },
    {
      name: "ready bursts bound admissions and resume only surviving windows",
      fn: testBoundedWindowAdmissions,
    },
    {
      name: "native main-window admission and close detach",
      fn: testNativeWindowAdmissionAndClose,
    },
    {
      name: "a window policy lease expires on browser document replacement",
      fn: testWindowPolicyDocumentLifetime,
    },
    {
      name: "window broker callbacks expire synchronously on detach",
      fn: testWindowBrokerLifetime,
    },
    {
      name: "late old-window admission cannot delete replacement state",
      fn: testLateWindowAttachCannotDeleteReplacement,
    },
    {
      name: "native W0 close cancels gated attach without starving update",
      fn: testNativeWindowCloseDuringGatedUpdate,
    },
    {
      name: "test-owned window scope snapshots caller input and rejects reuse",
      fn: testOnlyWindowsForTestsSnapshotsInputAndRejectsReuse,
    },
    {
      name: "parent system module survives first attached window close",
      fn: testParentModuleSurvivesOwnedInitialWindowClose,
    },
    {
      name: "post-commit window attach failure quarantines generation",
      fn: testPostcommitWindowFailureQuarantines,
    },
    {
      name:
        "candidate registration waits for publication and preserves intervening browser changes",
      fn: testCandidateLeavesBrowserUntouched,
    },
    {
      name:
        "shutdown during the marker read cancels publication before the first DOM write",
      fn: testShutdownDuringMarkerPublication,
    },
    {
      name: "staged window close cleanup failure quarantines candidate",
      fn: testStagedWindowCloseCleanupFailureQuarantines,
    },
    {
      name: "empty W0 and sandbox cleanup failures",
      fn: testEmptyWindowSetAndSandboxCleanupFailures,
    },
  ];
  await runTests("M0FeatureHost.test.mts", tests);
}
