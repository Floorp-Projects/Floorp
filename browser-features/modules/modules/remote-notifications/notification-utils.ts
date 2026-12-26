// SPDX-License-Identifier: MPL-2.0

import type {
  RemoteNotification,
  RemoteNotificationContent,
  RemoteNotificationContext,
  RemoteNotificationFeed,
  RemoteNotificationHistory,
  RemoteNotificationHistoryEntry,
  RemoteNotificationPrefCondition,
  RemoteNotificationTargeting,
  RemoteNotificationVersionRange,
  SnapshotNotificationChannel,
} from "./types.ts";
import {
  compareMachineVersions,
  parseMachineVersion,
} from "../../common/channel-machine-version.ts";

export function notificationFeedUrl(
  channel?: SnapshotNotificationChannel,
): string {
  const path = channel ? `v2/${channel}` : "v1";
  return `https://updates.floorp.app/notifications/${path}/notifications.json`;
}

function isGeckoVersion(version: string): boolean {
  return /^(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){1,2}(?:b[1-9][0-9]*)?$/u
    .exec(version)?.[0] === version;
}

function validSnapshotBounds(
  targeting: RemoteNotificationTargeting,
  channel: SnapshotNotificationChannel,
): boolean {
  const { appVersion, firefoxVersion } = targeting;
  const min = appVersion?.min === undefined
    ? null
    : parseMachineVersion(appVersion.min);
  const max = appVersion?.max === undefined
    ? null
    : parseMachineVersion(appVersion.max);
  if (
    (appVersion?.min !== undefined && min?.channel !== channel) ||
    (appVersion?.max !== undefined && max?.channel !== channel) ||
    (min && max && compareMachineVersions(min, max).comparison === -1)
  ) return false;
  return [firefoxVersion?.min, firefoxVersion?.max].every((bound) =>
    bound === undefined || isGeckoVersion(bound)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

const ISO_WITH_OFFSET_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;

function isValidDate(value: string): boolean {
  if (!ISO_WITH_OFFSET_RE.test(value)) return false;
  return !Number.isNaN(new Date(value).getTime());
}

export function isAllowedActionUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === "https:") {
      return url.hostname === "floorp.app" ||
        url.hostname.endsWith(".floorp.app");
    }
    return url.protocol === "about:" &&
      ["hub", "preferences"].some((page) =>
        value === `about:${page}` || value.startsWith(`about:${page}#`) ||
        value.startsWith(`about:${page}?`)
      );
  } catch {
    return false;
  }
}

function validateTargeting(value: unknown): RemoteNotificationTargeting | null {
  if (!isRecord(value)) return null;
  const result: RemoteNotificationTargeting = {};
  for (const key of ["os", "locales", "designInterfaces"] as const) {
    const list = value[key];
    if (list !== undefined) {
      if (
        !Array.isArray(list) || list.some((item) => !isNonEmptyString(item))
      ) return null;
      result[key] = list as string[];
    }
  }
  for (const key of ["appVersion", "firefoxVersion"] as const) {
    const range = value[key];
    if (range !== undefined) {
      if (!isRecord(range)) return null;
      if (
        (range.min !== undefined && typeof range.min !== "string") ||
        (range.max !== undefined && typeof range.max !== "string")
      ) return null;
      result[key] = {
        min: range.min as string | undefined,
        max: range.max as string | undefined,
      };
    }
  }
  if (value.protonCustomThemes !== undefined) {
    if (typeof value.protonCustomThemes !== "boolean") return null;
    result.protonCustomThemes = value.protonCustomThemes;
  }
  if (value.prefs !== undefined) {
    if (!Array.isArray(value.prefs)) return null;
    const prefs: RemoteNotificationPrefCondition[] = [];
    for (const condition of value.prefs) {
      if (!isRecord(condition) || !isNonEmptyString(condition.name)) {
        return null;
      }
      if (
        typeof condition.type !== "string" ||
        !["bool", "int", "string"].includes(condition.type)
      ) {
        return null;
      }
      if (
        typeof condition.op !== "string" ||
        !["eq", "ne", "in", "contains", "gt", "gte", "lt", "lte"].includes(
          condition.op,
        )
      ) return null;
      if (!("value" in condition)) return null;
      const cv = condition.value;
      const matchesDeclaredType = (v: unknown): boolean =>
        (condition.type === "bool" && typeof v === "boolean") ||
        (condition.type === "int" && typeof v === "number" &&
          Number.isInteger(v as number)) ||
        (condition.type === "string" && typeof v === "string");
      if (
        condition.op === "in"
          ? !(Array.isArray(cv) && cv.every(matchesDeclaredType))
          : !matchesDeclaredType(cv)
      ) return null;
      if (
        ["gt", "gte", "lt", "lte"].includes(condition.op) &&
        condition.type !== "int"
      ) return null;
      if (condition.op === "contains" && condition.type !== "string") {
        return null;
      }
      prefs.push(condition as unknown as RemoteNotificationPrefCondition);
    }
    result.prefs = prefs;
  }
  return result;
}

