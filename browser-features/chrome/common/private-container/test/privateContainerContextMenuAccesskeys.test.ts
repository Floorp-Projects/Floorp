// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../../test/utils/test_harness.ts";

const CONTENT_MENU_ID = "contentAreaContextMenu";
const PRIVATE_ITEM_ID = "open_in_private_container";
const EXTERNAL_MENU_ID = "context_openLinkInExternalBrowser";
const PLAIN_URL = "https://example.com/plain";
const IMAGE_URL = "https://example.com/image";
const SELECTED_URL = "https://example.com/selected";

type BrowserTestUtilsAccesskeys = {
  removeTab(tab: unknown): void;
  switchTab(tabbrowser: unknown, tab: unknown): Promise<unknown>;
};

type EvaluateResult = {
  success: boolean;
  result?: unknown;
  error?: string;
  errorType?: string;
  resultType?: string;
};

type ContentBrowser = {
  currentURI?: { spec?: string };
  focus?(): void;
  browsingContext?: {
    currentWindowGlobal?: {
      getActor?(name: string): {
        sendQuery(
          name: string,
          data: { script: string },
        ): Promise<EvaluateResult>;
      };
    };
  };
};

type GeckoMenuContext = {
  onPlainTextLink?: boolean;
  linkURL?: string;
};

type MouseWindow = {
  synthesizeMouseEvent(
    type: string,
    x: number,
    y: number,
    event: {
      button: number;
      buttons: number;
      clickCount: number;
    },
    options?: { toWindow: boolean; isAsyncEnabled: boolean },
  ): void;
};

function browserTestUtils(): BrowserTestUtilsAccesskeys {
  return (globalThis as { BrowserTestUtils?: BrowserTestUtilsAccesskeys })
    .BrowserTestUtils!;
}

function geckoMenuContext(): GeckoMenuContext | undefined {
  return globalThis.gContextMenu as GeckoMenuContext | undefined;
}

function mouseWindow(): MouseWindow {
  return window as unknown as MouseWindow;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(
  condition: () => boolean,
  message: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await sleep(25);
  }
  throw new Error(message);
}

async function waitForAsyncCondition(
  condition: () => Promise<boolean>,
  message: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await sleep(25);
  }
  throw new Error(message);
}

function contextMenuPopup(): XULPopupElement {
  const popup = document.getElementById(CONTENT_MENU_ID) as
    | XULPopupElement
    | null;
  assert(popup, "content area context menu exists");
  return popup;
}

function closeContextMenu(popup: XULPopupElement): void {
  if (popup.state !== "closed") {
    popup.hidePopup();
  }
}

function nativeMouse(
  type: string,
  x: number,
  y: number,
  button: 2,
  buttons: number,
  clickCount = 1,
): void {
  mouseWindow().synthesizeMouseEvent(type, x, y, {
    button,
    buttons,
    clickCount,
  }, { toWindow: false, isAsyncEnabled: false });
}

async function contentTargetPointInChrome(
  browser: ContentBrowser,
  targetSelector: string,
  xOffset: number,
  yOffset: number,
): Promise<{ x: number; y: number }> {
  const result = await evaluateInContent(
    browser,
    `const target = document.querySelector(${JSON.stringify(targetSelector)});
if (!target) throw new Error("context-menu hit target is missing");
const rect = target.getBoundingClientRect();
if (!(rect.width > 0) || !(rect.height > 0)) {
  throw new Error("context-menu hit target is not laid out");
}
return { x: rect.left + ${xOffset}, y: rect.top + ${yOffset} };`,
  );
  assert(
    result.success,
    `content hit target should resolve before trusted input: ${
      result.error ?? "no error"
    }`,
  );
  const contentPoint = result.result as { x?: unknown; y?: unknown };
  assert(
    typeof contentPoint.x === "number" && Number.isFinite(contentPoint.x) &&
      typeof contentPoint.y === "number" && Number.isFinite(contentPoint.y),
    "content hit target should resolve to finite coordinates",
  );
  const browserRect = (browser as unknown as Element).getBoundingClientRect();
  assert(
    browserRect.width > 0 && browserRect.height > 0,
    "fixture browser should be laid out before trusted input",
  );
  return {
    x: browserRect.left + contentPoint.x,
    y: browserRect.top + contentPoint.y,
  };
}

