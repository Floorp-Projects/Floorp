/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ManifestProcesser } from "./manifestProcesser.ts";
import type { DataManager } from "./dataStore.ts";
import { DataManager as DataManagerClass } from "./dataStore.ts";
import type { Browser, Manifest, SsbSupport } from "./type.ts";
import { SsbRunner } from "./ssbRunner.ts";
import { refreshLauncherForStoreMove } from "#libs/pwa/launcherUpdate.ts";
import {
  getUserContextIdForBrowser,
  isContainerExperimentEnabled,
} from "./containerUtils.ts";

const { AppConstants } = ChromeUtils.importESModule(
  "resource://gre/modules/AppConstants.sys.mjs",
);
const { TaskbarExperiment } = ChromeUtils.importESModule(
  "resource://noraneko/modules/pwa/TaskbarExperiment.sys.mjs",
);

let SupportClass: (new () => SsbSupport) | null = null;
if (AppConstants.platform === "win") {
  const { WindowsSupport } = ChromeUtils.importESModule(
    "resource://noraneko/modules/pwa/supports/Windows.sys.mjs",
  );
  SupportClass = WindowsSupport;
} else if (AppConstants.platform === "linux") {
  const { LinuxSupport } = ChromeUtils.importESModule(
    "resource://noraneko/modules/pwa/supports/Linux.sys.mjs",
  );
  SupportClass = LinuxSupport;
}

async function withLinuxMutation<T>(operation: () => Promise<T>): Promise<T> {
  if (AppConstants.platform === "linux") {
    const { LinuxSupport } = ChromeUtils.importESModule(
      "resource://noraneko/modules/pwa/supports/Linux.sys.mjs",
    );
    return await LinuxSupport.withMutation(operation);
  }
  return await operation();
}

export function resolveEffectiveUserContextId(
  browser: Browser,
  explicitUserContextId: number | undefined,
  containerExperimentEnabled: boolean,
  browserUserContextIdResolver: (browser: Browser) => number =
    getUserContextIdForBrowser,
): number {
  if (!containerExperimentEnabled) {
    return 0;
  }

  if (explicitUserContextId !== undefined) {
    return explicitUserContextId;
  }

  return browserUserContextIdResolver(browser);
}

function browserStillShowsUrl(browser: Browser, expectedUrl: string): boolean {
  try {
    return browser.currentURI.spec === expectedUrl;
  } catch {
    return false;
  }
}

type AppManagementRequest = {
  id: string;
  newName?: string;
  claimed?: boolean;
  complete?: (success: boolean) => void;
};

export class SiteSpecificBrowserManager {
  private ssbRunner: SsbRunner;
  static instance: SiteSpecificBrowserManager | null = null;

  constructor(
    private manifestProcesser: ManifestProcesser,
    public readonly dataManager: DataManager,
  ) {
    this.ssbRunner = new SsbRunner(dataManager, this);

    // A native mutation closes the PWA window. Handle management requests
    // from the window that owns the data manager's pending store writes.
    const ownerWindow = Cu.getGlobalForObject(dataManager) as Window;
    if (ownerWindow.document.documentElement.hasAttribute("taskbartab")) {
      return;
    }
    SiteSpecificBrowserManager.instance = this;
    const tabBrowser = ownerWindow.gBrowser;
    tabBrowser.addTabsProgressListener(this.listener);

    const canHandleManagementRequest = () =>
      !ownerWindow.closed &&
      !ownerWindow.document.documentElement.hasAttribute("taskbartab");

    const renameObserver = async (subject: nsISupports | null) => {
      const request =
        (subject as { wrappedJSObject?: AppManagementRequest } | null)
          ?.wrappedJSObject;
      if (!request || request.claimed || !canHandleManagementRequest()) return;
      request.claimed = true;
      try {
        const renamed = await this.renameSsb(request.id, request.newName ?? "");
        request.complete?.(renamed);
      } catch (error) {
        console.error("[SiteSpecificBrowserManager] Rename failed:", error);
        request.complete?.(false);
      }
    };

    const uninstallObserver = async (subject: nsISupports | null) => {
      const request =
        (subject as { wrappedJSObject?: AppManagementRequest } | null)
          ?.wrappedJSObject;
      if (!request || request.claimed || !canHandleManagementRequest()) return;
      request.claimed = true;
      try {
        await this.uninstallById(request.id);
        request.complete?.(true);
      } catch (error) {
        console.error("[SiteSpecificBrowserManager] Uninstall failed:", error);
        request.complete?.(false);
      }
    };

    Services.obs.addObserver(renameObserver, "nora-ssb-rename");
    Services.obs.addObserver(uninstallObserver, "nora-ssb-uninstall");
    ownerWindow.addEventListener("unload", () => {
      Services.obs.removeObserver(renameObserver, "nora-ssb-rename");
      Services.obs.removeObserver(uninstallObserver, "nora-ssb-uninstall");
      tabBrowser.removeTabsProgressListener(this.listener);
      if (SiteSpecificBrowserManager.instance === this) {
        SiteSpecificBrowserManager.instance = null;
      }
    }, { once: true });
  }

