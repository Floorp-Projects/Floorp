import styles from "@/components/common/settings-sections.module.css";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/common/card.tsx";
import { Input } from "@/components/common/input.tsx";
import { Switch } from "@/components/common/switch.tsx";
import { useTranslation } from "react-i18next";
import { useFormContext } from "react-hook-form";
import { InfoTip } from "@/components/common/infotip.tsx";
import { Sliders } from "lucide-react";
import { useState } from "react";
import { RestartModal } from "@/components/common/restart-modal.tsx";

export function BasicSettings() {
  const { t } = useTranslation();
  const { watch, setValue } = useFormContext();
  const watchAll = watch();
  const [showRestartModal, setShowRestartModal] = useState(false);

  return (
    <>
      {showRestartModal
        ? (
          <RestartModal
            onClose={() => setShowRestartModal(false)}
            label={t("panelSidebar.needRestartDescriptionForEnableAndDisable")}
          />
        )
        : null}
      <Card className={styles.section}>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Sliders className="size-5" />
            {t("panelSidebar.basicSettings")}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div>
            <div className="mb-2 inline-flex items-center gap-2">
              <h3 className="text-base font-medium">
                {t("panelSidebar.enableOrDisable")}
              </h3>
              <InfoTip
                description={t("panelSidebar.enableDescription")}
              />
            </div>
            <div className={styles.row}>
              <div className="space-y-1">
                <label
                  htmlFor="enable-panel"
                  className="text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70"
                >
                  {t("panelSidebar.enablePanelSidebar")}
                </label>
              </div>
              <Switch
                id="enable-panel"
                checked={!!watchAll.enabled}
                onChange={(e) => {
                  setValue("enabled", e.currentTarget.checked);
                  setShowRestartModal(true);
                }}
              />
            </div>
          </div>
        </CardContent>
      </Card>
      <Card className={styles.section}>
        <CardHeader>
          <CardTitle>{t("panelSidebar.otherSettings")}</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="space-y-4">
            <div className={styles.row}>
              <div className="space-y-1">
                <label htmlFor="panel-overlay" className="text-sm font-medium">
                  {t("panelSidebar.overlay")}
                </label>
                <p className="text-sm text-base-content/70">
                  {t("panelSidebar.overlayDescription")}
                </p>
              </div>
              <Switch
                id="panel-overlay"
                checked={!!watchAll.overlay}
                onChange={(e) => {
                  setValue("overlay", e.target.checked);
                  if (!e.target.checked) setValue("openOnHover", false);
                }}
              />
            </div>
            <div className={styles.row}>
              <div className="space-y-1">
                <label htmlFor="panel-hover" className="text-sm font-medium">
                  {t("panelSidebar.openOnHover")}
                </label>
                <p className="text-sm text-base-content/70">
                  {t("panelSidebar.openOnHoverDescription")}
                </p>
              </div>
              <Switch
                id="panel-hover"
                checked={!!watchAll.openOnHover}
                onChange={(e) => {
                  if (e.target.checked) setValue("overlay", true);
                  setValue("openOnHover", e.target.checked);
                }}
              />
            </div>
            <div className={styles.row}>
              <label
                htmlFor="auto-unload"
                className="text-sm font-medium leading-none"
              >
                {t("panelSidebar.autoUnloadOnClose")}
              </label>
              <Switch
                id="auto-unload"
                checked={!!watchAll.autoUnload}
                onChange={(e) => setValue("autoUnload", e.target.checked)}
              />
            </div>
            <div className={styles.row}>
              <div className="space-y-1">
                <label
                  htmlFor="prefer-over-firefox-sidebar"
                  className="text-sm font-medium"
                >
                  {t("panelSidebar.preferOverFirefoxSidebar")}
                </label>
                <p className="text-sm text-base-content/70">
                  {t("panelSidebar.preferOverFirefoxSidebarDescription")}
                </p>
              </div>
              <Switch
                id="prefer-over-firefox-sidebar"
                checked={!!watchAll.preferOverFirefoxSidebar}
                onChange={(e) =>
                  setValue("preferOverFirefoxSidebar", e.target.checked)}
              />
            </div>

            <div className="space-y-2">
              <label className="block text-sm font-medium leading-none">
                {t("panelSidebar.position")}
              </label>
              <div className={styles.actions}>
                <label className="flex items-center space-x-2">
                  <input
                    type="radio"
                    name="position"
                    value="end"
                    checked={!watchAll.position_start}
                    onChange={() => setValue("position_start", false)}
                    className="floorp-radio"
                  />
                  <span>{t("panelSidebar.positionLeft")}</span>
                </label>
                <label className="flex items-center space-x-2">
                  <input
                    type="radio"
                    name="position"
                    value="start"
                    checked={!!watchAll.position_start}
                    onChange={() => setValue("position_start", true)}
                    className="floorp-radio"
                  />
                  <span>{t("panelSidebar.positionRight")}</span>
                </label>
              </div>
            </div>

            <div className="space-y-2">
              <div className={styles.field}>
                <label
                  htmlFor="global-width"
                  className="text-sm font-medium leading-none"
                >
                  {t("panelSidebar.globalWidth")}
                </label>
                <Input
                  id="global-width"
                  type="number"
                  value={watchAll.globalWidth || ""}
                  onChange={(e) =>
                    setValue("globalWidth", Number(e.target.value))}
                />
              </div>
              <p className="text-sm text-base-content/70">
                {t("panelSidebar.globalWidthDescription")}
              </p>
            </div>

            <div className="p-3 bg-base-200 rounded-lg">
              <p className="text-sm">
                {t("panelSidebar.iconProviderRemoved")}
              </p>
            </div>
          </div>
        </CardContent>
      </Card>
    </>
  );
}
