// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { batch } from "solid-js";
import {
  assert,
  assertEquals,
  assertNotEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";
import {
  isPanelSidebarEnabled,
  panelSidebarData,
  selectedPanelId,
  setIsPanelSidebarEnabled,
  setIsPanelSidebarHoverOpen,
  setIsPanelSidebarHoverPreview,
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
import { extractSearchPostDataBody } from "../temporary/search.ts";
import {
  getWebPanelChromeWindow,
  getWebPanelContentBrowser,
  loadUriInWebPanelBrowser,
} from "../utils/web-panel-browser.ts";
import { ContextMenuUtils } from "#features-chrome/utils/context-menu.tsx";
import type { Panel } from "../utils/type.ts";

type TemporaryBrowserTestWindow = {
  document: Document;
  close(): void;
  gBrowser?: {
    addTab(
      url: string,
      options: {
        triggeringPrincipal: nsIPrincipal;
        skipAnimation: boolean;
      },
    ): XULElement;
    selectedTab: XULElement;
    currentURI?: { spec: string };
  };
  gBrowserInit?: { delayedStartupFinished?: boolean };
  gContextMenu?: {
    selectedText?: string;
    isTextSelected?: boolean;
    onPlainTextLink?: boolean;
  } | null;
};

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
  const childWindow = getWebPanelChromeWindow(firstId) as
    | (Window & {
      bmsLoadedURI?: string;
      floorpWebPanelWindow?: boolean;
    })
    | null;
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
  assert(
    !Services.prefs.getStringPref("floorp.panelSidebar.data", "").includes(
      firstId,
    ),
    "temporary instance must not be written to persistent panel data",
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
  assert(
    !(Services.ppmm.sharedData.get(
      TEMPORARY_WEB_PANEL_BROWSER_IDS_SHARED_KEY,
    ) as number[] | undefined)?.includes(firstBrowserId!),
    "replaced browserId should be unpublished from content processes",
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

async function testHoverPreviewVisibilityDestroysOnlyWhenHidden(): Promise<
  void
> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");
  try {
    assertEquals(
      controller.openTemporaryPanelFromUrl("https://example.com/", "link", 0),
      true,
      "temporary panel should open before hover preview",
    );
    const temporaryId = controller.temporaryPanelInstance()?.id;
    assert(temporaryId, "temporary instance should exist");

    batch(() => {
      setIsPanelSidebarHoverPreview(true);
      setIsPanelSidebarHoverOpen(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assertEquals(
      controller.temporaryPanelInstance()?.id,
      temporaryId,
      "an open hover preview is still visible and must be preserved",
    );

    setIsPanelSidebarHoverOpen(false);
    await waitFor(
      () => !controller.temporaryPanelInstance(),
      "hover preview retraction destruction",
    );
    assertEquals(
      getTemporaryWebPanelRegistry().get(temporaryId),
      null,
      "retracting the hover preview should destroy the instance",
    );
  } finally {
    setIsPanelSidebarHoverPreview(false);
    setIsPanelSidebarHoverOpen(false);
    controller.destroyTemporaryPanel();
  }
}

async function testOpeningDuringHoverPreviewDoesNotSelfDestroy(): Promise<
  void
> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");
  const panels = panelSidebarData();
  const normalPanel: Panel = {
    id: "temporary-webpanel-hover-source-panel",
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
    controller.openPanel(normalPanel.id);
    batch(() => {
      setIsPanelSidebarHoverPreview(true);
      setIsPanelSidebarHoverOpen(true);
    });

    assertEquals(
      controller.openTemporaryPanelFromUrl("https://example.com/", "link", 0),
      true,
      "temporary panel should open while a hover preview is visible",
    );
    await waitFor(
      () => !!controller.temporaryPanelInstance(),
      "temporary instance after opening during hover preview",
    );
    assert(
      controller.temporaryPanelInstance(),
      "opening during a hover preview must not transiently destroy the instance",
    );
    assertEquals(
      selectedPanelId(),
      controller.temporaryPanelInstance()?.id,
      "opened temporary panel should replace the preview selection",
    );
  } finally {
    batch(() => {
      setIsPanelSidebarHoverPreview(false);
      setIsPanelSidebarHoverOpen(false);
    });
    controller.destroyTemporaryPanel();
    controller.unloadPanel(normalPanel.id);
    setPanelSidebarData(panels);
  }
}

async function testUserAgentToggleKeepsTemporaryInstance(): Promise<void> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");
  assertEquals(
    controller.openTemporaryPanelFromUrl("https://example.com/", "link", 0),
    true,
    "temporary panel should open before user agent toggle",
  );
  const temporaryId = controller.temporaryPanelInstance()?.id;
  assert(temporaryId, "temporary instance should exist");
  await waitFor(
    () => !!getWebPanelContentBrowser(temporaryId)?.browserId,
    "content browser before user agent toggle",
  );

  controller.changeUserAgent(temporaryId);
  assertEquals(
    controller.temporaryPanelInstance()?.id,
    temporaryId,
    "user agent reload must not destroy the temporary instance",
  );
  assertEquals(
    controller.temporaryPanelInstance()?.userAgent,
    true,
    "user agent toggle should update the runtime instance",
  );
  assertEquals(
    selectedPanelId(),
    temporaryId,
    "user agent reload should keep the temporary panel selected",
  );
  await waitFor(
    () => !!getWebPanelContentBrowser(temporaryId)?.browserId,
    "content browser after user agent reload",
  );
  controller.destroyTemporaryPanel();
}

async function testConfiguredIconIsUsed(): Promise<void> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");
  const baseConfig = temporaryWebPanelConfig();
  const icon = "chrome://browser/skin/preferences/icon.svg";
  saveTemporaryWebPanelConfig({ ...baseConfig, icon });
  await waitFor(
    () => temporaryWebPanelConfig().icon === icon,
    "temporary icon preference observer",
  );
  try {
    assertEquals(
      controller.openTemporaryPanelFromUrl("https://example.com/", "link", 0),
      true,
      "temporary panel should open with a configured icon",
    );
    await waitFor(
      () =>
        document.querySelector<HTMLImageElement>(
          ".panel-sidebar-panel.temporary img",
        )?.getAttribute("src") === icon,
      "configured temporary icon image",
    );
  } finally {
    controller.destroyTemporaryPanel();
    saveTemporaryWebPanelConfig({ ...temporaryWebPanelConfig(), icon: "" });
  }
}

async function testTemporaryFaviconDoesNotUseNetworkFallback(): Promise<void> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");
  try {
    assertEquals(
      controller.openTemporaryPanelFromUrl(
        "https://temporary-favicon-privacy.invalid/search?q=secret",
        "link",
        0,
      ),
      true,
      "temporary panel should open for favicon fallback verification",
    );
    await waitFor(
      () =>
        !!document.querySelector<HTMLImageElement>(
          ".panel-sidebar-panel.temporary img",
        )?.getAttribute("src"),
      "temporary favicon image",
    );
    const src = document.querySelector<HTMLImageElement>(
      ".panel-sidebar-panel.temporary img",
    )?.getAttribute("src") ?? "";
    assert(
      !src.includes("google.com/s2/favicons"),
      "temporary panel favicon must not send the transient URL to Google",
    );
    assertEquals(
      src,
      "chrome://devtools/skin/images/globe.svg",
      "temporary panel without a local favicon should use the local fallback",
    );
  } finally {
    controller.destroyTemporaryPanel();
  }
}

function startWindowCloseServer(): {
  port: number;
  close: () => void;
  iframeCloseAttempts: () => number;
  topLevelCloseAttempts: () => number;
} {
  let iframeCloseAttemptCount = 0;
  let topLevelCloseAttemptCount = 0;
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
      assert(stream.QueryInterface, "socket input must support QueryInterface");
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
          const target = request.split(" ")[1] ?? "";
          if (target === "/iframe-close-attempted") {
            iframeCloseAttemptCount++;
          }
          if (target === "/close-attempted") {
            topLevelCloseAttemptCount++;
          }
          const body = target === "/iframe-close"
            ? "<!doctype html><iframe src='/iframe-child'></iframe>"
            : target === "/iframe-child"
            ? "<!doctype html><script>" +
              "fetch('/iframe-close-attempted').finally(()=>window.close());" +
              "</script>"
            : target === "/close"
            ? "<!doctype html><script>" +
              "addEventListener('load',()=>setTimeout(()=>{" +
              "fetch('/close-attempted').finally(()=>window.close());" +
              "},50));" +
              "</script><title>close</title>"
            : "";
          const reply = target.includes("attempted")
            ? "HTTP/1.1 204 No Content\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
            : `HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
          const output = transport.openOutputStream(0, 0, 0);
          output.write(reply, reply.length);
          output.close();
        },
      };
      input.asyncWait(callback, 0, 0, Services.tm.currentThread);
    },
    onStopListening(): void {},
  });
  return {
    port: server.port,
    close: () => server.close(),
    iframeCloseAttempts: () => iframeCloseAttemptCount,
    topLevelCloseAttempts: () => topLevelCloseAttemptCount,
  };
}

async function testWindowCloseDestroysTemporaryPanel(): Promise<void> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");
  const server = startWindowCloseServer();
  try {
    const iframeUrl = `http://127.0.0.1:${server.port}/iframe-close`;
    assertEquals(
      await controller.openTemporaryPanelFromUrl(iframeUrl, "link", 0),
      true,
      "iframe window.close fixture should open in a temporary panel",
    );
    const iframePanelId = controller.temporaryPanelInstance()?.id;
    assert(iframePanelId, "iframe fixture instance should exist");
    await waitFor(
      () => !!getWebPanelContentBrowser(iframePanelId)?.browserId,
      "iframe window.close fixture browser",
    );
    await waitFor(
      () => server.iframeCloseAttempts() > 0,
      "iframe close attempt",
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    assertEquals(
      controller.temporaryPanelInstance()?.id,
      iframePanelId,
      "window.close inside an iframe must not destroy the temporary panel",
    );
    controller.destroyTemporaryPanel();

    const url = `http://127.0.0.1:${server.port}/close`;
    const panels = panelSidebarData();
    const normalPanel: Panel = {
      id: "temporary-webpanel-close-normal-panel",
      type: "web",
      width: 400,
      url,
      icon: undefined,
      userContextId: 0,
      zoomLevel: undefined,
      userAgent: undefined,
      extensionId: undefined,
    };
    setPanelSidebarData([...panels, normalPanel]);
    try {
      const ordinaryAttempts = server.topLevelCloseAttempts();
      controller.openPanel(normalPanel.id);
      await waitFor(
        () => !!getWebPanelContentBrowser(normalPanel.id)?.browserId,
        "ordinary panel close fixture browser",
      );
      await waitFor(
        () => server.topLevelCloseAttempts() > ordinaryAttempts,
        "ordinary panel close attempt",
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      const ordinaryBrowser = getWebPanelContentBrowser(normalPanel.id);
      assert(
        ordinaryBrowser?.isConnected,
        "window.close must not detach an ordinary panel browser",
      );
      assertEquals(
        ordinaryBrowser?.currentURI?.spec,
        url,
        "window.close must not navigate away or destroy an ordinary panel",
      );
    } finally {
      controller.unloadPanel(normalPanel.id);
      setPanelSidebarData(panels);
    }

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
  const loadContext = globalThis.docShell?.QueryInterface?.(
    Ci.nsILoadContext,
  );
  assert(loadContext, "clipboard transfer requires a load context");
  transferable.init(loadContext);
  const string = Cc["@mozilla.org/supports-string;1"].createInstance(
    Ci.nsISupportsString,
  );
  string.data = value;
  transferable.addDataFlavor("text/plain");
  transferable.setTransferData("text/plain", string);
  Services.clipboard.setData(
    transferable,
    null as unknown as nsIClipboardOwner,
    Ci.nsIClipboard.kGlobalClipboard,
  );
}

async function flushContextMenuVisibility(): Promise<void> {
  ContextMenuUtils.onPopupShowing();
  await new Promise((resolve) => setTimeout(resolve, 30));
}

function contentMenuOrderIndex(id: string): number {
  const popup = ContextMenuUtils.contentAreaContextMenu();
  return popup
    ? Array.from(popup.children).findIndex((child) =>
      (child as XULElement).id === id
    )
    : -1;
}

async function testLauncherAndContentMenuEntries(): Promise<void> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");

  const openLinkInTab = document.getElementById("context-openlinkintab") as
    | XULElement
    | null;
  const openLinkInContainerTab = document.getElementById(
    "context-openlinkincontainertab",
  ) as XULElement | null;
  const temporaryLink = document.getElementById(
    "floorp-open-link-in-temporary-webpanel",
  ) as XULElement | null;
  const temporaryPlainLink = document.getElementById(
    "floorp-open-selected-url-in-temporary-webpanel",
  ) as XULElement | null;
  const temporarySearch = document.getElementById(
    "floorp-search-selection-in-temporary-webpanel",
  ) as XULElement | null;
  assert(openLinkInTab, "native open-link-in-tab menu item should exist");
  assert(
    openLinkInContainerTab,
    "native container link menu item should exist",
  );
  assert(temporaryLink, "temporary link menu item should be installed");
  assert(
    temporaryPlainLink,
    "temporary plaintext URL item should be installed",
  );
  assert(temporarySearch, "temporary search item should be installed");
  assert(
    contentMenuOrderIndex("floorp-search-selection-in-temporary-webpanel") >
      contentMenuOrderIndex("context-searchselect"),
    "temporary search should be ordered after the native search item",
  );
  assert(
    contentMenuOrderIndex("floorp-open-selected-url-in-temporary-webpanel") >
      contentMenuOrderIndex("context-openlinkincurrent"),
    "temporary plaintext URL item should not lead the link-open group",
  );
  assert(
    contentMenuOrderIndex("floorp-open-selected-url-in-temporary-webpanel") <
      contentMenuOrderIndex("context-openlink"),
    "temporary plaintext URL item should mirror the link item position",
  );

  const contextMenuGlobal = globalThis as unknown as {
    gContextMenu?: {
      linkURL?: string;
      isTextSelected?: boolean;
      onPlainTextLink?: boolean;
    } | null;
  };
  const originalContextMenu = contextMenuGlobal.gContextMenu;
  contextMenuGlobal.gContextMenu = {
    linkURL: "https://example.com/link",
    isTextSelected: false,
    onPlainTextLink: false,
  };
  const originalTabHidden = openLinkInTab!.hidden;
  const originalContainerHidden = openLinkInContainerTab!.hidden;
  try {
    openLinkInTab!.hidden = false;
    openLinkInContainerTab!.hidden = true;
    await flushContextMenuVisibility();
    assertEquals(
      temporaryLink!.hidden,
      false,
      "temporary link item should use the visible open-in-tab item",
    );

    setIsPanelSidebarEnabled(false);
    await flushContextMenuVisibility();
    assertEquals(
      temporaryLink!.hidden,
      true,
      "temporary link item should hide while the panel sidebar is disabled",
    );
    setIsPanelSidebarEnabled(true);
    await flushContextMenuVisibility();
    assertEquals(
      temporaryLink!.hidden,
      false,
      "temporary link item should return after the panel sidebar is re-enabled",
    );

    openLinkInTab!.hidden = true;
    openLinkInContainerTab!.hidden = true;
    await flushContextMenuVisibility();
    assertEquals(
      temporaryLink!.hidden,
      true,
      "temporary link item should hide when no native link action is visible",
    );

    openLinkInContainerTab!.hidden = false;
    await flushContextMenuVisibility();
    assertEquals(
      temporaryLink!.hidden,
      false,
      "temporary link item should use the visible container link item",
    );

    contextMenuGlobal.gContextMenu!.onPlainTextLink = true;
    await flushContextMenuVisibility();
    assertEquals(
      temporaryLink!.hidden,
      true,
      "regular link item should stay hidden for plaintext URLs",
    );
    contextMenuGlobal.gContextMenu!.onPlainTextLink = false;
  } finally {
    openLinkInTab!.hidden = originalTabHidden;
    openLinkInContainerTab!.hidden = originalContainerHidden;
    contextMenuGlobal.gContextMenu = originalContextMenu;
    await flushContextMenuVisibility();
  }

  const searchSelect = document.getElementById("context-searchselect") as
    | XULElement
    | null;
  contextMenuGlobal.gContextMenu = {
    isTextSelected: false,
    onPlainTextLink: false,
  };
  const contentContextMenu = contextMenuGlobal.gContextMenu;
  assert(searchSelect, "native search menu item should exist");
  assert(contentContextMenu, "content context menu state should exist");
  const originalSearchHidden = searchSelect!.hidden;
  const originalIsTextSelected = contentContextMenu!.isTextSelected;
  const originalOnPlainTextLink = contentContextMenu!.onPlainTextLink;
  try {
    contentContextMenu!.isTextSelected = false;
    contentContextMenu!.onPlainTextLink = false;
    searchSelect!.hidden = false;
    await flushContextMenuVisibility();
    assertEquals(
      temporarySearch!.hidden,
      true,
      "temporary search item should be hidden without a text selection",
    );

    contentContextMenu!.isTextSelected = true;
    await flushContextMenuVisibility();
    assertEquals(
      temporarySearch!.hidden,
      false,
      "temporary search item should mirror native selected-text search",
    );

    contentContextMenu!.onPlainTextLink = true;
    await flushContextMenuVisibility();
    assertEquals(
      temporarySearch!.hidden,
      true,
      "temporary search item should stay hidden for plaintext URLs",
    );
  } finally {
    contentContextMenu!.isTextSelected = originalIsTextSelected;
    contentContextMenu!.onPlainTextLink = originalOnPlainTextLink;
    contextMenuGlobal.gContextMenu = originalContextMenu;
    searchSelect!.hidden = originalSearchHidden;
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


async function testStaleSearchLaunchDoesNotReplaceNewerPanel(): Promise<void> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");
  const originalQuery = structuredClone(temporaryWebPanelConfig().query);
  const { SearchService } = ChromeUtils.importESModule(
    "moz-src:///toolkit/components/search/SearchService.sys.mjs",
  ) as {
    SearchService: {
      init(): Promise<void>;
    };
  };
  const mutableSearchService = SearchService as {
    init: () => Promise<void>;
    getDefault: () => Promise<{
      getSubmission(query: string, type?: string): { uri: nsIURI };
    }>;
  };
  const originalInit = mutableSearchService.init;
  const originalGetDefault = mutableSearchService.getDefault;
  mutableSearchService.getDefault = () => Promise.resolve({
    getSubmission(query: string) {
      return {
        uri: Services.io.newURI(
          `https://stale-search.example/?q=${encodeURIComponent(query)}`,
        ),
      };
    },
  });
  let releaseInit = () => {};
  mutableSearchService.init = () =>
    new Promise<void>((resolve) => {
      releaseInit = resolve;
    });

  try {
    saveTemporaryWebPanelConfig({
      ...temporaryWebPanelConfig(),
      query: {
        mode: "default",
        engineId: null,
        template: "",
      },
    });
    const stalePromise = controller.openTemporaryPanelFromText(
      "stale search",
      0,
    );

    saveTemporaryWebPanelConfig({
      ...temporaryWebPanelConfig(),
      query: {
        mode: "custom",
        engineId: null,
        template: "https://search.example/?q={queryEncoded}",
      },
    });
    const freshPromise = controller.openTemporaryPanelFromText(
      "fresh search",
      0,
    );
    assertEquals(
      await freshPromise,
      true,
      "newer custom search should open first",
    );
    assertEquals(
      controller.temporaryPanelInstance()?.url,
      "https://search.example/?q=fresh%20search",
      "newer search should be selected before the stale search resolves",
    );

    mutableSearchService.init = originalInit;
    releaseInit();
    assertEquals(
      await stalePromise,
      false,
      "stale search resolution must be rejected",
    );
    assertEquals(
      controller.temporaryPanelInstance()?.url,
      "https://search.example/?q=fresh%20search",
      "stale search must not replace the newer panel",
    );
  } finally {
    mutableSearchService.init = originalInit;
    mutableSearchService.getDefault = originalGetDefault;
    releaseInit();
    controller.destroyTemporaryPanel();
    saveTemporaryWebPanelConfig({
      ...temporaryWebPanelConfig(),
      query: originalQuery,
    });
  }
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
      getDefault(): Promise<TestSearchEngine>;
    };
  };
  await SearchService.init();
  const query = "engine selection";
  const engines = await SearchService.getVisibleEngines();
  const defaultEngine = await SearchService.getDefault();
  const defaultSubmission = defaultEngine.getSubmission(query, "text/html")
    .uri.spec;
  const engine = engines.find((candidate) =>
    candidate.getSubmission(query, "text/html").uri.spec !== defaultSubmission
  );
  assert(
    engine,
    "test browser should have a non-default engine with a distinct submission URL",
  );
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

async function testPrivateWindowUsesPrivateDefaultSearchEngine(): Promise<
  void
> {
  const { SearchService } = ChromeUtils.importESModule(
    "moz-src:///toolkit/components/search/SearchService.sys.mjs",
  ) as {
    SearchService: {
      CHANGE_REASON: { UNKNOWN: string };
      init(): Promise<void>;
      getVisibleEngines(): Promise<TestSearchEngine[]>;
      getDefault(): Promise<TestSearchEngine>;
      getDefaultPrivate(): Promise<TestSearchEngine>;
      setDefault(engine: TestSearchEngine, reason: string): Promise<void>;
      setDefaultPrivate(
        engine: TestSearchEngine,
        reason: string,
      ): Promise<void>;
    };
  };
  await SearchService.init();
  const query = "floorp private search probe";
  const engines = await SearchService.getVisibleEngines();
  let normalEngine: TestSearchEngine | undefined;
  let privateEngine: TestSearchEngine | undefined;
  for (const normalCandidate of engines) {
    for (const privateCandidate of engines) {
      if (
        normalCandidate.getSubmission(query, "text/html").uri.spec !==
          privateCandidate.getSubmission(query, "text/html").uri.spec
      ) {
        normalEngine = normalCandidate;
        privateEngine = privateCandidate;
        break;
      }
    }
    if (privateEngine) break;
  }
  assert(
    normalEngine && privateEngine,
    "test browser should have two engines with distinct submission URLs",
  );

  const originalDefault = await SearchService.getDefault();
  const originalPrivateDefault = await SearchService.getDefaultPrivate();
  const separatePrivateDefaultPref =
    "browser.search.separatePrivateDefault.enabled";
  const separatePrivateDefaultFeatureGatePref =
    "browser.search.separatePrivateDefault.featureGate";
  const hadSeparatePrivateDefaultValue = Services.prefs.prefHasUserValue(
    separatePrivateDefaultPref,
  );
  const hadSeparatePrivateDefaultFeatureGateValue = Services.prefs
    .prefHasUserValue(separatePrivateDefaultFeatureGatePref);
  const originalSeparatePrivateDefault = Services.prefs.getBoolPref(
    separatePrivateDefaultPref,
    false,
  );
  const originalSeparatePrivateDefaultFeatureGate = Services.prefs.getBoolPref(
    separatePrivateDefaultFeatureGatePref,
    false,
  );
  const openWindow = (globalThis as unknown as {
    OpenBrowserWindow(options: { private: boolean }): unknown;
  }).OpenBrowserWindow;
  let privateWindow: TemporaryBrowserTestWindow | null = null;
  let temporaryId = "";
  try {
    Services.prefs.setBoolPref(separatePrivateDefaultFeatureGatePref, true);
    Services.prefs.setBoolPref(separatePrivateDefaultPref, true);
    await SearchService.setDefault(
      normalEngine!,
      SearchService.CHANGE_REASON.UNKNOWN,
    );
    await SearchService.setDefaultPrivate(
      privateEngine!,
      SearchService.CHANGE_REASON.UNKNOWN,
    );

    const foreignWindow = openWindow({ private: true }) as
      TemporaryBrowserTestWindow;
    privateWindow = foreignWindow;
    const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
      "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
    ) as {
      PrivateBrowsingUtils: { isWindowPrivate(window: Window): boolean };
    };
    await waitFor(
      () =>
        !!foreignWindow.gBrowserInit?.delayedStartupFinished &&
        !!foreignWindow.document.getElementById(
          "floorp-search-selection-in-temporary-webpanel",
        ),
      "private window temporary panel initialization",
    );
    assert(
      PrivateBrowsingUtils.isWindowPrivate(foreignWindow as unknown as Window),
      "test window should be private",
    );

    foreignWindow.gContextMenu = {
      selectedText: query,
      isTextSelected: true,
      onPlainTextLink: false,
    };
    const searchItem = foreignWindow.document.getElementById(
      "floorp-search-selection-in-temporary-webpanel",
    ) as XULElement | null;
    assert(searchItem, "private window search menu item should exist");
    const command = searchItem!.ownerDocument.createEvent("Events");
    command.initEvent("command", true, true);
    searchItem!.dispatchEvent(command);

    await waitFor(
      () =>
        !!foreignWindow.document.querySelector(
          ".panel-sidebar-panel.temporary[data-panel-id]",
        ),
      "private window temporary icon",
    );
    temporaryId = foreignWindow.document.querySelector(
      ".panel-sidebar-panel.temporary[data-panel-id]",
    )?.getAttribute("data-panel-id") ?? "";
    const instance = temporaryId
      ? getTemporaryWebPanelRegistry().get(temporaryId)
      : null;
    assert(instance, "private window instance should be registered");
    assertEquals(
      instance?.url,
      privateEngine!.getSubmission(query, "text/html").uri.spec,
      "private window should use the private default search engine",
    );
  } finally {
    privateWindow?.close();
    if (temporaryId) {
      getTemporaryWebPanelRegistry().remove(temporaryId);
    }
    await SearchService.setDefault(
      originalDefault,
      SearchService.CHANGE_REASON.UNKNOWN,
    );
    if (originalSeparatePrivateDefault) {
      await SearchService.setDefaultPrivate(
        originalPrivateDefault,
        SearchService.CHANGE_REASON.UNKNOWN,
      );
    }
    if (hadSeparatePrivateDefaultValue) {
      Services.prefs.setBoolPref(
        separatePrivateDefaultPref,
        originalSeparatePrivateDefault,
      );
    } else {
      Services.prefs.clearUserPref(separatePrivateDefaultPref);
    }
    if (hadSeparatePrivateDefaultFeatureGateValue) {
      Services.prefs.setBoolPref(
        separatePrivateDefaultFeatureGatePref,
        originalSeparatePrivateDefaultFeatureGate,
      );
    } else {
      Services.prefs.clearUserPref(separatePrivateDefaultFeatureGatePref);
    }
  }
}

async function testTemporaryWidthAndZoomSurviveBrowserRecreation(): Promise<
  void
> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");
  assertEquals(
    controller.openTemporaryPanelFromUrl("https://example.com/", "link", 0),
    true,
    "temporary panel should open before width and zoom verification",
  );
  const panelId = controller.temporaryPanelInstance()?.id;
  assert(panelId, "temporary panel id should exist");
  await waitFor(
    () => !!getWebPanelContentBrowser(panelId)?.browserId,
    "width and zoom content browser",
  );
  const firstBrowser = getWebPanelContentBrowser(panelId);
  assert(firstBrowser, "initial content browser should exist");

  const sidebar = document.getElementById("panel-sidebar-box") as
    | HTMLElement
    | null;
  assert(sidebar, "panel sidebar box should exist");
  sidebar!.style.setProperty("width", "456px");
  await waitFor(
    () => Math.round(sidebar!.getBoundingClientRect().width) === 456,
    "sidebar resize width",
  );
  controller.saveCurrentSidebarWidth();
  assertEquals(
    controller.temporaryPanelInstance()?.width,
    456,
    "resize should update the temporary runtime width",
  );
  assertEquals(
    getTemporaryWebPanelRegistry().get(panelId)?.width,
    456,
    "resize should update the registered temporary width",
  );

  controller.changeZoomLevel(panelId, "in");
  await waitFor(
    () => (getTemporaryWebPanelRegistry().get(panelId)?.zoomLevel ?? 1) > 1,
    "temporary zoom persistence",
  );
  const zoomLevel = getTemporaryWebPanelRegistry().get(panelId)?.zoomLevel;
  assert(zoomLevel, "temporary zoom level should be registered");

  batch(() => {
    controller.unloadPanel(panelId);
    controller.changePanel(panelId);
  });
  await waitFor(
    () =>
      !!getWebPanelContentBrowser(panelId)?.browserId &&
      getWebPanelContentBrowser(panelId) !== firstBrowser,
    "temporary browser recreation",
  );
  await waitFor(
    () =>
      Math.abs(
          (getWebPanelContentBrowser(panelId)?.fullZoom ?? 1) - zoomLevel!,
        ) < 0.001,
    "recreated browser zoom application",
  );
  assertEquals(
    controller.temporaryPanelInstance()?.width,
    456,
    "browser recreation should preserve the temporary runtime width",
  );
  controller.destroyTemporaryPanel();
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

  assertEquals(
    controller.openTemporaryPanelFromUrl("https://example.com/", "link", 0),
    true,
    "temporary panel should open before panel sidebar disablement",
  );
  assert(
    controller.temporaryPanelInstance(),
    "instance should exist before panel sidebar disablement",
  );

  setIsPanelSidebarEnabled(false);
  await waitFor(
    () => !isPanelSidebarEnabled(),
    "panel sidebar disablement",
  );
  try {
    await waitFor(
      () => !controller.temporaryPanelInstance(),
      "panel sidebar disablement destroys the active instance",
    );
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

async function testTemporaryUserAgentSwitchSendsMobileHeader(): Promise<
  void
> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");
  const server = startPostEchoServer();
  const mobileUA =
    "Mozilla/5.0 (Linux; Android 6.0; Nexus 5 Build/MRA58N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Mobile Safari/537.36 Edg/114.0.1823.79";
  const target = "/ua?temporary";
  const url = `http://127.0.0.1:${server!.port}${target}`;
  const requests = () =>
    server.requests().filter((request) => request.target === target);
  try {
    assertEquals(
      controller.openTemporaryPanelFromUrl(url, "link", 0),
      true,
      "temporary UA fixture should open",
    );
    const panelId = controller.temporaryPanelInstance()?.id;
    assert(panelId, "temporary UA fixture panel id should exist");
    await waitFor(
      () => !!getWebPanelContentBrowser(panelId)?.browserId,
      "temporary UA initial browser",
    );
    await waitFor(() => requests().length === 1, "temporary UA initial request");
    const firstBrowser = getWebPanelContentBrowser(panelId);
    assert(firstBrowser, "temporary UA initial content browser should exist");
    const initialUserAgent = requests().at(-1)?.userAgent ?? "";
    assert(
      initialUserAgent !== mobileUA && !initialUserAgent.includes("Mobile"),
      "initial temporary panel request should use the desktop UA",
    );

    controller.changeUserAgent(panelId);
    await waitFor(
      () =>
        !!getWebPanelContentBrowser(panelId)?.browserId &&
        getWebPanelContentBrowser(panelId) !== firstBrowser,
      "temporary UA browser recreation",
    );
    await waitFor(() => requests().length === 2, "temporary UA mobile request");
    assertEquals(
      controller.temporaryPanelInstance()?.userAgent,
      true,
      "temporary UA runtime flag should be enabled",
    );
    assertEquals(
      requests().at(-1)?.userAgent,
      mobileUA,
      "recreated temporary panel request must send the exact mobile UA",
    );
  } finally {
    controller.destroyTemporaryPanel();
    server.close();
  }
}

function startPostEchoServer(): {
  port: number;
  close: () => void;
  requests: () => Array<{
    method: string;
    target: string;
    contentType: string;
    userAgent: string;
    body: string;
  }>;
} {
  const received: Array<{
    method: string;
    target: string;
    contentType: string;
    userAgent: string;
    body: string;
  }> = [];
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
      assert(stream.QueryInterface, "socket input must support QueryInterface");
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
          const headerEnd = request.indexOf("\r\n\r\n");
          if (headerEnd === -1) {
            input.asyncWait(callback, 0, 0, Services.tm.currentThread);
            return;
          }
          const headerText = request.slice(0, headerEnd);
          const contentLength = Number(
            /^content-length:\s*(\d+)$/im.exec(headerText)?.[1] ?? 0,
          );
          const bodyStart = headerEnd + 4;
          if (request.length < bodyStart + contentLength) {
            input.asyncWait(callback, 0, 0, Services.tm.currentThread);
            return;
          }
          const [method, target] = request.split(" ");
          received.push({
            method,
            target,
            contentType: /^content-type:\s*(.*)$/im.exec(headerText)?.[1]
              ?.trim() ?? "",
            userAgent: /^user-agent:\s*(.*)$/im.exec(headerText)?.[1]
              ?.trim() ?? "",
            body: request.slice(bodyStart, bodyStart + contentLength),
          });
          const body = "<!doctype html><title>POST echo</title><p>Loaded</p>";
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
  return {
    port: server.port,
    close: () => server.close(),
    requests: () => received.map((request) => ({ ...request })),
  };
}

async function testTemporaryPostDataReachesLoopbackAndReplayEndpoints(): Promise<
  void
> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");
  const server = startPostEchoServer();
  const formBody = "q=post+panel";
  const postCount = () =>
    server.requests().filter((request) =>
      request.method === "POST" && request.target === "/search" &&
      request.body === formBody
    ).length;
  const base = `http://127.0.0.1:${server.port}`;
  const searchUrl = `${base}/search`;
  let addedTab: XULElement | null = null;
  try {
    assertEquals(
      controller.openTemporaryPanelFromUrl(searchUrl, "link", 0),
      true,
      "POST fixture should open in a temporary panel",
    );
    const panelId = controller.temporaryPanelInstance()?.id;
    assert(panelId, "POST fixture temporary panel id should exist");
    getTemporaryWebPanelRegistry().update(panelId, { postDataBody: formBody });
    await waitFor(() => postCount() === 1, "initial embedded POST request");
    const initialPost = server.requests().find((request) =>
      request.method === "POST" && request.target === "/search" &&
      request.body === formBody
    );
    assertEquals(
      initialPost?.contentType,
      "application/x-www-form-urlencoded",
      "embedded POST should use the form content type",
    );

    const browser = getWebPanelContentBrowser(panelId);
    assert(browser, "POST fixture content browser should exist");
    loadUriInWebPanelBrowser(browser!, `${base}/other`);
    await waitFor(
      () =>
        server.requests().some((request) =>
          request.method === "GET" && request.target === "/other"
        ),
      "navigating away from the POST fixture",
    );
    PanelNavigator.goIndexPage(panelId);
    await waitFor(() => postCount() === 2, "Go to Index POST replay");

    const browserWithTabs = globalThis.gBrowser as unknown as {
      tabs: ArrayLike<XULElement>;
      removeTab(tab: XULElement): void;
    };
    const existingTabs = new Set(Array.from(browserWithTabs.tabs));
    controller.openInMainWindow(panelId);
    await waitFor(() => postCount() === 3, "main-window POST replay");
    addedTab = Array.from(browserWithTabs.tabs).find((tab) =>
      !existingTabs.has(tab)
    ) ?? null;
    assert(addedTab, "main-window POST replay should open a real tab");
  } finally {
    if (addedTab) {
      (globalThis.gBrowser as unknown as { removeTab(tab: XULElement): void })
        .removeTab(addedTab);
    }
    controller.destroyTemporaryPanel();
    server.close();
  }
}

function testOpenInMainWindowReplaysPostData(): void {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");
  assertEquals(
    controller.openTemporaryPanelFromUrl(
      "https://example.com/search",
      "link",
      0,
    ),
    true,
    "temporary panel should open before main-window forwarding",
  );
  const panelId = controller.temporaryPanelInstance()?.id;
  assert(panelId, "temporary panel id should exist");
  const body = "q=Floorp+Browser";
  getTemporaryWebPanelRegistry().update(panelId, { postDataBody: body });

  const browserWithTabs = globalThis.gBrowser as unknown as {
    addTab?: (url: string, options: Record<string, unknown>) => unknown;
  };
  const originalOwnDescriptor = Object.getOwnPropertyDescriptor(
    browserWithTabs,
    "addTab",
  );
  const calls: Array<{ url: string; options: Record<string, unknown> }> = [];
  Object.defineProperty(browserWithTabs, "addTab", {
    configurable: true,
    writable: true,
    value: (url: string, options: Record<string, unknown>) => {
      calls.push({ url, options });
      return {};
    },
  });

  try {
    controller.openInMainWindow(panelId);
    controller.openInMainWindow(panelId);
  } finally {
    if (originalOwnDescriptor) {
      Object.defineProperty(
        browserWithTabs,
        "addTab",
        originalOwnDescriptor,
      );
    } else {
      delete (browserWithTabs as Record<string, unknown>).addTab;
    }
    controller.destroyTemporaryPanel();
  }

  assertEquals(calls.length, 2, "both main-window openings should be captured");
  const firstPostData = calls[0]?.options.postData;
  const secondPostData = calls[1]?.options.postData;
  assert(firstPostData && secondPostData, "POST data should be forwarded");
  assertNotEquals(
    firstPostData,
    secondPostData,
    "each opening should receive a fresh unread POST stream",
  );
  for (const postData of [firstPostData, secondPostData]) {
    assertEquals(
      extractSearchPostDataBody(postData),
      body,
      "main-window POST stream should contain the original form body",
    );
  }
}

async function testFullscreenSuppressionDestroysAndBlocksTemporaryPanel(): Promise<
  void
> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");
  const root = document.documentElement;
  const originalDomFullscreen = root.getAttribute("inDOMFullscreen");
  const originalFullscreen = root.getAttribute("inFullscreen");
  const originalMacOSNativeFullscreen = root.getAttribute(
    "macOSNativeFullscreen",
  );
  const restoreAttributes = () => {
    if (originalDomFullscreen === null) {
      root.removeAttribute("inDOMFullscreen");
    } else {
      root.setAttribute("inDOMFullscreen", originalDomFullscreen);
    }
    if (originalFullscreen === null) {
      root.removeAttribute("inFullscreen");
    } else {
      root.setAttribute("inFullscreen", originalFullscreen);
    }
    if (originalMacOSNativeFullscreen === null) {
      root.removeAttribute("macOSNativeFullscreen");
    } else {
      root.setAttribute("macOSNativeFullscreen", originalMacOSNativeFullscreen);
    }
  };

  try {
    root.setAttribute("inDOMFullscreen", "true");
    assertEquals(
      controller.openTemporaryPanelFromUrl("https://example.com/", "link", 0),
      false,
      "temporary panel must not open while fullscreen hides the sidebar",
    );

    root.removeAttribute("inDOMFullscreen");
    assertEquals(
      controller.openTemporaryPanelFromUrl("https://example.com/", "link", 0),
      true,
      "temporary panel should open outside fullscreen suppression",
    );
    assert(controller.temporaryPanelInstance(), "instance should exist");

    root.setAttribute("inDOMFullscreen", "true");
    await waitFor(
      () => !controller.temporaryPanelInstance(),
      "fullscreen hiding the sidebar destroys the temporary instance",
    );
    root.removeAttribute("inDOMFullscreen");

    root.setAttribute("inFullscreen", "true");
    root.setAttribute("macOSNativeFullscreen", "true");
    assertEquals(
      controller.openTemporaryPanelFromUrl("https://example.com/", "link", 0),
      true,
      "macOS native fullscreen should keep the sidebar available",
    );
    assert(
      controller.temporaryPanelInstance(),
      "macOS native fullscreen instance should exist",
    );
    controller.destroyTemporaryPanel();

    root.removeAttribute("macOSNativeFullscreen");
    assertEquals(
      controller.openTemporaryPanelFromUrl("https://example.com/", "link", 0),
      false,
      "non-native fullscreen must block temporary panel creation",
    );
  } finally {
    restoreAttributes();
    controller.destroyTemporaryPanel();
  }
}

