/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { logWorkspace } from "../utils/workspace-log.ts";
import type { TWorkspaceID } from "../utils/type";
import type { WorkspacesService } from "../workspacesService";
import i18next from "i18next";
import { createSignal, Show } from "solid-js";
import { addI18nObserver } from "#i18n/config-browser-chrome.ts";

const translationKeys = {
  moveUp: "workspaces.context-menu.move-up",
  moveDown: "workspaces.context-menu.move-down",
  delete: "workspaces.context-menu.delete",
  manage: "workspaces.context-menu.manage",
  archive: "workspaces.context-menu.archive",
  shared: "workspaces.context-menu.shared",
  noFallback: "workspaces.context-menu.no-fallback",
  mixedSplit: "workspaces.context-menu.mixed-split",
  sync: "workspaces.context-menu.sync",
  syncPaused: "workspaces.context-menu.sync-paused",
  syncResume: "workspaces.context-menu.sync-resume",
  syncDisabled: "workspaces.sync.engine-disabled",
  syncHelp: "workspaces.sync.help",
  containersSetup: "workspaces.containers.setup",
  containersReopen: "workspaces.containers.reopen",
};

const translate = (
  key: string,
  options?: Record<string, unknown>,
): string => i18next.t(key, options) as string;

const getTranslations = () => ({
  moveUp: translate(translationKeys.moveUp),
  moveDown: translate(translationKeys.moveDown),
  delete: translate(translationKeys.delete),
  manage: translate(translationKeys.manage),
  archive: translate(translationKeys.archive),
  shared: translate(translationKeys.shared),
  noFallback: translate(translationKeys.noFallback),
  mixedSplit: translate(translationKeys.mixedSplit),
  sync: translate(translationKeys.sync),
  syncPaused: translate(translationKeys.syncPaused),
  syncResume: translate(translationKeys.syncResume),
  syncDisabled: translate(translationKeys.syncDisabled),
  syncHelp: translate(translationKeys.syncHelp),
  containersSetup: translate(translationKeys.containersSetup),
  containersReopen: translate(translationKeys.containersReopen),
});

export function ContextMenu(props: {
  disableBefore: boolean;
  disableAfter: boolean;
  blockedBy: "shared" | "no-fallback" | "mixed-split" | null;
  contextWorkspaceId: TWorkspaceID;
  ctx: WorkspacesService;
}) {
  const [texts, setTexts] = createSignal(getTranslations());

  addI18nObserver(() => {
    setTexts(getTranslations());
  });

  return (
    <>
      <xul:menuitem
        data-floorp-context-menu-key="floorp.workspaces.move-up"
        label={texts().moveUp}
        disabled={props.disableBefore}
        onCommand={() => props.ctx.reorderWorkspaceUp(props.contextWorkspaceId)}
      />
      <xul:menuitem
        data-floorp-context-menu-key="floorp.workspaces.move-down"
        label={texts().moveDown}
        disabled={props.disableAfter}
        onCommand={() =>
          props.ctx.reorderWorkspaceDown(props.contextWorkspaceId)}
      />
      <xul:menuseparator
        data-floorp-context-menu-key="floorp.workspaces.separator-delete"
        class="workspaces-context-menu-separator"
      />
      <Show when={props.blockedBy}>
        <xul:menuitem
          data-floorp-context-menu-key={`floorp.workspaces.${props.blockedBy}`}
          label={props.blockedBy === "shared"
            ? texts().shared
            : props.blockedBy === "mixed-split"
            ? texts().mixedSplit
            : texts().noFallback}
          disabled
        />
      </Show>
      <xul:menuitem
        data-floorp-context-menu-key="floorp.workspaces.delete"
        disabled={props.blockedBy ? true : undefined}
        label={texts().delete}
        onCommand={() => props.ctx.deleteWorkspace(props.contextWorkspaceId)}
      />
      <xul:menuitem
        data-floorp-context-menu-key="floorp.workspaces.manage"
        label={texts().manage}
        onCommand={() =>
          props.ctx.manageWorkspaceFromDialog(props.contextWorkspaceId)}
      />
      <xul:menuitem
        data-floorp-context-menu-key="floorp.workspaces.sync"
        type="checkbox"
        autocheck="false"
        disabled={!props.ctx.syncController?.isAvailable() || undefined}
        label={props.ctx.syncController?.isSelected(props.contextWorkspaceId) &&
            !props.ctx.syncController.isEnabled()
          ? texts().syncResume
          : props.ctx.syncController?.errorText(props.contextWorkspaceId)
          ? texts().syncPaused
          : texts().sync}
        tooltiptext={props.ctx.syncController?.isSelected(
            props.contextWorkspaceId,
          ) &&
            !props.ctx.syncController.isEnabled()
          ? texts().syncDisabled
          : props.ctx.syncController?.errorText(
            props.contextWorkspaceId,
          ) ?? texts().syncHelp}
        checked={(props.ctx.syncController?.isEnabled() &&
          props.ctx.syncController.isSelected(
            props.contextWorkspaceId,
          )) || undefined}
        onCommand={() => {
          const controller = props.ctx.syncController;
          controller?.select(
            props.contextWorkspaceId,
            !controller.isSelected(props.contextWorkspaceId) ||
              !controller.isEnabled(),
          )
            .catch(() =>
              logWorkspace(
                "error",
                "[WorkspacesSync] Could not change sync selection",
              )
            );
        }}
      />
      <xul:menuitem
        data-floorp-context-menu-key="floorp.workspaces.containers-setup"
        hidden={!props.ctx.syncController?.isContainerAvailable?.() ||
          undefined}
        disabled={!props.ctx.syncController?.isSelected(
          props.contextWorkspaceId,
        ) || undefined}
        label={texts().containersSetup}
        onCommand={() =>
          props.ctx.syncController?.setupContainers(props.contextWorkspaceId)}
      />
      <xul:menuitem
        data-floorp-context-menu-key="floorp.workspaces.containers-reopen"
        hidden={!props.ctx.syncController?.hasContainerReopen?.(
          props.contextWorkspaceId,
        ) || undefined}
        label={texts().containersReopen}
        onCommand={() =>
          props.ctx.syncController?.reopenContainerTab(props.contextWorkspaceId)
            .catch(() =>
              logWorkspace("error", "[WorkspacesSync] Container reopen failed")
            )}
      />
      <xul:menuseparator
        data-floorp-context-menu-key="floorp.workspaces.separator-archive"
        class="workspaces-context-menu-separator"
      />
      <xul:menuitem
        data-floorp-context-menu-key="floorp.workspaces.archive"
        label={texts().archive}
        disabled={props.blockedBy ? true : undefined}
        onCommand={async () => {
          try {
            await props.ctx.archiveWorkspace(props.contextWorkspaceId);
          } catch {
            // I/O exceptions can include the full profile path.
            logWorkspace("error", "Workspaces: could not archive workspace");
          }
        }}
      />
    </>
  );
}
