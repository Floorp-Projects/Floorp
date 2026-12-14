// SPDX-License-Identifier: MPL-2.0

import { createResource, Suspense } from "solid-js";
import i18next from "i18next";
import type { TemporaryWebPanelInstance } from "#modules/common/temporary-web-panel-types.ts";
import { isPanelSidebarVisible, selectedPanelId } from "../data/data.ts";
import { getFaviconURLForPanel } from "../utils/favicon-getter.ts";
import { getUserContextColor } from "../utils/userContextColor-getter.ts";
import { setContextPanel } from "./sidebar-contextMenu.tsx";
import type { CPanelSidebar } from "./panel-sidebar.tsx";

export function TemporaryPanelSidebarButton(props: {
  instance: TemporaryWebPanelInstance;
  ctx: CPanelSidebar;
}) {
  const panel = () => ({
    id: props.instance.id,
    type: "web" as const,
    width: props.instance.width,
    url: props.instance.url,
    icon: props.instance.icon,
    userContextId: props.instance.userContextId,
    zoomLevel: props.instance.zoomLevel,
    userAgent: props.instance.userAgent,
    extensionId: null,
  });
  const [faviconURL] = createResource(
    panel,
    async (current) =>
      current.icon || await getFaviconURLForPanel(current, {
        allowNetworkFallback: false,
      }),
  );

  const handleContextMenu = (event: MouseEvent) => {
    event.preventDefault();
    setContextPanel(panel());
    const contextMenu = document?.getElementById(
      "webpanel-context",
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
  };

  return (
    <div
      onContextMenu={handleContextMenu}
      class="panel-sidebar-button-wrapper temporary-panel-sidebar-button-wrapper"
    >
      <div
        id={props.instance.id}
        class="web temporary panel-sidebar-panel"
        data-checked={selectedPanelId() === props.instance.id}
        data-panel-id={props.instance.id}
        role="button"
        tabindex={0}
        aria-label={i18next.t("panelSidebar.temporary.label", {
          defaultValue: "Temporary web panel",
        })}
        aria-expanded={selectedPanelId() === props.instance.id &&
          isPanelSidebarVisible()}
        onKeyDown={(event: KeyboardEvent) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            props.ctx.changePanel(props.instance.id);
          }
        }}
        onClick={() => props.ctx.changePanel(props.instance.id)}
        style={{
          "border-right": props.instance.userContextId !== 0
            ? `2px solid ${getUserContextColor(props.instance.userContextId)}`
            : "none",
        }}
      >
        <Suspense fallback={<div>I</div>}>
          <img src={faviconURL()} width="16" height="16" alt="" />
        </Suspense>
      </div>
    </div>
  );
}
