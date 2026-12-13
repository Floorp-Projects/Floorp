/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { ContextMenuUtils } from "#features-chrome/utils/context-menu.tsx";
import { createRoot, getOwner, type Owner, runWithOwner } from "solid-js";
import type { WorkspacesService } from "../workspacesService.ts";
import { ContextMenu } from "./contextMenu.tsx";
import { createSignal, Show } from "solid-js";

type ChromeDocument = Document & { popupNode?: Element | null };

export class WorkspacesPopupContextMenu {
  ctx: WorkspacesService;
  constructor(ctx: WorkspacesService) {
    this.ctx = ctx;
    const owner: Owner | null = getOwner();
    const exec = () =>
      ContextMenuUtils.addToolbarContentMenuPopupSet(() => this.PopupSet());
    if (owner) runWithOwner(owner, exec);
    else createRoot(exec);
  }
  private menuTarget(event: Event) {
    // The sidebar sets popupNode. The toolbar can originate in a child of
    // the button. A detached or obsolete target must never reuse another ID.
    const chromeDoc = document as ChromeDocument;
    let node = (chromeDoc.popupNode ?? event.explicitOriginalTarget) as
      | Element
      | null;
    while (node && !node.id?.startsWith("workspace-")) {
      node = node.parentElement;
    }
    if (!node?.isConnected || node.ownerDocument !== document) return null;
    const id = node.id.slice("workspace-".length);
    if (!this.ctx.isWorkspaceID(id)) return null;
    const blockedBy = !this.ctx.hasExclusiveMembership(id)
      ? "shared" as const
      : !this.ctx.canLeaveForDeletion(id)
      ? this.ctx.tabManagerCtx.hasMixedSplit(id)
        ? "mixed-split" as const
        : "no-fallback" as const
      : null;
    return {
      id,
      disableBefore: !node.previousElementSibling?.getAttribute(
        "data-workspaceId",
      ),
      disableAfter: !node.nextElementSibling?.getAttribute("data-workspaceId"),
      blockedBy,
    };
  }

  private PopupSet() {
    const [target, setTarget] = createSignal<
      ReturnType<typeof this.menuTarget>
    >(null);
    return (
      <xul:popupset>
        <xul:menupopup
          id="workspaces-toolbar-item-context-menu"
          onPopupShowing={(event) => {
            const next = this.menuTarget(event);
            setTarget(next);
            if (!next) event.preventDefault();
          }}
          onPopupHiding={() => setTarget(null)}
        >
          <Show when={target()} keyed>
            {(item) => (
              <ContextMenu
                disableBefore={item.disableBefore}
                disableAfter={item.disableAfter}
                blockedBy={item.blockedBy}
                contextWorkspaceId={item.id}
                ctx={this.ctx}
              />
            )}
          </Show>
        </xul:menupopup>
      </xul:popupset>
    );
  }
}
