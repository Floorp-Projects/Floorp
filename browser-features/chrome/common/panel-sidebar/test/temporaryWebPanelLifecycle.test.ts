// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";
import {
  isPanelSidebarEnabled,
  panelSidebarData,
  selectedPanelId,
  setIsPanelSidebarEnabled,
  setPanelSidebarData,
} from "../data/data.ts";
import { PanelNavigator } from "../panel-navigator.ts";
import {
  defaultTemporaryWebPanelConfig,
  TEMPORARY_WEB_PANEL_BROWSER_IDS_SHARED_KEY,
  TEMPORARY_WEB_PANEL_PREF_NAME,
} from "#modules/common/temporary-web-panel-types.ts";
import {
  saveTemporaryWebPanelConfig,
  temporaryWebPanelConfig,
} from "../temporary/config.ts";
import { getTemporaryWebPanelRegistry } from "../temporary/runtime.ts";
import { getWebPanelContentBrowser } from "../utils/web-panel-browser.ts";
import { ContextMenuUtils } from "#features-chrome/utils/context-menu.tsx";
import type { Panel } from "../utils/type.ts";

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for temporary web panel: ${label}`);
}

function temporaryIds(): (string | null)[] {
  const controller = PanelNavigator.gPanelSidebar;
  return [controller?.temporaryPanelInstance()?.id ?? null];
}

async function testCreateReplaceAndClose(): Promise<void> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");
  assert(isPanelSidebarEnabled(), "panel sidebar must be enabled");

  assertEquals(
    await controller.openTemporaryPanelFromUrl(
      "https://example.com/",
      "link",
      0,
    ),
    true,
    "URL input should open a temporary panel",
  );
  const firstId = controller.temporaryPanelInstance()?.id;
  assert(firstId, "temporary instance should exist");
  assertEquals(
    selectedPanelId(),
    firstId,
    "temporary panel should be selected",
  );
  await waitFor(
    () => !!getWebPanelContentBrowser(firstId)?.browserId,
    "first content browser",
  );
  const firstBrowserId = getWebPanelContentBrowser(firstId)?.browserId;
  assert(firstBrowserId, "first browserId should exist");
  const outerBrowser = document.getElementById(`sidebar-panel-${firstId}`);
  const childWindow = (outerBrowser as XULElement | null)?.browsingContext
    ?.associatedWindow as
      | (Window & {
        bmsLoadedURI?: string;
        floorpWebPanelWindow?: boolean;
      })
      | undefined;
  await waitFor(
    () =>
      getTemporaryWebPanelRegistry().getPanelIdForBrowserId(firstBrowserId!) ===
        firstId,
    "browserId registration",
  );
  assert(
    childWindow?.floorpWebPanelWindow,
    "embedded browser.xhtml should initialize as a web panel child",
  );
  assert(
    (Services.ppmm.sharedData.get(
      TEMPORARY_WEB_PANEL_BROWSER_IDS_SHARED_KEY,
    ) as number[] | undefined)?.includes(firstBrowserId!),
    "browserId should be published to content processes",
  );

  assertEquals(
    await controller.openTemporaryPanelFromUrl(
      "https://example.org/",
      "link",
      0,
    ),
    true,
    "second input should replace the first panel",
  );
  const secondId = controller.temporaryPanelInstance()?.id;
  assert(secondId, "replacement instance should exist");
  assert(secondId !== firstId, "replacement should have a new runtime id");
  assertEquals(
    getTemporaryWebPanelRegistry().get(firstId),
    null,
    "replaced instance should be removed from the runtime registry",
  );

  controller.closePanel();
  await waitFor(
    () => !controller.temporaryPanelInstance(),
    "temporary instance destruction",
  );
  assertEquals(
    temporaryIds()[0],
    null,
    "closing the sidebar should destroy the temporary instance",
  );
  assertEquals(
    document.getElementById(secondId!),
    null,
    "temporary icon should disappear",
  );
}

async function testSwitchingAwayKeepsInstanceUntilSidebarCloses(): Promise<
  void
> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");
  const panels = panelSidebarData();
  const normalPanel: Panel = {
    id: "temporary-webpanel-lifecycle-normal-panel",
    type: "web",
    width: 400,
    url: "about:blank",
    icon: undefined,
    userContextId: 0,
    zoomLevel: undefined,
    userAgent: undefined,
    extensionId: undefined,
  };
  setPanelSidebarData([...panels, normalPanel]);
  try {
    assertEquals(
      await controller.openTemporaryPanelFromUrl(
        "https://example.com/",
        "link",
        0,
      ),
      true,
      "temporary panel should open",
    );
    const temporaryId = controller.temporaryPanelInstance()?.id;
    assert(temporaryId, "temporary instance should exist");

    controller.openPanel(normalPanel.id);
    assertEquals(selectedPanelId(), normalPanel.id, "normal panel is selected");
    assertEquals(
      controller.temporaryPanelInstance()?.id,
      temporaryId,
      "switching away must not destroy the temporary instance",
    );

    controller.closePanel();
    await waitFor(
      () => !controller.temporaryPanelInstance(),
      "destruction after closing another panel",
    );
    assertEquals(
      controller.temporaryPanelInstance(),
      null,
      "closing the sidebar after switching away should destroy it",
    );
  } finally {
    controller.unloadPanel(normalPanel.id);
    setPanelSidebarData(panels);
  }
}

function startWindowCloseServer(): { port: number; close: () => void } {
  const server = Cc["@mozilla.org/network/server-socket;1"].createInstance(
    Ci.nsIServerSocket,
  );
  server.init(-1, true, -1);
  server.asyncListen({
    onSocketAccepted(
      _socket: nsIServerSocket,
      transport: nsISocketTransport,
    ): void {
      const stream = transport.openInputStream(0, 0, 0);
      const input = stream.QueryInterface(Ci.nsIAsyncInputStream);
      const reader = Cc["@mozilla.org/scriptableinputstream;1"].createInstance(
        Ci.nsIScriptableInputStream,
      );
      reader.init(input);
      let request = "";
      const callback = {
        onInputStreamReady(): void {
          const available = input.available();
          if (!available) return;
          request += reader.read(available);
          if (!request.includes("\r\n\r\n")) {
            input.asyncWait(callback, 0, 0, Services.tm.currentThread);
            return;
          }
          const body = "<!doctype html><script>" +
            "addEventListener('load',()=>setTimeout(()=>window.close(),50));" +
            "</script><title>close</title>";
          const reply =
            `HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
          const output = transport.openOutputStream(0, 0, 0);
          output.write(reply, reply.length);
          output.close();
        },
      };
      input.asyncWait(callback, 0, 0, Services.tm.currentThread);
    },
    onStopListening(): void {},
  });
  return { port: server.port, close: () => server.close() };
}

