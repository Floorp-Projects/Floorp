// SPDX-License-Identifier: CC0-1.0
// @colocated-env browser
// @ts-check
/// <reference path="../../@types/mochitest-compat.d.ts" />

// Upstream path:
//   browser/base/content/test/notificationbox/browser_notification_stacking.js
// Upstream source:
//   https://hg.mozilla.org/mozilla-central/raw-file/tip/browser/base/content/test/notificationbox/browser_notification_stacking.js
// Retrieved:
//   2026-06-28
// Original test type:
//   Firefox browser-chrome
// Local changes:
//   Renamed to Floorp colocated format, added provenance and type reference,
//   resolved the browser notification box from the browser window, used the
//   mochitest compatibility layer for wait helpers and assertions, and moved
//   cleanup to registerCleanupFunction. Only test-owned notifications take
//   part in the ordering assertion and cleanup.

/**
 * @typedef {{
 *   PRIORITY_INFO_MEDIUM: number;
 *   PRIORITY_WARNING_MEDIUM: number;
 *   PRIORITY_CRITICAL_MEDIUM: number;
 *   stack: Element;
 *   appendNotification: (
 *     value: string,
 *     options: { label: string; priority: number },
 *   ) => Promise<Element>;
 *   removeNotification: (notification: Element, immediate?: boolean) => void;
 * }} NotificationBoxLike
 */

/**
 * @typedef {{
 *   closed?: boolean;
 *   close?: () => void;
 *   focus?: () => void;
 *   gBrowser?: GBrowserWithNotificationBox;
 *   gNotificationBox?: NotificationBoxLike;
 * }} BrowserWindowLike
 */

/**
 * @typedef {{
 *   getNotificationBox: (browser?: unknown) => NotificationBoxLike;
 *   getBrowserForTab?: (tab: XULElement) => unknown;
 *   selectedTab?: XULElement;
 * }} GBrowserWithNotificationBox
 */

/**
 * @param {BrowserWindowLike} browserWindow
 * @returns {NotificationBoxLike}
 */
function browserNotificationBox(browserWindow) {
  if (!browserWindow.gNotificationBox) {
    throw new Error("browser window should expose gNotificationBox");
  }
  return browserWindow.gNotificationBox;
}

/**
 * @param {GBrowserWithNotificationBox} browser
 * @param {XULElement} tab
 */
function browserForTab(browser, tab) {
  const tabWithBrowser = /** @type {{ linkedBrowser?: unknown }} */ (
    /** @type {unknown} */ (tab)
  );
  if (tabWithBrowser.linkedBrowser) {
    return tabWithBrowser.linkedBrowser;
  }

  return browser.getBrowserForTab?.(tab);
}

/**
 * @param {NotificationBoxLike} box
 * @param {string} label
 * @param {string} value
 * @param {"INFO" | "WARNING" | "CRITICAL"} priorityName
 */
async function addNotification(box, label, value, priorityName) {
  const priority = box[`PRIORITY_${priorityName}_MEDIUM`];
  const notification = await box.appendNotification(value, { label, priority });
  registerCleanupFunction(() => box.removeNotification(notification, true));
  await BrowserTestUtils.waitForNotificationInNotificationBox(box, value);
  return notification;
}

/**
 * @param {NotificationBoxLike} box
 * @param {Element[]} expected
 * @param {string} message
 */
function assertNotificationOrder(box, expected, message) {
  const actual = [...box.stack.children].filter((item) =>
    expected.includes(item)
  );
  Assert.equal(
    actual.length,
    expected.length,
    `${message}: all test notifications are present`,
  );
  for (const [index, notification] of expected.entries()) {
    Assert.equal(
      actual[index],
      notification,
      `${message}: position ${index + 1}`,
    );
  }
}

add_task(async function testStackingOrder() {
  const browserWindow = /** @type {BrowserWindowLike} */ (
    /** @type {unknown} */ (window)
  );
  const gBrowserWithNotificationBox = browserWindow.gBrowser;
  if (!gBrowserWithNotificationBox) {
    throw new Error("browser window should expose gBrowser");
  }

  const browserBox = browserNotificationBox(browserWindow);
  await TestUtils.waitForCondition(
    () => Boolean(gBrowserWithNotificationBox.selectedTab),
    "browser window should select a tab",
  );

  const testTab = gBrowserWithNotificationBox.selectedTab;
  if (!testTab) {
    throw new Error("browser window should expose a selected tab");
  }
  const testBrowser = browserForTab(gBrowserWithNotificationBox, testTab);
  if (!testBrowser) {
    throw new Error("browser window tab should expose a browser");
  }
  const tabNotificationBox = gBrowserWithNotificationBox.getNotificationBox(
    testBrowser,
  );

  ok(
    browserBox.stack.hasAttribute("prepend-notifications"),
    "Browser stack will prepend",
  );
  ok(
    !tabNotificationBox.stack.hasAttribute("prepend-notifications"),
    "Tab stack will append",
  );

  // A browser feature can add another notification to this shared box.
  await addNotification(
    browserBox,
    "Unrelated browser notification",
    "browser-stacking-ambient",
    "WARNING",
  );

  const browserOne = await addNotification(
    browserBox,
    "My first browser notification",
    "browser-one",
    "INFO",
  );

  const tabOne = await addNotification(
    tabNotificationBox,
    "My first tab notification",
    "tab-one",
    "CRITICAL",
  );

  const browserTwo = await addNotification(
    browserBox,
    "My second browser notification",
    "browser-two",
    "CRITICAL",
  );
  const browserThree = await addNotification(
    browserBox,
    "My third browser notification",
    "browser-three",
    "WARNING",
  );

  const tabTwo = await addNotification(
    tabNotificationBox,
    "My second tab notification",
    "tab-two",
    "INFO",
  );
  const tabThree = await addNotification(
    tabNotificationBox,
    "My third tab notification",
    "tab-three",
    "WARNING",
  );

  assertNotificationOrder(
    browserBox,
    [browserThree, browserTwo, browserOne],
    "Browser notifications prepended",
  );
  assertNotificationOrder(
    tabNotificationBox,
    [tabOne, tabTwo, tabThree],
    "Tab notifications appended",
  );
});
