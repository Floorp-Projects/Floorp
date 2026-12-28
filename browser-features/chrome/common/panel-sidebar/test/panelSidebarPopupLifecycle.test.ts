// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";

import type {
  PanelSessionOwner,
  PopupWindow,
  SidebarAddonFixtures,
  SidebarFixturePolicyLookup,
  TemporarySidebarAddon,
  TemporarySidebarAddonManager,
} from "./types.ts";
import type { Panel } from "../utils/type.ts";
import type { WebPanelBrowserElement } from "../utils/web-panel-browser.ts";
import { runAllTests as runPanelSidebarLoadTests } from "./panelSidebarLoad.test.ts";
import { runAllTests as runUnreadBadgeTests } from "./panelSidebarUnreadBadge.test.ts";

function requestObservers(): Set<nsISupports> {
  const result = new Set<nsISupports>();
  const observers = Services.obs.enumerateObservers("http-on-modify-request");
  while (observers.hasMoreElements()) result.add(observers.getNext());
  return result;
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 600; attempt++) {
    if (check()) return;
    await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function installSidebarFixtureAddons(): Promise<SidebarAddonFixtures> {
  const root = Services.dirsvc.get("TmpD", Ci.nsIFile);
  root.append("floorp-sidebar-menu-qa");
  root.createUnique(Ci.nsIFile.DIRECTORY_TYPE!, 0o700);
  const manager = ChromeUtils.importESModule(
    "resource://gre/modules/AddonManager.sys.mjs",
  ).AddonManager as TemporarySidebarAddonManager;
  const installed: TemporarySidebarAddon[] = [];
  const cleanup = async () => {
    for (const addon of installed.reverse()) await addon.uninstall();
    if (root.exists()) root.remove(true);
  };
  try {
    const ids: [string, string] = [
      "sidebar-menu-a@example.invalid",
      "sidebar-menu-b@example.invalid",
    ];
    for (const [index, id] of ids.entries()) {
      const directory = root.clone();
      directory.append(String(index));
      directory.create(Ci.nsIFile.DIRECTORY_TYPE!, 0o700);
      const write = (name: string, text: string) => {
        const file = directory.clone();
        file.append(name);
        const output = Cc["@mozilla.org/network/file-output-stream;1"]
          .createInstance(Ci.nsIFileOutputStream);
        try {
          output.init(file, 0x02 | 0x08 | 0x20, 0o600, 0);
          output.write(text, text.length);
        } finally {
          output.close();
        }
      };
      write(
        "manifest.json",
        JSON.stringify({
          manifest_version: 2,
          name: `Sidebar QA ${index}`,
          version: "1.0",
          browser_specific_settings: { gecko: { id } },
          sidebar_action: {
            default_title: `Sidebar QA ${index}`,
            default_panel: "panel.html",
          },
        }),
      );
      write(
        "panel.html",
        '<title>Extension fixture</title><script src="panel.js"></script>',
      );
      // This script belongs solely to the account-free extension fixture.
      write("panel.js", "document.title='extension-session-'+Math.random();");
      installed.push(await manager.installTemporaryAddon(directory));
    }
    const { WebExtensionPolicy } = Cu.getGlobalForObject(
      Services,
    ) as unknown as SidebarFixturePolicyLookup;
    const urlFor = (id: string) => {
      const policy = WebExtensionPolicy.getByID(id);
      assert(policy, "temporary extension has an active native policy");
      return policy.getURL("panel.html");
    };
    return { ids, urls: [urlFor(ids[0]), urlFor(ids[1])], cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** Exercise native commands against initialized and still-queued replacements. */
async function testStalePanelCommands(owner: PopupWindow): Promise<void> {
  const key = "floorp.panelSidebar.data", doc = owner.document;
  let fixtureId = "command-fixture", caseNumber = 0;
  const pause = () =>
    new Promise<void>((resolve) => globalThis.setTimeout(resolve, 160));
  const host = () =>
    doc.getElementById(`sidebar-panel-${fixtureId}`) as unknown as
      | XULBrowserElement
      | null;
  const inner = (): WebPanelBrowserElement | undefined => {
    if (!host()) return undefined;
    const child = ChromeUtils.waiveXrays(host()!.contentWindow);
    return child?.floorpWebPanelContentBrowser ??
      child?.document.getElementById("webext-panels-browser");
  };
  const content = (): WebPanelBrowserElement | null => inner() ?? host();
  const ready = () =>
    !!inner()?.browsingContext?.currentWindowGlobal?.documentTitle.startsWith(
      "command-session-",
    );
  const write = (panel: Panel) =>
    Services.prefs.setStringPref(
      key,
      JSON.stringify({ data: [{ ...panel, id: fixtureId }] }),
    );
  const click = () =>
    doc.querySelector(`[data-panel-id="${fixtureId}"]`)?.dispatchEvent(
      new MouseEvent("click", { bubbles: true }),
    );
  const command = async (name: string) => {
    (doc.getElementById("webpanel-context") as unknown as XULPopupElement)
      .hidePopup();
    await pause();
    owner.focus();
    doc.querySelector(`[data-panel-id="${fixtureId}"]`)?.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true }),
    );
    const item = doc.querySelector(
      `[data-floorp-context-menu-key="floorp.webpanel.${name}"]`,
    );
    assert(item, `native ${name} command exists`);
    return item;
  };
  const base: Panel = {
    id: "command-fixture",
    type: "web",
    url: "data:text/html," +
      encodeURIComponent(
        "<script>document.title='command-session-'+Math.random()</script>",
      ),
    width: 300,
    userContextId: 0,
    icon: null,
    zoomLevel: null,
    userAgent: false,
    extensionId: null,
    loadAtStartupForBadges: false,
  };
  const fixtures = await installSidebarFixtureAddons();
  const extensionReady = () =>
    !!inner()?.browsingContext?.currentWindowGlobal?.documentTitle.startsWith(
      "extension-session-",
    );
  const variants: Partial<Panel>[] = [
    { url: base.url + "%20" },
    { userContextId: 1 },
    { type: "static", url: "floorp//bookmarks" },
    { type: "extension", url: null, extensionId: fixtures.ids[1] },
  ];
  try {
    for (
      const name of ["unload", "delete", "mute", "zoom-in", "change-user-agent"]
    ) {
      for (const variant of variants) {
        fixtureId = `command-${name}-${caseNumber++}`;
        Services.prefs.setStringPref(key, '{"data":[]}');
        await pause();
        write(base);
        await pause();
        click();
        await waitFor(ready, `original ${fixtureId} page initializes`);
        const captured = await command(name),
          oldHost = host(),
          replacement = { ...base, ...variant };
        write(replacement);
        if (variant.extensionId && !variant.type) await pause();
        else {await waitFor(() =>
            !!host() && host() !== oldHost, "replacement host mounts");}
        // Native menus can defer child startup even in the default container.
        // Never wait for readiness while holding the menu that can block it.
        // Check initialized documents below or wait for the queued load after
        // the real command dismisses the popup.
        if (replacement.type === "web") await pause();
        if (replacement.type === "static") {
          await waitFor(
            () =>
              content()?.currentURI?.spec ===
                "chrome://browser/content/places/bookmarksSidebar.xhtml",
            "static replacement commits",
          );
        }
        if (replacement.type === "extension") {
          await waitFor(
            extensionReady,
            "registered replacement extension page initializes",
          );
        }
        if (replacement.type === "extension") {
          assertEquals(
            inner()?.currentURI?.spec,
            fixtures.urls[1],
            "replacement loads the intended registered extension",
          );
        }
        const before = {
          prefs: Services.prefs.getStringPref(key),
          host: host(),
          hostContext: host()?.browsingContext?.id,
          inner: inner(),
          browser: content(),
          ready: ready() || extensionReady(),
          selection: owner.gFloorpPanelSidebarCurrentPanel,
          muted: content()?.audioMuted,
          zoom: content()?.fullZoom,
          context: content()?.browsingContext?.id,
          window: content()?.browsingContext?.currentWindowGlobal
            ?.innerWindowId,
          title: content()?.browsingContext?.currentWindowGlobal?.documentTitle,
        };
        captured.dispatchEvent(new Event("command"));
        await pause();
        assertEquals(
          Services.prefs.getStringPref(key),
          before.prefs,
          `stale ${name} preserves full preferences`,
        );
        assertEquals(host(), before.host, `stale ${name} preserves host`);
        assertEquals(
          host()?.browsingContext?.id,
          before.hostContext,
          `stale ${name} preserves host context`,
        );
        assertEquals(
          owner.gFloorpPanelSidebarCurrentPanel,
          before.selection,
          `stale ${name} preserves selection`,
        );
        if (before.ready || replacement.type !== "web") {
          assertEquals(
            content(),
            before.browser,
            `stale ${name} preserves content browser`,
          );
          assertEquals(
            content()?.audioMuted,
            before.muted,
            `stale ${name} preserves mute`,
          );
          assertEquals(
            content()?.fullZoom,
            before.zoom,
            `stale ${name} preserves zoom`,
          );
          assertEquals(
            content()?.browsingContext?.id,
            before.context,
            `stale ${name} preserves context`,
          );
          assertEquals(
            content()?.browsingContext?.currentWindowGlobal?.innerWindowId,
            before.window,
            `stale ${name} preserves document`,
          );
          if (before.ready) {
            assertEquals(
              content()?.browsingContext?.currentWindowGlobal?.documentTitle,
              before.title,
              `stale ${name} preserves fixture state`,
            );
          }
        } else {
          await waitFor(
            ready,
            `queued ${fixtureId} replacement initializes after menu dismissal`,
          );
          if (before.inner) {
            assertEquals(
              inner(),
              before.inner,
              "queued content browser is retained",
            );
          }
          assertEquals(
            inner()?.audioMuted,
            false,
            "queued replacement is not muted",
          );
          assertEquals(
            inner()?.fullZoom,
            1,
            "queued replacement is not zoomed",
          );
          assertEquals(
            Services.prefs.getStringPref(key),
            before.prefs,
            "queued initialization preserves complete settings",
          );
        }
        if (replacement.type === "web") {
          assertEquals(
            inner()?.currentURI?.spec,
            replacement.url,
            "stale command preserves replacement destination",
          );
          assertEquals(
            inner()?.browsingContext?.currentWindowGlobal?.documentPrincipal
              ?.userContextId,
            replacement.userContextId ?? 0,
            "replacement content uses the approved container",
          );
        }
      }
      fixtureId = `command-${name}-fresh`;
      Services.prefs.setStringPref(key, '{"data":[]}');
      await pause();
      write(base);
      await pause();
      click();
      await waitFor(ready, "fresh command page initializes");
      const oldHost = host(),
        oldZoom = inner()?.fullZoom,
        oldMute = inner()?.audioMuted;
      assert(
        typeof oldZoom === "number" && typeof oldMute === "boolean",
        "fresh content exposes command state",
      );
      (await command(name)).dispatchEvent(new Event("command"));
      if (name === "unload") {
        await waitFor(() => !host(), "fresh unload succeeds");
      } else if (name === "delete") {
        await waitFor(
          () => JSON.parse(Services.prefs.getStringPref(key)).data.length === 0,
          "fresh delete succeeds",
        );
      } else if (name === "mute") {
        await waitFor(
          () => inner()?.audioMuted === !oldMute,
          "fresh mute succeeds",
        );
        (await command(name)).dispatchEvent(new Event("command"));
        await waitFor(
          () => inner()?.audioMuted === oldMute,
          "second native mute command restores the original state",
        );
      } else if (name === "zoom-in") {
        await waitFor(
          () => Number(inner()?.fullZoom) > oldZoom,
          "fresh zoom succeeds",
        );
      } else {await waitFor(() =>
          host() !== oldHost &&
          JSON.parse(Services.prefs.getStringPref(key)).data[0].userAgent ===
            true, "fresh user-agent change succeeds");}
      if (name === "change-user-agent") {
        await waitFor(ready, "fresh user-agent child initializes");
        const child = ChromeUtils.waiveXrays(
          host()!.contentWindow,
        ) as PopupWindow;
        assertEquals(
          child.floorpBmsUserAgent,
          true,
          "approved user-agent choice is applied in the native child",
        );
        assertEquals(
          Services.prefs.getStringPref(key),
          JSON.stringify({
            data: [{ ...base, id: fixtureId, userAgent: true }],
          }),
          "fresh user-agent command preserves all other fields",
        );
      }
    }
    // Extension -> extension edits isolate the extensionId comparison itself.
    for (const name of ["unload", "delete"]) {
      fixtureId = `extension-${name}`;
      const original = {
        ...base,
        type: "extension" as const,
        url: null,
        extensionId: fixtures.ids[0],
      };
      Services.prefs.setStringPref(key, '{"data":[]}');
      await pause();
      write(original);
      await pause();
      click();
      await waitFor(extensionReady, "first registered extension initializes");
      assertEquals(
        inner()?.currentURI?.spec,
        fixtures.urls[0],
        "original registered extension destination",
      );
      const captured = await command(name), previous = host();
      write({ ...original, extensionId: fixtures.ids[1] });
      await waitFor(
        () => !!host() && host() !== previous && extensionReady(),
        "extension destination replacement initializes",
      );
      assertEquals(
        inner()?.currentURI?.spec,
        fixtures.urls[1],
        "intended second extension destination",
      );
      const before = {
        prefs: Services.prefs.getStringPref(key),
        host: host(),
        browser: inner(),
        context: inner()?.browsingContext?.id,
        window: inner()?.browsingContext?.currentWindowGlobal?.innerWindowId,
        title: inner()?.browsingContext?.currentWindowGlobal?.documentTitle,
        selected: owner.gFloorpPanelSidebarCurrentPanel,
      };
      captured.dispatchEvent(new Event("command"));
      await pause();
      assertEquals(
        Services.prefs.getStringPref(key),
        before.prefs,
        "stale extension command preserves complete settings",
      );
      assertEquals(
        host(),
        before.host,
        "stale extension command preserves host",
      );
      assertEquals(
        inner(),
        before.browser,
        "stale extension command preserves browser",
      );
      assertEquals(
        inner()?.browsingContext?.id,
        before.context,
        "stale extension command preserves context",
      );
      assertEquals(
        inner()?.browsingContext?.currentWindowGlobal?.innerWindowId,
        before.window,
        "stale extension command preserves document",
      );
      assertEquals(
        inner()?.browsingContext?.currentWindowGlobal?.documentTitle,
        before.title,
        "stale extension command preserves fixture state",
      );
      assertEquals(
        owner.gFloorpPanelSidebarCurrentPanel,
        before.selected,
        "stale extension command preserves selection",
      );
      (await command(name)).dispatchEvent(new Event("command"));
      if (name === "unload") {
        await waitFor(() => !host(), "fresh extension unload succeeds");
      } else {await waitFor(
          () => JSON.parse(Services.prefs.getStringPref(key)).data.length === 0,
          "fresh extension delete succeeds",
        );}
    }
  } finally {
    Services.prefs.setStringPref(key, '{"data":[]}');
    await pause();
    await fixtures.cleanup();
  }
}

async function testPaymentPopupDoesNotPreloadSidebar(): Promise<void> {
  const prefs = ["floorp.panelSidebar.enabled", "floorp.panelSidebar.data"];
  const previous = prefs.map((name) => ({
    name,
    owned: Services.prefs.prefHasUserValue(name),
    value: name.endsWith("enabled")
      ? Services.prefs.getBoolPref(name, true)
      : Services.prefs.getStringPref(name, "{}"),
  }));
  let popup: PopupWindow | null = null;
  let control: PopupWindow | null = null;
  let secondControl: PopupWindow | null = null;
  const offline = Services.io.offline;
  const manageOfflineStatus = Services.io.manageOfflineStatus;
  try {
    // Browser-creation test only: use an eligible destination while completely
    // disabling network access. No signed-in account or external response is
    // needed; the embedded browser must still be created in the control.
    Services.io.manageOfflineStatus = false;
    Services.io.offline = true;
    Services.prefs.setBoolPref(prefs[0], true);
    const fixture = {
      id: "popup-lifecycle-fixture",
      type: "web",
      url: "https://web.whatsapp.com/",
      icon: null,
      zoomLevel: null,
      userAgent: null,
      extensionId: null,
      width: 300,
      userContextId: 0,
      badgeStartupIdentity: JSON.stringify([
        "web",
        "https://web.whatsapp.com/",
        0,
      ]),
      loadAtStartupForBadges: true,
    };
    const retained = { ...fixture, id: "retained-panel" };
    const revoked = { ...fixture, id: "revoked-panel" };
    Services.prefs.setStringPref(
      prefs[1],
      JSON.stringify({ data: [fixture, retained, revoked] }),
    );
    const beforeNormalObservers = requestObservers();
    control = Services.ww.openWindow(
      window as unknown as mozIDOMWindowProxy,
      "chrome://browser/content/browser.xhtml",
      "_blank",
      "chrome,dialog=no,all=yes,toolbar=yes,menubar=yes,location=yes,width=700,height=600",
      null as unknown as nsISupports,
    ) as PopupWindow;
    const normal = ChromeUtils.waiveXrays(control) as PopupWindow;
    normal.focus();
    try {
      await waitFor(
        () => !!normal.gBrowserInit?.delayedStartupFinished,
        "normal delayed startup",
      );
    } catch (error) {
      throw new Error(`${String(error)}; startup=${
        JSON.stringify({
          closed: normal.closed,
          ready: normal.document.readyState,
          url: normal.location.href,
          child: normal.floorpWebPanelWindow,
          taskbar: normal.document.documentElement.getAttribute("taskbartab"),
          selectedURI: normal.gBrowser?.selectedBrowser?.currentURI?.spec,
          enabled: Services.prefs.getBoolPref(prefs[0], true),
          errors: Services.console.getMessageArray().map((item) => item.message)
            .filter((text) => /TypeError|NS_ERROR|Exception|Error:/.test(text))
            .slice(-8).map((text) => text.slice(0, 500)),
        })
      }`);
    }
    try {
      await waitFor(
        () =>
          normal.document.querySelectorAll(".sidebar-panel-browser").length ===
            3,
        "eligible normal-window startup panel",
      );
    } catch (error) {
      throw new Error(
        `${error}; toolbar=${normal.toolbar.visible}; box=${!!normal.document
          .getElementById("panel-sidebar-box")}; pref=${
          Services.prefs.getStringPref(prefs[1])
        }`,
      );
    }
    assertEquals(normal.toolbar.visible, true, "ordinary window control");
    assert(
      normal.document.getElementById("sidebar-panel-popup-lifecycle-fixture"),
      "the same eligible startup panel is actually mounted in a normal window",
    );
    const embedded = normal.document.getElementById(
      "sidebar-panel-popup-lifecycle-fixture",
    ) as unknown as XULBrowserElement;
    await waitFor(
      () =>
        !!ChromeUtils.waiveXrays(embedded.contentWindow)
          ?.floorpWebPanelContentBrowser,
      "embedded child content browser initialization",
    );
    secondControl = Services.ww.openWindow(
      window as unknown as mozIDOMWindowProxy,
      "chrome://browser/content/browser.xhtml",
      "_blank",
      "chrome,dialog=no,all=yes,toolbar=yes,menubar=yes,location=yes,width=700,height=600",
      null as unknown as nsISupports,
    ) as PopupWindow;
    const second = ChromeUtils.waiveXrays(secondControl) as PopupWindow;
    second.focus();
    await waitFor(
      () =>
        second.document.querySelectorAll(".sidebar-panel-browser").length === 3,
      "second owning window preloads the panel",
    );
    const popupObserverBaseline = requestObservers();
    assert(
      [...popupObserverBaseline].some((observer) =>
        !beforeNormalObservers.has(observer)
      ),
      "normal-window controls register request observers",
    );
    popup = Services.ww.openWindow(
      window as unknown as mozIDOMWindowProxy,
      "chrome://browser/content/browser.xhtml",
      "_blank",
      "chrome,dialog=no,all=no,location=yes,width=420,height=500",
      // WindowWatcher accepts a null argument list; the generated IDL type
      // does not currently include that nullable case.
      null as unknown as nsISupports,
    ) as PopupWindow;
    const owner = ChromeUtils.waiveXrays(popup) as PopupWindow;
    await waitFor(
      () => !!owner.gBrowserInit?.delayedStartupFinished,
      "popup delayed startup",
    );
    await owner.delayedStartupPromise;
    assertEquals(
      owner.toolbar.visible,
      false,
      "fixture is a native script popup",
    );
    await owner.SidebarController?.promiseInitialized;
    // Check throughout a bounded observation interval after native startup,
    // rather than taking a single sample before delayed mounting can occur.
    for (let sample = 0; sample < 40; sample++) {
      assertEquals(
        owner.document.querySelectorAll(".sidebar-panel-browser").length,
        0,
        "no delayed startup browser may appear in the popup",
      );
      await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 50));
    }
    assertEquals(
      owner.document.querySelectorAll(".sidebar-panel-browser").length,
      0,
      "payment popups must not inherit or preload messaging panels",
    );
    assert(
      owner.gBrowser?.selectedBrowser,
      "native popup content browser remains available",
    );
    assert(
      [...requestObservers()].every((observer) =>
        popupObserverBaseline.has(observer)
      ),
      "popup adds no request observer",
    );
    owner.close();
    popup = null;
    await waitFor(() => owner.closed, "popup closes");
    assert(
      [...requestObservers()].every((observer) =>
        popupObserverBaseline.has(observer)
      ),
      "popup close adds no request observer",
    );
    const retainedHosts = [normal, second].map((w) =>
      w.document.getElementById("sidebar-panel-retained-panel")
    );
    const retainedContent: XULBrowserElement[] = [];
    const retainedContexts: number[] = [];
    const documents: { id: number; marker: string }[] = [];
    const checkDocument = (index: number) => {
      const page = retainedContent[index].browsingContext?.currentWindowGlobal;
      assertEquals(
        page?.innerWindowId,
        documents[index].id,
        "same retained document",
      );
      assertEquals(
        page?.documentTitle,
        documents[index].marker,
        "same retained page state",
      );
    };
    // Open explicitly before navigating to the off-service test document.
    // A badge-only preload must now discard that navigation.
    for (const w of [normal, second]) {
      const button = w.document.querySelector(
        '[data-panel-id="retained-panel"]',
      );
      assert(button, "retained panel button exists");
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await waitFor(
        () => w.gFloorpPanelSidebarCurrentPanel === retained.id,
        "retained panel is selected",
      );
    }
    for (const host of retainedHosts) {
      await waitFor(
        () =>
          !!ChromeUtils.waiveXrays(
            (host as unknown as XULBrowserElement).contentWindow,
          )?.floorpWebPanelContentBrowser,
        "retained content initializes",
      );
      const browser = ChromeUtils.waiveXrays(
        (host as unknown as XULBrowserElement).contentWindow,
      ).floorpWebPanelContentBrowser as XULBrowserElement;
      retainedContent.push(browser);
      assert(
        browser.browsingContext,
        "retained content has a browsing context",
      );
      retainedContexts.push(browser.browsingContext.id);
      browser.loadURI(
        Services.io.newURI(
          "data:text/html," +
            encodeURIComponent(
              "<script>document.title='retained-'+Math.random()</script>",
            ),
        ),
        {
          triggeringPrincipal: Services.scriptSecurityManager
            .getSystemPrincipal(),
        },
      );
      await waitFor(
        () =>
          !!browser.browsingContext?.currentWindowGlobal?.documentTitle
            .startsWith("retained-"),
        "per-load marker",
      );
      const page = browser.browsingContext!.currentWindowGlobal!;
      documents.push({ id: page.innerWindowId, marker: page.documentTitle });
    }
    const checkSessions: Array<() => void> = [];
    for (const [index, owner] of [normal, second].entries()) {
      const w = owner as PanelSessionOwner;
      const tabs = w.gBrowser;
      const selected = tabs.addTrustedTab("about:robots#owner-" + index);
      tabs.selectedTab = selected;
      const closedUrl = "about:license#closed-" + index;
      const closed = tabs.addTrustedTab(closedUrl);
      await waitFor(() =>
        closed.linkedBrowser.currentURI?.spec === closedUrl &&
        selected.linkedBrowser.currentURI?.spec ===
          "about:robots#owner-" + index, "ordinary tabs loaded");
      const history = () => w.SessionStore.getClosedTabDataForWindow(w);
      tabs.removeTab(closed, { animate: false });
      await waitFor(
        () =>
          history().some((record) =>
            record.state.entries.some((entry) => entry.url === closedUrl)
          ),
        "closed tab retained",
      );
      const session = () =>
        JSON.stringify({
          order: Array.from(
            tabs.tabs,
            (tab) => [
              tab.linkedBrowser.currentURI?.spec,
              tab.linkedBrowser.browsingContext?.id,
              tab.linkedBrowser.browsingContext?.currentWindowGlobal
                ?.innerWindowId,
            ],
          ),
          closed: history().map((r) => [
            r.closedId,
            r.state.entries.map((e) => e.url),
          ]),
          vertical: tabs.tabContainer.verticalMode,
        });
      const initial = session();
      const browsers = Array.from(tabs.tabs, (tab) => tab.linkedBrowser);
      checkSessions.push(() => {
        assertEquals(
          tabs.selectedTab,
          selected,
          "ordinary tab remains selected",
        );
        assertEquals(
          session(),
          initial,
          "order, documents, layout and closed history preserved",
        );
        browsers.forEach((browser, i) =>
          assertEquals(
            tabs.tabs[i].linkedBrowser,
            browser,
            "tab browser preserved",
          )
        );
      });
    }
    Services.prefs.setStringPref(
      prefs[1],
      JSON.stringify({ data: [retained, revoked] }),
    );
    for (const w of [normal, second]) {
      await waitFor(
        () =>
          !w.document.getElementById("sidebar-panel-popup-lifecycle-fixture"),
        "deleted background panel unloads",
      );
    }
    retainedContent.forEach((_, index) => checkDocument(index));
    checkSessions.forEach((check) => check());
    // Reorder and resize the retained panel while revoking the unopened host.
    Services.prefs.setStringPref(
      prefs[1],
      JSON.stringify({
        data: [{ ...revoked, loadAtStartupForBadges: false }, {
          ...retained,
          width: 420,
        }],
      }),
    );
    for (const [index, w] of [normal, second].entries()) {
      await waitFor(
        () => !w.document.getElementById("sidebar-panel-revoked-panel"),
        "revoked background panel unloads",
      );
      assertEquals(
        w.document.getElementById("sidebar-panel-retained-panel"),
        retainedHosts[index],
        "retained browser identity survives reconciliation",
      );
      checkDocument(index);
      const inner = ChromeUtils.waiveXrays(
        (retainedHosts[index] as unknown as XULBrowserElement).contentWindow,
      ).floorpWebPanelContentBrowser as XULBrowserElement;
      assertEquals(
        inner,
        retainedContent[index],
        "retained content browser identity survives reconciliation",
      );
      assertEquals(
        inner.browsingContext?.id,
        retainedContexts[index],
        "retained browsing context survives reconciliation",
      );
      assertEquals(
        w.gFloorpPanelSidebarCurrentPanel,
        retained.id,
        "retained selection survives reconciliation",
      );
      assertEquals(
        retainedHosts[index]?.hasAttribute("hidden"),
        false,
        "retained browser remains visible",
      );
    }
    checkSessions.forEach((check) => check());
    // Leave an unchecked menu open, then replace its identity through Hub.
    // The stale explicit enable must not authorize that replacement.
    Services.prefs.setStringPref(
      prefs[1],
      JSON.stringify({
        data: [{ ...retained, loadAtStartupForBadges: false }],
      }),
    );
    const oldForeground = normal.document.getElementById(
      "sidebar-panel-retained-panel",
    );
    normal.document.querySelector('[data-panel-id="retained-panel"]')
      ?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    const staleChoice = normal.document.querySelector(
      '[data-floorp-context-menu-key="floorp.webpanel.load-at-startup-for-badges"]',
    );
    assert(staleChoice, "startup menu choice exists");
    const edited = {
      ...retained,
      url: "https://chat.google.com/",
      loadAtStartupForBadges: true,
    };
    Services.prefs.setStringPref(prefs[1], JSON.stringify({ data: [edited] }));
    for (const w of [normal, second]) {
      await waitFor(
        () =>
          w.gFloorpPanelSidebarCurrentPanel === retained.id &&
          !!w.document.getElementById("sidebar-panel-retained-panel") &&
          w.document.getElementById("sidebar-panel-retained-panel") !==
            retainedHosts[w === normal ? 0 : 1],
        "foreground identity edit reopens without hiding the sidebar",
      );
    }
    assert(
      normal.document.getElementById("sidebar-panel-retained-panel") !==
        oldForeground,
      "foreground host changes for edited destination",
    );
    staleChoice.dispatchEvent(new Event("command"));
    assertEquals(
      JSON.parse(Services.prefs.getStringPref(prefs[1])).data[0]
        .badgeStartupIdentity,
      retained.badgeStartupIdentity,
      "stale menu cannot enable replacement identity",
    );
    normal.document.getElementById("webpanel-context")?.dispatchEvent(
      new Event("popuphiding"),
    );
    normal.document.querySelector('[data-panel-id="retained-panel"]')
      ?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    const startupChecked = () =>
      normal.document.querySelector(
        '[data-floorp-context-menu-key="floorp.webpanel.load-at-startup-for-badges"]',
      )?.getAttribute("checked") === "true";
    assert(!startupChecked(), "stale consent appears unchecked");
    normal.document.querySelector(
      '[data-floorp-context-menu-key="floorp.webpanel.load-at-startup-for-badges"]',
    )?.dispatchEvent(new Event("command"));
    assertEquals(
      JSON.parse(Services.prefs.getStringPref(prefs[1])).data[0]
        .loadAtStartupForBadges,
      true,
      "fresh menu can enable current identity",
    );
    assertEquals(
      JSON.parse(Services.prefs.getStringPref(prefs[1])).data[0]
        .badgeStartupIdentity,
      JSON.stringify(["web", edited.url, 0]),
      "fresh approval binds current destination",
    );
    normal.document.getElementById("webpanel-context")?.dispatchEvent(
      new Event("popuphiding"),
    );
    normal.document.querySelector('[data-panel-id="retained-panel"]')
      ?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    assert(startupChecked(), "renewed consent appears checked");
    normal.document.getElementById("webpanel-context")?.dispatchEvent(
      new Event("popuphiding"),
    );
    const oldConfigOwned = Services.prefs.prefHasUserValue(
      "floorp.panelSidebar.config",
    );
    const oldConfig = Services.prefs.getStringPref(
      "floorp.panelSidebar.config",
      "{}",
    );
    try {
      Services.prefs.setStringPref(
        "floorp.panelSidebar.config",
        JSON.stringify({ ...JSON.parse(oldConfig), autoUnload: true }),
      );
      for (const w of [normal, second]) {
        w.document.querySelector('[data-panel-id="retained-panel"]')
          ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await waitFor(
          () => w.gFloorpPanelSidebarCurrentPanel === null,
          "active panel closes",
        );
        assert(
          w.document.getElementById("sidebar-panel-retained-panel"),
          "closed badge panel stays loaded while opted in",
        );
      }
      Services.prefs.setStringPref(
        prefs[1],
        JSON.stringify({
          data: [{ ...edited, loadAtStartupForBadges: false }],
        }),
      );
      for (const w of [normal, second]) {
        await waitFor(
          () => !w.document.getElementById("sidebar-panel-retained-panel"),
          "revocation unloads a closed badge-only host",
        );
      }
      await testStalePanelCommands(normal);
      // Auto Unload applies to explicit close, not ordinary panel switches or
      // enabling the setting while an existing panel is hidden.
      const first = {
        ...retained,
        id: "switch-first",
        url: "data:text/html," +
          encodeURIComponent(
            "<script>document.title='session-'+Math.random()</script>",
          ),
        loadAtStartupForBadges: false,
      };
      const next = { ...first, id: "switch-next" };
      Services.prefs.setStringPref(
        prefs[1],
        JSON.stringify({ data: [first, next] }),
      );
      const firstHosts: Element[] = [];
      const sessions: {
        browser: XULBrowserElement;
        context: number;
        window: number;
        uri: string;
        pageState: string;
      }[] = [];
      for (const w of [normal, second]) {
        w.document.querySelector('[data-panel-id="switch-first"]')
          ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await waitFor(
          () => !!w.document.getElementById("sidebar-panel-switch-first"),
          "ordinary first panel opens",
        );
        const host = w.document.getElementById("sidebar-panel-switch-first")!;
        firstHosts.push(host);
        await waitFor(
          () =>
            !!ChromeUtils.waiveXrays(
              (host as unknown as XULBrowserElement).contentWindow,
            )?.floorpWebPanelContentBrowser?.browsingContext
              ?.currentWindowGlobal?.documentTitle.startsWith("session-"),
          "first inner page initializes",
        );
        const browser = ChromeUtils.waiveXrays(
          (host as unknown as XULBrowserElement).contentWindow,
        ).floorpWebPanelContentBrowser as XULBrowserElement;
        sessions.push({
          browser,
          context: browser.browsingContext!.id,
          window: browser.browsingContext!.currentWindowGlobal!.innerWindowId,
          uri: browser.currentURI!.spec,
          pageState:
            browser.browsingContext!.currentWindowGlobal!.documentTitle,
        });
        w.document.querySelector('[data-panel-id="switch-next"]')
          ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await waitFor(
          () => w.gFloorpPanelSidebarCurrentPanel === next.id,
          "switch selects next panel",
        );
        assert(host.isConnected, "switching retains the first ordinary panel");
        await waitFor(
          () =>
            !!ChromeUtils.waiveXrays(
              (w.document.getElementById(
                "sidebar-panel-switch-next",
              ) as unknown as XULBrowserElement)?.contentWindow,
            )?.floorpWebPanelContentBrowser?.browsingContext
              ?.currentWindowGlobal?.documentTitle.startsWith("session-"),
          "second inner page initializes",
        );
      }
      Services.prefs.setStringPref(
        "floorp.panelSidebar.config",
        JSON.stringify({ ...JSON.parse(oldConfig), autoUnload: false }),
      );
      Services.prefs.setStringPref(
        "floorp.panelSidebar.config",
        JSON.stringify({ ...JSON.parse(oldConfig), autoUnload: true }),
      );
      for (const [index, w] of [normal, second].entries()) {
        assertEquals(
          w.document.getElementById("sidebar-panel-switch-first"),
          firstHosts[index],
          "enabling Auto Unload does not unload an already hidden panel",
        );
        w.document.querySelector('[data-panel-id="switch-first"]')
          ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        const state = sessions[index];
        const toggleFloat = () =>
          w.document.getElementById("panel-sidebar-float")!.dispatchEvent(
            new Event("command"),
          );
        toggleFloat();
        try {
          await waitFor(
            () =>
              w.document.getElementById("panel-sidebar-box")?.getAttribute(
                "data-floating",
              ) === "true",
            "floating mode",
          );
          await new Promise<void>((resolve) =>
            w.requestAnimationFrame(() =>
              w.requestAnimationFrame(() => resolve())
            )
          );
          const outside = w.gBrowser!.selectedBrowser!;
          outside.focus();
          outside.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
          await waitFor(
            () => w.gFloorpPanelSidebarCurrentPanel === null,
            "outside dismissal",
          );
          assert(
            firstHosts[index].isConnected && state.browser.isConnected,
            "floating dismissal retains host and browser",
          );
          assertEquals(
            state.browser.browsingContext!.id,
            state.context,
            "dismissed context",
          );
          const page = state.browser.browsingContext!.currentWindowGlobal!;
          assertEquals(page.innerWindowId, state.window, "dismissed document");
          assertEquals(page.documentTitle, state.pageState, "dismissed marker");
          w.document.getElementById(first.id)!.dispatchEvent(
            new MouseEvent("click", { bubbles: true }),
          );
          await waitFor(
            () => w.gFloorpPanelSidebarCurrentPanel === first.id,
            "reopen dismissed panel",
          );
        } finally {
          toggleFloat();
        }

        const browser = ChromeUtils.waiveXrays(
          (firstHosts[index] as unknown as XULBrowserElement).contentWindow,
        ).floorpWebPanelContentBrowser as XULBrowserElement;
        assertEquals(
          browser,
          state.browser,
          "returning reuses initialized content browser",
        );
        assertEquals(
          browser.browsingContext!.id,
          state.context,
          "browsing context survives switching and setting changes",
        );
        assertEquals(
          browser.browsingContext!.currentWindowGlobal!.innerWindowId,
          state.window,
          "loaded document is not recreated",
        );
        assertEquals(
          browser.currentURI!.spec,
          state.uri,
          "loaded page URI is preserved",
        );
        assertEquals(
          browser.browsingContext!.currentWindowGlobal!.documentTitle,
          state.pageState,
          "fixture page state survives switching and returning",
        );
        const nextBrowser = ChromeUtils.waiveXrays(
          (w.document.getElementById(
            "sidebar-panel-switch-next",
          ) as unknown as XULBrowserElement).contentWindow,
        ).floorpWebPanelContentBrowser as XULBrowserElement;
        w.document.querySelector('[data-panel-id="switch-next"]')
          ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        w.document.querySelector('[data-panel-id="switch-next"]')
          ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await waitFor(
          () => !w.document.getElementById("sidebar-panel-switch-next"),
          "explicit close still unloads an ordinary panel",
        );
        await waitFor(
          () => !nextBrowser.browsingContext?.currentWindowGlobal,
          "explicit close discards only the second content",
        );
        assertEquals(
          browser.browsingContext!.currentWindowGlobal!.documentTitle,
          state.pageState,
          "first page state survives closing second panel",
        );
        assert(
          firstHosts[index].isConnected,
          "closing the next panel preserves the earlier hidden panel",
        );
      }
    } finally {
      if (oldConfigOwned) {
        Services.prefs.setStringPref("floorp.panelSidebar.config", oldConfig);
      } else Services.prefs.clearUserPref("floorp.panelSidebar.config");
    }
  } finally {
    popup?.close();
    control?.close();
    secondControl?.close();
    Services.io.offline = offline;
    Services.io.manageOfflineStatus = manageOfflineStatus;
    for (const saved of previous) {
      if (!saved.owned) Services.prefs.clearUserPref(saved.name);
      else if (typeof saved.value === "boolean") {
        Services.prefs.setBoolPref(saved.name, saved.value);
      } else Services.prefs.setStringPref(saved.name, saved.value);
    }
  }
}

