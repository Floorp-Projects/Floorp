"use strict";

registerCleanupFunction(() =>
  Services.prefs.clearUserPref("browser.tabs.splitview.hasUsed")
);

/* Test that
 * the splitter in a split view is focusable
 * arrow keys correctly move the splitter and cause panels to resize
 * when switching to a different splitview, the arrow keys move and affect the correct panels
 */

add_task(async function test_SplitterKeyboardA11Y() {
  // DIAGNOSTIC COPY ONLY; identical observers in both conditions.
  const observedLoads = [];
  const loadPromises = [];
  function addObservedTab(number) {
    const url = `data:text/html,<title>Tab ${number}</title>`;
    observedLoads[number] = false;
    return BrowserTestUtils.addTab(gBrowser, url, {}, openedTab => {
      const browser = openedTab.linkedBrowser;
      loadPromises[number] = new Promise(resolve => {
        const eventName = "BrowserTestUtils:ContentEvent:load";
        function onLoad(event) {
          const { browsingContext, internalURL } = event.detail;
          if (browsingContext !== browsingContext.top || internalURL !== url) {
            return;
          }
          observedLoads[number] = true;
          browser.removeEventListener(eventName, onLoad, true);
          info(`FOCUS_DIAG load ${number}: ${ChromeUtils.now()}`);
          resolve();
        }
        registerCleanupFunction(() => browser.removeEventListener(eventName, onLoad, true));
        browser.addEventListener(eventName, onLoad, true);
      });
    });
  }
  const tab1 = addObservedTab(1);
  const tab2 = addObservedTab(2);
  const tab3 = addObservedTab(3);
  const tab4 = addObservedTab(4);

  await BrowserTestUtils.switchTab(gBrowser, tab1);
  const splitView = gBrowser.addTabSplitView([tab1, tab2], {
    insertBefore: tab1,
  });
  const splitter = gBrowser.tabpanels.splitViewSplitter;
  let leftPanel = gBrowser.getPanel(tab1.linkedBrowser);
  Assert.equal(
    leftPanel,
    document.getElementById(gBrowser.tabpanels.splitViewPanels[0]),
    "Sanity check the left panel is the correct tab's panel"
  );

  Assert.ok(splitter, "The splitview splitter was created");
  Assert.equal(
    splitter.getAttribute("role"),
    "separator",
    "The splitter has the separator role"
  );
  await BrowserTestUtils.waitForMutationCondition(
    splitter,
    { attributes: true, attributeFilter: ["aria-controls"] },
    () => splitter.hasAttribute("aria-controls")
  );
  Assert.equal(
    splitter.getAttribute("aria-controls"),
    leftPanel.id,
    "The splitter's aria-controls attribute points to the left panel"
  );

  await loadPromises[1];
  info(`FOCUS_DIAG before setFocus: ${JSON.stringify(observedLoads)} ${ChromeUtils.now()}`);
  info("Move focus to the left-side browser");
  Services.focus.setFocus(gBrowser.selectedBrowser, Services.focus.FLAG_BYKEY);

  await expectFocusAfterKey(splitter, "KEY_Tab");

  // Focusing tab2.linkedBrowser triggers framefocusrequested via IPC, which
  // switches the selected tab to tab2 and starts an async tab switch that
  // locks the commandDispatcher. Set up a TabSwitchDone listener before the
  // Tab keypress so we can wait for the switch to complete before Shift+Tab.
  let tabSwitchDone = BrowserTestUtils.waitForEvent(gBrowser, "TabSwitchDone");
  await expectFocusAfterKey(tab2.linkedBrowser, "KEY_Tab");
  await tabSwitchDone;

  await expectFocusAfterKey(splitter, "KEY_Tab", { shiftKey: true });
  Assert.equal(document.activeElement, splitter, "Splitter has focus");

  let beforeWidth = leftPanel.getBoundingClientRect().width;
  let beforeValueNow = splitter.getAttribute("aria-valuenow");
  let cmdEventPromise = BrowserTestUtils.waitForEvent(splitter, "command");
  info(
    `Before the arrow key, aria-valuenow value: ${beforeValueNow}, beforeWidth: ${beforeWidth}`
  );

  await EventUtils.synthesizeKey("KEY_ArrowLeft");
  await cmdEventPromise;
  await BrowserTestUtils.waitForMutationCondition(
    splitter,
    { attributes: true, attributeFilter: ["aria-valuenow"] },
    () => splitter.getAttribute("aria-valuenow") != beforeValueNow
  );
  info("New aria-valuenow value: " + splitter.getAttribute("aria-valuenow"));

  let afterWidth = leftPanel.getBoundingClientRect().width;
  Assert.greater(
    beforeWidth,
    afterWidth,
    "The left panel shrank when the splitter was moved"
  );
  Assert.equal(
    parseInt(splitter.ariaValueNow),
    Math.floor(afterWidth),
    "The aria-valuenow attribute reflects the new width of the left panel"
  );
  Assert.ok(
    splitter.ariaValueMin,
    "The splitter has the aria-valuemin attribute"
  );
  Assert.ok(
    splitter.ariaValueMax,
    "The splitter has the aria-valuemax attribute"
  );

  await BrowserTestUtils.switchTab(gBrowser, tab3);
  const splitView2 = gBrowser.addTabSplitView([tab3, tab4], {
    insertBefore: tab3,
  });
  await BrowserTestUtils.waitForMutationCondition(
    splitter,
    { attributes: true, attributeFilter: ["aria-controls"] },
    () =>
      splitter.hasAttribute("aria-controls") &&
      splitter.getAttribute("aria-controls") !== leftPanel.id
  );
  let controlledPanelId = splitter.getAttribute("aria-controls");
  Assert.equal(
    controlledPanelId,
    gBrowser.getPanel(tab3.linkedBrowser).id,
    "The splitter's aria-controls attribute points to the new left panel"
  );

  splitView2.close();
  await BrowserTestUtils.waitForMutationCondition(
    splitter,
    { attributes: true, attributeFilter: ["aria-controls"] },
    () => splitter.getAttribute("aria-controls") != controlledPanelId
  );
  // The initial split view should remain and the splitter now controls it
  Assert.equal(
    splitter.getAttribute("aria-controls"),
    leftPanel.id,
    "The splitter's aria-controls attribute points to the left panel"
  );

  splitView.close();
  await BrowserTestUtils.waitForMutationCondition(
    splitter,
    { attributes: true },
    () =>
      !splitter.hasAttribute("aria-valuemin") &&
      !splitter.hasAttribute("aria-valuemax") &&
      !splitter.hasAttribute("aria-valuenow")
  );
  Assert.ok(!splitter.ariaValueMin, "The aria-valuemin attribute was removed");
  Assert.ok(!splitter.ariaValueMax, "aria-valuemax attribute was removed");
  Assert.ok(!splitter.ariaValueNow, "aria-valuenow attribute was removed");
});
