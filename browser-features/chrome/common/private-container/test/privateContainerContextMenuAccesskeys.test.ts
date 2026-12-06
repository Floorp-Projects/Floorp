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

type OpenNewForegroundTab = (
  gBrowser: unknown,
  opening?: unknown,
  waitForLoad?: unknown,
) => Promise<unknown>;

type BrowserTestUtilsAccesskeys = {
  openNewForegroundTab: OpenNewForegroundTab;
  removeTab(tab: unknown): void;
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
  button: 0 | 2,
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

async function selectFixtureText(): Promise<void> {
  const start = browserContentPoint(8, 153);
  const end = browserContentPoint(240, 153);
  nativeMouse("mousemove", start.x, start.y, 0, 0, 0);
  nativeMouse("mousedown", start.x, start.y, 0, 1);
  for (let step = 1; step <= 8; step++) {
    const x = start.x + ((end.x - start.x) * step) / 8;
    nativeMouse("mousemove", x, start.y, 0, 1, 0);
    await sleep(10);
  }
  nativeMouse("mouseup", end.x, end.y, 0, 0);
  await sleep(100);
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

function fixtureUrl(): string {
  const html = `<!doctype html>
<html><body style="margin:0;overflow:hidden;font:16px sans-serif">
<a href="https://example.com/plain" style="position:absolute;left:10px;top:10px;width:180px;height:30px;display:block">plain link</a>
<a href="https://example.com/image" style="position:absolute;left:10px;top:60px;width:130px;height:60px;display:block"><img alt="" width="100" height="50" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"></a>
<span style="position:absolute;left:10px;top:145px;user-select:text">https://example.com/selected</span>
</body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

async function testRealContextMenuAccessKeys(): Promise<void> {
  const popup = contextMenuPopup();
  const utils = browserTestUtils();
  const tab = await utils.openNewForegroundTab(gBrowser, fixtureUrl(), true);
  try {
    await openRealContextMenuAt(20, 20);
    assertContextKeys("E", "v", "plain link");
    closeContextMenu(popup);

    await openRealContextMenuAt(20, 75);
    assertContextKeys("E", "C", "image link");
    closeContextMenu(popup);

    await selectFixtureText();
    await openRealContextMenuAt(30, 153);
    assertContextKeys("x", "v", "selected text link");
    closeContextMenu(popup);

    // The selected text intentionally remains selected in the first fixture
    // tab. Reopen the plain-link case in a fresh fixture so the selection
    // cannot retain View Selection Source and force the conflict fallback.
    const reopenedTab = await utils.openNewForegroundTab(
      gBrowser,
      fixtureUrl(),
      true,
    );
    try {
      await openRealContextMenuAt(20, 20);
      assertContextKeys("E", "v", "reopened plain link");
      closeContextMenu(popup);

      // Gecko assigns auto-accesskey items in a system-group popupshowing
      // listener after Floorp's normal listeners. This row reproduces an
      // extension such as "Export Link" claiming E only after Floorp's first
      // scan; the microtask reconciliation must move Floorp off that key.
      const extensionItem = document.createXULElement("menuitem");
      extensionItem.id = "floorp-test-auto-accesskey-extension";
      extensionItem.setAttribute("label", "Export Link");
      extensionItem.setAttribute("auto-accesskey", "true");
      popup.appendChild(extensionItem);
      try {
        await openRealContextMenuAt(20, 20);
        assertContextKeys("x", "v", "late extension access key");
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
