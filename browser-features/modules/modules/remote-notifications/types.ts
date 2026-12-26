// SPDX-License-Identifier: MPL-2.0

export type RemoteNotificationPriority = "info" | "warning" | "critical";
export type SnapshotNotificationChannel = "daylight" | "starlight";
export type RemoteNotificationPrefType = "bool" | "int" | "string";
export type RemoteNotificationPrefOp =
  | "eq"
  | "ne"
  | "in"
  | "contains"
  | "gt"
  | "gte"
  | "lt"
  | "lte";

export interface RemoteNotificationPrefCondition {
  name: string;
  type: RemoteNotificationPrefType;
  op: RemoteNotificationPrefOp;
  value: unknown;
}

export interface RemoteNotificationVersionRange {
  min?: string;
  max?: string;
}

export interface RemoteNotificationTargeting {
  appVersion?: RemoteNotificationVersionRange;
  firefoxVersion?: RemoteNotificationVersionRange;
  os?: string[];
  locales?: string[];
  designInterfaces?: string[];
  protonCustomThemes?: boolean;
  prefs?: RemoteNotificationPrefCondition[];
}

export interface RemoteNotificationFrequency {
  once?: boolean;
  maxImpressions?: number;
  cooldownHours?: number;
}

export interface RemoteNotificationAction {
  type: "openUrl";
  url: string;
}

export interface RemoteNotificationButton {
  id: string;
  label: string;
  action: RemoteNotificationAction;
}

export interface RemoteNotificationContent {
  message: string;
  buttons?: RemoteNotificationButton[];
}

export interface RemoteNotification {
  id: string;
  revision: number;
  priority: RemoteNotificationPriority;
  startAt?: string;
  endAt?: string;
  targeting?: RemoteNotificationTargeting;
  frequency?: RemoteNotificationFrequency;
  fallbackLocale?: string;
  content: Record<string, RemoteNotificationContent>;
}

export interface RemoteNotificationFeed {
  schemaVersion: 1 | 2;
  generatedAt: string;
  notifications: RemoteNotification[];
}

export interface RemoteNotificationHistoryEntry {
  revision: number;
  impressions: number;
  firstShownAt: string;
  lastShownAt: string;
  dismissedAt?: string;
  actionedAt?: string;
}

export type RemoteNotificationHistory = Record<
  string,
  RemoteNotificationHistoryEntry
>;

export interface RemoteNotificationContext {
  now: Date;
  channel?: SnapshotNotificationChannel;
  compareGeckoVersions?: (left: string, right: string) => number;
  appVersion: string;
  firefoxVersion: string;
  os: string;
  locales: string[];
  designInterface: string | null;
  usesProtonCustomTheme: boolean;
  getPref: (name: string, type: RemoteNotificationPrefType) => unknown;
}
