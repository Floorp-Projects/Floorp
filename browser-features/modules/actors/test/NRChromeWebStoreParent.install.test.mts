// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { NRChromeWebStoreParent } from "../NRChromeWebStoreParent.sys.mts";
import type {
  AddonInstall,
  AddonInstallListener,
  ExtensionMetadata,
  InstallResult,
  nsIFile,
} from "../../modules/chrome-web-store/types.ts";
import {
  CWS_I18N_KEYS,
  INSTALL_ERROR_MESSAGE_KEYS,
} from "../../modules/chrome-web-store/Constants.sys.mts";
import { BoundedInstallPreparation } from "../../modules/chrome-web-store/InstallCoordinator.sys.mts";
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertStringArrayEqual,
  runTests,
  type TestCase,
} from "../../../chrome/test/utils/test_harness.ts";

const EXTENSION_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const EXTENSION_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const METADATA_A: ExtensionMetadata = {
  id: EXTENSION_A,
  name: "Fixture Extension A",
  version: "1.0",
};
const METADATA_B: ExtensionMetadata = {
  id: EXTENSION_B,
  name: "Fixture Extension B",
  version: "1.0",
};

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

type ParentTestHandle = {
  receiveMessage(message: {
    name: string;
    data?: unknown;
  }): Promise<InstallResult | null>;
  checkExistingAddon(extensionId: string): Promise<{ name: string } | null>;
  downloadCRX(extensionId: string): Promise<ArrayBuffer | null>;
  convertCRXtoXPI(
    crxData: ArrayBuffer,
    extensionId: string,
    metadata: ExtensionMetadata,
  ): Promise<ArrayBuffer | null>;
  installXPI(
    xpiData: ArrayBuffer,
    metadata: ExtensionMetadata,
  ): Promise<InstallResult>;
  createTempXPIFileAsync(
    xpiData: ArrayBuffer,
    extensionId: string,
    preparation?: BoundedInstallPreparation,
  ): Promise<nsIFile>;
  removeTempXPIFile(file: nsIFile): Promise<void>;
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

async function flushMicrotasks(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

function createActor(): ParentTestHandle {
  return Object.create(
    NRChromeWebStoreParent.prototype,
  ) as ParentTestHandle;
}

function installRequest(
  extensionId: string,
  metadata: ExtensionMetadata,
): {
  name: string;
  data: { extensionId: string; metadata: ExtensionMetadata };
} {
  return {
    name: "CWS:InstallExtension",
    data: { extensionId, metadata },
  };
}

function overrideParentMethod<T>(name: string, value: T): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(
    NRChromeWebStoreParent.prototype,
    name,
  );
  Object.defineProperty(NRChromeWebStoreParent.prototype, name, {
    configurable: true,
    writable: true,
    value,
  });
  return () => {
    if (descriptor) {
      Object.defineProperty(NRChromeWebStoreParent.prototype, name, descriptor);
    } else {
      Reflect.deleteProperty(NRChromeWebStoreParent.prototype, name);
    }
  };
}

function overrideParentMethods(
  overrides: Record<string, unknown>,
): Array<() => void> {
  return Object.entries(overrides).map(([name, value]) =>
    overrideParentMethod(name, value)
  );
}

function restoreAll(restorers: Array<() => void>): void {
  for (const restore of restorers.reverse()) {
    restore();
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

  clearTimeout(handle: unknown): void {
    const task = handle as FakeTimerTask | null;
    if (task) {
      task.cancelled = true;
    }
  }

  activeCount(): number {
    return this.tasks.filter((task) => !task.cancelled && !task.ran).length;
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

class ControlledAddonInstall implements AddonInstall {
  readonly listeners = new Set<AddonInstallListener>();
  readonly addedListeners: AddonInstallListener[] = [];
  error = -3;
  cancelCount = 0;
  installStartCount = 0;

  install(): Promise<void> {
    this.installStartCount++;
    return Promise.resolve();
  }

  addListener(listener: AddonInstallListener): void {
    this.listeners.add(listener);
    this.addedListeners.push(listener);
  }

  removeListener(listener: AddonInstallListener): void {
    this.listeners.delete(listener);
  }

  cancel(): void {
    this.cancelCount++;
  }

  emitInstallFailed(): void {
    for (const listener of [...this.listeners]) {
      listener.onInstallFailed?.(this);
    }
  }

  emitInstallCancelled(): void {
    for (const listener of [...this.listeners]) {
      listener.onInstallCancelled?.(this);
    }
  }

  emitInstallEnded(addonId: string): void {
    for (const listener of [...this.listeners]) {
      listener.onInstallEnded?.(this, {
        id: addonId,
        name: "Controlled Extension",
      });
    }
  }
}

type InstallForFileHandler = (
  file: nsIFile,
  index: number,
  manager: ControlledAddonManager,
) => AddonInstall | null | Promise<AddonInstall | null>;

class ControlledAddonManager {
  readonly filePaths: string[] = [];
  readonly installs: ControlledAddonInstall[] = [];
  installAddonFromAOMCalls = 0;
  private readonly requestWaiters: Array<(path: string) => void> = [];

  constructor(private readonly handler?: InstallForFileHandler) {}

  waitForInstallRequest(): Promise<string> {
    return new Promise((resolve) => {
      this.requestWaiters.push(resolve);
    });
  }

  async getAddonByID(
    _id: string,
  ): Promise<{ name: string; id: string } | null> {
    await Promise.resolve();
    return null;
  }

  async getInstallForFile(
    file: nsIFile,
    _mimeType: string,
    _telemetryInfo?: object,
  ): Promise<AddonInstall | null> {
    const index = this.filePaths.length;
    this.filePaths.push(file.path);
    const waiters = this.requestWaiters.splice(0);
    for (const resolve of waiters) {
      resolve(file.path);
    }

    if (this.handler) {
      return await this.handler(file, index, this);
    }

    const install = new ControlledAddonInstall();
    this.installs.push(install);
    return install;
  }

  installAddonFromAOM(
    _browser: unknown,
    _uri: unknown,
    _install: AddonInstall,
    _options?: { preferUpdateOverInstall?: boolean },
  ): void {
    this.installAddonFromAOMCalls++;
  }
}

function createActorWithWindow(): ParentTestHandle {
  const actor = createActor();
  Object.defineProperty(actor, "browsingContext", {
    configurable: true,
    value: {
      topChromeWindow: {
        gBrowser: {
          selectedBrowser: {},
        },
      },
    },
  });
  return actor;
}

async function awaitWithTimeout<T>(
  promise: Promise<T>,
  label: string,
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error(`${label}: timed out waiting for test boundary`));
    }, 2000);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  }
}