export function validateNotificationFeed(
  value: unknown,
  channel?: SnapshotNotificationChannel,
): RemoteNotificationFeed | null {
  const schemaVersion = channel ? 2 : 1;
  if (
    !isRecord(value) || value.schemaVersion !== schemaVersion ||
    (channel !== undefined && value.channel !== channel) ||
    !isNonEmptyString(value.generatedAt) || !isValidDate(value.generatedAt) ||
    !Array.isArray(value.notifications)
  ) return null;
  const notifications: RemoteNotification[] = [];
  const ids = new Set<string>();
  for (const item of value.notifications) {
    if (
      !isRecord(item) || !isNonEmptyString(item.id) ||
      !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(item.id) || ids.has(item.id)
    ) return null;
    ids.add(item.id);
    if (!Number.isSafeInteger(item.revision) || (item.revision as number) < 1) {
      return null;
    }
    if (
      typeof item.priority !== "string" ||
      !["info", "warning", "critical"].includes(item.priority)
    ) {
      return null;
    }
    if (
      (item.startAt !== undefined &&
        (typeof item.startAt !== "string" || !isValidDate(item.startAt))) ||
      (item.endAt !== undefined &&
        (typeof item.endAt !== "string" || !isValidDate(item.endAt)))
    ) return null;
    if (
      typeof item.startAt === "string" && typeof item.endAt === "string" &&
      new Date(item.startAt) >= new Date(item.endAt)
    ) return null;
    if (!isRecord(item.content) || Object.keys(item.content).length === 0) {
      return null;
    }
    const content: Record<string, RemoteNotificationContent> = {};
    for (const [locale, localizedValue] of Object.entries(item.content)) {
      if (
        !isRecord(localizedValue) ||
        typeof localizedValue.message !== "string" ||
        localizedValue.message.length < 10 ||
        localizedValue.message.length > 500
      ) return null;
      const localized: RemoteNotificationContent = {
        message: localizedValue.message,
      };
      if (localizedValue.buttons !== undefined) {
        if (
          !Array.isArray(localizedValue.buttons) ||
          localizedValue.buttons.length > 2
        ) return null;
        localized.buttons = [];
        for (const buttonValue of localizedValue.buttons) {
          if (
            !isRecord(buttonValue) || !isNonEmptyString(buttonValue.id) ||
            !/^[a-z0-9._-]{1,64}$/i.test(buttonValue.id) ||
            typeof buttonValue.label !== "string" ||
            buttonValue.label.length === 0 || buttonValue.label.length > 80 ||
            !isRecord(buttonValue.action)
          ) return null;
          if (
            buttonValue.action.type !== "openUrl" ||
            typeof buttonValue.action.url !== "string" ||
            !isAllowedActionUrl(buttonValue.action.url)
          ) return null;
          localized.buttons.push({
            id: buttonValue.id,
            label: buttonValue.label,
            action: { type: "openUrl", url: buttonValue.action.url },
          });
        }
      }
      content[locale] = localized;
    }
    const notification: RemoteNotification = {
      id: item.id,
      revision: item.revision as number,
      priority: item.priority as RemoteNotification["priority"],
      content,
    };
    if (typeof item.startAt === "string") notification.startAt = item.startAt;
    if (typeof item.endAt === "string") notification.endAt = item.endAt;
    if (isNonEmptyString(item.fallbackLocale)) {
      notification.fallbackLocale = item.fallbackLocale;
    }
    if (item.targeting !== undefined) {
      const targeting = validateTargeting(item.targeting);
      if (!targeting || (channel && !validSnapshotBounds(targeting, channel))) {
        return null;
      }
      notification.targeting = targeting;
    }
    if (item.frequency !== undefined) {
      if (!isRecord(item.frequency)) return null;
      if (
        (item.frequency.once !== undefined &&
          typeof item.frequency.once !== "boolean") ||
        (item.frequency.maxImpressions !== undefined &&
          (typeof item.frequency.maxImpressions !== "number" ||
            !Number.isFinite(item.frequency.maxImpressions) ||
            item.frequency.maxImpressions < 0)) ||
        (item.frequency.cooldownHours !== undefined &&
          (typeof item.frequency.cooldownHours !== "number" ||
            !Number.isFinite(item.frequency.cooldownHours) ||
            item.frequency.cooldownHours < 0))
      ) return null;
      notification.frequency = {
        once: item.frequency.once as boolean | undefined,
        maxImpressions: item.frequency.maxImpressions as number | undefined,
        cooldownHours: item.frequency.cooldownHours as number | undefined,
      };
    }
    notifications.push(notification);
  }
  return { schemaVersion, generatedAt: value.generatedAt, notifications };
}

