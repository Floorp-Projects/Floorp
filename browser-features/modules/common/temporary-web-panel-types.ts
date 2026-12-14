/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this file,
 * You can obtain one at http://mozilla.org/MPL/2.0/. */

import * as t from "io-ts";

export const TEMPORARY_WEB_PANEL_PREF_NAME =
  "floorp.panelSidebar.temporaryWebPanel";
export const TEMPORARY_WEB_PANEL_BROWSER_IDS_SHARED_KEY =
  "floorp:temporaryWebPanelBrowserIds";

export const zTemporaryWebPanelConfig = t.type({
  enabled: t.boolean,
  query: t.type({
    mode: t.union([
      t.literal("default"),
      t.literal("engine"),
      t.literal("custom"),
    ]),
    engineId: t.union([t.string, t.null]),
    template: t.string,
  }),
  urlTemplate: t.string,
  width: t.number,
  zoomLevel: t.union([t.number, t.null, t.undefined]),
  container: t.type({
    mode: t.union([
      t.literal("inherit"),
      t.literal("none"),
      t.literal("fixed"),
    ]),
    userContextId: t.number,
  }),
  userAgent: t.boolean,
  icon: t.union([t.string, t.null, t.undefined]),
});

export type TemporaryWebPanelConfig = t.TypeOf<
  typeof zTemporaryWebPanelConfig
>;

export const defaultTemporaryWebPanelConfig: TemporaryWebPanelConfig = {
  enabled: false,
  query: {
    mode: "default",
    engineId: null,
    template: "",
  },
  urlTemplate: "",
  width: 0,
  zoomLevel: null,
  container: {
    mode: "inherit",
    userContextId: 0,
  },
  userAgent: false,
  icon: "",
};

export type TemporaryWebPanelSource =
  | "current-page"
  | "link"
  | "selection-url"
  | "clipboard-url"
  | "text";

export interface TemporaryWebPanelInstance {
  id: string;
  url: string;
  width: number;
  icon?: string | null;
  userContextId: number;
  zoomLevel?: number | null;
  userAgent?: boolean | null;
  postDataBody?: string;
  source: TemporaryWebPanelSource;
  createdAt: number;
}

export function parseTemporaryWebPanelConfig(
  value: string | null,
): TemporaryWebPanelConfig | null {
  if (!value) {
    return null;
  }
  try {
    const decoded = zTemporaryWebPanelConfig.decode(JSON.parse(value));
    return decoded._tag === "Right" ? decoded.right : null;
  } catch {
    return null;
  }
}

export function serializeTemporaryWebPanelConfig(
  config: TemporaryWebPanelConfig,
): string {
  return JSON.stringify(config);
}

interface TemporaryWebPanelRegistryRecord {
  instance: TemporaryWebPanelInstance;
  owner?: object;
}

export class TemporaryWebPanelRegistryStore {
  private records = new Map<string, TemporaryWebPanelRegistryRecord>();
  private panelIdsByBrowserId = new Map<number, string>();
  private closeListeners = new Set<(panelId: string) => void>();

  constructor(
    private readonly onBrowserIdsRemoved?: (browserIds: number[]) => void,
  ) {}

  register(instance: TemporaryWebPanelInstance, owner?: object): void {
    this.records.set(instance.id, { instance, owner });
  }

  get(panelId: string): TemporaryWebPanelInstance | null {
    return this.records.get(panelId)?.instance ?? null;
  }

  update(
    panelId: string,
    updates: Partial<Omit<TemporaryWebPanelInstance, "id" | "createdAt">>,
  ): TemporaryWebPanelInstance | null {
    const record = this.records.get(panelId);
    if (!record) {
      return null;
    }
    Object.assign(record.instance, updates);
    return record.instance;
  }

  remove(panelId: string): void {
    this.records.delete(panelId);
    const removedBrowserIds: number[] = [];
    for (const [browserId, mappedPanelId] of this.panelIdsByBrowserId) {
      if (mappedPanelId === panelId) {
        this.panelIdsByBrowserId.delete(browserId);
        removedBrowserIds.push(browserId);
      }
    }
    if (removedBrowserIds.length) {
      this.onBrowserIdsRemoved?.(removedBrowserIds);
    }
  }

  removeForOwner(owner: object): void {
    for (const [panelId, record] of this.records) {
      if (record.owner === owner) {
        this.remove(panelId);
      }
    }
  }

  registerBrowserId(panelId: string, browserId: number): void {
    if (
      !this.records.has(panelId) || !Number.isSafeInteger(browserId) ||
      browserId <= 0
    ) {
      return;
    }
    this.panelIdsByBrowserId.set(browserId, panelId);
  }

  unregisterBrowserId(browserId: number): void {
    this.panelIdsByBrowserId.delete(browserId);
  }

  getPanelIdForBrowserId(browserId: number): string | null {
    return this.panelIdsByBrowserId.get(browserId) ?? null;
  }

  onCloseRequest(listener: (panelId: string) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  notifyCloseRequested(panelId: string): void {
    if (!this.records.has(panelId)) {
      return;
    }
    for (const listener of this.closeListeners) {
      try {
        listener(panelId);
      } catch (error) {
        console.error(
          "[TemporaryWebPanelRegistry] close listener failed",
          error,
        );
      }
    }
  }
}
