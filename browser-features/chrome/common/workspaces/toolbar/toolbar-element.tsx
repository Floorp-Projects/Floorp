/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { BrowserActionUtils } from "#features-chrome/utils/browser-action.tsx";
import { PopupElement } from "./popup-element.tsx";
import workspacesStyles from "./styles.css?inline";
import { createEffect, createSignal, onCleanup } from "solid-js";
import type { WorkspacesService } from "../workspacesService.ts";
import { configStore, enabled } from "../data/config.ts";
import { logWorkspace } from "../utils/workspace-log.ts";
import { selectedWorkspaceID } from "../data/data.ts";
import { getContainerColorName } from "../utils/container-color.ts";
import {
  applyWorkspaceSyncIndicator,
  bindWorkspaceSyncFocusTooltip,
  createWorkspaceSyncIndicator,
} from "./workspace-sync-indicator.ts";

const { CustomizableUI } = ChromeUtils.importESModule(
  "moz-src:///browser/components/customizableui/CustomizableUI.sys.mjs",
);

const buttonId = "workspaces-toolbar-button";

export class WorkspacesToolbarButton {
  constructor(ctx: WorkspacesService) {
    // The widget definition and placement belong to CustomizableUI. The
    // panel, status, subscriptions and focus tooltip belong to this window.
    BrowserActionUtils.createMenuToolbarButton(
      buttonId,
      buttonId,
      "workspacesToolbarButtonPanel",
      <PopupElement ctx={ctx} />,
      null,
      null,
      CustomizableUI.AREA_TABSTRIP,
      <style>{workspacesStyles}</style>,
      0,
      { showInPrivateBrowsing: false },
    );

    const [button, setButton] = createSignal<Element | null>(null);
    let active = true;
    const listener = {
      onWidgetAfterDOMChange(node: Element) {
        if (active && node.id === buttonId && node.ownerDocument === document) {
          setButton(document.getElementById(buttonId));
        }
      },
    };
    onCleanup(() => {
      active = false;
      // Never destroy the shared widget or change the user's placement.
      const node = button();
      if (node) {
        node.setAttribute("disabled", "true");
        node.setAttribute("hidden", "true");
      }
    });
    ctx.tabManagerCtx.bindTabListener(
      () => CustomizableUI.addListener(listener),
      () => CustomizableUI.removeListener(listener),
    );
    setButton(document.getElementById(buttonId));

    createEffect(() => {
      const node = button();
      if (!node) return;
      const syncIndicator = createWorkspaceSyncIndicator(
        ctx,
        () => selectedWorkspaceID() ?? undefined,
        () => {
          const id = selectedWorkspaceID();
          return id ? ctx.getRawWorkspace(id)?.name ?? "" : "";
        },
      );
      bindWorkspaceSyncFocusTooltip(node, syncIndicator);
      onCleanup(() => {
        for (
          const key of [
            "data-workspace-sync",
            "data-container-color",
            "data-has-container",
            "aria-label",
            "tooltiptext",
            "label",
          ]
        ) node.removeAttribute(key);
        (node as XULElement).style.removeProperty("list-style-image");
      });
      node.removeAttribute("disabled");
      createEffect(() => applyWorkspaceSyncIndicator(node, syncIndicator()));
      createEffect(() => this.updateButton(ctx, node as XULElement));
    });
  }

  private updateButton(ctx: WorkspacesService, node: XULElement) {
    try {
      const currentId = ctx.getSelectedWorkspaceID();
      if (!currentId) return;
      const workspace = ctx.getRawWorkspace(currentId);
      if (!workspace) return;
      const icon = ctx.iconCtx.getWorkspaceIconUrl(workspace.icon);
      node.style.setProperty(
        "list-style-image",
        icon ? `url(${icon})` : `url("chrome://branding/content/icon32.png")`,
      );
      if (configStore.showWorkspaceNameOnToolbar) {
        node.setAttribute("label", workspace.name);
      } else {
        node.removeAttribute("label");
      }
      if (enabled()) node.removeAttribute("hidden");
      else node.setAttribute("hidden", "true");
      const userContextId = workspace.userContextId ?? 0;
      const containerColorName = getContainerColorName(userContextId);
      node.setAttribute(
        "data-has-container",
        userContextId > 0 ? "true" : "false",
      );
      node.setAttribute("data-container-color", containerColorName ?? "");
    } catch {
      logWorkspace("error", "Workspaces: failed to update toolbar button");
    }
  }
}
