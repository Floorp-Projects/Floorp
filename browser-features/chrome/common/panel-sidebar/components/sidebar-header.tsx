/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createSignal, Show } from "solid-js";
import i18next from "i18next";
import { addI18nObserver } from "#i18n/config-browser-chrome.ts";
import { isFloating, selectedPanelId, setIsFloating } from "../data/data";
import { PanelNavigator } from "../panel-navigator";
import type { CPanelSidebar } from "./panel-sidebar";

const translationKeys = {
  back: "panelSidebar.header.back",
  forward: "panelSidebar.header.forward",
  reload: "panelSidebar.header.reload",
  goIndex: "panelSidebar.header.goIndex",
  float: "panelSidebar.header.float",
  dock: "panelSidebar.header.dock",
  openInMainWindow: "panelSidebar.header.openInMainWindow",
  close: "panelSidebar.header.close",
} as const;

function getTranslatedTexts() {
  return {
    back: i18next.t(translationKeys.back),
    forward: i18next.t(translationKeys.forward),
    reload: i18next.t(translationKeys.reload),
    goIndex: i18next.t(translationKeys.goIndex),
    float: i18next.t(translationKeys.float),
    dock: i18next.t(translationKeys.dock),
    openInMainWindow: i18next.t(translationKeys.openInMainWindow),
    close: i18next.t(translationKeys.close),
  };
}

export function SidebarHeader(props: { ctx: CPanelSidebar }) {
  const gPanelSidebar = props.ctx;
  const [texts, setTexts] = createSignal(getTranslatedTexts());
  addI18nObserver(() => setTexts(getTranslatedTexts()));
  const floatingText = () => isFloating() ? texts().dock : texts().float;
  (PanelNavigator as { gPanelSidebar: CPanelSidebar }).gPanelSidebar =
    gPanelSidebar;
  return (
    <xul:box id="panel-sidebar-header" align="center">
      <Show
        when={gPanelSidebar.getPanelData(selectedPanelId() ?? "")?.type ===
          "web"}
      >
        <xul:toolbarbutton
          id="panel-sidebar-back"
          class="panel-sidebar-actions toolbarbutton-1 chromeclass-toolbar-additional"
          tooltiptext={texts().back}
          aria-label={texts().back}
          onCommand={() => PanelNavigator.back(selectedPanelId() ?? "")}
        />
        <xul:toolbarbutton
          id="panel-sidebar-forward"
          tooltiptext={texts().forward}
          aria-label={texts().forward}
          onCommand={() => PanelNavigator.forward(selectedPanelId() ?? "")}
          class="panel-sidebar-actions"
        />
        <xul:toolbarbutton
          id="panel-sidebar-reload"
          tooltiptext={texts().reload}
          aria-label={texts().reload}
          onCommand={() => PanelNavigator.reload(selectedPanelId() ?? "")}
          class="panel-sidebar-actions"
        />
        <xul:toolbarbutton
          id="panel-sidebar-go-index"
          tooltiptext={texts().goIndex}
          aria-label={texts().goIndex}
          onCommand={() => PanelNavigator.goIndexPage(selectedPanelId() ?? "")}
          class="panel-sidebar-actions"
        />
      </Show>
      <xul:spacer flex="1" />
      <xul:toolbarbutton
        id="panel-sidebar-float"
        tooltiptext={floatingText()}
        aria-label={floatingText()}
        onCommand={() => setIsFloating(!isFloating())}
        class="panel-sidebar-actions"
      />
      <Show
        when={gPanelSidebar.getPanelData(selectedPanelId() ?? "")?.type ===
          "web"}
      >
        <xul:toolbarbutton
          id="panel-sidebar-open-in-main-window"
          tooltiptext={texts().openInMainWindow}
          aria-label={texts().openInMainWindow}
          onCommand={() =>
            gPanelSidebar.openInMainWindow(selectedPanelId() ?? "")}
          class="panel-sidebar-actions"
        />
      </Show>
      <xul:toolbarbutton
        id="panel-sidebar-close"
        tooltiptext={texts().close}
        aria-label={texts().close}
        onCommand={() => gPanelSidebar.closePanel()}
        class="panel-sidebar-actions"
      />
    </xul:box>
  );
}