const translationCache = new Map<string, string>();

async function translationFor(key: string): Promise<string> {
  const cached = translationCache.get(key);
  if (cached !== undefined) {
    return cached;
  }

  const actor = createActor() as unknown as {
    receiveMessage(message: {
      name: string;
      data: { keys: string[] };
    }): Promise<Record<string, string> | null>;
  };
  const translations = await actor.receiveMessage({
    name: "CWS:GetTranslations",
    data: { keys: [key] },
  });
  const value = translations?.[key] ?? key;
  translationCache.set(key, value);
  return value;
}

function assertGenuineFailureResult(
  result: InstallResult | null,
  label: string,
): void {
  assertEquals(
    result?.success,
    false,
    `${label}: result should be a failure`,
  );
  assertNotEquals(
    result?.alreadyInstalled,
    true,
    `${label}: genuine failure must not be machine-readable as already installed`,
  );
}

function assertTerminalFailureResult(
  result: InstallResult | null,
  expectedError: string | undefined,
  label: string,
): void {
  assertGenuineFailureResult(result, label);
  assertEquals(
    result?.error,
    expectedError,
    `${label}: expected error should be preserved`,
  );
}

async function testSameExtensionAcrossActorsIsDeduplicated(): Promise<void> {
  const firstDownload = deferred<ArrayBuffer>();
  let checkCount = 0;
  let downloadCount = 0;
  let installCount = 0;
  let activeDownloads = 0;
  let maxActiveDownloads = 0;
  const restorers = overrideParentMethods({
    checkExistingAddon: async (): Promise<{ name: string } | null> => {
      await Promise.resolve();
      checkCount++;
      return checkCount === 1 ? null : { name: METADATA_A.name };
    },
    downloadCRX: async (): Promise<ArrayBuffer> => {
      downloadCount++;
      activeDownloads++;
      maxActiveDownloads = Math.max(maxActiveDownloads, activeDownloads);
      try {
        return await firstDownload.promise;
      } finally {
        activeDownloads--;
      }
    },
    convertCRXtoXPI: async (): Promise<ArrayBuffer> => {
      await Promise.resolve();
      return new ArrayBuffer(8);
    },
    installXPI: async (): Promise<InstallResult> => {
      await Promise.resolve();
      installCount++;
      return { success: true, addonId: `${EXTENSION_A}@floorp` };
    },
  });

  try {
    const firstActor = createActor();
    const secondActor = createActor();
    const first = firstActor.receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    await flushMicrotasks();
    const second = secondActor.receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    await flushMicrotasks();

    firstDownload.resolve(new ArrayBuffer(8));
    const firstResult = await first;
    const secondResult = await second;

    assertEquals(
      firstResult?.success,
      true,
      "the initiating install should succeed",
    );
    assertEquals(
      secondResult?.success,
      false,
      "the concurrent duplicate must not receive the first tab's success result",
    );
    assertEquals(
      secondResult?.alreadyInstalled,
      true,
      "the concurrent duplicate success response must be machine-readable as already installed",
    );
    assertEquals(
      downloadCount,
      1,
      "the duplicate same-extension request should not download again after success",
    );
    assertEquals(
      installCount,
      1,
      "the duplicate same-extension request should not create a second install",
    );
    assertEquals(
      maxActiveDownloads,
      1,
      "same-extension downloads must never overlap",
    );
    assertEquals(
      checkCount,
      1,
      "the duplicate request should not perform an independent installed-state check",
    );
  } finally {
    restoreAll(restorers);
  }
}