async function testWindowCloseDestroysTemporaryPanel(): Promise<void> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");
  const server = startWindowCloseServer();
  try {
    const url = `http://127.0.0.1:${server.port}/close`;
    assertEquals(
      await controller.openTemporaryPanelFromUrl(url, "link", 0),
      true,
      "window.close fixture should open in a temporary panel",
    );
    const id = controller.temporaryPanelInstance()?.id;
    assert(id, "temporary instance should exist before window.close");
    await waitFor(
      () => !!getWebPanelContentBrowser(id)?.browserId,
      "window.close fixture browser",
    );
    await waitFor(
      () => !controller.temporaryPanelInstance(),
      "window.close destruction",
    );
    assertEquals(
      getTemporaryWebPanelRegistry().get(id),
      null,
      "window.close should remove the runtime instance",
    );
  } finally {
    server.close();
    controller.destroyTemporaryPanel();
  }
}

function writeClipboardText(value: string): void {
  const transferable = Cc["@mozilla.org/widget/transferable;1"].createInstance(
    Ci.nsITransferable,
  );
  transferable.init(globalThis.docShell?.QueryInterface?.(Ci.nsILoadContext));
  const string = Cc["@mozilla.org/supports-string;1"].createInstance(
    Ci.nsISupportsString,
  );
  string.data = value;
  transferable.addDataFlavor("text/plain");
  transferable.setTransferData("text/plain", string);
  Services.clipboard.setData(
    transferable,
    null,
    Ci.nsIClipboard.kGlobalClipboard,
  );
}

async function flushContextMenuVisibility(): Promise<void> {
  ContextMenuUtils.onPopupShowing();
  await new Promise((resolve) => setTimeout(resolve, 30));
}

