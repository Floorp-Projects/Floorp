// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { assertEquals, runTests } from "../../../test/utils/test_harness.ts";
import {
  CONTEXT_MENU_TIMING_MIGRATION_PREF,
  type ContextMenuMigrationOptions,
  migrateLegacyContextMenuTimingUserPref,
} from "../context-menu-migration.ts";
import {
  CONTEXT_MENU_AFTER_MOUSEUP_PREF,
  CONTEXT_MENU_TIMING_USER_BACKUP_PREF,
} from "../context-menu-policy.ts";
import {
  clearContextMenuShowEventSettings,
  type TemporaryAddon,
  type TestAddonManager,
  waitFor,
} from "./contextMenuSettingsTestUtils.ts";

type MigrationFakeState = {
  userValues: Record<string, boolean>;
  intValues: Record<string, number>;
  lockedPrefs: Set<string>;
};

function createMigrationPrefs(
  userValue: boolean | null = null,
): {
  prefs: NonNullable<ContextMenuMigrationOptions["prefs"]>;
  state: MigrationFakeState;
} {
  const state: MigrationFakeState = {
    userValues: {},
    intValues: {},
    lockedPrefs: new Set(),
  };
  if (userValue !== null) {
    state.userValues[CONTEXT_MENU_AFTER_MOUSEUP_PREF] = userValue;
  }
  return {
    state,
    prefs: {
      clearUserPref: (name: string) => {
        delete state.userValues[name];
      },
      getBoolPref: (name: string, fallback = false) =>
        Object.hasOwn(state.userValues, name)
          ? state.userValues[name]
          : fallback,
      getIntPref: (name: string, fallback = 0) =>
        Object.hasOwn(state.intValues, name) ? state.intValues[name] : fallback,
      prefHasUserValue: (name: string) => Object.hasOwn(state.userValues, name),
      prefIsLocked: (name: string) => state.lockedPrefs.has(name),
      setIntPref: (name: string, value: number) => {
        state.intValues[name] = value;
      },
    },
  };
}

function migrateWithReleaseTiming(
  options: ContextMenuMigrationOptions,
): Promise<boolean> {
  return migrateLegacyContextMenuTimingUserPref({
    hasDefaultReleaseTiming: () => true,
    ...options,
  });
}

function migrationVersion(state: MigrationFakeState): number {
  return state.intValues[CONTEXT_MENU_TIMING_MIGRATION_PREF] ?? 0;
}

function hasUserValue(
  state: MigrationFakeState,
  name = CONTEXT_MENU_AFTER_MOUSEUP_PREF,
): boolean {
  return Object.hasOwn(state.userValues, name);
}

async function testMissingDefaultReleaseTimingDefersMigration(): Promise<void> {
  const { prefs, state } = createMigrationPrefs(true);
  let extensionChecks = 0;
  const cleared = await migrateWithReleaseTiming({
    prefs,
    isGestureEnabled: () => true,
    hasDefaultReleaseTiming: () => false,
    hasExtensionControl: () => {
      extensionChecks++;
      return Promise.resolve(false);
    },
  });
  assertEquals(
    cleared,
    false,
    "the user value is not cleared without the replacement default",
  );
  assertEquals(
    state.userValues[CONTEXT_MENU_AFTER_MOUSEUP_PREF],
    true,
    "the still-needed user value survives",
  );
  assertEquals(extensionChecks, 0, "extension ownership is not inspected");
  assertEquals(
    migrationVersion(state),
    0,
    "the incomplete migration can retry later",
  );
}

async function testDisabledGestureKeepsUserTrue(): Promise<void> {
  const { prefs, state } = createMigrationPrefs(true);
  let extensionChecks = 0;
  const cleared = await migrateWithReleaseTiming({
    prefs,
    isGestureEnabled: () => false,
    hasExtensionControl: () => {
      extensionChecks++;
      return Promise.resolve(false);
    },
  });
  assertEquals(cleared, false, "disabled gestures do not clear user true");
  assertEquals(
    state.userValues[CONTEXT_MENU_AFTER_MOUSEUP_PREF],
    true,
    "the issue reporter's explicit true value survives",
  );
  assertEquals(extensionChecks, 0, "extension ownership is not needed");
  assertEquals(migrationVersion(state), 1, "migration is marked complete");
}

