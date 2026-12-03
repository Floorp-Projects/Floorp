/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { config } from "#features-chrome/common/designs/configs.ts";
import { createEffect } from "solid-js";
import {
  classifyTabScrollWheel,
  emptyTabScrollWheelState,
} from "./classifier.ts";
import type { TabScrollWheelState } from "./types.ts";

type XULTabElement = XULElement & {
  onwheel?: EventHandler;
  advanceSelectedTab: (aDelta: number, aWrap: boolean) => void;
  on_wheel?: EventHandler;
};

export class TabScroll {
  private wheelState: TabScrollWheelState = emptyTabScrollWheelState();

  private handleOnWheel = (
    event: WheelEvent,
    tabBrowserTabs: XULTabElement,
  ) => {
    if (Services.prefs.getBoolPref("toolkit.tabbox.switchByScrolling")) {
      const decision = classifyTabScrollWheel({
        deltaMode: event.deltaMode,
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        wheelDeltaX: event.wheelDeltaX,
        wheelDeltaY: event.wheelDeltaY,
        timestamp: event.timeStamp,
        isTrusted: event.isTrusted,
        os: Services.appinfo.OS,
      }, this.wheelState);
      this.wheelState = decision.state;

      if (decision.shouldSwitch && decision.direction !== null) {
        if ((decision.direction > 0) !== config().tab.tabScroll.reverse) {
          tabBrowserTabs?.advanceSelectedTab(1, config().tab.tabScroll.wrap);
        } else {
          tabBrowserTabs?.advanceSelectedTab(-1, config().tab.tabScroll.wrap);
        }
      }
      event.preventDefault();
      event.stopPropagation();
    }
  };

  constructor() {
    const tabBrowserTabs = document?.querySelector(
      "#tabbrowser-tabs",
    ) as XULTabElement;
    if (tabBrowserTabs) {
      tabBrowserTabs.on_wheel = (event: WheelEvent) => {
        this.handleOnWheel(event, tabBrowserTabs);
      };
    }

    createEffect(() => {
      const isEnable = config().tab.tabScroll.enabled;
      Services.prefs.setBoolPref("toolkit.tabbox.switchByScrolling", isEnable);
    });
  }
}