async function testLauncherAndContentMenuEntries(): Promise<void> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");

  const openLink = document.getElementById("context-openlink") as
    | XULElement
    | null;
  const temporaryLink = document.getElementById(
    "floorp-open-link-in-temporary-webpanel",
  ) as XULElement | null;
  const temporaryPlainLink = document.getElementById(
    "floorp-open-selected-url-in-temporary-webpanel",
  ) as XULElement | null;
  const temporarySearch = document.getElementById(
    "floorp-search-selection-in-temporary-webpanel",
  ) as XULElement | null;
  assert(openLink, "native open-link menu item should exist");
  assert(temporaryLink, "temporary link menu item should be installed");
  assert(
    temporaryPlainLink,
    "temporary plaintext URL item should be installed",
  );
  assert(temporarySearch, "temporary search item should be installed");

  const originalHidden = openLink!.hidden;
  try {
    openLink!.hidden = false;
    await flushContextMenuVisibility();
    assertEquals(
      temporaryLink!.hidden,
      false,
      "temporary link item should mirror the native link item",
    );
    openLink!.hidden = true;
    await flushContextMenuVisibility();
    assertEquals(
      temporaryLink!.hidden,
      true,
      "temporary link item should hide with the native link item",
    );
  } finally {
    openLink!.hidden = originalHidden;
    await flushContextMenuVisibility();
  }

  assert(
    document.getElementById("temporaryWebpanelOpenCurrentPageMenu"),
    "current-page launcher item should exist",
  );
  const clipboardItem = document.getElementById(
    "temporaryWebpanelOpenClipboardMenu",
  ) as XULElement | null;
  assert(clipboardItem, "clipboard launcher item should exist");
  writeClipboardText("https://example.com/clipboard-input");
  clipboardItem!.dispatchEvent(
    new Event("command", { bubbles: true, cancelable: true }),
  );
  await waitFor(
    () =>
      controller.temporaryPanelInstance()?.url ===
        "https://example.com/clipboard-input",
    "clipboard launcher opens a temporary panel",
  );
  assertEquals(
    controller.temporaryPanelInstance()?.source,
    "clipboard-url",
    "clipboard URL should use the URL pipeline",
  );
  controller.destroyTemporaryPanel();
}

async function testCustomQueryTemplate(): Promise<void> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");
  saveTemporaryWebPanelConfig({
    ...temporaryWebPanelConfig(),
    query: {
      mode: "custom",
      engineId: null,
      template: "https://search.example/?q={queryEncoded}",
    },
  });
  await waitFor(
    () => temporaryWebPanelConfig().query.mode === "custom",
    "query template preference observer",
  );

  assertEquals(
    await controller.openTemporaryPanelFromText("hello temporary panel", 0),
    true,
    "custom query template should open a search result",
  );
  const instance = controller.temporaryPanelInstance();
  assertEquals(
    instance?.url,
    "https://search.example/?q=hello%20temporary%20panel",
    "query template should encode only when requested",
  );
  assertEquals(instance?.source, "text", "query input should use text source");
  controller.destroyTemporaryPanel();

  saveTemporaryWebPanelConfig({
    ...temporaryWebPanelConfig(),
    query: structuredClone(defaultTemporaryWebPanelConfig.query),
  });
}

interface TestSearchEngine {
  id?: string;
  identifier?: string;
  getSubmission(query: string, type?: string): { uri: nsIURI };
}

async function testSpecificSearchEngine(): Promise<void> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");
  const { SearchService } = ChromeUtils.importESModule(
    "moz-src:///toolkit/components/search/SearchService.sys.mjs",
  ) as {
    SearchService: {
      init(): Promise<void>;
      getVisibleEngines(): Promise<TestSearchEngine[]>;
    };
  };
  await SearchService.init();
  const engine = (await SearchService.getVisibleEngines())[0];
  assert(engine, "test browser should have at least one search engine");
  const engineId = engine.id ?? engine.identifier;
  assert(engineId, "test search engine should expose an id or identifier");

  saveTemporaryWebPanelConfig({
    ...temporaryWebPanelConfig(),
    query: {
      mode: "engine",
      engineId,
      template: "",
    },
  });
  await waitFor(
    () => temporaryWebPanelConfig().query.mode === "engine",
    "specific engine preference observer",
  );
  assertEquals(
    await controller.openTemporaryPanelFromText("engine selection", 0),
    true,
    "specific search engine should open a search result",
  );
  assertEquals(
    controller.temporaryPanelInstance()?.url,
    engine.getSubmission("engine selection", "text/html").uri.spec,
    "specific engine submission URL should be used",
  );
  controller.destroyTemporaryPanel();

  saveTemporaryWebPanelConfig({
    ...temporaryWebPanelConfig(),
    query: structuredClone(defaultTemporaryWebPanelConfig.query),
  });
}

