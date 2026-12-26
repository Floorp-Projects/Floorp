// SPDX-License-Identifier: MPL-2.0

import { MOUSE_GESTURE_ENABLED_PREF } from "./config.ts";
import { hasExtensionControlledMouseUp } from "./context-menu-extension-control.ts";
import {
  CONTEXT_MENU_AFTER_MOUSEUP_PREF,
  CONTEXT_MENU_TIMING_USER_BACKUP_PREF,
} from "./context-menu-policy.ts";

export const CONTEXT_MENU_TIMING_MIGRATION_PREF =
  "floorp.mousegesture.context_menu_timing_migration";

const MIGRATION_VERSION = 1;

type MigrationPrefs = Pick<
  nsIPrefBranch,
  | "clearUserPref"
  | "getBoolPref"
  | "getIntPref"
  | "prefHasUserValue"
  | "prefIsLocked"
  | "setIntPref"
>;

export interface ContextMenuMigrationOptions {
  os?: string;
  prefs?: MigrationPrefs;
  isGestureEnabled?: () => boolean;
  hasExtensionControl?: () => Promise<boolean | null>;
  hasDefaultReleaseTiming?: () => boolean;
}

/**
 * Remove the user value that older Floorp versions wrote while gestures were
 * enabled. Explicit user and extension-owned values must survive; preference
 * history does not record who wrote a value, so the migration only clears
 * the narrow enabled-gesture state. The caller runs this after the service has
 * put release timing in the default branch, so removing the user value does
 * not change the current effective behavior.
 *
 * Returns whether a user value was cleared.
 */
export async function migrateLegacyContextMenuTimingUserPref({
  os = Services.appinfo.OS,
  prefs = Services.prefs,
  isGestureEnabled = () => prefs.getBoolPref(MOUSE_GESTURE_ENABLED_PREF, false),
  hasExtensionControl = hasExtensionControlledMouseUp,
  hasDefaultReleaseTiming,
}: ContextMenuMigrationOptions = {}): Promise<boolean> {
  const pref = CONTEXT_MENU_AFTER_MOUSEUP_PREF;
  const defaultReleaseTiming = hasDefaultReleaseTiming ??
    (() => Services.prefs.getDefaultBranch("").getBoolPref(pref, false));
  try {
    if (
      prefs.getIntPref(CONTEXT_MENU_TIMING_MIGRATION_PREF, 0) >=
        MIGRATION_VERSION
    ) {
      return false;
    }

    if (os === "WINNT") {
      prefs.setIntPref(CONTEXT_MENU_TIMING_MIGRATION_PREF, MIGRATION_VERSION);
      return false;
    }

    // A locked value is policy-owned. Leave both the value and the incomplete
    // migration state alone so unlocking policy cannot reveal a stale write.
    if (prefs.prefIsLocked(pref)) return false;

    let shouldClear = false;
    if (
      isGestureEnabled() &&
      prefs.prefHasUserValue(pref) &&
      prefs.getBoolPref(pref, false)
    ) {
      // Without the release-timing default, clearing the user value would change
      // current behavior. Leave the migration incomplete so a later startup can
      // retry after the service successfully establishes that default.
      if (!defaultReleaseTiming()) return false;
      const extensionControl = await hasExtensionControl();
      if (extensionControl === null) return false;
      shouldClear = !extensionControl;
    }

    // Recheck immediately before the only destructive operation. The async
    // extension-ownership check can yield while the user changes settings.
    if (shouldClear && !defaultReleaseTiming()) return false;
    if (
      shouldClear &&
      !prefs.prefIsLocked(pref) &&
      isGestureEnabled() &&
      prefs.prefHasUserValue(pref) &&
      prefs.getBoolPref(pref, false)
    ) {
      prefs.clearUserPref(pref);
      prefs.clearUserPref(CONTEXT_MENU_TIMING_USER_BACKUP_PREF);
      prefs.setIntPref(CONTEXT_MENU_TIMING_MIGRATION_PREF, MIGRATION_VERSION);
      return true;
    }

    if (!prefs.prefIsLocked(pref)) {
      prefs.setIntPref(CONTEXT_MENU_TIMING_MIGRATION_PREF, MIGRATION_VERSION);
    }
    return false;
  } catch (error) {
    console.error(
      "[MouseGestureService] Failed to migrate native menu timing:",
      error,
    );
    return false;
  }
}
