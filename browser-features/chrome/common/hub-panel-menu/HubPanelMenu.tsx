/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { onCleanup } from "solid-js";
import i18next from "i18next";
import { addI18nObserver } from "#i18n/config-browser-chrome.ts";
import type {
  AppMenuAcknowledgement,
  AppMenuAdapter,
  AppMenuAdapterConnection,
  AppMenuFallbackReason,
  AppMenuOwner,
  AppMenuRemovalReason,
  AppMenuRenderRequest,
} from "../../../modules/modules/feature-host/AppMenuRegistry.sys.mts";
import type { HubPanelMenuBootstrapModule } from "../../../modules/modules/feature-host/HubPanelMenuBootstrap.sys.mts";
import {
  HUB_PANEL_MENU_BUTTON_ID,
  HUB_PANEL_MENU_LOCALIZATION_KEY,
  HUB_PANEL_MENU_TRIGGER_ID,
  openHubTab,
} from "#modules/modules/feature-host/HubPanelMenuCommand.ts";
import type { HubMenuWindow } from "#modules/modules/feature-host/HubPanelMenuCommand.types.ts";
import {
  cancelHubMenuFocusClaim,
  mountOwnedHubPanelMenuView,
  observeHubMenuReadiness,
} from "./HubPanelMenuView.tsx";
import type {
  HubPanelMenuFocusContext,
  OwnedHubPanelMenuView,
} from "./types.ts";

const { registerHubPanelMenuAdapter, usesExperimentalHubPanelMenu } =
  ChromeUtils.importESModule(
    "resource://noraneko/modules/feature-host/HubPanelMenuBootstrap.sys.mjs",
  ) as HubPanelMenuBootstrapModule;

export class HubPanelMenu {
  readonly #window: Window;
  readonly #owned = new Map<string, OwnedHubPanelMenuView>();
  readonly #pendingFailures: { owner: AppMenuOwner; error: Error }[] = [];
  #connection: AppMenuAdapterConnection | null = null;
  #triggerObserver: MutationObserver | null = null;
  #observedTrigger: Element | null = null;
  #discoveryObserver: MutationObserver | null = null;
  readonly #readinessObservers = new Map<string, () => void>();
  #legacyRendered = false;
  #fallbackReason: AppMenuFallbackReason | null = null;
  #disposed = false;

