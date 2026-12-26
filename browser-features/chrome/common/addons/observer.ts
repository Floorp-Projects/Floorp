/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type {
  AddonPermissionTarget,
  AddonsContext,
  AddonsLogger,
  ChromeWebStoreInstallInfo,
  ChromeWebStoreWindow,
  CWSObserver,
  InstallInfo,
  InstallInfoState,
} from "./types.ts";
import type { NotificationCustomizer } from "./notification-customizer.ts";
export type { InstallInfoState } from "./types.ts";

const CWS_TOPIC = "floorp-chrome-web-store-install-started";
const CWS_FINISHED_TOPIC = "floorp-chrome-web-store-install-finished";
const PERMISSION_TOPIC = "webextension-permission-prompt";
const OBSERVER_TOPICS = [CWS_TOPIC, CWS_FINISHED_TOPIC, PERMISSION_TOPIC];

function getWindowContext(win: ChromeWebStoreWindow): AddonsContext {
  return win.__floorpAddonsContext ??= {
    state: { pendingChromeWebStoreInstall: null },
    customizer: null,
    logger: null,
    observer: null,
    savedDescriptionChildren: null,
    animationFrames: new Set(),
    disposed: false,
  };
}

function updateWindowContext(
  win: ChromeWebStoreWindow,
  state: InstallInfoState,
  customizer: NotificationCustomizer,
  logger: AddonsLogger,
): AddonsContext {
  const ctx = getWindowContext(win);
  if (ctx.state.pendingChromeWebStoreInstall) {
    state.pendingChromeWebStoreInstall = ctx.state.pendingChromeWebStoreInstall;
  }
  ctx.state = state;
  ctx.customizer = customizer;
  ctx.logger = logger;
  return ctx;
}

function isActive(win: ChromeWebStoreWindow, ctx: AddonsContext): boolean {
  return !ctx.disposed && !win.closed && win.__floorpAddonsContext === ctx;
}

function cancelFrames(win: ChromeWebStoreWindow, ctx: AddonsContext): void {
  for (const id of ctx.animationFrames) win.cancelAnimationFrame(id);
  ctx.animationFrames.clear();
}

function afterFrames(
  win: ChromeWebStoreWindow,
  ctx: AddonsContext,
  callback: () => void,
  remaining = 2,
): void {
  if (!isActive(win, ctx)) return;
  const id = win.requestAnimationFrame(() => {
    ctx.animationFrames.delete(id);
    if (!isActive(win, ctx)) return;
    if (remaining > 1) afterFrames(win, ctx, callback, remaining - 1);
    else callback();
  });
  ctx.animationFrames.add(id);
}

