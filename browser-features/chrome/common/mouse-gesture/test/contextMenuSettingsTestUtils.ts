// SPDX-License-Identifier: MPL-2.0

export type TemporaryAddon = { uninstall(): Promise<void> };
export type TestAddonManager = {
  installTemporaryAddon(file: nsIFile): Promise<TemporaryAddon>;
};

export type ExtensionSetting = {
  id?: string;
  value?: unknown;
} | null;

type ExtensionPreferencesManagerLike = {
  ExtensionPreferencesManager: {
    getSetting(name: string): Promise<ExtensionSetting>;
  };
};

type ExtensionSettingsStoreLike = {
  ExtensionSettingsStore: {
    initialize(): Promise<void>;
    getAllSettings(
      type: string,
      key: string,
    ): Array<{ id: string; value: unknown; enabled: boolean }>;
    removeSetting(id: string, type: string, key: string): unknown;
    _reloadFile(saveChanges?: boolean): Promise<void>;
  };
};

export async function waitFor(
  condition: () => boolean | Promise<boolean>,
  message: string,
  timeoutMs = 5000,
): Promise<void> {
  const start = Date.now();
  while (!(await condition())) {
    if (Date.now() - start > timeoutMs) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export function importExtensionPreferencesManager(): ExtensionPreferencesManagerLike {
  return ChromeUtils.importESModule(
    "resource://gre/modules/ExtensionPreferencesManager.sys.mjs",
  ) as ExtensionPreferencesManagerLike;
}

/** Remove stale temporary-extension ownership from the persistent test profile. */
export async function clearContextMenuShowEventSettings(): Promise<void> {
  const { ExtensionSettingsStore } = ChromeUtils.importESModule(
    "resource://gre/modules/ExtensionSettingsStore.sys.mjs",
  ) as ExtensionSettingsStoreLike;
  await ExtensionSettingsStore.initialize();
  const items = ExtensionSettingsStore.getAllSettings(
    "prefs",
    "contextMenuShowEvent",
  );
  for (const item of items) {
    try {
      ExtensionSettingsStore.removeSetting(
        item.id,
        "prefs",
        "contextMenuShowEvent",
      );
    } catch {
      // A partially written store entry may already be gone. Best-effort cleanup
      // must not prevent the actual regression test from running.
    }
  }
  await ExtensionSettingsStore._reloadFile(true);
}
