/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { KeyboardShortcutConfig, ShortcutConfig } from "./type.ts";
import { createDefaultConfig } from "./defaults.ts";
import {
  migrateKeyboardShortcutConfigToV3 as migrateSharedKeyboardShortcutConfigToV3,
  normalizeKeyboardShortcutBindings,
} from "#modules/common/keyboardShortcutMigration.ts";

const LEGACY_PREF = "floorp.browser.nora.csk.data";

interface LegacyModifiers {
  alt: boolean;
  ctrl: boolean;
  meta: boolean;
  shift: boolean;
}

interface LegacyShortcutConfig {
  key: string;
  modifiers: LegacyModifiers;
}

type LegacyConfig = Record<string, LegacyShortcutConfig>;

/**
 * Normalize the current JSON preference to schema version 3.
 *
 * Only schema-less/pre-v2 configurations receive the Zen shortcut. A v2 or v3
 * configuration without Zen is an intentional user deletion and is preserved.
 */
export function migrateConfigToV3(
  value: unknown,
  defaults: KeyboardShortcutConfig = createDefaultConfig(),
): KeyboardShortcutConfig {
  return migrateSharedKeyboardShortcutConfigToV3(
    value,
    {
      enabled: defaults.enabled ?? true,
      shortcuts: defaults.shortcuts,
    },
    { preserveEnabled: true },
  ) as KeyboardShortcutConfig;
}

export function migrateLegacyConfig(): KeyboardShortcutConfig | null {
  try {
    if (!Services.prefs.prefHasUserValue(LEGACY_PREF)) {
      return null;
    }

    const legacyData = JSON.parse(
      Services.prefs.getStringPref(LEGACY_PREF, "{}"),
    ) as LegacyConfig;

    const shortcuts: Record<string, ShortcutConfig[]> = {};
    for (const [action, config] of Object.entries(legacyData)) {
      if (typeof config === "object" && config !== null) {
        const bindings = normalizeKeyboardShortcutBindings({
          key: config.key,
          modifiers: config.modifiers,
          action,
        }, action);
        if (bindings.length > 0) shortcuts[action] = bindings;
      }
    }

    return {
      enabled: true,
      shortcuts,
    };
  } catch (e) {
    console.error("Failed to migrate legacy keyboard shortcut config:", e);
    return null;
  }
}

export function clearLegacyConfig() {
  try {
    if (Services.prefs.prefHasUserValue(LEGACY_PREF)) {
      Services.prefs.clearUserPref(LEGACY_PREF);
    }
  } catch (e) {
    console.error("Failed to clear legacy keyboard shortcut config:", e);
  }
}
