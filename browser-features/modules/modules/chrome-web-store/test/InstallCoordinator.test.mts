// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  BoundedInstallPreparation,
  InstallAttemptLifecycle,
  KeyedInstallCoordinator,
} from "../InstallCoordinator.sys.mts";
import {
  assert,
  assertEquals,
  assertStringArrayEqual,
  runTests,
  type TestCase,
} from "../../../../chrome/test/utils/test_harness.ts";

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

type FakeTimerTask = {
  callback: () => void;
  ms: number;
  cancelled: boolean;
  ran: boolean;
};

class FakeTimerScheduler {
  readonly tasks: FakeTimerTask[] = [];

  setTimeout(callback: () => void, ms: number): FakeTimerTask {
    const task: FakeTimerTask = {
      callback,
      ms,
      cancelled: false,
      ran: false,
    };
    this.tasks.push(task);
    return task;
  }

  clearTimeout(task: FakeTimerTask): void {
    task.cancelled = true;
  }

  runNext(): void {
    const task = this.tasks.find((candidate) =>
      !candidate.cancelled && !candidate.ran
    );
    assert(task !== undefined, "a deterministic timer task should be pending");
    task.ran = true;
    task.callback();
  }
}

type LifecycleResult = {
  success: boolean;
  error?: string;
};

function createLifecycle(options: {
  scheduler: FakeTimerScheduler;
  cancel?: () => Promise<void> | void;
  detach?: () => void;
  cleanup?: () => Promise<void>;
}): InstallAttemptLifecycle<LifecycleResult> {
  return new InstallAttemptLifecycle<LifecycleResult>({
    timeoutMs: 60,
    cancelTimeoutMs: 5,
    cleanupTimeoutMs: 5,
    timeoutResult: { success: false, error: "timeout" },
    scheduler: options.scheduler,
    cancel: options.cancel ?? (() => {}),
    detach: options.detach ?? (() => {}),
    cleanup: options.cleanup ?? (async () => {
      await Promise.resolve();
    }),
  });
}

async function testTerminalCompletionWaitsForCleanupAndIgnoresLateEvents(): Promise<
  void
> {
  const scheduler = new FakeTimerScheduler();
  const cleanupGate = deferred<void>();
  let detachCount = 0;
  let cleanupCount = 0;
  const lifecycle = createLifecycle({
    scheduler,
    detach: () => {
      detachCount++;
    },
    cleanup: async () => {
      await cleanupGate.promise;
      cleanupCount++;
    },
  });
  let settled: LifecycleResult | undefined;
  void lifecycle.promise.then((result) => {
    settled = result;
  });

  lifecycle.finish({ success: true }, false);
  await flushMicrotasks();

  assertEquals(
    detachCount,
    1,
    "terminal completion should detach the listener",
  );
  assertEquals(cleanupCount, 0, "cleanup may still be in progress");
  assertEquals(
    settled,
    undefined,
    "the attempt must not settle before cleanup completes",
  );
  assertEquals(
    scheduler.tasks[0].cancelled,
    true,
    "terminal completion should clear the install timeout",
  );

  cleanupGate.resolve();
  await flushMicrotasks();
  assertEquals(cleanupCount, 1, "cleanup should run exactly once");
  assertEquals(settled?.success, true, "the terminal result should settle");

  lifecycle.finish({ success: false, error: "late failure" }, false);
  await flushMicrotasks();
  assertEquals(cleanupCount, 1, "late events must not repeat cleanup");
  assertEquals(
    settled?.success,
    true,
    "late events must not replace the first terminal result",
  );
}