async function testExistingInstallResultIsMachineReadable(): Promise<void> {
  let downloadCount = 0;
  const restorers = overrideParentMethods({
    checkExistingAddon: async (): Promise<{ name: string }> => {
      await Promise.resolve();
      return { name: METADATA_A.name };
    },
    downloadCRX: (): Promise<ArrayBuffer> => {
      downloadCount++;
      return Promise.resolve(new ArrayBuffer(8));
    },
  });

  try {
    const result = await createActor().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );

    assertEquals(
      result?.success,
      false,
      "an existing installation should not be reported as a new success",
    );
    assertEquals(
      result?.alreadyInstalled,
      true,
      "an existing installation response must be machine-readable as already installed",
    );
    assertEquals(
      downloadCount,
      0,
      "an existing installation must not download the extension again",
    );
  } finally {
    restoreAll(restorers);
  }
}

async function testDifferentExtensionsMayRunConcurrently(): Promise<void> {
  const firstDownload = deferred<ArrayBuffer>();
  const startedDownloads: string[] = [];
  const restorers = overrideParentMethods({
    checkExistingAddon: async (): Promise<null> => {
      await Promise.resolve();
      return null;
    },
    downloadCRX: async (extensionId: string): Promise<ArrayBuffer> => {
      startedDownloads.push(extensionId);
      if (extensionId === EXTENSION_A) {
        await firstDownload.promise;
      }
      return new ArrayBuffer(8);
    },
    convertCRXtoXPI: async (): Promise<ArrayBuffer> => {
      await Promise.resolve();
      return new ArrayBuffer(8);
    },
    installXPI: async (): Promise<InstallResult> => {
      await Promise.resolve();
      return { success: true };
    },
  });

  try {
    const first = createActor().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    await flushMicrotasks();
    const second = createActor().receiveMessage(
      installRequest(EXTENSION_B, METADATA_B),
    );
    await flushMicrotasks();

    const startedBeforeRelease = [...startedDownloads];
    firstDownload.resolve(new ArrayBuffer(8));
    await Promise.all([first, second]);

    assertStringArrayEqual(
      startedBeforeRelease,
      [EXTENSION_A, EXTENSION_B],
      "a different extension must start without waiting for the first extension",
    );
  } finally {
    restoreAll(restorers);
  }
}

async function runTerminalOutcomeReleaseScenario(
  label: string,
  result: InstallResult,
): Promise<void> {
  const firstInstallGate = deferred<void>();
  let installCount = 0;
  let activeInstalls = 0;
  let maxActiveInstalls = 0;
  const restorers = overrideParentMethods({
    checkExistingAddon: async (): Promise<null> => {
      await Promise.resolve();
      return null;
    },
    downloadCRX: async (): Promise<ArrayBuffer> => {
      await Promise.resolve();
      return new ArrayBuffer(8);
    },
    convertCRXtoXPI: async (): Promise<ArrayBuffer> => {
      await Promise.resolve();
      return new ArrayBuffer(8);
    },
    installXPI: async (): Promise<InstallResult> => {
      installCount++;
      activeInstalls++;
      maxActiveInstalls = Math.max(maxActiveInstalls, activeInstalls);
      try {
        if (installCount === 1) {
          await firstInstallGate.promise;
        }
        return result;
      } finally {
        activeInstalls--;
      }
    },
  });

  try {
    const first = createActor().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    await flushMicrotasks();
    const duplicate = createActor().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    await flushMicrotasks();

    firstInstallGate.resolve();
    const [firstResult, duplicateResult] = await Promise.all([
      first,
      duplicate,
    ]);

    assertTerminalFailureResult(
      firstResult,
      result.error,
      `${label}: first result`,
    );
    assertTerminalFailureResult(
      duplicateResult,
      result.error,
      `${label}: duplicate result`,
    );
    assertEquals(
      installCount,
      1,
      `${label}: the concurrent duplicate must not create a second install`,
    );

    const retry = createActor().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    const retryResult = await retry;
    assertTerminalFailureResult(
      retryResult,
      result.error,
      `${label}: retry result`,
    );
    assertEquals(
      installCount,
      2,
      `${label}: the same extension must be retryable after the first terminal result`,
    );
    assertEquals(
      maxActiveInstalls,
      1,
      `${label}: terminal-result retries must not overlap`,
    );
  } finally {
    restoreAll(restorers);
  }
}

async function testLockReleasedAfterFailureCancellationAndTimeout(): Promise<
  void
> {
  const outcomes: Array<{ label: string; result: InstallResult }> = [
    { label: "install failure", result: { success: false, error: "failure" } },
    {
      label: "user cancellation",
      result: { success: false, error: "cancelled" },
    },
    { label: "install timeout", result: { success: false, error: "timeout" } },
  ];

  for (const outcome of outcomes) {
    await runTerminalOutcomeReleaseScenario(outcome.label, outcome.result);
  }
}

