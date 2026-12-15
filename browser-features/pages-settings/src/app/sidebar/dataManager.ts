import { rpc } from "@/lib/rpc/rpc.ts";
import type { PanelSidebarFormData } from "@/types/pref.ts";
import type {
  Panel,
  Panels,
} from "../../../../chrome/common/panel-sidebar/utils/type.ts";
import {
  defaultTemporaryWebPanelConfig,
  parseTemporaryWebPanelConfig,
  serializeTemporaryWebPanelConfig,
  TEMPORARY_WEB_PANEL_PREF_NAME,
  type TemporaryWebPanelConfig,
} from "../../../../modules/common/temporary-web-panel-types.ts";

import type { Container, ExtensionPanel, StaticPanel } from "./types.ts";

export function getStaticPanelDisplayName(
  value: string | null,
  // deno-lint-ignore ban-types
  t: Function,
): string {
  if (!value) return t("panelSidebar.untitled");

  const staticPanelKey = value.replace("floorp//", "");
  return t(`panelSidebar.staticPanels.${staticPanelKey}`) || value;
}

let panelConfigWriteQueue: Promise<unknown> = Promise.resolve();

export function savePanelSidebarSettings(
  data: PanelSidebarFormData,
): Promise<void> {
  const { enabled, ...configData } = data;
  const write = async () => {
    const previous = await rpc.getStringPref("floorp.panelSidebar.config");
    const config = { ...(previous ? JSON.parse(previous) : {}), ...configData };
    await Promise.all([
      rpc.setBoolPref("floorp.panelSidebar.enabled", enabled),
      rpc.setStringPref("floorp.panelSidebar.config", JSON.stringify(config)),
    ]);
  };
  const pending = panelConfigWriteQueue.then(write, write);
  panelConfigWriteQueue = pending.catch(() => undefined);
  return pending;
}

export async function getPanelSidebarSettings(): Promise<
  PanelSidebarFormData | null
> {
  await panelConfigWriteQueue;
  const [enabled, configResult] = await Promise.all([
    rpc.getBoolPref("floorp.panelSidebar.enabled"),
    rpc.getStringPref("floorp.panelSidebar.config"),
  ]);

  if (!configResult) {
    return null;
  }

  const config = JSON.parse(configResult);
  return {
    enabled: enabled ?? true,
    overlay: config.overlay ?? false,
    openOnHover: config.openOnHover ?? false,
    autoUnload: config.autoUnload,
    position_start: config.position_start,
    globalWidth: config.globalWidth,
    displayed: config.displayed ?? false,
    webExtensionRunningEnabled: config.webExtensionRunningEnabled ?? false,
  };
}

export async function getPanelsList(): Promise<Panels | null> {
  const result = await rpc.getStringPref("floorp.panelSidebar.data");
  if (!result) {
    return null;
  }

  try {
    const data = JSON.parse(result);
    return data.data || [];
  } catch (e) {
    console.error("Failed to parse panel sidebar data:", e);
    return null;
  }
}

export async function savePanelsList(panels: Panels): Promise<void> {
  await rpc.setStringPref(
    "floorp.panelSidebar.data",
    JSON.stringify({ data: panels }),
  );
}

export async function addPanel(panel: Panel): Promise<void> {
  const panels = await getPanelsList();
  if (!panels) {
    return;
  }

  await savePanelsList([...panels, panel]);
}

export async function updatePanel(updatedPanel: Panel): Promise<void> {
  const panels = await getPanelsList();
  if (!panels) {
    return;
  }

  const updatedPanels = panels.map((panel) =>
    panel.id === updatedPanel.id ? updatedPanel : panel
  );

  await savePanelsList(updatedPanels);
}

export async function deletePanel(panelId: string): Promise<void> {
  const panels = await getPanelsList();
  if (!panels) {
    return;
  }

  const filteredPanels = panels.filter((panel) => panel.id !== panelId);
  await savePanelsList(filteredPanels);
}

const containersCache: Container[] = [];
const staticPanelsCache: StaticPanel[] = [];
const extensionPanelsCache: ExtensionPanel[] = [];

