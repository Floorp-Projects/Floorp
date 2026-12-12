// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { assertEquals, runTests } from "../../../test/utils/test_harness.ts";
import {
  CONTEXT_MENU_AFTER_MOUSEUP_PREF,
  handleContextMenuAfterMouseUp,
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

function testDefaultBranchContextMenuTiming(): void {
  const pref = CONTEXT_MENU_AFTER_MOUSEUP_PREF;
  const defaults = Services.prefs.getDefaultBranch("");
  const savedDefault = defaults.getBoolPref(pref, false);
  const savedUser = snapshotBoolPref(pref);
  try {
    Services.prefs.clearUserPref(pref);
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
  }
}

function testUserValuesOverrideDefaultTiming(): void {
  const pref = CONTEXT_MENU_AFTER_MOUSEUP_PREF;
  const defaults = Services.prefs.getDefaultBranch("");
  const savedDefault = defaults.getBoolPref(pref, false);
  const savedUser = snapshotBoolPref(pref);
  try {
    Services.prefs.clearUserPref(pref);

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
  }
}

function testWindowsDoesNotWriteContextMenuTiming(): void {
  const pref = CONTEXT_MENU_AFTER_MOUSEUP_PREF;
  const defaults = Services.prefs.getDefaultBranch("");
  const savedDefault = defaults.getBoolPref(pref, false);
  const savedUser = snapshotBoolPref(pref);
  try {
    Services.prefs.clearUserPref(pref);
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
  }
}

function testLockedContextMenuTiming(): void {
  const pref = CONTEXT_MENU_AFTER_MOUSEUP_PREF;
  const wasLocked = Services.prefs.prefIsLocked(pref);
  const defaults = Services.prefs.getDefaultBranch("");
  const savedDefault = defaults.getBoolPref(pref, false);
  let savedUser: boolean | null = null;
  const originalError = console.error;
  const errors: unknown[][] = [];
  try {
    Services.prefs.unlockPref(pref);
    // Read the user value after unlocking: a policy lock hides it.
    savedUser = snapshotBoolPref(pref);
    Services.prefs.clearUserPref(pref);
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
      { prefIsLocked: () => false },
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
