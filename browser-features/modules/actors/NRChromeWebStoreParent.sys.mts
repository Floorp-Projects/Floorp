/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * NRChromeWebStoreParent - Parent process actor for Chrome Web Store integration
 *
 * This actor handles:
 * - Downloading CRX files from Chrome Web Store
 * - Converting CRX to XPI format
 * - Installing the converted extension via AddonManager
 *
 * @module NRChromeWebStoreParent
 */

import type {
  ExtensionMetadata,
  InstallRequest,
  InstallResult,
  AddonInstall,
  AddonInstallListener,
  GeckoAddonManager,
  CRXConverterModule,
  nsIFile,
} from "../modules/chrome-web-store/types.ts";

import {
  CRX_DOWNLOAD_URLS,
  CRX_MAGIC,
  CRX_VERSIONS,
  INSTALL_ERROR_MESSAGE_KEYS,
  CWS_I18N_KEYS,
  generateFirefoxId,
} from "../modules/chrome-web-store/Constants.sys.mts";

import type { TranslationProvider } from "../modules/i18n/I18n-Utils.sys.mts";
import {
  BoundedInstallPreparation,
  chromeWebStoreInstallCoordinator,
  InstallAttemptLifecycle,
  type InstallTimeoutScheduler,
  runBestEffortCleanupWithTimeout,
} from "../modules/chrome-web-store/InstallCoordinator.sys.mts";

// Lazy-loaded modules
const lazy: {
  AddonManager?: GeckoAddonManager;
  CRXConverter?: CRXConverterModule;
  setTimeout?: (callback: () => void, ms: number) => nsITimer;
  clearTimeout?: (timer: nsITimer) => void;
} = {};

ChromeUtils.defineESModuleGetters(lazy, {
  AddonManager: "resource://gre/modules/AddonManager.sys.mjs",
  setTimeout: "resource://gre/modules/Timer.sys.mjs",
  clearTimeout: "resource://gre/modules/Timer.sys.mjs",
});

// Dynamically import our CRX converter
try {
  ChromeUtils.defineESModuleGetters(lazy, {
    CRXConverter:
      "resource://noraneko/modules/chrome-web-store/CRXConverter.sys.mjs",
  });
} catch {
  // CRXConverter module not available
}

/**
 * WeakSet to track installs from Chrome Web Store
 * This is used by the UI to customize the installation dialog
 */
const chromeWebStoreInstalls = new WeakSet<object>();

/**
 * Check if an install is from Chrome Web Store
 * Exported for use by UI components
 */
export function isChromeWebStoreInstall(install: object): boolean {
  return chromeWebStoreInstalls.has(install);
}

/** Maximum time allowed for install preparation before installation starts */
const INSTALL_PREPARATION_TIMEOUT_MS = 60000;

/** Maximum time to wait for temporary-file cleanup before releasing the key */
const TEMP_FILE_CLEANUP_TIMEOUT_MS = 5000;

/** Observer topic used to retire the window-local install marker */
const CWS_INSTALL_FINISHED_TOPIC = "floorp-chrome-web-store-install-finished";

/** Maximum retry attempts for waiting i18n initialization */
const I18N_INIT_MAX_RETRIES = 10;
/** Delay between retries in milliseconds */
const I18N_INIT_RETRY_DELAY = 100;

type InstallPromptBrowser = Element & {
  ownerGlobal?: Window | null;
  disabled?: boolean;
};

type ChromeWebStoreInstallWindow = Window & {
  __chromeWebStoreInstallInfo?: {
    name: string;
    id: string;
    addonId?: string;
    attemptId?: string;
  };
};

/**
 * Get translation function from I18nUtils
 * @returns Translation function or null if not available
 */
function getTranslator(): TranslationProvider["t"] | null {
  try {
    const { I18nUtils } = ChromeUtils.importESModule(
      "resource://noraneko/modules/i18n/I18n-Utils.sys.mjs",
    );
    const provider = I18nUtils.getTranslationProvider();
    if (provider && typeof provider.t === "function") {
      return provider.t;
    }
  } catch {
    // Translation provider not available
  }
  return null;
}

/**
 * Wait for i18n to be initialized with retry logic
 */
