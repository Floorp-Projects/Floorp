// SPDX-License-Identifier: MPL-2.0
// Manual browser scenario; only the isolated-profile driver invokes this.
// deno-lint-ignore no-unused-vars
async function runScenario(markStage) {
  if (
    !Services.prefs.getBoolPref("floorp.workspaces.sync.manual-test", false)
  ) throw new Error("Dedicated test profile required");
  const win = Services.wm.getMostRecentWindow("navigator:browser");
  const {
    WorkspacesSyncController,
    createRoot,
    testingStore,
    workspaceTabRecord,
    workspaceMetadataRecord,
  } = ChromeUtils.importESModule(
    "resource://floorp-workspace-sync-validation/adapter.sys.mjs",
  );
  const { FloorpWorkspacesSync: api, FloorpWorkspaceRecord } = ChromeUtils
    .importESModule(
      "resource://floorp-workspace-sync-validation/engine.sys.mjs",
    );
  const { SessionStore } = ChromeUtils.importESModule(
    "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
  );
  const { ContextualIdentityService } = ChromeUtils.importESModule(
    "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs",
  );
  await api.ready();
  Services.obs.notifyObservers(null, "weave:service:start-over");
  await new Promise((resolve) => win.setTimeout(resolve, 20));
  const uuid = () =>
    Services.uuid.generateUUID().toString().replace(/[{}]/g, "");
  const assert = (x, m) => {
    if (!x) throw new Error(m);
  };
  const workspace = win.workspacesFuncs.createNoNameWorkspace(),
    otherWorkspace = win.workspacesFuncs.createNoNameWorkspace(),
    tabA = uuid(),
    tabB = uuid(),
    device = uuid();
  const identity = ContextualIdentityService.create(
    "Workspace Sync Test",
    "fingerprint",
    "blue",
  );
  const metadata = {
    name: "Adapter test",
    icon: null,
    userContextId: identity.userContextId,
    isSelected: null,
    isDefault: null,
  };
  const actualStore = JSON.parse(
    Services.prefs.getStringPref("floorp.workspaces.v4.store"),
  );
  actualStore.data = actualStore.data.map((
    [id, value],
  ) => [
    id,
    id === workspace || id === otherWorkspace
      ? { ...value, userContextId: identity.userContextId }
      : value,
  ]);
  Services.prefs.setStringPref(
    "floorp.workspaces.v4.store",
    JSON.stringify(actualStore),
  );
  await new Promise((resolve) => win.setTimeout(resolve, 20));
  testingStore.data.set(workspace, metadata);
  testingStore.data.set(otherWorkspace, { ...metadata, name: "Other" });
  const ctx = {
    getRawWorkspace: (id) => testingStore.data.get(id),
    withExplicitTabUserContext: (_id, open) => open(),
    tabManagerCtx: {
      setWorkspaceIdToAttribute: (tab, id) =>
        tab.setAttribute("floorpWorkspaceId", id),
      updateTabsVisibility: () => {},
    },
  };
  let dispose, constructionError;
  const controller = createRoot((d) => {
    dispose = d;
    try {
      return new WorkspacesSyncController(ctx);
    } catch (error) {
      constructionError = String(error) + " " + error.stack;
      return null;
    }
  });
  if (!controller) throw new Error(constructionError);
  const originalTabs = new Set(win.gBrowser.tabs);
  try {
    markStage("controller-registration");
    for (let i = 0; i < 100 && !controller.isAvailable(); i++) {
      await new Promise((r) => win.setTimeout(r, 20));
    }
    assert(
      controller.isAvailable(),
      "controller registers after SessionStore restoration",
    );
    const document = {
      version: 1,
      workspaceId: workspace,
      name: "Adapter test",
      icon: null,
      metadata: { modifiedAt: 100, modifiedBy: device },
      tabs: [tabA, tabB].map((id, position) => ({
        id,
        url: "__WORKSPACE_SYNC_TEST_ORIGIN__/" + id,
        title: id,
        pinned: false,
        position,
        deleted: false,
        modifiedAt: 100,
        modifiedBy: device,
      })),
    };
    markStage("remote-create");
    await controller.apply(document, new Set([tabA, tabB]));
    const tabs = [...win.gBrowser.tabs].filter((tab) =>
      tab.getAttribute("floorpWorkspaceId") === workspace &&
      [tabA, tabB].includes(
        SessionStore.getCustomTabValue(tab, "floorp-workspace-sync-id"),
      )
    );
    assert(tabs.length === 2, "remote tabs created once");
    assert(
      tabs.every((tab) =>
        Number(tab.getAttribute("usercontextid")) === identity.userContextId
      ),
      "remote tabs use receiver's local workspace container",
    );
    assert(
      new Set(
        tabs.map((tab) =>
          SessionStore.getCustomTabValue(tab, "floorp-workspace-sync-id")
        ),
      ).size === 2,
      "stable tab IDs persisted through SessionStore",
    );
    let snapshot = controller.capture(workspace, new Set());
    assert(
      snapshot.tabs.length === 2 && !snapshot.orderChanged,
      "remote apply establishes physical-order baseline",
    );
    const positions = [...win.gBrowser.tabs];
    win.gBrowser.moveTabTo(tabs[1], { tabIndex: positions.indexOf(tabs[0]) });
    snapshot = controller.capture(workspace, new Set());
    assert(snapshot.orderChanged, "actual local tab reorder is detected");
    markStage("receive-reorder");
    await controller.apply(document, new Set());
    assert(
      !controller.capture(workspace, new Set()).orderChanged,
      "receiving remote order does not echo a reorder",
    );
    markStage("duplicate-identity");
    const duplicate = win.gBrowser.addTab(
      "__WORKSPACE_SYNC_TEST_ORIGIN__/duplicate",
      {
        userContextId: identity.userContextId,
        triggeringPrincipal: Services.scriptSecurityManager
          .getSystemPrincipal(),
      },
    );
    duplicate.setAttribute("floorpWorkspaceId", otherWorkspace);
    SessionStore.setCustomTabValue(duplicate, "floorp-workspace-sync-id", tabA);
    SessionStore.setCustomTabValue(
      duplicate,
      "floorp-workspace-sync-owner",
      workspace,
    );
    SessionStore.setCustomTabValue(
      duplicate,
      "floorp-workspace-sync-url",
      "__WORKSPACE_SYNC_TEST_ORIGIN__/duplicate",
    );
    const moved = controller.capture(otherWorkspace, new Set());
    assert(
      moved.tabs.length === 1 && moved.tabs[0].id !== tabA,
      "moving or duplicating a tab to another workspace gets a new global ID",
    );
    markStage("local-close");
    await new Promise((resolve) => win.setTimeout(resolve, 500));
    await api.select(workspace, true);
    const closeTarget = [...win.gBrowser.tabs].find((tab) =>
      SessionStore.getCustomTabValue(tab, "floorp-workspace-sync-id") === tabA
    );
    win.gBrowser.removeTab(closeTarget, { animate: false });
    await new Promise((resolve) => win.setTimeout(resolve, 200));
    await api.capture();
    assert(
      api.isRetired(tabA),
      "local tab close retires its UUID " + JSON.stringify({
        selected: api.isSelected(workspace),
        error: api.errorFor(workspace),
        tabs: controller.capture(workspace, new Set()),
        closed: !closeTarget.isConnected,
        custom: SessionStore.getCustomTabValue(
          closeTarget,
          "floorp-workspace-sync-id",
        ),
      }),
    );
    let closedIndex = -1;
    for (let attempt = 0; attempt < 200; attempt++) {
      closedIndex = SessionStore.getClosedTabDataForWindow(win).findIndex((
        entry,
      ) => entry.state.extData?.["floorp-workspace-sync-id"] === tabA);
      if (closedIndex >= 0) break;
      await new Promise((resolve) => win.setTimeout(resolve, 20));
    }
    assert(
      closedIndex >= 0,
      "SessionStore finished recording the specific closed tab",
    );
    markStage("undo-close");
    const reopened = SessionStore.undoCloseTab(win, closedIndex);
    await new Promise((resolve) => win.setTimeout(resolve, 400));
    const restoredSnapshot = controller.capture(
      reopened.getAttribute("floorpWorkspaceId"),
      new Set(),
    );
    const restoredID = SessionStore.getCustomTabValue(
      reopened,
      "floorp-workspace-sync-id",
    );
    assert(
      restoredID !== tabA &&
        restoredSnapshot.tabs.some((tab) => tab.id === restoredID),
      "native Undo Close assigns a new UUID after extData restoration " +
        JSON.stringify({
          restoredID,
          tabA,
          restoredSnapshot,
          owner: reopened.getAttribute("floorpWorkspaceId"),
          explicit: controller.explicitlyOpened.has(reopened),
          after: controller.openedAfterStartup?.has(reopened),
        }),
    );
    await api.select(workspace, false);
    const menu = win.document.createXULElement("menuitem");
    menu.setAttribute("type", "checkbox");
    menu.setAttribute("autocheck", "false");
    menu.dispatchEvent(new win.Event("command", { bubbles: true }));
    assert(
      !menu.hasAttribute("checked"),
      "checkbox does not toggle ahead of asynchronous selection",
    );
    const fixtureWorkspace = (name) => {
      const id = win.workspacesFuncs.createNoNameWorkspace();
      testingStore.data.set(id, { ...metadata, name });
      return id;
    };
    const open = (id, url) => {
      const tab = win.gBrowser.addTab(url, {
        triggeringPrincipal: Services.scriptSecurityManager
          .getSystemPrincipal(),
      });
      tab.setAttribute("floorpWorkspaceId", id);
      return tab;
    };
    const waitForNavigation = async (tab, url) => {
      const browser = win.gBrowser.getBrowserForTab(tab);
      for (let attempt = 0; attempt < 200; attempt++) {
        if (
          browser.currentURI?.spec === url &&
          !browser.webProgress.isLoadingDocument
        ) return;
        await new Promise((resolve) => win.setTimeout(resolve, 20));
      }
      throw new Error("Regression page did not finish loading");
    };
    const navigate = async (tab, url) => {
      win.gBrowser.getBrowserForTab(tab).loadURI(Services.io.newURI(url), {
        triggeringPrincipal: Services.scriptSecurityManager
          .getSystemPrincipal(),
      });
      await waitForNavigation(tab, url);
    };
    const mustReject = async (promise, message) => {
      let rejected = false;
      try {
        await promise;
      } catch {
        rejected = true;
      }
      assert(rejected, message);
    };
    markStage("incoming-initial");
    const incomingWorkspace = fixtureWorkspace(
      "Incoming navigation regression",
    );
    const originalURL = "__WORKSPACE_SYNC_TEST_ORIGIN__/incoming-original";
    const incomingTab = open(incomingWorkspace, originalURL);
    await waitForNavigation(incomingTab, originalURL);
    const originalSnapshot = controller.capture(incomingWorkspace, new Set());
    const incomingID = originalSnapshot.tabs[0].id;
    const incomingDocument = (url) => ({
      version: 1,
      workspaceId: incomingWorkspace,
      name: "Incoming navigation regression",
      icon: null,
      metadata: { modifiedAt: 300, modifiedBy: device },
      tabs: [{
        id: incomingID,
        url,
        title: "Incoming intended title",
        pinned: false,
        position: 0,
        deleted: false,
        modifiedAt: 300,
        modifiedBy: device,
      }],
    });
    const slowURL = (delay = 1500) =>
      "__WORKSPACE_SYNC_TEST_ORIGIN__/sync-slow?delay=" + delay + "&token=" +
      uuid();
    const remoteURL = slowURL();
    markStage("incoming-slow");
    const receiving = controller.apply(incomingDocument(remoteURL), new Set());
    let received = false;
    receiving.then(() => received = true, () => received = true);
    await new Promise((resolve) => win.setTimeout(resolve, 50));
    const beforeCommit = controller.capture(incomingWorkspace, new Set());
    assert(
      !received &&
        win.gBrowser.getBrowserForTab(incomingTab).currentURI.spec ===
          originalURL &&
        beforeCommit.tabs[0].url === remoteURL &&
        beforeCommit.tabs[0].title === "Incoming intended title",
      "an existing slow remote load retains its URL and title intent before native commit",
    );
    const explicitDuringReceive = open(
      otherWorkspace,
      "__WORKSPACE_SYNC_TEST_ORIGIN__/explicit-open-during-receive",
    );
    assert(
      controller.explicitlyOpened.has(explicitDuringReceive) &&
        controller.openedAfterStartup.has(explicitDuringReceive),
      "real user TabOpen remains explicit while the remote navigation waits",
    );
    await receiving;
    await waitForNavigation(incomingTab, remoteURL);
    markStage("back-after-commit");
    win.gBrowser.getBrowserForTab(incomingTab).goBack();
    await waitForNavigation(incomingTab, originalURL);
    const afterBack = controller.capture(incomingWorkspace, new Set());
    assert(
      afterBack.tabs[0].url === originalURL &&
        afterBack.tabs[0].id === incomingID,
      "native Back to the exact original URL is captured with its stable ID",
    );
    markStage("explicit-original");
    const superseded = controller.apply(
      incomingDocument(slowURL()),
      new Set(),
    );
    superseded.catch(() => {});
    await new Promise((resolve) => win.setTimeout(resolve, 50));
    await navigate(incomingTab, originalURL);
    await superseded;
    assert(
      controller.capture(incomingWorkspace, new Set()).tabs[0].url ===
        originalURL,
      "explicit navigation to the exact pre-apply URL supersedes remote intent successfully",
    );
    const previousURL =
      "__WORKSPACE_SYNC_TEST_ORIGIN__/incoming-history-previous";
    markStage("history-setup");
    await navigate(incomingTab, previousURL);
    await navigate(incomingTab, originalURL);
    markStage("back-during-load");
    const backDuringReceive = controller.apply(
      incomingDocument(slowURL()),
      new Set(),
    );
    backDuringReceive.catch(() => {});
    await new Promise((resolve) => win.setTimeout(resolve, 50));
    win.gBrowser.getBrowserForTab(incomingTab).goBack();
    await waitForNavigation(incomingTab, previousURL);
    await backDuringReceive;
    assert(
      controller.capture(incomingWorkspace, new Set()).tabs[0].url ===
        previousURL,
      "native history Back during a slow incoming load preserves the actual previous URL",
    );
    markStage("no-content");
    await navigate(incomingTab, originalURL);
    await mustReject(
      controller.apply(
        incomingDocument(
          "__WORKSPACE_SYNC_TEST_ORIGIN__/sync-no-content",
        ),
        new Set(),
      ),
      "a successful HTTP response without a document commit rejects the incoming apply",
    );
    markStage("account-abort");
    const navigationAbort = new AbortController();
    const aborted = controller.apply(
      incomingDocument(slowURL()),
      new Set(),
      navigationAbort.signal,
    );
    const abortedResult = mustReject(aborted, "aborted incoming load rejects");
    await new Promise((resolve) => win.setTimeout(resolve, 50));
    navigationAbort.abort();
    await abortedResult;
    await new Promise((resolve) => win.setTimeout(resolve, 1600));
    assert(
      controller.incomingNavigations.size === 0 &&
        win.gBrowser.getBrowserForTab(incomingTab).currentURI.spec ===
          originalURL,
      "abort clears the transient intent and stops its owned load before later commit",
    );
    const withObservedBrowserMethod = async (
      browser,
      key,
      observe,
      operation,
    ) => {
      const descriptor = Object.getOwnPropertyDescriptor(browser, key);
      const original = browser[key];
      browser[key] = function (...args) {
        observe(...args);
        return original.apply(this, args);
      };
      try {
        return await operation();
      } finally {
        if (descriptor) Object.defineProperty(browser, key, descriptor);
        else delete browser[key];
      }
    };
    const withShortSyncDeadline = async (operation) => {
      const descriptor = Object.getOwnPropertyDescriptor(win, "setTimeout");
      const original = win.setTimeout;
      let deadlines = 0;
      win.setTimeout = function (callback, delay, ...args) {
        if (delay === 30_000) {
          deadlines++;
          delay = 100;
        }
        return original.call(this, callback, delay, ...args);
      };
      try {
        await operation();
        assert(
          deadlines > 0,
          "the production 30-second Sync wait was exercised",
        );
      } finally {
        if (descriptor) Object.defineProperty(win, "setTimeout", descriptor);
        else delete win.setTimeout;
      }
    };
    markStage("wait-expiry");
    const incomingBrowser = win.gBrowser.getBrowserForTab(incomingTab);
    const retainedURL = slowURL(400);
    let retainedStarts = 0;
    let retainedStops = 0;
    await withObservedBrowserMethod(
      incomingBrowser,
      "loadURI",
      (uri) => {
        if (uri.spec === retainedURL) retainedStarts++;
      },
      () =>
        withObservedBrowserMethod(
          incomingBrowser,
          "stop",
          () => retainedStops++,
          async () => {
            await withShortSyncDeadline(() =>
              mustReject(
                controller.apply(incomingDocument(retainedURL), new Set()),
                "Sync wait expiry rejects without declaring a native navigation failure",
              )
            );
            const retained = controller.capture(incomingWorkspace, new Set());
            assert(
              incomingBrowser.currentURI.spec === originalURL &&
                retained.tabs[0].url === retainedURL &&
                retained.tabs[0].title === "Incoming intended title" &&
                retainedStarts === 1 && retainedStops === 0,
              "an expired Sync wait retains the live navigation and URL/title intent",
            );
            markStage("retained-retry");
            await controller.apply(incomingDocument(retainedURL), new Set());
            await waitForNavigation(incomingTab, retainedURL);
            assert(
              retainedStarts === 1 && retainedStops === 0 &&
                !controller.incomingNavigations.has(incomingTab) &&
                SessionStore.getCustomTabValue(
                    incomingTab,
                    "floorp-workspace-sync-id",
                  ) === incomingID,
              "same-target retry reuses one native load and late commit releases intent with the stable ID",
            );
            markStage("retained-replace");
            await withShortSyncDeadline(() =>
              mustReject(
                controller.apply(incomingDocument(slowURL(400)), new Set()),
                "the replacement regression reaches the retained-navigation state",
              )
            );
            await controller.apply(incomingDocument(retainedURL), new Set());
            await new Promise((resolve) => win.setTimeout(resolve, 450));
            assert(
              retainedStops === 1 &&
                incomingBrowser.currentURI.spec === retainedURL &&
                !controller.incomingNavigations.has(incomingTab),
              "a newer remote target equal to currentURI stops the older retained load before it can commit",
            );
          },
        ),
    );
    markStage("sibling");
    await navigate(incomingTab, originalURL);
    const siblingOriginal =
      "__WORKSPACE_SYNC_TEST_ORIGIN__/incoming-sibling-original";
    const siblingTab = open(incomingWorkspace, siblingOriginal);
    await waitForNavigation(siblingTab, siblingOriginal);
    const siblingID =
      controller.capture(incomingWorkspace, new Set()).tabs.find((tab) =>
        tab.url === siblingOriginal
      ).id;
    const siblingURL = slowURL(400);
    const siblingBrowser = win.gBrowser.getBrowserForTab(siblingTab);
    const siblings = incomingDocument(
      "__WORKSPACE_SYNC_TEST_ORIGIN__/sync-no-content",
    );
    siblings.tabs.push({
      ...siblings.tabs[0],
      id: siblingID,
      url: siblingURL,
      title: "Sibling intended title",
      position: 1,
    });
    let siblingStops = 0;
    await withObservedBrowserMethod(
      siblingBrowser,
      "stop",
      () => siblingStops++,
      async () => {
        await mustReject(
          controller.apply(siblings, new Set()),
          "one HTTP 204 rejects the batch apply",
        );
        const siblingPending = controller.capture(incomingWorkspace, new Set())
          .tabs.find((tab) => tab.id === siblingID);
        assert(
          siblingStops === 0 &&
            siblingBrowser.currentURI.spec === siblingOriginal &&
            siblingPending?.url === siblingURL &&
            siblingPending.title === "Sibling intended title",
          "a failed tab does not stop or clear a sibling's pending remote URL/title intent",
        );
        await waitForNavigation(siblingTab, siblingURL);
        assert(
          siblingStops === 0 &&
            !controller.incomingNavigations.has(siblingTab) &&
            controller.capture(incomingWorkspace, new Set()).tabs.find((tab) =>
                tab.id === siblingID
              )?.url === siblingURL,
          "the sibling commits normally after its batch's other tab failed",
        );
      },
    );
    markStage("retry-blank");
    const retryWorkspace = fixtureWorkspace("Uncommitted incoming retry");
    const retryID = uuid();
    const retryURL = "__WORKSPACE_SYNC_TEST_ORIGIN__/sync-no-content";
    const retryDocument = {
      ...incomingDocument(retryURL),
      workspaceId: retryWorkspace,
      tabs: [{ ...incomingDocument(retryURL).tabs[0], id: retryID }],
    };
    await mustReject(
      controller.apply(retryDocument, new Set([retryID])),
      "a newly created HTTP 204 tab rejects its first apply",
    );
    const retryTab = [...win.gBrowser.tabs].find((tab) =>
      SessionStore.getCustomTabValue(tab, "floorp-workspace-sync-id") ===
        retryID
    );
    assert(
      retryTab && win.gBrowser.getBrowserForTab(retryTab).currentURI.spec ===
          "about:blank",
      "the new no-content tab has not committed a document",
    );
    markStage("pending-session-privacy");
    {
      // Only the isolated adapter sees these synthetic annotations. Neither
      // SessionStore nor a live Sync account receives the modified state.
      const store = controller.sessionStore;
      const core = uuid();
      const local = uuid();
      const focused = retryURL + "?focused";
      let reads = 0;
      let captured;
      try {
        controller.sessionStore = {
          getCustomTabValue: store.getCustomTabValue.bind(store),
          setCustomTabValue: store.setCustomTabValue.bind(store),
          getTabState(tab) {
            const raw = store.getTabState(tab);
            if (tab !== retryTab) return raw;
            const state = JSON.parse(raw);
            reads++;
            return JSON.stringify({
              ...state,
              index: 1,
              entries: [{ url: focused }, { url: retryURL }],
              extData: {
                ...state.extData,
                "floorp-core-tab-id": "v1:" + core,
                "unknown-local-annotation": local,
              },
            });
          },
        };
        captured = controller.capture(retryWorkspace, new Set());
      } finally {
        controller.sessionStore = store;
      }
      assert(
        reads === 1 && captured.tabs.length === 1 &&
          captured.tabs[0].id === retryID && captured.tabs[0].url === focused,
        "pending tab contributes its focused history URL and Sync identity",
      );
      const { updateWorkspaceSyncDocument, WORKSPACE_SYNC_V2_COLLECTION } =
        ChromeUtils.importESModule(
          "resource://floorp-workspace-sync-validation/model.sys.mjs",
        );
      const doc = updateWorkspaceSyncDocument(null, captured, device, 100);
      const outgoing = new FloorpWorkspaceRecord(
        WORKSPACE_SYNC_V2_COLLECTION,
        retryID,
      );
      outgoing.entity = workspaceTabRecord(retryWorkspace, doc.tabs[0]);
      const metadata = workspaceMetadataRecord(doc);
      const serialized = JSON.stringify([
        captured,
        doc,
        metadata,
        outgoing.cleartext,
      ]);
      assert(
        [
          "extData",
          "floorp-core-tab-id",
          core,
          "unknown-local-annotation",
          local,
        ]
          .every((value) => !serialized.includes(value)),
        "no local tab keys or values in capture, model or outgoing records",
      );
      const { BulkKeyBundle } = ChromeUtils.importESModule(
        "resource://services-sync/keys.sys.mjs",
      );
      const key = new BulkKeyBundle(WORKSPACE_SYNC_V2_COLLECTION);
      await key.generateRandom();
      const before = JSON.stringify(outgoing.cleartext);
      await outgoing.encrypt(key);
      assert(
        outgoing.ciphertext && outgoing.cleartext === null,
        "native Sync encryption",
      );
      await outgoing.decrypt(key);
      assert(
        JSON.stringify(outgoing.cleartext) === before &&
          outgoing.entity.tab.id === retryID &&
          outgoing.entity.tab.url === focused &&
          outgoing.entity.tab.pinned === retryTab.hasAttribute("pinned") &&
          metadata.workspaceId === retryWorkspace,
        "native record round trip retains the public tab fields",
      );
    }
    markStage("retry-no-content");
    await mustReject(
      controller.apply(retryDocument, new Set()),
      "a failed uncommitted tab remains retryable rather than being acknowledged as an internal page",
    );
    markStage("explicit-blank");
    await navigate(retryTab, "about:blank");
    for (let attempt = 0; attempt < 200; attempt++) {
      if (
        SessionStore.getCustomTabValue(
          retryTab,
          "floorp-workspace-sync-url",
        ) ===
          ""
      ) break;
      await new Promise((resolve) => win.setTimeout(resolve, 20));
    }
    assert(
      SessionStore.getCustomTabValue(retryTab, "floorp-workspace-sync-url") ===
        "",
      "explicit internal navigation clears the failed retry target before apply",
    );
    await controller.apply(retryDocument, new Set());
    assert(
      win.gBrowser.getBrowserForTab(retryTab).currentURI.spec ===
          "about:blank" &&
        SessionStore.getCustomTabValue(
            retryTab,
            "floorp-workspace-sync-url",
          ) === "",
      "explicit internal navigation after failure abandons the old retry target",
    );
    markStage("abort-first-load");
    const interruptedWorkspace = fixtureWorkspace("Interrupted incoming retry");
    const interruptedID = uuid();
    const interruptedURL = slowURL(400);
    const interruptedDocument = {
      ...incomingDocument(interruptedURL),
      workspaceId: interruptedWorkspace,
      tabs: [{
        ...incomingDocument(interruptedURL).tabs[0],
        id: interruptedID,
      }],
    };
    const firstSignal = new win.AbortController();
    const interrupted = controller.apply(
      interruptedDocument,
      new Set([interruptedID]),
      firstSignal.signal,
    );
    const interruptedTab = [...win.gBrowser.tabs].find((tab) =>
      SessionStore.getCustomTabValue(tab, "floorp-workspace-sync-id") ===
        interruptedID
    );
    firstSignal.abort();
    await mustReject(
      interrupted,
      "cancelling before first commit rejects the incoming tab apply",
    );
    assert(
      interruptedTab &&
        win.gBrowser.getBrowserForTab(interruptedTab).currentURI.spec ===
          "about:blank",
      "the interrupted incoming tab remains at its initial document",
    );
    markStage("retry-first-load");
    const nextSignal = new win.AbortController();
    await controller.apply(
      interruptedDocument,
      new Set(),
      nextSignal.signal,
    );
    await waitForNavigation(interruptedTab, interruptedURL);
    assert(
      [...win.gBrowser.tabs].filter((tab) =>
            SessionStore.getCustomTabValue(tab, "floorp-workspace-sync-id") ===
              interruptedID
          ).length === 1 &&
        SessionStore.getCustomTabValue(
            interruptedTab,
            "floorp-workspace-sync-url",
          ) === "",
      "retry after interruption commits in the original tab and clears its pending target",
    );
    markStage("old-page-history");
    const historyTarget = slowURL(2000);
    const historyNoiseURL =
      "__WORKSPACE_SYNC_TEST_ORIGIN__/sync-history-noise?target=" +
      encodeURIComponent(historyTarget);
    win.workspacesFuncs.changeWorkspace(incomingWorkspace);
    win.gBrowser.selectedTab = incomingTab;
    await navigate(incomingTab, historyNoiseURL);
    const historyEvents = [];
    const historyProgress = {
      onLocationChange(browser, progress, _request, location, flags) {
        if (
          browser === incomingBrowser && progress.isTopLevel &&
          (flags & Ci.nsIWebProgressListener.LOCATION_CHANGE_SAME_DOCUMENT)
        ) {
          historyEvents.push({
            url: location.spec,
            loadType: progress.loadType,
          });
        }
      },
    };
    win.gBrowser.addTabsProgressListener(historyProgress);
    const historyApply = controller.apply(
      incomingDocument(historyTarget),
      new Set(),
    );
    let historySettled = false;
    historyApply.then(() => historySettled = true, () => historySettled = true);
    try {
      for (
        let attempt = 0;
        attempt < 75 && historyEvents.length < 3;
        attempt++
      ) {
        await new Promise((resolve) => win.setTimeout(resolve, 20));
      }
    } finally {
      win.gBrowser.removeTabsProgressListener(historyProgress);
    }
    const historyIntent = controller.incomingNavigations.get(incomingTab);
    const historyCaptured = controller.capture(incomingWorkspace, new Set())
      .tabs.find((tab) => tab.id === incomingID);
    assert(
      historyEvents.length >= 3 &&
        historyEvents.every((event) =>
          event.loadType & Ci.nsIDocShell.LOAD_CMD_PUSHSTATE
        ) &&
        incomingBrowser.currentURI.spec === historyTarget &&
        !historySettled && historyIntent &&
        historyCaptured?.url === historyTarget &&
        historyCaptured.title === "Incoming intended title",
      "old-page pushState and replaceState do not release a still-loading incoming URL: " +
        JSON.stringify({
          uri: incomingBrowser.currentURI.spec,
          intent: historyIntent?.url,
          captured: historyCaptured,
          target: historyTarget,
          events: historyEvents,
        }),
    );
    await historyApply;
    await waitForNavigation(incomingTab, historyTarget);
    markStage("fragment-back");
    const sameDocumentPrevious = historyTarget + "#previous";
    await navigate(incomingTab, sameDocumentPrevious);
    await navigate(incomingTab, historyTarget + "#current");
    const sameDocumentApply = controller.apply(
      incomingDocument(slowURL(400)),
      new Set(),
    );
    sameDocumentApply.catch(() => {});
    await new Promise((resolve) => win.setTimeout(resolve, 50));
    incomingBrowser.goBack();
    await sameDocumentApply;
    await waitForNavigation(incomingTab, sameDocumentPrevious);
    assert(
      !controller.incomingNavigations.has(incomingTab) &&
        controller.capture(incomingWorkspace, new Set()).tabs.find((tab) =>
            tab.id === incomingID
          )?.url === sameDocumentPrevious,
      "same-document Back supersedes a pending incoming URL and remains capturable",
    );
    markStage("canonical-retry");
    const canonicalTarget = slowURL(400);
    const rawTarget = canonicalTarget.replace("http:", "HTTP:");
    let canonicalStarts = 0;
    let canonicalStops = 0;
    await withObservedBrowserMethod(
      incomingBrowser,
      "loadURI",
      (uri) => {
        if (uri.spec === canonicalTarget) canonicalStarts++;
      },
      () =>
        withObservedBrowserMethod(
          incomingBrowser,
          "stop",
          () => canonicalStops++,
          async () => {
            await withShortSyncDeadline(() =>
              mustReject(
                controller.apply(incomingDocument(rawTarget), new Set()),
                "noncanonical URL reaches a pending native load",
              )
            );
            await controller.apply(incomingDocument(rawTarget), new Set());
            await waitForNavigation(incomingTab, canonicalTarget);
            assert(
              canonicalStarts === 1 && canonicalStops === 0,
              "retry compares canonical URL specs and preserves the original load",
            );
          },
        ),
    );
    markStage("fragment-commit");
    const sameDocumentTarget = canonicalTarget + "#incoming-fragment";
    await controller.apply(incomingDocument(sameDocumentTarget), new Set());
    assert(
      incomingBrowser.currentURI.spec === sameDocumentTarget &&
        !controller.incomingNavigations.has(incomingTab),
      "an incoming same-document URL commits through native normal load semantics",
    );
    markStage("internal-navigation");
    const safeWorkspace = fixtureWorkspace("Internal navigation regression");
    const safeURL = "__WORKSPACE_SYNC_TEST_ORIGIN__/safe";
    const safeTab = open(safeWorkspace, safeURL);
    await navigate(safeTab, safeURL);
    safeTab.setAttribute("label", "Public title");
    await api.select(safeWorkspace, true);
    const safeID = SessionStore.getCustomTabValue(
      safeTab,
      "floorp-workspace-sync-id",
    );
    const safeRecord = api.getSyncedTab(safeWorkspace, safeID);
    assert(
      safeRecord && safeRecord.url === safeURL,
      "public record captured before internal navigation",
    );
    for (const internalURL of ["about:blank", "about:preferences#privacy"]) {
      await navigate(safeTab, internalURL);
      safeTab.setAttribute("label", "PRIVATE INTERNAL TITLE");
      win.gBrowser.pinTab(safeTab);
      await api.capture();
      const retained = api.getSyncedTab(safeWorkspace, safeID);
      assert(
        !api.isRetired(safeID) && retained?.url === safeURL &&
          retained.title === safeRecord.title &&
          retained.pinned === safeRecord.pinned,
        "internal navigation retains the public record without leaking its title or retiring its ID",
      );
      await controller.apply({
        version: 1,
        workspaceId: safeWorkspace,
        name: "Internal navigation regression",
        icon: null,
        metadata: { modifiedAt: 200, modifiedBy: device },
        tabs: [{
          ...safeRecord,
          deleted: false,
          position: 0,
          modifiedAt: 200,
          modifiedBy: device,
        }],
      }, new Set());
      assert(
        win.gBrowser.getBrowserForTab(safeTab).currentURI.spec ===
            internalURL &&
          safeTab.hasAttribute("pinned"),
        "incoming apply preserves a local internal page and pin state",
      );
    }
    markStage("return-to-public");
    const resumedURL = "__WORKSPACE_SYNC_TEST_ORIGIN__/resumed";
    await navigate(safeTab, resumedURL);
    safeTab.setAttribute("label", "Public resumed title");
    await api.capture();
    assert(
      SessionStore.getCustomTabValue(safeTab, "floorp-workspace-sync-id") ===
          safeID &&
        api.getSyncedTab(safeWorkspace, safeID)?.url === resumedURL,
      "returning to a public page resumes Sync with the same stable ID",
    );

    markStage("workspace-move");
    const moveSource = fixtureWorkspace("Move source regression");
    const moveDestination = fixtureWorkspace("Move destination regression");
    const moving = open(moveSource, "__WORKSPACE_SYNC_TEST_ORIGIN__/moving");
    await navigate(moving, "__WORKSPACE_SYNC_TEST_ORIGIN__/moving");
    await api.select(moveSource, true);
    await api.select(moveDestination, true);
    await api.capture();
    const oldMoveID = SessionStore.getCustomTabValue(
      moving,
      "floorp-workspace-sync-id",
    );
    moving.setAttribute("floorpWorkspaceId", moveDestination);
    await api.capture();
    const newMoveID = SessionStore.getCustomTabValue(
      moving,
      "floorp-workspace-sync-id",
    );
    assert(
      api.isRetired(oldMoveID) && newMoveID !== oldMoveID &&
        api.getSyncedTab(moveDestination, newMoveID)?.url ===
          "__WORKSPACE_SYNC_TEST_ORIGIN__/moving",
      "source-first capture gives a moved physical tab a new live destination ID",
    );

    markStage("private-deletion");
    const privateDeletion = fixtureWorkspace(
      "Private metadata deletion regression",
    );
    await api.select(privateDeletion, true);
    const privateController = Object.create(WorkspacesSyncController.prototype);
    privateController.window = win;
    privateController.api = api;
    privateController.privateWindow = true;
    await privateController.deleteWorkspace(privateDeletion);
    assert(
      api.isRetired(privateDeletion) && !api.isSelected(privateDeletion),
      "profile-wide deletion from a private controller sends only the workspace tombstone",
    );
    markStage("retired-provider");
    assert(
      controller.tabIds(moveDestination).includes(newMoveID),
      "active destination ID",
    );
    dispose();
    dispose = () => {};
    for (
      const read of [
        () => controller.tabIds(moveDestination),
        () => controller.containerTabIds([0]),
        () => controller.capture(moveDestination, new Set()),
      ]
    ) {
      let reason;
      try {
        read();
      } catch (error) {
        reason = error.message;
      }
      assert(
        reason === "Workspace window is shutting down",
        "retired observation rejected",
      );
    }
    assert(
      await controller.deleteWorkspace(moveDestination).then(
        () => false,
        () => true,
      ) &&
        api.isSelected(moveDestination) && !api.isRetired(newMoveID),
      "retired provider cannot forward a deletion",
    );
    return {
      passed: true,
      historyLocationEvidence: historyEvents,
      cases: [
        "native tab creation and local container",
        "SessionStore stable IDs",
        "local reorder detection and receive baseline",
        "global ID regeneration on workspace move",
        "checkbox state ownership",
        "native Undo Close after SessionStore restoration",
        "internal navigation preserves public records and private titles",
        "incoming apply preserves local internal pages and pin state",
        "return to a public page retains its stable ID",
        "source-first workspace move replaces a retired ID",
        "private-window profile-wide metadata deletion",
        "retired provider refuses ID and container reads, capture, and deletion",
        "slow existing-tab remote navigation preserves URL and title before commit",
        "native Back and explicit same-original-URL navigation clear remote intent",
        "HTTP 204 without commit rejects instead of claiming applied",
        "account abort stops pending navigation and releases its intent",
        "native Back during slow incoming navigation preserves history intent",
        "real user TabOpen remains explicit during a pending remote apply",
        "Sync wait expiry preserves live navigation; same-target retry and newer-target replacement respect intent",
        "HTTP 204 in one tab preserves a slow sibling through its eventual native commit",
        "pending tab Sync records exclude Core identity and unknown session annotations",
        "new HTTP 204 tabs remain retryable until explicit internal navigation",
        "new incoming tabs interrupted before first commit recover in place on retry",
        "old-page same-document history activity preserves a still-pending incoming target",
        "noncanonical equivalent remote URL retries reuse one native load",
        "incoming same-document URLs complete without a network document load",
        "native same-document Back supersedes a pending remote load",
      ],
    };
  } finally {
    try {
      dispose();
    } catch (error) {
      console.error(error);
    }
    for (const tab of [...win.gBrowser.tabs]) {
      if (!originalTabs.has(tab)) {
        win.gBrowser.removeTab(tab, { animate: false });
      }
    }
    ContextualIdentityService.remove(identity.userContextId);
  }
}
