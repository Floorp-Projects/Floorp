/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import * as t from "io-ts";

/* Home */
export const zAccountInfo = t.type({
  uid: t.union([t.string, t.undefined]),
  email: t.union([t.string, t.undefined]),
  status: t.string,
  displayName: t.union([t.string, t.undefined]),
  avatarURL: t.union([t.string, t.undefined]),
  avatarIsDefault: t.union([t.boolean, t.undefined]),
  syncEnabled: t.union([t.boolean, t.undefined]),
  hasSyncKeys: t.union([t.boolean, t.undefined]),
  lastSync: t.union([t.string, t.undefined]),
  syncing: t.union([t.boolean, t.undefined]),
});

export interface HomeData {
  accountName: string | null;
  accountImage: string;
}

export type AccountInfo = t.TypeOf<typeof zAccountInfo>;

/* Tab & Appearance */
// Note: For io-ts, we need to access the codec's props directly
// This is a simplified version - full implementation would need proper type extraction
export const zDesignFormData = t.type({
  // Global
  design: t.union([
    t.literal("fluerial"),
    t.literal("lepton"),
    t.literal("photon"),
    t.literal("protonfix"),
    t.literal("proton"),
  ]),
  faviconColor: t.boolean,

  // Tab Bar
  style: t.union([
    t.literal("horizontal"),
    t.literal("vertical"),
    t.literal("multirow"),
  ]),
  position: t.union([
    t.literal("hide-horizontal-tabbar"),
    t.literal("optimise-to-vertical-tabbar"),
    t.literal("bottom-of-navigation-toolbar"),
    t.literal("bottom-of-window"),
    t.literal("default"),
  ]),
  maxRow: t.number,
  maxRowEnabled: t.boolean,

  // Tab
  tabOpenPosition: t.number,
  tabMinHeight: t.number,
  tabMinWidth: t.number,
  tabPinTitle: t.boolean,
  tabScroll: t.boolean,
  tabScrollReverse: t.boolean,
  tabScrollWrap: t.boolean,
  tabDoubleClickToClose: t.boolean,
  tabDragToSplitCreate: t.boolean,

  // UI customization
  navbarPosition: t.union([t.literal("top"), t.literal("bottom")]),
  searchBarTop: t.boolean,
  disableFullscreenNotification: t.boolean,
  deleteBrowserBorder: t.boolean,
  optimizeForTreeStyleTab: t.boolean,
  hideForwardBackwardButton: t.boolean,
  stgLikeWorkspaces: t.boolean,
  multirowTabNewtabInside: t.boolean,
  disableFloorpStart: t.boolean,
  bookmarkBarFocusExpand: t.boolean,
  bookmarkBarPosition: t.union([t.literal("top"), t.literal("bottom")]),
  disableQRCodeButton: t.boolean,
});

export type DesignFormData = t.TypeOf<typeof zDesignFormData>;

/* Workspaces */
export const zWorkspacesFormData = t.type({
  enabled: t.boolean,
  manageOnBms: t.boolean,
  showWorkspaceNameOnToolbar: t.boolean,
  closePopupAfterClick: t.boolean,
  exitOnLastTabClose: t.boolean,
});

export type WorkspacesFormData = t.TypeOf<typeof zWorkspacesFormData>;

/* Backup */
export const zBackupSettingsFormData = t.type({
  enabled: t.boolean,
  intervalMinutes: t.number,
  retentionDays: t.number,
});

export type BackupSettingsFormData = t.TypeOf<typeof zBackupSettingsFormData>;

/* Command Palette */
export const zCommandPaletteFormData = t.type({
  enabled: t.boolean,
  width: t.number,
  maxHeight: t.number,
  offsetTop: t.number,
  horizontalAlign: t.keyof({ center: null, left: null, right: null }),
  fontSize: t.number,
  showTabs: t.boolean,
  showHistory: t.boolean,
  showBookmarks: t.boolean,
  categoryPriority: t.array(t.string),
  maxResultsPerCategory: t.number,
  maxBookmarkSuggestions: t.number,
  maxHistorySuggestions: t.number,
  maxTabsResults: t.number,
});

export type CommandPaletteFormData = t.TypeOf<typeof zCommandPaletteFormData>;

/* About */
export type ConstantsData = {
  MOZ_APP_VERSION: string;
  MOZ_APP_VERSION_DISPLAY: string;
  MOZ_OFFICIAL_BRANDING: boolean;
};

/* Accounts */
export const zAccountsFormData = t.type({
  accountInfo: zAccountInfo,
  accountImage: t.string,
  profileDir: t.string,
  profileName: t.string,
});

export type AccountsFormData = t.TypeOf<typeof zAccountsFormData>;

