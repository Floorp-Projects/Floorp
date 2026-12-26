// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { NRChromeWebStoreChild } from "../NRChromeWebStoreChild.sys.mts";
import type { InstallResult } from "../../modules/chrome-web-store/types.ts";
import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../../chrome/test/utils/test_harness.ts";

const EXTENSION_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const EXTENSION_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const EXTENSION_A_URL =
  `https://chromewebstore.google.com/detail/extension-a/${EXTENSION_A}`;
const EXTENSION_B_URL =
  `https://chromewebstore.google.com/detail/extension-b/${EXTENSION_B}`;

type ButtonState = "default" | "installing" | "success" | "error" | "installed";

type InstallStatusResult = { installed: boolean };

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

type ChildTestHandle = {
  buttonInjected: boolean;
  styleInjected: boolean;
  currentExtensionId: string | null;
  installInProgress: boolean;
  buttonState: ButtonState;
  lastUrl: string | null;
  mainLoopInterval: number | null;
  experimentEnabled: boolean | null;
  isInstalled: boolean;
  destroyed: boolean;
  pageVisitRevision: number;
  installAttemptRevision: number;
  createFloorpButton(): HTMLButtonElement;
  handleInstallClick(): Promise<void>;
  checkInstallationStatus(extensionId: string): Promise<void>;
  onUrlChange(): void;
  scheduleButtonReset(reset: () => void): void;
  didDestroy(): void;
};

type StoreDocumentFixture = {
  document: Document;
  body: HTMLElement;
  setUrl(url: string): void;
};

type ChildFixture = {
  child: ChildTestHandle;
  store: StoreDocumentFixture;
  resetCallbacks: Array<() => void>;
  replaceButton(): HTMLButtonElement;
  navigateTo(url: string, extensionId: string): void;
};

type StaleInstallSnapshot = {
  installing: boolean;
  disabled: boolean;
  installInProgress: boolean;
  isInstalled: boolean;
  errorNotice: boolean;
};