async function testQueuedChildRejectsChangedApproval(): Promise<void> {
  const name = "floorp.panelSidebar.data";
  const owned = Services.prefs.prefHasUserValue(name);
  const previous = Services.prefs.getStringPref(name, "{}");
  const enabledOwned = Services.prefs.prefHasUserValue(
    "floorp.panelSidebar.enabled",
  );
  const enabled = Services.prefs.getBoolPref(
    "floorp.panelSidebar.enabled",
    true,
  );
  const offline = Services.io.offline;
  const manageOfflineStatus = Services.io.manageOfflineStatus;
  const original = {
    id: "queued-approval",
    type: "web",
    url: "https://web.whatsapp.com/",
    userContextId: 0,
    width: 300,
    icon: null,
    zoomLevel: null,
    userAgent: null,
    extensionId: null,
    badgeStartupIdentity: JSON.stringify([
      "web",
      "https://web.whatsapp.com/",
      0,
    ]),
    loadAtStartupForBadges: true,
  };
  const identity = JSON.stringify([original.type, original.url, 0]);
  let child: XULBrowserElement | null = null;
  try {
    Services.io.manageOfflineStatus = false;
    Services.io.offline = true;
    for (
      const changed of [
        original,
        { ...original, url: "https://chat.google.com/" },
        { ...original, userContextId: 1 },
        { ...original, loadAtStartupForBadges: false },
        { ...original, badgeStartupIdentity: undefined },
        { ...original, badgeStartupIdentity: "wrong" },
      ]
    ) {
      Services.prefs.setBoolPref("floorp.panelSidebar.enabled", true);
      // Host approval was captured before this edit. The child starts later.
      Services.prefs.setStringPref(name, JSON.stringify({ data: [changed] }));
      child = document.createXULElement(
        "browser",
      ) as unknown as XULBrowserElement;
      child.setAttribute("data-panel-background-only", "true");
      child.setAttribute("width", "400");
      child.setAttribute("height", "400");
      child.setAttribute(
        "src",
        `chrome://browser/content/browser.xhtml?floorpWebPanelId=${original.id}&floorpWebPanelIdentity=${
          encodeURIComponent(identity)
        }&floorpWebPanelStartupOnly=true`,
      );
      const parent = document.getElementById("panel-sidebar-browser-box");
      assert(parent, "test uses a real embedded chrome browser host");
      parent.appendChild(child);
      const host = child;
      await waitFor(() => !!host.contentWindow, "embedded queued child window");
      const owner = ChromeUtils.waiveXrays(host.contentWindow) as PopupWindow;
      await waitFor(
        () => !!owner.floorpWebPanelWindow && !!owner.gBrowser?.selectedBrowser,
        "queued child module and content tab initialization",
      );
      await waitFor(
        () => !!owner.floorpWebPanelInitialization,
        "child initialization completion promise",
      );
      const outcome = await Promise.race([
        owner.floorpWebPanelInitialization,
        new Promise<never>((_resolve, reject) =>
          globalThis.setTimeout(
            () => reject(new Error("child initialization did not settle")),
            10000,
          )
        ),
      ]);
      if (changed === original) {
        assertEquals(
          outcome,
          "ready",
          "unchanged approval initializes through the same constructed host",
        );
        assert(
          owner.floorpWebPanelContentBrowser,
          "unchanged approval prepares a content browser",
        );
      } else {
        assertEquals(
          outcome,
          "rejected",
          "changed approval has completed rejection, not stalled initialization",
        );
        assertEquals(
          host.getAttribute("data-panel-init-failed"),
          "true",
          "rejected child permits explicit retry",
        );
        assertEquals(
          owner.floorpWebPanelContentBrowser,
          undefined,
          "rejected child does not prepare content",
        );
        assertEquals(
          owner.gBrowser?.selectedBrowser?.currentURI?.spec,
          "about:blank",
          "rejected child does not navigate",
        );
      }
      child.remove();
      child = null;
    }
  } finally {
    child?.remove();
    if (owned) Services.prefs.setStringPref(name, previous);
    else Services.prefs.clearUserPref(name);
    if (enabledOwned) {
      Services.prefs.setBoolPref("floorp.panelSidebar.enabled", enabled);
    } else Services.prefs.clearUserPref("floorp.panelSidebar.enabled");
    Services.io.offline = offline;
    Services.io.manageOfflineStatus = manageOfflineStatus;
  }
}