async function testAdditionalVisibilitySuppressionStates(): Promise<void> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");
  const root = document.documentElement;
  const browserElement = document.getElementById("browser");
  assert(browserElement, "main browser element should exist");
  const originalChromeHidden = root.getAttribute("chromehidden");
  const hadInvisibleBMS = root.hasAttribute("invisibleBMS");
  const hadDataIsChild = browserElement!.hasAttribute("data-is-child");

  async function verifySuppressedState(
    apply: () => void,
    restore: () => void,
    label: string,
  ): Promise<void> {
    assertEquals(
      controller!.openTemporaryPanelFromUrl("https://example.com/", "link", 0),
      true,
      `${label}: temporary panel should open before suppression`,
    );
    assert(
      controller!.temporaryPanelInstance(),
      `${label}: temporary instance should exist before suppression`,
    );
    apply();
    await waitFor(
      () => !controller!.temporaryPanelInstance(),
      `${label}: suppression destroys the temporary instance`,
    );
    assertEquals(
      controller!.openTemporaryPanelFromUrl("https://example.com/", "link", 0),
      false,
      `${label}: suppressed state must block temporary panel creation`,
    );
    restore();
    await waitFor(
      () =>
        controller!.openTemporaryPanelFromUrl(
          "https://example.com/",
          "link",
          0,
        ) === true,
      `${label}: restoring visibility allows temporary panels`,
    );
    controller!.destroyTemporaryPanel();
  }

  try {
    await verifySuppressedState(
      () => root.setAttribute("invisibleBMS", "true"),
      () => {
        if (!hadInvisibleBMS) root.removeAttribute("invisibleBMS");
      },
      "invisibleBMS",
    );
    await verifySuppressedState(
      () => root.setAttribute("chromehidden", "toolbar"),
      () => {
        if (originalChromeHidden === null) {
          root.removeAttribute("chromehidden");
        } else {
          root.setAttribute("chromehidden", originalChromeHidden);
        }
      },
      "chromehidden toolbar",
    );

    browserElement!.setAttribute("data-is-child", "true");
    assertEquals(
      controller.openTemporaryPanelFromUrl("https://example.com/", "link", 0),
      false,
      "embedded browser.xhtml state must block temporary panel creation",
    );
  } finally {
    if (!hadInvisibleBMS) root.removeAttribute("invisibleBMS");
    if (originalChromeHidden === null) {
      root.removeAttribute("chromehidden");
    } else {
      root.setAttribute("chromehidden", originalChromeHidden);
    }
    if (!hadDataIsChild) browserElement!.removeAttribute("data-is-child");
    controller.destroyTemporaryPanel();
  }
}