type SuccessfulInstallSnapshot = {
  success: boolean;
  installed: boolean;
  disabled: boolean;
  installInProgress: boolean;
  isInstalledAfterStatus: boolean;
  isInstalledAfterReset: boolean;
  errorNotice: boolean;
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

function createMutableStoreDocument(initialUrl: string): StoreDocumentFixture {
  const realDocument = document.implementation.createHTMLDocument(
    "Chrome Web Store fixture",
  );
  const location = { href: initialUrl };
  const documentProxy = {
    createElement: realDocument.createElement.bind(realDocument),
    createElementNS: realDocument.createElementNS.bind(realDocument),
    createDocumentFragment: realDocument.createDocumentFragment.bind(
      realDocument,
    ),
    createTextNode: realDocument.createTextNode.bind(realDocument),
    getElementById: realDocument.getElementById.bind(realDocument),
    querySelector: realDocument.querySelector.bind(realDocument),
    querySelectorAll: realDocument.querySelectorAll.bind(realDocument),
    get location() {
      return location as Location;
    },
    get body() {
      return realDocument.body;
    },
    get documentElement() {
      return realDocument.documentElement;
    },
  } as unknown as Document;

  return {
    document: documentProxy,
    body: realDocument.body,
    setUrl(url: string): void {
      location.href = url;
    },
  };
}

function createChildFixture(): ChildFixture {
  const store = createMutableStoreDocument(EXTENSION_A_URL);
  const resetCallbacks: Array<() => void> = [];
  const child = Object.create(
    NRChromeWebStoreChild.prototype,
  ) as unknown as ChildTestHandle;
  child.buttonInjected = true;
  child.styleInjected = false;
  child.currentExtensionId = EXTENSION_A;
  child.installInProgress = false;
  child.buttonState = "default";
  child.lastUrl = EXTENSION_A_URL;
  child.mainLoopInterval = null;
  child.experimentEnabled = true;
  child.isInstalled = false;
  child.destroyed = false;
  child.pageVisitRevision = 0;
  child.installAttemptRevision = 0;
  Object.defineProperty(child, "document", {
    value: store.document,
    configurable: true,
  });
  Object.defineProperty(child, "scheduleButtonReset", {
    value: (reset: () => void): void => {
      resetCallbacks.push(reset);
    },
    configurable: true,
  });

  return {
    child,
    store,
    resetCallbacks,
    replaceButton(): HTMLButtonElement {
      for (
        const button of Array.from(
          store.body.querySelectorAll("#floorp-add-extension-btn"),
        )
      ) {
        button.remove();
      }
      const button = child.createFloorpButton();
      store.body.appendChild(button);
      child.buttonInjected = true;
      return button;
    },
    navigateTo(url: string, extensionId: string): void {
      store.setUrl(url);
      child.onUrlChange();
      child.currentExtensionId = extensionId;
    },
  };
}

function installQueryHandler(
  firstInstall: Deferred<InstallResult>,
  secondInstall: Deferred<InstallResult>,
  count: { value: number },
): (name: string) => Promise<InstallResult> {
  return (name: string): Promise<InstallResult> => {
    if (name !== "CWS:InstallExtension") {
      return Promise.reject(new Error(`unexpected query: ${name}`));
    }
    count.value++;
    return count.value === 1 ? firstInstall.promise : secondInstall.promise;
  };
}

async function runStaleInstallScenario(
  result: InstallResult,
): Promise<StaleInstallSnapshot> {
  const fixture = createChildFixture();
  const firstInstall = deferred<InstallResult>();
  const secondInstall = deferred<InstallResult>();
  const installQueryCount = { value: 0 };
  Object.defineProperty(fixture.child, "sendQuery", {
    value: installQueryHandler(firstInstall, secondInstall, installQueryCount),
    configurable: true,
  });

  fixture.replaceButton();
  const firstInstallPromise = fixture.child.handleInstallClick();
  fixture.navigateTo(EXTENSION_B_URL, EXTENSION_B);
  fixture.replaceButton();
  fixture.navigateTo(EXTENSION_A_URL, EXTENSION_A);
  const newButton = fixture.replaceButton();

  const secondInstallPromise = fixture.child.handleInstallClick();
  assert(
    newButton.classList.contains("floorp-add-button--installing"),
    "the new A visit should enter the installing state",
  );
  assertEquals(
    fixture.child.installInProgress,
    true,
    "the new A visit should hold the install lock",
  );
  assertEquals(
    installQueryCount.value,
    2,
    "both A visits should start independent install queries",
  );

  firstInstall.resolve(result);
  await firstInstallPromise;
  assertEquals(
    fixture.resetCallbacks.length,
    1,
    "the first install should expose its controlled reset",
  );
  fixture.resetCallbacks[0]();

  const snapshot = {
    installing: newButton.classList.contains("floorp-add-button--installing"),
    disabled: newButton.disabled,
    installInProgress: fixture.child.installInProgress,
    isInstalled: fixture.child.isInstalled,
    errorNotice: fixture.store.document.getElementById("floorp-cws-error") !==
      null,
  };

  secondInstall.resolve({ success: true });
  await secondInstallPromise;
  return snapshot;
}

async function runPreInstallStatusSettledAfterSuccessScenario(
  settleStatus: (status: Deferred<InstallStatusResult>) => void,
): Promise<SuccessfulInstallSnapshot> {
  const fixture = createChildFixture();
  const status = deferred<InstallStatusResult>();
  const install = deferred<InstallResult>();
  Object.defineProperty(fixture.child, "sendQuery", {
    value: (name: string): Promise<InstallStatusResult | InstallResult> => {
      if (name === "CWS:CheckAddonInstalled") {
        return status.promise;
      }
      if (name === "CWS:InstallExtension") {
        return install.promise;
      }
      return Promise.reject(new Error(`unexpected query: ${name}`));
    },
    configurable: true,
  });

  const statusPromise = fixture.child.checkInstallationStatus(EXTENSION_A);
  const button = fixture.replaceButton();
  const installPromise = fixture.child.handleInstallClick();

  install.resolve({ success: true });
  await installPromise;
  settleStatus(status);
  await statusPromise;

  const success = button.classList.contains("floorp-add-button--success");
  const isInstalledAfterStatus = fixture.child.isInstalled;
  assertEquals(
    fixture.resetCallbacks.length,
    1,
    "the successful install should expose its controlled reset",
  );
  fixture.resetCallbacks[0]();

  return {
    success,
    installed: button.classList.contains("floorp-add-button--installed"),
    disabled: button.disabled,
    installInProgress: fixture.child.installInProgress,
    isInstalledAfterStatus,
    isInstalledAfterReset: fixture.child.isInstalled,
    errorNotice: fixture.store.document.getElementById("floorp-cws-error") !==
      null,
  };
}

async function testPreInstallFalseStatusAndFailureDoNotOverwriteSuccess(): Promise<
  void
> {
  const scenarios: Array<{
    label: string;
    settle: (status: Deferred<InstallStatusResult>) => void;
  }> = [
    {
      label: "false response",
      settle: (status) => status.resolve({ installed: false }),
    },
    {
      label: "failure",
      settle: (status) => status.reject(new Error("stale status failure")),
    },
  ];

  for (const scenario of scenarios) {
    const snapshot = await runPreInstallStatusSettledAfterSuccessScenario(
      scenario.settle,
    );
    assertEquals(
      snapshot.success,
      true,
      `${scenario.label}: the successful install state should survive the pre-install status`,
    );
    assertEquals(
      snapshot.isInstalledAfterStatus,
      true,
      `${scenario.label}: the pre-install status must not change installed state after success`,
    );
    assertEquals(
      snapshot.installed,
      true,
      `${scenario.label}: the controlled reset should keep the installed state`,
    );
    assertEquals(
      snapshot.disabled,
      true,
      `${scenario.label}: the installed button should stay disabled`,
    );
    assertEquals(
      snapshot.installInProgress,
      false,
      `${scenario.label}: the controlled reset should release the install lock`,
    );
    assertEquals(
      snapshot.isInstalledAfterReset,
      true,
      `${scenario.label}: installed state should survive the controlled reset`,
    );
    assertEquals(
      snapshot.errorNotice,
      false,
      `${scenario.label}: the pre-install status must not create an error notice`,
    );
  }
}

async function testPreInstallTrueStatusDoesNotReplaceInstallingState(): Promise<
  void
> {
  const fixture = createChildFixture();
  const status = deferred<InstallStatusResult>();
  const install = deferred<InstallResult>();
  Object.defineProperty(fixture.child, "sendQuery", {
    value: (name: string): Promise<InstallStatusResult | InstallResult> => {
      if (name === "CWS:CheckAddonInstalled") {
        return status.promise;
      }
      if (name === "CWS:InstallExtension") {
        return install.promise;
      }
      return Promise.reject(new Error(`unexpected query: ${name}`));
    },
    configurable: true,
  });

  const statusPromise = fixture.child.checkInstallationStatus(EXTENSION_A);
  const button = fixture.replaceButton();
  const installPromise = fixture.child.handleInstallClick();

  status.resolve({ installed: true });
  await statusPromise;

  assertEquals(
    button.classList.contains("floorp-add-button--installing"),
    true,
    "a pre-install true status must not replace the installing state",
  );
  assertEquals(
    button.classList.contains("floorp-add-button--installed"),
    false,
    "a pre-install true status must not show the installed state early",
  );
  assertEquals(
    fixture.child.isInstalled,
    false,
    "a pre-install true status must not change installed state during installation",
  );
  assertEquals(
    button.disabled,
    true,
    "the installing button should remain disabled",
  );

  install.resolve({ success: true });
  await installPromise;

  assertEquals(
    button.classList.contains("floorp-add-button--success"),
    true,
    "the controlled install completion should still reach the success state",
  );
  assertEquals(
    fixture.child.isInstalled,
    true,
    "the controlled install completion should still update installed state",
  );
}

async function testStaleSuccessAndFailureDoNotAffectNewAInstalling(): Promise<
  void
> {
  const scenarios: Array<{ label: string; result: InstallResult }> = [
    {
      label: "success",
      result: { success: true },
    },
    {
      label: "failure",
      result: { success: false, error: "stale first-A failure" },
    },
  ];

  for (const scenario of scenarios) {
    const snapshot = await runStaleInstallScenario(scenario.result);
    assertEquals(
      snapshot.installing,
      true,
      `${scenario.label}: stale first-A completion and reset must keep the new installing state`,
    );
    assertEquals(
      snapshot.disabled,
      true,
      `${scenario.label}: the new installing button should stay disabled`,
    );
    assertEquals(
      snapshot.installInProgress,
      true,
      `${scenario.label}: stale first-A reset must not release the new install lock`,
    );
    assertEquals(
      snapshot.isInstalled,
      false,
      `${scenario.label}: stale first-A completion must not change installed state`,
    );
    assertEquals(
      snapshot.errorNotice,
      false,
      `${scenario.label}: stale first-A completion must not create an error notice`,
    );
  }
}

async function testStaleInstallationStatusDoesNotAffectNewAVisit(): Promise<
  void
> {
  const fixture = createChildFixture();
  const firstStatus = deferred<InstallStatusResult>();
  const secondStatus = deferred<InstallStatusResult>();
  let statusQueryCount = 0;
  Object.defineProperty(fixture.child, "sendQuery", {
    value: (name: string): Promise<InstallStatusResult> => {
      if (name !== "CWS:CheckAddonInstalled") {
        return Promise.reject(new Error(`unexpected query: ${name}`));
      }
      statusQueryCount++;
      return statusQueryCount === 1
        ? firstStatus.promise
        : secondStatus.promise;
    },
    configurable: true,
  });

  const firstStatusPromise = fixture.child.checkInstallationStatus(EXTENSION_A);
  fixture.navigateTo(EXTENSION_B_URL, EXTENSION_B);
  fixture.replaceButton();
  fixture.navigateTo(EXTENSION_A_URL, EXTENSION_A);
  const newButton = fixture.replaceButton();

  firstStatus.resolve({ installed: true });
  await firstStatusPromise;

  assertEquals(
    fixture.child.isInstalled,
    false,
    "stale first-A status must not mark the new A visit as installed",
  );
  assertEquals(
    newButton.classList.contains("floorp-add-button--installed"),
    false,
    "stale first-A status must not update the new button",
  );
  assertEquals(
    newButton.disabled,
    false,
    "the new button should remain interactive after the stale status",
  );

  const secondStatusPromise = fixture.child.checkInstallationStatus(
    EXTENSION_A,
  );
  secondStatus.resolve({ installed: true });
  await secondStatusPromise;

  assertEquals(
    fixture.child.isInstalled,
    true,
    "a current-page status should still update installed state",
  );
  assertEquals(
    newButton.classList.contains("floorp-add-button--installed"),
    true,
    "a current-page status should update the current button",
  );
  assertEquals(
    newButton.disabled,
    true,
    "an installed button should remain disabled",
  );
}

async function testSamePageRerenderReceivesCurrentInstallState(): Promise<
  void
> {
  const fixture = createChildFixture();
  const install = deferred<InstallResult>();
  Object.defineProperty(fixture.child, "sendQuery", {
    value: (name: string): Promise<InstallResult> => {
      if (name !== "CWS:InstallExtension") {
        return Promise.reject(new Error(`unexpected query: ${name}`));
      }
      return install.promise;
    },
    configurable: true,
  });

  fixture.replaceButton();
  const installPromise = fixture.child.handleInstallClick();
  const replacementButton = fixture.replaceButton();
  assert(
    replacementButton.classList.contains("floorp-add-button--installing"),
    "a same-page redraw should preserve the visible installing state",
  );

  install.resolve({ success: true });
  await installPromise;
  assert(
    replacementButton.classList.contains("floorp-add-button--success"),
    "the redrawn button should receive the current install success",
  );
  assertEquals(
    fixture.child.isInstalled,
    true,
    "the same-page install should update installed state",
  );
  assertEquals(
    fixture.resetCallbacks.length,
    1,
    "the same-page install should expose its controlled reset",
  );

  fixture.resetCallbacks[0]();
  assert(
    replacementButton.classList.contains("floorp-add-button--installed"),
    "the redrawn button should receive the installed reset state",
  );
  assertEquals(
    fixture.child.installInProgress,
    false,
    "the same-page reset should release the install lock",
  );
  assertEquals(
    fixture.store.document.getElementById("floorp-cws-error"),
    null,
    "the same-page success path should not create an error notice",
  );
}

async function testSharedInstallAlreadyInstalledReplyMarksDuplicateInstalled(): Promise<
  void
> {
  const firstFixture = createChildFixture();
  const secondFixture = createChildFixture();
  const firstInstall = deferred<InstallResult>();
  const secondInstall = deferred<InstallResult>();

  for (
    const [fixture, install] of [
      [firstFixture, firstInstall],
      [secondFixture, secondInstall],
    ] as const
  ) {
    Object.defineProperty(fixture.child, "sendQuery", {
      value: (name: string): Promise<InstallResult> => {
        if (name !== "CWS:InstallExtension") {
          return Promise.reject(new Error(`unexpected query: ${name}`));
        }
        return install.promise;
      },
      configurable: true,
    });
  }

  const firstButton = firstFixture.replaceButton();
  const secondButton = secondFixture.replaceButton();
  const firstInstallPromise = firstFixture.child.handleInstallClick();
  const secondInstallPromise = secondFixture.child.handleInstallClick();

  firstInstall.resolve({ success: true });
  secondInstall.resolve({
    success: false,
    alreadyInstalled: true,
    error: "already installed by the coordinated install",
  });
  await Promise.all([firstInstallPromise, secondInstallPromise]);

  assert(
    firstButton.classList.contains("floorp-add-button--success"),
    "the initiating tab should show its own successful install",
  );
  assert(
    secondButton.classList.contains("floorp-add-button--installed"),
    "the duplicate tab should show installed rather than success or error",
  );
  assertEquals(
    secondButton.classList.contains("floorp-add-button--success"),
    false,
    "the duplicate tab must not claim a new successful install",
  );
  assertEquals(
    secondButton.classList.contains("floorp-add-button--error"),
    false,
    "the duplicate tab must not treat already-installed as an error",
  );
  assertEquals(
    secondFixture.child.isInstalled,
    true,
    "the duplicate tab should update its installed state",
  );
  assertEquals(
    secondFixture.store.document.getElementById("floorp-cws-error"),
    null,
    "the duplicate tab should not show an error notice",
  );
  assertEquals(
    firstFixture.resetCallbacks.length,
    1,
    "the initiating install should expose its controlled reset",
  );
  assertEquals(
    secondFixture.resetCallbacks.length,
    1,
    "the duplicate install should expose its controlled reset",
  );

  firstFixture.resetCallbacks[0]();
  secondFixture.resetCallbacks[0]();

  for (
    const [label, fixture, button] of [
      ["initiating", firstFixture, firstButton],
      ["duplicate", secondFixture, secondButton],
    ] as const
  ) {
    assert(
      button.classList.contains("floorp-add-button--installed"),
      `${label} tab should settle on the installed state`,
    );
    assertEquals(
      button.disabled,
      true,
      `${label} tab should keep the installed button disabled`,
    );
    assertEquals(
      fixture.child.installInProgress,
      false,
      `${label} tab should release its install lock`,
    );
  }
}

async function testDestroyedActorDoesNotStartStatusOrInstallQueries(): Promise<
  void
> {
  const fixture = createChildFixture();
  let queryCount = 0;
  Object.defineProperty(fixture.child, "sendQuery", {
    value: (name: string): Promise<InstallStatusResult | InstallResult> => {
      queryCount++;
      if (name === "CWS:CheckAddonInstalled") {
        return Promise.resolve({ installed: true });
      }
      if (name === "CWS:InstallExtension") {
        return Promise.resolve({ success: true });
      }
      return Promise.reject(new Error(`unexpected query: ${name}`));
    },
    configurable: true,
  });

  const button = fixture.replaceButton();
  fixture.child.didDestroy();
  await fixture.child.checkInstallationStatus(EXTENSION_A);
  await fixture.child.handleInstallClick();

  assertEquals(
    queryCount,
    0,
    "a destroyed actor must not start delayed status or install queries",
  );
  assertEquals(
    fixture.child.installInProgress,
    false,
    "a destroyed actor must not take the install lock",
  );
  assertEquals(
    fixture.resetCallbacks.length,
    0,
    "a destroyed actor must not schedule a button reset",
  );
  assertEquals(
    button.disabled,
    false,
    "a destroyed actor must not disable the orphaned button",
  );
  assertEquals(
    fixture.child.isInstalled,
    false,
    "a destroyed actor must not change installed state",
  );
}

async function runSamePageRedrawFailureRetryScenario(
  settleFirstInstall: (install: Deferred<InstallResult>) => void,
): Promise<void> {
  const fixture = createChildFixture();
  const firstInstall = deferred<InstallResult>();
  const secondInstall = deferred<InstallResult>();
  const installQueryCount = { value: 0 };
  Object.defineProperty(fixture.child, "sendQuery", {
    value: installQueryHandler(firstInstall, secondInstall, installQueryCount),
    configurable: true,
  });

  fixture.replaceButton();
  const firstInstallPromise = fixture.child.handleInstallClick();
  const replacementButton = fixture.replaceButton();
  assert(
    replacementButton.classList.contains("floorp-add-button--installing"),
    "a same-page redraw should preserve the visible installing state",
  );

  settleFirstInstall(firstInstall);
  await firstInstallPromise;

  assert(
    replacementButton.classList.contains("floorp-add-button--error"),
    "the redrawn button should receive the install failure state",
  );
  assertEquals(
    fixture.store.document.getElementById("floorp-cws-error") !== null,
    true,
    "the failure should create an error notice",
  );
  assertEquals(
    fixture.resetCallbacks.length,
    1,
    "the failure should expose its controlled reset",
  );

  fixture.resetCallbacks[0]();
  assertEquals(
    replacementButton.disabled,
    false,
    "the reset failure button should be interactive again",
  );
  assertEquals(
    fixture.child.installInProgress,
    false,
    "the failure reset should release the install lock",
  );

  const retryPromise = fixture.child.handleInstallClick();
  assert(
    replacementButton.classList.contains("floorp-add-button--installing"),
    "the same redrawn button should be retryable after failure",
  );
  assertEquals(
    installQueryCount.value,
    2,
    "the retry should send a new install query",
  );

  secondInstall.resolve({ success: true });
  await retryPromise;
  assert(
    replacementButton.classList.contains("floorp-add-button--success"),
    "the retried install should be able to succeed",
  );
}

async function testSamePageRedrawFailureResponseIsRetryable(): Promise<void> {
  await runSamePageRedrawFailureRetryScenario((install) => {
    install.resolve({ success: false, error: "controlled failure" });
  });
}

async function testSamePageRedrawRejectedInstallIsRetryable(): Promise<void> {
  await runSamePageRedrawFailureRetryScenario((install) => {
    install.reject(new Error("controlled reject"));
  });
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "pre-install false status and failure do not overwrite success",
      fn: testPreInstallFalseStatusAndFailureDoNotOverwriteSuccess,
    },
    {
      name: "pre-install true status does not replace installing state",
      fn: testPreInstallTrueStatusDoesNotReplaceInstallingState,
    },
    {
      name: "stale A success failure and reset do not affect a new A install",
      fn: testStaleSuccessAndFailureDoNotAffectNewAInstalling,
    },
    {
      name: "stale A installation status does not affect a new A visit",
      fn: testStaleInstallationStatusDoesNotAffectNewAVisit,
    },
    {
      name: "same-page redraw receives current install state and reset",
      fn: testSamePageRerenderReceivesCurrentInstallState,
    },
    {
      name:
        "shared install already-installed reply marks the duplicate installed",
      fn: testSharedInstallAlreadyInstalledReplyMarksDuplicateInstalled,
    },
    {
      name: "destroyed actor does not start status or install queries",
      fn: testDestroyedActorDoesNotStartStatusOrInstallQueries,
    },
    {
      name: "same-page redraw failure response is retryable",
      fn: testSamePageRedrawFailureResponseIsRetryable,
    },
    {
      name: "same-page redraw rejected install is retryable",
      fn: testSamePageRedrawRejectedInstallIsRetryable,
    },
  ];
  await runTests("NRChromeWebStoreChild.lifecycle.test.mts", tests);
}