async function testDisablementGuardsAndDestruction(): Promise<void> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");

  assertEquals(
    controller.openTemporaryPanelFromUrl("https://example.com/", "link", 0),
    true,
    "temporary panel should open before disablement",
  );
  assert(controller.temporaryPanelInstance(), "instance should exist");
  saveTemporaryWebPanelConfig({
    ...temporaryWebPanelConfig(),
    enabled: false,
  });
  await waitFor(
    () => !controller.temporaryPanelInstance(),
    "disabling the feature destroys the active instance",
  );

  saveTemporaryWebPanelConfig({
    ...temporaryWebPanelConfig(),
    enabled: true,
  });
  await waitFor(
    () => temporaryWebPanelConfig().enabled,
    "temporary panel re-enablement",
  );

  setIsPanelSidebarEnabled(false);
  await waitFor(
    () => !isPanelSidebarEnabled(),
    "panel sidebar disablement",
  );
  try {
    assertEquals(
      controller.openTemporaryPanelFromUrl("https://example.com/", "link", 0),
      false,
      "temporary panel must not open while panel sidebar is disabled",
    );
    assertEquals(
      controller.temporaryPanelInstance(),
      null,
      "disabled panel sidebar must not create an instance",
    );
  } finally {
    setIsPanelSidebarEnabled(true);
    await waitFor(
      () => isPanelSidebarEnabled(),
      "panel sidebar re-enablement",
    );
  }
}

async function testUrlTemplateAndContainerInheritance(): Promise<void> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");
  const baseConfig = temporaryWebPanelConfig();
  saveTemporaryWebPanelConfig({
    ...baseConfig,
    urlTemplate: "https://example.test/frame?u={urlEncoded}",
  });
  await waitFor(
    () => temporaryWebPanelConfig().urlTemplate.includes("example.test"),
    "URL template preference observer",
  );

  assertEquals(
    await controller.openTemporaryPanelFromUrl(
      "https://example.com/a b",
      "link",
      3,
    ),
    true,
    "template-transformed URL should open",
  );
  const instance = controller.temporaryPanelInstance();
  assertEquals(
    instance?.url,
    "https://example.test/frame?u=https%3A%2F%2Fexample.com%2Fa%20b",
    "URL template should use explicit encoding",
  );
  assertEquals(
    instance?.userContextId,
    3,
    "source tab container should be inherited",
  );
  controller.destroyTemporaryPanel();

  saveTemporaryWebPanelConfig({
    ...temporaryWebPanelConfig(),
    urlTemplate: "",
  });
}

export async function runAllTests(): Promise<void> {
  const hadPreference = Services.prefs.prefHasUserValue(
    TEMPORARY_WEB_PANEL_PREF_NAME,
  );
  const originalPreference = Services.prefs.getStringPref(
    TEMPORARY_WEB_PANEL_PREF_NAME,
    "",
  );
  const originalPanels = panelSidebarData();
  const originalSelected = selectedPanelId();
  saveTemporaryWebPanelConfig({
    ...structuredClone(defaultTemporaryWebPanelConfig),
    enabled: true,
  });
  await waitFor(
    () => temporaryWebPanelConfig().enabled,
    "temporary panel enablement",
  );

  try {
    await runTests("temporaryWebPanelLifecycle.test.ts", [
      { name: "create replace and close", fn: testCreateReplaceAndClose },
      {
        name: "switching away keeps instance until sidebar closes",
        fn: testSwitchingAwayKeepsInstanceUntilSidebarCloses,
      },
      {
        name: "window.close destroys temporary panel",
        fn: testWindowCloseDestroysTemporaryPanel,
      },
      {
        name: "launcher and content menu entries",
        fn: testLauncherAndContentMenuEntries,
      },
      {
        name: "custom query template",
        fn: testCustomQueryTemplate,
      },
      {
        name: "specific search engine",
        fn: testSpecificSearchEngine,
      },
      {
        name: "disablement guards and destruction",
        fn: testDisablementGuardsAndDestruction,
      },
      {
        name: "URL template and container inheritance",
        fn: testUrlTemplateAndContainerInheritance,
      },
    ]);
  } finally {
    PanelNavigator.gPanelSidebar?.destroyTemporaryPanel();
    setPanelSidebarData(originalPanels);
    if (hadPreference) {
      Services.prefs.setStringPref(
        TEMPORARY_WEB_PANEL_PREF_NAME,
        originalPreference,
      );
    } else {
      Services.prefs.clearUserPref(TEMPORARY_WEB_PANEL_PREF_NAME);
    }
    if (originalSelected) {
      PanelNavigator.gPanelSidebar?.openPanel(originalSelected);
    }
  }
}
