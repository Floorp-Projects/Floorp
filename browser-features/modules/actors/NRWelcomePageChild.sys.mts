/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { launchDevPorts } from "../common/dev-port-offset.ts";
import { callContentCallback } from "../common/content-callback.ts";

/** Launch-local dev port resolver: resolves the
 * table names to the ports this launch actually uses (offset-aware). */
const launchDevPort = launchDevPorts();

export class NRWelcomePageChild extends JSWindowActorChild {
  actorCreated() {
    const window = this.contentWindow;
    if (
      window?.location.port === launchDevPort.portString("welcome") ||
      window?.location.href.startsWith("chrome://") ||
      window?.location.href.startsWith("about:")
    ) {
      Cu.exportFunction(this.getLocaleInfo.bind(this), window, {
        defineAs: "NRGetLocaleInfo",
      });

      Cu.exportFunction(this.setAppLocale.bind(this), window, {
        defineAs: "NRSetAppLocale",
      });

      Cu.exportFunction(this.installLangPack.bind(this), window, {
        defineAs: "NRInstallLangPack",
      });

      Cu.exportFunction(this.getNativeNames.bind(this), window, {
        defineAs: "NRGetNativeNames",
      });
      Cu.exportFunction(this.setDefaultBrowser.bind(this), window, {
        defineAs: "NRSetDefaultBrowser",
      });
      Cu.exportFunction(this.dismissWelcomePage.bind(this), window, {
        defineAs: "NRDismissWelcomePage",
      });
      // This actor also matches about:hub, whose own actor (NRSettings) exports
      // NROpenExternalLink and skips it when the name is already defined. Only
      // the welcome page may claim the name, otherwise the click is sent to the
      // welcome parent, which rejects it. See Floorp issue #2787.
      if (this.isWelcomePage(window)) {
        Cu.exportFunction(this.openExternalLink.bind(this), window, {
          defineAs: "NROpenExternalLink",
        });
      }
    }
  }

  private isWelcomePage(window: Window): boolean {
    return window.location.port === launchDevPort.portString("welcome") ||
      window.location.href.startsWith("chrome://noraneko-welcome/") ||
      window.location.href.split(/[?#]/)[0] === "about:welcome";
  }

  openExternalLink(url: string) {
    if (typeof url !== "string") {
      return;
    }
    try {
      if (!/^https?:$/i.test(new URL(url).protocol)) return;
    } catch {
      return;
    }
    this.sendAsyncMessage("WelcomePage:openExternalLink", { url });
  }

  getLocaleInfo(callback: (localeInfo: string) => void = () => {}) {
    const promise = new Promise<string>((resolve, _reject) => {
      this.resolveGetLocaleInfo = resolve;
    });
    this.sendAsyncMessage("WelcomePage:getLocaleInfo");
    promise.then((localeInfo) =>
      callContentCallback(this.contentWindow, callback, localeInfo),
    );
  }

  resolveGetLocaleInfo: ((localeInfo: string) => void) | null = null;

  setAppLocale(
    locale: string,
    callback: (response: string) => void = () => {},
  ) {
    const promise = new Promise<string>((resolve, _reject) => {
      this.resolveSetAppLocale = resolve;
    });
    this.sendAsyncMessage("WelcomePage:setAppLocale", { locale });
    promise.then((response) =>
      callContentCallback(this.contentWindow, callback, response),
    );
  }

  resolveSetAppLocale: ((response: string) => void) | null = null;

  installLangPack(
    // deno-lint-ignore no-explicit-any
    langPack: any,
    callback: (response: string) => void = () => {},
  ) {
    const promise = new Promise<string>((resolve, _reject) => {
      this.resolveInstallLangPack = resolve;
    });
    this.sendAsyncMessage("WelcomePage:installLangPack", { langPack });
    promise.then((response) =>
      callContentCallback(this.contentWindow, callback, response),
    );
  }

  resolveInstallLangPack: ((response: string) => void) | null = null;

  getNativeNames(
    langCodes: string[],
    callback: (localeInfo: string) => void = () => {},
  ) {
    const promise = new Promise<string>((resolve, _reject) => {
      this.resolveGetNativeNames = resolve;
    });
    this.sendAsyncMessage("WelcomePage:getNativeNames", { langCodes });
    promise.then((localeInfo) =>
      callContentCallback(this.contentWindow, callback, localeInfo),
    );
  }

  resolveGetNativeNames: ((localeInfo: string) => void) | null = null;

  setDefaultBrowser(callback: (response: string) => void = () => {}) {
    const promise = new Promise<string>((resolve, _reject) => {
      this.resolveSetDefaultBrowser = resolve;
    });
    this.sendAsyncMessage("WelcomePage:setDefaultBrowser");
    promise.then((response) =>
      callContentCallback(this.contentWindow, callback, response),
    );
  }

  resolveSetDefaultBrowser: ((response: string) => void) | null = null;

  dismissWelcomePage() {
    this.sendAsyncMessage("WelcomePage:dismiss");
  }

  receiveMessage(message: ReceiveMessageArgument) {
    switch (message.name) {
      case "WelcomePage:localeInfoResponse": {
        this.resolveGetLocaleInfo?.(message.data);
        this.resolveGetLocaleInfo = null;
        break;
      }

      case "WelcomePage:setAppLocaleResponse": {
        this.resolveSetAppLocale?.(message.data);
        this.resolveSetAppLocale = null;
        break;
      }

      case "WelcomePage:installLangPackResponse": {
        this.resolveInstallLangPack?.(message.data);
        this.resolveInstallLangPack = null;
        break;
      }

      case "WelcomePage:getNativeNamesResponse": {
        this.resolveGetNativeNames?.(message.data);
        this.resolveGetNativeNames = null;
        break;
      }

      case "WelcomePage:setDefaultBrowserResponse": {
        this.resolveSetDefaultBrowser?.(message.data);
        this.resolveSetDefaultBrowser = null;
        break;
      }
    }
  }
  handleEvent(_event: Event): void {
    // No-op
  }
}