async function waitForI18nInit(): Promise<void> {
  for (let i = 0; i < I18N_INIT_MAX_RETRIES; i++) {
    if (getTranslator() !== null) {
      return;
    }
    // Wait and retry
    await new Promise((resolve) => {
      if (lazy.setTimeout) {
        lazy.setTimeout(resolve as () => void, I18N_INIT_RETRY_DELAY);
      } else {
        resolve(undefined);
      }
    });
  }
}

/**
 * Translate a key with optional variables
 */
function t(key: string, vars?: Record<string, string | number>): string {
  const translator = getTranslator();
  if (translator) {
    const result = translator(key, vars);
    if (typeof result === "string") {
      return result;
    }
  }
  return key;
}

export class NRChromeWebStoreParent extends JSWindowActorParent {
  async receiveMessage(message: {
    name: string;
    data?: InstallRequest | { keys: string[] } | { extensionId: string };
  }): Promise<
    | InstallResult
    | Record<string, string>
    | boolean
    | { installed: boolean }
    | null
  > {
    switch (message.name) {
      case "CWS:CheckExperiment":
        // Chrome Web Store feature is now stable, always enabled
        return true;

      case "CWS:InstallExtension":
        // Feature is now stable, no experiment check needed
        if (
          message.data &&
          "extensionId" in message.data &&
          "metadata" in message.data
        ) {
          return await this.installExtension(message.data as InstallRequest);
        }
        return { success: false, error: t(CWS_I18N_KEYS.error.noData) };

      case "CWS:GetTranslations":
        // Wait for i18n initialization if not ready yet
        await waitForI18nInit();
        // Return translations for the requested keys
        if (message.data && "keys" in message.data) {
          const keys = (message.data as { keys: string[] }).keys;
          const translations: Record<string, string> = {};
          for (const key of keys) {
            translations[key] = t(key);
          }
          return translations;
        }
        return null;

      case "CWS:CheckAddonInstalled":
        if (message.data && "extensionId" in message.data) {
          const result = await this.checkExistingAddon(
            (message.data as { extensionId: string }).extensionId,
          );
          return { installed: !!result };
        }
        return { installed: false };

      default:
        return null;
    }
  }

  private async installExtension(
    request: InstallRequest,
  ): Promise<InstallResult> {
    return await chromeWebStoreInstallCoordinator.runExclusive(
      request.extensionId,
      () => this.installExtensionExclusive(request),
      async (activeInstall) => {
        const result = await activeInstall;
        if (!result.success) {
          return result;
        }
        return {
          success: false,
          alreadyInstalled: true,
          error: t(CWS_I18N_KEYS.error.alreadyInstalled, {
            name: request.metadata.name,
          }),
        };
      },
    );
  }

  private getAddonManager(): GeckoAddonManager | undefined {
    return lazy.AddonManager;
  }

  private createTimerScheduler(): InstallTimeoutScheduler {
    return {
      setTimeout: (callback: () => void, ms: number): unknown => {
        return lazy.setTimeout ? lazy.setTimeout(callback, ms) : null;
      },
      clearTimeout: (handle: unknown): void => {
        if (handle && lazy.clearTimeout) {
          lazy.clearTimeout(handle as nsITimer);
        }
      },
    };
  }

  private createInstallPreparation(): BoundedInstallPreparation {
    return new BoundedInstallPreparation({
      timeoutMs: INSTALL_PREPARATION_TIMEOUT_MS,
      scheduler: this.createTimerScheduler(),
    });
  }

  private createPreparationTimeoutResult(): InstallResult {
    return {
      success: false,
      error: t(CWS_I18N_KEYS.error.timeout),
    };
  }

  private createNoBrowserWindowResult(): InstallResult {
    return {
      success: false,
      error: t(CWS_I18N_KEYS.error.noBrowserWindow),
    };
  }

  private getInstallPromptWindow(
    browser: InstallPromptBrowser,
  ): ChromeWebStoreInstallWindow | null {
    if (browser.isConnected !== true) {
      return null;
    }
    if (browser.disabled === true || browser.hasAttribute("disabled")) {
      return null;
    }

    const win = (browser.ownerDocument?.defaultView ?? browser.ownerGlobal ??
      null) as ChromeWebStoreInstallWindow | null;
    if (!win || win.closed) {
      return null;
    }
    return win;
  }

