/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  isPanelSidebarEnabled,
  panelSidebarConfig,
  panelSidebarData,
  selectedPanelId,
} from "./data/data.ts";
import type { Panels } from "./utils/type.ts";
import type { CPanelSidebar } from "./components/panel-sidebar.tsx";

type NativeShow = (commandID: string, triggerNode?: unknown) => unknown;
type NativeToggle = (commandID?: string, triggerNode?: unknown) => unknown;

type NativeSidebarControllerLike = {
  show: NativeShow;
  toggle: NativeToggle;
  inSingleTabWindow?: boolean;
};

type NativeOriginals = {
  show: NativeShow;
  toggle: NativeToggle;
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

// Keeps the unpatched methods per controller so HMR re-installs never capture
// an earlier patch as the "original" and chain wrappers.
const originalsByController = new WeakMap<
  NativeSidebarControllerLike,
  NativeOriginals
>();

/**
 * Wraps SidebarController show/toggle so user-driven invocations of the
 * bookmarks or history sidebar open the matching panel sidebar tool instead
 * when the user opted in and the tool is registered.
 *
 * The two entry points keep their native semantics: toggle() opens or closes
 * (keyboard shortcuts, menu items), while show() only ensures the tool is
 * open and never closes it (mouse gesture and custom shortcut "show"
 * actions).
 */
export class NativeSidebarRedirect {
  private controller: NativeSidebarControllerLike | null = null;
  private showPatch: NativeShow | null = null;
  private togglePatch: NativeToggle | null = null;

  constructor(private readonly ctx: CPanelSidebar) {}

  private decide(commandID: string): NativeSidebarRedirectDecision {
    const controller = this.controller;
    return resolveNativeSidebarRedirect({
      commandID,
      preferOverFirefoxSidebar: panelSidebarConfig().preferOverFirefoxSidebar ??
        false,
      panelSidebarEnabled: isPanelSidebarEnabled(),
      // Single-tab windows cannot show the native sidebar; keep the
      // native refusal instead of redirecting to a panel the window
      // may be unable to present.
      controllerAvailable: !controller?.inSingleTabWindow,
      panels: panelSidebarData(),
    });
  }

  install(): void {
    const controller = (globalThis as unknown as {
      SidebarController?: NativeSidebarControllerLike;
    }).SidebarController;
    if (!controller || typeof controller.show !== "function") return;
    if (this.controller) return;

    if (!originalsByController.has(controller)) {
      originalsByController.set(controller, {
        show: controller.show,
        toggle: controller.toggle,
      });
    }
    const original = originalsByController.get(controller)!;
    this.controller = controller;

    const showPatch: NativeShow = (
      commandID: string,
      triggerNode?: unknown,
    ): unknown => {
      const decision = this.decide(commandID);
      if (decision.action === "redirect") {
        try {
          // show() means "ensure open" natively: never close the panel.
          if (selectedPanelId() !== decision.panelId) {
            this.ctx.openPanel(decision.panelId);
          }
        } catch (error) {
          console.error("[PanelSidebar] Native sidebar redirect failed", error);
          return original.show.call(controller, commandID, triggerNode);
        }
        return Promise.resolve(true);
      }
      return original.show.call(controller, commandID, triggerNode);
    };

    const togglePatch: NativeToggle = (
      commandID?: string,
      triggerNode?: unknown,
    ): unknown => {
      // Only intercept explicit invocations of a mapped tool. A bare toggle()
      // falls through to the native resolution, and if it resolves to a
      // mapped tool the show() patch applies open-only semantics.
      if (commandID) {
        const decision = this.decide(commandID);
        if (decision.action === "redirect") {
          try {
            this.ctx.changePanel(decision.panelId);
          } catch (error) {
            console.error(
              "[PanelSidebar] Native sidebar redirect failed",
              error,
            );
            return original.toggle.call(controller, commandID, triggerNode);
          }
          return Promise.resolve(true);
        }
      }
      return original.toggle.call(controller, commandID, triggerNode);
    };

    this.showPatch = showPatch;
    this.togglePatch = togglePatch;
    controller.show = showPatch;
    controller.toggle = togglePatch;
  }

  destroy(): void {
    // Only restore when this instance's patches are still the installed
    // ones, so a stale instance cannot clobber a newer patch installed
    // after it.
    if (this.controller && this.showPatch && this.togglePatch) {
      const original = originalsByController.get(this.controller);
      if (original) {
        if (this.controller.show === this.showPatch) {
          this.controller.show = original.show;
        }
        if (this.controller.toggle === this.togglePatch) {
          this.controller.toggle = original.toggle;
        }
      }
    }
    this.controller = null;
    this.showPatch = null;
    this.togglePatch = null;
  }
}
