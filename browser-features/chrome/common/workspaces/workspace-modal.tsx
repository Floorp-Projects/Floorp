/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  applyWorkspaceIconSelection,
  WORKSPACE_ICON_NO_CHANGE_SENTINEL,
  type WorkspaceIcons,
} from "./utils/workspace-icons.ts";
import type {
  TWorkspace,
  TWorkspaceContainerIdentity,
  TWorkspaceID,
} from "./utils/type.ts";
import { createWorkspaceContainerOptions } from "./utils/container-options.ts";
import type { WorkspacesService } from "./workspacesService.ts";
import ModalParent from "../modal-parent/index.ts";
import type {
  TForm,
  TFormItem,
  TFormResult,
} from "#features-chrome/common/modal-parent/utils/type.ts";
import i18next from "i18next";
import { IconTranslationsHandler } from "./utils/icon-translations-handler.ts";

export { WORKSPACE_ICON_NO_CHANGE_SENTINEL } from "./utils/workspace-icons.ts";

export const createWorkspaceIconPickerFormItem = (
  workspace: TWorkspace,
  iconCtx: WorkspaceIcons,
  getTranslatedIconName: (alias: string) => string,
  label: string,
): TFormItem => ({
  id: "icon",
  type: "workspace-icon-picker",
  label,
  value: WORKSPACE_ICON_NO_CHANGE_SENTINEL,
  displayValue: iconCtx.getWorkspaceIconCanonicalId(workspace.icon),
  options: iconCtx.registry.map((entry) => ({
    value: entry.canonicalId,
    label: getTranslatedIconName(entry.alias),
    icon: iconCtx.getWorkspaceIconUrl(entry.canonicalId),
    keywords: [...entry.keywords],
  })),
});

export const applyWorkspaceModalResult = (
  workspace: TWorkspace,
  result: TFormResult | null,
): TWorkspace | null => {
  if (result === null || typeof result.name !== "string") return null;
  // The shared modal only checks the envelope. The dropdown sends decimal
  // strings, while Sync can supply a numeric ID, including an unavailable
  // container. Match the unsigned ID range accepted by the preference reader.
  const value = result.userContextId;
  if (
    typeof value !== "number" &&
    (typeof value !== "string" || !/^[0-9]{1,10}$/.test(value))
  ) return null;
  const userContextId = Number(value);
  if (
    !Number.isInteger(userContextId) || userContextId < 0 ||
    userContextId > 0xffffffff
  ) return null;
  return applyWorkspaceIconSelection(
    {
      ...workspace,
      name: result.name,
      userContextId,
    },
    result.icon,
  );
};

const { ContextualIdentityService } = ChromeUtils.importESModule(
  "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs",
);

type I18nTextValues = {
  name: string;
  namePlaceholder: string;
  container: string;
  noContainer: string;
  icon: string;
  editTitle: string;
  save: string;
  cancel: string;
};

const translationKeys = {
  name: "workspaces.modal.name",
  namePlaceholder: "workspaces.modal.name-placeholder",
  container: "workspaces.modal.container",
  noContainer: "workspaces.modal.no-container",
  unavailableContainer: "workspaces.modal.unavailable-container",
  icon: "workspaces.modal.icon",
  editTitle: "workspaces.modal.edit-title",
  save: "workspaces.modal.save",
  cancel: "workspaces.modal.cancel",
};

const getTranslatedTexts = (): I18nTextValues => {
  return {
    name: i18next.t(translationKeys.name),
    namePlaceholder: i18next.t(translationKeys.namePlaceholder),
    container: i18next.t(translationKeys.container),
    noContainer: i18next.t(translationKeys.noContainer),
    icon: i18next.t(translationKeys.icon),
    editTitle: i18next.t(translationKeys.editTitle),
    save: i18next.t(translationKeys.save),
    cancel: i18next.t(translationKeys.cancel),
  };
};

export class WorkspaceManageModal {
  ctx: WorkspacesService;
  iconCtx: WorkspaceIcons;
  private modalParent: ModalParent;
  private iconTranslationsHandler: IconTranslationsHandler;

  constructor(ctx: WorkspacesService, iconCtx: WorkspaceIcons) {
    this.ctx = ctx;
    this.iconCtx = iconCtx;
    this.modalParent = ModalParent.getInstance();
    this.modalParent.init();
    this.iconTranslationsHandler = IconTranslationsHandler.getInstance();
  }

  private get containers(): TWorkspaceContainerIdentity[] {
    return ContextualIdentityService.getPublicIdentities();
  }

  private createFormConfig(
    workspace: TWorkspace,
    containerPending = false,
  ): TForm {
    // The modal sends a snapshot. Resolve the current locale only when
    // building it, without retaining another window-long observer.
    const texts = getTranslatedTexts();

    return {
      forms: [
        {
          id: "name",
          type: "text",
          label: texts.name,
          value: workspace.name,
          required: true,
          placeholder: texts.namePlaceholder,
        },
        {
          id: "userContextId",
          type: "dropdown",
          label: containerPending
            ? i18next.t("workspaces.containers.default-unavailable")
            : texts.container,
          disabled: containerPending,
          value: workspace.userContextId?.toString() || "0",
          required: true,
          options: createWorkspaceContainerOptions(
            this.containers,
            workspace.userContextId ?? 0,
            (id) => ContextualIdentityService.getUserContextLabel(id),
            {
              noContainer: texts.noContainer,
              unavailableContainer: (id) =>
                i18next.t(translationKeys.unavailableContainer, { id }),
            },
          ),
        },
        createWorkspaceIconPickerFormItem(
          workspace,
          this.iconCtx,
          (alias) => this.iconTranslationsHandler.getTranslatedIconName(alias),
          texts.icon,
        ),
      ],
      title: texts.editTitle,
      submitLabel: texts.save,
      cancelLabel: texts.cancel,
    };
  }

  public async showWorkspacesModal(
    workspaceID: TWorkspaceID | null,
    signal?: AbortSignal,
    onConflict?: () => void,
  ): Promise<TFormResult | null> {
    if (signal?.aborted) return null;
    const targetId = workspaceID ?? this.ctx.getSelectedWorkspaceID();
    const workspace = this.ctx.getRawWorkspace(targetId);
    if (!workspace) return null;
    const containerPending =
      this.ctx.syncController?.defaultContainerPending(targetId) ?? false;
    const formConfig = this.createFormConfig(workspace, containerPending);
    const result = await this.modalParent.showNoraModal(formConfig, {
      width: 540,
      height: 700,
      signal,
      editor: onConflict ? { id: "workspaces", onConflict } : undefined,
    });
    if (!result || signal?.aborted) return null;
    if (
      containerPending ||
      this.ctx.syncController?.defaultContainerPending(targetId)
    ) {
      return {
        ...result,
        userContextId: this.ctx.getRawWorkspace(targetId)?.userContextId ??
          workspace.userContextId,
      };
    }
    return result;
  }
}
