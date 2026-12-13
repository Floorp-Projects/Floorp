// SPDX-License-Identifier: MPL-2.0

export const wheelChromeHelpers = `
  async function prepareWheel(stopPinned = true) {
    if (stopPinned) {
      const pinned = await M0FeatureHost.openTabStripWheelGuard();
      const closed = await pinned.shutdown();
      check(!closed.timedOut && !closed.errors.length, "pinned wheel host stopped for signed acceptance");
    }
    state.wheelTabs = [];
    for (let i = 0; i < 40; i++) {
      state.wheelTabs.push(g.addTab("about:blank", { triggeringPrincipal: principal }));
    }
    await wait("actual horizontal tab strip overflow", () =>
      g.tabContainer.arrowScrollbox.overflowing && !g.tabContainer.verticalMode);
  }
  function wheelEvent(window, deltaX, deltaY, timestamp, deltaMode = 0) {
    const event = new window.WheelEvent("wheel", {
      deltaX, deltaY, deltaMode, bubbles: true, cancelable: true,
    });
    Object.defineProperty(event, "timeStamp", { value: timestamp });
    window.gBrowser.tabContainer.dispatchEvent(event);
    return event.defaultPrevented;
  }
  async function checkWheel(mode, window = win) {
    await wait("wheel policy mode=" + mode, () => mode === null
      ? !window.__floorpWheelGuard
      : window.__floorpWheelGuard?.mode === mode);
    const timestamp = Date.now();
    if (mode === null) {
      check(!wheelEvent(window, 20, 0, timestamp), "disabled wheel guard canceled an event");
      check(!wheelEvent(window, -2, 0, timestamp + 10), "disabled guard retained reversal state");
      return;
    }
    const guard = window.__floorpWheelGuard;
    guard.reset();
    check(!wheelEvent(window, 20, 0, timestamp), "initial horizontal event must pass");
    check(wheelEvent(window, 0, 2, timestamp + 10), "axis quarantine must cancel synchronously");
    check(guard.lastDecision === "dropped-axis", "axis drop reached the chrome listener");
    guard.reset();
    check(!wheelEvent(window, 20, 0, timestamp + 20), "fresh horizontal event must pass");
    check(wheelEvent(window, -2, 0, timestamp + 30) === (mode === 3),
      "only the full policy may cancel reversal momentum");
    check(guard.lastDecision === (mode === 3 ? "dropped-reversal" : "passed"),
      "reversal policy reached the chrome listener");
    if (mode === 3) {
      check(!wheelEvent(window, -8, 0, timestamp + 40), "a deliberate reversal clears its peak");
    }
    check(!wheelEvent(window, 0, 2, timestamp + 500), "expired stream must release axis quarantine");
    check(!wheelEvent(window, 0, 2, timestamp + 510, 1), "line wheel events remain native");
    guard.reset();
  }
  function measureWheelDispatch() {
    const guard = win.__floorpWheelGuard;
    const timestamp = Date.now();
    const events = Array.from({ length: 1000 }, (_, index) => {
      const event = new win.WheelEvent("wheel", { deltaX: 2, bubbles: true, cancelable: true });
      Object.defineProperty(event, "timeStamp", { value: timestamp + index });
      return event;
    });
    guard.reset();
    const start = performance.now();
    for (const event of events) g.tabContainer.dispatchEvent(event);
    const microseconds = (performance.now() - start) * 1000 / events.length;
    check(guard.passed === events.length, "wheel measurement lost native dispatches");
    guard.reset();
    return microseconds;
  }
  function primeWheelStream() {
    state.wheelTimestamp = Date.now();
    win.__floorpWheelGuard.reset();
    check(!wheelEvent(win, 20, 0, state.wheelTimestamp), "prime wheel stream");
  }
  function checkFreshWheelStream() {
    check(!wheelEvent(win, 0, 2, state.wheelTimestamp + 10), "policy change retained axis quarantine");
    check(win.__floorpWheelGuard.lastDecision === "passed", "policy change reset classifier state");
  }
  async function checkWheelWindowOwnership() {
    const hub = state.hosts["hub-panel-menu"];
    const menus = ChromeUtils.importESModule(root + "AppMenuRegistry.sys.mjs").getSharedAppMenuRegistry();
    const {getFeatureWindowIdentity} = ChromeUtils.importESModule(root + "WindowIdentity.sys.mjs");
    const primaryId = getFeatureWindowIdentity(win);
    const version = hub.diagnostics().revision;
    const child = await checkSignedChild(hub);
    check(!hub.diagnostics().blocked && menus.diagnosticsForTests.enabled &&
      hub.windowIdsForTests().join() === primaryId, "HUB active before additional windows");
    const normal = win.OpenBrowserWindow();
    const privateWindow = win.OpenBrowserWindow({ private: true });
    try {
      await wait("new normal wheel window", () => normal.gBrowserInit?.delayedStartupFinished &&
        normal.__floorpWheelGuard?.mode === 1).catch(error => {
          const status = state.hosts["tab-strip-wheel-guard"]?.diagnostics();
          throw new Error(error.message + " " + JSON.stringify({
            ready: !!normal.gBrowserInit?.delayedStartupFinished,
            guard: !!normal.__floorpWheelGuard, defaultMode: normal.__floorpWheelGuard?.mode === 3,
            desired: status?.desiredEnabled, blocked: status?.blocked,
          }));
        });
      await wait("private wheel remains built in", () => privateWindow.gBrowserInit?.delayedStartupFinished &&
        privateWindow.__floorpWheelGuard?.mode === 3);
      await wait("HUB admitted only the additional normal window", () => {
        check(!hub.diagnostics().blocked, "a delayed adapter quarantined the HUB");
        const ids = hub.windowIdsForTests();
        const d = menus.diagnosticsForTests;
        return d.connections === 2 && d.enabled && !d.pendingAcknowledgements &&
          ids.length === 2 && ids.includes(primaryId) && ids.includes(getFeatureWindowIdentity(normal));
      });
      const registry = ChromeUtils.importESModule(root + "TabStripWheelGuard.sys.mjs");
      let normalPolicy, privatePolicy;
      const releaseNormal = registry.observeTabStripWheelGuard(normal, value => normalPolicy = value);
      const releasePrivate = registry.observeTabStripWheelGuard(privateWindow, value => privatePolicy = value);
      try {
        check(normalPolicy === "axis-only", "new window received signed policy");
        check(privatePolicy === null && !registry.usesHostedTabStripWheelGuard(privateWindow),
          "signed wheel policy must never own private windows");
      } finally { releaseNormal(); releasePrivate(); }
    } finally { normal.close(); privateWindow.close(); }
    await wait("only the original HUB window remains", () =>
      hub.windowIdsForTests().join() === primaryId && menus.diagnosticsForTests.connections === 1);
    check((await checkSignedChild(hub)) === child && !hub.diagnostics().blocked &&
      version === hub.diagnostics().revision && menus.diagnosticsForTests.enabled,
      "HUB remained active in the same generation through window churn");
  }
  async function checkWheelPreferenceOff() {
    const pref = "floorp.tabstrip.wheelguard";
    Services.prefs.setIntPref(pref, 0);
    const normal = win.OpenBrowserWindow();
    try {
      await wait("new user-off wheel window", () => normal.gBrowserInit?.delayedStartupFinished &&
        Services.prefs.getStringPref("nora.startup.loader", "") === "loaded");
      const registry = ChromeUtils.importESModule(root + "TabStripWheelGuard.sys.mjs");
      let policy;
      const release = registry.observeTabStripWheelGuard(normal, value => policy = value);
      try {
        await wait("signed policy on user-off window", () => policy === "axis-only");
        check(!normal.__floorpWheelGuard, "signed policy overrode user-off preference");
        check(!wheelEvent(normal, 20, 0, Date.now()), "user-off wheel canceled");
      } finally { release(); }
    } finally { normal.close(); Services.prefs.setIntPref(pref, 3); }
  }
  async function checkWheelRtl() {
    // The native tab scrollbox consults window.RTL_UI, which Gecko updates
    // through the app locale observer when the bidi pseudo-locale changes.
    const pref = "intl.l10n.pseudo";
    const prefs = Services.prefs;
    const previous = prefs.prefHasUserValue(pref) ? prefs.getStringPref(pref) : null;
    try {
      prefs.setStringPref(pref, "bidi");
      await wait("real RTL scrollbox", () => g.tabContainer.arrowScrollbox.isRTLScrollbox);
      const guard = win.__floorpWheelGuard;
      guard.reset();
      const timestamp = Date.now();
      check(!wheelEvent(win, 0, 20, timestamp), "RTL initial vertical event passes");
      check(wheelEvent(win, 0, -2, timestamp + 10), "RTL reversal tail is canceled");
      check(guard.lastDecision === "dropped-reversal", "RTL direction is classified");
      check(!wheelEvent(win, 0, -8, timestamp + 20), "RTL deliberate reversal is released");
    } finally {
      if (previous === null) prefs.clearUserPref(pref); else prefs.setStringPref(pref, previous);
      win.__floorpWheelGuard?.reset();
    }
  }
  async function removeWheelTabs() {
    for (const tab of state.wheelTabs) g.removeTab(tab, { animate: false });
    state.wheelTabs = [];
    await wait("native overflow ended", () => !g.tabContainer.arrowScrollbox.overflowing);
    const guard = win.__floorpWheelGuard;
    guard.reset();
    const timestamp = Date.now();
    check(!wheelEvent(win, 20, 0, timestamp), "inactive horizontal wheel passes");
    check(!wheelEvent(win, 0, 2, timestamp + 10), "overflow removal must release axis quarantine");
    check(guard.lastDecision === "passed-inactive", "real non-overflowing strip is inactive");
  }
`;