async function testApprovalChangesBeforeQueuedNavigation(): Promise<void> {
  const name = "floorp.panelSidebar.data",
    enabledName = "floorp.panelSidebar.enabled";
  const previous = Services.prefs.getStringPref(name, "{}"),
    owned = Services.prefs.prefHasUserValue(name);
  const wasEnabled = Services.prefs.getBoolPref(enabledName, true),
    enabledOwned = Services.prefs.prefHasUserValue(enabledName);
  const offline = Services.io.offline, manage = Services.io.manageOfflineStatus;
  const original = {
    id: "paused-approval",
    type: "web",
    url: "https://web.whatsapp.com/",
    width: 300,
    userContextId: 0,
    icon: null,
    zoomLevel: null,
    userAgent: null,
    extensionId: null,
    badgeStartupIdentity: JSON.stringify([
      "web",
      "https://web.whatsapp.com/",
      0,
    ]),
    loadAtStartupForBadges: true,
  };
  const identity = encodeURIComponent(
    JSON.stringify([original.type, original.url, 0]),
  );
  let host: XULBrowserElement | null = null;
  try {
    Services.io.manageOfflineStatus = false;
    Services.io.offline = true;
    Services.prefs.setBoolPref(enabledName, true);
    for (
      const changed of [
        original,
        { ...original, url: "https://chat.google.com/" },
        { ...original, userContextId: 1 },
        { ...original, loadAtStartupForBadges: false },
        { ...original, badgeStartupIdentity: undefined },
        { ...original, badgeStartupIdentity: "wrong" },
      ]
    ) {
      Services.prefs.setStringPref(name, JSON.stringify({ data: [original] }));
      let paused = true;
      const queued: Array<() => void> = [];
      const timers: number[] = [];
      let restoreTimer: (() => void) | undefined;
      const observer = (subject: nsISupports) => {
        const owner = ChromeUtils.waiveXrays(subject) as unknown as PopupWindow;
        if (
          !owner.location?.href.includes("floorpWebPanelId=paused-approval")
        ) return;
        const nativeTimeout = owner.setTimeout.bind(owner);
        const originalTimeout = owner.setTimeout;
        owner.setTimeout = (
          handler: TimerHandler,
          delay?: number,
          ...args: unknown[]
        ): number => {
          if (
            paused && owner.floorpWebPanelContentBrowser &&
            (delay ?? 0) === 0 && typeof handler === "function"
          ) {
            queued.push(() =>
              (handler as (...values: unknown[]) => void).apply(owner, args)
            );
            const timer = nativeTimeout(() => {}, 30000);
            timers.push(timer);
            return timer;
          }
          return nativeTimeout(handler, delay, ...args);
        };
        restoreTimer = () => {
          paused = false;
          owner.setTimeout = originalTimeout;
          for (const timer of timers) owner.clearTimeout(timer);
        };
      };
      Services.obs.addObserver(observer, "chrome-document-global-created");
      try {
        host = document.createXULElement(
          "browser",
        ) as unknown as XULBrowserElement;
        host.setAttribute("data-panel-background-only", "true");
        host.setAttribute(
          "src",
          `chrome://browser/content/browser.xhtml?floorpWebPanelId=paused-approval&floorpWebPanelIdentity=${identity}&floorpWebPanelStartupOnly=true`,
        );
        document.getElementById("panel-sidebar-browser-box")!.appendChild(host);
        const current = host;
        await waitFor(() => !!current.contentWindow, "paused child window");
        const owner = ChromeUtils.waiveXrays(
          current.contentWindow,
        ) as PopupWindow;
        await waitFor(
          () => !!owner.floorpWebPanelInitialization,
          "paused child completion promise",
        );
        assertEquals(
          await owner.floorpWebPanelInitialization,
          "ready",
          "content is prepared with initial approval",
        );
        await waitFor(
          () => queued.length > 0,
          "actual queued child navigation is captured",
        );
        const browser = owner.floorpWebPanelContentBrowser;
        assert(browser, "prepared child content exists");
        const attempts: string[] = [];
        const load = browser.loadURI.bind(browser);
        Object.defineProperty(browser, "loadURI", {
          configurable: true,
          value: (...args: unknown[]) => {
            attempts.push((args[0] as nsIURI).spec);
            return Reflect.apply(load, browser, args);
          },
        });
        Services.prefs.setStringPref(name, JSON.stringify({ data: [changed] }));
        restoreTimer?.();
        for (const callback of queued) callback();
        await new Promise<void>((resolve) =>
          globalThis.setTimeout(resolve, 100)
        );
        assertEquals(
          JSON.stringify(attempts),
          JSON.stringify(changed === original ? [original.url] : []),
          "only unchanged approval permits a navigation attempt after preparation",
        );
      } finally {
        restoreTimer?.();
        Services.obs.removeObserver(observer, "chrome-document-global-created");
        host?.remove();
        host = null;
      }
    }
  } finally {
    if (owned) Services.prefs.setStringPref(name, previous);
    else Services.prefs.clearUserPref(name);
    if (enabledOwned) Services.prefs.setBoolPref(enabledName, wasEnabled);
    else Services.prefs.clearUserPref(enabledName);
    Services.io.offline = offline;
    Services.io.manageOfflineStatus = manage;
  }
}

