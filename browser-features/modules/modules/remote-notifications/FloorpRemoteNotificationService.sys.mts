// SPDX-License-Identifier: MPL-2.0

import {
  evaluateTargeting,
  isAllowedActionUrl,
  isNotificationActive,
  markHistoryField,
  parseHistory,
  recordImpression,
  resolveContent,
  shouldShowWithHistory,
  validateNotificationFeed,
} from "./notification-utils.ts";
import type {
  RemoteNotification,
  RemoteNotificationButton,
  RemoteNotificationFeed,
  RemoteNotificationHistory,
  RemoteNotificationPrefType,
} from "./types.ts";

const { AppConstants } = ChromeUtils.importESModule(
  "resource://gre/modules/AppConstants.sys.mjs",
);
const { NoranekoConstants } = ChromeUtils.importESModule(
  "resource://noraneko/modules/NoranekoConstants.sys.mjs",
);
const { setTimeout, clearTimeout } = ChromeUtils.importESModule(
  "resource://gre/modules/Timer.sys.mjs",
);

const FEED_URL_PREF = "floorp.notifications.feedUrl";
const ENABLED_PREF = "floorp.notifications.enabled";
const HISTORY_PREF = "floorp.notifications.history.v1";
const LAST_CHECK_PREF = "floorp.notifications.lastCheck";
const INITIAL_DELAY_PREF = "floorp.notifications.initialDelayMs";
const INTERVAL_PREF = "floorp.notifications.intervalHours";
const DEFAULT_FEED_URL =
  "https://updates.floorp.app/notifications/v1/notifications.json";
const CACHE_FILE = "floorp-remote-notifications-cache-v1.json";
const NOTIFICATION_VALUE_PREFIX = "floorp-remote-notification:";
const MAX_FEED_BYTES = 256 * 1024;
const WINDOW_PRESENT_RETRY_LIMIT = 5;
const WINDOW_PRESENT_RETRY_DELAY_MS = 500;

interface NotificationMessage {
  close: () => void;
}

interface NotificationBoxLike {
  PRIORITY_INFO_MEDIUM: number;
  PRIORITY_WARNING_MEDIUM: number;
  PRIORITY_CRITICAL_MEDIUM: number;
  getNotificationWithValue: (value: string) => NotificationMessage | null;
  allNotifications?: OpenNotificationLike[];
  appendNotification: (
    value: string,
    details: {
      label: string;
      priority: number;
      eventCallback: (event: string) => void;
    },
    buttons: Array<{
      label: string;
      callback: () => boolean;
    }>,
  ) => Promise<unknown>;
}

type RemoteNotificationWindow = Window & {
  gNotificationBox?: NotificationBoxLike;
  openTrustedLinkIn?: (
    url: string,
    where: string,
    options: {
      triggeringPrincipal: unknown;
      relatedToCurrent: boolean;
      allowInheritPrincipal: boolean;
    },
  ) => void;
};

interface CachedPayload {
  payloadText: string;
  fetchedAt: string;
}

let initialized = false;
let observerInstalled = false;
let checkRunning = false;
let activeNotifications: RemoteNotification[] = [];
const presentingIds = new Set<string>();
const sessionPresented = new Map<string, number>();
const displayedRevisions = new Map<string, number>();
const dismissedKeys = new Set<string>();
let usesProtonCustomTheme = false;

function prefString(name: string, fallback: string): string {
  try {
    return Services.prefs.getStringPref(name, fallback);
  } catch {
    return fallback;
  }
}

function prefBool(name: string, fallback: boolean): boolean {
  try {
    return Services.prefs.getBoolPref(name, fallback);
  } catch {
    return fallback;
  }
}

function prefInt(name: string, fallback: number): number {
  try {
    return Services.prefs.getIntPref(name, fallback);
  } catch {
    return fallback;
  }
}

function loadHistory(): RemoteNotificationHistory {
  return parseHistory(prefString(HISTORY_PREF, ""));
}