async function testEnabledLegacyTrueIsCleared(): Promise<void> {
  const { prefs, state } = createMigrationPrefs(true);
  state.userValues[CONTEXT_MENU_TIMING_USER_BACKUP_PREF] = true;
  const cleared = await migrateWithReleaseTiming({
    prefs,
    isGestureEnabled: () => true,
    hasExtensionControl: () => Promise.resolve(false),
  });
  assertEquals(cleared, true, "legacy Floorp-owned true is cleared");
  assertEquals(
    hasUserValue(state),
    false,
    "the legacy user value is removed",
  );
  assertEquals(
    hasUserValue(state, CONTEXT_MENU_TIMING_USER_BACKUP_PREF),
    false,
    "the backup of the legacy user value is also removed",
  );
  assertEquals(migrationVersion(state), 1, "migration is marked complete");
}

async function testExtensionControlledTrueIsPreserved(): Promise<void> {
  const { prefs, state } = createMigrationPrefs(true);
  let extensionChecks = 0;
  const cleared = await migrateWithReleaseTiming({
    prefs,
    isGestureEnabled: () => true,
    hasExtensionControl: () => {
      extensionChecks++;
      return Promise.resolve(true);
    },
  });
  assertEquals(cleared, false, "extension-owned true is not cleared");
  assertEquals(
    state.userValues[CONTEXT_MENU_AFTER_MOUSEUP_PREF],
    true,
    "the extension-owned user value survives",
  );
  assertEquals(extensionChecks, 1, "extension ownership was inspected");
  assertEquals(migrationVersion(state), 1, "migration is marked complete");
}

async function testUserFalseAndMissingUserValueAreNotCleared(): Promise<void> {
  for (const userValue of [false, null]) {
    const { prefs, state } = createMigrationPrefs(userValue);
    let extensionChecks = 0;
    const cleared = await migrateWithReleaseTiming({
      prefs,
      isGestureEnabled: () => true,
      hasExtensionControl: () => {
        extensionChecks++;
        return Promise.resolve(false);
      },
    });
    assertEquals(cleared, false, `user value ${userValue} is not cleared`);
    assertEquals(
      hasUserValue(state),
      userValue !== null,
      "the original user-value presence is unchanged",
    );
    assertEquals(extensionChecks, 0, "extension ownership is not needed");
    assertEquals(migrationVersion(state), 1, "migration is marked complete");
  }
}

async function testUnknownExtensionOwnershipDefersMigration(): Promise<void> {
  const { prefs, state } = createMigrationPrefs(true);
  const cleared = await migrateWithReleaseTiming({
    prefs,
    isGestureEnabled: () => true,
    hasExtensionControl: () => Promise.resolve(null),
  });
  assertEquals(cleared, false, "unknown ownership does not clear");
  assertEquals(
    state.userValues[CONTEXT_MENU_AFTER_MOUSEUP_PREF],
    true,
    "the uncertain user value survives",
  );
  assertEquals(
    migrationVersion(state),
    0,
    "unknown ownership leaves migration incomplete for a later retry",
  );
}

async function testAlreadyMigratedDoesNothing(): Promise<void> {
  const { prefs, state } = createMigrationPrefs(true);
  state.intValues[CONTEXT_MENU_TIMING_MIGRATION_PREF] = 1;
  let extensionChecks = 0;
  const cleared = await migrateWithReleaseTiming({
    prefs,
    isGestureEnabled: () => true,
    hasExtensionControl: () => {
      extensionChecks++;
      return Promise.resolve(false);
    },
  });
  assertEquals(cleared, false, "an already migrated profile does not clear");
  assertEquals(
    state.userValues[CONTEXT_MENU_AFTER_MOUSEUP_PREF],
    true,
    "the user value remains untouched",
  );
  assertEquals(extensionChecks, 0, "extension ownership is not inspected");
}

async function testLockedValueSkipsMigrationCompletion(): Promise<void> {
  const { prefs, state } = createMigrationPrefs(true);
  state.lockedPrefs.add(CONTEXT_MENU_AFTER_MOUSEUP_PREF);
  const cleared = await migrateWithReleaseTiming({
    prefs,
    isGestureEnabled: () => true,
    hasExtensionControl: () => Promise.resolve(false),
  });
  assertEquals(cleared, false, "a policy-owned value is not cleared");
  assertEquals(
    state.userValues[CONTEXT_MENU_AFTER_MOUSEUP_PREF],
    true,
    "the locked value survives",
  );
  assertEquals(
    migrationVersion(state),
    0,
    "locked migration remains incomplete for a later unlock",
  );
}

