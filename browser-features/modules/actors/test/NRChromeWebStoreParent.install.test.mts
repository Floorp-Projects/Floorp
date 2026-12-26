// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { NRChromeWebStoreParent } from "../NRChromeWebStoreParent.sys.mts";
import type {
  ExtensionMetadata,
  InstallResult,
  nsIFile,
} from "../../modules/chrome-web-store/types.ts";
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
      "temporary XPI paths are unique per attempt and cleanup is attempt-scoped",
    fn: testTempXPIFilesUseUniqueAttemptPathsAndCleanup,
  },
];

export async function runAllTests(): Promise<void> {
  await runTests("NRChromeWebStoreParent.install.test.mts", tests);
}