async function testTimeoutCancelsBeforeCleanup(): Promise<void> {
  const scheduler = new FakeTimerScheduler();
  const cancelGate = deferred<void>();
  let cancelCount = 0;
  let cleanupCount = 0;
  const lifecycle = createLifecycle({
    scheduler,
    cancel: async () => {
      cancelCount++;
      await cancelGate.promise;
    },
    cleanup: async () => {
      await Promise.resolve();
      cleanupCount++;
    },
  });

  scheduler.runNext();
  await flushMicrotasks();

  assertEquals(cancelCount, 1, "timeout should cancel the pending install");
  assertEquals(
    cleanupCount,
    0,
    "cleanup should wait for cancellation to finish",
  );

  cancelGate.resolve();
  const result = await lifecycle.promise;
  assertEquals(result.success, false, "timeout should settle as a failure");
  assertEquals(result.error, "timeout", "timeout error should be preserved");
  assertEquals(cleanupCount, 1, "cleanup should follow cancellation");
}

async function testStuckCancellationIsBoundedBeforeCleanup(): Promise<void> {
  const scheduler = new FakeTimerScheduler();
  const neverCancelled = deferred<void>();
  let cleanupCount = 0;
  const lifecycle = createLifecycle({
    scheduler,
    cancel: () => neverCancelled.promise,
    cleanup: async () => {
      await Promise.resolve();
      cleanupCount++;
    },
  });

  scheduler.runNext();
  await flushMicrotasks();
  assertEquals(
    cleanupCount,
    0,
    "cleanup should not run while cancellation is still pending",
  );

  scheduler.runNext();
  const result = await lifecycle.promise;
  assertEquals(
    result.success,
    false,
    "a stuck cancellation should not deadlock",
  );
  assertEquals(
    result.error,
    "timeout",
    "the original timeout result should win",
  );
  assertEquals(
    cleanupCount,
    1,
    "cleanup should proceed after the bounded cancellation wait",
  );
}

async function testStuckCleanupIsBoundedAndPreservesTerminalResult(): Promise<
  void
> {
  const scheduler = new FakeTimerScheduler();
  const neverCleaned = deferred<void>();
  let cleanupCount = 0;
  const lifecycle = createLifecycle({
    scheduler,
    cleanup: () => {
      cleanupCount++;
      return neverCleaned.promise;
    },
  });
  let settled: LifecycleResult | undefined;
  void lifecycle.promise.then((result) => {
    settled = result;
  });

  lifecycle.finish({ success: true }, false);
  await flushMicrotasks();

  assertEquals(cleanupCount, 1, "cleanup should start once");
  assertEquals(
    settled,
    undefined,
    "the attempt should normally wait for cleanup to complete",
  );
  assertEquals(
    scheduler.tasks.length,
    2,
    "a bounded cleanup wait should add a controlled timer",
  );
  assertEquals(
    scheduler.tasks[0].cancelled,
    true,
    "the install deadline should still be cleared",
  );

  scheduler.runNext();
  const result = await lifecycle.promise;
  assertEquals(
    result.success,
    true,
    "a stuck cleanup should not deadlock or replace the terminal result",
  );

  neverCleaned.resolve();
  await flushMicrotasks();
  assertEquals(
    settled?.success,
    true,
    "late cleanup completion must not change the settled result",
  );
}

async function testCleanupRejectionPreservesTerminalResult(): Promise<void> {
  const scheduler = new FakeTimerScheduler();
  const lifecycle = createLifecycle({
    scheduler,
    cleanup: async () => {
      await Promise.resolve();
      throw new Error("controlled cleanup failure");
    },
  });

  lifecycle.finish({ success: true }, false);
  const result = await lifecycle.promise;

  assertEquals(
    result.success,
    true,
    "cleanup rejection must not replace the terminal result",
  );
  assertEquals(
    scheduler.tasks.length,
    2,
    "cleanup rejection should still use a bounded cleanup timer",
  );
  assertEquals(
    scheduler.tasks[1].cancelled,
    true,
    "cleanup rejection should not leave an active cleanup timer",
  );
}