async function testUrlTemplateAndContainerInheritance(): Promise<void> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");
  const originalConfig = structuredClone(temporaryWebPanelConfig());
  const { ContextualIdentityService } = ChromeUtils.importESModule(
    "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs",
  ) as {
    ContextualIdentityService: {
      ensureDataReady(): void;
      create(
        name: string,
        icon: string,
        color: string,
      ): { userContextId: number };
      remove(userContextId: number): void;
    };
  };
  ContextualIdentityService.ensureDataReady();
  const sourceIdentity = ContextualIdentityService.create(
    "Temporary panel source regression",
    "fingerprint",
    "blue",
  );
  const fixedIdentity = ContextualIdentityService.create(
    "Temporary panel fixed regression",
    "briefcase",
    "orange",
  );
  const sourceUserContextId = sourceIdentity.userContextId;
  const fixedUserContextId = fixedIdentity.userContextId;

  async function openAndAssertContainer(
    sourceUserContextId: number | undefined,
    expectedUserContextId: number,
    label: string,
  ): Promise<void> {
    assertEquals(
      await controller!.openTemporaryPanelFromUrl(
        "https://example.com/container",
        "link",
        sourceUserContextId,
      ),
      true,
      `${label}: temporary panel should open`,
    );
    const instance = controller!.temporaryPanelInstance();
    assertEquals(
      instance?.userContextId,
      expectedUserContextId,
      `${label}: runtime instance container`,
    );
    const panelId = instance?.id;
    assert(panelId, `${label}: temporary panel id should exist`);
    await waitFor(
      () =>
        getWebPanelContentBrowser(panelId)?.browsingContext?.originAttributes
          ?.userContextId === expectedUserContextId,
      `${label}: embedded browser container`,
    );
    controller!.destroyTemporaryPanel();
  }

  try {
    saveTemporaryWebPanelConfig({
      ...originalConfig,
      urlTemplate: "https://example.test/frame?u={urlEncoded}",
      container: { mode: "inherit", userContextId: 0 },
    });
    await waitFor(
      () => temporaryWebPanelConfig().urlTemplate.includes("example.test"),
      "URL template preference observer",
    );

    assertEquals(
      await controller.openTemporaryPanelFromUrl(
        "https://example.com/a b",
        "link",
        sourceUserContextId,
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
      sourceUserContextId,
      "source tab container should be inherited",
    );
    controller.destroyTemporaryPanel();

    await openAndAssertContainer(
      sourceUserContextId,
      sourceUserContextId,
      "inherit mode",
    );
    await openAndAssertContainer(undefined, 0, "inherit fallback");
    saveTemporaryWebPanelConfig({
      ...temporaryWebPanelConfig(),
      container: { mode: "fixed", userContextId: fixedUserContextId },
    });
    await openAndAssertContainer(
      sourceUserContextId,
      fixedUserContextId,
      "fixed mode",
    );
    saveTemporaryWebPanelConfig({
      ...temporaryWebPanelConfig(),
      container: { mode: "none", userContextId: fixedUserContextId },
    });
    await openAndAssertContainer(sourceUserContextId, 0, "no-container mode");
  } finally {
    ContextualIdentityService.remove(sourceUserContextId);
    ContextualIdentityService.remove(fixedUserContextId);
    controller.destroyTemporaryPanel();
    saveTemporaryWebPanelConfig({
      ...temporaryWebPanelConfig(),
      urlTemplate: originalConfig.urlTemplate,
      container: originalConfig.container,
    });
  }
}