  private listener = {
    onLocationChange: (browser: Browser, webProgress: nsIWebProgress) => {
      if (
        !webProgress.isTopLevel ||
        browser !== globalThis.gBrowser.selectedBrowser
      ) {
        return;
      }
      void this.onCurrentTabChangedOrLoaded(browser).catch((error) => {
        // Store diagnostic text without keeping an Error from a browser window.
        const detail = error instanceof Error
          ? error.stack ?? error.message
          : String(error);
        console.error(
          "[SiteSpecificBrowserManager] Page check failed:",
          detail,
        );
      });
    },
  };

  onCommand() {
    this.installOrRunCurrentPageAsSsb(
      globalThis.gBrowser.selectedBrowser as Browser,
      true,
    );
  }

  closePopup() {
    const panel = document?.getElementById(
      "ssb-panel",
    ) as unknown as XULElement & {
      hidePopup: () => void;
    };
    if (panel) {
      panel.hidePopup();
    }
  }

  public async getIcon(browser: Browser) {
    const currentTabSsb = await this.getCurrentTabSsb(browser);

    if (!currentTabSsb) {
      return "";
    }

    return currentTabSsb.icon;
  }

  public async getManifest(browser: Browser) {
    const currentTabSsb = await this.getCurrentTabSsb(browser);
    return currentTabSsb;
  }

  public async installOrRunCurrentPageAsSsb(
    browser: Browser,
    asPwa = true,
    installUserContextId?: number,
  ) {
    const requestedUrl = browser.currentURI.spec;
    const runRequest = await withLinuxMutation(async () => {
      if (!browserStillShowsUrl(browser, requestedUrl)) return null;
      return await this.installOrRunCurrentPage(
        browser,
        asPwa,
        installUserContextId,
      );
    });
    if (runRequest) {
      await this.runSsbByUrl(runRequest.url, runRequest.userContextId);
    }
  }

  private async installOrRunCurrentPage(
    browser: Browser,
    asPwa: boolean,
    installUserContextId?: number,
  ): Promise<{ url: string; userContextId?: number } | null> {
    if (!this.checkSiteCanBeInstall(browser.currentURI)) {
      return null;
    }
    const effectiveUserContextId = this.getEffectiveUserContextId(
      browser,
      installUserContextId,
    );
    const currentPageUrl = browser.currentURI.spec;

    const isInstalled = await this.checkPageIsInstalledForContainer(
      browser,
      effectiveUserContextId,
    );

    if (!browserStillShowsUrl(browser, currentPageUrl)) {
      return null;
    }

    if (isInstalled) {
      const currentTabSsb = await this.getCurrentTabSsb(browser);

      if (!currentTabSsb || !browserStillShowsUrl(browser, currentPageUrl)) {
        return null;
      }

      const ssbObj = await this.getIdByUrl(
        currentTabSsb.start_url,
        effectiveUserContextId,
      );

      if (ssbObj && browserStillShowsUrl(browser, currentPageUrl)) {
        return { url: currentPageUrl, userContextId: effectiveUserContextId };
      }
      return null;
    } else {
      const manifest = await this.createFromBrowser(browser, {
        useWebManifest: asPwa,
      });

      if (!manifest || !browserStillShowsUrl(browser, currentPageUrl)) {
        return null;
      }

      manifest.userContextId = effectiveUserContextId;

      await this.install(manifest);

      if (browserStillShowsUrl(browser, currentPageUrl)) {
        this.scheduleRunSsbByUrl(manifest.start_url, effectiveUserContextId);
      }
      return null;
    }
  }