async function testLockReleasedAfterException(): Promise<void> {
  const firstConversionGate = deferred<void>();
  let conversionCount = 0;
  let installCount = 0;
  let activeConversions = 0;
  let maxActiveConversions = 0;
  const restorers = overrideParentMethods({
    checkExistingAddon: async (): Promise<null> => {
      await Promise.resolve();
      return null;
    },
    downloadCRX: async (): Promise<ArrayBuffer> => {
      await Promise.resolve();
      return new ArrayBuffer(8);
    },
    convertCRXtoXPI: async (): Promise<ArrayBuffer> => {
      conversionCount++;
      activeConversions++;
      maxActiveConversions = Math.max(maxActiveConversions, activeConversions);
      try {
        if (conversionCount === 1) {
          await firstConversionGate.promise;
          throw new Error("controlled conversion failure");
        }
        return new ArrayBuffer(8);
      } finally {
        activeConversions--;
      }
    },
    installXPI: async (): Promise<InstallResult> => {
      await Promise.resolve();
      installCount++;
      return { success: true };
    },
  });

  try {
    const first = createActor().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    await flushMicrotasks();
    const duplicate = createActor().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    await flushMicrotasks();

    firstConversionGate.resolve();
    const [firstResult, duplicateResult] = await Promise.all([
      first,
      duplicate,
    ]);

    assertGenuineFailureResult(
      firstResult,
      "conversion exception first result",
    );
    assert(
      firstResult?.error?.includes("controlled conversion failure") === true,
      "the conversion exception should preserve the controlled cause",
    );
    assertGenuineFailureResult(
      duplicateResult,
      "conversion exception duplicate result",
    );
    assertEquals(
      duplicateResult?.error,
      firstResult?.error,
      "the concurrent duplicate should preserve the conversion error",
    );
    assertEquals(
      conversionCount,
      1,
      "the concurrent duplicate must not convert independently",
    );
    assertEquals(
      installCount,
      0,
      "the conversion exception should prevent installation",
    );

    const retryResult = await createActor().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    assertEquals(
      retryResult?.success,
      true,
      "the same extension should be retryable after the exception",
    );
    assertEquals(
      installCount,
      1,
      "only the post-release retry should reach installation",
    );
    assertEquals(
      maxActiveConversions,
      1,
      "conversion work for the same extension must not overlap",
    );
  } finally {
    restoreAll(restorers);
  }
}

async function testPreparationTimeoutAbortsDownloadAllowsRetryAndIgnoresLateResume(): Promise<
  void
> {
  const scheduler = new FakeTimerScheduler();
  const firstDownloadGate = deferred<ArrayBuffer>();
  const downloadSignals: Array<AbortSignal | undefined> = [];
  let downloadCount = 0;
  let installCount = 0;
  const restorers = overrideParentMethods({
    createTimerScheduler: () => scheduler,
    checkExistingAddon: async (): Promise<null> => {
      await Promise.resolve();
      return null;
    },
    downloadCRX: async (
      _extensionId: string,
      signal?: AbortSignal,
    ): Promise<ArrayBuffer> => {
      downloadCount++;
      downloadSignals.push(signal);
      if (downloadCount === 1) {
        return await firstDownloadGate.promise;
      }
      await Promise.resolve();
      return new ArrayBuffer(8);
    },
    convertCRXtoXPI: async (): Promise<ArrayBuffer> => {
      await Promise.resolve();
      return new ArrayBuffer(8);
    },
    installXPI: async (): Promise<InstallResult> => {
      await Promise.resolve();
      installCount++;
      return { success: true, addonId: "retry@floorp" };
    },
  });

  try {
    const first = createActor().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    let firstSettled = false;
    const markFirstSettled = () => {
      firstSettled = true;
    };
    void first.then(markFirstSettled, markFirstSettled);
    await flushMicrotasks();

    const duplicate = createActor().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    let duplicateSettled = false;
    const markDuplicateSettled = () => {
      duplicateSettled = true;
    };
    void duplicate.then(markDuplicateSettled, markDuplicateSettled);
    await flushMicrotasks();

    assertEquals(
      downloadCount,
      1,
      "the same-extension duplicate should join the pending preparation",
    );
    assertEquals(
      scheduler.tasks.length,
      1,
      "preparation should have its own deterministic deadline",
    );

    scheduler.runNext();
    await flushMicrotasks(20);

    assert(
      firstSettled,
      "the timed-out preparation should settle instead of retaining the key",
    );
    assert(
      duplicateSettled,
      "the joined duplicate should settle with the timed-out preparation",
    );

    const [firstResult, duplicateResult] = await Promise.all([
      first,
      duplicate,
    ]);
    const expectedTimeout = await translationFor(CWS_I18N_KEYS.error.timeout);
    assertTerminalFailureResult(
      firstResult,
      expectedTimeout,
      "preparation timeout first result",
    );
    assertTerminalFailureResult(
      duplicateResult,
      expectedTimeout,
      "preparation timeout duplicate result",
    );
    assertEquals(
      downloadSignals[0]?.aborted,
      true,
      "the preparation deadline should abort the in-progress CRX download",
    );
    assertEquals(
      installCount,
      0,
      "a timed-out download must not reach installation",
    );

    const retryResult = await createActor().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    assertEquals(
      retryResult?.success,
      true,
      "the same extension should be retryable after preparation timeout",
    );
    assertEquals(
      installCount,
      1,
      "the post-timeout retry should reach installation once",
    );

    firstDownloadGate.resolve(new ArrayBuffer(8));
    await flushMicrotasks(20);
    assertEquals(
      installCount,
      1,
      "late completion of the abandoned download must not start another install",
    );
    assertEquals(
      downloadCount,
      2,
      "late completion must not perform additional preparation work",
    );
  } finally {
    restoreAll(restorers);
  }
}