async function openRealContextMenuOn(
  targetSelector: string,
  xOffset: number,
  yOffset: number,
  browser: ContentBrowser,
  expectedLinkURL: string | undefined,
  contextName: string,
): Promise<void> {
  const popup = contextMenuPopup();
  closeContextMenu(popup);
  await waitForCondition(
    () => popup.state === "closed",
    "context menu should close before the next real opening",
  );

  // Resolve the intended element in the live content document immediately
  // before dispatch, then translate that layout point into chrome coordinates
  // for Gecko's trusted widget input path.
  const point = await contentTargetPointInChrome(
    browser,
    targetSelector,
    xOffset,
    yOffset,
  );
  nativeMouse("contextmenu", point.x, point.y, 2, 0, 1);
  await waitForCondition(
    () => popup.state === "open",
    "real right-click should open the content area context menu",
  );
  // Floorp mirrors some native rows in popupshowing listeners and applies one
  // final separator/visibility pass in a microtask before paint.
  await sleep(0);
  if (expectedLinkURL !== undefined) {
    assertEquals(
      geckoMenuContext()?.linkURL,
      expectedLinkURL,
      `${contextName}: Gecko hit test should use the expected link target`,
    );
  }
}

function isVisibleMenuElement(element: Element): boolean {
  const style = element.ownerDocument.defaultView?.getComputedStyle(element);
  return element.getAttribute("hidden") !== "true" &&
    element.getAttribute("collapsed") !== "true" &&
    style?.display !== "none" &&
    style?.visibility !== "hidden" &&
    style?.visibility !== "collapse";
}

function assertVisibleConflictFreeAccessKey(
  item: Element,
  expectedKey: string,
  contextName: string,
): void {
  const popup = contextMenuPopup();
  const key = item.getAttribute("accesskey");
  // macOS exposes extra top-level navigation commands with their own
  // localized mnemonics. Check the first available choice against the live
  // menu, while keeping the exact non-Mac fixture expectations.
  if (Services.appinfo.OS === "Darwin") {
    const occupied = new Set(
      Array.from(popup.children)
        .filter((row) =>
          row !== item && ["menuitem", "menu"].includes(row.localName) &&
          isVisibleMenuElement(row)
        )
        .map((row) => row.getAttribute("accesskey")?.toLowerCase()),
    );
    const choices = item.id === EXTERNAL_MENU_ID ? "ExBrz" : "vCatq";
    const available = Array.from(
      choices + "abcdefghijklmnopqrstuvwxyz0123456789",
    )
      .find((candidate) => !occupied.has(candidate.toLowerCase()));
    assert(available, "fixture has an available access key");
    expectedKey = available;
  }
  assertEquals(key, expectedKey, `${contextName}: ${item.id} access key`);
  assert(key, `${contextName}: ${item.id} has an access key`);
  assert(
    isVisibleMenuElement(item),
    `${contextName}: ${item.id} should be visible`,
  );

  for (const sibling of popup.children) {
    if (
      sibling === item ||
      (sibling.localName !== "menuitem" && sibling.localName !== "menu") ||
      !isVisibleMenuElement(sibling)
    ) {
      continue;
    }
    const siblingKey = sibling.getAttribute("accesskey");
    assert(
      !siblingKey || siblingKey.toLowerCase() !== key.toLowerCase(),
      `${contextName}: ${item.id} access key ${key} conflicts with ${
        sibling.id || sibling.localName
      }`,
    );
  }
}

function assertContextKeys(
  externalExpected: string,
  privateExpected: string,
  contextName: string,
): void {
  const external = document.getElementById(EXTERNAL_MENU_ID);
  const privateItem = document.getElementById(PRIVATE_ITEM_ID);
  assert(external, "external-browser link menu exists");
  assert(privateItem, "private-container link menuitem exists");
  assertVisibleConflictFreeAccessKey(external, externalExpected, contextName);
  assertVisibleConflictFreeAccessKey(privateItem, privateExpected, contextName);
}

function fixtureHtml(): string {
  return `
<a data-test-plain-link href="${PLAIN_URL}" style="position:absolute;left:10px;top:10px;width:180px;height:30px;display:block">plain link</a>
<a data-test-image-link href="${IMAGE_URL}" style="position:absolute;left:10px;top:60px;width:130px;height:60px;display:block"><img alt="" width="100" height="50" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"></a>
<span data-test-selected-url style="position:absolute;left:10px;top:145px;user-select:text">${SELECTED_URL}</span>
<span data-test-plain-text style="position:absolute;left:10px;top:190px;user-select:text">plain text without a link</span>`;
}