/* Panel Sidebar */
export const zPanelSidebarFormData = t.type({
  enabled: t.boolean,
  overlay: t.boolean,
  openOnHover: t.boolean,
  autoUnload: t.boolean,
  position_start: t.boolean,
  displayed: t.boolean,
  webExtensionRunningEnabled: t.boolean,
  globalWidth: t.number,
});

export type PanelSidebarFormData = t.TypeOf<typeof zPanelSidebarFormData>;

/* Progressive Web App */
export const zProgressiveWebAppFormData = t.type({
  enabled: t.boolean,
  showToolbar: t.boolean,
});

export const zProgressiveWebAppObject = t.record(
  t.string,
  t.intersection([
    t.type({
      id: t.string,
      name: t.string,
      start_url: t.string,
      icon: t.string,
    }),
    t.partial({
      short_name: t.string,
      scope: t.string,
      userContextId: t.number,
    }),
  ]),
);

export type TProgressiveWebAppFormData = t.TypeOf<
  typeof zProgressiveWebAppFormData
>;
export type TProgressiveWebAppObject = t.TypeOf<
  typeof zProgressiveWebAppObject
>;

export type InstalledApp = TProgressiveWebAppObject[string];

/* Mouse Gesture */
export const zGestureDirection = t.union([
  t.literal("up"),
  t.literal("down"),
  t.literal("left"),
  t.literal("right"),
  t.literal("upRight"),
  t.literal("upLeft"),
  t.literal("downRight"),
  t.literal("downLeft"),
]);

export const zGestureAction = t.type({
  pattern: t.array(zGestureDirection),
  action: t.string,
});

export const zMouseGestureContextMenu = t.type({
  minDistance: t.number,
  preventionTimeout: t.number,
});

export const zRockerActions = t.type({
  leftRight: t.string,
  rightLeft: t.string,
});

export const zWheelActions = t.type({
  scrollUp: t.string,
  scrollDown: t.string,
});

export const zMouseGestureConfig = t.type({
  enabled: t.boolean,
  rockerGesturesEnabled: t.boolean,
  wheelGesturesEnabled: t.boolean,
  sensitivity: t.number,
  showTrail: t.boolean,
  showLabel: t.boolean,
  trailColor: t.string,
  trailWidth: t.number,
  contextMenu: zMouseGestureContextMenu,
  actions: t.array(zGestureAction),
  rockerActions: zRockerActions,
  wheelActions: zWheelActions,
});

export type GestureAction = t.TypeOf<typeof zGestureAction>;
export type MouseGestureConfig = t.TypeOf<typeof zMouseGestureConfig>;
export type GestureDirection = t.TypeOf<typeof zGestureDirection>;

export const zMouseGestureFormData = zMouseGestureConfig;
export type MouseGestureFormData = t.TypeOf<typeof zMouseGestureFormData>;

/* Keyboard Shortcut */
export const zShortcutModifiers = t.type({
  alt: t.boolean,
  ctrl: t.boolean,
  meta: t.boolean,
  shift: t.boolean,
});

export const zShortcutConfig = t.type({
  modifiers: zShortcutModifiers,
  key: t.string,
  action: t.string,
});

export const zShortcutList = t.array(zShortcutConfig);

export const zKeyboardShortcutConfig = t.type({
  schemaVersion: t.literal(3),
  enabled: t.boolean,
  shortcuts: t.record(t.string, zShortcutList),
});

export type ShortcutModifiers = t.TypeOf<typeof zShortcutModifiers>;
export type ShortcutConfig = t.TypeOf<typeof zShortcutConfig>;
export type KeyboardShortcutConfig = t.TypeOf<typeof zKeyboardShortcutConfig>;

export interface KeyboardShortcutActionDefinition {
  id: string;
  translationKey: string;
}

export interface KeyboardShortcutActionOption {
  id: string;
  name: string;
}

export const KEYBOARD_SHORTCUT_SCHEMA_VERSION = 3 as const;
export const ZEN_MODE_ACTION = "floorp-toggle-zen-mode";

function isKeyboardShortcutRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createDefaultKeyboardShortcutConfig(
  enabled: boolean,
  platform: string,
): KeyboardShortcutConfig {
  const isMac = platform === "macosx";

  return {
    schemaVersion: KEYBOARD_SHORTCUT_SCHEMA_VERSION,
    enabled,
    shortcuts: {
      "floorp-toggle-command-palette": [{
        key: "F2",
        modifiers: { alt: false, ctrl: false, meta: false, shift: false },
        action: "floorp-toggle-command-palette",
      }],
      [ZEN_MODE_ACTION]: [{
        key: "KeyZ",
        modifiers: {
          alt: true,
          ctrl: !isMac,
          meta: isMac,
          shift: false,
        },
        action: ZEN_MODE_ACTION,
      }],
    },
  };
}