async function testPreparationTimeoutAbandonsLateConversion(): Promise<void> {
  const scheduler = new FakeTimerScheduler();
  const firstConversionGate = deferred<void>();
  let conversionCount = 0;
  let installCount = 0;
  const restorers = overrideParentMethods({
    createTimerScheduler: () => scheduler,
    checkExistingAddon: async (): Promise<null> => {
      await Promise.resolve();
      return null;
    },
    downloadCRX: async (): Promise<ArrayBuffer> => {
      await Promise.resolve();
      return new ArrayBuffer(8);
    },
    convertCRXtoXPI: async (): Promise<ArrayBuffer> => {
      conversionCount++;
      if (conversionCount === 1) {
        await firstConversionGate.promise;
      } else {
        await Promise.resolve();
      }
      return new ArrayBuffer(8);
    },
    installXPI: async (): Promise<InstallResult> => {
      await Promise.resolve();
      installCount++;
      return { success: true, addonId: "conversion-retry@floorp" };
    },
  });

  try {
    const first = createActor().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    await flushMicrotasks();
    assertEquals(
      conversionCount,
      1,
      "the first conversion should be pending before the deadline",
    );

    scheduler.runNext();
    const firstResult = await awaitWithTimeout(
      first,
      "first conversion preparation result",
    );
    const expectedTimeout = await translationFor(CWS_I18N_KEYS.error.timeout);
    assertTerminalFailureResult(
      firstResult,
      expectedTimeout,
      "conversion timeout first result",
    );
    assertEquals(
      installCount,
      0,
      "a timed-out conversion must not reach installation",
    );

    const retryResult = await createActor().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    assertEquals(
      retryResult?.success,
      true,
      "the conversion failure should release the extension key for retry",
    );
    assertEquals(
      conversionCount,
      2,
      "the retry should run a new conversion",
    );
    assertEquals(
      installCount,
      1,
      "the retry should install once",
    );

    firstConversionGate.resolve();
    await flushMicrotasks(20);
    assertEquals(
      conversionCount,
      2,
      "the late conversion must not start new preparation work",
    );
    assertEquals(
      installCount,
      1,
      "the late conversion must not start installation",
    );
  } finally {
    restoreAll(restorers);
  }
}

type RealInstallTerminalOutcome = "failure" | "cancelled" | "timeout";