export function compareVersions(left: string, right: string): number {
  const parse = (version: string) =>
    version.split(/[.-]/).map((part) => {
      const numeric = Number.parseInt(part, 10);
      return Number.isNaN(numeric) ? 0 : numeric;
    });
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

function inVersionRange(
  version: string,
  range?: RemoteNotificationVersionRange,
  compare = compareVersions,
): boolean {
  if (!range) return true;
  if (range.min && compare(version, range.min) < 0) return false;
  if (range.max && compare(version, range.max) > 0) return false;
  return true;
}

function matchesSnapshotVersions(
  context: RemoteNotificationContext,
  targeting: RemoteNotificationTargeting,
): boolean {
  const local = parseMachineVersion(context.appVersion);
  if (
    !local || !context.channel || local.channel !== context.channel ||
    !validSnapshotBounds(targeting, context.channel)
  ) return false;
  const { appVersion, firefoxVersion } = targeting;
  if (
    appVersion?.min &&
    compareMachineVersions(parseMachineVersion(appVersion.min), local)
        .comparison === -1
  ) {
    return false;
  }
  if (
    appVersion?.max &&
    compareMachineVersions(local, parseMachineVersion(appVersion.max))
        .comparison === -1
  ) {
    return false;
  }
  return !firefoxVersion ||
    (!!context.compareGeckoVersions && isGeckoVersion(context.firefoxVersion) &&
      inVersionRange(
        context.firefoxVersion,
        firefoxVersion,
        context.compareGeckoVersions,
      ));
}

function localeMatches(target: string, locales: string[]): boolean {
  const wanted = target.toLowerCase();
  return locales.some((locale) => {
    const actual = locale.toLowerCase();
    // Match when either tag refines the other at a hyphen boundary:
    // a pt campaign reaches pt-PT users and vice versa, zh-Hant reaches
    // zh-Hant-TW, but pt-BR never reaches pt-PT.
    return actual === wanted || actual.startsWith(`${wanted}-`) ||
      wanted.startsWith(`${actual}-`);
  });
}

function comparePrimitive(
  actual: unknown,
  condition: RemoteNotificationPrefCondition,
): boolean {
  switch (condition.op) {
    case "eq":
      return actual === condition.value;
    case "ne":
      if (actual === undefined) return false;
      return actual !== condition.value;
    case "in":
      return Array.isArray(condition.value) && condition.value.includes(actual);
    case "contains":
      return typeof actual === "string" &&
        typeof condition.value === "string" && actual.includes(condition.value);
    case "gt":
      return typeof actual === "number" &&
        typeof condition.value === "number" && actual > condition.value;
    case "gte":
      return typeof actual === "number" &&
        typeof condition.value === "number" && actual >= condition.value;
    case "lt":
      return typeof actual === "number" &&
        typeof condition.value === "number" && actual < condition.value;
    case "lte":
      return typeof actual === "number" &&
        typeof condition.value === "number" && actual <= condition.value;
  }
}

export function isNotificationActive(
  notification: RemoteNotification,
  now: Date,
): boolean {
  if (notification.startAt && now < new Date(notification.startAt)) {
    return false;
  }
  if (notification.endAt && now >= new Date(notification.endAt)) return false;
  return true;
}

export function evaluateTargeting(
  notification: RemoteNotification,
  context: RemoteNotificationContext,
): boolean {
  if (!isNotificationActive(notification, context.now)) return false;
  const targeting = notification.targeting ?? {};
  if (context.channel) {
    if (!matchesSnapshotVersions(context, targeting)) return false;
  } else if (
    !inVersionRange(context.appVersion, targeting.appVersion) ||
    !inVersionRange(context.firefoxVersion, targeting.firefoxVersion)
  ) return false;
  if (targeting.os && !targeting.os.includes(context.os)) return false;
  if (
    targeting.locales &&
    !targeting.locales.some((locale) => localeMatches(locale, context.locales))
  ) return false;
  if (
    targeting.designInterfaces &&
    (!context.designInterface ||
      !targeting.designInterfaces.includes(context.designInterface))
  ) return false;
  if (
    targeting.protonCustomThemes !== undefined &&
    targeting.protonCustomThemes !== context.usesProtonCustomTheme
  ) return false;
  if (targeting.prefs) {
    for (const condition of targeting.prefs) {
      if (
        !comparePrimitive(
          context.getPref(condition.name, condition.type),
          condition,
        )
      ) return false;
    }
  }
  return true;
}

export function resolveContent(
  notification: RemoteNotification,
  locales: string[],
): RemoteNotificationContent | null {
  const entries = Object.entries(notification.content);
  for (const locale of locales) {
    if (notification.content[locale]) return notification.content[locale];
    const language = locale.split("-")[0].toLowerCase();
    const found = entries.find(([key]) =>
      key.toLowerCase().split("-")[0] === language
    );
    if (found) return found[1];
  }
  if (
    notification.fallbackLocale &&
    notification.content[notification.fallbackLocale]
  ) return notification.content[notification.fallbackLocale];
  return notification.content["en-US"] ?? entries[0]?.[1] ?? null;
}

export function parseHistory(text: string | null): RemoteNotificationHistory {
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!isRecord(parsed)) return {};
    const result: RemoteNotificationHistory = {};
    for (const [id, entryValue] of Object.entries(parsed)) {
      if (
        !isRecord(entryValue) || typeof entryValue.revision !== "number" ||
        typeof entryValue.impressions !== "number" ||
        typeof entryValue.firstShownAt !== "string" ||
        typeof entryValue.lastShownAt !== "string"
      ) continue;
      result[id] = entryValue as unknown as RemoteNotificationHistoryEntry;
    }
    return result;
  } catch {
    return {};
  }
}

