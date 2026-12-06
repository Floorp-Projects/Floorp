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
const SELECTED_URL = "https://example.com/selected";

type BrowserTestUtilsAccesskeys = {
  removeTab(tab: unknown): void;
};

type EvaluateResult = {
  success: boolean;
  result?: unknown;
  error?: string;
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

function browserContentPoint(x: number, y: number): { x: number; y: number } {
  const browser = gBrowser.selectedBrowser as unknown as Element;
  const rect = browser.getBoundingClientRect();
  return { x: rect.left + x, y: rect.top + y };
}

function closeContextMenu(popup: XULPopupElement): void {
  if (popup.state !== "closed") {
    popup.hidePopup();
  }
}

async function openRealContextMenuAt(
  xOffset: number,
  yOffset: number,
): Promise<void> {
  const popup = contextMenuPopup();
  closeContextMenu(popup);
  await waitForCondition(
    () => popup.state === "closed",
    "context menu should close before the next real opening",
  );

  const point = browserContentPoint(xOffset, yOffset);
  // Dispatch the same trusted Gecko contextmenu input used by Mozilla's
  // browser-context menu tests. Delivering it through the widget gives the
  // content process real hit context instead of synthetically firing
  // popupshowing in the parent.
  nativeMouse("contextmenu", point.x, point.y, 2, 0, 1);
  await waitForCondition(
    () => popup.state === "open",
    "real right-click should open the content area context menu",
  );
  // Floorp mirrors some native rows in popupshowing listeners and applies one
  // final separator/visibility pass in a microtask before paint.
  await sleep(0);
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
<a data-test-plain-link href="https://example.com/plain" style="position:absolute;left:10px;top:10px;width:180px;height:30px;display:block">plain link</a>
<a data-test-image-link href="https://example.com/image" style="position:absolute;left:10px;top:60px;width:130px;height:60px;display:block"><img alt="" width="100" height="50" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"></a>
<span data-test-selected-url style="position:absolute;left:10px;top:145px;user-select:text">${SELECTED_URL}</span>`;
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
  const tab = gBrowser.addTab("about:blank", {
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    skipAnimation: true,
  });
  gBrowser.selectedTab = tab;
  return tab;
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
  return browser;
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

async function testRealContextMenuAccessKeys(): Promise<void> {
  const popup = contextMenuPopup();
  const utils = browserTestUtils();
  const tab = createFixtureTab();
  try {
    await initializeFixtureTab(tab);

    await openRealContextMenuAt(20, 20);
    assertContextKeys("E", "v", "plain link");
    closeContextMenu(popup);

    await openRealContextMenuAt(20, 75);
    assertContextKeys("E", "C", "image link");
    closeContextMenu(popup);

    await selectFixtureText(tab);
    await openRealContextMenuAt(30, 153);
    const geckoContext = globalThis.gContextMenu as
      | { onPlainTextLink?: boolean; linkURL?: string }
      | undefined;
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
      await initializeFixtureTab(reopenedTab);
      await openRealContextMenuAt(20, 20);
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
        await openRealContextMenuAt(20, 20);
        assertContextKeys("x", "v", "late extension access key");

        // WebExtension menus.refresh() can remove and reinsert rows while the
        // popup is already open. Removal frees E immediately.
        extensionItem.remove();
        await sleep(0);
        assertContextKeys("E", "v", "extension row removed while open");

        // Reinsertion with an explicit key reproduces the replacement row
        // created by menus.refresh(). It must reclaim the conflict again.
        extensionItem.setAttribute("accesskey", "E");
        popup.appendChild(extensionItem);
        await sleep(0);
        assertContextKeys("x", "v", "extension row reinserted while open");

        // If the extension changes its key while open, Floorp must release its
        // fallback and move back to the preferred key.
        extensionItem.setAttribute("accesskey", "x");
        await sleep(0);
        assertContextKeys("E", "v", "extension key changed while open");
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
      name:
        "real link image-link and selection contexts use conflict-free access keys",
      fn: testRealContextMenuAccessKeys,
    },
  ];
  await runTests("privateContainerContextMenuAccesskeys.test.ts", tests);
}