async function runRealInstallTerminalOutcomeScenario(
  outcome: RealInstallTerminalOutcome,
): Promise<void> {
  const scheduler = new FakeTimerScheduler();
  const addonManager = new ControlledAddonManager();
  const restorers = overrideParentMethods({
    createTimerScheduler: () => scheduler,
    getAddonManager: () => addonManager,
    downloadCRX: async (): Promise<ArrayBuffer> => {
      await Promise.resolve();
      return new ArrayBuffer(8);
    },
    convertCRXtoXPI: async (): Promise<ArrayBuffer> => {
      await Promise.resolve();
      return new ArrayBuffer(8);
    },
  });

  try {
    const firstInstallRequested = addonManager.waitForInstallRequest();
    const first = createActorWithWindow().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    const firstFilePath = await awaitWithTimeout(
      firstInstallRequested,
      `${outcome}: first install object request`,
    );
    await flushMicrotasks(20);

    assertEquals(
      addonManager.installs.length,
      1,
      `${outcome}: the real installXPI should acquire one install object`,
    );
    assertEquals(
      await IOUtils.exists(firstFilePath),
      true,
      `${outcome}: the first attempt file should exist before its terminal event`,
    );
    assertEquals(
      scheduler.tasks.length,
      2,
      `${outcome}: preparation and installation should have separate timers`,
    );
    assertEquals(
      scheduler.tasks[0].cancelled,
      true,
      `${outcome}: acquiring the install object should complete the preparation deadline`,
    );
    assertEquals(
      scheduler.activeCount(),
      1,
      `${outcome}: only the installation deadline should remain active`,
    );

    const duplicate = createActorWithWindow().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    await flushMicrotasks();
    assertEquals(
      addonManager.installs.length,
      1,
      `${outcome}: the same-extension duplicate should join rather than restart`,
    );

    const firstInstall = addonManager.installs[0];
    if (outcome === "failure") {
      firstInstall.emitInstallFailed();
    } else if (outcome === "cancelled") {
      firstInstall.emitInstallCancelled();
    } else {
      scheduler.runNext();
    }

    const [firstResult, duplicateResult] = await awaitWithTimeout(
      Promise.all([first, duplicate]),
      `${outcome}: first and duplicate terminal results`,
    );
    const expectedKey = outcome === "failure"
      ? INSTALL_ERROR_MESSAGE_KEYS[-3]
      : outcome === "cancelled"
      ? CWS_I18N_KEYS.error.cancelledByUser
      : CWS_I18N_KEYS.error.timeout;
    const expectedError = await translationFor(expectedKey);
    assertTerminalFailureResult(
      firstResult,
      expectedError,
      `${outcome}: first result`,
    );
    assertTerminalFailureResult(
      duplicateResult,
      expectedError,
      `${outcome}: duplicate result`,
    );
    assertEquals(
      firstInstall.listeners.size,
      0,
      `${outcome}: terminal completion should detach the install listener`,
    );
    assertEquals(
      firstInstall.cancelCount,
      outcome === "timeout" ? 1 : 0,
      `${outcome}: only installation timeout should cancel the install object`,
    );
    assertEquals(
      await IOUtils.exists(firstFilePath),
      false,
      `${outcome}: the first attempt file should be removed before settlement`,
    );
    assertEquals(
      scheduler.activeCount(),
      0,
      `${outcome}: terminal completion should stop all attempt timers`,
    );

    const retryInstallRequested = addonManager.waitForInstallRequest();
    const retry = createActorWithWindow().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    let retrySettled = false;
    const markRetrySettled = () => {
      retrySettled = true;
    };
    void retry.then(markRetrySettled, markRetrySettled);
    const retryFilePath = await awaitWithTimeout(
      retryInstallRequested,
      `${outcome}: retry install object request`,
    );
    await flushMicrotasks(20);

    assertEquals(
      addonManager.installs.length,
      2,
      `${outcome}: the post-terminal retry should acquire a new install object`,
    );
    assertNotEquals(
      retryFilePath,
      firstFilePath,
      `${outcome}: the retry should use a different temporary file`,
    );
    assertEquals(
      await IOUtils.exists(retryFilePath),
      true,
      `${outcome}: the retry file should exist before stale events`,
    );

    const staleListener = firstInstall.addedListeners[0];
    assert(
      staleListener !== undefined,
      `${outcome}: the first listener should have been captured`,
    );
    staleListener.onInstallEnded?.(firstInstall, {
      id: "stale@floorp",
      name: "Stale Extension",
    });
    staleListener.onInstallFailed?.(firstInstall);
    await flushMicrotasks(20);

    assertEquals(
      retrySettled,
      false,
      `${outcome}: stale events from the first attempt must not settle the retry`,
    );
    assertEquals(
      await IOUtils.exists(retryFilePath),
      true,
      `${outcome}: stale cleanup must not remove the retry file`,
    );

    const retryInstall = addonManager.installs[1];
    retryInstall.emitInstallEnded("retry@floorp");
    const retryResult = await awaitWithTimeout(
      retry,
      `${outcome}: retry result`,
    );
    assertEquals(
      retryResult?.success,
      true,
      `${outcome}: the retry should complete independently`,
    );
    assertEquals(
      retryResult?.addonId,
      "retry@floorp",
      `${outcome}: the retry result should come from the retry install`,
    );
    assertEquals(
      retryInstall.listeners.size,
      0,
      `${outcome}: the retry listener should be detached`,
    );
    assertEquals(
      await IOUtils.exists(retryFilePath),
      false,
      `${outcome}: the retry file should be removed after its own terminal event`,
    );
    assertEquals(
      addonManager.installAddonFromAOMCalls,
      2,
      `${outcome}: exactly the initial attempt and retry should start installation`,
    );
  } finally {
    restoreAll(restorers);
    for (const filePath of addonManager.filePaths) {
      await IOUtils.remove(filePath, { ignoreAbsent: true }).catch(() => {});
    }
  }
}

async function testRealInstallXPIJoinFailureCancellationAndTimeout(): Promise<
  void
> {
  for (const outcome of ["failure", "cancelled", "timeout"] as const) {
    await runRealInstallTerminalOutcomeScenario(outcome);
  }
}

async function testPreparationTimeoutAbandonsLateInstallObjectAndCleansOnlyOwnFile(): Promise<
  void
