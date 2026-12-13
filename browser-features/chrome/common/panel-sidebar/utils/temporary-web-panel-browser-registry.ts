// SPDX-License-Identifier: MPL-2.0

import { TEMPORARY_WEB_PANEL_BROWSER_IDS_SHARED_KEY } from "#modules/common/temporary-web-panel-types.ts";
import type { WritableSharedDataLike } from "./web-panel-types.ts";

function defaultSharedData(): WritableSharedDataLike {
  return Services.ppmm.sharedData as unknown as WritableSharedDataLike;
}

function readBrowserIds(sharedData: WritableSharedDataLike): number[] {
  const value = sharedData.get(TEMPORARY_WEB_PANEL_BROWSER_IDS_SHARED_KEY);
  return Array.isArray(value)
    ? value.filter((id): id is number => typeof id === "number")
    : [];
}

function writeBrowserIds(
  sharedData: WritableSharedDataLike,
  browserIds: number[],
): void {
  if (browserIds.length) {
    sharedData.set(TEMPORARY_WEB_PANEL_BROWSER_IDS_SHARED_KEY, browserIds);
  } else {
    sharedData.delete(TEMPORARY_WEB_PANEL_BROWSER_IDS_SHARED_KEY);
  }
}

function isValidBrowserId(browserId: number): boolean {
  return Number.isSafeInteger(browserId) && browserId > 0;
}

export function registerTemporaryWebPanelBrowserId(
  browserId: number,
  sharedData: WritableSharedDataLike = defaultSharedData(),
): void {
  if (!isValidBrowserId(browserId)) {
    return;
  }
  const browserIds = readBrowserIds(sharedData);
  if (browserIds.includes(browserId)) {
    return;
  }
  writeBrowserIds(sharedData, [...browserIds, browserId]);
  sharedData.flush();
}

export function unregisterTemporaryWebPanelBrowserId(
  browserId: number,
  sharedData: WritableSharedDataLike = defaultSharedData(),
): void {
  const browserIds = readBrowserIds(sharedData);
  if (!browserIds.includes(browserId)) {
    return;
  }
  writeBrowserIds(sharedData, browserIds.filter((id) => id !== browserId));
  // A stale id would keep window.close enabled, so removal cannot wait for
  // the next idle flush.
  sharedData.flush();
}
