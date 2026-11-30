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
import { useEffect, useState } from "react";
import type { PanelSidebarFormData } from "@/types/pref.ts";
import {
  getWorkspaceSettings,
  saveWorkspaceSettings,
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

export function BuiltInItemsSettings() {
  const { t } = useTranslation();
  const { watch, setValue } = useFormContext<PanelSidebarFormData>();
  const watchAll = watch();
  const [showWorkspaces, setShowWorkspaces] = useState<boolean | null>(null);

  useEffect(() => {
    getWorkspaceSettings().then((settings) => {
      setShowWorkspaces(settings?.manageOnBms ?? false);
    }).catch((error) => {
      console.error(
        "[Settings:sidebar] Workspace visibility load failed",
        error,
      );
    });
  }, []);

  const updateWorkspaceVisibility = async (checked: boolean) => {
    const previous = showWorkspaces;
    setShowWorkspaces(checked);
    try {
      const settings = await getWorkspaceSettings();
      if (!settings) throw new Error("Workspace settings unavailable");
      await saveWorkspaceSettings({ ...settings, manageOnBms: checked });
    } catch (error) {
      console.error(
        "[Settings:sidebar] Workspace visibility save failed",
        error,
      );
      setShowWorkspaces(previous);
    }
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
              checked={!!showWorkspaces}
              disabled={showWorkspaces === null}
              onChange={(event) =>
                updateWorkspaceVisibility(event.target.checked)}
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