async function testDestructiveRecheckAfterAsyncOwnership(): Promise<void> {
  const { prefs, state } = createMigrationPrefs(true);
  let enabled = true;
  const cleared = await migrateWithReleaseTiming({
    prefs,
    isGestureEnabled: () => enabled,
    hasExtensionControl: () => {
      enabled = false;
      return Promise.resolve(false);
    },
  });
  assertEquals(
    cleared,
    false,
    "a concurrent disablement prevents the destructive clear",
  );
  assertEquals(
    state.userValues[CONTEXT_MENU_AFTER_MOUSEUP_PREF],
    true,
    "the concurrently explicit value survives",
  );
  assertEquals(migrationVersion(state), 1, "migration is marked complete");
}

async function testWindowsSkipsWithoutClearing(): Promise<void> {
  const { prefs, state } = createMigrationPrefs(true);
  let extensionChecks = 0;
  const cleared = await migrateWithReleaseTiming({
    os: "WINNT",
    prefs,
    isGestureEnabled: () => true,
    hasExtensionControl: () => {
      extensionChecks++;
      return Promise.resolve(false);
    },
  });
  assertEquals(cleared, false, "Windows does not need migration");
  assertEquals(
    state.userValues[CONTEXT_MENU_AFTER_MOUSEUP_PREF],
    true,
    "Windows leaves user values untouched",
  );
  assertEquals(extensionChecks, 0, "extension ownership is not inspected");
  assertEquals(migrationVersion(state), 1, "migration is marked complete");
}

async function testRealExtensionOwnershipIsPreserved(): Promise<void> {
  const pref = CONTEXT_MENU_AFTER_MOUSEUP_PREF;
  const migrationPref = CONTEXT_MENU_TIMING_MIGRATION_PREF;
  const savedUser = Services.prefs.prefHasUserValue(pref)
    ? Services.prefs.getBoolPref(pref)
    : null;
  const savedMigration = Services.prefs.prefHasUserValue(migrationPref)
    ? Services.prefs.getIntPref(migrationPref)
    : null;
  const defaults = Services.prefs.getDefaultBranch("");
  const savedDefault = defaults.getBoolPref(pref, false);
  const { AddonManager } = ChromeUtils.importESModule(
    "resource://gre/modules/AddonManager.sys.mjs",
  ) as { AddonManager: TestAddonManager };
  const directory = await IOUtils.createUniqueDirectory(
    PathUtils.tempDir,
    "floorp-context-menu-migration-",
  );
  const extensionID =
    `floorp-context-menu-${crypto.randomUUID()}@tests.invalid`;
  let addon: TemporaryAddon | undefined;
  try {
    await IOUtils.writeUTF8(
      PathUtils.join(directory, "manifest.json"),
      JSON.stringify({
        manifest_version: 2,
        name: "Floorp context menu migration regression",
        version: "1.0",
        permissions: ["browserSettings"],
        browser_specific_settings: { gecko: { id: extensionID } },
        background: { scripts: ["background.js"] },
      }),
    );
    await IOUtils.writeUTF8(
      PathUtils.join(directory, "background.js"),
      "browser.browserSettings.contextMenuShowEvent.set({ value: 'mouseup' });\n",
    );

    Services.prefs.unlockPref(pref);
    await clearContextMenuShowEventSettings();
    Services.prefs.clearUserPref(pref);
    Services.prefs.clearUserPref(migrationPref);
    const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
    file.initWithPath(directory);
    addon = await AddonManager.installTemporaryAddon(file);
    await waitFor(
      () =>
        Services.prefs.prefHasUserValue(pref) &&
        Services.prefs.getBoolPref(pref) === true,
      "temporary extension must control contextMenuShowEvent",
    );
    // Reproduce the upgrade ordering: the extension wrote its user value while
    // the stock default was active, then the fixed mouse-gesture service raised
    // the default before migration inspected ownership.
    defaults.setBoolPref(pref, true);

    const cleared = await migrateLegacyContextMenuTimingUserPref({
      isGestureEnabled: () => true,
    });
    assertEquals(
      cleared,
      false,
      "a real extension-owned value is not cleared",
    );
    assertEquals(
      Services.prefs.prefHasUserValue(pref),
      true,
      "the real extension-controlled user value remains present",
    );
    assertEquals(
      Services.prefs.getBoolPref(pref),
      true,
      "the real extension-controlled true value remains effective",
    );
    assertEquals(
      Services.prefs.getIntPref(migrationPref),
      1,
      "confirmed ownership completes rather than defers migration",
    );
  } finally {
    if (addon) await addon.uninstall().catch(() => {});
    await clearContextMenuShowEventSettings().catch(() => {});
    if (savedUser === null) Services.prefs.clearUserPref(pref);
    else Services.prefs.setBoolPref(pref, savedUser);
    if (savedMigration === null) Services.prefs.clearUserPref(migrationPref);
    else Services.prefs.setIntPref(migrationPref, savedMigration);
    defaults.setBoolPref(pref, savedDefault);
    await IOUtils.remove(directory, { recursive: true }).catch(() => {});
  }
}

