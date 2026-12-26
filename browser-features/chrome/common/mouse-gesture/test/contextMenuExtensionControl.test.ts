// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { assertEquals, runTests } from "../../../test/utils/test_harness.ts";
import {
  materializeExtensionControlledMouseUp,
  type MaterializeExtensionControlOptions,
} from "../context-menu-extension-control.ts";
import { MOUSE_GESTURE_ENABLED_PREF } from "../config.ts";
import { CONTEXT_MENU_AFTER_MOUSEUP_PREF } from "../context-menu-policy.ts";
import {
  clearContextMenuShowEventSettings,
  importExtensionPreferencesManager,
  type TemporaryAddon,
  type TestAddonManager,
  waitFor,
} from "./contextMenuSettingsTestUtils.ts";

function createPrefs(
  userValue: boolean | null = null,
): {
  prefs: NonNullable<MaterializeExtensionControlOptions["prefs"]>;
  userValues: Record<string, boolean>;
  lockedPrefs: Set<string>;
} {
  const userValues: Record<string, boolean> = {};
  const lockedPrefs = new Set<string>();
  if (userValue !== null) {
    userValues[CONTEXT_MENU_AFTER_MOUSEUP_PREF] = userValue;
  }
  return {
    userValues,
    lockedPrefs,
    prefs: {
      prefHasUserValue: (name: string) => Object.hasOwn(userValues, name),
      prefIsLocked: (name: string) => lockedPrefs.has(name),
      setBoolPref: (name: string, value: boolean) => {
        userValues[name] = value;
      },
    },
  };
}

async function testControlledMouseUpIsMaterialized(): Promise<void> {
  const { prefs, userValues } = createPrefs();
  const materialized = await materializeExtensionControlledMouseUp({
    prefs,
    hasExtensionControl: () => Promise.resolve(true),
  });
  assertEquals(materialized, true, "active extension timing is materialized");
  assertEquals(
    userValues[CONTEXT_MENU_AFTER_MOUSEUP_PREF],
    true,
    "the missing extension value is written as mouseup timing",
  );
}

async function testExistingUserValueIsNotOverwritten(): Promise<void> {
  const { prefs, userValues } = createPrefs(false);
  let ownershipChecks = 0;
  const materialized = await materializeExtensionControlledMouseUp({
    prefs,
    hasExtensionControl: () => {
      ownershipChecks++;
      return Promise.resolve(true);
    },
  });
  assertEquals(materialized, false, "an existing user value is left alone");
  assertEquals(
    userValues[CONTEXT_MENU_AFTER_MOUSEUP_PREF],
    false,
    "explicit false remains false",
  );
  assertEquals(ownershipChecks, 0, "extension ownership is not needed");
}

async function testUncontrolledOrUnknownTimingIsNotWritten(): Promise<void> {
  for (const controlled of [false, null]) {
    const { prefs, userValues } = createPrefs();
    const materialized = await materializeExtensionControlledMouseUp({
      prefs,
      hasExtensionControl: () => Promise.resolve(controlled),
    });
    assertEquals(
      materialized,
      false,
      `ownership ${controlled} does not write a user value`,
    );
    assertEquals(
      Object.hasOwn(userValues, CONTEXT_MENU_AFTER_MOUSEUP_PREF),
      false,
      "no user value appears",
    );
  }
}

async function testLockedAndWindowsAreNotWritten(): Promise<void> {
  for (const os of ["Linux", "WINNT"]) {
    const { prefs, userValues, lockedPrefs } = createPrefs();
    lockedPrefs.add(CONTEXT_MENU_AFTER_MOUSEUP_PREF);
    const materialized = await materializeExtensionControlledMouseUp({
      os,
      prefs,
      hasExtensionControl: () => Promise.resolve(true),
    });
    assertEquals(materialized, false, `${os} does not write`);
    assertEquals(
      Object.hasOwn(userValues, CONTEXT_MENU_AFTER_MOUSEUP_PREF),
      false,
      `${os} leaves the user branch absent`,
    );
  }
}

async function testWriteFailureIsContained(): Promise<void> {
  const failure = new Error("preference write failed");
  const originalError = console.error;
  const errors: unknown[][] = [];
  try {
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    const materialized = await materializeExtensionControlledMouseUp({
      prefs: {
        prefHasUserValue: () => false,
        prefIsLocked: () => false,
        setBoolPref: () => {
          throw failure;
        },
      },
      hasExtensionControl: () => Promise.resolve(true),
    });
    assertEquals(materialized, false, "a failed write is contained");
    assertEquals(errors[0]?.[1], failure, "the underlying failure is logged");
  } finally {
    console.error = originalError;
  }
}

