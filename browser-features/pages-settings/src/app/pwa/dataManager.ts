import { rpc } from "../../lib/rpc/rpc.ts";
import type {
  TProgressiveWebAppFormData,
  TProgressiveWebAppObject,
} from "@/types/pref.ts";
import type { PwaBridge } from "./types.ts";

const bridge = globalThis as typeof globalThis & PwaBridge;

export function hasPwaContainers() {
  return typeof bridge.NRGetContainers === "function";
}

function requireConfirmation(result: unknown) {
  if (result !== "ok") {
    throw new Error(typeof result === "string" ? result : "unconfirmed");
  }
}

export async function savePwaSettings(
  settings: TProgressiveWebAppFormData,
): Promise<void> {
  if (Object.keys(settings).length === 0) {
    return;
  }

  const { enabled, ...configs } = settings;

  await Promise.all([
    rpc.setStringPref("floorp.browser.ssb.config", JSON.stringify(configs)),
    rpc.setBoolPref("floorp.browser.ssb.enabled", enabled),
  ]);
}

export async function getPwaSettings(): Promise<TProgressiveWebAppFormData> {
  const [enabled, configStr] = await Promise.all([
    rpc.getBoolPref("floorp.browser.ssb.enabled"),
    rpc.getStringPref("floorp.browser.ssb.config"),
  ]);

  const configs = configStr ? JSON.parse(configStr) : {};

  return {
    enabled,
    ...configs,
  };
}

export function getInstalledApps(): Promise<TProgressiveWebAppObject> {
  return new Promise((resolve, _reject) => {
    try {
      bridge.NRGetInstalledApps((installedApps: string) => {
        if (!installedApps) {
          resolve({});
          return;
        }
        try {
          const parsed = JSON.parse(installedApps);
          resolve(parsed);
        } catch (_e) {
          console.error("Failed to parse installed apps:", installedApps);
          resolve({});
        }
      });
    } catch (e) {
      console.error("Failed to get installed apps:", e);
      resolve({});
    }
  });
}

export async function renamePwaApp(id: string, newName: string): Promise<void> {
  requireConfirmation(await bridge.NRRenameSsb(id, newName));
}

export async function uninstallPwaApp(id: string): Promise<void> {
  requireConfirmation(await bridge.NRUninstallSsb(id));
}

export type Container = {
  userContextId: number;
  name: string;
  color: string;
};

export function getContainers(): Promise<Container[]> {
  return new Promise((resolve, _reject) => {
    try {
      if (typeof bridge.NRGetContainers !== "function") {
        resolve([]);
        return;
      }
      bridge.NRGetContainers((containersJson: string) => {
        try {
          resolve(JSON.parse(containersJson));
        } catch (e) {
          console.error(
            "[PWA:dataManager] Failed to parse containers JSON:",
            e,
          );
          resolve([]);
        }
      });
    } catch (e) {
      console.error("[PWA:dataManager] Failed to get containers:", e);
      resolve([]);
    }
  });
}

export async function setSsbContainer(
  id: string,
  userContextId: number,
): Promise<void> {
  requireConfirmation(await bridge.NRSetSsbContainer?.(id, userContextId));
}
