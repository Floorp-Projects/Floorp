/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * NRChromeWebStoreChild - Content process actor for Chrome Web Store integration
 *
 * This actor runs in the content process and provides functionality to:
 * - Inject "Add to Floorp" button on Chrome Web Store extension pages
 * - Extract extension metadata from the page
 * - Communicate with the parent process to initiate installation
 *
 * @module NRChromeWebStoreChild
 */

import type {
  ExtensionMetadata,
  InstallResult,
  MutableExtensionMetadata,
} from "../modules/chrome-web-store/types.ts";
import {
  CWS_I18N_KEYS,
  extractExtensionId,
  isChromeWebStoreUrl,
} from "../modules/chrome-web-store/Constants.sys.mts";
import {
  captureExtensionHeaderSnapshot,
  type ExtensionHeaderSnapshot,
  hasExtensionHeaderChanged,
  placeFloorpControlInExtensionHeader,
  removeFloorpControls,
} from "../modules/chrome-web-store/DOMUtils.sys.mts";

const { setTimeout, clearTimeout } = ChromeUtils.importESModule(
  "resource://gre/modules/Timer.sys.mjs",
);

// =============================================================================
// Constants
// =============================================================================

/** Main loop interval in milliseconds (following Fire-CWS approach) */
const MAIN_LOOP_INTERVAL = 100;

/** Button state reset delay in milliseconds */
const BUTTON_RESET_DELAY = 3000;

/** Error notice auto-hide delay in milliseconds */
const ERROR_NOTICE_TIMEOUT = 10000;

/** Button states */
type ButtonState = "default" | "installing" | "success" | "error" | "installed";

type PageVisitToken = {
  readonly revision: number;
  readonly installAttemptRevision: number;
  readonly url: string | null;
  readonly extensionId: string;
};

/**
 * Cache for translations to avoid repeated lookups
 * Content scripts can't directly access chrome-only I18nUtils,
 * so we request translations from the parent process
 */
let translationCache: Record<string, string> = {};
let translationCacheInitialized = false;

/**
 * Default translations (English) used when i18n is not yet initialized
 */
const DEFAULT_TRANSLATIONS: Record<string, string> = {
  [CWS_I18N_KEYS.button.addToFloorp]: "Add to Floorp",
  [CWS_I18N_KEYS.button.installing]: "Installing...",
  [CWS_I18N_KEYS.button.success]: "Added!",
  [CWS_I18N_KEYS.button.error]: "Error occurred",
  [CWS_I18N_KEYS.button.installed]: "Installed",
  [CWS_I18N_KEYS.button.close]: "Close",
  [CWS_I18N_KEYS.error.title]: "Installation Error",
  [CWS_I18N_KEYS.error.compatibilityNote]:
    "This extension may not be compatible with Firefox/Floorp.",
  [CWS_I18N_KEYS.error.installFailed]: "Installation failed",
};

// =============================================================================
// DOM Structure-based Selectors (Language-independent)
// =============================================================================
// Chrome Web Store uses a consistent DOM structure:
// - main > div > section (first section contains the extension header)
// - The header section contains: h1 (extension name) and img (logo)
// - Other sections contain: 概要/Overview, 詳細/Details, プライバシー/Privacy, etc.
//
// This approach uses structural selectors instead of text-based patterns,
// making it work across all languages and UI changes.

/**
 * Selector for extension logo image (fallback for extractExtensionMetadata)
 */
const EXTENSION_LOGO_SELECTOR = "main section:has(h1) img";

// =============================================================================
// SVG Path Constants
// =============================================================================

/** SVG path data for the plus icon (default state) */
const SVG_PATH_PLUS =
  "M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm5 11h-4v4h-2v-4H7v-2h4V7h2v4h4v2z";

/** SVG path data for the checkmark icon (success/installed state) */
const SVG_PATH_CHECK = "M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z";