async function testRealExtensionInstalledOverRaisedDefault(): Promise<void> {
  const pref = CONTEXT_MENU_AFTER_MOUSEUP_PREF;
  const savedUser = Services.prefs.prefHasUserValue(pref)
    ? Services.prefs.getBoolPref(pref)
    : null;
  const defaults = Services.prefs.getDefaultBranch("");
  const savedDefault = defaults.getBoolPref(pref, false);
  const savedGestureHasUserValue = Services.prefs.prefHasUserValue(
    MOUSE_GESTURE_ENABLED_PREF,
  );
  const savedGesture = Services.prefs.getBoolPref(
    MOUSE_GESTURE_ENABLED_PREF,
    false,
  );
  const { AddonManager } = ChromeUtils.importESModule(
    "resource://gre/modules/AddonManager.sys.mjs",
  ) as { AddonManager: TestAddonManager };
  const { ExtensionPreferencesManager } = importExtensionPreferencesManager();
  const directory = await IOUtils.createUniqueDirectory(
    PathUtils.tempDir,
    "floorp-extension-control-",
  );
  const extensionID =
    `floorp-extension-control-${crypto.randomUUID()}@tests.invalid`;
  let addon: TemporaryAddon | undefined;
  try {
    await IOUtils.writeUTF8(
      PathUtils.join(directory, "manifest.json"),
      JSON.stringify({
        manifest_version: 2,
        name: "Floorp extension control regression",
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
    Services.prefs.setBoolPref(MOUSE_GESTURE_ENABLED_PREF, true);
    await waitFor(
      () => defaults.getBoolPref(pref, false) === true,
      "the mouse-gesture service must raise the release-timing default",
    );
    const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
    file.initWithPath(directory);
    addon = await AddonManager.installTemporaryAddon(file);
    await waitFor(
      async () => {
        const setting = await ExtensionPreferencesManager.getSetting(
          "contextMenuShowEvent",
        );
        return setting?.id === extensionID && setting.value === "mouseup";
      },
      "temporary extension must own contextMenuShowEvent",
    );
    assertEquals(
      Services.prefs.prefHasUserValue(pref),
      false,
      "the raised default initially makes the extension user write unnecessary",
    );

    Services.prefs.setBoolPref(MOUSE_GESTURE_ENABLED_PREF, false);
    await waitFor(
      () => Services.prefs.prefHasUserValue(pref),
      "disabling Floorp gestures must materialize the extension-controlled value",
    );
    assertEquals(
      defaults.getBoolPref(pref, false),
      false,
      "the service lowers Floorp's default before materialization",
    );
    assertEquals(
      Services.prefs.getBoolPref(pref),
      true,
      "the materialized user value keeps mouseup timing effective",
    );

    await addon.uninstall();
    addon = undefined;
    await waitFor(
      () => !Services.prefs.prefHasUserValue(pref),
      "extension uninstall cleanup must remove the materialized value",
    );
  } finally {
    if (addon) await addon.uninstall().catch(() => {});
    await clearContextMenuShowEventSettings().catch(() => {});
    defaults.setBoolPref(pref, savedDefault);
    if (savedGestureHasUserValue) {
      Services.prefs.setBoolPref(MOUSE_GESTURE_ENABLED_PREF, savedGesture);
    } else {
      Services.prefs.clearUserPref(MOUSE_GESTURE_ENABLED_PREF);
    }
    if (savedUser === null) Services.prefs.clearUserPref(pref);
    else Services.prefs.setBoolPref(pref, savedUser);
    await IOUtils.remove(directory, { recursive: true }).catch(() => {});
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("contextMenuExtensionControl.test.ts", [
    {
      name: "controlled mouseup is materialized",
      fn: testControlledMouseUpIsMaterialized,
    },
    {
      name: "existing user value is not overwritten",
      fn: testExistingUserValueIsNotOverwritten,
    },
    {
      name: "uncontrolled or unknown timing is not written",
      fn: testUncontrolledOrUnknownTimingIsNotWritten,
    },
    {
      name: "locked and Windows are not written",
      fn: testLockedAndWindowsAreNotWritten,
    },
    {
      name: "write failure is contained",
      fn: testWriteFailureIsContained,
    },
    {
      name: "real extension installed over raised default",
      fn: testRealExtensionInstalledOverRaisedDefault,
    },
  ]);
}