function browserForTab(tab: unknown): ContentBrowser {
  const browser = (tab as { linkedBrowser?: unknown }).linkedBrowser as
    | ContentBrowser
    | undefined;
  assert(browser, "fixture tab has a linked browser");
  return browser;
}

function createFixtureTab(): unknown {
  // about:blank is matched by the existing content actor, unlike a data: URL.
  // addTab returns the handle synchronously; the caller enters try/finally
  // before the first await, so even a load/assertion timeout cannot leak it.
  return gBrowser.addTab("about:blank", {
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    skipAnimation: true,
    inBackground: true,
  });
}

async function switchToFixtureTab(tab: unknown): Promise<void> {
  // BrowserTestUtils arms TabSwitched before it selects the tab. Window-wide
  // input must not be dispatched until that presentation transition finishes.
  await browserTestUtils().switchTab(gBrowser, tab);
}

async function evaluateInContent(
  browser: ContentBrowser,
  script: string,
): Promise<EvaluateResult> {
  try {
    const actor = browser.browsingContext?.currentWindowGlobal?.getActor?.(
      "NRWebScraper",
    );
    if (!actor) return { success: false, error: "NRWebScraper actor missing" };
    return await Promise.race([
      actor.sendQuery("WebScraper:Evaluate", { script }),
      sleep(1_000).then((): EvaluateResult => ({
        success: false,
        error: "WebScraper:Evaluate timed out",
      })),
    ]);
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function initializeFixtureTab(tab: unknown): Promise<ContentBrowser> {
  const browser = browserForTab(tab);
  await waitForCondition(
    () => browser.currentURI?.spec === "about:blank",
    "fixture tab should remain on about:blank before initialization",
  );
  await waitForAsyncCondition(
    async () => {
      const result = await evaluateInContent(
        browser,
        "return document.readyState;",
      );
      return result.success && result.result === "complete";
    },
    "fixture content actor should report a completely loaded about:blank document",
  );

  const result = await evaluateInContent(
    browser,
    `document.body.style.margin = "0";
document.body.style.overflow = "hidden";
document.body.style.font = "16px sans-serif";
document.body.innerHTML = ${JSON.stringify(fixtureHtml())};
return {
  plain: Boolean(document.querySelector("[data-test-plain-link]")),
  image: Boolean(document.querySelector("[data-test-image-link]")),
  selected: document.querySelector("[data-test-selected-url]")?.textContent,
};`,
  );
  assert(
    result.success,
    `fixture HTML injection should succeed: ${result.error ?? "no error"}`,
  );
  const fixtureState = result.result as {
    plain?: boolean;
    image?: boolean;
    selected?: string;
  };
  assert(fixtureState.plain, "fixture contains the plain link");
  assert(fixtureState.image, "fixture contains the image link");
  assertEquals(
    fixtureState.selected,
    SELECTED_URL,
    "fixture contains the selectable URL",
  );
  await waitForAsyncCondition(async () => {
    const imageState = await evaluateInContent(
      browser,
      `const image = document.querySelector("img");
return image?.complete === true && image.naturalWidth > 0;`,
    );
    return imageState.success && imageState.result === true;
  }, "fixture image should finish loading before image-link hit testing");
  // Gecko reads document-level selections through the focused content window.
  // Focus the browser element explicitly instead of relying on tab-open focus.
  browser.focus?.();
  await waitForFixtureHitTesting(browser);
  return browser;
}

async function fixtureHitTestPasses(browser: ContentBrowser): Promise<boolean> {
  const result = await evaluateInContent(
    browser,
    `const plain = document.querySelector("[data-test-plain-link]");
const imageLink = document.querySelector("[data-test-image-link]");
const selected = document.querySelector("[data-test-selected-url]");
if (!plain || !imageLink || !selected) return false;
const inside = (element, x, y) => {
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 &&
    x >= rect.left && x <= rect.right &&
    y >= rect.top && y <= rect.bottom;
};
const plainHit = document.elementFromPoint(20, 20);
const imageHit = document.elementFromPoint(20, 75);
const selectedHit = document.elementFromPoint(30, 153);
return inside(plain, 20, 20) && plainHit === plain &&
  inside(imageLink, 20, 75) &&
  (imageHit === imageLink || imageLink.contains(imageHit)) &&
  inside(selected, 30, 153) && selectedHit === selected;`,
  );
  return result.success && result.result === true;
}

async function waitForContentFrames(browser: ContentBrowser): Promise<void> {
  const result = await evaluateInContent(
    browser,
    `await new Promise((resolve) => {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => resolve(undefined));
  });
});
return true;`,
  );
  assert(
    result.success && result.result === true,
    `fixture content should paint frames before trusted input: ${
      result.error ?? "no error"
    }`,
  );
}

async function waitForFixtureHitTesting(
  browser: ContentBrowser,
): Promise<void> {
  await waitForAsyncCondition(
    () => fixtureHitTestPasses(browser),
    "fixture elements should be laid out at the trusted-input coordinates",
  );
  await waitForContentFrames(browser);
  assert(
    await fixtureHitTestPasses(browser),
    "fixture hit targets should remain stable after painted frames",
  );
}

async function selectFixtureText(tab: unknown): Promise<void> {
  const result = await evaluateInContent(
    browserForTab(tab),
    `const span = document.querySelector("[data-test-selected-url]");
if (!span) return "";
window.focus();
const range = document.createRange();
range.selectNodeContents(span);
const selection = window.getSelection();
selection?.removeAllRanges();
selection?.addRange(range);
return selection?.toString() ?? "";`,
  );
  assert(
    result.success,
    `content-side selection should succeed: ${result.error ?? "no error"}`,
  );
  assertEquals(
    result.result,
    SELECTED_URL,
    "DOM range selects exactly the plaintext URL",
  );
}

async function testEvaluatePreservesContentErrorTypes(): Promise<void> {
  const utils = browserTestUtils();
  const tab = createFixtureTab();
  try {
    await switchToFixtureTab(tab);
    const browser = await initializeFixtureTab(tab);
    const syncTypeError = await evaluateInContent(
      browser,
      `throw new TypeError("synchronous content type failure");`,
    );
    assert(!syncTypeError.success, "synchronous content error should fail");
    assertEquals(
      syncTypeError.errorType,
      "TypeError",
      "synchronous content TypeError keeps its cross-realm type",
    );

    const asyncRangeError = await evaluateInContent(
      browser,
      `await Promise.resolve();
throw new RangeError("asynchronous content range failure");`,
    );
    assert(!asyncRangeError.success, "asynchronous content error should fail");
    assertEquals(
      asyncRangeError.errorType,
      "RangeError",
      "asynchronous content RangeError keeps its cross-realm type",
    );
  } finally {
    utils.removeTab(tab);
  }
}

async function testHiddenPrivateContainerAccessKeyIsNotRewritten(): Promise<
  void
> {
  const popup = contextMenuPopup();
  const utils = browserTestUtils();
  const tab = createFixtureTab();
  try {
    await switchToFixtureTab(tab);
    const browser = await initializeFixtureTab(tab);
    await openRealContextMenuOn(
      "[data-test-plain-text]",
      20,
      8,
      browser,
      undefined,
      "plain text",
    );

    const item = document.getElementById(PRIVATE_ITEM_ID) as
      | XULElement
      | null;
    assert(item, "private-container menu item exists");
    assert(
      item.hidden,
      "private-container menu item should be hidden outside link contexts",
    );
    const originalKey = item.getAttribute("accesskey");
    item.setAttribute("accesskey", "1");

    const probe = document.createXULElement("menuitem");
    probe.setAttribute("label", "Access key reconciliation probe");
    popup.appendChild(probe);
    try {
      await sleep(0);
      assertEquals(
        item.getAttribute("accesskey"),
        "1",
        "hidden private-container row should not rewrite its access key",
      );
    } finally {
      probe.remove();
      if (originalKey) {
        item.setAttribute("accesskey", originalKey);
      } else {
        item.removeAttribute("accesskey");
      }
    }
  } finally {
    closeContextMenu(popup);
    utils.removeTab(tab);
  }
}

async function testRealContextMenuAccessKeys(): Promise<void> {
  const popup = contextMenuPopup();
  const utils = browserTestUtils();
  const tab = createFixtureTab();
  try {
    await switchToFixtureTab(tab);
    const browser = await initializeFixtureTab(tab);

    await openRealContextMenuOn(
      "[data-test-plain-link]",
      10,
      10,
      browser,
      PLAIN_URL,
      "plain link",
    );
    assertContextKeys("E", "v", "plain link");
    closeContextMenu(popup);

    await openRealContextMenuOn(
      "[data-test-image-link]",
      10,
      15,
      browser,
      IMAGE_URL,
      "image link",
    );
    assertContextKeys("E", "C", "image link");
    closeContextMenu(popup);

    await selectFixtureText(tab);
    await openRealContextMenuOn(
      "[data-test-selected-url]",
      20,
      8,
      browser,
      SELECTED_URL,
      "selected text link",
    );
    const geckoContext = geckoMenuContext();
    assert(
      geckoContext?.onPlainTextLink === true,
      "Gecko should classify the exact URL selection as a plaintext link",
    );
    assertEquals(
      geckoContext?.linkURL,
      SELECTED_URL,
      "Gecko should use the exact selected URL as the plaintext link target",
    );
    assertContextKeys("x", "v", "selected text link");
    closeContextMenu(popup);

    // The selected text intentionally remains selected in the first fixture
    // tab. Reopen the plain-link case in a fresh fixture so the selection
    // cannot retain View Selection Source and force the conflict fallback.
    const reopenedTab = createFixtureTab();
    try {
      await switchToFixtureTab(reopenedTab);
      const reopenedBrowser = await initializeFixtureTab(reopenedTab);
      await openRealContextMenuOn(
        "[data-test-plain-link]",
        10,
        10,
        reopenedBrowser,
        PLAIN_URL,
        "reopened plain link",
      );
      assertContextKeys("E", "v", "reopened plain link");
      closeContextMenu(popup);

      // Gecko assigns auto-accesskey items in a system-group popupshowing
      // listener after Floorp's normal listeners. This row reproduces an
      // extension such as "Export Link" claiming E only after Floorp's first
      // scan; reconciliation must move Floorp off that key.
      const extensionItem = document.createXULElement("menuitem");
      extensionItem.id = "floorp-test-auto-accesskey-extension";
      extensionItem.setAttribute("label", "Export Link");
      extensionItem.setAttribute("auto-accesskey", "true");
      popup.appendChild(extensionItem);
      try {
        await openRealContextMenuOn(
          "[data-test-plain-link]",
          10,
          10,
          reopenedBrowser,
          PLAIN_URL,
          "late extension access key",
        );
        assertContextKeys("x", "v", "late extension access key");

        // WebExtension menus.refresh() can remove and reinsert rows while the
        // popup is already open. Removal frees E immediately.
        extensionItem.remove();
        await sleep(0);
        assertContextKeys("E", "v", "extension row removed while open");

        // Reinsertion with an explicit key reproduces the replacement row
        // created by menus.refresh(). It must reclaim the conflict again.
        const initialKey = document.getElementById(EXTERNAL_MENU_ID)
          ?.getAttribute("accesskey");
        assert(
          initialKey,
          "external link command has a key before reinsertion",
        );
        extensionItem.setAttribute("accesskey", initialKey);
        popup.appendChild(extensionItem);
        await sleep(0);
        assertContextKeys("x", "v", "extension row reinserted while open");

        // If the extension changes its key while open, Floorp must release its
        // fallback and move back to the preferred key.
        const fallback = document.getElementById(EXTERNAL_MENU_ID)
          ?.getAttribute("accesskey");
        assert(
          fallback && fallback !== initialKey,
          "conflict moves the external command",
        );
        extensionItem.setAttribute("accesskey", fallback);
        await sleep(0);
        assertContextKeys("E", "v", "extension key changed while open");
        assertEquals(
          document.getElementById(EXTERNAL_MENU_ID)?.getAttribute("accesskey"),
          initialKey,
          "releasing the original key restores it",
        );
      } finally {
        extensionItem.remove();
      }
    } finally {
      closeContextMenu(popup);
      utils.removeTab(reopenedTab);
    }
  } finally {
    closeContextMenu(popup);
    utils.removeTab(tab);
  }
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "content evaluation preserves cross-realm error types",
      fn: testEvaluatePreservesContentErrorTypes,
    },
    {
      name: "hidden private-container row does not rewrite its access key",
      fn: testHiddenPrivateContainerAccessKeyIsNotRewritten,
    },
    {
      name:
        "real link image-link and selection contexts use conflict-free access keys",
      fn: testRealContextMenuAccessKeys,
    },
  ];
  await runTests("privateContainerContextMenuAccesskeys.test.ts", tests);
}