async function testPreparationDeadlineAbortsPendingStep(): Promise<void> {
  const scheduler = new FakeTimerScheduler();
  const preparation = new BoundedInstallPreparation({
    timeoutMs: 30,
    scheduler,
  });
  const stepGate = deferred<string>();
  let observedSignal: AbortSignal | undefined;

  const step = preparation.run(async () => {
    observedSignal = preparation.signal;
    return await stepGate.promise;
  });

  scheduler.runNext();
  let caught: unknown = null;
  try {
    await step;
  } catch (error) {
    caught = error;
  }

  assert(caught instanceof Error, "a timed-out preparation step should reject");
  assertEquals(
    preparation.isExpired,
    true,
    "the preparation should be marked expired after its deadline",
  );
  assertEquals(
    observedSignal?.aborted,
    true,
    "the preparation deadline should abort its cancellation signal",
  );

  stepGate.resolve("late success");
  await flushMicrotasks();
  assertEquals(
    preparation.isExpired,
    true,
    "a late step resolution must not revive the expired preparation",
  );
}

async function testPreparationDeadlinePreventsDownstreamAndNewSteps(): Promise<
  void
> {
  const scheduler = new FakeTimerScheduler();
  const preparation = new BoundedInstallPreparation({
    timeoutMs: 30,
    scheduler,
  });
  const stepGate = deferred<string>();
  const downstreamValues: string[] = [];

  const attempt = (async () => {
    const value = await preparation.run(() => stepGate.promise);
    downstreamValues.push(value);
    return value;
  })();

  scheduler.runNext();
  let caught: unknown = null;
  try {
    await attempt;
  } catch (error) {
    caught = error;
  }
  assert(caught instanceof Error, "the expired preparation should reject");

  stepGate.resolve("late value");
  await flushMicrotasks();
  assertStringArrayEqual(
    downstreamValues,
    [],
    "a late preparation result must not continue into downstream work",
  );

  let newStepCount = 0;
  try {
    await preparation.run(async () => {
      newStepCount++;
      await Promise.resolve();
      return "new";
    });
  } catch {
    // The expired preparation must reject before starting new work.
  }
  assertEquals(
    newStepCount,
    0,
    "an expired preparation must not start a new step",
  );
}

async function testSuccessfulPreparationStepCanCompleteDeadline(): Promise<
  void
> {
  const scheduler = new FakeTimerScheduler();
  const preparation = new BoundedInstallPreparation({
    timeoutMs: 30,
    scheduler,
  });

  const result = await preparation.run(async () => {
    await Promise.resolve();
    return "ready";
  });
  preparation.complete();

  assertEquals(result, "ready", "the preparation step should succeed");
  assertEquals(
    preparation.isExpired,
    false,
    "a completed preparation must not be marked expired",
  );
  assertEquals(
    scheduler.tasks[0].cancelled,
    true,
    "completing preparation should cancel its deadline",
  );
}

async function testSameKeyDuplicateUsesTheActiveOperation(): Promise<void> {
  const coordinator = new KeyedInstallCoordinator();
  const events: string[] = [];
  const firstGate = deferred<void>();

  const first = coordinator.runExclusive(
    "same-extension",
    async () => {
      events.push("operation:start");
      await firstGate.promise;
      events.push("operation:end");
      return "first";
    },
    async (activeOperation) => {
      events.push("duplicate:start");
      const result = await activeOperation;
      events.push("duplicate:end");
      return `duplicate:${result}`;
    },
  );
  await flushMicrotasks();

  const second = coordinator.runExclusive(
    "same-extension",
    async () => {
      events.push("unexpected-second-operation");
      await Promise.resolve();
      return "second";
    },
    async (activeOperation) => {
      events.push("duplicate:start");
      const result = await activeOperation;
      events.push("duplicate:end");
      return `duplicate:${result}`;
    },
  );
  await flushMicrotasks();

  assertStringArrayEqual(
    events,
    ["operation:start", "duplicate:start"],
    "a same-key duplicate must wait for the active operation instead of starting another",
  );

  firstGate.resolve();
  assertEquals(await first, "first", "first operation result");
  assertEquals(
    await second,
    "duplicate:first",
    "the duplicate should observe the active operation through its duplicate handler",
  );
  assertStringArrayEqual(
    events,
    ["operation:start", "duplicate:start", "operation:end", "duplicate:end"],
    "the duplicate must not run independent same-key work",
  );
}