export function shouldShowWithHistory(
  notification: RemoteNotification,
  history: RemoteNotificationHistory,
  now: Date,
): boolean {
  const entry = history[notification.id];
  const frequency = notification.frequency ?? {};
  const maxImpressions = frequency.maxImpressions ??
    (frequency.once === false ? Number.POSITIVE_INFINITY : 1);
  if (maxImpressions <= 0) return false;
  const currentEntry = entry && entry.revision === notification.revision
    ? entry
    : undefined;
  if (currentEntry?.dismissedAt || currentEntry?.actionedAt) return false;
  const impressions = currentEntry ? currentEntry.impressions : 0;
  if (impressions >= maxImpressions) return false;
  if (
    impressions > 0 && entry && frequency.cooldownHours &&
    frequency.cooldownHours > 0
  ) {
    const cooldownMs = frequency.cooldownHours * 60 * 60 * 1000;
    if (now.getTime() - new Date(entry.lastShownAt).getTime() < cooldownMs) {
      return false;
    }
  }
  return true;
}

export function recordImpression(
  history: RemoteNotificationHistory,
  notification: RemoteNotification,
  now: Date,
): RemoteNotificationHistory {
  const iso = now.toISOString();
  const previous = history[notification.id];
  const entry: RemoteNotificationHistoryEntry =
    previous && previous.revision === notification.revision
      ? { ...previous, impressions: previous.impressions + 1, lastShownAt: iso }
      : {
        revision: notification.revision,
        impressions: 1,
        firstShownAt: iso,
        lastShownAt: iso,
      };
  return { ...history, [notification.id]: entry };
}

export function markHistoryField(
  history: RemoteNotificationHistory,
  notification: RemoteNotification,
  field: "dismissedAt" | "actionedAt",
  now: Date,
): RemoteNotificationHistory {
  const entry = history[notification.id];
  if (!entry || entry.revision !== notification.revision) return history;
  return {
    ...history,
    [notification.id]: { ...entry, [field]: now.toISOString() },
  };
}
