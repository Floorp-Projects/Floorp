// SPDX-License-Identifier: MPL-2.0

const modules = import.meta.glob<{ overrides?: (() => unknown)[] }>(
  "./modules/*/index.ts",
);
// Only the Vite catalog can define a common feature key. Never normalize
// arbitrary preference strings into a different, enabled feature's path.
const catalog = new Map(
  Object.entries(modules).map(([path, load]) => [
    path.replace("./modules/", "./"),
    load,
  ]),
);

function reportFailure() {
  try {
    console.error("[Overrides] Failed to apply a static override");
  } catch {
    // No exception or preference data belongs in diagnostics.
  }
}

export class Overrides {
  private static instance: Overrides;
  public static getInstance() {
    if (!Overrides.instance) {
      Overrides.instance = new Overrides();
    }
    return Overrides.instance;
  }

  constructor() {
    this.loadOverrides();
  }

  get loadedModules(): string[] {
    try {
      const selected: { common?: unknown } | null = JSON.parse(
        Services.prefs.getStringPref("noraneko.features.enabled", "{}"),
      );
      if (selected && Object.hasOwn(selected, "common")) {
        const common = selected.common;
        if (
          Array.isArray(common) &&
          common.every((key) => typeof key === "string")
        ) {
          return common;
        }
      }
    } catch {
      reportFailure();
    }
    return [];
  }

  private loadOverrides() {
    const target = document;
    const current = () => !globalThis.closed && globalThis.document === target;
    for (const key of new Set(this.loadedModules)) {
      if (!current()) return;
      const load = catalog.get(key);
      if (!load) continue;
      // Imports are independent. Don't hold a peer behind a pending import,
      // or let a late callback patch a replacement browser document.
      void (async () => {
        const { overrides } = await load();
        for (const apply of overrides ?? []) {
          if (!current()) return;
          await apply();
        }
      })().catch(reportFailure);
    }
  }
}
