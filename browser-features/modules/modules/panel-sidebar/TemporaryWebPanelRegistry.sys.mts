// SPDX-License-Identifier: MPL-2.0

import {
  TEMPORARY_WEB_PANEL_BROWSER_IDS_SHARED_KEY,
  TemporaryWebPanelRegistryStore,
} from "../../common/temporary-web-panel-types.ts";

function unpublishBrowserIds(browserIds: number[]): void {
  const sharedData = Services.ppmm.sharedData;
  const published = sharedData.get(TEMPORARY_WEB_PANEL_BROWSER_IDS_SHARED_KEY);
  if (!Array.isArray(published)) {
    return;
  }
  const remaining = published.filter((browserId): browserId is number =>
    typeof browserId === "number" && !browserIds.includes(browserId)
  );
  if (remaining.length) {
    sharedData.set(TEMPORARY_WEB_PANEL_BROWSER_IDS_SHARED_KEY, remaining);
  } else {
    sharedData.delete(TEMPORARY_WEB_PANEL_BROWSER_IDS_SHARED_KEY);
  }
  sharedData.flush();
}

export const TemporaryWebPanelRegistry = new TemporaryWebPanelRegistryStore(
  unpublishBrowserIds,
);
