// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { assertEquals, runTests } from "../../../test/utils/test_harness.ts";
import {
  CONTEXT_MENU_AFTER_MOUSEUP_PREF,
  CONTEXT_MENU_TIMING_USER_BACKUP_PREF,
  handleContextMenuAfterMouseUp,
  observeContextMenuTimingUserValue,
} from "../context-menu-policy.ts";

function snapshotBoolPref(name: string): boolean | null {
  return Services.prefs.prefHasUserValue(name)
    ? Services.prefs.getBoolPref(name)
    : null;
}

function restoreBoolPref(name: string, value: boolean | null): void {
  if (value === null) Services.prefs.clearUserPref(name);
  else Services.prefs.setBoolPref(name, value);
}

function createTimingHarness(
  initialUserValue: boolean | null,
  initialDefaultValue: boolean,
) {
  const pref = CONTEXT_MENU_AFTER_MOUSEUP_PREF;
  const userValues: Record<string, boolean> = {};
  const defaultValues: Record<string, boolean> = {
    [pref]: initialDefaultValue,
  };
  const observers = new Set<nsIObserver>();
  if (initialUserValue !== null) userValues[pref] = initialUserValue;

  const notify = () => {
    const subject = {} as nsISupports;
    for (const observer of observers) {
      if (typeof observer === "function") {
        observer(subject, "nsPref:changed", pref);
      } else {
        observer.observe(subject, "nsPref:changed", pref);
      }
    }
  };
  const prefs = {
    addObserver: (_name: string, observer: nsIObserver) => {
      observers.add(observer);
    },
    clearUserPref: (name: string) => {
      const hadValue = Object.hasOwn(userValues, name);
      delete userValues[name];
      if (hadValue && name === pref) notify();
    },
    getBoolPref: (name: string, fallback = false) =>
      Object.hasOwn(userValues, name) ? userValues[name] : fallback,
    prefHasUserValue: (name: string) => Object.hasOwn(userValues, name),
    prefIsLocked: () => false,
    removeObserver: (_name: string, observer: nsIObserver) => {
      observers.delete(observer);
    },
    setBoolPref: (name: string, value: boolean) => {
      if (
        name === pref && Object.hasOwn(defaultValues, name) &&
        defaultValues[name] === value
      ) {
        const hadValue = Object.hasOwn(userValues, name);
        delete userValues[name];
        if (hadValue) notify();
        return;
      }
      const oldValue = userValues[name];
      userValues[name] = value;
      if (name === pref && oldValue !== value) notify();
    },
  };
  const defaultPrefs = {
    getBoolPref: (name: string, fallback = false) =>
      Object.hasOwn(defaultValues, name) ? defaultValues[name] : fallback,
    setBoolPref: (name: string, value: boolean) => {
      defaultValues[name] = value;
    },
  };
  return {
    defaultPrefs,
    prefs,
    userValues,
    dropUserValueSilently: () => {
      delete userValues[pref];
    },
  };
}

function testExistingTrueIsBackedUpBeforeEnable(): void {
  const backupPref = CONTEXT_MENU_TIMING_USER_BACKUP_PREF;
  const harness = createTimingHarness(true, false);
  handleContextMenuAfterMouseUp(
    true,
    "Linux",
    harness.prefs,
    harness.defaultPrefs,
  );
  assertEquals(
    harness.userValues[backupPref],
    true,
    "the pre-existing explicit true value is backed up before the default is raised",
  );
}

function testBackedUpTrueIsRehydratedOnEnabledStartup(): void {
  const pref = CONTEXT_MENU_AFTER_MOUSEUP_PREF;
  const backupPref = CONTEXT_MENU_TIMING_USER_BACKUP_PREF;
  const harness = createTimingHarness(true, false);
  handleContextMenuAfterMouseUp(
    true,
    "Linux",
    harness.prefs,
    harness.defaultPrefs,
  );
  harness.dropUserValueSilently();
  harness.defaultPrefs.setBoolPref(pref, false);

  handleContextMenuAfterMouseUp(
    true,
    "Linux",
    harness.prefs,
    harness.defaultPrefs,
  );
  assertEquals(
    harness.userValues[pref],
    true,
    "the omitted user value is restored while the stock default is active",
  );
  assertEquals(
    harness.userValues[backupPref],
    true,
    "the backup remains while Floorp keeps the raised default",
  );
  assertEquals(
    harness.defaultPrefs.getBoolPref(pref, false),
    true,
    "the enabled default is raised after restoration",
  );
}