  private getRequestingInstallPromptBrowser(): InstallPromptBrowser | null {
    const browser = this.browsingContext?.top?.embedderElement as
      | InstallPromptBrowser
      | null
      | undefined;
    if (!browser || !this.getInstallPromptWindow(browser)) {
      return null;
    }
    return browser;
  }

  private async installExtensionExclusive(
    request: InstallRequest,
  ): Promise<InstallResult> {
    const { extensionId, metadata } = request;
    const promptBrowser = this.getRequestingInstallPromptBrowser();
    if (!promptBrowser) {
      return this.createNoBrowserWindowResult();
    }
    const preparation = this.createInstallPreparation();

    try {
      // Step 1: Check if already installed
      const existingAddon = await preparation.run(() =>
        this.checkExistingAddon(extensionId)
      );
      if (existingAddon) {
        return {
          success: false,
          alreadyInstalled: true,
          error: t(CWS_I18N_KEYS.error.alreadyInstalled, {
            name: existingAddon.name,
          }),
        };
      }

      // Step 2: Download CRX file
      const crxData = await preparation.run(() =>
        this.downloadCRX(extensionId, preparation.signal)
      );

      if (!crxData || crxData.byteLength === 0) {
        return {
          success: false,
          error: t(CWS_I18N_KEYS.error.downloadFailed),
        };
      }

      // Step 3: Convert CRX to XPI (async to prevent UI freezing)
      let xpiData: ArrayBuffer | null = null;
      try {
        xpiData = await preparation.run(() =>
          this.convertCRXtoXPI(crxData, extensionId, metadata)
        );
      } catch (conversionError) {
        if (preparation.isExpired) {
          throw conversionError;
        }
        const errorMsg =
          conversionError instanceof Error
            ? conversionError.message
            : String(conversionError);
        return {
          success: false,
          error: t(CWS_I18N_KEYS.error.conversionFailed, {
            error: errorMsg,
          }),
        };
      }

      if (!xpiData) {
        return {
          success: false,
          error: t(CWS_I18N_KEYS.error.conversionFailedGeneric),
        };
      }

      // Step 4: Install the XPI. The preparation deadline is handed off to
      // the install lifecycle after AddonManager produces an install object.
      return await this.installXPI(xpiData, metadata, preparation, promptBrowser);
    } catch (error) {
      if (preparation.isExpired) {
        return this.createPreparationTimeoutResult();
      }
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: t(CWS_I18N_KEYS.error.installError, { error: errorMessage }),
      };
    } finally {
      preparation.complete();
    }
  }

  /**
   * Check if the extension is already installed
   * @param extensionId - Chrome extension ID
   * @returns Addon info if installed, null otherwise
   */
  private async checkExistingAddon(
    extensionId: string,
  ): Promise<{ name: string } | null> {
    const addonManager = this.getAddonManager();
    if (!addonManager) {
      return null;
    }

    // Check for Firefox-style ID (generated from Chrome extension ID)
    const firefoxId = generateFirefoxId(extensionId);

    try {
      const addon = await addonManager.getAddonByID(firefoxId);
      if (addon) {
        return { name: addon.name };
      }
    } catch {
      // Addon not found, which is expected
    }

    return null;
  }

  private async downloadCRX(
    extensionId: string,
    signal?: AbortSignal,
  ): Promise<ArrayBuffer | null> {
    const urls = [
      CRX_DOWNLOAD_URLS.primary(extensionId),
      CRX_DOWNLOAD_URLS.fallback(extensionId),
    ];

    for (const url of urls) {
      if (signal?.aborted) {
        return null;
      }
      try {
        const response = await fetch(url, {
          method: "GET",
          headers: {
            // Mimic Chrome's User-Agent for compatibility
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
            Accept: "application/x-chrome-extension",
          },
          redirect: "follow",
          signal,
        });

        if (!response.ok) {
          continue;
        }

        const arrayBuffer = await response.arrayBuffer();

        // Verify it's a CRX file (magic number check)
        if (this.verifyCRXHeader(arrayBuffer)) {
          return arrayBuffer;
        }
      } catch {
        if (signal?.aborted) {
          return null;
        }
        // Download error, try next URL
      }
    }

    return null;
  }

  /**
   * Verify that the data is a valid CRX file
   * @param data - Raw file data
   * @returns true if valid CRX file
   */
  private verifyCRXHeader(data: ArrayBuffer): boolean {
    if (data.byteLength < 16) {
      return false;
    }

    const view = new DataView(data);

    // CRX files start with "Cr24" magic number
    const magic = String.fromCharCode(
      view.getUint8(0),
      view.getUint8(1),
      view.getUint8(2),
      view.getUint8(3),
    );

    if (magic !== CRX_MAGIC) {
      return false;
    }

    // Check CRX version (should be 2 or 3)
    const version = view.getUint32(4, true);
    if (!(CRX_VERSIONS as readonly number[]).includes(version)) {
      return false;
    }

    return true;
  }

  /**
   * Convert CRX to XPI format (async to prevent UI freezing)
   * Uses CRXConverter module if available, falls back to inline conversion
   */
  private async convertCRXtoXPI(
    crxData: ArrayBuffer,
    extensionId: string,
    metadata: ExtensionMetadata,
  ): Promise<ArrayBuffer | null> {
    // Use our CRX converter module if available
    if (lazy.CRXConverter) {
      return await lazy.CRXConverter.convert(crxData, extensionId, metadata);
    }

    // Fallback: inline conversion
    return this.inlineConvertCRXtoXPI(crxData, extensionId, metadata);
  }

  private inlineConvertCRXtoXPI(
    crxData: ArrayBuffer,
    _extensionId: string,
    _metadata: ExtensionMetadata,
  ): ArrayBuffer | null {
    try {
      const view = new DataView(crxData);
      const version = view.getUint32(4, true);

      let zipOffset: number;

      if (version === 2) {
        // CRX2 format
        const publicKeyLength = view.getUint32(8, true);
        const signatureLength = view.getUint32(12, true);
        zipOffset = 16 + publicKeyLength + signatureLength;
      } else if (version === 3) {
        // CRX3 format
        const headerLength = view.getUint32(8, true);
        zipOffset = 12 + headerLength;
      } else {
        throw new Error(`Unsupported CRX version: ${version}`);
      }

      console.log(`[NRChromeWebStore] ZIP data starts at offset ${zipOffset}`);

      // Extract the ZIP portion
      const zipData = crxData.slice(zipOffset);

      // Verify ZIP signature
      const zipView = new DataView(zipData);
      const zipSignature = zipView.getUint32(0, true);
      if (zipSignature !== 0x04034b50) {
        // "PK\x03\x04"
        throw new Error("Invalid ZIP signature in CRX");
      }

      // For now, return the raw ZIP data
      // In production, we would modify the manifest.json inside the ZIP
      // to add Firefox-specific settings

      // TODO: Modify manifest.json to add browser_specific_settings.gecko.id
      // This requires ZIP manipulation which is complex without a library
      // For now, we'll return the ZIP as-is and rely on Firefox's compatibility

      return zipData;
    } catch {
      return null;
    }
  }

  private async installXPI(
    xpiData: ArrayBuffer,
    metadata: ExtensionMetadata,
    preparation: BoundedInstallPreparation | undefined,
    promptBrowser: InstallPromptBrowser,
  ): Promise<InstallResult> {
    const addonManager = this.getAddonManager();
    if (!addonManager) {
      return {
        success: false,
        error: t(CWS_I18N_KEYS.error.addonManagerUnavailable),
      };
    }

    let tempFile: nsIFile | null = null;

    try {
      if (!this.getInstallPromptWindow(promptBrowser)) {
        return this.createNoBrowserWindowResult();
      }

      tempFile = await this.createTempXPIFileAsync(
        xpiData,
        metadata.id,
        preparation,
      );

      // Use AddonManager.getInstallForFile for file-based installation.
      // This is the last preparation step. Once it resolves, the separate
      // install lifecycle owns the user-visible installation deadline.
      const install = preparation
        ? await preparation.run(() =>
          addonManager.getInstallForFile(
            tempFile as nsIFile,
            "application/x-xpinstall",
          )
        )
        : await addonManager.getInstallForFile(
          tempFile,
          "application/x-xpinstall",
        );
      preparation?.complete();

      if (!install) {
        await this.removeTempXPIFileWithTimeout(tempFile);
        tempFile = null;
        return {
          success: false,
          error: t(CWS_I18N_KEYS.error.createInstallFailed),
        };
      }

      // Mark this install as coming from Chrome Web Store
      // This allows the UI to customize the installation dialog
      chromeWebStoreInstalls.add(install);

      const win = this.getInstallPromptWindow(promptBrowser);
      if (!win) {
        await this.removeTempXPIFileWithTimeout(tempFile);
        tempFile = null;
        return this.createNoBrowserWindowResult();
      }
      const packageName = typeof install.addon?.name === "string" &&
          install.addon.name.trim().length > 0
        ? install.addon.name
        : "";
      const packageAddonId = typeof install.addon?.id === "string" &&
          install.addon.id.trim().length > 0
        ? install.addon.id
        : undefined;
      const installInfo = {
        name: packageName,
        id: metadata.id,
        ...(packageAddonId ? { addonId: packageAddonId } : {}),
        attemptId: Services.uuid.generateUUID().toString().replace(/[{}]/g, ""),
      };
      let installInfoAnnounced = false;
      let installInfoRetired = false;
      const retireInstallInfo = (): void => {
        if (installInfoRetired) return;
        installInfoRetired = true;
        if (
          win.__chromeWebStoreInstallInfo?.attemptId === installInfo.attemptId
        ) {
          delete win.__chromeWebStoreInstallInfo;
        }
        if (installInfoAnnounced) {
          Services.obs.notifyObservers(
            { wrappedJSObject: { ...installInfo } },
            CWS_INSTALL_FINISHED_TOPIC,
          );
        }
      };

      // Set up install listeners with timeout
      const INSTALL_TIMEOUT_MS = 60000; // 60 seconds timeout
      const INSTALL_CANCEL_TIMEOUT_MS = 5000;
      const installTempFile = tempFile;

      const timerScheduler = this.createTimerScheduler();

      let listener: AddonInstallListener | null = null;
      const lifecycle = new InstallAttemptLifecycle<InstallResult>({
        timeoutMs: INSTALL_TIMEOUT_MS,
        cancelTimeoutMs: INSTALL_CANCEL_TIMEOUT_MS,
        cleanupTimeoutMs: TEMP_FILE_CLEANUP_TIMEOUT_MS,
        timeoutResult: {
          success: false,
          error: t(CWS_I18N_KEYS.error.timeout),
        },
        scheduler: timerScheduler,
        cancel: () => {
          retireInstallInfo();
          const cancellableInstall = install as AddonInstall & {
            cancel?: () => Promise<void> | void;
          };
          return cancellableInstall.cancel?.();
        },
        detach: () => {
          if (listener) {
            install.removeListener(listener);
          }
        },
        cleanup: () => {
          retireInstallInfo();
          return this.removeTempXPIFile(installTempFile);
        },
      });

      listener = {
        onInstallStarted: () => {
          // Installation started
        },
        onInstallEnded: (_install, addon) => {
          lifecycle.finish({
            success: true,
            addonId: addon.id,
          }, false);
        },

        onInstallFailed: (installObj) => {
          lifecycle.finish({
            success: false,
            error: this.getInstallErrorMessage(installObj.error ?? -7),
          }, false);
        },

        onInstallCancelled: () => {
          lifecycle.finish({
            success: false,
            error: t(CWS_I18N_KEYS.error.cancelledByUser),
          }, false);
        },

        onDownloadFailed: (installObj) => {
          lifecycle.finish({
            success: false,
            error: this.getInstallErrorMessage(installObj.error ?? -7),
          }, false);
        },

        onDownloadCancelled: () => {
          lifecycle.finish({
            success: false,
            error: t(CWS_I18N_KEYS.error.downloadCancelled),
          }, false);
        },
      };

      try {
        install.addListener(listener);

        // Set a flag on the window to indicate this is a Chrome Web Store install
        // This allows the UI customization script to detect and modify the dialog
        win.__chromeWebStoreInstallInfo = installInfo;

        // Also notify via observer for cross-context communication
        Services.obs.notifyObservers(
          { wrappedJSObject: { ...installInfo } },
          "floorp-chrome-web-store-install-started",
        );
        installInfoAnnounced = true;

        // Use installAddonFromAOM to show the standard addon installation popup
        // This triggers the doorhanger UI that Firefox uses for addon installations
        addonManager.installAddonFromAOM(
          promptBrowser,
          null, // uri - not needed for file-based installs
          install,
        );
      } catch (startError) {
        const errorMessage = startError instanceof Error
          ? startError.message
          : String(startError);
        lifecycle.finish({
          success: false,
          error: t(CWS_I18N_KEYS.error.xpiInstallError, {
            error: errorMessage,
          }),
        }, true);
      }

      return await lifecycle.promise;
    } catch (error) {
      preparation?.complete();
      if (tempFile) {
        if (preparation?.isExpired) {
          this.cleanupExpiredPreparationTempFile(tempFile);
        } else {
          await this.removeTempXPIFileWithTimeout(tempFile);
        }
      }
      if (preparation?.isExpired) {
        return this.createPreparationTimeoutResult();
      }
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: t(CWS_I18N_KEYS.error.xpiInstallError, { error: errorMessage }),
      };
    }
  }

  /**
   * Create a temporary XPI file from the converted extension data (async for better performance)
   * @param xpiData - XPI file data as ArrayBuffer
   * @param extensionId - Chrome extension ID (used for filename)
   * @returns nsIFile pointing to the temporary file
   */
  private async createTempXPIFileAsync(
    xpiData: ArrayBuffer,
    extensionId: string,
    preparation?: BoundedInstallPreparation,
  ): Promise<nsIFile> {
    // Create a temporary file for the XPI
    const tempDir = Services.dirsvc.get("TmpD", Ci.nsIFile);
    const tempFile = tempDir.clone();
    const attemptId = Services.uuid.generateUUID().toString().replace(
      /[{}]/g,
      "",
    );
    tempFile.append(`floorp-cws-${extensionId}-${attemptId}.xpi`);

    const writeOperation: { promise?: Promise<unknown> } = {};
    try {
      // Use IOUtils for fast async write
      const uint8Array = new Uint8Array(xpiData);
      const startWrite = (): Promise<unknown> => {
        const promise = IOUtils.write(tempFile.path, uint8Array);
        writeOperation.promise = promise;
        return promise;
      };
      if (preparation) {
        await preparation.run(startWrite);
      } else {
        await startWrite();
      }
    } catch (error) {
      if (preparation?.isExpired) {
        // IOUtils write cannot always be cancelled. If it resumes after this
        // attempt was abandoned, remove only this attempt's unique file.
        this.cleanupExpiredPreparationTempFile(
          tempFile,
          writeOperation.promise,
        );
      } else {
        await this.removeTempXPIFileWithTimeout(tempFile);
      }
      throw error;
    }

    return tempFile;
  }

  private cleanupExpiredPreparationTempFile(
    file: nsIFile,
    writePromise?: Promise<unknown>,
  ): void {
    const cleanup = () => this.removeTempXPIFile(file);
    const cleanupPromise = writePromise
      ? writePromise.then(cleanup, cleanup)
      : cleanup();
    void cleanupPromise.catch(() => {});
  }

  private async removeTempXPIFileWithTimeout(file: nsIFile): Promise<void> {
    await runBestEffortCleanupWithTimeout(
      () => this.removeTempXPIFile(file),
      TEMP_FILE_CLEANUP_TIMEOUT_MS,
      this.createTimerScheduler(),
    );
  }

  private async removeTempXPIFile(file: nsIFile): Promise<void> {
    try {
      await IOUtils.remove(file.path, { ignoreAbsent: true });
    } catch {
      // Temporary file cleanup is best-effort.
    }
  }

  /**
   * Convert AddonManager error codes to user-friendly messages
   * @param errorCode - AddonManager error code
   * @returns Localized error message
   */
  private getInstallErrorMessage(errorCode: number): string {
    const key = INSTALL_ERROR_MESSAGE_KEYS[errorCode];
    if (key) {
      return t(key);
    }
    return t(CWS_I18N_KEYS.error.errorWithCode, { code: String(errorCode) });
  }
}