async function testPrivateAndDisabledStartup(): Promise<void> {
  const dataName = "floorp.panelSidebar.data",
    enabledName = "floorp.panelSidebar.enabled";
  const snapshots = [dataName, enabledName].map((name) => ({
    name,
    owned: Services.prefs.prefHasUserValue(name),
    value: name === dataName
      ? Services.prefs.getStringPref(name, "{}")
      : Services.prefs.getBoolPref(name, true),
  }));
  const savedName = "floorp.panelSidebar.savedUnread.privacy-fixture";
  const savedOwned = Services.prefs.prefHasUserValue(savedName),
    savedPrevious = Services.prefs.getStringPref(savedName, "");
  const offline = Services.io.offline, manage = Services.io.manageOfflineStatus;
  let child: PopupWindow | null = null;
  const panel = {
    id: "privacy-fixture",
    type: "web",
    url: "https://messages.google.com/web/",
    width: 300,
    userContextId: 0,
    icon: null,
    zoomLevel: null,
    userAgent: false,
    extensionId: null,
    badgeStartupIdentity: JSON.stringify([
      "web",
      "https://messages.google.com/web/",
      0,
    ]),
    loadAtStartupForBadges: true,
  };
  const saved = JSON.stringify([panel.url, 0]) + ":3";
  try {
    Services.io.manageOfflineStatus = false;
    Services.io.offline = true;
    Services.prefs.setStringPref(dataName, JSON.stringify({ data: [panel] }));
    Services.prefs.setStringPref(savedName, saved);
    for (const mode of ["private", "disabled"]) {
      Services.prefs.setBoolPref(enabledName, mode !== "disabled");
      child = Services.ww.openWindow(
        window as unknown as mozIDOMWindowProxy,
        "chrome://browser/content/browser.xhtml",
        "_blank",
        `chrome,dialog=no,all=yes,toolbar=yes,menubar=yes,location=yes,width=700,height=600${
          mode === "private" ? ",private" : ""
        }`,
        null as unknown as nsISupports,
      ) as PopupWindow;
      const owner = ChromeUtils.waiveXrays(child) as PopupWindow;
      await waitFor(
        () => !!owner.document.getElementById("webpanel-context"),
        "sidebar module finishes installing its context menu",
      );
      await owner.SidebarController?.promiseInitialized;
      const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
        "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
      );
      assertEquals(
        PrivateBrowsingUtils.isWindowPrivate(owner),
        mode === "private",
        "window mode is real",
      );
      for (let sample = 0; sample < 20; sample++) {
        assertEquals(
          owner.document.querySelectorAll(".sidebar-panel-browser").length,
          0,
          "private/disabled windows never create a background panel host",
        );
        assertEquals(
          Services.prefs.getStringPref(savedName, ""),
          saved,
          "private/disabled startup does not change saved counts",
        );
        await new Promise<void>((resolve) =>
          globalThis.setTimeout(resolve, 50)
        );
      }
      if (mode === "disabled") {
        const navigated = async (
          browser: XULBrowserElement,
          url: string,
          container: number,
        ) => {
          await waitFor(
            () => browser.currentURI?.spec === new URL(url).href,
            "retry attempted approved destination " + url,
          );
          assertEquals(
            browser.browsingContext?.originAttributes.userContextId,
            container,
            "retry container",
          );
        };
        // Fail the first approved child during setup, before its content browser exists.
        let injected = false;
        const failOnce = (subject: nsISupports) => {
          const win = ChromeUtils.waiveXrays(subject) as unknown as PopupWindow;
          if (
            injected || win.frameElement?.ownerDocument !== owner.document ||
            !win.location.href.includes("floorpWebPanelId=privacy-fixture")
          ) return;
          injected = true;
          Object.defineProperty(win, "bmsLoadedURI", {
            configurable: true,
            set() {
              throw new Error("fixture initialization failure");
            },
          });
        };
        Services.obs.addObserver(failOnce, "chrome-document-global-created");
        try {
          Services.prefs.setBoolPref(enabledName, true);
          const getHost = () =>
            owner.document.getElementById("sidebar-panel-privacy-fixture") as
              | XULBrowserElement
              | null;
          await waitFor(
            () => !!getHost()?.contentWindow && injected,
            "startup failure injected",
          );
          const broken = getHost()!;
          const win = ChromeUtils.waiveXrays(
            broken.contentWindow,
          ) as PopupWindow;
          await waitFor(
            () => !!win.floorpWebPanelInitialization,
            "startup promise published",
          );
          let result = "";
          void win.floorpWebPanelInitialization!.then(() => {
            result = "resolved";
          }, (error) => {
            result = String(error);
          });
          await waitFor(() => !!result, "initialization settled");
          assert(
            result.includes("fixture initialization failure"),
            "child initialization rejected",
          );
          await waitFor(
            () => broken.getAttribute("data-panel-init-failed") === "true",
            "production failure marker",
          );
          const key = "floorp.panelSidebar.config";
          const owned = Services.prefs.prefHasUserValue(key);
          const old = Services.prefs.getStringPref(key, "{}");
          const button = owner.document.getElementById("privacy-fixture")!;
          const initialization = win.floorpWebPanelInitialization;
          try {
            Services.prefs.setStringPref(
              key,
              JSON.stringify({
                ...JSON.parse(old),
                overlay: true,
                openOnHover: true,
                autoUnload: false,
              }),
            );
            owner.focus();
            for (let pass = 0; pass < 2; pass++) {
              button.dispatchEvent(
                new MouseEvent("mouseover", { bubbles: true }),
              );
              await waitFor(
                () =>
                  broken.getAttribute("flex") === "1" &&
                  owner.document.documentElement.style.getPropertyValue(
                      "--panel-sidebar-display",
                    ) !== "none",
                "preview failed host",
              );
              assert(
                getHost() === broken &&
                  win.floorpWebPanelInitialization === initialization &&
                  !win.floorpWebPanelContentBrowser,
                "hover must not retry failed initialization",
              );
              assertEquals(
                broken.getAttribute("data-panel-background-only"),
                "true",
                "hover preserves ownership",
              );
              button.dispatchEvent(
                new MouseEvent("mouseout", {
                  bubbles: true,
                  relatedTarget: owner.document.documentElement,
                }),
              );
              await waitFor(
                () =>
                  owner.document.documentElement.style.getPropertyValue(
                    "--panel-sidebar-display",
                  ) === "none",
                "preview retracted",
              );
            }
          } finally {
            if (owned) Services.prefs.setStringPref(key, old);
            else Services.prefs.clearUserPref(key);
          }
          owner.document.getElementById("privacy-fixture")!.dispatchEvent(
            new MouseEvent("click", { bubbles: true }),
          );
          await waitFor(
            () => !broken.isConnected && !!getHost() && getHost() !== broken,
            "replace failed host",
          );
          const recovered = await initializedPanelContent(
            owner,
            "sidebar-panel-privacy-fixture",
          );
          await navigated(recovered.browser, panel.url, panel.userContextId);
          assertEquals(
            owner.document.querySelectorAll(".sidebar-panel-browser").length,
            1,
            "one retry host",
          );
        } finally {
          Services.obs.removeObserver(
            failOnce,
            "chrome-document-global-created",
          );
        }
        owner.document.getElementById("panel-sidebar-close")!.dispatchEvent(
          new Event("command"),
        );
        await waitFor(
          () => owner.gFloorpPanelSidebarCurrentPanel === null,
          "close successful retry",
        );
        Services.prefs.setBoolPref(enabledName, false);
        await waitFor(
          () => !owner.document.getElementById("sidebar-panel-privacy-fixture"),
          "reset startup",
        );
        Services.prefs.setBoolPref(enabledName, true);
        const { browser } = await initializedPanelContent(
          owner,
          "sidebar-panel-privacy-fixture",
        );
        assert(browser.isConnected, "enabling starts the opted-in panel");
        assertEquals(
          owner.document.querySelectorAll(".sidebar-panel-browser").length,
          1,
          "only one panel starts",
        );
        assertEquals(
          owner.gFloorpPanelSidebarCurrentPanel,
          null,
          "enablement leaves panel hidden",
        );
        const failed = owner.document.getElementById(
          "sidebar-panel-privacy-fixture",
        )!;
        failed.setAttribute("data-panel-init-failed", "true");
        owner.document.getElementById("privacy-fixture")!.dispatchEvent(
          new MouseEvent("click", { bubbles: true }),
        );
        await waitFor(
          () => !failed.isConnected,
          "manual open retries failed preload",
        );
        const retry = await initializedPanelContent(
          owner,
          "sidebar-panel-privacy-fixture",
        );
        assert(retry.browser !== browser, "fresh content after failed preload");
        await navigated(retry.browser, panel.url, panel.userContextId);
        // Keep the same default ID, URL and container across repair. A stale
        // rejection must not leave a permanently blank manual panel.
        const id = "default-panel-translate-google-com";
        Services.prefs.setStringPref(dataName, "{");
        const clickDefault = () =>
          owner.document.getElementById(id)!.dispatchEvent(
            new MouseEvent("click", { bubbles: true }),
          );
        await waitFor(
          () => !!owner.document.getElementById(id),
          "fallback defaults rendered",
        );
        clickDefault();
        const hostId = "sidebar-panel-" + id;
        const current = () => owner.document.getElementById(hostId);
        await waitFor(
          () => current()?.getAttribute("data-panel-init-failed") === "true",
          "malformed data rejects fallback host",
        );
        const rejected = current()!;
        assertEquals(
          Services.prefs.getStringPref(dataName),
          "{",
          "opening a default does not overwrite malformed settings",
        );
        Services.prefs.setStringPref(
          dataName,
          JSON.stringify({
            data: [{
              id,
              type: "web",
              url: "https://translate.google.com",
              width: 0,
            }],
          }),
        );
        const rejectedWindow = ChromeUtils.waiveXrays(
          (rejected as unknown as XULBrowserElement).contentWindow,
        ) as PopupWindow;
        await new Promise<void>((resolve) =>
          globalThis.setTimeout(resolve, 200)
        );
        assert(
          current() === rejected &&
            !rejectedWindow.floorpWebPanelContentBrowser,
          "repair preserves rejected blank host",
        );
        assertEquals(
          rejectedWindow.gBrowser?.selectedBrowser?.currentURI?.spec,
          "about:blank",
          "repair alone does not navigate",
        );
        if (owner.gFloorpPanelSidebarCurrentPanel === id) {
          owner.document.getElementById("panel-sidebar-close")!.dispatchEvent(
            new Event("command"),
          );
          await waitFor(
            () => owner.gFloorpPanelSidebarCurrentPanel === null,
            "dismiss rejected panel",
          );
        }
        clickDefault();
        await waitFor(
          () => !rejected.isConnected && !!current(),
          "manual retry after repair",
        );
        const repaired = await initializedPanelContent(owner, hostId);
        await navigated(repaired.browser, "https://translate.google.com/", 0);
        Services.prefs.setStringPref(
          dataName,
          JSON.stringify({ data: [panel] }),
        );
      }
      child.close();
      child = null;
    }
  } finally {
    child?.close();
    for (const old of snapshots) {
      if (!old.owned) Services.prefs.clearUserPref(old.name);
      else if (typeof old.value === "boolean") {
        Services.prefs.setBoolPref(old.name, old.value);
      } else Services.prefs.setStringPref(old.name, old.value);
    }
    if (savedOwned) Services.prefs.setStringPref(savedName, savedPrevious);
    else Services.prefs.clearUserPref(savedName);
    Services.io.offline = offline;
    Services.io.manageOfflineStatus = manage;
  }
}

