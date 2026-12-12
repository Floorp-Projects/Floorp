// SPDX-License-Identifier: MPL-2.0

export const CONTEXT_MENU_AFTER_MOUSEUP_PREF = "ui.context_menus.after_mouseup";

/**
 * Keep native menus behind mouseup so a drag can finish before they open.
 *
 * Floorp's requirement is only the default value. User and extension values
 * stay in the user branch and continue to override that default.
 */
export function handleContextMenuAfterMouseUp(
  enabled: boolean,
  os: string = Services.appinfo.OS,
  prefs: Pick<nsIPrefBranch, "prefIsLocked"> = Services.prefs,
  defaultPrefs: Pick<
    nsIPrefBranch,
    "getBoolPref" | "setBoolPref"
  > = Services.prefs.getDefaultBranch(""),
): void {
  // Windows always opens context menus on mouseup and ignores this pref.
  if (os === "WINNT") return;

  const pref = CONTEXT_MENU_AFTER_MOUSEUP_PREF;
  try {
    if (prefs.prefIsLocked(pref)) {
      console.error(
        "[MouseGestureService] Native menu timing preference is locked:",
        pref,
      );
      return;
    }
    if (defaultPrefs.getBoolPref(pref, false) === enabled) return;
    defaultPrefs.setBoolPref(pref, enabled);
  } catch (error) {
    // A failed preference write must not interrupt controller/observer setup.
    console.error(
      "[MouseGestureService] Failed to update native menu timing:",
      error,
    );
  }
}
