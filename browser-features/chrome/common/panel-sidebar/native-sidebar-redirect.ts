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
  inSingleTabWindow?: boolean;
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

// Keeps the unpatched show per controller so HMR re-installs never capture
// an earlier patch as the "original" and chain wrappers.
const originalShowByController = new WeakMap<
  NativeSidebarControllerLike,
  NativeShow
>();

/**
 * Wraps SidebarController.show so user-driven invocations of the bookmarks
 * or history sidebar open the matching panel sidebar tool instead when the
 * user opted in and the tool is registered.
 */
export class NativeSidebarRedirect {
  private controller: NativeSidebarControllerLike | null = null;
  private patch: NativeShow | null = null;

  constructor(private readonly ctx: CPanelSidebar) {}

  install(): void {
    const controller = (globalThis as unknown as {
      SidebarController?: NativeSidebarControllerLike;
    }).SidebarController;
    if (!controller || typeof controller.show !== "function") return;
    if (this.controller) return;

    if (!originalShowByController.has(controller)) {
      originalShowByController.set(controller, controller.show);
    }
    const original = originalShowByController.get(controller)!;
    this.controller = controller;

    const patch: NativeShow = (
      commandID: string,
      triggerNode?: unknown,
    ): unknown => {
      const decision = resolveNativeSidebarRedirect({
        commandID,
        preferOverFirefoxSidebar:
          panelSidebarConfig().preferOverFirefoxSidebar ?? false,
        panelSidebarEnabled: isPanelSidebarEnabled(),
        // Single-tab windows cannot show the native sidebar; keep the
        // native refusal instead of redirecting to a panel the window
        // may be unable to present.
        controllerAvailable: !controller.inSingleTabWindow,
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
    this.patch = patch;
    controller.show = patch;
  }

  destroy(): void {
    // Only restore when this instance's patch is still the installed one, so
    // a stale instance cannot clobber a newer patch installed after it.
    if (
      this.controller && this.patch && this.controller.show === this.patch
    ) {
      const original = originalShowByController.get(this.controller);
      if (original) {
        this.controller.show = original;
      }
    }
    this.controller = null;
    this.patch = null;
  }
}
