// SPDX-License-Identifier: MPL-2.0

export const CONTEXT_MENU_AFTER_MOUSEUP_PREF = "ui.context_menus.after_mouseup";
export const CONTEXT_MENU_TIMING_USER_BACKUP_PREF =
  "floorp.mousegesture.context_menu_timing_user_backup";

type UserValueState = "missing" | "false" | "true";

type TimingPrefs = Pick<
  nsIPrefBranch,
  | "clearUserPref"
  | "getBoolPref"
  | "prefHasUserValue"
  | "prefIsLocked"
  | "setBoolPref"
>;

type ObservableTimingPrefs =
  & TimingPrefs
  & Pick<nsIPrefBranch, "addObserver" | "removeObserver">;

type DefaultTimingPrefs = Pick<nsIPrefBranch, "getBoolPref" | "setBoolPref">;

function userValueState(prefs: TimingPrefs): UserValueState {
  if (!prefs.prefHasUserValue(CONTEXT_MENU_AFTER_MOUSEUP_PREF)) {
    return "missing";
  }
  return prefs.getBoolPref(CONTEXT_MENU_AFTER_MOUSEUP_PREF, false)
    ? "true"
    : "false";
}

function setUserBackup(prefs: TimingPrefs, enabled: boolean): void {
  if (enabled) {
    prefs.setBoolPref(CONTEXT_MENU_TIMING_USER_BACKUP_PREF, true);
  } else {
    prefs.clearUserPref(CONTEXT_MENU_TIMING_USER_BACKUP_PREF);
  }
}

/**
 * Keep a copy of an explicit mouseup user value while Floorp uses the same
 * value as its temporary default. Gecko does not persist a non-sticky user
 * value that matches the current default, so the user branch alone cannot
 * represent that choice across a restart.
 */
export function observeContextMenuTimingUserValue(
  prefs: ObservableTimingPrefs = Services.prefs,
  defaultPrefs: DefaultTimingPrefs = Services.prefs.getDefaultBranch(""),
): () => void {
  const pref = CONTEXT_MENU_AFTER_MOUSEUP_PREF;
  let previous = userValueState(prefs);
  if (previous === "true") setUserBackup(prefs, true);
  else if (previous === "false") setUserBackup(prefs, false);

  const observer: nsIObserver = {
    observe: () => {
      try {
        const current = userValueState(prefs);
        const defaultIsMouseUp = defaultPrefs.getBoolPref(pref, false);
        if (current === "true") {
          setUserBackup(prefs, true);
        } else if (current === "false") {
          setUserBackup(prefs, false);
        } else if (previous === "false" && defaultIsMouseUp) {
          // Writing true while Floorp's default is already true collapses the
          // user value. A false-to-missing transition is the only observable
          // shape of that write. Resetting false has the same shape, but this
          // backup intentionally prefers preserving a possible explicit value.
          setUserBackup(prefs, true);
        } else if (previous === "true") {
          setUserBackup(prefs, false);
        }
        previous = current;
      } catch (error) {
        console.error(
          "[MouseGestureService] Failed to track native menu timing:",
          error,
        );
      }
    },
  };
  prefs.addObserver(pref, observer, false);
  return () => prefs.removeObserver(pref, observer);
}

function restoreBackedUpUserValue(
  os: string,
  prefs: TimingPrefs,
  defaultPrefs: DefaultTimingPrefs,
): boolean {
  if (os === "WINNT") return false;

  const pref = CONTEXT_MENU_AFTER_MOUSEUP_PREF;
  try {
    if (
      !prefs.getBoolPref(CONTEXT_MENU_TIMING_USER_BACKUP_PREF, false) ||
      prefs.prefIsLocked(pref) ||
      prefs.prefHasUserValue(pref) ||
      defaultPrefs.getBoolPref(pref, false)
    ) {
      return false;
    }
    prefs.setBoolPref(pref, true);
    return prefs.prefHasUserValue(pref);
  } catch (error) {
    console.error(
      "[MouseGestureService] Failed to restore native menu timing:",
      error,
    );
    return false;
  }
}

/**
 * Keep native menus behind mouseup so a drag can finish before they open.
 *
 * Floorp's requirement is only the default value. User and extension values
 * stay in the user branch and continue to override that default.
 */
export function handleContextMenuAfterMouseUp(
  enabled: boolean,
  os: string = Services.appinfo.OS,
  prefs: TimingPrefs = Services.prefs,
  defaultPrefs: DefaultTimingPrefs = Services.prefs.getDefaultBranch(""),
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

    // Restore while the stock default is active. Once Floorp raises the
    // default, Gecko would collapse the same write instead of keeping it as
    // an independent user value.
    if (enabled) restoreBackedUpUserValue(os, prefs, defaultPrefs);

    if (defaultPrefs.getBoolPref(pref, false) !== enabled) {
      defaultPrefs.setBoolPref(pref, enabled);
    }

    if (!enabled) restoreBackedUpUserValue(os, prefs, defaultPrefs);
  } catch (error) {
    // A failed preference write must not interrupt controller/observer setup.
    console.error(
      "[MouseGestureService] Failed to update native menu timing:",
      error,
    );
  }
}
