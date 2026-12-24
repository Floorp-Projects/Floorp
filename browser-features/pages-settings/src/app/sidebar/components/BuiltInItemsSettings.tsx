// SPDX-License-Identifier: MPL-2.0

import styles from "@/components/common/settings-sections.module.css";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/common/card.tsx";
import { Switch } from "@/components/common/switch.tsx";
import { useTranslation } from "react-i18next";
import { useFormContext } from "react-hook-form";
import { useEffect, useRef, useState } from "react";
import type { PanelSidebarFormData } from "@/types/pref.ts";
import {
  getWorkspaceSettings,
  saveWorkspacePanelSidebarVisibility,
} from "../../workspaces/dataManager.ts";

const builtInItems = [
  {
    id: "show-addons-manager-shortcut",
    field: "showAddonsManagerShortcut",
    labelKey: "panelSidebar.showAddonsManagerShortcut",
  },
  {
    id: "show-passwords-shortcut",
    field: "showPasswordsShortcut",
    labelKey: "panelSidebar.showPasswordsShortcut",
  },
  {
    id: "show-firefox-settings-shortcut",
    field: "showFirefoxSettingsShortcut",
    labelKey: "panelSidebar.showFirefoxSettingsShortcut",
  },
] as const;

/** Renders visibility controls for built-in panel sidebar shortcuts. */
export function BuiltInItemsSettings() {
  const { t } = useTranslation();
  const { watch, setValue } = useFormContext<PanelSidebarFormData>();
  const watchAll = watch();
  const [showWorkspaces, setShowWorkspaces] = useState(false);
  const [workspaceReady, setWorkspaceReady] = useState(false);
  const [workspaceLoadError, setWorkspaceLoadError] = useState(false);
  const [workspaceSaveError, setWorkspaceSaveError] = useState(false);
  const mounted = useRef(false);
  const version = useRef(0);

  useEffect(() => {
    mounted.current = true;
    /** Loads the current workspace visibility, ignoring stale responses. */
    const load = async () => {
      const requestVersion = ++version.current;
      try {
        const settings = await getWorkspaceSettings();
        if (!mounted.current || requestVersion !== version.current) return;
        if (!settings) throw new Error("Workspace settings unavailable");
        setShowWorkspaces(settings.manageOnBms);
        setWorkspaceReady(true);
        setWorkspaceLoadError(false);
      } catch (error) {
        if (!mounted.current || requestVersion !== version.current) return;
        console.error(
          "[Settings:sidebar] Workspace visibility load failed",
          error,
        );
        setWorkspaceReady(false);
        setWorkspaceLoadError(true);
      }
    };
    void load();
    globalThis.addEventListener("focus", load);
    return () => {
      mounted.current = false;
      ++version.current;
      globalThis.removeEventListener("focus", load);
    };
  }, []);

  /** Saves workspace visibility and rolls the switch back if saving fails. */
  const updateWorkspaceVisibility = (checked: boolean) => {
    const requestVersion = ++version.current;
    const previous = showWorkspaces;
    setShowWorkspaces(checked);
    setWorkspaceSaveError(false);
    void saveWorkspacePanelSidebarVisibility(checked).catch(async (error) => {
      console.error(
        "[Settings:sidebar] Workspace visibility save failed",
        error,
      );
      if (!mounted.current || requestVersion !== version.current) return;
      try {
        const settings = await getWorkspaceSettings();
        if (!settings) throw new Error("Workspace settings unavailable");
        if (mounted.current && requestVersion === version.current) {
          setShowWorkspaces(settings.manageOnBms);
        }
      } catch (rollbackError) {
        console.error(
          "[Settings:sidebar] Workspace visibility rollback reload failed",
          rollbackError,
        );
        if (mounted.current && requestVersion === version.current) {
          setShowWorkspaces(previous);
        }
      }
      if (mounted.current && requestVersion === version.current) {
        setWorkspaceSaveError(true);
      }
    });
  };

  return (
    <Card className={styles.section}>
      <CardHeader>
        <CardTitle>{t("panelSidebar.builtInItemsTitle")}</CardTitle>
      </CardHeader>
      <CardContent>
        <p className="mb-4 text-sm text-base-content/70">
          {t("panelSidebar.builtInItemsDescription")}
        </p>
        {workspaceLoadError && <p role="alert">{t("ui.loadError")}</p>}
        {workspaceSaveError && <p role="alert">{t("ui.saveError")}</p>}
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="show-workspaces-sidebar"
              className="text-sm font-medium"
            >
              {t("panelSidebar.showWorkspaces")}
            </label>
            <Switch
              id="show-workspaces-sidebar"
              checked={showWorkspaces}
              disabled={!workspaceReady}
              onChange={(event) =>
                updateWorkspaceVisibility(event.currentTarget.checked)}
            />
          </div>
          {builtInItems.map((item) => (
            <div
              className="flex items-center justify-between gap-2"
              key={item.id}
            >
              <label htmlFor={item.id} className="text-sm font-medium">
                {t(item.labelKey)}
              </label>
              <Switch
                id={item.id}
                checked={!!watchAll[item.field]}
                onChange={(event) => setValue(item.field, event.target.checked)}
              />
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