> {
  const scheduler = new FakeTimerScheduler();
  const firstInstallObjectGate = deferred<ControlledAddonInstall>();
  const firstCleanupGate = deferred<void>();
  const firstCleanupFinished = deferred<void>();
  let firstFilePathForCleanup: string | undefined;
  let firstCleanupStarted = false;
  let firstCleanupGateReleased = false;
  const addonManager = new ControlledAddonManager((_file, index, manager) => {
    if (index === 0) {
      return firstInstallObjectGate.promise;
    }
    const install = new ControlledAddonInstall();
    manager.installs.push(install);
    return install;
  });
  const restorers = overrideParentMethods({
    createTimerScheduler: () => scheduler,
    getAddonManager: () => addonManager,
    downloadCRX: async (): Promise<ArrayBuffer> => {
      await Promise.resolve();
      return new ArrayBuffer(8);
    },
    convertCRXtoXPI: async (): Promise<ArrayBuffer> => {
      await Promise.resolve();
      return new ArrayBuffer(8);
    },
    removeTempXPIFile: async (file: nsIFile): Promise<void> => {
      if (
        firstFilePathForCleanup !== undefined &&
        file.path === firstFilePathForCleanup
      ) {
        firstCleanupStarted = true;
        await firstCleanupGate.promise;
      }
      await IOUtils.remove(file.path, { ignoreAbsent: true }).catch(() => {});
      if (file.path === firstFilePathForCleanup) {
        firstCleanupFinished.resolve();
      }
    },
  });

  try {
    const firstInstallRequested = addonManager.waitForInstallRequest();
    const first = createActorWithWindow().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    const firstFilePath = await awaitWithTimeout(
      firstInstallRequested,
      "late install object: first install object request",
    );
    firstFilePathForCleanup = firstFilePath;
    await flushMicrotasks(20);
    assertEquals(
      await IOUtils.exists(firstFilePath),
      true,
      "the first temporary file should exist while getInstallForFile is pending",
    );

    const duplicate = createActorWithWindow().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    await flushMicrotasks();
    assertEquals(
      scheduler.activeCount(),
      1,
      "the preparation deadline should still be the only active timer",
    );

    scheduler.runNext();
    const [firstResult, duplicateResult] = await awaitWithTimeout(
      Promise.all([first, duplicate]),
      "late install object: first and duplicate results",
    );
    const expectedTimeout = await translationFor(CWS_I18N_KEYS.error.timeout);
    assertTerminalFailureResult(
      firstResult,
      expectedTimeout,
      "late install object first result",
    );
    assertTerminalFailureResult(
      duplicateResult,
      expectedTimeout,
      "late install object duplicate result",
    );
    assertEquals(
      firstCleanupStarted,
      true,
      "the expired attempt should start best-effort cleanup without waiting for it",
    );
    assertEquals(
      await IOUtils.exists(firstFilePath),
      true,
      "the timeout response must not wait for the stalled first-file cleanup",
    );
    assertEquals(
      addonManager.installAddonFromAOMCalls,
      0,
      "no prompt or install should start before the late install object resolves",
    );

    const retryInstallRequested = addonManager.waitForInstallRequest();
    const retry = createActorWithWindow().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    const retryFilePath = await awaitWithTimeout(
      retryInstallRequested,
      "late install object: retry install object request",
    );
    await flushMicrotasks(20);
    assertNotEquals(
      retryFilePath,
      firstFilePath,
      "the retry should use a different temporary file",
    );
    assertEquals(
      await IOUtils.exists(retryFilePath),
      true,
      "the retry temporary file should exist before the stale object resumes",
    );
    assertEquals(
      addonManager.installAddonFromAOMCalls,
      1,
      "the retry should start installation once",
    );

    firstInstallObjectGate.resolve(new ControlledAddonInstall());
    await flushMicrotasks(20);
    assertEquals(
      addonManager.installAddonFromAOMCalls,
      1,
      "the late install object must not start a prompt or installation",
    );
    assertEquals(
      await IOUtils.exists(retryFilePath),
      true,
      "late first-attempt cleanup must not remove the retry file",
    );

    const retryInstall = addonManager.installs[0];
    assert(
      retryInstall !== undefined,
      "the retry should have acquired its controlled install object",
    );
    retryInstall.emitInstallEnded("late-retry@floorp");
    const retryResult = await awaitWithTimeout(
      retry,
      "late install object: retry result",
    );
    assertEquals(
      retryResult?.success,
      true,
      "the retry should be able to complete after the abandoned attempt",
    );
    assertEquals(
      retryResult?.addonId,
      "late-retry@floorp",
      "the retry result should come from the retry install object",
    );
    assertEquals(
      await IOUtils.exists(retryFilePath),
      false,
      "the retry file should be removed by the retry terminal cleanup",
    );

    firstCleanupGateReleased = true;
    firstCleanupGate.resolve();
    await awaitWithTimeout(
      firstCleanupFinished.promise,
      "late install object: first cleanup completion",
    );
    assertEquals(
      await IOUtils.exists(firstFilePath),
      false,
      "the abandoned first attempt should eventually remove its own temporary file",
    );
  } finally {
    if (!firstCleanupGateReleased) {
      firstCleanupGate.resolve();
    }
    restoreAll(restorers);
    for (const filePath of addonManager.filePaths) {
      await IOUtils.remove(filePath, { ignoreAbsent: true }).catch(() => {});
    }
  }
}

