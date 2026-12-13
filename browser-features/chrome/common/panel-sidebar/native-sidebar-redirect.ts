/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  isPanelSidebarEnabled,
  panelSidebarConfig,
  panelSidebarData,
} from "./data/data.ts";
import type { Panels } from "./utils/type.ts";
import type { CPanelSidebar } from "./components/panel-sidebar.tsx";

type NativeShow = (commandID: string, triggerNode?: unknown) => unknown;

type NativeSidebarControllerLike = {
  show: NativeShow;
};

const COMMAND_TO_STATIC_PANEL_URL: Readonly<Record<string, string>> = {
  viewBookmarksSidebar: "floorp//bookmarks",
  viewHistorySidebar: "floorp//history",
};

export type NativeSidebarRedirectDecision =
  | { action: "redirect"; panelId: string }
  | { action: "passthrough" };

/**
 * Decides whether a native sidebar invocation should be redirected to the
 * panel sidebar. Startup restoration bypasses this logic entirely because
 * it uses SidebarController.showInitially rather than show.
 */
export function resolveNativeSidebarRedirect(options: {
  commandID: string;
  preferOverFirefoxSidebar: boolean;
  panelSidebarEnabled: boolean;
  controllerAvailable: boolean;
  panels: Panels;
}): NativeSidebarRedirectDecision {
  if (
    !options.preferOverFirefoxSidebar ||
    !options.panelSidebarEnabled ||
    !options.controllerAvailable
  ) {
    return { action: "passthrough" };
  }
  const staticPanelUrl = COMMAND_TO_STATIC_PANEL_URL[options.commandID];
  if (!staticPanelUrl) {
    return { action: "passthrough" };
  }
  const panel = options.panels.find((candidate) =>
    candidate.type === "static" && candidate.url === staticPanelUrl
  );
  return panel
    ? { action: "redirect", panelId: panel.id }
    : { action: "passthrough" };
}

/**
 * Wraps SidebarController.show so user-driven invocations of the bookmarks
 * or history sidebar open the matching panel sidebar tool instead when the
 * user opted in and the tool is registered.
 */
export class NativeSidebarRedirect {
  private originalShow: NativeShow | null = null;
  private controller: NativeSidebarControllerLike | null = null;

  constructor(private readonly ctx: CPanelSidebar) {}

  install(): void {
    const controller = (globalThis as unknown as {
      SidebarController?: NativeSidebarControllerLike;
    }).SidebarController;
    if (!controller || typeof controller.show !== "function") return;
    if (this.originalShow) return;

    this.controller = controller;
    this.originalShow = controller.show;
    const original = this.originalShow;

    controller.show = (commandID: string, triggerNode?: unknown): unknown => {
      const decision = resolveNativeSidebarRedirect({
        commandID,
        preferOverFirefoxSidebar:
          panelSidebarConfig().preferOverFirefoxSidebar ?? false,
        panelSidebarEnabled: isPanelSidebarEnabled(),
        controllerAvailable: true,
        panels: panelSidebarData(),
      });
      if (decision.action === "redirect") {
        try {
          this.ctx.changePanel(decision.panelId);
        } catch (error) {
          console.error("[PanelSidebar] Native sidebar redirect failed", error);
          return original.call(controller, commandID, triggerNode);
        }
        return Promise.resolve(true);
      }
      return original.call(controller, commandID, triggerNode);
    };
  }

  destroy(): void {
    if (this.controller && this.originalShow) {
      this.controller.show = this.originalShow;
    }
    this.controller = null;
    this.originalShow = null;
  }
}
