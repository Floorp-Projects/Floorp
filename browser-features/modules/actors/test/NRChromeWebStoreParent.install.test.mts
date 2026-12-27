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
  downloadCRX(
    extensionId: string,
    signal?: AbortSignal,
  ): Promise<ArrayBuffer | null>;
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
  addon = {
    id: "controlled-package@floorp",
    name: "Controlled Package Extension",
  };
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
  readonly aomBrowsers: unknown[] = [];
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
    browser: unknown,
    _uri: unknown,
    _install: AddonInstall,
    _options?: { preferUpdateOverInstall?: boolean },
  ): void {
    this.installAddonFromAOMCalls++;
    this.aomBrowsers.push(browser);
  }
}

type FakePromptBrowser = {
  isConnected: boolean;
  disabled: boolean;
  ownerDocument: { defaultView: Record<string, unknown> | null };
  hasAttribute(name: string): boolean;
};

function createPromptBrowser(
  win: Record<string, unknown>,
): FakePromptBrowser {
  const browser: FakePromptBrowser = {
    isConnected: true,
    disabled: false,
    ownerDocument: { defaultView: win },
    hasAttribute: (name) => name === "disabled" && browser.disabled,
  };
  return browser;
}

function createActorWithWindow(
  win?: Record<string, unknown>,
  browser?: unknown,
): ParentTestHandle {
  const targetWindow = win ?? {};
  const promptBrowser = browser === undefined
    ? createPromptBrowser(targetWindow)
    : browser;
  const gBrowser = targetWindow.gBrowser as
    | Record<string, unknown>
    | undefined;
  if (!gBrowser) {
    targetWindow.gBrowser = { selectedBrowser: promptBrowser };
  } else if (!("selectedBrowser" in gBrowser)) {
    gBrowser.selectedBrowser = promptBrowser;
  }

  const actor = createActor();
  Object.defineProperty(actor, "browsingContext", {
    configurable: true,
    value: {
      topChromeWindow: targetWindow,
      top: { embedderElement: promptBrowser },
      embedderElement: promptBrowser,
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
    const firstActor = createActorWithWindow();
    const secondActor = createActorWithWindow();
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
    const result = await createActorWithWindow().receiveMessage(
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
    const first = createActorWithWindow().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    await flushMicrotasks();
    const second = createActorWithWindow().receiveMessage(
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
    const first = createActorWithWindow().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    await flushMicrotasks();
    const duplicate = createActorWithWindow().receiveMessage(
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

    const retry = createActorWithWindow().receiveMessage(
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
    const first = createActorWithWindow().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    await flushMicrotasks();
    const duplicate = createActorWithWindow().receiveMessage(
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

    const retryResult = await createActorWithWindow().receiveMessage(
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
    const first = createActorWithWindow().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    let firstSettled = false;
    const markFirstSettled = () => {
      firstSettled = true;
    };
    void first.then(markFirstSettled, markFirstSettled);
    await flushMicrotasks();

    const duplicate = createActorWithWindow().receiveMessage(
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

    const retryResult = await createActorWithWindow().receiveMessage(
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
    const first = createActorWithWindow().receiveMessage(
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

    const retryResult = await createActorWithWindow().receiveMessage(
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
  const win: Record<string, unknown> = { gBrowser: { selectedBrowser: {} } };
  const finishedTopic = "floorp-chrome-web-store-install-finished";
  const finishedNotifications: Array<Record<string, unknown>> = [];
  const finishedObserver = {
    observe(subject: unknown, topic: string): void {
      if (topic !== finishedTopic) return;
      const wrapped = (subject as {
        wrappedJSObject?: Record<string, unknown>;
      } | null)?.wrappedJSObject;
      if (wrapped) finishedNotifications.push({ ...wrapped });
    },
  };
  Services.obs.addObserver(finishedObserver, finishedTopic);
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
    const first = createActorWithWindow(win).receiveMessage(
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
    const firstMarker = win.__chromeWebStoreInstallInfo as
      | Record<string, unknown>
      | undefined;
    assert(
      typeof firstMarker?.attemptId === "string" &&
        firstMarker.attemptId.length > 0,
      `${outcome}: the active attempt should expose a unique marker attempt id`,
    );

    const duplicate = createActorWithWindow(win).receiveMessage(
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
    assertEquals(
      win.__chromeWebStoreInstallInfo,
      undefined,
      `${outcome}: terminal completion should retire the owning window marker`,
    );
    assertEquals(
      finishedNotifications.length,
      1,
      `${outcome}: terminal completion should emit one scoped finish notification`,
    );
    assertEquals(
      finishedNotifications[0]?.attemptId,
      firstMarker?.attemptId,
      `${outcome}: the finish notification should belong to the first attempt`,
    );

    const retryInstallRequested = addonManager.waitForInstallRequest();
    const retry = createActorWithWindow(win).receiveMessage(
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
    const retryMarker = win.__chromeWebStoreInstallInfo as
      | Record<string, unknown>
      | undefined;
    assert(
      typeof retryMarker?.attemptId === "string" &&
        retryMarker.attemptId.length > 0,
      `${outcome}: the retry should expose its own marker attempt id`,
    );
    assertNotEquals(
      retryMarker?.attemptId,
      firstMarker?.attemptId,
      `${outcome}: the retry marker must be distinguishable from the first attempt`,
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
    assertEquals(
      (win.__chromeWebStoreInstallInfo as Record<string, unknown> | undefined)
        ?.attemptId,
      retryMarker?.attemptId,
      `${outcome}: stale terminal events must not clear the retry marker`,
    );
    assertEquals(
      finishedNotifications.length,
      1,
      `${outcome}: stale terminal events must not emit another finish notification`,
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
    assertEquals(
      win.__chromeWebStoreInstallInfo,
      undefined,
      `${outcome}: the retry terminal result should retire its own marker`,
    );
    assertEquals(
      finishedNotifications.length,
      2,
      `${outcome}: the retry terminal result should emit its own finish notification`,
    );
    assertEquals(
      finishedNotifications[1]?.attemptId,
      retryMarker?.attemptId,
      `${outcome}: the second finish notification should belong to the retry`,
    );
  } finally {
    Services.obs.removeObserver(finishedObserver, finishedTopic);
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

async function testRealInstallTerminalCleanupTimeoutReleasesKeyAndLateCleanupIsScoped(): Promise<
  void
> {
  const scheduler = new FakeTimerScheduler();
  const firstCleanupGate = deferred<void>();
  const firstCleanupFinished = deferred<void>();
  let firstCleanupStarted = false;
  let firstCleanupGateReleased = false;
  const addonManager = new ControlledAddonManager();
  const firstAttemptPath = () => addonManager.filePaths[0];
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
        firstAttemptPath() !== undefined && file.path === firstAttemptPath()
      ) {
        firstCleanupStarted = true;
        await firstCleanupGate.promise;
      }
      await IOUtils.remove(file.path, { ignoreAbsent: true }).catch(() => {});
      if (file.path === firstAttemptPath()) {
        firstCleanupFinished.resolve();
      }
    },
  });

  try {
    const firstInstallRequested = addonManager.waitForInstallRequest();
    const first = createActorWithWindow().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    let firstSettled = false;
    const markFirstSettled = () => {
      firstSettled = true;
    };
    void first.then(markFirstSettled, markFirstSettled);
    const firstFilePath = await awaitWithTimeout(
      firstInstallRequested,
      "terminal cleanup timeout: first install object request",
    );
    await flushMicrotasks(20);

    const firstInstall = addonManager.installs[0];
    assert(
      firstInstall !== undefined,
      "the first attempt should acquire an install object",
    );
    firstInstall.emitInstallFailed();
    await flushMicrotasks(20);

    assertEquals(
      firstCleanupStarted,
      true,
      "terminal completion should start file cleanup before settling",
    );
    assertEquals(
      firstSettled,
      false,
      "terminal completion should normally wait for file cleanup",
    );
    assertEquals(
      scheduler.tasks.length,
      3,
      "the stalled cleanup should have its own controlled timeout",
    );
    assertEquals(
      scheduler.activeCount(),
      1,
      "only the cleanup timeout should remain active before it fires",
    );

    scheduler.runNext();
    const firstResult = await awaitWithTimeout(
      first,
      "terminal cleanup timeout: first result",
    );
    const expectedError = await translationFor(INSTALL_ERROR_MESSAGE_KEYS[-3]);
    assertTerminalFailureResult(
      firstResult,
      expectedError,
      "terminal cleanup timeout first result",
    );
    assertEquals(
      await IOUtils.exists(firstFilePath),
      true,
      "the cleanup timeout must not delete or alter the pending removal itself",
    );

    const retryInstallRequested = addonManager.waitForInstallRequest();
    const retry = createActorWithWindow().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    const retryFilePath = await awaitWithTimeout(
      retryInstallRequested,
      "terminal cleanup timeout: retry install object request",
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
      "the retry file should exist while the first cleanup is pending",
    );

    firstCleanupGateReleased = true;
    firstCleanupGate.resolve();
    await awaitWithTimeout(
      firstCleanupFinished.promise,
      "terminal cleanup timeout: first cleanup completion",
    );
    assertEquals(
      await IOUtils.exists(firstFilePath),
      false,
      "late first-attempt cleanup should remove only the first file",
    );
    assertEquals(
      await IOUtils.exists(retryFilePath),
      true,
      "late first-attempt cleanup must not remove the pending retry file",
    );

    const retryInstall = addonManager.installs[1];
    assert(
      retryInstall !== undefined,
      "the retry should acquire its own install object",
    );
    retryInstall.emitInstallEnded("cleanup-retry@floorp");
    const retryResult = await awaitWithTimeout(
      retry,
      "terminal cleanup timeout: retry result",
    );
    assertEquals(
      retryResult?.success,
      true,
      "the retry should complete independently after the bounded cleanup",
    );
    assertEquals(
      retryResult?.addonId,
      "cleanup-retry@floorp",
      "the retry result should come from the retry install object",
    );
    assertEquals(
      await IOUtils.exists(retryFilePath),
      false,
      "the retry terminal cleanup should remove its own file",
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

type InstallObjectCleanupFailureMode = "missing" | "exception";

async function runInstallObjectCleanupTimeoutScenario(
  mode: InstallObjectCleanupFailureMode,
): Promise<void> {
  const scheduler = new FakeTimerScheduler();
  const firstCleanupGate = deferred<void>();
  const firstCleanupFinished = deferred<void>();
  let firstCleanupStarted = false;
  let firstCleanupGateReleased = false;
  const addonManager = new ControlledAddonManager((_file, index, manager) => {
    if (index === 0) {
      if (mode === "missing") {
        return null;
      }
      throw new Error("controlled install object failure");
    }
    const install = new ControlledAddonInstall();
    manager.installs.push(install);
    return install;
  });
  const firstAttemptPath = () => addonManager.filePaths[0];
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
        firstAttemptPath() !== undefined && file.path === firstAttemptPath()
      ) {
        firstCleanupStarted = true;
        await firstCleanupGate.promise;
      }
      await IOUtils.remove(file.path, { ignoreAbsent: true }).catch(() => {});
      if (file.path === firstAttemptPath()) {
        firstCleanupFinished.resolve();
      }
    },
  });

  try {
    const firstInstallRequested = addonManager.waitForInstallRequest();
    const first = createActorWithWindow().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    let firstSettled = false;
    const markFirstSettled = () => {
      firstSettled = true;
    };
    void first.then(markFirstSettled, markFirstSettled);
    const firstFilePath = await awaitWithTimeout(
      firstInstallRequested,
      `${mode}: first install object request`,
    );
    await flushMicrotasks(30);

    assertEquals(
      firstCleanupStarted,
      true,
      `${mode}: file cleanup should start before the failure settles`,
    );
    assertEquals(
      firstSettled,
      false,
      `${mode}: the failure should normally wait for file cleanup`,
    );
    assertEquals(
      scheduler.activeCount(),
      1,
      `${mode}: only the bounded cleanup timer should remain active`,
    );

    scheduler.runNext();
    const firstResult = await awaitWithTimeout(
      first,
      `${mode}: first result`,
    );
    if (mode === "missing") {
      const expectedError = await translationFor(
        CWS_I18N_KEYS.error.createInstallFailed,
      );
      assertTerminalFailureResult(
        firstResult,
        expectedError,
        `${mode}: first result`,
      );
    } else {
      assertGenuineFailureResult(firstResult, `${mode}: first result`);
      assert(
        firstResult?.error?.includes("controlled install object failure") ===
          true,
        `${mode}: the original exception should be preserved`,
      );
    }
    assertEquals(
      await IOUtils.exists(firstFilePath),
      true,
      `${mode}: the cleanup timeout must not complete the stalled removal`,
    );

    const retryInstallRequested = addonManager.waitForInstallRequest();
    const retry = createActorWithWindow().receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    const retryFilePath = await awaitWithTimeout(
      retryInstallRequested,
      `${mode}: retry install object request`,
    );
    await flushMicrotasks(20);
    assertNotEquals(
      retryFilePath,
      firstFilePath,
      `${mode}: the retry should use a different temporary file`,
    );
    assertEquals(
      addonManager.installs.length,
      1,
      `${mode}: the retry should acquire the first successful install object`,
    );

    firstCleanupGateReleased = true;
    firstCleanupGate.resolve();
    await awaitWithTimeout(
      firstCleanupFinished.promise,
      `${mode}: first cleanup completion`,
    );
    assertEquals(
      await IOUtils.exists(firstFilePath),
      false,
      `${mode}: late first-attempt cleanup should remove the first file`,
    );
    assertEquals(
      await IOUtils.exists(retryFilePath),
      true,
      `${mode}: late first-attempt cleanup must not remove the retry file`,
    );

    const retryInstall = addonManager.installs[0];
    retryInstall.emitInstallEnded(`${mode}-retry@floorp`);
    const retryResult = await awaitWithTimeout(
      retry,
      `${mode}: retry result`,
    );
    assertEquals(
      retryResult?.success,
      true,
      `${mode}: the retry should complete independently`,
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

async function testMissingInstallObjectAndExceptionCleanupTimeoutsReleaseKey(): Promise<
  void
> {
  for (const mode of ["missing", "exception"] as const) {
    await runInstallObjectCleanupTimeoutScenario(mode);
  }
}

async function testInstallStartedUsesPackageNameRatherThanPageName(): Promise<
  void
> {
  const addonManager = new ControlledAddonManager();
  const win: Record<string, unknown> = {
    gBrowser: { selectedBrowser: {} },
  };
  const actor = createActorWithWindow(win);
  const restorers = overrideParentMethods({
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
  const topic = "floorp-chrome-web-store-install-started";
  const notifications: Array<Record<string, unknown>> = [];
  const observer = {
    observe(subject: unknown, observedTopic: string): void {
      if (observedTopic !== topic) return;
      const wrapped = (subject as {
        wrappedJSObject?: Record<string, unknown>;
      } | null)?.wrappedJSObject;
      if (wrapped) notifications.push({ ...wrapped });
    },
  };
  Services.obs.addObserver(observer, topic);

  try {
    const installObjectRequested = addonManager.waitForInstallRequest();
    const installPromise = actor.receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    await awaitWithTimeout(
      installObjectRequested,
      "package-name install object request",
    );
    await flushMicrotasks(20);

    const install = addonManager.installs[0];
    assert(
      install !== undefined,
      "the controlled install object should be available",
    );
    const marker = win.__chromeWebStoreInstallInfo as
      | Record<string, unknown>
      | undefined;
    assertEquals(
      marker?.name,
      "Controlled Package Extension",
      "the window marker should use the AddonManager package name",
    );
    assertNotEquals(
      marker?.name,
      METADATA_A.name,
      "the window marker must not use the page-derived name",
    );
    assertEquals(
      marker?.addonId,
      "controlled-package@floorp",
      "the window marker should expose the package addon id for correlation",
    );
    assert(
      typeof marker?.attemptId === "string" && marker.attemptId.length > 0,
      "the window marker should expose the owning install attempt id",
    );
    assertEquals(
      notifications.length,
      1,
      "the install-started observer notification should be emitted once",
    );
    assertEquals(
      notifications[0]?.name,
      "Controlled Package Extension",
      "the observer payload should use the AddonManager package name",
    );
    assertNotEquals(
      notifications[0]?.name,
      METADATA_A.name,
      "the observer payload must not use the page-derived name",
    );
    assertEquals(
      notifications[0]?.addonId,
      "controlled-package@floorp",
      "the observer payload should expose the package addon id",
    );
    assertEquals(
      notifications[0]?.attemptId,
      marker?.attemptId,
      "the observer payload should expose the owning install attempt id",
    );

    install.emitInstallEnded("controlled-package@floorp");
    const result = await awaitWithTimeout(
      installPromise,
      "package-name install result",
    );
    assertEquals(result?.success, true, "the controlled install should finish");
    assertEquals(
      win.__chromeWebStoreInstallInfo,
      undefined,
      "the terminal install result should retire the owning window marker",
    );
  } finally {
    Services.obs.removeObserver(observer, topic);
    restoreAll(restorers);
    for (const filePath of addonManager.filePaths) {
      await IOUtils.remove(filePath, { ignoreAbsent: true }).catch(() => {});
    }
  }
}

async function testInstallPromptUsesRequestingActorBrowserAfterTabSelectionChanges(): Promise<
  void
> {
  const downloadGate = deferred<ArrayBuffer>();
  const addonManager = new ControlledAddonManager();
  const win: Record<string, unknown> = { gBrowser: {} };
  const requestingBrowser = createPromptBrowser(win);
  const otherBrowser = createPromptBrowser(win);
  const actor = createActorWithWindow(win, requestingBrowser);
  const gBrowser = win.gBrowser as { selectedBrowser?: unknown };
  gBrowser.selectedBrowser = requestingBrowser;
  const restorers = overrideParentMethods({
    getAddonManager: () => addonManager,
    downloadCRX: async (): Promise<ArrayBuffer> => {
      return await downloadGate.promise;
    },
    convertCRXtoXPI: async (): Promise<ArrayBuffer> => {
      await Promise.resolve();
      return new ArrayBuffer(8);
    },
  });

  try {
    const installObjectRequested = addonManager.waitForInstallRequest();
    const installPromise = actor.receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    await flushMicrotasks();
    gBrowser.selectedBrowser = otherBrowser;
    downloadGate.resolve(new ArrayBuffer(8));

    await awaitWithTimeout(
      installObjectRequested,
      "pinned prompt browser: install object request",
    );
    await flushMicrotasks(20);

    assertEquals(
      addonManager.installAddonFromAOMCalls,
      1,
      "the prepared install should reach the Add-on Manager prompt once",
    );
    assertEquals(
      addonManager.aomBrowsers[0],
      requestingBrowser,
      "tab selection changes during preparation must not retarget the prompt",
    );
    assertNotEquals(
      addonManager.aomBrowsers[0],
      otherBrowser,
      "the newly selected tab's browser must not receive the confirmation",
    );

    const install = addonManager.installs[0];
    assert(install !== undefined, "the controlled install should exist");
    install.emitInstallEnded("requesting-browser@floorp");
    const result = await awaitWithTimeout(
      installPromise,
      "pinned prompt browser: install result",
    );
    assertEquals(result?.success, true, "the controlled install should finish");
  } finally {
    restoreAll(restorers);
    for (const filePath of addonManager.filePaths) {
      await IOUtils.remove(filePath, { ignoreAbsent: true }).catch(() => {});
    }
  }
}

async function testClosedRequestingBrowserFailsWithoutPromptOrSilentInstall(): Promise<
  void
> {
  const downloadGate = deferred<ArrayBuffer>();
  const addonManager = new ControlledAddonManager();
  const win: Record<string, unknown> = { gBrowser: {} };
  const requestingBrowser = createPromptBrowser(win);
  const actor = createActorWithWindow(win, requestingBrowser);
  const restorers = overrideParentMethods({
    getAddonManager: () => addonManager,
    downloadCRX: async (): Promise<ArrayBuffer> => {
      return await downloadGate.promise;
    },
    convertCRXtoXPI: async (): Promise<ArrayBuffer> => {
      await Promise.resolve();
      return new ArrayBuffer(8);
    },
  });

  try {
    const installObjectRequested = addonManager.waitForInstallRequest();
    const installPromise = actor.receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    await flushMicrotasks();
    downloadGate.resolve(new ArrayBuffer(8));

    const filePath = await awaitWithTimeout(
      installObjectRequested,
      "closed prompt browser: install object request",
    );
    requestingBrowser.isConnected = false;
    const result = await awaitWithTimeout(
      installPromise,
      "closed prompt browser: install result",
    );
    const expectedError = await translationFor(
      CWS_I18N_KEYS.error.noBrowserWindow,
    );
    assertTerminalFailureResult(
      result,
      expectedError,
      "closed prompt browser result",
    );
    assertEquals(
      addonManager.installAddonFromAOMCalls,
      0,
      "a closed requesting browser must not receive the Add-on Manager prompt",
    );

    const install = addonManager.installs[0];
    assert(install !== undefined, "the controlled install should exist");
    assertEquals(
      install.installStartCount,
      0,
      "a closed requesting browser must not fall back to silent installation",
    );
    assertEquals(
      install.listeners.size,
      0,
      "the failed attempt should detach its install listener",
    );
    assertEquals(
      await IOUtils.exists(filePath),
      false,
      "the failed attempt should remove its temporary XPI file",
    );
  } finally {
    restoreAll(restorers);
    for (const filePath of addonManager.filePaths) {
      await IOUtils.remove(filePath, { ignoreAbsent: true }).catch(() => {});
    }
  }
}

async function testMissingRequestingBrowserFailsBeforePreparation(): Promise<
  void
> {
  const addonManager = new ControlledAddonManager();
  let downloadCount = 0;
  const actor = createActorWithWindow({}, null);
  const restorers = overrideParentMethods({
    getAddonManager: () => addonManager,
    downloadCRX: async (): Promise<ArrayBuffer> => {
      downloadCount++;
      await Promise.resolve();
      return new ArrayBuffer(8);
    },
  });

  try {
    const result = await actor.receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    const expectedError = await translationFor(
      CWS_I18N_KEYS.error.noBrowserWindow,
    );
    assertTerminalFailureResult(
      result,
      expectedError,
      "missing prompt browser result",
    );
    assertEquals(
      downloadCount,
      0,
      "an unavailable requesting browser should fail before preparation download",
    );
    assertEquals(
      addonManager.filePaths.length,
      0,
      "an unavailable requesting browser should not create a temporary XPI",
    );
    assertEquals(
      addonManager.installAddonFromAOMCalls,
      0,
      "an unavailable requesting browser must not prompt through another browser",
    );
  } finally {
    restoreAll(restorers);
  }
}

async function testConcurrentSameWindowInstallsKeepActiveMarkerAndFileWhenPeerFinishes(): Promise<
  void
> {
  const downloadGateA = deferred<ArrayBuffer>();
  const downloadGateB = deferred<ArrayBuffer>();
  const addonManager = new ControlledAddonManager();
  const win: Record<string, unknown> = { gBrowser: {} };
  const browserA = createPromptBrowser(win);
  const browserB = createPromptBrowser(win);
  const actorA = createActorWithWindow(win, browserA);
  const actorB = createActorWithWindow(win, browserB);
  const finishedTopic = "floorp-chrome-web-store-install-finished";
  const finishedNotifications: Array<Record<string, unknown>> = [];
  const finishedObserver = {
    observe(subject: unknown, topic: string): void {
      if (topic !== finishedTopic) return;
      const wrapped = (subject as {
        wrappedJSObject?: Record<string, unknown>;
      } | null)?.wrappedJSObject;
      if (wrapped) finishedNotifications.push({ ...wrapped });
    },
  };
  Services.obs.addObserver(finishedObserver, finishedTopic);
  const restorers = overrideParentMethods({
    getAddonManager: () => addonManager,
    downloadCRX: async (extensionId: string): Promise<ArrayBuffer> => {
      return await (extensionId === EXTENSION_A
        ? downloadGateA.promise
        : downloadGateB.promise);
    },
    convertCRXtoXPI: async (): Promise<ArrayBuffer> => {
      await Promise.resolve();
      return new ArrayBuffer(8);
    },
  });

  try {
    const firstInstallRequested = addonManager.waitForInstallRequest();
    const installAPromise = actorA.receiveMessage(
      installRequest(EXTENSION_A, METADATA_A),
    );
    await flushMicrotasks();
    const installBPromise = actorB.receiveMessage(
      installRequest(EXTENSION_B, METADATA_B),
    );
    await flushMicrotasks();

    downloadGateA.resolve(new ArrayBuffer(8));
    const filePathA = await awaitWithTimeout(
      firstInstallRequested,
      "same-window A/B: A install object request",
    );
    await flushMicrotasks(20);
    const markerA = win.__chromeWebStoreInstallInfo as
      | Record<string, unknown>
      | undefined;
    assert(
      typeof markerA?.attemptId === "string" && markerA.attemptId.length > 0,
      "A should expose its install marker before B starts",
    );
    const markerAAttemptId = markerA.attemptId;

    const secondInstallRequested = addonManager.waitForInstallRequest();
    downloadGateB.resolve(new ArrayBuffer(8));
    const filePathB = await awaitWithTimeout(
      secondInstallRequested,
      "same-window A/B: B install object request",
    );
    await flushMicrotasks(20);
    const markerB = win.__chromeWebStoreInstallInfo as
      | Record<string, unknown>
      | undefined;
    assert(
      typeof markerB?.attemptId === "string" && markerB.attemptId.length > 0,
      "B should own the window marker after its prompt starts",
    );
    assertNotEquals(
      markerB.attemptId,
      markerAAttemptId,
      "A and B should have distinguishable install markers",
    );
    assertEquals(
      addonManager.installAddonFromAOMCalls,
      2,
      "both same-window installs should reach the Add-on Manager prompt",
    );

    let installBSettled = false;
    const markInstallBSettled = () => {
      installBSettled = true;
    };
    void installBPromise.then(markInstallBSettled, markInstallBSettled);

    const installA = addonManager.installs[0];
    assert(installA !== undefined, "A should have a controlled install");
    installA.emitInstallEnded("same-window-a@floorp");
    const resultA = await awaitWithTimeout(
      installAPromise,
      "same-window A/B: A result",
    );
    assertEquals(resultA?.success, true, "A should finish successfully");
    assertEquals(
      installBSettled,
      false,
      "finishing A must not settle the independent B install",
    );
    assertEquals(
      await IOUtils.exists(filePathA),
      false,
      "A terminal cleanup should remove only A's temporary file",
    );
    assertEquals(
      await IOUtils.exists(filePathB),
      true,
      "finishing A must preserve B's temporary file",
    );
    assertEquals(
      (win.__chromeWebStoreInstallInfo as Record<string, unknown> | undefined)
        ?.attemptId,
      markerB.attemptId,
      "finishing A must preserve B's window marker",
    );
    assertEquals(
      finishedNotifications.length,
      1,
      "finishing A should emit exactly one completion notification",
    );
    assertEquals(
      finishedNotifications[0]?.attemptId,
      markerAAttemptId,
      "the completion notification should belong to A",
    );

    const installB = addonManager.installs[1];
    assert(installB !== undefined, "B should have a controlled install");
    installB.emitInstallEnded("same-window-b@floorp");
    const resultB = await awaitWithTimeout(
      installBPromise,
      "same-window A/B: B result",
    );
    assertEquals(resultB?.success, true, "B should finish independently");
    assertEquals(
      await IOUtils.exists(filePathB),
      false,
      "B terminal cleanup should remove its own temporary file",
    );
    assertEquals(
      win.__chromeWebStoreInstallInfo,
      undefined,
      "B terminal cleanup should retire its own window marker",
    );
    assertEquals(
      finishedNotifications.length,
      2,
      "B should emit its own completion notification after A",
    );
    assertEquals(
      finishedNotifications[1]?.attemptId,
      markerB.attemptId,
      "the second completion notification should belong to B",
    );
  } finally {
    Services.obs.removeObserver(finishedObserver, finishedTopic);
    restoreAll(restorers);
    for (const filePath of addonManager.filePaths) {
      await IOUtils.remove(filePath, { ignoreAbsent: true }).catch(() => {});
    }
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

    firstCleanupGateReleased = true;
    firstCleanupGate.resolve();
    await awaitWithTimeout(
      firstCleanupFinished.promise,
      "late install object: first cleanup completion",
    );
    assertEquals(
      await IOUtils.exists(firstFilePath),
      false,
      "the abandoned first attempt should remove its own temporary file",
    );
    assertEquals(
      await IOUtils.exists(retryFilePath),
      true,
      "deferred first-attempt cleanup must leave the pending retry file in place",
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
  const writeFileFinished = deferred<void>();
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
    return writeGate.promise.then(async (bytesWritten) => {
      await originalWrite(path, data, options);
      writeFileFinished.resolve();
      return bytesWritten;
    });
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
    await awaitWithTimeout(
      writeFileFinished.promise,
      "stuck write: delayed file write completion",
    );
    await flushMicrotasks(20);
    assertEquals(
      cleanupStarted,
      true,
      "finishing the abandoned write should start its deferred cleanup",
    );

    const abandonedWritePath = writePath;
    assert(
      abandonedWritePath !== undefined,
      "the controlled write path should have been captured",
    );
    assertEquals(
      await IOUtils.exists(abandonedWritePath),
      true,
      "the delayed write should create its abandoned file before cleanup finishes",
    );

    cleanupGateReleased = true;
    cleanupGate.resolve();
    await awaitWithTimeout(
      cleanupFinished.promise,
      "stuck write: cleanup completion",
    );
    assertEquals(
      await IOUtils.exists(abandonedWritePath),
      false,
      "deferred cleanup should remove the real abandoned write file",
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

async function testProductionDownloadCRXFetchAbortDoesNotUseFallback(): Promise<
  void
> {
  const scheduler = new FakeTimerScheduler();
  const preparation = new BoundedInstallPreparation({
    timeoutMs: 30,
    scheduler,
  });
  const originalFetch = globalThis.fetch;
  const requestedUrls: string[] = [];
  const requestSignals: Array<AbortSignal | undefined> = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    requestedUrls.push(String(input));
    requestSignals.push(init?.signal ?? undefined);
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new Error("controlled fetch abort"));
      });
    });
  }) as typeof fetch;

  try {
    const download = createActor().downloadCRX(EXTENSION_A, preparation.signal);
    await flushMicrotasks();

    assertEquals(
      requestedUrls.length,
      1,
      "the production download should start with the primary URL",
    );
    assertEquals(
      requestSignals[0],
      preparation.signal,
      "the production fetch call should receive the preparation abort signal",
    );
    assert(
      requestedUrls[0]?.includes(EXTENSION_A) === true,
      "the primary request should be for the target extension",
    );

    scheduler.runNext();
    const result = await download;
    assertEquals(
      result,
      null,
      "an aborted production download should return null",
    );
    assertEquals(
      requestedUrls.length,
      1,
      "an aborted primary fetch must not continue to the fallback URL",
    );
  } finally {
    globalThis.fetch = originalFetch;
    preparation.complete();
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
      "real install terminal cleanup timeout releases the key and late cleanup is scoped",
    fn: testRealInstallTerminalCleanupTimeoutReleasesKeyAndLateCleanupIsScoped,
  },
  {
    name:
      "missing install object and exception cleanup timeouts release the key",
    fn: testMissingInstallObjectAndExceptionCleanupTimeoutsReleaseKey,
  },
  {
    name: "install-started marker and observer use the package name",
    fn: testInstallStartedUsesPackageNameRatherThanPageName,
  },
  {
    name: "install prompt stays on the requesting browser when tabs change",
    fn: testInstallPromptUsesRequestingActorBrowserAfterTabSelectionChanges,
  },
  {
    name: "closed requesting browser fails without prompt or silent install",
    fn: testClosedRequestingBrowserFailsWithoutPromptOrSilentInstall,
  },
  {
    name: "missing requesting browser fails before preparation",
    fn: testMissingRequestingBrowserFailsBeforePreparation,
  },
  {
    name:
      "same-window concurrent installs keep the active marker and file when a peer finishes",
    fn: testConcurrentSameWindowInstallsKeepActiveMarkerAndFileWhenPeerFinishes,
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
    name: "production download fetch abort does not use the fallback URL",
    fn: testProductionDownloadCRXFetchAbortDoesNotUseFallback,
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