  private getEffectiveUserContextId(
    browser: Browser,
    explicitUserContextId: number | undefined,
  ): number {
    return resolveEffectiveUserContextId(
      browser,
      explicitUserContextId,
      isContainerExperimentEnabled(),
    );
  }

  private scheduleRunSsbByUrl(url: string, userContextId: number): void {
    // Installing needs some time to finish.
    globalThis.setTimeout(() => {
      void this.runSsbByUrl(url, userContextId);
    }, 3000);
  }

  public async checkCurrentPageIsInstalled(browser: Browser): Promise<boolean> {
    if (!this.checkSiteCanBeInstall(browser.currentURI)) {
      return false;
    }

    const currentTabSsb = await this.getCurrentTabSsb(browser);
    const ssbData = await this.dataManager.getCurrentSsbData();

    if (!currentTabSsb) {
      return false;
    }

    for (const key in ssbData) {
      const { startUrl } = DataManagerClass.parseKey(key);
      if (
        startUrl === currentTabSsb.start_url ||
        currentTabSsb.start_url.startsWith(startUrl)
      ) {
        return true;
      }
    }
    return false;
  }

  public async checkPageIsInstalledForContainer(
    browser: Browser,
    userContextId: number,
  ): Promise<boolean> {
    if (!this.checkSiteCanBeInstall(browser.currentURI)) {
      return false;
    }

    const currentTabSsb = await this.getCurrentTabSsb(browser);
    const ssbData = await this.dataManager.getCurrentSsbData();

    if (!currentTabSsb) {
      return false;
    }

    for (const key in ssbData) {
      const { startUrl, userContextId: storedCtxId } = DataManagerClass
        .parseKey(key);
      if (
        (startUrl === currentTabSsb.start_url ||
          currentTabSsb.start_url.startsWith(startUrl)) &&
        (storedCtxId ?? 0) === userContextId
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Returns whether `uri` is eligible to be installed as a site-specific
   * browser. Reads `uri.host` only inside the `http` branch — `nsIURI.host`
   * is not `[infallible]` per `netwerk/base/nsIURI.idl` and throws
   * `NS_ERROR_FAILURE` for the `nsSimpleURI` family of schemes (`data:`,
   * `blob:`, `moz-extension:`, `javascript:`, `about:`), so guarding the
   * `.host` access behind the scheme check keeps the throw unreachable.
   *
   * Returns `true` for any `https` URI, and for `http` URIs targeting
   * loopback hosts (`localhost`, `127.0.0.1`). Every other scheme returns
   * `false`.
   */
  public checkSiteCanBeInstall(uri: nsIURI): boolean {
    if (uri.scheme === "https") {
      return true;
    }
    if (uri.scheme === "http") {
      return uri.host === "localhost" || uri.host === "127.0.0.1";
    }
    return false;
  }

  private async getCurrentTabSsb(browser: Browser) {
    return await this.manifestProcesser.getManifestFromBrowser(browser, true);
  }

  private async createFromBrowser(
    browser: Browser,
    options: { useWebManifest: boolean },
  ): Promise<Manifest | null> {
    return await this.manifestProcesser.getManifestFromBrowser(
      browser,
      options.useWebManifest,
    );
  }

  private async install(manifest: Manifest) {
    if (AppConstants.platform === "macosx") {
      const { MacOSSupport } = ChromeUtils.importESModule(
        "resource://noraneko/modules/pwa/supports/MacOS.sys.mjs",
      );
      // The macOS queue covers launcher creation and the corresponding store write.
      await new MacOSSupport().install(manifest, this.dataManager);
      return;
    }
    if (AppConstants.platform === "win") {
      const { WindowsSupport } = ChromeUtils.importESModule(
        "resource://noraneko/modules/pwa/supports/Windows.sys.mjs",
      );
      // Keep the store commit and native work in the same per-app lifecycle.
      await new WindowsSupport().install(
        manifest,
        this.dataManager,
        TaskbarExperiment.isEnabledForCurrentPlatform(),
      );
      return;
    }
    if (SupportClass) {
      // Launcher file generation is independent of taskbar experiments.
      await new SupportClass().install(manifest);
    }

    await this.dataManager.saveSsbData(manifest);
  }

  private async uninstall(manifest: Manifest) {
    if (AppConstants.platform === "macosx") {
      const { MacOSSupport } = ChromeUtils.importESModule(
        "resource://noraneko/modules/pwa/supports/MacOS.sys.mjs",
      );
      await new MacOSSupport().uninstall(manifest, this.dataManager);
      return;
    }
    if (AppConstants.platform === "win") {
      const { WindowsSupport } = ChromeUtils.importESModule(
        "resource://noraneko/modules/pwa/supports/Windows.sys.mjs",
      );
      await new WindowsSupport().uninstall(
        manifest,
        this.dataManager,
        TaskbarExperiment.isEnabledForCurrentPlatform(),
      );
      return;
    }
    if (SupportClass) {
      await new SupportClass().uninstall(manifest);
    }

    await this.dataManager.removeSsbData(
      DataManagerClass.buildKey(
        manifest.start_url,
        manifest.userContextId ?? 0,
      ),
    );
  }

  public async uninstallById(id: string) {
    await withLinuxMutation(async () => {
      const ssbObj = await this.getSsbObj(id);
      if (!ssbObj) {
        return;
      }
      await this.uninstall(ssbObj);
    });
  }

  private async getIdByUrl(url: string, userContextId: number = 0) {
    const ssbData = await this.dataManager.getCurrentSsbData();
    const key = DataManagerClass.buildKey(url, userContextId);
    return ssbData[key];
  }

  public async getSsbObj(id: string) {
    const ssbData = await this.dataManager.getCurrentSsbData();
    for (const value of Object.values(ssbData)) {
      if ((value as Manifest).id === id) {
        return value as Manifest;
      }
    }
    return null;
  }

  public async runSsbByUrl(url: string, userContextId?: number) {
    await this.ssbRunner.runSsbByUrl(url, userContextId);
  }

  private async onCurrentTabChangedOrLoaded(browser: Browser) {
    const requestedUrl = browser.currentURI.spec;
    const currentPageCanBeInstalled = this.checkSiteCanBeInstall(
      browser.currentURI,
    );
    if (!currentPageCanBeInstalled) return;
    // On error pages currentURI still holds the *target* URL (it
    // passes the installability check, e.g. a dead http://127.0.0.1
    // OAuth callback), but the document is about:neterror: it has no
    // manifest and no NRProgressiveWebApp actor. Checking it only
    // produces Page-check-failed errors, so bail out here.
    const documentURI = browser.browsingContext?.currentWindowGlobal
      ?.documentURI;
    if (documentURI?.spec?.startsWith("about:neterror")) return;
    const currentPageHasSsbManifest = await this.manifestProcesser
      .getManifestFromBrowser(browser, true);
    const currentPageIsInstalled = await this.checkCurrentPageIsInstalled(
      browser,
    );

    if (
      browser !== globalThis.gBrowser.selectedBrowser ||
      !browserStillShowsUrl(browser, requestedUrl)
    ) return;

    if (!currentPageHasSsbManifest && !currentPageIsInstalled) {
      return;
    }

    // Update UI elements
    this.updateUIElements(currentPageIsInstalled);
    Services.obs.notifyObservers(
      browser as unknown as nsISupports,
      "nora-pwa-check-page-has-manifest",
    );
  }

  public updateUIElements(isInstalled: boolean) {
    const installButton = document?.getElementById("ssbPageAction");
    const image = document?.getElementById("ssbPageAction-image");

    if (installButton && image) {
      if (isInstalled) {
        image.setAttribute("open-ssb", "true");
      } else {
        image.removeAttribute("open-ssb");
      }
    }
  }

  public async getInstalledApps() {
    return await this.dataManager.getCurrentSsbData();
  }

  public async renameSsb(id: string, newName: string): Promise<boolean> {
    return await withLinuxMutation(() => this.renameInstalledSsb(id, newName));
  }

  private async renameInstalledSsb(
    id: string,
    newName: string,
  ): Promise<boolean> {
    const ssbObj = await this.getSsbObj(id);
    if (!ssbObj) {
      return false;
    }

    const updatedManifest: Manifest = {
      ...ssbObj,
      name: newName,
      short_name: newName,
    };

    if (AppConstants.platform === "macosx") {
      const { MacOSSupport } = ChromeUtils.importESModule(
        "resource://noraneko/modules/pwa/supports/MacOS.sys.mjs",
      );
      return await new MacOSSupport().rename(
        ssbObj,
        updatedManifest,
        this.dataManager,
      );
    }
    if (AppConstants.platform === "win") {
      const { WindowsSupport } = ChromeUtils.importESModule(
        "resource://noraneko/modules/pwa/supports/Windows.sys.mjs",
      );
      return await new WindowsSupport().rename(
        ssbObj,
        newName,
        this.dataManager,
        TaskbarExperiment.isEnabledForCurrentPlatform(),
      );
    }

    if (AppConstants.platform === "linux" && SupportClass) {
      return await refreshLauncherForStoreMove(
        new SupportClass(),
        this.dataManager,
        DataManagerClass.buildKey(ssbObj.start_url, ssbObj.userContextId ?? 0),
        ssbObj,
        updatedManifest,
      );
    }

    await this.uninstall(ssbObj);
    await this.install(updatedManifest);

    return true;
  }

  public async setContainerForSsb(
    id: string,
    userContextId: number,
  ): Promise<boolean> {
    try {
      const { PwaContainerExperiment } = ChromeUtils.importESModule(
        "resource://noraneko/modules/pwa/PwaContainerExperiment.sys.mjs",
      );
      if (!PwaContainerExperiment.isEnabled()) {
        return false;
      }
    } catch {
      return false;
    }

    if (!Number.isSafeInteger(userContextId) || userContextId < 0) return false;
    if (AppConstants.platform === "macosx") {
      const { MacOSSupport } = ChromeUtils.importESModule(
        "resource://noraneko/modules/pwa/supports/MacOS.sys.mjs",
      );
      if (await new MacOSSupport().findNativeAppBundle({ id })) return false;
    }
    const update = async () => {
      const ssbObj = await this.getSsbObj(id);
      if (!ssbObj) {
        return false;
      }

      if (AppConstants.platform === "macosx") {
        const { MacOSSupport } = ChromeUtils.importESModule(
          "resource://noraneko/modules/pwa/supports/MacOS.sys.mjs",
        );
        if (await new MacOSSupport().findNativeAppBundle(ssbObj)) return false;
      }

      const oldKey = DataManagerClass.buildKey(
        ssbObj.start_url,
        ssbObj.userContextId ?? 0,
      );

      const updatedManifest: Manifest = {
        ...ssbObj,
        userContextId: userContextId > 0 ? userContextId : undefined,
      };

      const newKey = DataManagerClass.buildKey(
        ssbObj.start_url,
        userContextId > 0 ? userContextId : 0,
      );
      if (newKey !== oldKey) {
        const currentSsbData = await this.dataManager.getCurrentSsbData();
        if (currentSsbData[newKey]) {
          return false;
        }
      }

      // Linux launchers include the container display name and badged icon.
      // Keep their on-disk state aligned with the store even if either write fails.
      const moved = AppConstants.platform === "linux" && SupportClass
        ? await refreshLauncherForStoreMove(
          new SupportClass(),
          this.dataManager,
          oldKey,
          ssbObj,
          updatedManifest,
        )
        : await this.dataManager.moveSsbKey(oldKey, updatedManifest);
      if (moved && AppConstants.platform === "macosx") {
        try {
          const { AppRegistry } = ChromeUtils.importESModule(
            "resource://noraneko/modules/pwa/AppRegistry.sys.mjs",
          );
          await AppRegistry.getForProfile().updateLegacyUserContext(
            id,
            ssbObj.userContextId ?? 0,
            userContextId,
          );
        } catch (error) {
          console.warn(
            "[SiteSpecificBrowserManager] Could not reconcile optional launcher metadata:",
            error,
          );
        }
      }
      return moved;
    };
    if (AppConstants.platform === "macosx") {
      const { NativeAppRuntime } = ChromeUtils.importESModule(
        "resource://noraneko/modules/pwa/NativeAppRuntime.sys.mjs",
      );
      return await NativeAppRuntime.withMutation(id, update) ?? false;
    }
    if (AppConstants.platform === "win") {
      const { WindowsSupport } = ChromeUtils.importESModule(
        "resource://noraneko/modules/pwa/supports/Windows.sys.mjs",
      );
      return await WindowsSupport.withMutation(
        id,
        () => WindowsSupport.withStoreMutation(update),
      );
    }
    return await withLinuxMutation(update);
  }

  public useOSIntegration() {
    return true;
  }
}