async function initializedPanelContent(owner: PopupWindow, id: string) {
  const host = () =>
    owner.document.getElementById(id) as XULBrowserElement | null;
  const child = () =>
    ChromeUtils.waiveXrays(host()?.contentWindow) as PopupWindow;
  await waitFor(
    () =>
      !!owner.gBrowserInit?.delayedStartupFinished &&
      !!host()?.contentWindow && !!child()?.floorpWebPanelInitialization,
    "native startup and panel child initialization",
  );
  const panel = child();
  assertEquals(
    await panel.floorpWebPanelInitialization,
    "ready",
    "hover child initialized",
  );
  const browser = panel.floorpWebPanelContentBrowser;
  if (!browser?.isConnected) {
    throw new Error("Missing initialized hover browser");
  }
  return { browser, panel };
}

async function testExplicitOpenLaterPreviewIdentityEdit(): Promise<void> {
  const key = "floorp.panelSidebar.config",
    dataKey = "floorp.panelSidebar.data";
  const config = Services.prefs.getStringPref(key, "{}"),
    data = Services.prefs.getStringPref(dataKey, "{}");
  const owned = [key, dataKey].map((name) =>
    Services.prefs.prefHasUserValue(name)
  );
  const enabledKey = "floorp.panelSidebar.enabled",
    enabledOwned = Services.prefs.prefHasUserValue(enabledKey),
    enabledValue = Services.prefs.getBoolPref(enabledKey, true);
  let child: PopupWindow | null = null;
  const offline = Services.io.offline;
  const managed = Services.io.manageOfflineStatus;
  try {
    Services.prefs.setBoolPref(enabledKey, true);
    Services.io.manageOfflineStatus = false;
    Services.io.offline = true;
    Services.prefs.setStringPref(
      key,
      JSON.stringify({
        ...JSON.parse(config),
        overlay: true,
        openOnHover: true,
        autoUnload: false,
      }),
    );
    const panel = {
      id: "hover-consent",
      type: "web",
      url: "https://web.whatsapp.com/",
      width: 300,
      icon: null,
      userContextId: 0,
      zoomLevel: null,
      userAgent: null,
      extensionId: null,
      badgeStartupIdentity: JSON.stringify([
        "web",
        "https://web.whatsapp.com/",
        0,
      ]),
      loadAtStartupForBadges: true,
    };
    Services.prefs.setStringPref(dataKey, JSON.stringify({ data: [panel] }));
    child = Services.ww.openWindow(
      window as unknown as mozIDOMWindowProxy,
      "chrome://browser/content/browser.xhtml",
      "_blank",
      "chrome,dialog=no,all=yes,toolbar=yes,menubar=yes,location=yes,width=700,height=600",
      null as unknown as nsISupports,
    ) as PopupWindow;
    const owner = ChromeUtils.waiveXrays(child) as PopupWindow;
    owner.focus();
    const initialized = await initializedPanelContent(
      owner,
      "sidebar-panel-hover-consent",
    );
    const explicitButton = owner.document.querySelector(
      '[data-panel-id="hover-consent"]',
    )!;
    explicitButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await waitFor(
      () =>
        owner.gFloorpPanelSidebarCurrentPanel === "hover-consent" &&
        !!owner.document.getElementById("sidebar-panel-hover-consent"),
      "fresh host opens explicitly",
    );
    const retainedHost = owner.document.getElementById(
      "sidebar-panel-hover-consent",
    )!;
    owner.document.getElementById("panel-sidebar-close")?.dispatchEvent(
      new Event("command"),
    );
    await waitFor(
      () => owner.gFloorpPanelSidebarCurrentPanel === null,
      "closing the panel retains the host with Auto Unload disabled",
    );
    assert(
      retainedHost.isConnected,
      "fresh host remains mounted after close with Auto Unload disabled",
    );
    const clickPinButton = owner.document.querySelector(
      '[data-panel-id="hover-consent"]',
    )!;
    clickPinButton.dispatchEvent(
      new MouseEvent("mouseover", { bubbles: true }),
    );
    await waitFor(
      () =>
        retainedHost.getAttribute("flex") === "1" &&
        owner.document.documentElement.style.getPropertyValue(
            "--panel-sidebar-display",
          ) === "flex" &&
        initialized.panel.floorpWebPanelContentBrowser ===
          initialized.browser &&
        initialized.browser.isConnected,
      "later hover previews the retained host",
    );
    clickPinButton.dispatchEvent(
      new MouseEvent("mouseout", {
        bubbles: true,
        relatedTarget: owner.document.documentElement,
      }),
    );
    await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 450));
    Services.prefs.setStringPref(
      dataKey,
      JSON.stringify({
        data: [{ ...panel, url: "https://chat.google.com/" }],
      }),
    );
    await waitFor(
      () => !retainedHost.isConnected,
      "identity edit retires the host after a later preview",
    );
    await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 300));
    assert(
      !owner.document.getElementById("sidebar-panel-hover-consent"),
      "a retained explicit open cannot authorize navigation after preview",
    );
    assertEquals(
      owner.gFloorpPanelSidebarCurrentPanel,
      null,
      "replacement destination remains unopened after preview retraction",
    );
    Services.prefs.setStringPref(
      dataKey,
      JSON.stringify({ data: [{ ...panel, loadAtStartupForBadges: false }] }),
    );
    const previewButton = owner.document.querySelector(
      '[data-panel-id="hover-consent"]',
    )!;
    previewButton.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    await waitFor(
      () => !!owner.document.getElementById("sidebar-panel-hover-consent"),
      "hover creates a host without startup consent",
    );
    const previewHost = owner.document.getElementById(
      "sidebar-panel-hover-consent",
    )!;
    previewButton.dispatchEvent(
      new MouseEvent("mouseout", {
        bubbles: true,
        relatedTarget: owner.document.documentElement,
      }),
    );
    await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 450));
    Services.prefs.setStringPref(
      dataKey,
      JSON.stringify({
        data: [{
          ...panel,
          url: "https://chat.google.com/",
          loadAtStartupForBadges: false,
        }],
      }),
    );
    await waitFor(
      () => !previewHost.isConnected,
      "identity edit invalidates preview-only host",
    );
    await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 300));
    assert(
      !owner.document.getElementById("sidebar-panel-hover-consent"),
      "remembered preview selection cannot navigate replacement destination",
    );
    assertEquals(
      owner.gFloorpPanelSidebarCurrentPanel,
      null,
      "preview replacement clears selection",
    );
  } finally {
    child?.close();
    if (enabledOwned) Services.prefs.setBoolPref(enabledKey, enabledValue);
    else Services.prefs.clearUserPref(enabledKey);
    Services.io.offline = offline;
    Services.io.manageOfflineStatus = managed;
    [key, dataKey].forEach((name, index) => {
      if (owned[index]) {
        Services.prefs.setStringPref(name, index === 0 ? config : data);
      } else Services.prefs.clearUserPref(name);
    });
  }
}