function saveHistory(history: RemoteNotificationHistory): void {
  try {
    const activeIds = new Set(activeNotifications.map((item) => item.id));
    const sorted = Object.entries(history)
      .sort((a, b) => b[1].lastShownAt.localeCompare(a[1].lastShownAt));
    const activeEntries = sorted.filter(([id]) => activeIds.has(id));
    const inactiveEntries = sorted.filter(([id]) => !activeIds.has(id));
    const inactiveBudget = Math.max(0, 100 - activeEntries.length);
    const entries = [
      ...activeEntries,
      ...inactiveEntries.slice(0, inactiveBudget),
    ];
    Services.prefs.setStringPref(
      HISTORY_PREF,
      JSON.stringify(Object.fromEntries(entries)),
    );
  } catch (error) {
    console.error("[FloorpRemoteNotifications] failed to save history", error);
  }
}

function cachePath(): string {
  return PathUtils.join(
    Services.dirsvc.get("ProfD", Ci.nsIFile).path,
    CACHE_FILE,
  );
}

async function writeCache(payloadText: string): Promise<void> {
  try {
    const cached: CachedPayload = {
      payloadText,
      fetchedAt: new Date().toISOString(),
    };
    await IOUtils.writeUTF8(cachePath(), JSON.stringify(cached));
  } catch (error) {
    console.error("[FloorpRemoteNotifications] failed to write cache", error);
  }
}

async function readCache(): Promise<CachedPayload | null> {
  try {
    if (!await IOUtils.exists(cachePath())) return null;
    const parsed = JSON.parse(await IOUtils.readUTF8(cachePath())) as Partial<
      CachedPayload
    >;
    if (typeof parsed.payloadText !== "string") return null;
    return {
      payloadText: parsed.payloadText,
      fetchedAt: typeof parsed.fetchedAt === "string" ? parsed.fetchedAt : "",
    };
  } catch {
    return null;
  }
}

async function fetchText(url: string, timeoutMs: number): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      cache: "no-store",
      signal: controller.signal,
      credentials: "omit",
      redirect: "error",
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    if (!response.body) {
      const text = await response.text();
      if (text.length > MAX_FEED_BYTES) throw new Error("feed too large");
      return text;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_FEED_BYTES) {
        reader.cancel().catch(() => {});
        throw new Error("feed too large");
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(bytes);
  } finally {
    clearTimeout(timeout);
  }
}

function usableFeedUrl(urlText: string): boolean {
  try {
    const url = new URL(urlText);
    if (url.protocol === "https:") return true;
    const startupMode = prefString("nora.startup.mode", "");
    return (startupMode === "dev" || startupMode === "test") &&
      (url.protocol === "http:") &&
      ["localhost", "127.0.0.1"].includes(url.hostname);
  } catch {
    return false;
  }
}

function parseFeed(payloadText: string): RemoteNotificationFeed | null {
  try {
    return validateNotificationFeed(JSON.parse(payloadText));
  } catch {
    return null;
  }
}

async function fetchValidatedFeed(
  feedUrl: string,
): Promise<RemoteNotificationFeed> {
  const payloadText = await fetchText(feedUrl, 8000);
  const feed = parseFeed(payloadText);
  if (!feed) {
    throw new Error("feed validation failed");
  }
  await writeCache(payloadText);
  return feed;
}

async function loadVerifiedFeed(): Promise<RemoteNotificationFeed | null> {
  const feedUrl = prefString(FEED_URL_PREF, DEFAULT_FEED_URL);
  if (!usableFeedUrl(feedUrl)) {
    console.error(
      "[FloorpRemoteNotifications] feed URL is not allowed",
      feedUrl,
    );
    return null;
  }
  try {
    return await fetchValidatedFeed(feedUrl);
  } catch (error) {
    console.warn(
      "[FloorpRemoteNotifications] remote fetch failed; trying cache",
      error,
    );
  }
  const cached = await readCache();
  if (!cached) return null;
  const cachedFeed = parseFeed(cached.payloadText);
  if (!cachedFeed) {
    console.warn(
      "[FloorpRemoteNotifications] cached payload failed validation",
    );
  }
  return cachedFeed;
}

function readPrefValue(
  name: string,
  type: RemoteNotificationPrefType,
): unknown {
  try {
    switch (type) {
      case "bool":
        return Services.prefs.getBoolPref(name);
      case "int":
        return Services.prefs.getIntPref(name);
      case "string":
        return Services.prefs.getStringPref(name);
    }
  } catch {
    return undefined;
  }
}

