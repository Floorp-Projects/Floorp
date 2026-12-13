/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { For, Show } from "solid-js";
import { panelSidebarData } from "../data/data";
import { PanelSidebarButton } from "./sidebar-panel-button";
import { TemporaryPanelSidebarButton } from "./temporary-panel-button";
import { showPanelSidebarAddModal } from "./panel-sidebar-modal";
import type { CPanelSidebar } from "./panel-sidebar";
import { WorkspacesPanels } from "../../workspaces/toolbar/workspaces-panels.tsx";
import { temporaryWebPanelConfig } from "../temporary/config.ts";

export function SidebarSelectbox(props: { ctx: CPanelSidebar }) {
  return (
    <xul:vbox
      id="panel-sidebar-select-box"
      class="webpanel-box chromeclass-extrachrome chromeclass-directories instant customization-target"
    >
      <WorkspacesPanels />
      <For each={panelSidebarData()}>
        {(panel) => <PanelSidebarButton panel={panel} ctx={props.ctx} />}
      </For>
      <Show when={props.ctx.temporaryPanelInstance()}>
        {(instance) => (
          <TemporaryPanelSidebarButton instance={instance()} ctx={props.ctx} />
        )}
      </Show>
      <xul:toolbarbutton
        id="panel-sidebar-add"
        class="panel-sidebar-panel"
        tabindex={0}
        onCommand={() => {
          showPanelSidebarAddModal();
        }}
        onContextMenu={(event: MouseEvent) => {
          if (!temporaryWebPanelConfig().enabled) {
            return;
          }
          event.preventDefault();
          const contextMenu = document?.getElementById(
            "temporary-webpanel-launcher-context",
          ) as unknown as XULPopupElement | null;
          if (event.screenX === 0 && event.screenY === 0) {
            contextMenu?.openPopup(
              event.currentTarget as Element,
              "after_start",
              0,
              0,
              true,
            );
          } else {
            contextMenu?.openPopupAtScreen(event.screenX, event.screenY, true);
          }
        }}
      />
      <xul:spacer flex="1" />
      <xul:vbox id="panel-sidebar-bottomButtonBox">
        <xul:toolbarbutton
          class="panel-sidebar-panel"
          onCommand={() =>
            globalThis.BrowserAddonUI.openAddonsMgr("addons://list/extension")}
          id="panel-sidebar-addons-icon"
        />
        <xul:toolbarbutton
          class="panel-sidebar-panel"
          onCommand={() =>
            globalThis.gBrowser.addTrustedTab("about:logins", {
              inBackground: false,
            })}
          id="panel-sidebar-passwords-icon"
        />
        <xul:toolbarbutton
          class="panel-sidebar-panel"
          onCommand={() => globalThis.openPreferences()}
          id="panel-sidebar-preferences-icon"
        />
      </xul:vbox>
    </xul:vbox>
  );
}
