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
  attemptButtonInjection(): boolean;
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
  setExtensionId(extensionId: string): void;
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

function detailDataParameter(extensionId: string): string {
  return `%.@."${extensionId}",null,null,null,null,true]`;
}

function createMutableStoreDocument(
  initialUrl: string,
  realDocument = document.implementation.createHTMLDocument(
    "Chrome Web Store fixture",
  ),
): StoreDocumentFixture {
  const detailRoot = realDocument.createElement("c-wiz");
  detailRoot.setAttribute("data-p", detailDataParameter(EXTENSION_A));
  realDocument.body.appendChild(detailRoot);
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
    setExtensionId(extensionId: string): void {
      detailRoot.setAttribute("data-p", detailDataParameter(extensionId));
    },
  };
}

type ExtensionHeaderFixture = {
  main: HTMLElement;
  header: HTMLElement;
  h1: HTMLHeadingElement;
  storeAction: HTMLButtonElement;
};

function createExtensionHeader(
  store: StoreDocumentFixture,
  name: string,
): ExtensionHeaderFixture {
  const doc = store.body.ownerDocument;
  const detailRoot = store.body.querySelector("c-wiz[data-p]") as
    | HTMLElement
    | null;
  const container = detailRoot ?? store.body;
  let main = container.querySelector("main") as HTMLElement | null;
  if (!main) {
    main = doc.createElement("main");
    container.appendChild(main);
  }

  const header = doc.createElement("section");
  const h1 = doc.createElement("h1");
  h1.textContent = name;
  const storeAction = doc.createElement("button");
  storeAction.dataset.storeAction = "true";
  storeAction.textContent = "Add to Chrome";
  header.append(h1, storeAction);
  main.appendChild(header);
  return { main, header, h1, storeAction };
}

function floorpControls(store: StoreDocumentFixture): HTMLButtonElement[] {
  return Array.from(
    store.body.querySelectorAll("#floorp-add-extension-btn"),
  ) as HTMLButtonElement[];
}

function assertSingleFloorpControl(
  store: StoreDocumentFixture,
  extensionId: string,
  label: string,
  expectedHeader?: Element,
): HTMLButtonElement {
  const controls = floorpControls(store);
  assertEquals(
    controls.length,
    1,
    `${label}: exactly one Floorp control should be present`,
  );
  assertEquals(
    controls[0].getAttribute("data-floorp-cws-extension-id"),
    extensionId,
    `${label}: the visible control should belong to the current extension`,
  );
  assertEquals(
    controls[0].isConnected,
    true,
    `${label}: the visible control should be connected to the store document`,
  );
  if (expectedHeader) {
    assert(
      controls[0].parentElement === expectedHeader,
      `${label}: the visible control should be a direct child of the current extension header`,
    );
  }
  return controls[0];
}

function assertStoreActionPreserved(
  header: ExtensionHeaderFixture,
  label: string,
): void {
  assertEquals(
    header.storeAction.isConnected,
    true,
    `${label}: the native store action should remain connected`,
  );
  assertEquals(
    header.header.contains(header.storeAction),
    true,
    `${label}: the native store action should remain in the extension header`,
  );
  assertEquals(
    header.storeAction.disabled,
    false,
    `${label}: the native store action should remain enabled`,
  );
}