/** SVG path data for the error icon */
const SVG_PATH_ERROR =
  "M12 2C6.47 2 2 6.47 2 12s4.47 10 10 10 10-4.47 10-10S17.53 2 12 2zm5 13.59L15.59 17 12 13.41 8.41 17 7 15.59 10.59 12 7 8.41 8.41 7 12 10.59 15.59 7 17 8.41 13.41 12 17 15.59z";

/** SVG path data for the info/warning icon */
const SVG_PATH_INFO =
  "M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z";

/** SVG path data for the close/X icon */
const SVG_PATH_CLOSE =
  "M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z";

// =============================================================================
// Main Class
// =============================================================================

export class NRChromeWebStoreChild extends JSWindowActorChild {
  private buttonInjected = false;
  private styleInjected = false;
  private currentExtensionId: string | null = null;
  private installInProgress = false;
  private buttonState: ButtonState = "default";
  private lastUrl: string | null = null;
  private mainLoopInterval: number | null = null;
  private experimentEnabled: boolean | null = null;
  private isInstalled = false;
  private destroyed = false;
  private pageVisitRevision = 0;
  private installAttemptRevision = 0;
  private lastHeaderSnapshot: ExtensionHeaderSnapshot | null = null;
  private lastHeaderSnapshotExtensionId: string | null = null;

  /**
   * Get a translation for a key, using cache or default values
   * @param key - Translation key
   * @param vars - Optional variables for interpolation
   * @returns Translated string
   */
  private t(key: string, vars?: Record<string, string | number>): string {
    // Check cache first, then fall back to defaults
    let result = translationCache[key] || DEFAULT_TRANSLATIONS[key] || key;

    if (vars) {
      for (const [k, v] of Object.entries(vars)) {
        result = result.replace(new RegExp(`\\{\\{${k}\\}\\}`, "g"), String(v));
      }
    }
    return result;
  }

  /**
   * Create an SVG element with the given path
   * This avoids using innerHTML which violates CSP on Chrome Web Store
   */
  private createSvgElement(
    viewBox: string,
    pathData: string,
    className?: string,
  ): SVGSVGElement {
    const doc = this.document!;
    const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", viewBox);
    svg.setAttribute("fill", "currentColor");
    if (className) {
      svg.setAttribute("class", className);
    }

    const path = doc.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", pathData);
    svg.appendChild(path);

    return svg;
  }

  /**
   * Create a button content element with icon and text
   * This avoids using innerHTML which violates CSP on Chrome Web Store
   */
  private createButtonContent(
    iconPathData: string,
    text: string,
  ): DocumentFragment {
    const doc = this.document!;
    const fragment = doc.createDocumentFragment();

    // Create SVG icon
    const svg = this.createSvgElement(
      "0 0 24 24",
      iconPathData,
      "floorp-add-button__icon",
    );
    fragment.appendChild(svg);

    // Create text span
    const span = doc.createElement("span");
    span.textContent = text;
    fragment.appendChild(span);

    return fragment;
  }

  /**
   * Create a spinner element for loading state
   */
  private createSpinner(): HTMLElement {
    const doc = this.document!;
    const spinner = doc.createElement("div");
    spinner.className = "floorp-add-button__spinner";
    return spinner;
  }