async function testRealPreferencesMigration(): Promise<void> {
  const pref = CONTEXT_MENU_AFTER_MOUSEUP_PREF;
  const migrationPref = CONTEXT_MENU_TIMING_MIGRATION_PREF;
  const savedUser = Services.prefs.prefHasUserValue(pref)
    ? Services.prefs.getBoolPref(pref)
    : null;
  const savedMigration = Services.prefs.prefHasUserValue(migrationPref)
    ? Services.prefs.getIntPref(migrationPref)
    : null;
  const savedBackup = Services.prefs.prefHasUserValue(
    CONTEXT_MENU_TIMING_USER_BACKUP_PREF,
  );
  const defaults = Services.prefs.getDefaultBranch("");
  const savedDefault = defaults.getBoolPref(pref, false);
  try {
    Services.prefs.unlockPref(pref);
    Services.prefs.setBoolPref(pref, true);
    Services.prefs.setBoolPref(CONTEXT_MENU_TIMING_USER_BACKUP_PREF, true);
    Services.prefs.clearUserPref(migrationPref);
    defaults.setBoolPref(pref, true);
    const cleared = await migrateLegacyContextMenuTimingUserPref({
      isGestureEnabled: () => true,
      hasExtensionControl: () => Promise.resolve(false),
    });
    assertEquals(cleared, true, "the real pref service clears legacy true");
    assertEquals(
      Services.prefs.prefHasUserValue(pref),
      false,
      "the real user value is absent after migration",
    );
    assertEquals(
      Services.prefs.prefHasUserValue(CONTEXT_MENU_TIMING_USER_BACKUP_PREF),
      false,
      "the real backup value is cleared with legacy state",
    );
    assertEquals(
      Services.prefs.getIntPref(migrationPref),
      1,
      "the real migration marker is written",
    );
  } finally {
    if (savedUser === null) Services.prefs.clearUserPref(pref);
    else Services.prefs.setBoolPref(pref, savedUser);
    if (savedMigration === null) Services.prefs.clearUserPref(migrationPref);
    else Services.prefs.setIntPref(migrationPref, savedMigration);
    if (!savedBackup) {
      Services.prefs.clearUserPref(CONTEXT_MENU_TIMING_USER_BACKUP_PREF);
    }
    defaults.setBoolPref(pref, savedDefault);
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("contextMenuMigration.test.ts", [
    {
      name: "missing default release timing defers migration",
      fn: testMissingDefaultReleaseTimingDefersMigration,
    },
    {
      name: "disabled gestures preserve explicit user true",
      fn: testDisabledGestureKeepsUserTrue,
    },
    {
      name: "enabled legacy true is cleared when no extension owns it",
      fn: testEnabledLegacyTrueIsCleared,
    },
    {
      name: "extension-controlled true is preserved",
      fn: testExtensionControlledTrueIsPreserved,
    },
    {
      name: "false or absent user values are not cleared",
      fn: testUserFalseAndMissingUserValueAreNotCleared,
    },
    {
      name: "unknown extension ownership defers migration",
      fn: testUnknownExtensionOwnershipDefersMigration,
    },
    {
      name: "already migrated profiles do nothing",
      fn: testAlreadyMigratedDoesNothing,
    },
    {
      name: "locked values skip migration completion",
      fn: testLockedValueSkipsMigrationCompletion,
    },
    {
      name: "destructive recheck follows async ownership inspection",
      fn: testDestructiveRecheckAfterAsyncOwnership,
    },
    {
      name: "Windows skips migration without clearing",
      fn: testWindowsSkipsWithoutClearing,
    },
    {
      name: "real extension ownership is preserved",
      fn: testRealExtensionOwnershipIsPreserved,
    },
    {
      name: "real preference service migration",
      fn: testRealPreferencesMigration,
    },
  ]);
}