function testBackupIsConsumedOnDisable(): void {
  const backupPref = CONTEXT_MENU_TIMING_USER_BACKUP_PREF;
  const harness = createTimingHarness(null, false);
  harness.userValues[backupPref] = true;
  handleContextMenuAfterMouseUp(
    false,
    "Linux",
    harness.prefs,
    harness.defaultPrefs,
  );
  assertEquals(
    harness.userValues[CONTEXT_MENU_AFTER_MOUSEUP_PREF],
    true,
    "the backed-up value is restored as an independent user value",
  );
  assertEquals(
    Object.hasOwn(harness.userValues, backupPref),
    false,
    "the backup is removed once the stock default can persist the value",
  );
}

function testResettingTrueClearsBackup(): void {
  const backupPref = CONTEXT_MENU_TIMING_USER_BACKUP_PREF;
  const harness = createTimingHarness(true, true);
  harness.userValues[backupPref] = true;
  const stopObserving = observeContextMenuTimingUserValue(
    harness.prefs,
    harness.defaultPrefs,
  );
  try {
    harness.prefs.clearUserPref(CONTEXT_MENU_AFTER_MOUSEUP_PREF);
    assertEquals(
      Object.hasOwn(harness.userValues, backupPref),
      false,
      "resetting an existing true value relinquishes the backup",
    );
  } finally {
    stopObserving();
  }
}

function testChangingTrueToFalseClearsBackup(): void {
  const backupPref = CONTEXT_MENU_TIMING_USER_BACKUP_PREF;
  const harness = createTimingHarness(true, true);
  harness.userValues[backupPref] = true;
  const stopObserving = observeContextMenuTimingUserValue(
    harness.prefs,
    harness.defaultPrefs,
  );
  try {
    harness.prefs.setBoolPref(CONTEXT_MENU_AFTER_MOUSEUP_PREF, false);
    assertEquals(
      Object.hasOwn(harness.userValues, backupPref),
      false,
      "choosing false relinquishes the true backup",
    );
  } finally {
    stopObserving();
  }
}

function testCollapsedFalseToTrueWriteIsNotBackedUp(): void {
  const backupPref = CONTEXT_MENU_TIMING_USER_BACKUP_PREF;
  const harness = createTimingHarness(false, true);
  const stopObserving = observeContextMenuTimingUserValue(
    harness.prefs,
    harness.defaultPrefs,
  );
  try {
    harness.prefs.setBoolPref(CONTEXT_MENU_AFTER_MOUSEUP_PREF, true);
    assertEquals(
      harness.prefs.prefHasUserValue(CONTEXT_MENU_AFTER_MOUSEUP_PREF),
      false,
      "the true write collapses because it matches the active default",
    );
    assertEquals(
      Object.hasOwn(harness.userValues, backupPref),
      false,
      "the ambiguous false-to-missing transition is not inferred as a true write",
    );
  } finally {
    stopObserving();
  }
}

function testMissingInitialValuePreservesBackup(): void {
  const backupPref = CONTEXT_MENU_TIMING_USER_BACKUP_PREF;
  const harness = createTimingHarness(null, false);
  harness.userValues[backupPref] = true;
  const stopObserving = observeContextMenuTimingUserValue(
    harness.prefs,
    harness.defaultPrefs,
  );
  try {
    assertEquals(
      harness.userValues[backupPref],
      true,
      "a missing startup value does not erase the backup that may explain it",
    );
  } finally {
    stopObserving();
  }
}

function testDefaultBranchContextMenuTiming(): void {
  const pref = CONTEXT_MENU_AFTER_MOUSEUP_PREF;
  const defaults = Services.prefs.getDefaultBranch("");
  const savedDefault = defaults.getBoolPref(pref, false);
  const savedUser = snapshotBoolPref(pref);
  const savedBackup = snapshotBoolPref(CONTEXT_MENU_TIMING_USER_BACKUP_PREF);
  try {
    Services.prefs.clearUserPref(pref);
    Services.prefs.clearUserPref(CONTEXT_MENU_TIMING_USER_BACKUP_PREF);
    for (const os of ["Darwin", "Linux"]) {
      defaults.setBoolPref(pref, false);
      handleContextMenuAfterMouseUp(true, os);
      assertEquals(
        defaults.getBoolPref(pref),
        true,
        `${os}: enable release timing on the default branch`,
      );
      assertEquals(
        Services.prefs.prefHasUserValue(pref),
        false,
        `${os}: enabling must not create a user value`,
      );
      assertEquals(
        Services.prefs.getBoolPref(pref),
        true,
        `${os}: the default branch controls the effective value`,
      );

      handleContextMenuAfterMouseUp(false, os);
      assertEquals(
        defaults.getBoolPref(pref),
        false,
        `${os}: disable release timing on the default branch`,
      );
      assertEquals(
        Services.prefs.prefHasUserValue(pref),
        false,
        `${os}: disabling must not create a user value`,
      );
    }
  } finally {
    defaults.setBoolPref(pref, savedDefault);
    restoreBoolPref(pref, savedUser);
    restoreBoolPref(CONTEXT_MENU_TIMING_USER_BACKUP_PREF, savedBackup);
  }
}

