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
import type { PanelSidebarFormData } from "@/types/pref.ts";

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
