// SPDX-License-Identifier: MPL-2.0

import { CONTEXT_MENU_AFTER_MOUSEUP_PREF } from "./context-menu-policy.ts";

type ExtensionSetting = {
  id?: string;
  value?: unknown;
} | null;

type ExtensionPreferencesManagerLike = {
  ExtensionPreferencesManager: {
    getSetting(name: string): Promise<ExtensionSetting>;
  };
};

type MaterializePrefs = Pick<
  nsIPrefBranch,
  "prefHasUserValue" | "prefIsLocked" | "setBoolPref"
>;

/**
 * Return whether an enabled extension currently owns mouseup timing. Null means
 * ownership could not be inspected and must not be treated as either answer.
 */
export async function hasExtensionControlledMouseUp(): Promise<boolean | null> {
  try {
    const { ExtensionPreferencesManager } = ChromeUtils.importESModule(
      "resource://gre/modules/ExtensionPreferencesManager.sys.mjs",
    ) as ExtensionPreferencesManagerLike;
    const setting = await ExtensionPreferencesManager.getSetting(
      "contextMenuShowEvent",
    );
    return typeof setting?.id === "string" && setting.value === "mouseup";
  } catch (error) {
    console.error(
      "[MouseGestureService] Failed to inspect extension menu timing ownership:",
      error,
    );
    return null;
  }
}

export interface MaterializeExtensionControlOptions {
  os?: string;
  prefs?: MaterializePrefs;
  hasExtensionControl?: () => Promise<boolean | null>;
  skipIfNoSettingsFile?: boolean;
}

/**
 * Materialize active extension-owned mouseup timing in the user branch.
 *
 * Firefox's extension preference manager skips that write when Floorp's
 * release-timing default already matches the requested value. The user value is
 * still needed so the extension setting keeps winning after Floorp lowers its
 * default when Floorp gestures are disabled. When the extension is removed,
 * its preference manager clears this value as part of its normal cleanup.
 */
export async function materializeExtensionControlledMouseUp({
  os = Services.appinfo.OS,
  prefs = Services.prefs,
  hasExtensionControl = hasExtensionControlledMouseUp,
  skipIfNoSettingsFile = false,
}: MaterializeExtensionControlOptions = {}): Promise<boolean> {
  if (os === "WINNT") return false;

  const pref = CONTEXT_MENU_AFTER_MOUSEUP_PREF;
  try {
    if (skipIfNoSettingsFile) {
      const settingsPath = PathUtils.join(
        PathUtils.profileDir,
        "extension-settings.json",
      );
      if (!(await IOUtils.exists(settingsPath))) return false;
    }
    if (prefs.prefIsLocked(pref) || prefs.prefHasUserValue(pref)) return false;
    if ((await hasExtensionControl()) !== true) return false;

    // The asynchronous ownership lookup can yield while the user or extension
    // changes the pref. Never overwrite a value that appeared meanwhile.
    if (prefs.prefIsLocked(pref) || prefs.prefHasUserValue(pref)) return false;
    prefs.setBoolPref(pref, true);
    // The pref service can collapse a write that equals the current default.
    // Report success only when an independent user value really exists.
    return prefs.prefHasUserValue(pref);
  } catch (error) {
    console.error(
      "[MouseGestureService] Failed to preserve extension menu timing:",
      error,
    );
    return false;
  }
}