const fetchState = {
  isGettingContainers: false,
  isGettingStaticPanels: false,
  isGettingExtensionPanels: false,
};

export function getContainers(): Promise<Container[]> {
  if (containersCache.length > 0) {
    return Promise.resolve(containersCache);
  }

  if (fetchState.isGettingContainers) {
    return new Promise((resolve) => {
      const checkInterval = setInterval(() => {
        if (!fetchState.isGettingContainers) {
          clearInterval(checkInterval);
          resolve(containersCache);
        }
      }, 100);
    });
  }

  fetchState.isGettingContainers = true;

  // deno-lint-ignore no-explicit-any
  if (typeof (window as any).NRGetContainerContexts !== "function") {
    console.error("NRGetContainerContexts is not available");
    fetchState.isGettingContainers = false;
    return Promise.resolve([]);
  }

  try {
    return new Promise<Container[]>((resolve) => {
      const timeoutId = setTimeout(() => {
        console.error("Containers fetch timed out");
        fetchState.isGettingContainers = false;
        resolve([]);
      }, 5000);

      const callback = (dataStr: string) => {
        clearTimeout(timeoutId);
        try {
          const parsedData = JSON.parse(dataStr);
          const formattedData = Array.isArray(parsedData)
            // deno-lint-ignore no-explicit-any
            ? parsedData.map((container: any) => {
              let containerId: number | string = 0;

              if (container.id === "0") {
                containerId = 0;
              } else {
                try {
                  containerId = Number.parseInt(container.id, 10);
                  if (isNaN(containerId)) {
                    console.error(
                      `Invalid container ID: ${container.id}, using original string`,
                    );
                    containerId = container.id;
                  }
                } catch (error) {
                  console.error(
                    `Error parsing container ID: ${container.id}`,
                    error,
                  );
                  containerId = container.id;
                }
              }

              return {
                id: containerId,
                name: container.label,
                label: container.label,
                icon: container.icon || "",
                color: container.color || "",
              };
            })
            : [];

          containersCache.length = 0;
          containersCache.push(...formattedData);
          fetchState.isGettingContainers = false;

          resolve(formattedData);
        } catch (error) {
          console.error("Failed to parse containers data:", error);
          fetchState.isGettingContainers = false;
          resolve([]);
        }
      };

      // deno-lint-ignore no-explicit-any
      (window as any).NRGetContainerContexts(callback);
    });
  } catch (error) {
    console.error("Failed to get containers:", error);
    fetchState.isGettingContainers = false;
    return Promise.resolve([]);
  }
}

export function getStaticPanels(): Promise<StaticPanel[]> {
  if (staticPanelsCache.length > 0) {
    return Promise.resolve(staticPanelsCache);
  }

  if (fetchState.isGettingStaticPanels) {
    return new Promise((resolve) => {
      const checkInterval = setInterval(() => {
        if (!fetchState.isGettingStaticPanels) {
          clearInterval(checkInterval);
          resolve(staticPanelsCache);
        }
      }, 100);
    });
  }

  fetchState.isGettingStaticPanels = true;

  // deno-lint-ignore no-explicit-any
  if (typeof (window as any).NRGetStaticPanels !== "function") {
    console.error("NRGetStaticPanels is not available");
    fetchState.isGettingStaticPanels = false;
    return Promise.resolve([]);
  }

  try {
    return new Promise<StaticPanel[]>((resolve) => {
      const timeoutId = setTimeout(() => {
        console.error("Static panels fetch timed out");
        fetchState.isGettingStaticPanels = false;
        resolve([]);
      }, 5000);

      const callback = (dataStr: string) => {
        clearTimeout(timeoutId);
        try {
          const parsedData = JSON.parse(dataStr);
          const formattedData = Array.isArray(parsedData)
            // deno-lint-ignore no-explicit-any
            ? parsedData.map((panel: any) => ({
              value: panel.id,
              label: panel.title,
              icon: panel.icon || "",
            }))
            : [];

          staticPanelsCache.length = 0;
          staticPanelsCache.push(...formattedData);
          fetchState.isGettingStaticPanels = false;

          resolve(formattedData);
        } catch (error) {
          console.error("Failed to parse static panels data:", error);
          fetchState.isGettingStaticPanels = false;
          resolve([]);
        }
      };

      // deno-lint-ignore no-explicit-any
      (window as any).NRGetStaticPanels(callback);
    });
  } catch (error) {
    console.error("Failed to get static panels:", error);
    fetchState.isGettingStaticPanels = false;
    return Promise.resolve([]);
  }
}