async function testLiveApprovalRemoval() {
  const data = "floorp.panelSidebar.data",
    config = "floorp.panelSidebar.config",
    enabled = "floorp.panelSidebar.enabled";
  const backup = [data, config, enabled].map((name) => ({
    name,
    owned: Services.prefs.prefHasUserValue(name),
    value: name === enabled
      ? Services.prefs.getBoolPref(name, true)
      : Services.prefs.getStringPref(name, "{}"),
  }));
  const offline = Services.io.offline,
    managed = Services.io.manageOfflineStatus;
  const windows: PopupWindow[] = [];
  try {
    Services.io.manageOfflineStatus = false;
    Services.io.offline = true;
    Services.prefs.setBoolPref(enabled, true);
    Services.prefs.setStringPref(
      config,
      JSON.stringify({
        ...JSON.parse(Services.prefs.getStringPref(config, "{}")),
        autoUnload: true,
        openOnHover: false,
      }),
    );
    const url = "https://web.whatsapp.com/";
    const ids = [
      "startup-missing",
      "startup-wrong",
      "closed-missing",
      "closed-wrong",
      "foreground",
    ];
    const panels = ids.map((id) => ({
      id,
      type: "web",
      url,
      width: 300,
      userContextId: 0,
      icon: null,
      zoomLevel: null,
      userAgent: null,
      extensionId: null,
      loadAtStartupForBadges: true,
      badgeStartupIdentity: JSON.stringify(["web", url, 0]),
    }));
    Services.prefs.setStringPref(data, JSON.stringify({ data: panels }));
    const targets: {
      owner: PopupWindow;
      host: Element;
      browser: XULBrowserElement;
      panel: PopupWindow;
    }[] = [];
    const controls: {
      owner: PopupWindow;
      browser: XULBrowserElement;
      page: WindowGlobalParent | null;
    }[] = [];
    for (let n = 0; n < 2; n++) {
      const w = Services.ww.openWindow(
        window as unknown as mozIDOMWindowProxy,
        "chrome://browser/content/browser.xhtml",
        "_blank",
        "chrome,dialog=no,all=yes,toolbar=yes,menubar=yes,location=yes,width=700,height=600",
        null as unknown as nsISupports,
      ) as PopupWindow;
      windows.push(w);
      const owner = ChromeUtils.waiveXrays(w) as PopupWindow;
      owner.focus();
      for (const id of ids) {
        const key = "sidebar-panel-" + id;
        let { browser, panel } = await initializedPanelContent(owner, key);
        let host = owner.document.getElementById(key)!;
        if (!id.startsWith("startup")) {
          owner.document.getElementById(id)!.dispatchEvent(
            new MouseEvent("click", { bubbles: true }),
          );
          await waitFor(
            () => owner.gFloorpPanelSidebarCurrentPanel === id,
            "explicit open",
          );
          if (id === "foreground") {
            // Child readiness precedes its queued initial navigation.
            await waitFor(
              () => browser.currentURI?.spec === url,
              "initial foreground navigation",
            );
            browser.loadURI(
              Services.io.newURI(
                "data:text/html," +
                  encodeURIComponent(
                    "<script>document.title='control-'+Math.random()</script>",
                  ),
              ),
              {
                triggeringPrincipal: Services.scriptSecurityManager
                  .getSystemPrincipal(),
              },
            );
            await waitFor(
              () =>
                !!browser.browsingContext?.currentWindowGlobal?.documentTitle
                  .startsWith("control-"),
              "foreground control loads",
            );
            controls.push({
              owner,
              browser,
              page: browser.browsingContext!.currentWindowGlobal,
            });
            continue;
          }
          owner.document.getElementById("panel-sidebar-close")!.dispatchEvent(
            new Event("command"),
          );
          await waitFor(
            () => owner.gFloorpPanelSidebarCurrentPanel === null,
            "explicit close",
          );
          if (!host.isConnected) {
            // Closing before a verified commit creates a clean approved preload.
            const oldBrowser = browser, oldPanel = panel;
            await waitFor(
              () => oldPanel.closed && !oldBrowser.browsingContext,
              "pending browser was discarded",
            );
            ({ browser, panel } = await initializedPanelContent(owner, key));
            host = owner.document.getElementById(key)!;
          }
        }
        assert(
          host.isConnected && browser.isConnected &&
            host.getAttribute("data-panel-background-only") === "true",
          "initialized host depends on approval",
        );
        targets.push({ owner, host, browser, panel });
      }
    }
    Services.prefs.setStringPref(
      data,
      JSON.stringify({
        data: panels.map((p) => ({
          ...p,
          badgeStartupIdentity: p.id.endsWith("missing") ? undefined : "wrong",
        })),
      }),
    );
    await waitFor(
      () =>
        targets.every((t) =>
          !t.host.isConnected && t.panel.closed && !t.browser.browsingContext
        ),
      "startup and auto-unloaded hosts retire in both windows",
    );
    for (const { owner, host } of targets) {
      assert(
        !owner.document.getElementById(host.id),
        "revoked host has no replacement",
      );
    }
    for (const { owner, browser, page } of controls) {
      assertEquals(
        owner.gFloorpPanelSidebarCurrentPanel,
        "foreground",
        "manual selection retained",
      );
      assert(
        browser.isConnected &&
          browser.browsingContext?.currentWindowGlobal === page,
        "manual document retained",
      );
    }
  } finally {
    for (const w of windows) w.close();
    for (const { name, owned, value } of backup) {
      if (!owned) Services.prefs.clearUserPref(name);
      else if (typeof value === "boolean") {
        Services.prefs.setBoolPref(name, value);
      } else Services.prefs.setStringPref(name, value);
    }
    Services.io.offline = offline;
    Services.io.manageOfflineStatus = managed;
  }
}