function createChildFixture(realDocument?: Document): ChildFixture {
  const store = createMutableStoreDocument(EXTENSION_A_URL, realDocument);
  createExtensionHeader(store, "Extension A");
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
  Object.defineProperty(child, "isElementVisible", {
    value: (): boolean => true,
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

function navigateWithoutInjecting(
  fixture: ChildFixture,
  url: string,
): void {
  fixture.store.setUrl(url);
  fixture.child.onUrlChange();
}

function assertNoFloorpControl(
  fixture: ChildFixture,
  label: string,
): void {
  assertEquals(
    floorpControls(fixture.store).length,
    0,
    `${label}: no Floorp control should be attached to a stale header`,
  );
}

type VisibleHeaderParts = {
  header: HTMLElement;
  h1: HTMLHeadingElement;
};

function singleHeaderParts(store: StoreDocumentFixture): VisibleHeaderParts {
  const header = store.body.querySelector("main section") as HTMLElement | null;
  const h1 = store.body.querySelector("main h1") as HTMLHeadingElement | null;
  assert(header !== null, "the fixture should have one header section");
  assert(h1 !== null, "the fixture should have one header h1");
  return { header, h1 };
}

type RenderedDocumentFixture = {
  document: Document;
  contentWindow: Window;
  remove(): void;
};

async function createRenderedDocumentFixture(): Promise<
  RenderedDocumentFixture
> {
  const frame = document.createXULElement("browser") as XULBrowserElement;
  frame.setAttribute("src", "about:blank");
  frame.style.width = "320px";
  frame.style.height = "200px";
  frame.style.position = "fixed";
  frame.style.left = "-10000px";
  frame.style.top = "0";
  (document.body ?? document.documentElement).appendChild(frame);

  for (let attempt = 0; attempt < 200; attempt++) {
    const renderedDocument = frame.contentDocument;
    const contentWindow = frame.contentWindow;
    if (renderedDocument?.body && contentWindow) {
      return {
        document: renderedDocument,
        contentWindow,
        remove(): void {
          frame.remove();
        },
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  frame.remove();
  throw new Error("rendered isolated document did not become available");
}

function useRealElementVisibility(
  fixture: ChildFixture,
  contentWindow: Window,
): void {
  delete (fixture.child as unknown as { isElementVisible?: unknown })
    .isElementVisible;
  Object.defineProperty(fixture.child, "contentWindow", {
    configurable: true,
    value: contentWindow,
  });
}

function testProductionInjectionNavigationLifecycle(): void {
  const fixture = createChildFixture();
  Object.defineProperty(fixture.child, "sendQuery", {
    value: (name: string): Promise<InstallStatusResult> => {
      if (name !== "CWS:CheckAddonInstalled") {
        return Promise.reject(new Error(`unexpected query: ${name}`));
      }
      return Promise.resolve({ installed: false });
    },
    configurable: true,
  });

  const initialMain = fixture.store.body.querySelector("main");
  initialMain?.remove();
  fixture.child.currentExtensionId = null;
  fixture.child.buttonInjected = false;

  assertEquals(
    fixture.child.attemptButtonInjection(),
    false,
    "delayed initial rendering should not use a fallback target",
  );
  assertNoFloorpControl(fixture, "before the initial header renders");

  const extensionA = createExtensionHeader(fixture.store, "Extension A");
  assertEquals(
    fixture.child.attemptButtonInjection(),
    true,
    "the production injector should place the initial A control",
  );
  assertSingleFloorpControl(
    fixture.store,
    EXTENSION_A,
    "initial A render",
    extensionA.header,
  );
  assertStoreActionPreserved(extensionA, "initial A render");

  navigateWithoutInjecting(fixture, EXTENSION_B_URL);
  assertEquals(
    fixture.child.attemptButtonInjection(),
    false,
    "a B URL must not place a B control in the unchanged A header",
  );
  assertNoFloorpControl(fixture, "A header stale after navigating to B");
  assertStoreActionPreserved(
    extensionA,
    "A header stale after navigating to B",
  );

  navigateWithoutInjecting(fixture, EXTENSION_A_URL);
  assertEquals(
    fixture.child.attemptButtonInjection(),
    true,
    "returning to A before B renders may reuse the still-current A header",
  );
  assertSingleFloorpControl(
    fixture.store,
    EXTENSION_A,
    "quick return to unchanged A",
    extensionA.header,
  );
  assertStoreActionPreserved(extensionA, "quick return to unchanged A");

  navigateWithoutInjecting(fixture, EXTENSION_B_URL);
  assertEquals(
    fixture.child.attemptButtonInjection(),
    false,
    "navigating forward to B must suppress the unchanged A header again",
  );
  assertNoFloorpControl(fixture, "A header stale after forward B navigation");
  assertStoreActionPreserved(
    extensionA,
    "A header stale after forward B navigation",
  );

  extensionA.header.remove();
  const extensionB = createExtensionHeader(fixture.store, "Extension B");
  fixture.store.setExtensionId(EXTENSION_B);
  assertEquals(
    fixture.child.attemptButtonInjection(),
    true,
    "replacing the header should unblock the B control",
  );
  assertSingleFloorpControl(
    fixture.store,
    EXTENSION_B,
    "B header replacement",
    extensionB.header,
  );
  assertStoreActionPreserved(extensionB, "B header replacement");

  navigateWithoutInjecting(fixture, EXTENSION_A_URL);
  assertEquals(
    fixture.child.attemptButtonInjection(),
    false,
    "returning to A must not reuse the stale B header",
  );
  assertNoFloorpControl(fixture, "B header stale after returning to A");
  assertStoreActionPreserved(extensionB, "B header stale after returning to A");

  extensionB.h1.textContent = "Extension A";
  assertEquals(
    fixture.child.attemptButtonInjection(),
    false,
    "heading text alone must not prove that the reused header belongs to A",
  );
  assertNoFloorpControl(fixture, "A text without the A detail signal");

  fixture.store.setExtensionId(EXTENSION_A);
  assertEquals(
    fixture.child.attemptButtonInjection(),
    true,
    "the A detail signal should unblock the reused A control",
  );
  assertSingleFloorpControl(
    fixture.store,
    EXTENSION_A,
    "A same-h1 update",
    extensionB.header,
  );
  assertStoreActionPreserved(extensionB, "A same-h1 update");

  navigateWithoutInjecting(fixture, EXTENSION_B_URL);
  assertEquals(
    fixture.child.attemptButtonInjection(),
    false,
    "navigating forward to B must suppress the unchanged A header again",
  );
  assertNoFloorpControl(fixture, "A header stale after returning to B");
  assertStoreActionPreserved(extensionB, "A header stale after returning to B");

  extensionB.header.remove();
  const replacementB = createExtensionHeader(fixture.store, "Extension B");
  fixture.store.setExtensionId(EXTENSION_B);
  assertEquals(
    fixture.child.attemptButtonInjection(),
    true,
    "a later header replacement should render exactly one current B control",
  );
  assertSingleFloorpControl(
    fixture.store,
    EXTENSION_B,
    "second B replacement",
    replacementB.header,
  );
  assertStoreActionPreserved(replacementB, "second B replacement");

  fixture.child.attemptButtonInjection();
  assertSingleFloorpControl(
    fixture.store,
    EXTENSION_B,
    "repeated production reconciliation",
    replacementB.header,
  );
  assertStoreActionPreserved(
    replacementB,
    "repeated production reconciliation",
  );
}

function testProductionInjectionRecreatesControlAfterSamePageRedraw(): void {
  const fixture = createChildFixture();
  Object.defineProperty(fixture.child, "sendQuery", {
    value: (name: string): Promise<InstallStatusResult> => {
      if (name !== "CWS:CheckAddonInstalled") {
        return Promise.reject(new Error(`unexpected query: ${name}`));
      }
      return Promise.resolve({ installed: false });
    },
    configurable: true,
  });
  fixture.child.currentExtensionId = null;
  fixture.child.buttonInjected = false;
  const samePageHeader = singleHeaderParts(fixture.store);

  assertEquals(
    fixture.child.attemptButtonInjection(),
    true,
    "the initial same-page render should inject the A control",
  );
  const initial = assertSingleFloorpControl(
    fixture.store,
    EXTENSION_A,
    "initial same-page render",
    samePageHeader.header,
  );
  initial.remove();

  assertEquals(
    fixture.child.attemptButtonInjection(),
    true,
    "a same-page redraw should recreate a missing control",
  );
  const recreated = assertSingleFloorpControl(
    fixture.store,
    EXTENSION_A,
    "same-page redraw",
    samePageHeader.header,
  );
  assert(
    recreated !== initial,
    "the redraw pass should create a replacement rather than resurrecting the removed node",
  );
}

async function testClickAfterUrlChangesBeforeDomDoesNotInstall(): Promise<
  void
> {
  const fixture = createChildFixture();
  let installQueryCount = 0;
  Object.defineProperty(fixture.child, "sendQuery", {
    value: (name: string): Promise<InstallResult> => {
      if (name !== "CWS:InstallExtension") {
        return Promise.reject(new Error(`unexpected query: ${name}`));
      }
      installQueryCount++;
      return Promise.resolve({ success: true });
    },
    configurable: true,
  });

  fixture.replaceButton();
  fixture.store.setUrl(EXTENSION_B_URL);
  await fixture.child.handleInstallClick();

  assertEquals(
    installQueryCount,
    0,
    "a click after the URL advances but before the DOM catches up must not install",
  );
  assertEquals(
    fixture.child.installInProgress,
    false,
    "the blocked click must not take the install lock",
  );
  assertEquals(
    fixture.resetCallbacks.length,
    0,
    "the blocked click must not schedule a state reset",
  );
}

async function testQuickReturnToARejectsRenderedBHeader(): Promise<void> {
  const fixture = createChildFixture();
  const install = deferred<InstallResult>();
  let installQueryCount = 0;
  Object.defineProperty(fixture.child, "sendQuery", {
    value: (name: string): Promise<InstallResult> => {
      if (name !== "CWS:InstallExtension") {
        return Promise.reject(new Error(`unexpected query: ${name}`));
      }
      installQueryCount++;
      return install.promise;
    },
    configurable: true,
  });

  const renderedHeader = singleHeaderParts(fixture.store);
  assertEquals(
    fixture.child.attemptButtonInjection(),
    true,
    "the initial A render should receive a control",
  );
  assertSingleFloorpControl(
    fixture.store,
    EXTENSION_A,
    "initial quick-return A render",
    renderedHeader.header,
  );

  fixture.navigateTo(EXTENSION_B_URL, EXTENSION_B);
  renderedHeader.h1.textContent = "Extension B";
  fixture.store.setExtensionId(EXTENSION_B);
  fixture.navigateTo(EXTENSION_A_URL, EXTENSION_A);

  assertEquals(
    fixture.child.attemptButtonInjection(),
    false,
    "a quick return to A must not attach an A control while the B header remains",
  );
  assertNoFloorpControl(fixture, "B header after quick return to A");

  const staleControl = fixture.child.createFloorpButton();
  renderedHeader.header.appendChild(staleControl);
  staleControl.click();
  assertEquals(
    installQueryCount,
    0,
    "clicking a stale control under the B header must not start an A install query",
  );
  assertEquals(
    fixture.child.installInProgress,
    false,
    "clicking a stale control under the B header must not take the install lock",
  );
  staleControl.remove();

  renderedHeader.h1.textContent = "Extension A";
  assertEquals(
    fixture.child.attemptButtonInjection(),
    false,
    "the A heading text alone must not unblock the quick return",
  );
  fixture.store.setExtensionId(EXTENSION_A);
  assertEquals(
    fixture.child.attemptButtonInjection(),
    true,
    "the A detail signal should unblock exactly one control after A redraws",
  );
  const readyControl = assertSingleFloorpControl(
    fixture.store,
    EXTENSION_A,
    "A redraw after quick return",
    renderedHeader.header,
  );
  assertEquals(
    readyControl.disabled,
    false,
    "the redrawn A control should be usable",
  );

  readyControl.click();
  assertEquals(
    installQueryCount,
    1,
    "clicking the redrawn A control should start exactly one install query",
  );
  assertEquals(
    fixture.child.installInProgress,
    true,
    "clicking the redrawn A control should take the install lock",
  );
  install.resolve({ success: true });
  await Promise.resolve();
}

function testSameTitleReusedHeaderRecoversWithCurrentDetailSignal(): void {
  const fixture = createChildFixture();
  const reusedHeader = singleHeaderParts(fixture.store);
  reusedHeader.h1.textContent = "Shared extension name";

  assertEquals(
    fixture.child.attemptButtonInjection(),
    true,
    "the initial same-title A render should receive a control",
  );
  assertSingleFloorpControl(
    fixture.store,
    EXTENSION_A,
    "initial same-title A render",
    reusedHeader.header,
  );

  fixture.navigateTo(EXTENSION_B_URL, EXTENSION_B);
  assertEquals(
    fixture.child.attemptButtonInjection(),
    false,
    "the reused same-title header must stay stale while its detail signal is A",
  );
  assertNoFloorpControl(fixture, "same-title reused header before B is ready");

  fixture.store.setExtensionId(EXTENSION_B);
  assertEquals(
    fixture.child.attemptButtonInjection(),
    true,
    "the current B detail signal should recover the reused same-title header",
  );
  const control = assertSingleFloorpControl(
    fixture.store,
    EXTENSION_B,
    "same-title reused B header",
    reusedHeader.header,
  );
  assertEquals(
    control.disabled,
    false,
    "the recovered same-title B control should be usable",
  );
}

function testProductionInjectionRejectsMissingDetailSignal(): void {
  const fixture = createChildFixture();
  fixture.store.body.querySelector("c-wiz")?.removeAttribute("data-p");

  assertEquals(
    fixture.child.attemptButtonInjection(),
    false,
    "a header without a current detail extension signal must stay unused",
  );
  assertNoFloorpControl(fixture, "missing detail extension signal");
}

async function testProductionInjectionUsesRealVisibilityForHiddenHeader(): Promise<
  void
> {
  const rendered = await createRenderedDocumentFixture();
  try {
    const fixture = createChildFixture(rendered.document);
    const extensionA = singleHeaderParts(fixture.store);
    useRealElementVisibility(fixture, rendered.contentWindow);

    const realIsElementVisible = (
      fixture.child as unknown as {
        isElementVisible(element: Element): boolean;
      }
    ).isElementVisible.bind(fixture.child);
    const computedDisplay = () => {
      const style = rendered.contentWindow.getComputedStyle(extensionA.header);
      assert(style !== null, "the rendered window should compute header style");
      return style.display;
    };
    assertEquals(
      computedDisplay(),
      "block",
      "the attached fixture header should start with rendered block display",
    );
    assertEquals(
      realIsElementVisible(extensionA.header),
      true,
      "the real visibility check should accept the visible fixture header",
    );
    assertEquals(
      fixture.child.attemptButtonInjection(),
      true,
      "the real visibility check should allow a visible header",
    );
    assertSingleFloorpControl(
      fixture.store,
      EXTENSION_A,
      "visible real-visibility header",
      extensionA.header,
    );

    extensionA.header.style.setProperty("display", "none");
    assertEquals(
      computedDisplay(),
      "none",
      "the rendered document should compute the fixture header as display none",
    );
    assertEquals(
      realIsElementVisible(extensionA.header),
      false,
      "the real visibility check should reject a display-none header",
    );
    assertEquals(
      fixture.child.attemptButtonInjection(),
      false,
      "a display-none header must not receive or retain a control",
    );
    assertNoFloorpControl(fixture, "display-none real-visibility header");

    extensionA.header.style.removeProperty("display");
    assertEquals(
      computedDisplay(),
      "block",
      "the rendered document should restore the fixture header display",
    );
    assertEquals(
      fixture.child.attemptButtonInjection(),
      true,
      "a header that becomes visible again should recover one control",
    );
    assertSingleFloorpControl(
      fixture.store,
      EXTENSION_A,
      "real-visibility header recovery",
      extensionA.header,
    );
  } finally {
    rendered.remove();
  }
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
      name:
        "production injection handles delayed headers replacements and A/B returns",
      fn: testProductionInjectionNavigationLifecycle,
    },
    {
      name: "production injection recreates a control after same-page redraw",
      fn: testProductionInjectionRecreatesControlAfterSamePageRedraw,
    },
    {
      name: "click after the URL changes before the DOM does not install",
      fn: testClickAfterUrlChangesBeforeDomDoesNotInstall,
    },
    {
      name: "quick return to A rejects a rendered B header and stale clicks",
      fn: testQuickReturnToARejectsRenderedBHeader,
    },
    {
      name: "same-title reused header recovers with the current detail signal",
      fn: testSameTitleReusedHeaderRecoversWithCurrentDetailSignal,
    },
    {
      name: "production injection rejects a missing detail extension signal",
      fn: testProductionInjectionRejectsMissingDetailSignal,
    },
    {
      name: "production injection uses real visibility for a hidden header",
      fn: testProductionInjectionUsesRealVisibilityForHiddenHeader,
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
