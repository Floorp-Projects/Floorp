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
  // Diagnostic copy only. Instrumentation must be identical in both arms.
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

  // Diagnostic-only controlled navigation, not part of the original gate.
  // Both arms have the same target and event barriers; only ordering differs.
  const focusAfterNavigation = false;
  await Promise.all(loadPromises.slice(1));
  const { HttpServer } = ChromeUtils.importESModule(
    "resource://testing-common/httpd.sys.mjs"
  );
  const server = new HttpServer();
  const requestStarted = Promise.withResolvers();
  let pendingResponse = null;
  let released = false;
  let loaded = false;
  let requestCount = 0;
  function releaseResponse() {
    if (!pendingResponse || released) {
      return;
    }
    released = true;
    pendingResponse.write("<title>Controlled navigation</title>");
    pendingResponse.finish();
  }
  server.registerPathHandler("/focus-diag-target.html", (_request, response) => {
    requestCount++;
    response.setHeader("Content-Type", "text/html; charset=utf-8", false);
    response.setHeader("Cache-Control", "no-store", false);
    response.processAsync();
    if (requestCount !== 1) {
      response.write("<title>Unexpected additional request</title>");
      response.finish();
      return;
    }
    pendingResponse = response;
    info(`FOCUS_CONTROLLED request received: ${ChromeUtils.now()}`);
    requestStarted.resolve();
  });
  server.start(-1);
  registerCleanupFunction(async () => {
    releaseResponse();
    await new Promise(resolve => server.stop(resolve));
  });
  const target = `http://localhost:${server.identity.primaryPort}/focus-diag-target.html`;
  const targetLoaded = BrowserTestUtils.browserLoaded(tab1.linkedBrowser, {
    includeSubFrames: false,
    wantLoad: target,
  }).then(() => {
    loaded = true;
    info(`FOCUS_CONTROLLED target load: ${ChromeUtils.now()}`);
  });
  BrowserTestUtils.startLoadingURIString(tab1.linkedBrowser, target);
  await requestStarted.promise;
  Assert.equal(requestCount, 1, "Diagnostic control: exactly one request");
  Assert.ok(!loaded && !released, "Diagnostic control: response is held");
  function record(phase) {
    const active = document.activeElement;
    info(`FOCUS_CONTROLLED ${phase}: ${JSON.stringify({
      loaded,
      released,
      selected: gBrowser.selectedTab === tab1,
      browserActive: active === tab1.linkedBrowser,
      splitterActive: active === splitter,
      targetURI: tab1.linkedBrowser.currentURI.spec === target,
      contextId: tab1.linkedBrowser.browsingContext.id,
      now: ChromeUtils.now(),
    })}`);
  }
  if (focusAfterNavigation) {
    releaseResponse();
    await targetLoaded;
  }
  Assert.equal(loaded, focusAfterNavigation, "Diagnostic control: requested load state");
  Assert.equal(gBrowser.selectedTab, tab1, "Diagnostic control: original selected tab");
  record("before setFocus");
  info("Move focus to the left-side browser");
  Services.focus.setFocus(gBrowser.selectedBrowser, Services.focus.FLAG_BYKEY);
  record("after setFocus");
  if (!focusAfterNavigation) {
    releaseResponse();
    await targetLoaded;
  }
  Assert.ok(loaded && released, "Diagnostic control: target loaded before KEY_Tab");
  Assert.equal(gBrowser.selectedTab, tab1, "Diagnostic control: selected tab before KEY_Tab");
  record("before KEY_Tab");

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
