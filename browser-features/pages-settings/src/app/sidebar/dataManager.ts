import { samePanelTarget } from "../../../../chrome/common/panel-sidebar/utils/panel-load.ts";
import { rpc } from "@/lib/rpc/rpc.ts";
import type { PanelSidebarFormData } from "@/types/pref.ts";
import type {
  Panel,
  Panels,
} from "../../../../chrome/common/panel-sidebar/utils/type.ts";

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

const PANELS_PREF = "floorp.panelSidebar.data";

/** Decode the panel list from the current serialized preference. */
function parsePanelsList(value: string | null): Panels | null {
  if (!value) return null;
  try {
    return JSON.parse(value).data || [];
  } catch (error) {
    console.error("Failed to parse panel sidebar data:", error);
    return null;
  }
}

/** Read the latest saved sidebar panels. */
export async function getPanelsList(): Promise<Panels | null> {
  return parsePanelsList(await rpc.getStringPref(PANELS_PREF));
}

/** Reapply the operation to the latest list if another writer saves first. */
async function changePanelsList(
  update: (panels: Panels) => Panels,
): Promise<Panels> {
  let previous = await rpc.getStringPref(PANELS_PREF);
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = parsePanelsList(previous);
    if (!current) throw new Error("Could not read Panel Sidebar settings");
    const data = update(current);
    const value = JSON.stringify({ data });
    const result = await rpc.compareAndSetStringPref(
      PANELS_PREF,
      previous,
      value,
    );
    if (result.updated || result.currentValue === value) return data;
    if (result.typeMismatch) break;
    previous = result.currentValue;
  }
  throw new Error("Panel Sidebar settings changed while saving");
}

/** Move a panel in the latest saved list, preserving concurrent edits and deletions. */
export function reorderPanel(
  panelId: string,
  targetId: string,
): Promise<Panels> {
  return changePanelsList((panels) => {
    const from = panels.findIndex((panel) => panel.id === panelId);
    const to = panels.findIndex((panel) => panel.id === targetId);
    if (from < 0 || to < 0 || from === to) return panels;
    const reordered = [...panels];
    const [panel] = reordered.splice(from, 1);
    reordered.splice(to, 0, panel);
    return reordered;
  });
}

/** Append a new panel to the saved list. */
export async function addPanel(panel: Panel): Promise<void> {
  await changePanelsList((panels) => {
    if (panels.some((item) => item.id === panel.id)) {
      throw new PanelTargetChangedError();
    }
    return [...panels, panel];
  });
}

export class PanelTargetChangedError extends Error {
  constructor() {
    super("Panel target changed; reopen the editor or confirmation");
    this.name = "PanelTargetChangedError";
  }
}

/** Merge only the edited fields, and reject a stale editor's destination. */
export async function updatePanel(
  updatedPanel: Panel,
  originalPanel: Panel,
): Promise<void> {
  const changes = Object.fromEntries(
    (Object.keys(updatedPanel) as Array<keyof Panel>)
      .filter((key) =>
        key !== "id" && key !== "loadAtStartupForBadges" &&
        key !== "badgeStartupIdentity" &&
        !Object.is(updatedPanel[key], originalPanel[key])
      )
      .map((key) => [key, updatedPanel[key]]),
  ) as Partial<Panel>;
  await changePanelsList((panels) => {
    const matches = panels.filter((panel) => panel.id === originalPanel.id);
    if (matches.length !== 1) throw new PanelTargetChangedError();
    const current = matches[0];
    if (
      updatedPanel.id !== originalPanel.id || !current ||
      !samePanelTarget(current, originalPanel)
    ) throw new PanelTargetChangedError();
    return panels.map((panel) => {
      if (panel.id !== updatedPanel.id) return panel;
      const merged = { ...panel, ...changes };
      return {
        ...merged,
        badgeStartupIdentity: samePanelTarget(panel, merged)
          ? panel.badgeStartupIdentity
          : undefined,
        loadAtStartupForBadges: samePanelTarget(panel, merged)
          ? panel.loadAtStartupForBadges
          : false,
      };
    });
  });
}

/** Delete only the destination/container the confirmation actually displayed. */
export async function deletePanel(target: Panel): Promise<void> {
  await changePanelsList((panels) => {
    const matches = panels.filter((panel) => panel.id === target.id);
    if (matches.length > 1) throw new PanelTargetChangedError();
    const current = matches[0];
    if (current && !samePanelTarget(current, target)) {
      throw new PanelTargetChangedError();
    }
    return panels.filter((panel) => panel.id !== target.id);
  });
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