function isShortcutShape(value: unknown): value is ShortcutConfig {
  if (!isKeyboardShortcutRecord(value)) return false;
  return typeof value.key === "string" &&
    isKeyboardShortcutRecord(value.modifiers) &&
    typeof value.modifiers.alt === "boolean" &&
    typeof value.modifiers.ctrl === "boolean" &&
    typeof value.modifiers.meta === "boolean" &&
    typeof value.modifiers.shift === "boolean" &&
    typeof value.action === "string";
}

function shortcutSignature(shortcut: ShortcutConfig): string {
  const key = shortcut.key.replace(/^(Key|Digit)/, "").toUpperCase();
  return JSON.stringify([shortcut.modifiers, key]);
}

function normalizeShortcutBindings(
  value: unknown,
  actionId: string,
): ShortcutConfig[] {
  const candidates = Array.isArray(value) ? value : [value];
  const normalized: ShortcutConfig[] = [];
  const seen = new Set<string>();

  for (const candidate of candidates) {
    if (!isShortcutShape(candidate)) continue;
    const shortcut: ShortcutConfig = {
      key: candidate.key,
      modifiers: {
        alt: candidate.modifiers.alt,
        ctrl: candidate.modifiers.ctrl,
        meta: candidate.modifiers.meta,
        shift: candidate.modifiers.shift,
      },
      action: candidate.action === ZEN_MODE_ACTION ? ZEN_MODE_ACTION : actionId,
    };
    const signature = shortcutSignature(shortcut);
    if (seen.has(signature)) continue;
    seen.add(signature);
    normalized.push(shortcut);
  }

  return normalized;
}

export function migrateKeyboardShortcutConfig(
  value: unknown,
  enabled: boolean,
  platform: string,
): KeyboardShortcutConfig {
  const defaults = createDefaultKeyboardShortcutConfig(enabled, platform);
  const source = isKeyboardShortcutRecord(value) ? value : {};
  const sourceShortcuts = isKeyboardShortcutRecord(source.shortcuts)
    ? source.shortcuts as Record<string, unknown>
    : null;
  const shortcuts: Record<string, ShortcutConfig[]> = {};

  if (sourceShortcuts) {
    for (const [actionId, binding] of Object.entries(sourceShortcuts)) {
      const bindings = normalizeShortcutBindings(binding, actionId);
      if (bindings.length > 0) shortcuts[actionId] = bindings;
    }
  } else {
    for (const [actionId, bindings] of Object.entries(defaults.shortcuts)) {
      shortcuts[actionId] = [...bindings];
    }
  }

  const isPreV2Config = typeof source.schemaVersion !== "number" ||
    source.schemaVersion < 2;
  if (
    isPreV2Config &&
    !Object.values(shortcuts).some((bindings) =>
      bindings.some((shortcut) => shortcut.action === ZEN_MODE_ACTION)
    )
  ) {
    shortcuts[ZEN_MODE_ACTION] = [...defaults.shortcuts[ZEN_MODE_ACTION]];
  }

  return {
    ...source,
    schemaVersion: KEYBOARD_SHORTCUT_SCHEMA_VERSION,
    enabled,
    shortcuts,
  } as KeyboardShortcutConfig;
}

export function parseKeyboardShortcutConfig(
  value: string | null,
  enabled: boolean,
  platform: string,
): KeyboardShortcutConfig {
  if (!value) {
    return createDefaultKeyboardShortcutConfig(enabled, platform);
  }

  try {
    return migrateKeyboardShortcutConfig(JSON.parse(value), enabled, platform);
  } catch (error) {
    console.error("Failed to parse configuration", error);
    return createDefaultKeyboardShortcutConfig(enabled, platform);
  }
}

export function serializeKeyboardShortcutConfig(
  config: KeyboardShortcutConfig,
): string {
  const normalized = {
    ...config,
    schemaVersion: KEYBOARD_SHORTCUT_SCHEMA_VERSION,
  };
  const { enabled: _, ...configWithoutEnabled } = normalized;
  return JSON.stringify(configWithoutEnabled);
}

export function getRecordedShortcutCode(
  event: Pick<KeyboardEvent, "code" | "repeat" | "getModifierState">,
): string | null {
  if (event.repeat || event.getModifierState("AltGraph")) {
    return null;
  }

  if (
    event.code.startsWith("Alt") ||
    event.code.startsWith("Control") ||
    event.code.startsWith("Meta") ||
    event.code.startsWith("Shift")
  ) {
    return null;
  }

  return event.code || null;
}

export const zKeyboardShortcutFormData = zKeyboardShortcutConfig;
export type KeyboardShortcutFormData = t.TypeOf<
  typeof zKeyboardShortcutFormData
>;
