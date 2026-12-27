/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createResource, createSignal, Suspense } from "solid-js";
import i18next from "i18next";
import { addI18nObserver } from "#i18n/config-browser-chrome.ts";
import { getFaviconURLForPanel } from "../utils/favicon-getter";
import type { CPanelSidebar } from "./panel-sidebar";
import {
  isPanelSidebarVisible,
  panelSidebarData,
  selectedPanelId,
  setPanelSidebarData,
} from "../data/data";
import type { Panel } from "../utils/type";
import { isExtensionExist } from "../extension-panels";
import { getUserContextColor } from "../utils/userContextColor-getter";
import { setContextPanel } from "./sidebar-contextMenu";
import {
  downloadsProgressRingPercent,
  isDownloadsStaticPanel,
  shouldShowDownloadsProgress,
} from "../utils/download-progress.ts";

export function PanelSidebarButton(props: {
  panel: Panel;
  ctx: CPanelSidebar;
}) {
  const gPanelSidebar = props.ctx;
  const [faviconURL] = createResource(
    () => props.panel,
    async () => await getFaviconURLForPanel(props.panel),
  );
  const [locale, setLocale] = createSignal(i18next.language);
  addI18nObserver((changedLocale) => setLocale(changedLocale));

  const isDownloadsPanel = () => isDownloadsStaticPanel(props.panel);
  const downloadsProgress = () => props.ctx.downloadsProgress();
  const downloadsProgressVisible = () =>
    isDownloadsPanel() && shouldShowDownloadsProgress(downloadsProgress());
  const downloadsAttention = () =>
    isDownloadsPanel() ? downloadsProgress().attention : "";
  const downloadsAttentionLabel = () => {
    const attention = downloadsAttention();
    return attention
      ? i18next.t(`panelSidebar.downloadsIndicator.attention.${attention}`)
      : "";
  };
  const downloadsLabel = () => {
    locale();
    const attentionLabel = downloadsAttentionLabel();
    if (downloadsProgressVisible()) {
      if (attentionLabel) {
        return i18next.t(
          "panelSidebar.downloadsIndicator.progressAndAttentionLabel",
          {
            percent: downloadsProgress().percentComplete,
            attention: attentionLabel,
          },
        );
      }
      return i18next.t("panelSidebar.downloadsIndicator.progressLabel", {
        percent: downloadsProgress().percentComplete,
      });
    }
    if (attentionLabel) {
      return attentionLabel;
    }
    return i18next.t("panelSidebar.downloadsIndicator.label");
  };

  const handleDragStart = (e: DragEvent) => {
    e.dataTransfer?.setData("text/floorp-panel-id", props.panel.id);
    (e.target as HTMLElement).classList.add("dragging");
  };

  const handleDragEnd = (e: DragEvent) => {
    (e.target as HTMLElement).classList.remove("dragging");
  };

  const handleDragOver = (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    (e.target as HTMLElement).classList.add("drag-over");
  };

  const handleDragLeave = (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    (e.target as HTMLElement).classList.remove("drag-over");
  };

  const handleDrop = (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    (e.target as HTMLElement).classList.remove("drag-over");

    const sourceId = e.dataTransfer?.getData("text/floorp-panel-id");
    const targetId = props.panel.id;

    if (sourceId === targetId) return;

    const panels = [...panelSidebarData()];
    const sourceIndex = panels.findIndex((p) => p.id === sourceId);
    const targetIndex = panels.findIndex((p) => p.id === targetId);

    if (sourceIndex === -1 || targetIndex === -1) return;

    const [movedPanel] = panels.splice(sourceIndex, 1);
    panels.splice(targetIndex, 0, movedPanel);

    setPanelSidebarData(panels);
  };

  const handleContextMenu = (e: MouseEvent) => {
    e.preventDefault();
    setContextPanel(props.panel);

    const contextMenu = document?.getElementById(
      "webpanel-context",
    ) as unknown as XULPopupElement;
    if (contextMenu) {
      contextMenu.openPopupAtScreen(e.screenX, e.screenY, true);
    }
  };

  if (
    props.panel.type === "extension" &&
    !isExtensionExist(props.panel.extensionId as string)
  ) {
    return null;
  }

  return (
    <div
      draggable
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onContextMenu={handleContextMenu}
      class="panel-sidebar-button-wrapper"
    >
      <div
        id={props.panel.id}
        class={`${props.panel.type} panel-sidebar-panel`}
        data-checked={selectedPanelId() === props.panel.id}
        data-panel-id={props.panel.id}
        role="button"
        tabindex={0}
        aria-label={isDownloadsPanel()
          ? downloadsLabel()
          : props.panel.url || props.panel.extensionId || props.panel.id}
        aria-expanded={selectedPanelId() === props.panel.id &&
          isPanelSidebarVisible()}
        data-download-progress={downloadsProgressVisible() ? "true" : undefined}
        data-download-attention={isDownloadsPanel()
          ? downloadsAttention()
          : undefined}
        onKeyDown={(event: KeyboardEvent) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            gPanelSidebar.changePanel(props.panel.id);
          }
        }}
        onClick={() => {
          gPanelSidebar.changePanel(props.panel.id);
        }}
        style={{
          "border-right": props.panel.userContextId !== 0 &&
              props.panel.userContextId !== null &&
              props.panel.type === "web"
            ? `2px solid ${getUserContextColor(props.panel.userContextId ?? 0)}`
            : "none",
        }}
      >
        <Suspense fallback={<div>I</div>}>
          <img
            class={isDownloadsPanel()
              ? "panel-sidebar-download-icon"
              : undefined}
            src={faviconURL()}
            alt=""
            width="16"
            height="16"
          />
        </Suspense>
        {isDownloadsPanel() && (
          <>
            <div class="panel-sidebar-download-progress" aria-hidden="true">
              <div
                class="panel-sidebar-download-progress-inner"
                style={{
                  "--download-progress-pcent": `${
                    downloadsProgressRingPercent(downloadsProgress())
                  }%`,
                }}
              />
            </div>
            <div
              class="panel-sidebar-download-attention-badge"
              aria-hidden="true"
            />
          </>
        )}
      </div>
    </div>
  );
}