function currentDesignInterface(): string | null {
  try {
    const parsed = JSON.parse(
      prefString("floorp.design.configs", ""),
    ) as unknown;
    if (typeof parsed !== "object" || parsed === null) return null;
    const globalConfigs = (parsed as Record<string, unknown>).globalConfigs;
    if (typeof globalConfigs !== "object" || globalConfigs === null) {
      return null;
    }
    const value = (globalConfigs as Record<string, unknown>).userInterface;
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

async function detectProtonCustomTheme(): Promise<boolean> {
  const design = currentDesignInterface();
  if (design && ["lepton", "photon", "protonfix"].includes(design)) return true;
  try {
    const profileDir = Services.dirsvc.get("ProfD", Ci.nsIFile).path;
    const chromeDir = PathUtils.join(profileDir, "chrome");
    if (await IOUtils.exists(PathUtils.join(chromeDir, "firefox-ui-fix"))) {
      return true;
    }
    const userChromePath = PathUtils.join(chromeDir, "userChrome.css");
    if (!await IOUtils.exists(userChromePath)) return false;
    const userChrome = await IOUtils.readUTF8(userChromePath);
    return /firefox-ui-fix|lepton|photon/i.test(userChrome);
  } catch (error) {
    console.warn(
      "[FloorpRemoteNotifications] custom theme detection failed",
      error,
    );
    return false;
  }
}

function currentLocales(): string[] {
  try {
    const locales = Services.locale.appLocalesAsBCP47;
    return locales.length > 0 ? [...locales] : ["en-US"];
  } catch {
    return ["en-US"];
  }
}

function targetingLocales(): string[] {
  try {
    const requested = Services.locale.requestedLocales;
    if (requested && requested.length > 0) return [...requested];
  } catch {
    // Fall through to the app locale chain below.
  }
  return currentLocales();
}

function targetingContext(now: Date) {
  return {
    now,
    appVersion: String(NoranekoConstants.version2),
    firefoxVersion: AppConstants.MOZ_APP_VERSION,
    os: Services.appinfo.OS,
    locales: targetingLocales(),
    designInterface: currentDesignInterface(),
    usesProtonCustomTheme,
    getPref: readPrefValue,
  };
}

function dismissalKey(notification: RemoteNotification): string {
  return `${notification.id}:${notification.revision}`;
}

function canPresentNow(notification: RemoteNotification, now: Date): boolean {
  if (!prefBool(ENABLED_PREF, true)) return false;
  if (dismissedKeys.has(dismissalKey(notification))) return false;
  if (!evaluateTargeting(notification, targetingContext(now))) return false;
  const frequency = notification.frequency ?? {};
  const maxImpressions = frequency.maxImpressions ??
    (frequency.once === false ? Number.POSITIVE_INFINITY : 1);
  if (maxImpressions <= 0) return false;
  if (sessionPresented.get(notification.id) === notification.revision) {
    return true;
  }
  return shouldShowWithHistory(notification, loadHistory(), now);
}

function matchingNotifications(now: Date): RemoteNotification[] {
  return activeNotifications.filter((notification) =>
    canPresentNow(notification, now)
  );
}

function priorityFor(
  box: NotificationBoxLike,
  notification: RemoteNotification,
): number {
  switch (notification.priority) {
    case "critical":
      return box.PRIORITY_CRITICAL_MEDIUM;
    case "warning":
      return box.PRIORITY_WARNING_MEDIUM;
    case "info":
      return box.PRIORITY_INFO_MEDIUM;
  }
}

function markNotification(
  notification: RemoteNotification,
  field: "dismissedAt" | "actionedAt",
): void {
  saveHistory(markHistoryField(loadHistory(), notification, field, new Date()));
}

function openNotificationUrl(win: RemoteNotificationWindow, url: string): void {
  if (!isAllowedActionUrl(url)) return;
  if (typeof win.openTrustedLinkIn !== "function") return;
  win.openTrustedLinkIn(url, "tab", {
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    relatedToCurrent: false,
    allowInheritPrincipal: false,
  });
}

async function presentInWindow(
  win: RemoteNotificationWindow,
  notification: RemoteNotification,
): Promise<boolean> {
  const box = win.gNotificationBox;
  if (!box) return false;
  if (!activeNotifications.includes(notification)) return false;
  if (presentingIds.has(notification.id)) return false;
  if (!canPresentNow(notification, new Date())) return false;
  const content = resolveContent(notification, currentLocales());
  if (!content) return false;
  presentingIds.add(notification.id);
  try {
    const value = `${NOTIFICATION_VALUE_PREFIX}${notification.id}`;
    const existing = box.getNotificationWithValue(value);
    if (existing) {
      if (displayedRevisions.get(notification.id) === notification.revision) {
        return true;
      }
      existing.close();
      displayedRevisions.delete(notification.id);
    }
    // Preempt any other remote infobar in this window so presentation stays
    // serial across feed refreshes. Programmatic close fires "removed" (not
    // "dismissed"), so preempted notifications stay eligible and resurface
    // via queueNextPresentation once this one is dismissed or actioned.
    for (const other of box.allNotifications ?? []) {
      const otherValue = other.getAttribute("value") ?? "";
      if (otherValue.startsWith(NOTIFICATION_VALUE_PREFIX) && otherValue !== value) {
        other.close();
      }
    }
    const buttons = (content.buttons ?? []).slice(0, 2).map((
      button: RemoteNotificationButton,
    ) => ({
      label: button.label,
      callback: () => {
        try {
          const priorEntry = loadHistory()[notification.id];
          const alreadyActioned = !!priorEntry &&
            priorEntry.revision === notification.revision &&
            !!priorEntry.actionedAt;
          const current = activeNotifications.find((item) =>
            item.id === notification.id && item.revision === notification.revision
          );
          const canAct = !alreadyActioned && prefBool(ENABLED_PREF, true) &&
            !!current && isNotificationActive(current, new Date());
          if (canAct) {
            dismissedKeys.add(dismissalKey(notification));
            displayedRevisions.delete(notification.id);
            markNotification(notification, "actionedAt");
            openNotificationUrl(win, button.action.url);
            closeInOtherWindows(notification, win);
            queueNextPresentation(win);
          }
        } catch (error) {
          console.error(
            "[FloorpRemoteNotifications] button action failed",
            error,
          );
        }
        // notificationbox closes the infobar when the callback is falsy.
        return false;
      },
    }));
    await box.appendNotification(
      value,
      {
        label: content.message,
        priority: priorityFor(box, notification),
        eventCallback: (event: string) => {
          if (event === "dismissed") {
            dismissedKeys.add(dismissalKey(notification));
            displayedRevisions.delete(notification.id);
            markNotification(notification, "dismissedAt");
            closeInOtherWindows(notification, win);
            queueNextPresentation(win);
          }
        },
      },
      buttons,
    );
    displayedRevisions.set(notification.id, notification.revision);
    if (sessionPresented.get(notification.id) !== notification.revision) {
      sessionPresented.set(notification.id, notification.revision);
      saveHistory(recordImpression(loadHistory(), notification, new Date()));
    }
    return true;
  } catch (error) {
    console.error(
      "[FloorpRemoteNotifications] failed to present notification",
      error,
    );
    return false;
  } finally {
    presentingIds.delete(notification.id);
  }
}

function closeInOtherWindows(
  notification: RemoteNotification,
  exceptWin: RemoteNotificationWindow,
): void {
  const value = `${NOTIFICATION_VALUE_PREFIX}${notification.id}`;
  for (const other of browserWindows()) {
    if (other === exceptWin || other.closed) continue;
    try {
      other.gNotificationBox?.getNotificationWithValue(value)?.close();
    } catch (error) {
      console.error(
        "[FloorpRemoteNotifications] failed to propagate close",
        error,
      );
    }
  }
}

function browserWindows(): RemoteNotificationWindow[] {
  const result: RemoteNotificationWindow[] = [];
  const enumerator = Services.wm.getEnumerator("navigator:browser");
  while (enumerator.hasMoreElements()) {
    result.push(enumerator.getNext() as RemoteNotificationWindow);
  }
  return result;
}

function priorityRank(notification: RemoteNotification): number {
  switch (notification.priority) {
    case "critical":
      return 3;
    case "warning":
      return 2;
    case "info":
      return 1;
  }
}

function queueNextPresentation(win: RemoteNotificationWindow): void {
  setTimeout(() => {
    presentMatchingInWindow(win).catch((error) => {
      console.error(
        "[FloorpRemoteNotifications] queued presentation failed",
        error,
      );
    });
  }, 0);
}

async function presentMatchingInWindow(
  win: RemoteNotificationWindow,
): Promise<void> {
  if (win.closed || !prefBool(ENABLED_PREF, true)) return;
  const now = new Date();
  const ordered = [...matchingNotifications(now)].sort(
    (a, b) => priorityRank(b) - priorityRank(a),
  );
  for (const notification of ordered) {
    if (!canPresentNow(notification, now)) continue;
    if (!resolveContent(notification, currentLocales())) continue;
    // At most one infobar per pass: stacking would burn impressions on
    // notifications the user cannot see. The next candidate is presented
    // when this one is dismissed/actioned or on the next trigger.
    await presentInWindow(win, notification);
    break;
  }
}

function observeWindow(win: RemoteNotificationWindow): void {
  const present = (attempt = 0) => {
    if (win.closed) return;
    if (!win.gNotificationBox && attempt < WINDOW_PRESENT_RETRY_LIMIT) {
      setTimeout(() => present(attempt + 1), WINDOW_PRESENT_RETRY_DELAY_MS);
      return;
    }
    presentMatchingInWindow(win).catch((error) => {
      console.error(
        "[FloorpRemoteNotifications] window presentation failed",
        error,
      );
    });
  };
  if (win.document.readyState === "loading") {
    win.addEventListener("DOMContentLoaded", () => present(), { once: true });
  } else {
    present();
  }
}

function installWindowObserver(): void {
  if (observerInstalled) return;
  observerInstalled = true;
  Services.obs.addObserver((subject) => {
    observeWindow(subject as RemoteNotificationWindow);
  }, "domwindowopened");
  for (const win of browserWindows()) observeWindow(win);
}

async function waitForSessionStore(): Promise<void> {
  try {
    const { SessionStore } = ChromeUtils.importESModule(
      "resource:///modules/sessionstore/SessionStore.sys.mjs",
    );
    await SessionStore.promiseInitialized;
  } catch {
    // SessionStore is absent in some embedding/test contexts; notifications can still run.
  }
}

interface OpenNotificationLike {
  close: () => void;
  getAttribute: (name: string) => string | null;
}

function closeStaleNotifications(): void {
  const now = new Date();
  for (const win of browserWindows()) {
    const box = win.gNotificationBox as
      | (NotificationBoxLike & { allNotifications?: OpenNotificationLike[] })
      | undefined;
    if (!box?.allNotifications) continue;
    for (const openNotification of box.allNotifications) {
      const value = openNotification.getAttribute("value");
      if (!value?.startsWith(NOTIFICATION_VALUE_PREFIX)) continue;
      const id = value.slice(NOTIFICATION_VALUE_PREFIX.length);
      const notification = activeNotifications.find((item) => item.id === id);
      const keep = notification !== undefined &&
        displayedRevisions.get(id) === notification.revision &&
        canPresentNow(notification, now);
      if (!keep) {
        displayedRevisions.delete(id);
        try {
          openNotification.close();
        } catch (error) {
          console.error(
            "[FloorpRemoteNotifications] failed to close stale notification",
            error,
          );
        }
      }
    }
  }
}

async function runCheck(): Promise<void> {
  if (checkRunning || !prefBool(ENABLED_PREF, true)) return;
  checkRunning = true;
  try {
    const feed = await loadVerifiedFeed();
    if (!feed) return;
    usesProtonCustomTheme = await detectProtonCustomTheme();
    activeNotifications = feed.notifications;
    Services.prefs.setStringPref(LAST_CHECK_PREF, new Date().toISOString());
    closeStaleNotifications();
    for (const win of browserWindows()) await presentMatchingInWindow(win);
  } catch (error) {
    console.error("[FloorpRemoteNotifications] check failed", error);
  } finally {
    checkRunning = false;
  }
}

function scheduleChecks(): void {
  const initialDelay = Math.max(0, prefInt(INITIAL_DELAY_PREF, 2500));
  const intervalHours = Math.max(1, prefInt(INTERVAL_PREF, 6));
  const run = () => {
    runCheck().finally(() => {
      setTimeout(run, intervalHours * 60 * 60 * 1000);
    });
  };
  setTimeout(run, initialDelay);
}

export const FloorpRemoteNotificationService = {
  async init(): Promise<void> {
    if (initialized) return;
    initialized = true;
    installWindowObserver();
    await waitForSessionStore();
    scheduleChecks();
  },
  checkNow(): Promise<void> {
    return runCheck();
  },
} as const;