function testUserValuesOverrideDefaultTiming(): void {
  const pref = CONTEXT_MENU_AFTER_MOUSEUP_PREF;
  const defaults = Services.prefs.getDefaultBranch("");
  const savedDefault = defaults.getBoolPref(pref, false);
  const savedUser = snapshotBoolPref(pref);
  const savedBackup = snapshotBoolPref(CONTEXT_MENU_TIMING_USER_BACKUP_PREF);
  try {
    Services.prefs.clearUserPref(pref);
    Services.prefs.clearUserPref(CONTEXT_MENU_TIMING_USER_BACKUP_PREF);

    defaults.setBoolPref(pref, false);
    Services.prefs.setBoolPref(pref, true);
    handleContextMenuAfterMouseUp(false, "Linux");
    assertEquals(
      Services.prefs.getBoolPref(pref),
      true,
      "a user true value survives feature disablement",
    );
    assertEquals(
      defaults.getBoolPref(pref),
      false,
      "the disabled default remains independent below user true",
    );

    Services.prefs.clearUserPref(pref);
    defaults.setBoolPref(pref, true);
    Services.prefs.setBoolPref(pref, false);
    handleContextMenuAfterMouseUp(true, "Linux");
    assertEquals(
      Services.prefs.prefHasUserValue(pref),
      true,
      "a user false value remains user-owned",
    );
    assertEquals(
      Services.prefs.getBoolPref(pref),
      false,
      "a user false value overrides the enabled default",
    );
    assertEquals(
      defaults.getBoolPref(pref),
      true,
      "the enabled default remains independent below user false",
    );
  } finally {
    defaults.setBoolPref(pref, savedDefault);
    restoreBoolPref(pref, savedUser);
    restoreBoolPref(CONTEXT_MENU_TIMING_USER_BACKUP_PREF, savedBackup);
  }
}

function testWindowsDoesNotWriteContextMenuTiming(): void {
  const pref = CONTEXT_MENU_AFTER_MOUSEUP_PREF;
  const defaults = Services.prefs.getDefaultBranch("");
  const savedDefault = defaults.getBoolPref(pref, false);
  const savedUser = snapshotBoolPref(pref);
  const savedBackup = snapshotBoolPref(CONTEXT_MENU_TIMING_USER_BACKUP_PREF);
  try {
    Services.prefs.clearUserPref(pref);
    Services.prefs.clearUserPref(CONTEXT_MENU_TIMING_USER_BACKUP_PREF);
    for (const enabled of [true, false]) {
      defaults.setBoolPref(pref, false);
      handleContextMenuAfterMouseUp(enabled, "WINNT");
      assertEquals(
        defaults.getBoolPref(pref),
        false,
        "Windows must not write the timing pref",
      );
      assertEquals(
        Services.prefs.prefHasUserValue(pref),
        false,
        "Windows must not write a user value",
      );
    }
  } finally {
    defaults.setBoolPref(pref, savedDefault);
    restoreBoolPref(pref, savedUser);
    restoreBoolPref(CONTEXT_MENU_TIMING_USER_BACKUP_PREF, savedBackup);
  }
}

