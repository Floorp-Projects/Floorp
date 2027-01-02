// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import i18next from "i18next";
import { WorkspaceManageModal } from "../workspace-modal.tsx";
import { WorkspacesService } from "../workspacesService.ts";
import { setWorkspacesDataStore, workspacesDataStore } from "../data/data.ts";
import { WORKSPACE_TAB_ATTRIBUTION_ID } from "../utils/workspaces-static-names.ts";
import type {
  TWorkspace,
  TWorkspaceID,
  TWorkspacesStoreData,
} from "../utils/type.ts";
import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";

const { ContextualIdentityService } = ChromeUtils.importESModule(
  "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs",
);

type FormOption = { value: string; label: string };
type ContainerField = {
  disabled?: boolean;
  value: string;
  options: FormOption[];
};
type ModalForm = { forms: Array<{ id: string } & Partial<ContainerField>> };
type ModalResult = {
  name: string;
  userContextId: string | number;
  icon: unknown;
} | null;
type TestModal = {
  createFormConfig(workspace: TWorkspace, containerPending?: boolean): ModalForm;
  showWorkspacesModal(id: TWorkspaceID): Promise<ModalResult>;
};

const noContainerSentinel = "NO_CONTAINER_SENTINEL";
const pendingContainerLabelKey = "workspaces.containers.status-pending";

function workspace(userContextId: number): TWorkspace {
  return {
    name: "Container pending modal fixture",
    userContextId,
    isSelected: null,
    isDefault: null,
    icon: null,
  };
}

function makeModal(
  userContextId: number,
  pending: boolean,
  modalResult: ModalResult = null,
): {
  modal: TestModal;
  rawWorkspace: TWorkspace;
  shownForms: ModalForm[];
} {
  const rawWorkspace = workspace(userContextId);
  const shownForms: ModalForm[] = [];
  const modal = Object.create(WorkspaceManageModal.prototype) as TestModal;
  Object.assign(modal, {
    ctx: {
      getRawWorkspace: () => rawWorkspace,
      syncController: { defaultContainerPending: () => pending },
    },
    iconCtx: {
      getWorkspaceIconCanonicalId: () => null,
      registry: [],
    },
    texts: () => ({
      name: "Name",
      namePlaceholder: "Name",
      container: "Container",
      noContainer: noContainerSentinel,
      icon: "Icon",
      editTitle: "Edit Workspace",
      save: "Save",
      cancel: "Cancel",
    }),
    modalParent: {
      showNoraModal: (
        config: ModalForm,
        _options: unknown,
        callback: (result: ModalResult) => void,
      ) => {
        shownForms.push(config);
        callback(modalResult);
      },
    },
    iconTranslationsHandler: {
      getTranslatedIconName: (alias: string) => alias,
    },
  });
  return { modal, rawWorkspace, shownForms };
}

function containerField(config: ModalForm): ContainerField {
  const field = config.forms.find((item) => item.id === "userContextId");
  assert(field, "container field exists");
  return field as ContainerField;
}

function option(field: ContainerField, value: string): FormOption {
  const result = field.options.find((item) => item.value === value);
  assert(result, `container option ${value} exists`);
  return result;
}

function testPendingZeroIsNotPresentedAsConfirmedNone(): void {
  const fixture = makeModal(0, true);
  const field = containerField(
    fixture.modal.createFormConfig(fixture.rawWorkspace, true),
  );
  const zero = option(field, "0");
  assertEquals(field.disabled, true, "pending default remains uneditable");
  assertEquals(field.value, "0", "pending default keeps the physical zero value");
  const pendingLabelDetails = i18next.t(pendingContainerLabelKey, {
    returnDetails: true,
  }) as unknown as {
    res?: unknown;
    usedLng?: string;
    usedNS?: string;
  };
  const usedLng = pendingLabelDetails.usedLng;
  const usedNS = pendingLabelDetails.usedNS;
  assert(
    typeof usedLng === "string" && usedLng.length > 0,
    "pending label resolution identifies the locale used",
  );
  assert(
    usedNS === "browser-chrome",
    "pending label uses the browser chrome namespace",
  );
  const translatedPendingLabel = pendingLabelDetails.res;
  assert(
    typeof translatedPendingLabel === "string" &&
      translatedPendingLabel.trim().length > 0,
    "pending label resource is present and non-empty",
  );
  assert(
    translatedPendingLabel !== pendingContainerLabelKey,
    "pending label resource is not the untranslated key",
  );
  const storedPendingLabel: unknown = i18next.getResource(
    usedLng,
    usedNS,
    pendingContainerLabelKey,
  );
  assertEquals(
    storedPendingLabel,
    translatedPendingLabel,
    "pending label matches the resource selected through fallback",
  );
  assertEquals(
    zero.label,
    translatedPendingLabel,
    "pending zero uses the existing pending label",
  );
  assert(
    zero.label !== noContainerSentinel,
    "pending zero is not presented as confirmed no-container",
  );
}

function testResolvedExplicitNoneKeepsNoContainerLabel(): void {
  const fixture = makeModal(0, false);
  const field = containerField(
    fixture.modal.createFormConfig(fixture.rawWorkspace, false),
  );
  assertEquals(field.disabled, false, "resolved default remains editable");
  assertEquals(
    option(field, "0").label,
    noContainerSentinel,
    "explicit none keeps the ordinary no-container label",
  );
}

