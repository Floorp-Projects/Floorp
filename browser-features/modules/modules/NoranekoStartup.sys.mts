/**
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 */

import {
  effectiveReleaseNotesMode,
  RELEASE_NOTES_PREFS,
  releaseNotesAudience,
  releaseNotesUrl,
  shouldShowReleaseNotesChoice,
} from "../common/release-notes.ts";
import { launchDevPorts } from "../common/dev-port-offset.ts";

/** Launch-local dev port resolver: dev/test URLs of
 * this launch resolve to the ports actually in use, not the base table. */
const launchDevPort = launchDevPorts();

// Floorp's mode-aware startup opens the versioned release notes. Firefox's
// separate milestone-update page ignores that choice and can open a second tab.
// Set the default before command-line startup; preserve explicit user overrides.
Services.prefs.getDefaultBranch("").setStringPref(
  "startup.homepage_override_url",
  "",
);

// Keep the existing browser UI during the Firefox 157 transition. Locking the
// preferences masks a profile's prior Nova opt-in without deleting it.
for (
  const pref of [
    "browser.nova.enabled",
    "browser.newtabpage.activity-stream.nova.enabled",
  ]
) {
  Services.prefs.getDefaultBranch("").setBoolPref(pref, false);
  Services.prefs.lockPref(pref);
}

const { AppConstants } = ChromeUtils.importESModule(
  "resource://gre/modules/AppConstants.sys.mjs",
);

const { NoranekoConstants } = ChromeUtils.importESModule(
  "resource://noraneko/modules/NoranekoConstants.sys.mjs",
);

const { setTimeout } = ChromeUtils.importESModule(
  "resource://gre/modules/Timer.sys.mjs",
);

function installFloorpIPProtectionUIEarly(): boolean {
  try {
    const { FloorpIPProtectionUI } = ChromeUtils.importESModule(
      "resource://noraneko/modules/ipprotection/FloorpIPProtectionUI.sys.mjs",
    );
    return FloorpIPProtectionUI.installEarly();
  } catch (error) {
    console.error(
      "[FloorpIPProtectionUI] Failed to install the early runtime adapter:",
      error,
    );
    return false;
  }
}

const isFloorpIPProtectionUIReady = installFloorpIPProtectionUIEarly();

export const env = Services.env;
export const isMainBrowser = env.get("MOZ_BROWSER_TOOLBOX_PORT") === "";

export let isFirstRun = false;
export let isUpdated = false;

/**
 * Get nsIComponentRegistrar from Components.manager via QueryInterface.
 * Components.manager needs explicit QI to access registerFactory.
 */
function getComponentRegistrar(): nsIComponentRegistrar | null {
  try {
    const cm = Components.manager;
    if (cm === undefined || cm === null) {
      return null;
    }
    // Components.manager has QueryInterface at runtime but TypeScript defs don't reflect it
    const maybeQI =
      (cm as unknown as { QueryInterface?: (iid: nsIID) => unknown })
        .QueryInterface;
    if (typeof maybeQI !== "function") {
      return null;
    }
    return maybeQI.call(cm, Ci.nsIComponentRegistrar) as nsIComponentRegistrar;
  } catch (e) {
    console.error("[NoranekoStartup] Failed to get nsIComponentRegistrar:", e);
    return null;
  }
}

const executedFunctions = new Set<string>();
const RELEASE_NOTES_URL = releaseNotesUrl(
  AppConstants.MOZ_UPDATE_CHANNEL,
  NoranekoConstants.version2,
);

export function executeOnce(id: string, callback: () => void): boolean {
  if (executedFunctions.has(id)) {
    return false;
  }

  callback();

  executedFunctions.add(id);
  return true;
}