  constructor(targetWindow: Window = window) {
    this.#window = targetWindow;
    onCleanup(() => this.#dispose());
    if (usesExperimentalHubPanelMenu(targetWindow)) {
      const connection = registerHubPanelMenuAdapter(
        targetWindow,
        this.#createAdapter(),
      );
      this.#connection = connection;
      if (connection) {
        this.#watchExperimentalTrigger();
        for (const failure of this.#pendingFailures.splice(0)) {
          connection.reportFailure(failure.owner, failure.error);
        }
      }
    } else {
      this.#watchMenuButton(() => this.#renderLegacy());
    }
  }

  #createAdapter(): AppMenuAdapter {
    return {
      render: (request) => this.#renderExperimental(request),
      setEnabled: (owner, enabled) => {
        this.#owned.get(this.#renderKey(owner))?.setEnabled(enabled);
      },
      remove: (request, reason) =>
        this.#removeOwned(this.#renderKey(request.owner), reason),
      setFallback: (reason) => {
        this.#fallbackReason = reason;
        if (reason) {
          this.#renderLegacy();
          this.#owned.get("legacy")?.node.setAttribute(
            "data-floorp-feature-host-fallback",
            reason,
          );
        } else if (this.#legacyRendered) {
          this.#removeOwned("legacy");
        }
      },
    };
  }

  #renderExperimental(request: AppMenuRenderRequest): AppMenuAcknowledgement {
    const key = this.#renderKey(request.owner);
    const trigger = this.#window.document.getElementById(
      HUB_PANEL_MENU_TRIGGER_ID,
    );
    if (!trigger) {
      this.#watchReadiness(
        key,
        () => !!this.#window.document.getElementById(HUB_PANEL_MENU_TRIGGER_ID),
      );
      return null;
    }
    const menuOpen = trigger.getAttribute("open") === "true";
    const parent = this.#parentElement;
    const settings = this.#settingsButton;
    const existing = this.#owned.get(key);
    if (
      parent && existing?.node.isConnected &&
      existing.node.parentElement === parent
    ) {
      this.#stopReadiness(key);
      existing.setEnabled(request.enabled);
      return "rendered";
    }
    if (parent && settings) {
      if (this.#legacyRendered) this.#removeOwned("legacy", "replacement");
      this.#mount(
        key,
        parent,
        settings,
        request.enabled,
        () => this.#connection?.invoke(request.owner),
        request.owner,
        request.buttonId,
        request.localizationKey,
      );
      this.#stopReadiness(key);
      return "rendered";
    }
    if (menuOpen) {
      this.#watchReadiness(key, () => {
        const currentTrigger = this.#window.document.getElementById(
          HUB_PANEL_MENU_TRIGGER_ID,
        );
        // A closed menu can acknowledge a deferred render. The trigger
        // must still exist so the next opening can request a real view.
        return !!currentTrigger &&
          (currentTrigger.getAttribute("open") !== "true" ||
            (!!this.#parentElement && !!this.#settingsButton));
      });
    } else {
      this.#stopReadiness(key);
    }
    return menuOpen ? null : "deferred";
  }

  #watchExperimentalTrigger(): void {
    const trigger = this.#window.document.getElementById(
      HUB_PANEL_MENU_TRIGGER_ID,
    );
    if (!trigger) {
      if (!this.#discoveryObserver && this.#window.document.documentElement) {
        this.#discoveryObserver = new MutationObserver(() =>
          this.#watchExperimentalTrigger()
        );
        this.#discoveryObserver.observe(this.#window.document.documentElement, {
          childList: true,
          subtree: true,
        });
      }
      return;
    }
    this.#discoveryObserver?.disconnect();
    this.#discoveryObserver = null;
    if (trigger === this.#observedTrigger) return;
    this.#triggerObserver?.disconnect();
    this.#observedTrigger = trigger;
    this.#triggerObserver = new MutationObserver(() => {
      if (trigger.getAttribute("open") === "true") {
        this.#connection?.notifyReady();
        if (this.#fallbackReason) this.#renderLegacy();
      }
    });
    this.#triggerObserver.observe(trigger, {
      attributes: true,
      attributeFilter: ["open"],
    });
    if (this.#fallbackReason) this.#renderLegacy();
  }

  #watchMenuButton(onOpen: () => void): void {
    const attach = (): boolean => {
      const button = this.#window.document.getElementById(
        HUB_PANEL_MENU_TRIGGER_ID,
      );
      if (!button) return false;
      this.#triggerObserver?.disconnect();
      this.#triggerObserver = new MutationObserver(() => onOpen());
      this.#triggerObserver.observe(button, {
        attributes: true,
        attributeFilter: ["open"],
      });
      onOpen();
      return true;
    };
    if (!attach()) {
      this.#discoveryObserver = new MutationObserver(() => {
        if (attach()) this.#discoveryObserver?.disconnect();
      });
      this.#discoveryObserver.observe(this.#window.document.documentElement, {
        childList: true,
        subtree: true,
      });
    }
  }

  #watchReadiness(key: string, isReady: () => boolean): void {
    if (this.#readinessObservers.has(key)) return;
    const root = this.#window.document.documentElement;
    if (!root) return;
    const stop = observeHubMenuReadiness(
      root,
      isReady,
      () => {
        this.#stopReadiness(key);
        this.#watchExperimentalTrigger();
        this.#connection?.notifyReady();
      },
    );
    this.#readinessObservers.set(key, stop);
  }

  #stopReadiness(key: string): void {
    const stop = this.#readinessObservers.get(key);
    try {
      stop?.();
    } finally {
      this.#readinessObservers.delete(key);
    }
  }

  #renderLegacy(): void {
    const button = this.#window.document.getElementById(
      HUB_PANEL_MENU_TRIGGER_ID,
    );
    const parent = this.#parentElement;
    const settings = this.#settingsButton;
    if (
      this.#disposed || button?.getAttribute("open") !== "true" ||
      !parent || !settings
    ) return;
    // A closed panel may have rebuilt its contents. Replace our missing
    // fallback on the next opening without taking over a hosted slot.
    const existing = this.#owned.get("legacy");
    if (existing) {
      if (existing.node.isConnected && existing.node.parentElement === parent) {
        return;
      }
      this.#removeOwned("legacy", "replacement");
    }
    if (this.#owned.size || this.#disposed) return;
    this.#mount(
      "legacy",
      parent,
      settings,
      true,
      () => this.#openHubLegacy(),
      undefined,
      HUB_PANEL_MENU_BUTTON_ID,
      HUB_PANEL_MENU_LOCALIZATION_KEY,
    );
    if (this.#fallbackReason) {
      this.#owned.get("legacy")?.node.setAttribute(
        "data-floorp-feature-host-fallback",
        this.#fallbackReason,
      );
    }
    this.#legacyRendered = true;
  }

  #mount(
    key: string,
    parent: Element,
    settings: Element,
    enabled: boolean,
    onCommand: () => void,
    owner: AppMenuOwner | undefined,
    buttonId: string,
    localizationKey: string,
  ): void {
    this.#removeOwned(key, "replacement");
    const trigger = this.#window.document.getElementById(
      HUB_PANEL_MENU_TRIGGER_ID,
    );
    const focusContext: HubPanelMenuFocusContext | undefined = trigger
      ? {
        trigger,
        settings,
        isMenuOpen: () => trigger.getAttribute("open") === "true",
        isForeground: () => this.#window.document.hasFocus(),
      }
      : undefined;
    const document = parent.ownerDocument;
    let view: OwnedHubPanelMenuView;
    try {
      view = mountOwnedHubPanelMenuView({
        parent,
        marker: settings.nextElementSibling,
        buttonId,
        localizationKey,
        enabled,
        owner,
        onCommand: () => {
          // A removed node still has its listeners until cleanup. A live
          // generation alone cannot authorize a displaced menu item.
          if (
            view && !this.#disposed && this.#owned.get(key) === view &&
            view.node.isConnected && !view.node.disabled &&
            view.node.parentElement === parent &&
            view.node.ownerDocument === document &&
            document === this.#window.document && parent === this.#parentElement
          ) onCommand();
        },
        readLabel: (key, fallback) =>
          i18next.t(key, { defaultValue: fallback }),
        observeTranslations: (update) => addI18nObserver(() => update()),
        reportFailure: (failureOwner, error) =>
          this.#reportFailure(failureOwner, error),
        focusContext,
      });
    } catch (error) {
      if (trigger) cancelHubMenuFocusClaim(trigger);
      throw error;
    }
    this.#owned.set(key, view);
  }

  #removeOwned(key: string, reason: AppMenuRemovalReason = "remove"): void {
    const errors: Error[] = [];
    try {
      this.#stopReadiness(key);
    } catch (error) {
      errors.push(error instanceof Error ? error : new Error(String(error)));
    }
    const owned = this.#owned.get(key);
    if (owned) {
      // Disposing the view can synchronously move focus or replace it.
      this.#owned.delete(key);
      if (key === "legacy") this.#legacyRendered = false;
      try {
        owned.dispose(reason);
      } catch (error) {
        errors.push(error instanceof Error ? error : new Error(String(error)));
      }
    } else if (reason === "remove") {
      const trigger = this.#window.document.getElementById(
        HUB_PANEL_MENU_TRIGGER_ID,
      );
      if (trigger) cancelHubMenuFocusClaim(trigger);
    }
    if (errors.length) {
      const failure = new AggregateError(
        errors,
        "HUB menu view cleanup failed",
      );
      console.error("[HubPanelMenu]", failure);
      throw failure;
    }
  }

  #openHubLegacy(): void {
    const browserWindow = this.#window as HubMenuWindow;
    const view = this.#owned.get("legacy");
    if (!view) return;
    openHubTab(
      browserWindow,
      () =>
        !this.#disposed && this.#owned.get("legacy") === view &&
        view.node.isConnected &&
        view.node.ownerDocument === browserWindow.document,
    );
  }

  #renderKey(owner: AppMenuRenderRequest["owner"]): string {
    return `${owner.hostEpoch}:${owner.generation}`;
  }

  #reportFailure(owner: AppMenuOwner, error: Error): boolean {
    if (this.#disposed) return false;
    if (!this.#connection) {
      this.#pendingFailures.push({ owner, error });
      return false;
    }
    return this.#connection.reportFailure(owner, error);
  }

  #dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    const errors: Error[] = [];
    try {
      this.#connection?.dispose();
    } catch (error) {
      errors.push(error instanceof Error ? error : new Error(String(error)));
    }
    this.#connection = null;
    this.#pendingFailures.length = 0;
    try {
      this.#triggerObserver?.disconnect();
    } catch (error) {
      errors.push(error instanceof Error ? error : new Error(String(error)));
    }
    try {
      this.#discoveryObserver?.disconnect();
    } catch (error) {
      errors.push(error instanceof Error ? error : new Error(String(error)));
    }
    for (const stop of this.#readinessObservers.values()) {
      try {
        stop();
      } catch (error) {
        errors.push(error instanceof Error ? error : new Error(String(error)));
      }
    }
    this.#readinessObservers.clear();
    for (const key of [...this.#owned.keys()]) {
      try {
        this.#removeOwned(key);
      } catch (error) {
        errors.push(error instanceof Error ? error : new Error(String(error)));
      }
    }
    if (errors.length) {
      const failure = new AggregateError(
        errors,
        "HUB menu component cleanup failed",
      );
      console.error("[HubPanelMenu]", failure);
      throw failure;
    }
  }

  get #parentElement(): Element | null {
    return this.#window.document.querySelector(
      "#appMenu-mainView > .panel-subview-body",
    );
  }

  get #settingsButton(): Element | null {
    return this.#window.document.getElementById("appMenu-settings-button");
  }
}