function testLockedContextMenuTiming(): void {
  const pref = CONTEXT_MENU_AFTER_MOUSEUP_PREF;
  const wasLocked = Services.prefs.prefIsLocked(pref);
  const defaults = Services.prefs.getDefaultBranch("");
  const savedDefault = defaults.getBoolPref(pref, false);
  let savedUser: boolean | null = null;
  let savedBackup: boolean | null = null;
  const originalError = console.error;
  const errors: unknown[][] = [];
  try {
    Services.prefs.unlockPref(pref);
    // Read the user value after unlocking: a policy lock hides it.
    savedUser = snapshotBoolPref(pref);
    savedBackup = snapshotBoolPref(CONTEXT_MENU_TIMING_USER_BACKUP_PREF);
    Services.prefs.clearUserPref(pref);
    Services.prefs.clearUserPref(CONTEXT_MENU_TIMING_USER_BACKUP_PREF);
    defaults.setBoolPref(pref, false);
    Services.prefs.lockPref(pref);
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };

    handleContextMenuAfterMouseUp(true, "Darwin");
    assertEquals(
      Services.prefs.getBoolPref(pref),
      false,
      "policy-controlled timing remains unchanged",
    );
    assertEquals(
      Services.prefs.prefIsLocked(pref),
      true,
      "the helper must not unlock policy",
    );
    Services.prefs.unlockPref(pref);
    assertEquals(
      Services.prefs.getBoolPref(pref),
      false,
      "do not defer a hidden override until policy unlock",
    );
    assertEquals(
      String(errors[0]?.[0]).startsWith("[MouseGestureService]"),
      true,
      "report the locked timing update without aborting initialization",
    );

    handleContextMenuAfterMouseUp(true, "Darwin");
    assertEquals(
      Services.prefs.getBoolPref(pref),
      true,
      "a later unlocked update can succeed",
    );
    assertEquals(
      Services.prefs.prefHasUserValue(pref),
      false,
      "the unlocked update uses the default branch rather than a user value",
    );
  } finally {
    console.error = originalError;
    Services.prefs.unlockPref(pref);
    defaults.setBoolPref(pref, savedDefault);
    restoreBoolPref(pref, savedUser);
    restoreBoolPref(CONTEXT_MENU_TIMING_USER_BACKUP_PREF, savedBackup);
    if (wasLocked) Services.prefs.lockPref(pref);
  }
}

function testFailedContextMenuTimingWrite(): void {
  const originalError = console.error;
  const errors: unknown[][] = [];
  const failure = new Error("preference storage unavailable");
  let writes = 0;
  try {
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    handleContextMenuAfterMouseUp(
      true,
      "Darwin",
      {
        clearUserPref: () => {},
        getBoolPref: () => false,
        prefHasUserValue: () => false,
        prefIsLocked: () => false,
        setBoolPref: () => {},
      },
      {
        getBoolPref: () => false,
        setBoolPref: () => {
          writes++;
          throw failure;
        },
      },
    );
    assertEquals(writes, 1, "exercise an actual failed write attempt");
    assertEquals(
      errors.length,
      1,
      "report the write failure once without throwing",
    );
    assertEquals(
      String(errors[0][0]).startsWith("[MouseGestureService]"),
      true,
      "use the feature log prefix",
    );
    assertEquals(
      errors[0][1],
      failure,
      "retain the underlying failure for diagnosis",
    );
  } finally {
    console.error = originalError;
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("contextMenuPolicy.test.ts", [
    {
      name: "existing true is backed up before enable",
      fn: testExistingTrueIsBackedUpBeforeEnable,
    },
    {
      name: "backed-up true is rehydrated on enabled startup",
      fn: testBackedUpTrueIsRehydratedOnEnabledStartup,
    },
    {
      name: "backup is consumed on disable",
      fn: testBackupIsConsumedOnDisable,
    },
    {
      name: "resetting true clears backup",
      fn: testResettingTrueClearsBackup,
    },
    {
      name: "changing true to false clears backup",
      fn: testChangingTrueToFalseClearsBackup,
    },
    {
      name: "collapsed false-to-true write is not backed up",
      fn: testCollapsedFalseToTrueWriteIsNotBackedUp,
    },
    {
      name: "missing initial value preserves backup",
      fn: testMissingInitialValuePreservesBackup,
    },
    {
      name: "native menu timing uses the default branch without user writes",
      fn: testDefaultBranchContextMenuTiming,
    },
    {
      name: "user values override independent default timing",
      fn: testUserValuesOverrideDefaultTiming,
    },
    {
      name: "Windows does not write native menu timing",
      fn: testWindowsDoesNotWriteContextMenuTiming,
    },
    {
      name: "locked native menu timing does not abort initialization",
      fn: testLockedContextMenuTiming,
    },
    {
      name: "native menu timing write failure is contained",
      fn: testFailedContextMenuTimingWrite,
    },
  ]);
}