async function testExpiredWriteCleanupDoesNotBlockTimeout(): Promise<void> {
  const scheduler = new FakeTimerScheduler();
  const preparation = new BoundedInstallPreparation({
    timeoutMs: 30,
    scheduler,
  });
  const writeStarted = deferred<void>();
  const writeGate = deferred<number>();
  const cleanupGate = deferred<void>();
  const cleanupFinished = deferred<void>();
  const writePaths: string[] = [];
  let writePath: string | undefined;
  let cleanupStarted = false;
  let writeGateReleased = false;
  let cleanupGateReleased = false;
  const originalWrite = IOUtils.write;
  IOUtils.write = (path, data, options) => {
    if (
      !path.includes(`floorp-cws-${EXTENSION_A}-`) ||
      writePath !== undefined
    ) {
      return originalWrite(path, data, options);
    }
    writePaths.push(path);
    writePath = path;
    writeStarted.resolve();
    return writeGate.promise;
  };
  const restorers = overrideParentMethods({
    removeTempXPIFile: async (file: nsIFile): Promise<void> => {
      if (writePath !== undefined && file.path === writePath) {
        cleanupStarted = true;
        await cleanupGate.promise;
      }
      await IOUtils.remove(file.path, { ignoreAbsent: true }).catch(() => {});
      if (file.path === writePath) {
        cleanupFinished.resolve();
      }
    },
  });

  try {
    const writeAttempt = createActor().createTempXPIFileAsync(
      new ArrayBuffer(8),
      EXTENSION_A,
      preparation,
    );
    const expiredWrite = writeAttempt.then(
      () => null,
      (error: unknown) => error,
    );
    await awaitWithTimeout(writeStarted.promise, "stuck write: write start");

    scheduler.runNext();
    const outcome = await awaitWithTimeout(
      expiredWrite,
      "stuck write: expired result",
    );
    assert(
      outcome instanceof Error,
      "the expired write attempt should reject without waiting for cleanup",
    );
    assertEquals(
      cleanupStarted,
      false,
      "cleanup for an incomplete write should wait for the write to finish",
    );

    writeGateReleased = true;
    writeGate.resolve(8);
    await flushMicrotasks(20);
    assertEquals(
      cleanupStarted,
      true,
      "finishing the abandoned write should start its deferred cleanup",
    );

    cleanupGateReleased = true;
    cleanupGate.resolve();
    await awaitWithTimeout(
      cleanupFinished.promise,
      "stuck write: cleanup completion",
    );
  } finally {
    if (!writeGateReleased) {
      writeGate.resolve(0);
    }
    if (!cleanupGateReleased) {
      cleanupGate.resolve();
    }
    IOUtils.write = originalWrite;
    restoreAll(restorers);
    for (const filePath of writePaths) {
      await IOUtils.remove(filePath, { ignoreAbsent: true }).catch(() => {});
    }
  }
}

async function testTempXPIFilesUseUniqueAttemptPathsAndCleanup(): Promise<
  void
> {
  const actor = createActor();
  const first = await actor.createTempXPIFileAsync(
    new ArrayBuffer(8),
    EXTENSION_A,
  );
  const second = await actor.createTempXPIFileAsync(
    new ArrayBuffer(8),
    EXTENSION_A,
  );

  try {
    assertNotEquals(
      first.path,
      second.path,
      "same-extension retries must use distinct temporary files",
    );
    assert(
      first.path.includes(`floorp-cws-${EXTENSION_A}`),
      "temporary file names should retain the extension id for diagnostics",
    );

    await actor.removeTempXPIFile(first);
    assertEquals(
      await IOUtils.exists(first.path),
      false,
      "cleanup should remove only the finished attempt's temporary file",
    );
    assertEquals(
      await IOUtils.exists(second.path),
      true,
      "cleanup of an earlier attempt must not remove the next attempt's file",
    );
  } finally {
    await IOUtils.remove(first.path, { ignoreAbsent: true }).catch(() => {});
    await IOUtils.remove(second.path, { ignoreAbsent: true }).catch(() => {});
  }
}

const tests: TestCase[] = [
  {
    name:
      "same extension installs across actors are deduplicated and duplicate success is suppressed",
    fn: testSameExtensionAcrossActorsIsDeduplicated,
  },
  {
    name: "existing installation result is machine-readable",
    fn: testExistingInstallResultIsMachineReadable,
  },
  {
    name: "different extensions may run concurrently",
    fn: testDifferentExtensionsMayRunConcurrently,
  },
  {
    name:
      "same extension lock is released after failure cancellation and timeout",
    fn: testLockReleasedAfterFailureCancellationAndTimeout,
  },
  {
    name: "same extension lock is released after exceptions",
    fn: testLockReleasedAfterException,
  },
  {
    name:
      "preparation timeout aborts download allows retry and ignores late resume",
    fn: testPreparationTimeoutAbortsDownloadAllowsRetryAndIgnoresLateResume,
  },
  {
    name: "preparation timeout abandons late conversion",
    fn: testPreparationTimeoutAbandonsLateConversion,
  },
  {
    name:
      "real installXPI join covers failure cancellation timeout retry and stale events",
    fn: testRealInstallXPIJoinFailureCancellationAndTimeout,
  },
  {
    name:
      "preparation timeout abandons late install object and cleans only its own file",
    fn: testPreparationTimeoutAbandonsLateInstallObjectAndCleansOnlyOwnFile,
  },
  {
    name: "expired write cleanup does not block timeout",
    fn: testExpiredWriteCleanupDoesNotBlockTimeout,
  },
  {
    name:
      "temporary XPI paths are unique per attempt and cleanup is attempt-scoped",
    fn: testTempXPIFilesUseUniqueAttemptPathsAndCleanup,
  },
];

export async function runAllTests(): Promise<void> {
  await runTests("NRChromeWebStoreParent.install.test.mts", tests);
}