async function testMultipleWindowsAreIsolatedAndCleanedUp(): Promise<void> {
  const controller = PanelNavigator.gPanelSidebar;
  assert(controller, "panel sidebar must be initialized");
  assertEquals(
    controller.openTemporaryPanelFromUrl("https://example.com/", "link", 0),
    true,
    "first window should open a temporary panel",
  );
  const firstId = controller.temporaryPanelInstance()?.id;
  assert(firstId, "first window instance should exist");

  const openWindow = (globalThis as unknown as { OpenBrowserWindow(): unknown })
    .OpenBrowserWindow;
  let otherWindow: TemporaryBrowserTestWindow | null = null;
  let otherId = "";
  try {
    const foreignWindow = openWindow() as TemporaryBrowserTestWindow;
    otherWindow = foreignWindow;
    await waitFor(
      () =>
        !!foreignWindow.gBrowserInit?.delayedStartupFinished &&
        !!foreignWindow.document.getElementById(
          "temporaryWebpanelOpenCurrentPageMenu",
        ),
      "second window temporary panel initialization",
    );

    const otherUrl = "https://example.com/other-window";
    const tab = foreignWindow.gBrowser?.addTab(otherUrl, {
      triggeringPrincipal: Services.scriptSecurityManager
        .getSystemPrincipal(),
      skipAnimation: true,
    });
    assert(tab, "second window test tab should exist");
    foreignWindow.gBrowser!.selectedTab = tab!;
    await waitFor(
      () => foreignWindow.gBrowser?.currentURI?.spec === otherUrl,
      "second window current URL",
    );

    const launcher = foreignWindow.document.getElementById(
      "temporaryWebpanelOpenCurrentPageMenu",
    ) as XULElement | null;
    assert(launcher, "second window launcher menu item should exist");
    const command = launcher!.ownerDocument.createEvent("Events");
    command.initEvent("command", true, true);
    launcher!.dispatchEvent(command);

    await waitFor(
      () =>
        !!foreignWindow.document.querySelector(
          ".panel-sidebar-panel.temporary[data-panel-id]",
        ),
      "second window temporary icon",
    );
    otherId = foreignWindow.document.querySelector(
      ".panel-sidebar-panel.temporary[data-panel-id]",
    )?.getAttribute("data-panel-id") ?? "";
    assert(otherId, "second window instance id should exist");
    assert(otherId !== firstId, "each window should have its own instance");
    assert(
      getTemporaryWebPanelRegistry().get(otherId),
      "second window instance should use the shared runtime registry",
    );

    controller.closePanel();
    await waitFor(
      () => !controller.temporaryPanelInstance(),
      "first window destruction",
    );
    assert(
      foreignWindow.document.querySelector(
        ".panel-sidebar-panel.temporary[data-panel-id]",
      ),
      "closing the first window panel must not destroy the second window instance",
    );
    assert(
      getTemporaryWebPanelRegistry().get(otherId),
      "second window instance should survive first window destruction",
    );

    foreignWindow.close();
    otherWindow = null;
    await waitFor(
      () => !getTemporaryWebPanelRegistry().get(otherId),
      "second window owner cleanup",
    );
  } finally {
    otherWindow?.close();
    if (otherId) {
      getTemporaryWebPanelRegistry().remove(otherId);
    }
    controller.destroyTemporaryPanel();
  }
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
        name: "hover preview visibility destroys only when hidden",
        fn: testHoverPreviewVisibilityDestroysOnlyWhenHidden,
      },
      {
        name: "opening during hover preview does not self destroy",
        fn: testOpeningDuringHoverPreviewDoesNotSelfDestroy,
      },
      {
        name: "user agent toggle keeps temporary instance",
        fn: testUserAgentToggleKeepsTemporaryInstance,
      },
      {
        name: "temporary user agent switch sends mobile header",
        fn: testTemporaryUserAgentSwitchSendsMobileHeader,
      },
      {
        name: "configured icon is used",
        fn: testConfiguredIconIsUsed,
      },
      {
        name: "temporary favicon does not use the network fallback",
        fn: testTemporaryFaviconDoesNotUseNetworkFallback,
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
        name: "stale search launch does not replace newer panel",
        fn: testStaleSearchLaunchDoesNotReplaceNewerPanel,
      },
      {
        name: "specific search engine",
        fn: testSpecificSearchEngine,
      },
      {
        name: "private window uses private default search engine",
        fn: testPrivateWindowUsesPrivateDefaultSearchEngine,
      },
      {
        name: "disablement guards and destruction",
        fn: testDisablementGuardsAndDestruction,
      },
      {
        name: "temporary width and zoom survive browser recreation",
        fn: testTemporaryWidthAndZoomSurviveBrowserRecreation,
      },
      {
        name: "open in main window replays POST data",
        fn: testOpenInMainWindowReplaysPostData,
      },
      {
        name: "temporary POST data reaches loopback and replay endpoints",
        fn: testTemporaryPostDataReachesLoopbackAndReplayEndpoints,
      },
      {
        name: "fullscreen suppression destroys and blocks temporary panels",
        fn: testFullscreenSuppressionDestroysAndBlocksTemporaryPanel,
      },
      {
        name: "additional visibility suppression states block temporary panels",
        fn: testAdditionalVisibilitySuppressionStates,
      },
      {
        name: "URL template and container inheritance",
        fn: testUrlTemplateAndContainerInheritance,
      },
      {
        name: "multiple windows are isolated and cleaned up",
        fn: testMultipleWindowsAreIsolatedAndCleanedUp,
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