  /**
   * Initialize translation cache by requesting from parent process
   * Retries if translations are not available yet (i18n not initialized)
   */
  private async initTranslations(retryCount = 0): Promise<void> {
    if (translationCacheInitialized) return;

    const MAX_RETRIES = 5;
    const RETRY_DELAY = 200;

    try {
      // Request all CWS translations from parent
      const translations = (await this.sendQuery("CWS:GetTranslations", {
        keys: [
          CWS_I18N_KEYS.button.addToFloorp,
          CWS_I18N_KEYS.button.installing,
          CWS_I18N_KEYS.button.success,
          CWS_I18N_KEYS.button.error,
          CWS_I18N_KEYS.button.installed,
          CWS_I18N_KEYS.button.close,
          CWS_I18N_KEYS.error.title,
          CWS_I18N_KEYS.error.compatibilityNote,
          CWS_I18N_KEYS.error.installFailed,
        ],
      })) as Record<string, string> | null;

      if (translations) {
        // Check if translations are actually loaded (not just keys returned)
        const firstKey = CWS_I18N_KEYS.button.addToFloorp;
        if (translations[firstKey] && translations[firstKey] !== firstKey) {
          translationCache = { ...translationCache, ...translations };
          translationCacheInitialized = true;
        } else if (retryCount < MAX_RETRIES) {
          // i18n not initialized yet, retry after delay
          await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY));
          return this.initTranslations(retryCount + 1);
        }
      }
    } catch {
      // Translation request failed, retry if possible
      if (retryCount < MAX_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY));
        return this.initTranslations(retryCount + 1);
      }
      // Failed to load translations, use defaults
    }
  }

  /**
   * Check if the Chrome Web Store experiment is enabled
   * Results are cached for the lifetime of this actor
   */
  private async checkExperimentEnabled(): Promise<boolean> {
    if (this.experimentEnabled !== null) {
      return this.experimentEnabled;
    }

    try {
      const enabled = (await this.sendQuery(
        "CWS:CheckExperiment",
        {},
      )) as boolean;
      this.experimentEnabled = enabled;
      return enabled;
    } catch {
      this.experimentEnabled = false;
      return false;
    }
  }

  private capturePageVisitToken(extensionId: string): PageVisitToken {
    return {
      revision: this.pageVisitRevision,
      installAttemptRevision: this.installAttemptRevision,
      url: this.document?.location?.href ?? null,
      extensionId,
    };
  }

  private isCurrentPageVisit(token: PageVisitToken): boolean {
    return !this.destroyed &&
      token.revision === this.pageVisitRevision &&
      token.installAttemptRevision === this.installAttemptRevision &&
      token.url === (this.document?.location?.href ?? null) &&
      token.extensionId === this.currentExtensionId;
  }

  private captureVisibleHeaderSnapshot(): ExtensionHeaderSnapshot | null {
    const doc = this.document;
    if (!doc) return null;

    return captureExtensionHeaderSnapshot(
      doc,
      (element) => this.isElementVisible(element),
    );
  }

  private hasStaleHeaderForUrl(url: string): boolean {
    const doc = this.document;
    if (
      !doc || !this.lastHeaderSnapshot || !this.lastHeaderSnapshotExtensionId ||
      this.lastHeaderSnapshotExtensionId === extractExtensionId(url)
    ) {
      return false;
    }

    return !hasExtensionHeaderChanged(
      doc,
      this.lastHeaderSnapshot,
      (element) => this.isElementVisible(element),
    );
  }

  private isCurrentExtensionPageReady(extensionId: string): boolean {
    const doc = this.document;
    const url = doc?.location?.href;
    if (!doc || !url || extractExtensionId(url) !== extensionId) {
      return false;
    }

    if (!this.captureVisibleHeaderSnapshot()) {
      return false;
    }

    return !this.hasStaleHeaderForUrl(url);
  }

  /**
   * Check if the extension is already installed
   * @param extensionId - Chrome extension ID
   */
  private async checkInstallationStatus(extensionId: string): Promise<void> {
    if (this.destroyed) return;

    const pageVisit = this.capturePageVisitToken(extensionId);
    try {
      const result = (await this.sendQuery("CWS:CheckAddonInstalled", {
        extensionId,
      })) as { installed: boolean };
      if (!this.isCurrentPageVisit(pageVisit)) {
        return;
      }
      this.isInstalled = result.installed;

      // Update button if it's already injected
      if (this.buttonInjected && this.isInstalled) {
        this.updateButtonState(this.getFloorpButton(), "installed");
      }
    } catch {
      if (!this.isCurrentPageVisit(pageVisit)) {
        return;
      }
      this.isInstalled = false;
    }
  }

  /**
   * Called when the actor is created
   */
  actorCreated(): void {
    // Initialize translations asynchronously
    this.initTranslations().catch(() => {});
  }

  /**
   * Handle DOM events
   */
  handleEvent(event: Event): void {
    switch (event.type) {
      case "DOMContentLoaded":
        this.onDOMContentLoaded();
        break;
      case "popstate":
        this.onUrlChange();
        break;
    }
  }

  /**
   * Handle DOMContentLoaded event
   */
  private onDOMContentLoaded(): void {
    const url = this.document?.location?.href;
    this.lastUrl = url ?? null;

    if (!url || !isChromeWebStoreUrl(url)) {
      return;
    }

    // Check if experiment is enabled before proceeding
    this.checkExperimentEnabled().then((enabled) => {
      if (!enabled) {
        return;
      }

      if (this.destroyed) {
        return;
      }

      // Inject styles
      this.injectStyles();

      // Start main loop for button injection and page modifications
      // Following Fire-CWS approach: simple interval-based checking
      this.startMainLoop();
    });
  }

  /**
   * Handle URL changes for SPA navigation
   */
  private onUrlChange(): void {
    const url = this.document?.location?.href;

    if (url === this.lastUrl) {
      return;
    }

    this.lastUrl = url ?? null;
    this.pageVisitRevision += 1;

    // Reset state for new page
    this.buttonInjected = false;
    this.currentExtensionId = null;
    this.installInProgress = false;
    this.buttonState = "default";
    this.isInstalled = false;

    // Remove existing button when navigating away
    this.removeExistingButton();
  }

  /**
   * Start the main loop for monitoring and modifying the page
   * Following Fire-CWS's simple interval-based approach
   */
  private startMainLoop(): void {
    if (this.destroyed) return;

    if (this.mainLoopInterval) {
      clearTimeout(this.mainLoopInterval);
    }

    const mainLoop = () => {
      // Check for URL changes (SPA navigation)
      const currentUrl = this.document?.location?.href;
      if (currentUrl && currentUrl !== this.lastUrl) {
        this.onUrlChange();
      }

      // Inject button on extension pages
      if (currentUrl && this.isChromeWebStoreExtensionPage(currentUrl)) {
        this.attemptButtonInjection();
      }

      // Continue the loop
      this.mainLoopInterval = setTimeout(
        mainLoop,
        MAIN_LOOP_INTERVAL,
      ) as unknown as number;
    };

    // Start the loop
    this.mainLoopInterval = setTimeout(
      mainLoop,
      MAIN_LOOP_INTERVAL,
    ) as unknown as number;
  }

  /**
   * Remove the existing Floorp button
   */
  private removeExistingButton(): void {
    const doc = this.document;
    if (!doc) return;

    removeFloorpControls(doc);

    const existingError = doc.getElementById("floorp-cws-error");
    if (existingError) {
      existingError.remove();
    }
  }

  /**
   * Check if URL is a Chrome Web Store extension detail page
   * @param url - URL to check
   */
  private isChromeWebStoreExtensionPage(url: string): boolean {
    return extractExtensionId(url) !== null;
  }

  /**
   * Inject CSS styles for the Floorp button
   */
  private injectStyles(): void {
    if (this.styleInjected) return;

    const doc = this.document;
    if (!doc) return;

    const style = doc.createElement("style");
    style.id = "floorp-cws-styles";
    style.textContent = `
      .floorp-add-button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        padding: 0 24px;
        height: 36px;
        margin: 8px;
        background: #0b57d0;
        color: white;
        border: none;
        border-radius: 20px;
        font-size: 14px;
        font-weight: 500;
        cursor: pointer;
        transition: all 0.2s ease;
        box-shadow: none;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      }

      .floorp-add-button:hover {
        background: #0842a0;
        box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
      }

      .floorp-add-button:active {
        background: #063281;
      }

      .floorp-add-button:disabled {
        background: #9ca3af;
        cursor: not-allowed;
        transform: none;
        box-shadow: none;
      }

      .floorp-add-button--installing {
        background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%);
        box-shadow: 0 4px 15px rgba(245, 158, 11, 0.4);
      }

      .floorp-add-button--success {
        background: linear-gradient(135deg, #10b981 0%, #059669 100%);
        box-shadow: 0 4px 15px rgba(16, 185, 129, 0.4);
      }

      .floorp-add-button--error {
        background: linear-gradient(135deg, #ef4444 0%, #dc2626 100%);
        box-shadow: 0 4px 15px rgba(239, 68, 68, 0.4);
      }

      .floorp-add-button--installed {
        background: #4b5563;
        cursor: default;
        box-shadow: none;
      }

      .floorp-add-button--installed:hover {
        background: #4b5563;
      }

      .floorp-add-button__icon {
        width: 20px;
        height: 20px;
      }

      .floorp-add-button__spinner {
        width: 16px;
        height: 16px;
        border: 2px solid rgba(255, 255, 255, 0.3);
        border-top-color: white;
        border-radius: 50%;
        animation: floorp-spin 0.8s linear infinite;
      }

      @keyframes floorp-spin {
        to { transform: rotate(360deg); }
      }

      .floorp-cws-notice {
        position: fixed;
        top: 20px;
        right: 20px;
        z-index: 9999;
        display: flex;
        align-items: flex-start;
        gap: 12px;
        margin: 0;
        padding: 16px;
        background: #fef3c7;
        border: 1px solid #fcd34d;
        border-radius: 12px;
        font-size: 13px;
        line-height: 1.5;
        color: #92400e;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
        max-width: 400px;
        animation: floorp-slide-in 0.3s ease-out;
      }

      @keyframes floorp-slide-in {
        from { transform: translateX(100%); opacity: 0; }
        to { transform: translateX(0); opacity: 1; }
      }

      .floorp-cws-notice--error {
        background: #fee2e2;
        border-color: #fca5a5;
        color: #991b1b;
      }

      .floorp-cws-notice__icon {
        flex-shrink: 0;
        width: 20px;
        height: 20px;
      }

      /* Hide Chrome promotional elements */
      [aria-labelledby="promo-header"] {
        display: none !important;
      }

      /* Hide Chrome download prompt container (main > div > section > div.gSrP5d) */
      main > div > section > div.gSrP5d {
        display: none !important;
      }
    `;

    (doc.head ?? doc.documentElement)?.appendChild(style);
    this.styleInjected = true;
  }

  /**
   * Attempt to inject or reconcile the Floorp button in the extension header.
   * The helper is intentionally executed on every pass so a store redraw can
   * recreate a removed control while stale duplicates are cleaned up.
   *
   * @returns true if the control is present in the header, false otherwise
   */
  private attemptButtonInjection(): boolean {
    const doc = this.document;
    if (!doc) return false;

    const url = doc.location?.href;
    const extensionId = url ? extractExtensionId(url) : null;
    if (!extensionId) {
      this.buttonInjected = false;
      return false;
    }

    const headerSnapshot = this.captureVisibleHeaderSnapshot();
    if (!headerSnapshot || this.hasStaleHeaderForUrl(url)) {
      removeFloorpControls(doc);
      this.buttonInjected = false;
      return false;
    }

    // Header discovery, delayed rendering and redraw reconciliation share the
    // same production helper. Null means there is no valid header target.
    const placement = placeFloorpControlInExtensionHeader(
      doc,
      extensionId,
      (element) => this.isElementVisible(element),
      () => this.createFloorpButton(),
    );

    if (!placement) {
      this.buttonInjected = false;
      return false;
    }

    this.lastHeaderSnapshot = headerSnapshot;
    this.lastHeaderSnapshotExtensionId = extensionId;

    // Check installation status if needed
    if (this.currentExtensionId !== extensionId) {
      this.currentExtensionId = extensionId;
      this.checkInstallationStatus(extensionId).catch(() => {});
    }

    this.buttonInjected = true;
    return true;
  }

  /**
   * Check if an element is visible
   */
  private isElementVisible(element: Element): boolean {
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return false;

    const style = this.contentWindow?.getComputedStyle(element);
    if (!style) return true;

    return (
      style.getPropertyValue("display") !== "none" &&
      style.getPropertyValue("visibility") !== "hidden" &&
      style.getPropertyValue("opacity") !== "0"
    );
  }

  /**
   * Create the Floorp add extension button
   */
  private createFloorpButton(): HTMLButtonElement {
    const doc = this.document!;
    const button = doc.createElement("button");
    button.id = "floorp-add-extension-btn";
    button.className = "floorp-add-button";

    const initialState = this.buttonState === "default" && this.isInstalled
      ? "installed"
      : this.buttonState;
    this.updateButtonState(button, initialState);

    button.addEventListener("click", () => this.handleInstallClick());
    return button;
  }

  /**
   * Get the currently connected Floorp button, if one is present
   */
  private getFloorpButton(): HTMLButtonElement | null {
    const button = this.document?.getElementById("floorp-add-extension-btn") ??
      null;
    return button as HTMLButtonElement | null;
  }

  private scheduleButtonReset(reset: () => void): void {
    if (this.destroyed) return;

    setTimeout(() => {
      if (!this.destroyed) {
        reset();
      }
    }, BUTTON_RESET_DELAY);
  }

  /**
   * Handle click on the "Add to Floorp" button
   */
  private async handleInstallClick(): Promise<void> {
    const extensionId = this.currentExtensionId;
    if (
      this.destroyed || this.installInProgress || !extensionId ||
      !this.isCurrentExtensionPageReady(extensionId)
    ) return;

    this.installAttemptRevision += 1;
    const pageVisit = this.capturePageVisitToken(extensionId);
    this.installInProgress = true;
    const button = this.getFloorpButton();

    try {
      // Update button state to installing
      this.updateButtonState(button, "installing");

      // Extract extension metadata
      const metadata = this.extractExtensionMetadata();

      // Send install request to parent
      const result = (await this.sendQuery("CWS:InstallExtension", {
        extensionId,
        metadata,
      })) as InstallResult;

      if (!this.isCurrentPageVisit(pageVisit)) {
        return;
      }

      if (result.success) {
        this.updateButtonState(this.getFloorpButton(), "success");
        this.isInstalled = true;
      } else if (result.alreadyInstalled) {
        this.isInstalled = true;
        this.updateButtonState(this.getFloorpButton(), "installed");
      } else {
        this.updateButtonState(this.getFloorpButton(), "error");
        this.showError(
          result.error || this.t(CWS_I18N_KEYS.error.installFailed),
        );
      }
    } catch (error) {
      if (!this.isCurrentPageVisit(pageVisit)) {
        return;
      }
      this.updateButtonState(this.getFloorpButton(), "error");
      const errorMessage = error instanceof Error
        ? error.message
        : String(error);
      this.showError(errorMessage);
    } finally {
      // Reset button state after delay
      this.scheduleButtonReset(() => {
        if (!this.isCurrentPageVisit(pageVisit)) {
          return;
        }
        if (this.isInstalled) {
          this.updateButtonState(this.getFloorpButton(), "installed");
        } else {
          this.updateButtonState(this.getFloorpButton(), "default");
        }
        this.installInProgress = false;
      });
    }
  }

  /**
   * Update the button visual state
   */
  private updateButtonState(button: Element | null, state: ButtonState): void {
    this.buttonState = state;
    if (!button) return;

    // Remove all state classes
    button.classList.remove(
      "floorp-add-button--installing",
      "floorp-add-button--success",
      "floorp-add-button--error",
      "floorp-add-button--installed",
    );

    // Clear existing content first
    while (button.firstChild) {
      button.removeChild(button.firstChild);
    }

    switch (state) {
      case "installing": {
        const installingText = this.t(CWS_I18N_KEYS.button.installing);
        button.classList.add("floorp-add-button--installing");
        const spinner = this.createSpinner();
        button.appendChild(spinner);
        const span = this.document!.createElement("span");
        span.textContent = installingText;
        button.appendChild(span);
        (button as HTMLButtonElement).disabled = true;
        break;
      }

      case "success": {
        const successText = this.t(CWS_I18N_KEYS.button.success);
        button.classList.add("floorp-add-button--success");
        button.appendChild(
          this.createButtonContent(SVG_PATH_CHECK, successText),
        );
        (button as HTMLButtonElement).disabled = true;
        break;
      }

      case "installed": {
        const installedText = this.t(CWS_I18N_KEYS.button.installed);
        button.classList.add("floorp-add-button--installed");
        button.appendChild(
          this.createButtonContent(SVG_PATH_CHECK, installedText),
        );
        (button as HTMLButtonElement).disabled = true;
        break;
      }

      case "error": {
        const errorText = this.t(CWS_I18N_KEYS.button.error);
        button.classList.add("floorp-add-button--error");
        button.appendChild(this.createButtonContent(SVG_PATH_ERROR, errorText));
        (button as HTMLButtonElement).disabled = true;
        break;
      }

      default: {
        const defaultText = this.t(CWS_I18N_KEYS.button.addToFloorp);
        button.appendChild(
          this.createButtonContent(SVG_PATH_PLUS, defaultText),
        );
        (button as HTMLButtonElement).disabled = false;
      }
    }
  }

  /**
   * Extract extension metadata from the current page using DOM structure.
   *
   * Chrome Web Store page structure:
   * - main h1: Extension name
   * - main section:has(h1) img: Extension icon
   * - Section with h2 "概要"/"Overview": Description paragraphs
   * - Section with h2 "詳細"/"Details": Version, author, size, etc. in list items
   *
   * NOTE: For SPA navigation, we need to find the VISIBLE h1 element.
   */
  private extractExtensionMetadata(): ExtensionMetadata {
    const doc = this.document;
    const metadata: MutableExtensionMetadata = {
      id: this.currentExtensionId || "",
      name: "",
    };

    if (!doc) return metadata;

    const main = doc.querySelector("main");
    if (!main) return metadata;

    // Extract extension name from VISIBLE h1
    // Chrome Web Store SPA keeps old page elements, so use the structural extension header
    const headerSnapshot = this.captureVisibleHeaderSnapshot();
    if (headerSnapshot?.headingText) {
      metadata.name = headerSnapshot.headingText;
    }

    // Extract icon URL from img in the same structural header as the visible h1.
    if (headerSnapshot) {
      const logoImg = headerSnapshot.header.querySelector(
        "img",
      ) as HTMLImageElement | null;
      if (logoImg?.src) {
        metadata.iconUrl = logoImg.src;
      }
    }

    // Fallback: try the old selector
    if (!metadata.iconUrl) {
      const logoImg = doc.querySelector(
        EXTENSION_LOGO_SELECTOR,
      ) as HTMLImageElement | null;
      if (logoImg?.src) {
        metadata.iconUrl = logoImg.src;
      }
    }

    // Find sections by their h2 headings (only visible sections)
    const sections = main.querySelectorAll("section");

    for (const section of sections) {
      if (!this.isElementVisible(section)) continue;

      const h2 = section.querySelector("h2");
      const h2Text = h2?.textContent?.toLowerCase() || "";

      // Extract description from Overview/概要 section
      if (
        h2Text.includes("概要") ||
        h2Text.includes("overview") ||
        h2Text.includes("summary")
      ) {
        const paragraph = section.querySelector("p");
        if (paragraph?.textContent) {
          metadata.description = paragraph.textContent.trim().slice(0, 500);
        }
      }

      // Extract version and author from Details/詳細 section
      if (
        h2Text.includes("詳細") ||
        h2Text.includes("detail") ||
        h2Text.includes("information")
      ) {
        const listItems = section.querySelectorAll("li");
        for (const li of listItems) {
          const text = li.textContent || "";
          const textLower = text.toLowerCase();

          // Version: list item containing version-related keywords
          if (
            textLower.includes("バージョン") ||
            textLower.includes("version")
          ) {
            // The version value is in the last child element
            const valueEl = li.querySelector("div:last-child, span:last-child");
            if (valueEl?.textContent) {
              const versionMatch = valueEl.textContent.match(/[\d.]+/);
              if (versionMatch) {
                metadata.version = versionMatch[0];
              }
            }
          }

          // Author: list item containing publisher/author keywords
          if (
            textLower.includes("提供元") ||
            textLower.includes("offered") ||
            textLower.includes("publisher") ||
            textLower.includes("author")
          ) {
            const valueEl = li.querySelector("div:last-child, span:last-child");
            if (valueEl?.textContent) {
              metadata.author = valueEl.textContent.trim();
            }
          }
        }
      }
    }

    return metadata;
  }

  /**
   * Show an error notice to the user
   */
  private showError(message: string): void {
    const doc = this.document;
    if (!doc) return;

    // Remove existing error notice
    const existing = doc.getElementById("floorp-cws-error");
    if (existing) {
      existing.remove();
    }

    const errorTitle = this.t(CWS_I18N_KEYS.error.title);
    const compatibilityNote = this.t(CWS_I18N_KEYS.error.compatibilityNote);

    const notice = doc.createElement("div");
    notice.id = "floorp-cws-error";
    notice.className = "floorp-cws-notice floorp-cws-notice--error";

    // Create error icon
    const errorIcon = this.createSvgElement(
      "0 0 24 24",
      SVG_PATH_INFO,
      "floorp-cws-notice__icon",
    );
    notice.appendChild(errorIcon);

    // Create message container
    const messageDiv = doc.createElement("div");
    messageDiv.style.cssText = "flex: 1";

    const titleStrong = doc.createElement("strong");
    titleStrong.textContent = errorTitle;
    messageDiv.appendChild(titleStrong);

    messageDiv.appendChild(doc.createElement("br"));
    messageDiv.appendChild(doc.createTextNode(message));
    messageDiv.appendChild(doc.createElement("br"));
    messageDiv.appendChild(doc.createElement("br"));

    const small = doc.createElement("small");
    small.textContent = compatibilityNote;
    messageDiv.appendChild(small);

    notice.appendChild(messageDiv);

    // Add close button
    const closeBtn = doc.createElement("button");
    closeBtn.style.cssText =
      "background:none;border:none;cursor:pointer;padding:0;color:inherit;opacity:0.7;margin-left:8px";
    const closeLabel = this.t(CWS_I18N_KEYS.button.close);
    closeBtn.setAttribute("aria-label", closeLabel);
    closeBtn.setAttribute("title", closeLabel);
    const closeIcon = this.createSvgElement("0 0 24 24", SVG_PATH_CLOSE);
    closeIcon.setAttribute("width", "16");
    closeIcon.setAttribute("height", "16");
    closeBtn.appendChild(closeIcon);
    closeBtn.addEventListener("click", () => notice.remove());
    notice.appendChild(closeBtn);

    // Append to body for fixed positioning
    if (doc.body) {
      doc.body.appendChild(notice);
    } else {
      doc.documentElement.appendChild(notice);
    }

    // Auto-remove after timeout
    setTimeout(() => {
      if (notice.isConnected) {
        notice.remove();
      }
    }, ERROR_NOTICE_TIMEOUT);
  }

  /**
   * Escape HTML special characters to prevent XSS
   */
  private escapeHtml(text: string): string {
    const div = this.document?.createElement("div");
    if (div) {
      div.textContent = text;
      return String(div.innerHTML);
    }
    return text.replace(/[&<>"']/g, (char) => {
      const escapeMap: Record<string, string> = {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;",
      };
      return escapeMap[char] || char;
    });
  }

  /**
   * Handle messages from parent actor
   */
  receiveMessage(message: { name: string; data?: unknown }): unknown {
    switch (message.name) {
      case "CWS:InstallProgress":
        // Handle installation progress updates
        break;

      case "CWS:GetExtensionId":
        return { extensionId: this.currentExtensionId };
    }
    return null;
  }

  /**
   * Clean up when the actor is destroyed
   */
  didDestroy(): void {
    this.destroyed = true;
    this.pageVisitRevision += 1;

    // Stop the main loop
    if (this.mainLoopInterval) {
      clearTimeout(this.mainLoopInterval);
      this.mainLoopInterval = null;
    }
  }
}
