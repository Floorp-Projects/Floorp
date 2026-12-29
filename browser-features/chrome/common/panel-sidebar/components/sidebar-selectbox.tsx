/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createSignal, For, Show } from "solid-js";
import { panelSidebarConfig, panelSidebarData } from "../data/data";
import { PanelSidebarButton } from "./sidebar-panel-button";
import { showPanelSidebarAddModal } from "./panel-sidebar-modal";
import type { CPanelSidebar } from "./panel-sidebar";
import { WorkspacesPanels } from "../../workspaces/toolbar/workspaces-panels.tsx";
import i18next from "i18next";
import { addI18nObserver } from "#i18n/config-browser-chrome.ts";

const translationKeys = {
  addonsManager: "panelSidebar.bottomButtons.addonsManager",
  passwords: "panelSidebar.bottomButtons.passwords",
  firefoxSettings: "panelSidebar.bottomButtons.firefoxSettings",
} as const;

/** Returns the localized labels for the fixed bottom shortcut buttons. */
const getTranslations = () => ({
  addonsManager: i18next.t(translationKeys.addonsManager),
  passwords: i18next.t(translationKeys.passwords),
  firefoxSettings: i18next.t(translationKeys.firefoxSettings),
});

export function SidebarSelectbox(props: { ctx: CPanelSidebar }) {
  const [texts, setTexts] = createSignal(getTranslations());
  addI18nObserver(() => setTexts(getTranslations()));

  /** Returns whether the Add-ons Manager shortcut is visible. */
  const showAddonsManager = () =>
    panelSidebarConfig().showAddonsManagerShortcut !== false;
  /** Returns whether the Passwords shortcut is visible. */
  const showPasswords = () =>
    panelSidebarConfig().showPasswordsShortcut !== false;
  /** Returns whether the Firefox Settings shortcut is visible. */
  const showFirefoxSettings = () =>
    panelSidebarConfig().showFirefoxSettingsShortcut !== false;
  /** Returns whether at least one fixed bottom shortcut is visible. */
  const showBottomButtons = () =>
    showAddonsManager() || showPasswords() || showFirefoxSettings();

  return (
    <xul:vbox
      id="panel-sidebar-select-box"
      class="webpanel-box chromeclass-extrachrome chromeclass-directories instant customization-target"
    >
      <WorkspacesPanels />
      <For each={panelSidebarData()}>
        {(panel) => <PanelSidebarButton panel={panel} ctx={props.ctx} />}
      </For>
      <xul:toolbarbutton
        id="panel-sidebar-add"
        class="panel-sidebar-panel"
        onCommand={() => {
          showPanelSidebarAddModal();
        }}
      />
      <xul:spacer flex="1" />
      <Show when={showBottomButtons()}>
        <xul:vbox id="panel-sidebar-bottomButtonBox">
          <Show when={showAddonsManager()}>
            <xul:toolbarbutton
              class="panel-sidebar-panel"
              onCommand={() =>
                globalThis.BrowserAddonUI.openAddonsMgr(
                  "addons://list/extension",
                )}
              id="panel-sidebar-addons-icon"
              tooltiptext={texts().addonsManager}
              aria-label={texts().addonsManager}
            />
          </Show>
          <Show when={showPasswords()}>
            <xul:toolbarbutton
              class="panel-sidebar-panel"
              onCommand={() =>
                globalThis.gBrowser.addTrustedTab("about:logins", {
                  inBackground: false,
                })}
              id="panel-sidebar-passwords-icon"
              tooltiptext={texts().passwords}
              aria-label={texts().passwords}
            />
          </Show>
          <Show when={showFirefoxSettings()}>
            <xul:toolbarbutton
              class="panel-sidebar-panel"
              onCommand={() => globalThis.openPreferences()}
              id="panel-sidebar-preferences-icon"
              tooltiptext={texts().firefoxSettings}
              aria-label={texts().firefoxSettings}
            />
          </Show>
        </xul:vbox>
      </Show>
    </xul:vbox>
  );
}
