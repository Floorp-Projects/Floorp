// SPDX-License-Identifier: MPL-2.0

import {
  TEMPORARY_WEB_PANEL_BROWSER_IDS_SHARED_KEY,
} from "../common/temporary-web-panel-types.ts";

export class NRTemporaryWebPanelChild extends JSWindowActorChild {
  handleEvent(event: Event): void {
    if (
      event.type !== "DOMDocElementInserted" ||
      event.target !== this.document ||
      this.browsingContext?.parent
    ) {
      return;
    }

    const sharedData = Services.cpmm.sharedData;
    const browserIds = sharedData?.get(
      TEMPORARY_WEB_PANEL_BROWSER_IDS_SHARED_KEY,
    );
    const browserId = this.browsingContext?.browserId;
    if (
      !Array.isArray(browserIds) || typeof browserId !== "number" ||
      browserId <= 0 || !browserIds.includes(browserId)
    ) {
      return;
    }

    try {
      this.contentWindow?.windowUtils.allowScriptsToClose();
    } catch (error) {
      console.error("[NRTemporaryWebPanel]", error);
    }
  }
}
