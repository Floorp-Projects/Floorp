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

function setUserBackup(prefs: TimingPrefs): void {
  prefs.setBoolPref(CONTEXT_MENU_TIMING_USER_BACKUP_PREF, true);
}

function clearUserBackup(prefs: TimingPrefs): void {
  if (prefs.prefHasUserValue(CONTEXT_MENU_TIMING_USER_BACKUP_PREF)) {
    prefs.clearUserPref(CONTEXT_MENU_TIMING_USER_BACKUP_PREF);
  }
}

function captureExistingUserValue(prefs: TimingPrefs): void {
  const state = userValueState(prefs);
  if (state === "true") setUserBackup(prefs);
  else if (state === "false") clearUserBackup(prefs);
  // A missing value can be the result of Gecko omitting a backed-up true.
  // Do not treat it as a reset here.
}

/**
 * Track explicit user values that already exist independently of Floorp's
 * temporary default. False-to-missing transitions are ambiguous because Gecko
 * also uses that shape when a new true write collapses against Floorp's
 * default; this observer deliberately does not infer a backup from them.
 */
export function observeContextMenuTimingUserValue(
  prefs: ObservableTimingPrefs = Services.prefs,
  defaultPrefs: DefaultTimingPrefs = Services.prefs.getDefaultBranch(""),
): () => void {
  const pref = CONTEXT_MENU_AFTER_MOUSEUP_PREF;
  let previous = userValueState(prefs);

  const observer: nsIObserver = {
    observe: () => {
      try {
        const current = userValueState(prefs);
        const defaultIsMouseUp = defaultPrefs.getBoolPref(pref, false);
        if (current === "true" && defaultIsMouseUp) {
          setUserBackup(prefs);
        } else if (
          current === "false" ||
          (current === "missing" && previous === "true")
        ) {
          clearUserBackup(prefs);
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
  consume: boolean,
): boolean {
  if (os === "WINNT") return false;

  const pref = CONTEXT_MENU_AFTER_MOUSEUP_PREF;
  try {
    if (!prefs.getBoolPref(CONTEXT_MENU_TIMING_USER_BACKUP_PREF, false)) {
      return false;
    }
    if (
      prefs.prefIsLocked(pref) ||
      defaultPrefs.getBoolPref(pref, false)
    ) {
      return false;
    }
    if (prefs.prefHasUserValue(pref)) {
      if (consume) clearUserBackup(prefs);
      return false;
    }

    prefs.setBoolPref(pref, true);
    const restored = prefs.prefHasUserValue(pref);
    if (restored && consume) clearUserBackup(prefs);
    return restored;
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
 * stay in the user branch and continue to override that default. A small
 * Floorp-owned backup preserves a pre-existing explicit true value that Gecko
 * would otherwise omit while it matches Floorp's temporary default.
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

    if (enabled) {
      // Rehydrate while the stock default is active. Once Floorp raises the
      // default, Gecko would collapse the same write instead of keeping it as
      // an independent user value. The backup remains in place because the
      // value can be omitted again on the next shutdown.
      restoreBackedUpUserValue(os, prefs, defaultPrefs, false);
      captureExistingUserValue(prefs);
    }

    if (defaultPrefs.getBoolPref(pref, false) !== enabled) {
      defaultPrefs.setBoolPref(pref, enabled);
    }

    if (!enabled) {
      // With the stock default restored, an explicit true can stand on its
      // own again. Consume the backup whether it needed rehydration or the
      // user value survived in memory.
      restoreBackedUpUserValue(os, prefs, defaultPrefs, true);
    }
  } catch (error) {
    // A failed preference write must not interrupt controller/observer setup.
    console.error(
      "[MouseGestureService] Failed to update native menu timing:",
      error,
    );
  }
}