async function testStartupHoverRevocation(): Promise<void> {
  const key = "floorp.panelSidebar.config",
    dataKey = "floorp.panelSidebar.data";
  const config = Services.prefs.getStringPref(key, "{}"),
    data = Services.prefs.getStringPref(dataKey, "{}");
  const owned = [key, dataKey].map((name) =>
    Services.prefs.prefHasUserValue(name)
  );
  const enabledKey = "floorp.panelSidebar.enabled",
    enabledOwned = Services.prefs.prefHasUserValue(enabledKey),
    enabledValue = Services.prefs.getBoolPref(enabledKey, true);
  let child: PopupWindow | null = null;
  const offline = Services.io.offline;
  const managed = Services.io.manageOfflineStatus;
  try {
    Services.prefs.setBoolPref(enabledKey, true);
    Services.io.manageOfflineStatus = false;
    Services.io.offline = true;
    Services.prefs.setStringPref(
      key,
      JSON.stringify({
        ...JSON.parse(config),
        overlay: true,
        openOnHover: true,
        autoUnload: false,
      }),
    );
    const panel = {
      id: "hover-revoke",
      type: "web",
      url: "https://web.whatsapp.com/",
      width: 300,
      icon: null,
      userContextId: 0,
      zoomLevel: null,
      userAgent: null,
      extensionId: null,
      badgeStartupIdentity: JSON.stringify([
        "web",
        "https://web.whatsapp.com/",
        0,
      ]),
      loadAtStartupForBadges: true,
    };
    Services.prefs.setStringPref(dataKey, JSON.stringify({ data: [panel] }));
    child = Services.ww.openWindow(
      window as unknown as mozIDOMWindowProxy,
      "chrome://browser/content/browser.xhtml",
      "_blank",
      "chrome,dialog=no,all=yes,toolbar=yes,menubar=yes,location=yes,width=700,height=600",
      null as unknown as nsISupports,
    ) as PopupWindow;
    const owner = ChromeUtils.waiveXrays(child) as PopupWindow;
    owner.focus();
    const initialized = await initializedPanelContent(
      owner,
      "sidebar-panel-hover-revoke",
    );
    const host = owner.document.getElementById("sidebar-panel-hover-revoke")!;
    const button = owner.document.querySelector(
      '[data-panel-id="hover-revoke"]',
    )!;
    button.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    await waitFor(
      () => host.getAttribute("flex") === "1",
      "startup hover reveals panel preview",
    );
    assertEquals(
      host.getAttribute("data-panel-background-only"),
      "true",
      "startup hover remains a preview without a click",
    );
    button.dispatchEvent(
      new MouseEvent("mouseout", {
        bubbles: true,
        relatedTarget: owner.document.documentElement,
      }),
    );
    await waitFor(
      () =>
        host.isConnected &&
        owner.document.documentElement.style.getPropertyValue(
            "--panel-sidebar-display",
          ) === "none",
      "retracted startup preview keeps the same startup-only host",
    );
    assertEquals(
      host.getAttribute("data-panel-background-only"),
      "true",
      "retracted preview keeps startup-only classification",
    );
    Services.prefs.setStringPref(
      dataKey,
      JSON.stringify({ data: [{ ...panel, loadAtStartupForBadges: false }] }),
    );
    await waitFor(
      () =>
        !host.isConnected && initialized.panel.closed &&
        !initialized.browser.browsingContext,
      "revoking startup consent unloads the same previewed host",
    );
    assert(
      !owner.document.getElementById("sidebar-panel-hover-revoke"),
      "startup revocation creates no replacement host",
    );
  } finally {
    child?.close();
    if (enabledOwned) Services.prefs.setBoolPref(enabledKey, enabledValue);
    else Services.prefs.clearUserPref(enabledKey);
    Services.io.offline = offline;
    Services.io.manageOfflineStatus = managed;
    [key, dataKey].forEach((name, index) => {
      if (owned[index]) {
        Services.prefs.setStringPref(name, index === 0 ? config : data);
      } else Services.prefs.clearUserPref(name);
    });
  }
}