function initializeVersionInfo(): void {
  isFirstRun = !Services.prefs.getStringPref(
    "browser.startup.homepage_override.mstone",
    undefined,
  );

  const nowVersion = AppConstants.MOZ_APP_VERSION_DISPLAY;
  const oldVersionPref = Services.prefs.getStringPref(
    "floorp.startup.oldVersion",
    undefined,
  );

  if (oldVersionPref !== nowVersion && !isFirstRun) {
    isUpdated = true;
  }

  if (!Services.prefs.prefHasUserValue(RELEASE_NOTES_PREFS.audience)) {
    Services.prefs.setStringPref(
      RELEASE_NOTES_PREFS.audience,
      releaseNotesAudience(
        isFirstRun,
        oldVersionPref,
        Services.prefs.getBoolPref("floorp.browser.welcome.page.shown", false),
      ),
    );
  }

  Services.prefs.setStringPref("floorp.startup.oldVersion", nowVersion);
}

export function onFinalUIStartup(): void {
  Services.obs.removeObserver(onFinalUIStartup, "final-ui-startup");

  createDefaultUserChromeFiles().catch((error) => {
    console.error("Failed to create default userChrome files:", error);
  });

  openReleaseNotesInRecentWindow()
    .catch(console.error)
    .then(showReleaseNotesChoice)
    .catch(console.error);

  // int OS Modules
  ChromeUtils.importESModule(
    "resource://noraneko/modules/os-apis/OSGlue.sys.mjs",
  );
  // Localhost OS server (self-controlled by prefs)
  ChromeUtils.importESModule(
    "resource://noraneko/modules/os-server/server.sys.mjs",
  );
  // init i18n
  ChromeUtils.importESModule(
    "resource://noraneko/modules/i18n/I18n-Utils.sys.mjs",
  );

  try {
    const { FloorpRemoteNotificationService } = ChromeUtils.importESModule(
      "resource://noraneko/modules/remote-notifications/FloorpRemoteNotificationService.sys.mjs",
    ) as {
      FloorpRemoteNotificationService: { init: () => Promise<void> };
    };
    FloorpRemoteNotificationService.init().catch((error) => {
      console.error(
        "[NoranekoStartup] remote notification startup failed:",
        error,
      );
    });
  } catch (error) {
    console.error(
      "[NoranekoStartup] remote notification module load failed:",
      error,
    );
  }
}

async function openReleaseNotesInRecentWindow(): Promise<void> {
  if (RELEASE_NOTES_URL === null) return;
  const { SessionStore } = await ChromeUtils.importESModule(
    "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs",
  );

  await SessionStore.promiseInitialized;

  if (
    !isUpdated ||
    effectiveReleaseNotesMode(
        Services.prefs.getStringPref(RELEASE_NOTES_PREFS.mode, "blocking"),
        Services.prefs.getBoolPref(RELEASE_NOTES_PREFS.confirmed, false),
      ) ===
      "disabled"
  ) {
    return;
  }

  const recentWindow = Services.wm.getMostRecentWindow(
    "navigator:browser",
  ) as Window | null;

  if (!recentWindow) {
    console.warn("[NoranekoStartup] No recent window found");
    return;
  }

  const tabBrowser = recentWindow.gBrowser;
  const newTab = tabBrowser.addTab(RELEASE_NOTES_URL, {
    relatedToCurrent: false,
    inBackground: false,
    skipAnimation: false,
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });

  const WORKSPACE_TAB_ATTRIBUTION_ID = "floorpWorkspaceId";
  let currentWorkspaceID: string | null = null;

  // Poll for workspacesFuncs if not immediately available or if ID is missing.
  // We'll give it a few tries (e.g. up to 2 seconds) to let WorkspacesService initialize.
  const waitForWorkspaceID = async (): Promise<string | null> => {
    let attempts = 0;
    while (attempts < 20) {
      const funcs = (recentWindow as Window).workspacesFuncs;
      if (funcs?.getSelectedWorkspaceID) {
        try {
          const id = funcs.getSelectedWorkspaceID();
          if (id) return id;
        } catch (e) {
          console.error("[NoranekoStartup] Failed to get workspace ID", e);
        }
      }
      await new Promise((r) => setTimeout(r, 100));
      attempts++;
    }
    return null;
  };

  currentWorkspaceID = await waitForWorkspaceID();

  if (currentWorkspaceID) {
    try {
      newTab.setAttribute(WORKSPACE_TAB_ATTRIBUTION_ID, currentWorkspaceID);
    } catch (e) {
      console.error(
        "[NoranekoStartup] Failed to set workspace for release notes tab",
        e,
      );
    }
  } else {
    console.warn(
      "[NoranekoStartup] Workspaces service not ready or no ID found, tab may open in default workspace.",
    );
  }

  tabBrowser.selectedTab = newTab;
}