async function testDifferentKeysMayOverlap(): Promise<void> {
  const coordinator = new KeyedInstallCoordinator();
  const events: string[] = [];
  const firstGate = deferred<void>();

  const first = coordinator.runExclusive("extension-a", async () => {
    events.push("a:start");
    await firstGate.promise;
    events.push("a:end");
    return "a";
  });
  await flushMicrotasks();

  const second = coordinator.runExclusive("extension-b", async () => {
    events.push("b:start");
    await Promise.resolve();
    return "b";
  });
  await flushMicrotasks();

  assertStringArrayEqual(
    events,
    ["a:start", "b:start"],
    "a different key must not wait for the first key",
  );

  firstGate.resolve();
  assertEquals(await first, "a", "first key result");
  assertEquals(await second, "b", "second key result");
}

async function testKeyIsReleasedAfterResolutionAndRejection(): Promise<void> {
  const coordinator = new KeyedInstallCoordinator();
  const key = "release-me";

  assertEquals(
    await coordinator.runExclusive(key, async () => {
      await Promise.resolve();
      return "resolved";
    }),
    "resolved",
    "the initial resolved operation should complete",
  );

  let afterResolution = false;
  await coordinator.runExclusive(key, async () => {
    await Promise.resolve();
    afterResolution = true;
  });
  assertEquals(
    afterResolution,
    true,
    "a resolved operation must release the key",
  );

  let caught: unknown = null;
  try {
    await coordinator.runExclusive(key, async () => {
      await Promise.resolve();
      throw new Error("controlled failure");
    });
  } catch (error) {
    caught = error;
  }
  assert(caught instanceof Error, "the operation failure should propagate");

  let afterRejection = false;
  await coordinator.runExclusive(key, async () => {
    await Promise.resolve();
    afterRejection = true;
  });
  assertEquals(
    afterRejection,
    true,
    "a rejected operation must release the key",
  );
}

const tests: TestCase[] = [
  {
    name: "same-key duplicates use the active operation",
    fn: testSameKeyDuplicateUsesTheActiveOperation,
  },
  {
    name: "different keys may overlap",
    fn: testDifferentKeysMayOverlap,
  },
  {
    name: "keys are released after resolution and rejection",
    fn: testKeyIsReleasedAfterResolutionAndRejection,
  },
  {
    name: "terminal completion waits for cleanup and ignores late events",
    fn: testTerminalCompletionWaitsForCleanupAndIgnoresLateEvents,
  },
  {
    name: "timeout cancels before cleanup",
    fn: testTimeoutCancelsBeforeCleanup,
  },
  {
    name: "stuck cancellation is bounded before cleanup",
    fn: testStuckCancellationIsBoundedBeforeCleanup,
  },
  {
    name: "stuck cleanup is bounded and preserves the terminal result",
    fn: testStuckCleanupIsBoundedAndPreservesTerminalResult,
  },
  {
    name: "cleanup rejection preserves the terminal result",
    fn: testCleanupRejectionPreservesTerminalResult,
  },
  {
    name: "preparation deadline aborts a pending step",
    fn: testPreparationDeadlineAbortsPendingStep,
  },
  {
    name: "preparation deadline prevents downstream and new steps",
    fn: testPreparationDeadlinePreventsDownstreamAndNewSteps,
  },
  {
    name: "successful preparation step can complete its deadline",
    fn: testSuccessfulPreparationStepCanCompleteDeadline,
  },
];

export async function runAllTests(): Promise<void> {
  await runTests("InstallCoordinator.test.mts", tests);
}