function testPendingValidAndDeletedAssignmentsKeepTheirMeaning(): void {
  const identity = ContextualIdentityService.create(
    "Workspace pending assignment",
    "fingerprint",
    "blue",
  );
  try {
    const valid = makeModal(identity.userContextId, true);
    const validField = containerField(
      valid.modal.createFormConfig(valid.rawWorkspace, true),
    );
    assertEquals(
      validField.value,
      String(identity.userContextId),
      "valid assignment value is maintained",
    );
    assertEquals(
      option(validField, String(identity.userContextId)).label,
      "Workspace pending assignment",
      "valid assignment keeps its container name",
    );

    const missingId = 424242;
    const deleted = makeModal(missingId, true);
    const deletedField = containerField(
      deleted.modal.createFormConfig(deleted.rawWorkspace, true),
    );
    assertEquals(
      deletedField.value,
      String(missingId),
      "deleted assignment value is preserved",
    );
    assertEquals(
      option(deletedField, String(missingId)).label,
      i18next.t("workspaces.modal.unavailable-container", { id: missingId }),
      "deleted assignment remains explicitly unavailable instead of none",
    );
  } finally {
    ContextualIdentityService.remove(identity.userContextId);
  }
}

async function testNameSaveWhilePendingPreservesContainer(): Promise<void> {
  const fixture = makeModal(0, true, {
    name: "Renamed workspace",
    userContextId: "9",
    icon: null,
  });
  const result = await fixture.modal.showWorkspacesModal(
    "00000000-0000-4000-8000-000000000001" as TWorkspaceID,
  );
  assert(result !== null, "pending save returns a name edit");
  assertEquals(result.name, "Renamed workspace", "name save is preserved");
  assertEquals(
    result.userContextId,
    0,
    "pending save cannot turn the container into another value",
  );
}

async function testCancelDoesNotChangeWorkspaceDefaultOrTabs(): Promise<void> {
  const id = Services.uuid.generateUUID().toString().slice(1, -1) as TWorkspaceID;
  const originalData = new Map(
    workspacesDataStore.data as unknown as Map<TWorkspaceID, TWorkspace>,
  );
  const originalOrder = [...workspacesDataStore.order] as TWorkspaceID[];
  const data = new Map(originalData);
  data.set(id, workspace(0));
  let visibilityUpdates = 0;
  let tab: XULElement | undefined;
  try {
    setWorkspacesDataStore(
      "data",
      data as unknown as TWorkspacesStoreData["data"],
    );
    setWorkspacesDataStore("order", [...originalOrder, id]);
    tab = gBrowser.addTab("about:blank", {
      inBackground: true,
      userContextId: 0,
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
    });
    tab.setAttribute(WORKSPACE_TAB_ATTRIBUTION_ID, id);
    const service = Object.create(
      WorkspacesService.prototype,
    ) as WorkspacesService;
    service.dataManagerCtx = {
      getRawWorkspace: (workspaceId: TWorkspaceID) =>
        (workspacesDataStore.data as unknown as Map<TWorkspaceID, TWorkspace>)
          .get(workspaceId),
    } as WorkspacesService["dataManagerCtx"];
    service.modalCtx = {
      showWorkspacesModal: () => Promise.resolve(null),
    } as unknown as WorkspacesService["modalCtx"];
    service.tabManagerCtx = {
      updateTabsVisibility: () => {
        visibilityUpdates++;
      },
    } as unknown as WorkspacesService["tabManagerCtx"];

    const result = await service.manageWorkspaceFromDialog(id);
    assert(
      result === null || result === undefined,
      "cancel returns no edit",
    );
    assertEquals(
      (workspacesDataStore.data as unknown as Map<TWorkspaceID, TWorkspace>)
        .get(id)?.userContextId,
      0,
      "cancel leaves the workspace default unchanged",
    );
    assertEquals(
      Number(tab.getAttribute("usercontextid") || 0),
      0,
      "cancel leaves the actual tab container unchanged",
    );
    assertEquals(
      visibilityUpdates,
      0,
      "cancel does not retarget or refresh workspace tabs",
    );
  } finally {
    if (tab) gBrowser.removeTab(tab, { animate: false });
    setWorkspacesDataStore(
      "data",
      originalData as unknown as TWorkspacesStoreData["data"],
    );
    setWorkspacesDataStore("order", originalOrder);
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("workspaceContainerPendingModal.test.ts", [
    {
      name: "pending zero is not presented as confirmed no-container",
      fn: testPendingZeroIsNotPresentedAsConfirmedNone,
    },
    {
      name: "resolved explicit zero keeps the ordinary no-container label",
      fn: testResolvedExplicitNoneKeepsNoContainerLabel,
    },
    {
      name: "pending valid and deleted assignments keep distinct meanings",
      fn: testPendingValidAndDeletedAssignmentsKeepTheirMeaning,
    },
    {
      name: "name save while pending preserves the existing container",
      fn: testNameSaveWhilePendingPreservesContainer,
    },
    {
      name: "cancel does not change the workspace default or actual tabs",
      fn: testCancelDoesNotChangeWorkspaceDefaultOrTabs,
    },
  ]);
}