function showReleaseNotesChoice(): void {
  if (RELEASE_NOTES_URL === null) return;
  if (
    !shouldShowReleaseNotesChoice(
      Services.prefs.getStringPref(RELEASE_NOTES_PREFS.audience, "existing"),
      Services.prefs.getBoolPref(RELEASE_NOTES_PREFS.confirmed, false),
      Services.prefs.getBoolPref(RELEASE_NOTES_PREFS.promptShown, false),
    )
  ) {
    return;
  }

  const recentWindow = Services.wm.getMostRecentWindow(
    "navigator:browser",
  ) as Window | null;
  if (!recentWindow) return;
  const tab = recentWindow.gBrowser.addTab("about:welcome?releaseNotes=1", {
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
  const workspaceID = recentWindow.workspacesFuncs?.getSelectedWorkspaceID?.();
  if (workspaceID) tab.setAttribute("floorpWorkspaceId", workspaceID);
  recentWindow.gBrowser.selectedTab = tab;
  Services.prefs.setBoolPref(RELEASE_NOTES_PREFS.promptShown, true);
}

async function createDefaultUserChromeFiles(): Promise<void> {
  const chromeDir = PathUtils.join(
    Services.dirsvc.get("ProfD", Ci.nsIFile).path,
    "chrome",
  );
  const chromeExists = await IOUtils.exists(chromeDir);

  if (!chromeExists) {
    const userChromeCssPath = PathUtils.join(chromeDir, "userChrome.css");
    const userContentCssPath = PathUtils.join(chromeDir, "userContent.css");

    await IOUtils.writeUTF8(
      userChromeCssPath,
      `
/*************************************************************************************************************************************************************************************************************************************************************

"userChrome.css" is a custom CSS file that can be used to specify CSS style rules for Floorp's interface (NOT internal site) using "chrome" privileges.
For instance, if you want to hide the tab bar, you can use the following CSS rule:

**************************************
#TabsToolbar {                       *
    display: none !important;        *
}                                    *
**************************************

NOTE: You can use the userChrome.css file without change preferences (about:config)

Quote: https://userChrome.org | https://github.com/topics/userchrome 

************************************************************************************************************************************************************************************************************************************************************/

@charset "UTF-8";
@-moz-document url(chrome://browser/content/browser.xhtml) {
/* Please write your custom CSS under this line*/


}
`,
    );

    await IOUtils.writeUTF8(
      userContentCssPath,
      `
/*************************************************************************************************************************************************************************************************************************************************************

"userContent.css" is a custom CSS file that can be used to specify CSS style rules for Floorp's internal site using "chrome" privileges.
For instance, if you want to apply CSS at "about:newtab" and "about:home", you can use the following CSS rule:

***********************************************************************
@-moz-document url-prefix("about:newtab"), url-prefix("about:home") { *
                                                                      *
* Write your css *                                                    *
                                                                      *
}                                                                     *
***********************************************************************

NOTE: You can use the userContent.css file without change preferences (about:config)

************************************************************************************************************************************************************************************************************************************************************/

@charset "UTF-8";
/* Please write your custom CSS under this line*/
`,
    );
  }
}

async function isResourceAvailable(url: string): Promise<boolean> {
  try {
    const response = await fetch(url);
    return response.ok;
  } catch (error) {
    console.error(`[noraneko] Failed to check resource: ${url}`, error);
    return false;
  }
}

// Only for dev build
async function setupNoranekoNewTab(): Promise<void> {
  const { AboutNewTab } = ChromeUtils.importESModule(
    "resource:///modules/AboutNewTab.sys.mjs",
  );

  if (
    (await isResourceAvailable(
      "chrome://noraneko-newtab/content/index.html",
    )) === false
  ) {
    // Fallback for dev build about:newtab if file doesn't exist
    AboutNewTab.newTabURL = launchDevPort.httpOrigin("newtab", "/");
  }
}

async function checkNewtabUserPreference(): Promise<boolean> {
  if (
    (await isResourceAvailable(
      "chrome://noraneko-newtab/content/index.html",
    )) === false
  ) {
    // If chrome resource is missing, we might be in dev mode with localhost
    // For specific check, we assume false here unless we want to check localhost too.
    // However, the original code returned false if file check failed.
    return false;
  }

  const result = Services.prefs.getStringPref(
    "floorp.design.configs",
    undefined,
  );

  if (!result) {
    return true;
  }

  const data = JSON.parse(result);

  return !data.uiCustomization.disableFloorpStart;
}

/* Register Custom About Pages
 *
 * Credits: angelbruni/Geckium on GitHub
 * This code is the TypeScript version of the original JavaScript code.
 *
 * File referred: https://github.com/angelbruni/Geckium/blob/main/Profile%20Folder/chrome/JS/Geckium_aboutPageRegisterer.uc.js
 */

const getCustomAboutPages = async (): Promise<Record<string, string>> => {
  const customAboutPages: Record<string, string> = {
    hub: "chrome://noraneko-settings/content/index.html",
    welcome: "chrome://noraneko-welcome/content/index.html",
  };

  // Check and fallback for Dev Mode
  if (!(await isResourceAvailable(customAboutPages.hub))) {
    customAboutPages.hub = launchDevPort.httpOrigin("settings", "/");
  }
  if (!(await isResourceAvailable(customAboutPages.welcome))) {
    customAboutPages.welcome = launchDevPort.httpOrigin("welcome", "/");
  }

  if (await checkNewtabUserPreference()) {
    customAboutPages["newtab"] = "chrome://noraneko-newtab/content/index.html";
    customAboutPages["home"] = "chrome://noraneko-newtab/content/index.html";
    // Fallback for newtab in about pages map (though AboutNewTab handles the actual newtab url)
    if (!(await isResourceAvailable(customAboutPages["newtab"]))) {
      const localhostNewTab = launchDevPort.httpOrigin("newtab", "/");
      customAboutPages["newtab"] = localhostNewTab;
      customAboutPages["home"] = localhostNewTab;
    }
  }

  return customAboutPages;
};

class CustomAboutPage {
  private _uri: nsIURI;

  constructor(urlString: string) {
    this._uri = Services.io.newURI(urlString);
  }

  get uri(): nsIURI {
    return this._uri;
  }

  newChannel(_uri: nsIURI, loadInfo: nsILoadInfo): nsIChannel {
    const query = _uri.query ? `?${_uri.query}` : "";
    const ref = _uri.ref ? `#${_uri.ref}` : "";
    const targetUri = Services.io.newURI(`${this.uri.spec}${query}${ref}`);
    const new_ch = Services.io.newChannelFromURIWithLoadInfo(
      targetUri,
      loadInfo,
    );
    new_ch.owner = Services.scriptSecurityManager.getSystemPrincipal();
    return new_ch;
  }

  getURIFlags(_uri: nsIURI): number {
    if (!this.uri) {
      throw new Error("URI is not defined");
    }

    return (
      (Ci.nsIAboutModule.ALLOW_SCRIPT as number) |
      (Ci.nsIAboutModule.IS_SECURE_CHROME_UI as number)
    );
  }

  getChromeURI(_uri: nsIURI): nsIURI {
    return this.uri;
  }

  QueryInterface = ChromeUtils.generateQI(["nsIAboutModule"]);
}

async function registerCustomAboutPages(): Promise<void> {
  const customAboutPages = await getCustomAboutPages();
  // Newtab's resource mapping and Activity Stream share the native readiness signal.
  const newTabRedirector = customAboutPages.newtab
    ? Cc["@mozilla.org/network/protocol/about;1?what=newtab"]
      .getService(Ci.nsIAboutModule).wrappedJSObject
    : undefined;

  for (const aboutKey in customAboutPages) {
    const AboutModuleFactory: nsIFactory = {
      createInstance<T extends nsIID>(iid: T): nsQIResult<T> {
        const page = new CustomAboutPage(customAboutPages[aboutKey]);
        if (aboutKey === "newtab") {
          Object.defineProperty(page, "wrappedJSObject", {
            value: newTabRedirector,
          });
        }
        return page.QueryInterface(iid);
      },
    };

    const registrar = getComponentRegistrar();
    if (!registrar) {
      console.error("[NoranekoStartup] Failed to get nsIComponentRegistrar");
      continue;
    }
    registrar.registerFactory(
      Services.uuid.generateUUID(),
      `about:${aboutKey}`,
      `@mozilla.org/network/protocol/about;1?what=${aboutKey}`,
      AboutModuleFactory,
    );
  }
}

async function setupBrowserOSComponents(): Promise<void> {
  await ChromeUtils.importESModule(
    "resource://noraneko/modules/os-automotor/OSAutomotor-manager.sys.mjs",
  );
}

function registerSsbCommandLineHandler(): void {
  executeOnce("register-ssb-command-line-handler", () => {
    const { SSBCommandLineHandler } = ChromeUtils.importESModule(
      "resource://noraneko/modules/pwa/SsbCommandLineHandler.sys.mjs",
    );
    const contractId = "@noraneko.org/commandlinehandler/general-start-ssb;1";
    const factory: nsIFactory = {
      createInstance<T extends nsIID>(iid: T): nsQIResult<T> {
        return new SSBCommandLineHandler().QueryInterface(iid);
      },
    };

    const registrar = getComponentRegistrar();
    if (!registrar) {
      console.error(
        "[NoranekoStartup] Failed to get nsIComponentRegistrar for SSB handler",
      );
      return;
    }
    registrar.registerFactory(
      Services.uuid.generateUUID(),
      "Floorp SSB command line handler",
      contractId,
      factory,
    );
    Services.catMan.addCategoryEntry(
      "command-line-handler",
      "m-floorp-ssb",
      contractId,
      false,
      true,
    );
  });
}

async function initializeExperiments() {
  const { Experiments } = await ChromeUtils.importESModule(
    "resource://noraneko/modules/experiments/Experiments.sys.mjs",
  );
  await Experiments.init();

  const { FloorpIPProtectionGate } = await ChromeUtils.importESModule(
    "resource://noraneko/modules/ipprotection/FloorpIPProtectionGate.sys.mjs",
  );
  const applyIPProtectionGate = () => {
    FloorpIPProtectionGate.apply(isFloorpIPProtectionUIReady);
  };
  applyIPProtectionGate();
  Experiments.subscribe(applyIPProtectionGate);
}

(async () => {
  registerSsbCommandLineHandler();
  // macOS Web App ownership has a separate native lifecycle; do not replay
  // those windows until restart has been validated with the native shim.
  if (isMainBrowser && ["WINNT", "Linux"].includes(Services.appinfo.OS)) {
    try {
      const { SsbRestart } = ChromeUtils.importESModule(
        "resource://noraneko/modules/pwa/SsbRestart.sys.mjs",
      );
      SsbRestart.init();
    } catch (error) {
      console.error("[NoranekoStartup] PWA restart setup failed:", error);
    }
  }
  await registerCustomAboutPages();
  initializeVersionInfo();
  await initializeExperiments();
  await setupNoranekoNewTab();
  await setupBrowserOSComponents();
})().catch(console.error);

if (isMainBrowser) {
  Services.obs.addObserver(onFinalUIStartup, "final-ui-startup");
}
