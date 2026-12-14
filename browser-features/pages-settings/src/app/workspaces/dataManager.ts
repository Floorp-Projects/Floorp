import { rpc } from "../../lib/rpc/rpc.ts";
import type { WorkspacesFormData } from "../../types/pref.ts";

const WORKSPACES_INIT_TOPIC = "floorp.workspaces.initialize";

type InitializeResult = {
  success: boolean;
  error?: string | null;
};

export async function initializeWorkspaces(reason?: string): Promise<boolean> {
  const globalWindow = window as unknown as {
    NRInitializeWorkspaces?: (
      reason?: string | null,
    ) => Promise<InitializeResult> | InitializeResult;
    Services?: {
      obs?: {
        notifyObservers: (
          subject: unknown,
          topic: string,
          data?: string | null,
        ) => void;
      };
    };
  };

  if (typeof globalWindow.NRInitializeWorkspaces === "function") {
    try {
      const result = await globalWindow.NRInitializeWorkspaces(reason ?? null);
      if (result?.success) {
        return true;
      }

      console.error(
        "initializeWorkspaces: actor reported failure",
        result?.error,
      );
      return false;
    } catch (error) {
      console.error(
        "initializeWorkspaces: actor call threw an exception",
        error,
      );
      return false;
    }
  }

  try {
    const observers = globalWindow.Services?.obs;
    if (typeof observers?.notifyObservers === "function") {
      observers.notifyObservers(null, WORKSPACES_INIT_TOPIC, reason ?? null);
      return true;
    }
  } catch (error) {
    console.error("initializeWorkspaces: fallback notification failed", error);
  }

  console.error("initializeWorkspaces: no available transport to initialize");
  return false;
}

const CONFIG = "floorp.workspaces.v4.config";
const ENABLED = "floorp.workspaces.enabled";
const defaults: Omit<WorkspacesFormData, "enabled"> = {
  manageOnBms: false,
  showWorkspaceNameOnToolbar: false,
  closePopupAfterClick: true,
  exitOnLastTabClose: false,
};
const fields = Object.keys(defaults) as (keyof typeof defaults)[];

async function readConfig() {
  const { value: raw, typeMismatch } = await rpc.getStringPrefState(CONFIG);
  if (typeMismatch) return null;
  // Only an absent pref can start from defaults. As in chrome, omitted
  // legacy fields are valid, but an incompatible known value blocks writes.
  const stored: unknown = raw === null ? {} : JSON.parse(raw);
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
    return null;
  }
  const values = { ...defaults, ...stored };
  if (fields.some((field) => typeof values[field] !== "boolean")) return null;
  return { raw, stored, values };
}

export async function getWorkspaceSettings(): Promise<
  WorkspacesFormData | null
> {
  try {
    const [enabled, config] = await Promise.all([
      rpc.getBoolPref(ENABLED),
      readConfig(),
    ]);
    if (enabled === null || !config) return null;
    // Unexposed properties stay on disk. An extra "enabled" key cannot
    // override the separate enable preference or enter the form.
    const form = { enabled, ...defaults };
    for (const field of fields) form[field] = config.values[field];
    return form;
  } catch {
    // Neither parser errors nor RPC exceptions belong in page diagnostics.
    return null;
  }
}

export async function saveWorkspaceSettings(
  settings: WorkspacesFormData,
  previous: WorkspacesFormData | null,
): Promise<null | void> {
  if (
    !previous || typeof settings.enabled !== "boolean" ||
    fields.some((field) => typeof settings[field] !== "boolean")
  ) {
    return null;
  }
  try {
    // The queued form can outlive the bytes it was created from. Apply
    // only local edits to the latest validated object, preserving unknown
    // fields and other windows' choices. Do not retry a failed comparison.
    const current = await readConfig();
    if (!current) return null;
    const changes: Partial<typeof defaults> = {};
    for (const field of fields) {
      if (settings[field] !== previous[field]) changes[field] = settings[field];
    }
    if (Object.keys(changes).length) {
      const result = await rpc.compareAndSetStringPref(
        CONFIG,
        current.raw,
        JSON.stringify({ ...current.stored, ...changes }),
      );
      if (!result.updated) return null;
    }
    if (settings.enabled !== previous.enabled) {
      const result = await rpc.compareAndSetBoolPref(
        ENABLED,
        previous.enabled,
        settings.enabled,
      );
      if (!result.updated && result.currentValue !== settings.enabled) {
        return null;
      }
    }
  } catch {
    return null;
  }
}
