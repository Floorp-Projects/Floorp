// SPDX-License-Identifier: MPL-2.0

import {
  effectiveReleaseNotesMode,
  RELEASE_NOTES_PREFS,
  shouldShowReleaseNotesChoice,
} from "../common/release-notes.ts";

const WORKSPACE_ID = "floorpWorkspaceId";
const CHOICE_URL = "about:welcome?releaseNotes=1";

function openTab(win: Window, url: string): boolean {
  const browser = win.gBrowser;
  if (win.closed || !browser) return false;
  const previous = browser.selectedTab;
  const tab = browser.addTab(url, {
    ...(url === CHOICE_URL
      ? {}
      : { relatedToCurrent: false, inBackground: false, skipAnimation: false }),
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });

  // TabOpen can synchronously close or move a tab or select a different one.
  if (
    win.closed || win.gBrowser !== browser || !tab?.isConnected ||
    tab.closing || tab.ownerDocument !== win.document ||
    (browser.selectedTab !== previous && browser.selectedTab !== tab)
  ) {
    return false;
  }

  // Workspaces normally assigns membership during TabOpen. If its listener
  // starts later, retain the selected tab's session annotation so the first
  // visibility pass can keep the new tab selected. Never call Feature code.
  try {
    if (
      !tab.getAttribute(WORKSPACE_ID) &&
      Services.prefs.getBoolPref("floorp.workspaces.enabled", true) &&
      previous?.ownerDocument === win.document
    ) {
      const id = previous.getAttribute(WORKSPACE_ID);
      if (id) tab.setAttribute(WORKSPACE_ID, id);
    }
  } catch {
    // Optional metadata must not suppress a Core tab.
    console.warn("[NoranekoStartup] Release notes workspace unavailable");
  }
  browser.selectedTab = tab;
  return !win.closed && browser.selectedTab === tab;
}

export async function showStartupReleaseNotes(
  url: string | null,
  versionInfoReady: Promise<boolean>,
): Promise<void> {
  if (url === null) return;
  const { SessionStore } = ChromeUtils.importESModule(
    "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
  );
  // The initial window can be initialized before the other startup windows
  // are restored. Resolve the target only after both native milestones.
  const [updated] = await Promise.all([
    versionInfoReady,
    SessionStore.promiseInitialized,
    SessionStore.promiseAllWindowsRestored,
  ]);
  const win = Services.wm.getMostRecentWindow("navigator:browser") as
    | Window
    | null;
  if (!win || win.closed) return;
  if (!win.gBrowserInit?.delayedStartupFinished) {
    // A window opened during restore may still be initializing its chrome.
    const document = win.document;
    const closed = Promise.withResolvers<void>();
    const cancel = () => closed.resolve();
    win.addEventListener("unload", cancel, { once: true });
    try {
      await Promise.race([win.delayedStartupPromise, closed.promise]);
    } finally {
      win.removeEventListener("unload", cancel);
    }
    if (
      win.closed || win.document !== document ||
      !win.gBrowserInit?.delayedStartupFinished ||
      Services.wm.getMostRecentWindow("navigator:browser") !== win
    ) return;
  }

  const prefs = Services.prefs;
  try {
    if (
      updated &&
      effectiveReleaseNotesMode(
          prefs.getStringPref(RELEASE_NOTES_PREFS.mode, "blocking"),
          prefs.getBoolPref(RELEASE_NOTES_PREFS.confirmed, false),
        ) !== "disabled"
    ) {
      openTab(win, url);
    }
  } catch {
    console.error("[NoranekoStartup] Failed to open release notes");
  }

  if (
    !win.closed &&
    shouldShowReleaseNotesChoice(
      prefs.getStringPref(RELEASE_NOTES_PREFS.audience, "existing"),
      prefs.getBoolPref(RELEASE_NOTES_PREFS.confirmed, false),
      prefs.getBoolPref(RELEASE_NOTES_PREFS.promptShown, false),
    ) &&
    openTab(win, CHOICE_URL)
  ) {
    prefs.setBoolPref(RELEASE_NOTES_PREFS.promptShown, true);
  }
}
