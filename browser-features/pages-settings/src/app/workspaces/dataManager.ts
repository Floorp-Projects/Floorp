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

let workspaceConfigWriteQueue: Promise<unknown> = Promise.resolve();

/**
 * Runs workspace config writes one at a time.
 *
 * A failed write does not block later writes; each caller still receives its
 * own rejection through the returned promise.
 */
function queueWorkspaceConfigWrite(write: () => Promise<void>): Promise<void> {
  const pending = workspaceConfigWriteQueue.then(write, write);
  workspaceConfigWriteQueue = pending.catch(() => undefined);
  return pending;
}

/**
 * Updates only panel sidebar visibility while preserving every other
 * workspace setting, including keys unknown to this version of Floorp.
 */
export function saveWorkspacePanelSidebarVisibility(
  manageOnBms: boolean,
): Promise<void> {
  return queueWorkspaceConfigWrite(async () => {
    const oldConfig = await getWorkspacesConfigsExcludeEnabled();
    if (!oldConfig) throw new Error("Workspace configs are unavailable");
    await rpc.setStringPref(
      "floorp.workspaces.v4.config",
      JSON.stringify({ ...oldConfig, manageOnBms }),
    );
  });
}

/**
 * Saves settings owned by the Workspaces page.
 *
 * Panel sidebar visibility is intentionally preserved from the latest stored
 * config because that setting is owned by Panel Sidebar settings.
 */
export function saveWorkspaceSettings(
  settings: WorkspacesFormData,
): Promise<null | void> {
  if (Object.keys(settings).length === 0) {
    return Promise.resolve();
  }

  const write = async () => {
    const oldConfig = await getWorkspacesConfigsExcludeEnabled();
    const newConfigs = {
      ...oldConfig,
      showWorkspaceNameOnToolbar: settings.showWorkspaceNameOnToolbar,
      closePopupAfterClick: settings.closePopupAfterClick,
      exitOnLastTabClose: settings.exitOnLastTabClose,
    };

    // Finish each write before reporting success or failure to the save queue.
    await rpc.setStringPref(
      "floorp.workspaces.v4.config",
      JSON.stringify(newConfigs),
    );
    await rpc.setBoolPref(
      "floorp.workspaces.enabled",
      Boolean(settings.enabled),
    );
  };
  return queueWorkspaceConfigWrite(write);
}

export async function getWorkspaceSettings(): Promise<
  WorkspacesFormData | null
> {
  await workspaceConfigWriteQueue;
  const [enabled, configs] = await Promise.all([
    getWorkspacesEnabled(),
    getWorkspacesConfigsExcludeEnabled(),
  ]);
  if (enabled === null || configs === null) {
    return null;
  }

  return {
    enabled,
    ...configs,
  };
}

async function getWorkspacesEnabled(): Promise<boolean | null> {
  return await rpc.getBoolPref("floorp.workspaces.enabled");
}

async function getWorkspacesConfigsExcludeEnabled(): Promise<
  Omit<
    WorkspacesFormData,
    "enabled"
  > | null
> {
  const defaultConfigs = {
    manageOnBms: false,
    showWorkspaceNameOnToolbar: false,
    closePopupAfterClick: true,
    exitOnLastTabClose: false,
  };

  const result = await rpc.getStringPref("floorp.workspaces.v4.config");
  if (!result) {
    return defaultConfigs;
  }

  try {
    const userConfigs = JSON.parse(result);
    return { ...defaultConfigs, ...userConfigs };
  } catch (e) {
    console.error(
      "Failed to parse workspace configuration, falling back to defaults:",
      e,
    );
    return defaultConfigs;
  }
}
