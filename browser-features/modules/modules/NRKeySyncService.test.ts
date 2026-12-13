// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../chrome/test/utils/test_harness.ts";
import { keySyncService } from "./NRKeySyncService.sys.mts";
import type { FirefoxKeyEntry } from "../common/NRKeySyncTypes.ts";

/** A key id that cannot exist in the live DOM mirror. */
const UNKNOWN_KEY_ID = "nonexistent-key-id-noratest";
const TEMPORARY_KEY_ID = "nora-test-keysync-roundtrip";
const TEMPORARY_MENUITEM_ID = "nora-test-keysync-roundtrip-menuitem";
const TEMPORARY_KEYSET_ID = "nora-test-keysync-added-keyset";
const TEMPORARY_KEYSET_KEY_ID = "nora-test-keysync-added-key";

async function waitForCondition(
  condition: () => boolean,
  message: string,
): Promise<void> {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt > 2000) {
      assert(false, message);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * Structural validation that never depends on how many keys the test
 * profile happens to expose: every mirrored entry must carry the raw
 * attribute strings, boolean flags and derived fields of FirefoxKeyEntry.
 */
function assertWellFormedEntry(entry: FirefoxKeyEntry, label: string): void {
  assert(typeof entry.id === "string", `${label}: id should be a string`);
  assert(
    entry.keysetKind === "main" || entry.keysetKind === "extension",
    `${label}: keysetKind should be "main" or "extension" (got ${
      String(entry.keysetKind)
    })`,
  );
  assert(
    typeof entry.modifiers === "string",
    `${label}: modifiers should be a string`,
  );
  assert(
    typeof entry.key === "string",
    `${label}: key should be a string`,
  );
  assert(
    typeof entry.keycode === "string",
    `${label}: keycode should be a string`,
  );
  assert(
    typeof entry.command === "string",
    `${label}: command should be a string`,
  );
  assert(
    typeof entry.internal === "boolean",
    `${label}: internal should be a boolean`,
  );
  assert(
    typeof entry.reserved === "boolean",
    `${label}: reserved should be a boolean`,
  );
  assert(
    typeof entry.customized === "boolean",
    `${label}: customized should be a boolean`,
  );
  assert(
    typeof entry.systemAssigned === "boolean",
    `${label}: systemAssigned should be a boolean`,
  );
  assert(
    typeof entry.label === "string" && entry.label.length > 0,
    `${label}: label should be a non-empty string`,
  );
  assert(
    typeof entry.shortcutText === "string",
    `${label}: shortcutText should be a string`,
  );
  assert(
    entry.canonicalCode === null || typeof entry.canonicalCode === "string",
    `${label}: canonicalCode should be a string or null`,
  );
}

function testInitDoesNotThrowAndIsIdempotent(): void {
  // Bootstraps CustomKeys detection and window attachment; must never throw,
  // even when the keyboard-shortcut feature already initialized the service.
  keySyncService.init();
  // A second call must be a no-op (idempotent bootstrap).
  keySyncService.init();
  assertEquals(
    typeof keySyncService.isWriteEnabled(),
    "boolean",
    "isWriteEnabled should answer with a boolean after init",
  );
}

function testGetKeysReturnsWellFormedSnapshot(): void {
  keySyncService.init();
  const keys = keySyncService.getKeys();
  assert(Array.isArray(keys), "getKeys should return an array");
  // The test profile may legitimately expose zero keys; only the shape is
  // asserted, never the count.
  let extensionSeen = false;
  for (const [index, entry] of keys.entries()) {
    assertWellFormedEntry(entry, `entry ${index} (${entry.id})`);
    if (entry.keysetKind === "extension") {
      extensionSeen = true;
    } else {
      assert(
        !extensionSeen,
        `main keyset entries should precede extension entries (entry ${index} is out of order)`,
      );
    }
  }
  assert(
    keySyncService.getKeys() !== keys,
    "getKeys should return a fresh array safe for callers to retain",
  );
}

function testChangeKeyUnknownIdFailsWithoutWrite(): void {
  keySyncService.init();
  const result = keySyncService.changeKey(UNKNOWN_KEY_ID, {
    modifiers: "accel",
    key: "Z",
  });
  assertEquals(
    result.ok,
    false,
    "changing an unknown key id must be rejected",
  );
  assert(
    typeof result.error === "string" && result.error.length > 0,
    "a rejected changeKey should carry an error message",
  );
}

function testChangeKeyInternalKeyIsRejected(): void {
  keySyncService.init();
  const internal = keySyncService.getKeys().find((entry) => entry.internal);
  if (!internal) {
    // No internal key in this profile: nothing to assert (skipped).
    return;
  }
  const result = keySyncService.changeKey(internal.id, {
    modifiers: "accel",
    key: "Z",
  });
  assertEquals(
    result.ok,
    false,
    `internal key ${internal.id} must not be editable`,
  );
  assert(
    typeof result.error === "string" && result.error.length > 0,
    "a rejected internal changeKey should carry an error message",
  );
}

async function testTemporaryKeyMirrorWriteResetRoundtrip(): Promise<void> {
  keySyncService.init();
  const keyset = document.getElementById("mainKeyset");
  const popupset = document.getElementById("mainPopupSet");
  assert(keyset, "the browser test window should expose mainKeyset");
  assert(popupset, "the browser test window should expose mainPopupSet");
  assertEquals(
    keySyncService.isWriteEnabled(),
    true,
    "the locked runtime should expose CustomKeys writes",
  );

  const menuitem = document.createXULElement("menuitem");
  menuitem.id = TEMPORARY_MENUITEM_ID;
  menuitem.setAttribute("key", TEMPORARY_KEY_ID);
  menuitem.setAttribute("label", "Nora Temporary Key");
  popupset.appendChild(menuitem);

  const keyEl = document.createXULElement("key");
  keyEl.id = TEMPORARY_KEY_ID;
  keyEl.setAttribute("modifiers", "accel");
  keyEl.setAttribute("key", "Y");
  keyset.appendChild(keyEl);

  const getTemporaryEntry = (): FirefoxKeyEntry | undefined =>
    keySyncService.getKeys().find((entry) => entry.id === TEMPORARY_KEY_ID);
  let listenerSawCustomizedKey = false;
  const listener = (keys: FirefoxKeyEntry[]): void => {
    const entry = keys.find((candidate) => candidate.id === TEMPORARY_KEY_ID);
    if (entry?.key === "Z" && entry.modifiers === "accel,shift") {
      listenerSawCustomizedKey = true;
    }
  };
  keySyncService.addListener(listener);

  try {
    await waitForCondition(
      () => getTemporaryEntry() !== undefined,
      "the mirror should observe a key added to the live main keyset",
    );
    const initial = getTemporaryEntry();
    assertEquals(initial?.key, "Y", "the initial mirror reads the key body");
    assertEquals(
      initial?.modifiers,
      "accel",
      "the initial mirror reads the modifiers",
    );
    assertEquals(
      initial?.label,
      "Nora Temporary Key",
      "menuitem labels resolve through the key element id",
    );
    assertEquals(
      initial?.systemAssigned,
      false,
      "the temporary key starts without a system assignment",
    );

    keyEl.setAttribute("data-has-system-shortcut", "true");
    await waitForCondition(
      () => getTemporaryEntry()?.systemAssigned === true,
      "the mirror should observe a system-assignment attribute change",
    );
    const systemChangeResult = keySyncService.changeKey(TEMPORARY_KEY_ID, {
      modifiers: "accel,shift",
      key: "Z",
    });
    assertEquals(
      systemChangeResult.ok,
      false,
      "system-assigned keys reject changeKey before writing",
    );
    const systemResetResult = keySyncService.resetKey(TEMPORARY_KEY_ID);
    assertEquals(
      systemResetResult.ok,
      false,
      "system-assigned keys reject resetKey before writing",
    );
    assertEquals(
      keyEl.getAttribute("key"),
      "Y",
      "rejected system-assigned writes leave the live key unchanged",
    );
    keyEl.removeAttribute("data-has-system-shortcut");
    await waitForCondition(
      () => getTemporaryEntry()?.systemAssigned === false,
      "the mirror should observe removal of the system assignment",
    );

    const changeResult = keySyncService.changeKey(TEMPORARY_KEY_ID, {
      modifiers: "accel,shift",
      key: "Z",
    });
    assertEquals(
      changeResult.ok,
      true,
      "changing the temporary key should succeed",
    );
    const changed = getTemporaryEntry();
    assertEquals(changed?.key, "Z", "changeKey updates the live mirror");
    assertEquals(
      changed?.modifiers,
      "accel,shift",
      "changeKey updates mirrored modifiers",
    );
    assertEquals(
      changed?.customized,
      true,
      "changeKey marks the mirror entry as customized",
    );
    assertEquals(
      listenerSawCustomizedKey,
      true,
      "changeKey notifies listeners with the customized mirror",
    );

    const resetResult = keySyncService.resetKey(TEMPORARY_KEY_ID);
    assertEquals(
      resetResult.ok,
      true,
      "resetting the temporary key should succeed",
    );
    const reset = getTemporaryEntry();
    assertEquals(reset?.key, "Y", "resetKey restores the original key");
    assertEquals(
      reset?.modifiers,
      "accel",
      "resetKey restores the original modifiers",
    );
    assertEquals(
      reset?.customized,
      false,
      "resetKey clears the customized flag",
    );
  } finally {
    keySyncService.removeListener(listener);
    if (getTemporaryEntry()?.customized) {
      keySyncService.resetKey(TEMPORARY_KEY_ID);
    }
    keyEl.remove();
    menuitem.remove();
    await waitForCondition(
      () => getTemporaryEntry() === undefined,
      "the mirror should observe removal of the temporary key",
    );
  }
}

async function testAddedKeysetIsObservedAndRemoved(): Promise<void> {
  keySyncService.init();
  const mainKeyset = document.getElementById("mainKeyset");
  assert(mainKeyset, "the browser test window should expose mainKeyset");
  const parent = mainKeyset.parentNode;
  assert(parent, "mainKeyset should have a parent in the browser document");

  const keyset = document.createXULElement("keyset");
  keyset.id = TEMPORARY_KEYSET_ID;
  const keyEl = document.createXULElement("key");
  keyEl.id = TEMPORARY_KEYSET_KEY_ID;
  keyEl.setAttribute("modifiers", "accel");
  keyEl.setAttribute("key", "X");
  keyset.appendChild(keyEl);

  const getTemporaryEntry = (): FirefoxKeyEntry | undefined =>
    keySyncService.getKeys().find((entry) =>
      entry.id === TEMPORARY_KEYSET_KEY_ID
    );

  try {
    parent.appendChild(keyset);
    await waitForCondition(
      () => getTemporaryEntry() !== undefined,
      "the mirror should observe a keyset added beside mainKeyset",
    );
    assertEquals(
      getTemporaryEntry()?.key,
      "X",
      "the added keyset contributes its key to the mirror",
    );

    keyset.remove();
    await waitForCondition(
      () => getTemporaryEntry() === undefined,
      "the mirror should observe removal of the added keyset",
    );
  } finally {
    if (keyset.isConnected) {
      keyset.remove();
    }
  }
}

function testResetKeyUnknownIdFailsWithoutWrite(): void {
  keySyncService.init();
  const result = keySyncService.resetKey(UNKNOWN_KEY_ID);
  assertEquals(
    result.ok,
    false,
    "resetting an unknown key id must be rejected",
  );
  assert(
    typeof result.error === "string" && result.error.length > 0,
    "a rejected resetKey should carry an error message",
  );
}

function testListenerRegistrationIsSafeAndIdempotent(): void {
  keySyncService.init();
  const listener = (_keys: FirefoxKeyEntry[]): void => {};
  keySyncService.addListener(listener);
  // Duplicate registration must not throw (the service deduplicates).
  keySyncService.addListener(listener);
  // Repeated and unregistered removals must both be no-ops.
  keySyncService.removeListener(listener);
  keySyncService.removeListener(listener);
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "init does not throw and is idempotent",
      fn: testInitDoesNotThrowAndIsIdempotent,
    },
    {
      name: "getKeys returns a well-formed mirror snapshot",
      fn: testGetKeysReturnsWellFormedSnapshot,
    },
    {
      name: "changeKey rejects unknown key ids without writing",
      fn: testChangeKeyUnknownIdFailsWithoutWrite,
    },
    {
      name: "changeKey rejects internal keys",
      fn: testChangeKeyInternalKeyIsRejected,
    },
    {
      name: "temporary key mirror write and reset roundtrip",
      fn: testTemporaryKeyMirrorWriteResetRoundtrip,
    },
    {
      name: "added keyset is observed and removed",
      fn: testAddedKeysetIsObservedAndRemoved,
    },
    {
      name: "resetKey rejects unknown key ids without writing",
      fn: testResetKeyUnknownIdFailsWithoutWrite,
    },
    {
      name: "listener add/remove is safe and idempotent",
      fn: testListenerRegistrationIsSafeAndIdempotent,
    },
  ];
  await runTests("NRKeySyncService.test.ts", tests);
}