/** Resolve the same owner window as ExtensionsUI.getTabBrowser(target). */
function getPermissionWindow(target: unknown): ChromeWebStoreWindow | null {
  if (!target || typeof target !== "object") return null;
  let browser = target as AddonPermissionTarget;
  const visited = new Set<AddonPermissionTarget>();
  while (
    browser.documentGlobal?.docShell?.itemType !== Ci.nsIDocShell.typeChrome
  ) {
    if (visited.has(browser)) return null;
    visited.add(browser);
    const parent = browser.documentGlobal?.docShell?.chromeEventHandler;
    if (!parent) return null;
    browser = parent;
  }
  const owner = browser.documentGlobal;
  if (browser.getAttribute?.("webextension-view-type") === "sidebar") {
    return owner?.browsingContext?.topChromeWindow ?? null;
  }
  return owner as ChromeWebStoreWindow;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function permissionPromptAddon(subject: unknown): {
  id?: unknown;
  name?: unknown;
} | null {
  const addon = (subject as {
    wrappedJSObject?: { info?: { addon?: { id?: unknown; name?: unknown } } };
  } | null)?.wrappedJSObject?.info?.addon;
  return addon && typeof addon === "object" ? addon : null;
}

function sameInstallAttempt(
  first: ChromeWebStoreInstallInfo,
  second: ChromeWebStoreInstallInfo,
): boolean {
  if (first.attemptId || second.attemptId) {
    return first.attemptId === second.attemptId;
  }
  return first.id === second.id && first.name === second.name &&
    first.addonId === second.addonId;
}

function sameInstallAttemptOrNull(
  first: ChromeWebStoreInstallInfo | null,
  second: ChromeWebStoreInstallInfo | null,
): boolean {
  if (!first || !second) return first === second;
  return sameInstallAttempt(first, second);
}

function correlatedInstallPackage(
  info: InstallInfo,
  cwsInfo: ChromeWebStoreInstallInfo,
): { name: string } | null {
  const expectedAddonId = nonEmptyString(cwsInfo.addonId);
  if (!expectedAddonId) return null;
  for (const install of info.installs) {
    if (nonEmptyString(install.addon?.id) === expectedAddonId) {
      return { name: nonEmptyString(install.addon?.name) ?? "" };
    }
  }
  return null;
}

export function getChromeWebStoreInstallInfo(
  win: ChromeWebStoreWindow = window,
): ChromeWebStoreInstallInfo | null {
  return win.__floorpAddonsContext?.state.pendingChromeWebStoreInstall ??
    win.__chromeWebStoreInstallInfo ?? null;
}

export function clearChromeWebStoreInstallInfo(
  win: ChromeWebStoreWindow = window,
  expected?: ChromeWebStoreInstallInfo,
): void {
  const ctx = win.__floorpAddonsContext;
  if (!expected) {
    if (ctx) ctx.state.pendingChromeWebStoreInstall = null;
    delete win.__chromeWebStoreInstallInfo;
    return;
  }

  const pending = ctx?.state.pendingChromeWebStoreInstall;
  if (pending && sameInstallAttempt(pending, expected)) {
    ctx.state.pendingChromeWebStoreInstall = null;
  }
  const marker = win.__chromeWebStoreInstallInfo;
  if (marker && sameInstallAttempt(marker, expected)) {
    delete win.__chromeWebStoreInstallInfo;
  }
}

export function saveOriginalDescriptionChildren(
  win: ChromeWebStoreWindow = window,
): void {
  const ctx = getWindowContext(win);
  if (ctx.savedDescriptionChildren !== null) return;
  const container = win.document.getElementById(
    "addon-webext-permissions-notification",
  )?.querySelector(".popup-notification-description");
  if (container) {
    ctx.savedDescriptionChildren = Array.from(container.childNodes).map(
      (node) => node.cloneNode(true),
    );
  }
}

function cleanupCWSCustomization(
  win: ChromeWebStoreWindow,
  ctx: AddonsContext,
): void {
  const notification = win.document.getElementById(
    "addon-webext-permissions-notification",
  );
  if (!notification) return;
  const container = notification.querySelector(
    ".popup-notification-description",
  );
  if (container?.querySelector(".chrome-web-store-message")) {
    container.textContent = "";
    for (const child of ctx.savedDescriptionChildren ?? []) {
      container.appendChild(child.cloneNode(true));
    }
  }
  ctx.savedDescriptionChildren = null;
  notification.querySelector(".chrome-extension-warning")?.remove();
  const intro = notification.querySelector("#addon-webext-perm-intro") as
    | HTMLElement
    | null;
  intro?.style.removeProperty("display");
  notification.removeAttribute("data-cws-customized");
}

export function createCWSObserver(
  state: InstallInfoState,
  customizer: NotificationCustomizer,
  logger: AddonsLogger,
  win: ChromeWebStoreWindow = window,
): CWSObserver {
  if (win.closed) {
    throw new Error("Cannot observe addon installs for a closed window");
  }
  const ctx = updateWindowContext(win, state, customizer, logger);
  if (ctx.observer) return ctx.observer;
  let permissionPromptVersion = 0;
  const observer: CWSObserver = {
    observe(subject, topic) {
      if (!isActive(win, ctx)) return;
      if (topic === CWS_TOPIC) {
        const info =
          (subject as { wrappedJSObject?: ChromeWebStoreInstallInfo } | null)
            ?.wrappedJSObject;
        // The actor sets the target-window marker before its shared notification.
        const local = win.__chromeWebStoreInstallInfo;
        if (
          info && local && local.id === info.id && local.name === info.name &&
          local.addonId === info.addonId &&
          local.attemptId === info.attemptId
        ) {
          ctx.state.pendingChromeWebStoreInstall = {
            name: info.name,
            id: info.id,
            ...(info.addonId ? { addonId: info.addonId } : {}),
            ...(info.attemptId ? { attemptId: info.attemptId } : {}),
          };
        }
      } else if (topic === CWS_FINISHED_TOPIC) {
        const info =
          (subject as { wrappedJSObject?: ChromeWebStoreInstallInfo } | null)
            ?.wrappedJSObject;
        if (info) clearChromeWebStoreInstallInfo(win, info);
      } else if (topic === PERMISSION_TOPIC) {
        const wrapped = (subject as {
          wrappedJSObject?: {
            target?: unknown;
            info?: { addon?: { id?: unknown; name?: unknown } };
          };
        } | null)?.wrappedJSObject;
        if (getPermissionWindow(wrapped?.target) !== win) return;
        const observedInfo = getChromeWebStoreInstallInfo(win);
        const addon = permissionPromptAddon(subject);
        const packageName = nonEmptyString(addon?.name);
        const packageId = nonEmptyString(addon?.id);
        const promptVersion = ++permissionPromptVersion;
        afterFrames(win, ctx, () => {
          if (promptVersion !== permissionPromptVersion) return;
          const info = getChromeWebStoreInstallInfo(win);
          if (!sameInstallAttemptOrNull(observedInfo, info)) return;
          if (!info) {
            cleanupCWSCustomization(win, ctx);
            return;
          }

          const expectedAddonId = nonEmptyString(info.addonId);
          const packageMatches = packageName !== null &&
            expectedAddonId !== null && packageId === expectedAddonId;
          if (packageMatches) {
            saveOriginalDescriptionChildren(win);
            ctx.customizer?.customizeWebExtPermissionPrompt({
              ...info,
              name: packageName,
            });
            clearChromeWebStoreInstallInfo(win, info);
          } else {
            cleanupCWSCustomization(win, ctx);
          }
        });
      }
    },
    dispose() {
      if (ctx.disposed) return;
      ctx.disposed = true;
      cancelFrames(win, ctx);
      for (const topic of OBSERVER_TOPICS) {
        try {
          Services.obs.removeObserver(observer, topic);
        } catch { /* already removed */ }
      }
      ctx.observer = null;
      ctx.customizer = null;
      ctx.logger = null;
      ctx.savedDescriptionChildren = null;
      ctx.state.pendingChromeWebStoreInstall = null;
      if (win.__floorpAddonsContext === ctx) {
        delete win.__chromeWebStoreInstallInfo;
        delete win.__floorpAddonsContext;
      }
    },
  };
  ctx.observer = observer;
  try {
    for (const topic of OBSERVER_TOPICS) {
      Services.obs.addObserver(observer, topic);
    }
  } catch (error) {
    observer.dispose?.();
    throw error;
  }
  return observer;
}

export function removeCWSObserver(observer: CWSObserver | null): void {
  if (!observer) return;
  if (observer.dispose) {
    observer.dispose();
    return;
  }
  for (const topic of OBSERVER_TOPICS) {
    try {
      Services.obs.removeObserver(observer, topic);
    } catch { /* not registered */ }
  }
}

export function overrideInstallConfirmation(
  state: InstallInfoState,
  customizer: NotificationCustomizer,
  logger: AddonsLogger,
  win: ChromeWebStoreWindow = window,
): (() => void) | null {
  const ctx = updateWindowContext(win, state, customizer, logger);
  const native = win.gXPInstallObserver;
  if (!native) {
    logger.warn?.("gXPInstallObserver not found");
    return null;
  }
  const original = native.showInstallConfirmation;
  let active = true;
  let confirmationVersion = 0;
  const showInstallConfirmation = (
    browser: unknown,
    info: InstallInfo,
    height?: number,
  ) => {
    original.call(native, browser, info, height);
    if (
      !active || !isActive(win, ctx) || getPermissionWindow(browser) !== win
    ) return;
    const version = ++confirmationVersion;
    const cwsInfo = getChromeWebStoreInstallInfo(win);
    if (!cwsInfo) return;
    const installPackage = correlatedInstallPackage(info, cwsInfo);
    if (!installPackage) return;
    afterFrames(win, ctx, () => {
      if (
        !active || native.showInstallConfirmation !== showInstallConfirmation ||
        version !== confirmationVersion
      ) return;
      const currentInfo = getChromeWebStoreInstallInfo(win);
      if (!currentInfo || !sameInstallAttempt(currentInfo, cwsInfo)) return;
      ctx.customizer?.customizeNotificationContent({
        ...cwsInfo,
        name: installPackage.name,
      });
      clearChromeWebStoreInstallInfo(win, cwsInfo);
    }, 1);
  };
  native.showInstallConfirmation = showInstallConfirmation;
  return () => {
    active = false;
    cancelFrames(win, ctx);
    if (native.showInstallConfirmation === showInstallConfirmation) {
      native.showInstallConfirmation = original;
      clearChromeWebStoreInstallInfo(win);
    }
  };
}
