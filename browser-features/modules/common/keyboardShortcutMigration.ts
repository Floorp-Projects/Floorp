// SPDX-License-Identifier: MPL-2.0

export const KEYBOARD_SHORTCUT_SCHEMA_VERSION = 3 as const;
export const ZEN_MODE_ACTION = "floorp-toggle-zen-mode";

export interface KeyboardShortcutModifiers {
  alt: boolean;
  ctrl: boolean;
  meta: boolean;
  shift: boolean;
}

export interface KeyboardShortcutBinding {
  key: string;
  modifiers: KeyboardShortcutModifiers;
  action: string;
}

export interface KeyboardShortcutMigrationConfig {
  schemaVersion: typeof KEYBOARD_SHORTCUT_SCHEMA_VERSION;
  enabled: boolean;
  shortcuts: Record<string, KeyboardShortcutBinding[]>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isShortcutShape(
  value: unknown,
): value is KeyboardShortcutBinding {
  if (!isRecord(value)) return false;
  return typeof value.key === "string" &&
    isRecord(value.modifiers) &&
    typeof value.modifiers.alt === "boolean" &&
    typeof value.modifiers.ctrl === "boolean" &&
    typeof value.modifiers.meta === "boolean" &&
    typeof value.modifiers.shift === "boolean" &&
    typeof value.action === "string";
}

function shortcutSignature(shortcut: KeyboardShortcutBinding): string {
  const key = shortcut.key.replace(/^(Key|Digit)/, "").toUpperCase();
  return JSON.stringify([shortcut.modifiers, key]);
}

/** Normalize one action's object-or-array binding list without duplicates. */
export function normalizeKeyboardShortcutBindings(
  value: unknown,
  actionId: string,
): KeyboardShortcutBinding[] {
  const candidates = Array.isArray(value) ? value : [value];
  const normalized: KeyboardShortcutBinding[] = [];
  const seen = new Set<string>();

  for (const candidate of candidates) {
    if (!isShortcutShape(candidate)) continue;
    const shortcut: KeyboardShortcutBinding = {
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

/**
 * Shared schema-v3 migration used by both the chrome runtime and the settings
 * page. Chrome preserves a stored enabled flag, while settings passes
 * `preserveEnabled: false` because its enabled state lives in a separate pref.
 */
export function migrateKeyboardShortcutConfigToV3(
  value: unknown,
  defaults: Pick<KeyboardShortcutMigrationConfig, "enabled" | "shortcuts">,
  options: { preserveEnabled: boolean },
): KeyboardShortcutMigrationConfig {
  const source = isRecord(value) ? value : {};
  const sourceShortcuts = isRecord(source.shortcuts)
    ? source.shortcuts as Record<string, unknown>
    : null;
  const shortcuts: Record<string, KeyboardShortcutBinding[]> = {};

  if (sourceShortcuts) {
    for (const [actionId, binding] of Object.entries(sourceShortcuts)) {
      const bindings = normalizeKeyboardShortcutBindings(binding, actionId);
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
    enabled: options.preserveEnabled && typeof source.enabled === "boolean"
      ? source.enabled
      : defaults.enabled,
    shortcuts,
  } as KeyboardShortcutMigrationConfig;
}