export function getExtensionPanels(): Promise<ExtensionPanel[]> {
  if (extensionPanelsCache.length > 0) {
    return Promise.resolve(extensionPanelsCache);
  }

  if (fetchState.isGettingExtensionPanels) {
    return new Promise((resolve) => {
      const checkInterval = setInterval(() => {
        if (
          !fetchState.isGettingExtensionPanels
        ) {
          clearInterval(checkInterval);
          resolve(extensionPanelsCache);
        }
      }, 100);
    });
  }

  fetchState.isGettingExtensionPanels = true;

  // deno-lint-ignore no-explicit-any
  if (typeof (window as any).NRGetExtensionPanels !== "function") {
    console.error("NRGetExtensionPanels is not available");
    fetchState.isGettingExtensionPanels = false;
    return Promise.resolve([]);
  }

  try {
    return new Promise<ExtensionPanel[]>((resolve) => {
      const timeoutId = setTimeout(() => {
        console.error("Extension panels fetch timed out");
        fetchState.isGettingExtensionPanels = false;
        resolve([]);
      }, 5000);

      const callback = (dataStr: string) => {
        clearTimeout(timeoutId);
        try {
          const parsedData = JSON.parse(dataStr);
          const formattedData = Array.isArray(parsedData)
            // deno-lint-ignore no-explicit-any
            ? parsedData.map((ext: any) => ({
              extensionId: ext.value,
              title: ext.label,
              iconUrl: ext.icon || "",
            }))
            : [];

          extensionPanelsCache.length = 0;
          extensionPanelsCache.push(...formattedData);
          fetchState.isGettingExtensionPanels = false;

          resolve(formattedData);
        } catch (error) {
          console.error("Failed to parse extension panels data:", error);
          fetchState.isGettingExtensionPanels = false;
          resolve([]);
        }
      };

      // deno-lint-ignore no-explicit-any
      (window as any).NRGetExtensionPanels(callback);
    });
  } catch (error) {
    console.error("Failed to get extension panels:", error);
    fetchState.isGettingExtensionPanels = false;
    return Promise.resolve([]);
  }
}

export async function getTemporaryWebPanelConfig(): Promise<
  TemporaryWebPanelConfig
> {
  const raw = await rpc.getStringPref(TEMPORARY_WEB_PANEL_PREF_NAME);
  return parseTemporaryWebPanelConfig(raw ?? null) ??
    defaultTemporaryWebPanelConfig;
}

export async function saveTemporaryWebPanelConfig(
  config: TemporaryWebPanelConfig,
): Promise<void> {
  await rpc.setStringPref(
    TEMPORARY_WEB_PANEL_PREF_NAME,
    serializeTemporaryWebPanelConfig(config),
  );
}

export interface TemporarySearchEngine {
  id: string;
  identifier?: string;
  name: string;
}

export function getTemporarySearchEngines(): Promise<TemporarySearchEngine[]> {
  // deno-lint-ignore no-explicit-any
  const getEngines = (window as any).NRGetSearchEngines;
  if (typeof getEngines !== "function") {
    return Promise.resolve([]);
  }

  return new Promise((resolve) => {
    const timeoutId = setTimeout(() => resolve([]), 5000);
    try {
      getEngines((dataStr: string) => {
        clearTimeout(timeoutId);
        try {
          const parsed = JSON.parse(dataStr) as unknown;
          resolve(
            Array.isArray(parsed)
              ? parsed.filter((engine): engine is TemporarySearchEngine =>
                !!engine && typeof engine === "object" &&
                typeof (engine as { name?: unknown }).name === "string" &&
                typeof (engine as { id?: unknown }).id === "string"
              )
              : [],
          );
        } catch {
          resolve([]);
        }
      });
    } catch {
      clearTimeout(timeoutId);
      resolve([]);
    }
  });
}