import { runAllTests as runSavedTests } from "./panelSidebarSavedBadge.test.ts";
export async function runAllTests(): Promise<void> {
  await runSavedTests();
  await runPanelSidebarLoadTests();
  await runUnreadBadgeTests();
  await runTests("panelSidebarPopupLifecycle.test.ts", [{
    name: "explicit open, later preview, and identity edit use a fresh host",
    fn: async () => {
      const key = "floorp.panelSidebar.enabled",
        owned = Services.prefs.prefHasUserValue(key),
        value = Services.prefs.getBoolPref(key, true);
      try {
        for (const enabled of [undefined, true, false]) {
          if (enabled === undefined) Services.prefs.clearUserPref(key);
          else Services.prefs.setBoolPref(key, enabled);
          const effective = Services.prefs.getBoolPref(key, true);
          await testExplicitOpenLaterPreviewIdentityEdit();
          assertEquals(
            Services.prefs.getBoolPref(key, true),
            effective,
            "hover fixture restores enabled value",
          );
          assertEquals(
            Services.prefs.prefHasUserValue(key),
            enabled !== undefined,
            "hover fixture restores preference ownership",
          );
        }
      } finally {
        if (owned) Services.prefs.setBoolPref(key, value);
        else Services.prefs.clearUserPref(key);
      }
    },
  }, {
    name:
      "startup hover revocation stays isolated from explicit identity edits",
    fn: testStartupHoverRevocation,
  }, {
    name: "approval alone controls live background hosts in two windows",
    fn: testLiveApprovalRemoval,
  }, {
    name: "native payment popup does not preload messaging panels",
    fn: testPaymentPopupDoesNotPreloadSidebar,
  }, {
    name: "queued child rejects changed destination, container, or consent",
    fn: testQueuedChildRejectsChangedApproval,
  }, {
    name:
      "private and disabled windows do not start messaging panels or write saved counts",
    fn: testPrivateAndDisabledStartup,
  }, {
    name: "approval changes after content preparation cancel queued navigation",
    fn: testApprovalChangesBeforeQueuedNavigation,
  }]);
}
