import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/common/card.tsx";
import { Switch } from "@/components/common/switch.tsx";
import {
  isDeprecatedInterfaceDesign,
  RECOMMENDED_INTERFACE_DESIGN,
  useInterfaceDesigns,
} from "@/app/design/useInterfaceDesigns.ts";
import { useTranslation } from "react-i18next";
import { useFormContext, useWatch } from "react-hook-form";
import type { DesignFormData } from "@/types/pref.ts";
import styles from "../design.module.css";
import { VisualChoiceCard } from "@/components/common/visual-choice-card.tsx";
import { Check } from "lucide-react";

export function Interface() {
  const { t } = useTranslation();
  const { control, setValue } = useFormContext<DesignFormData>();
  const design = useWatch({ control, name: "design" });
  const faviconColor = useWatch({ control, name: "faviconColor" });
  const options = useInterfaceDesigns();
  const recommendedTitle = options.find(
    (option) => option.value === RECOMMENDED_INTERFACE_DESIGN,
  )?.title;
  const selectedTitle = options.find(
    (option) => option.value === design,
  )?.title;
  return (
    <Card className={styles.section}>
      <CardHeader>
        <CardTitle>{t("design.interface")}</CardTitle>
        <p className={styles.description}>{t("design.interfaceDescription")}</p>
      </CardHeader>
      <CardContent>
        <fieldset className={styles.choices}>
          <legend className={styles.srOnly}>{t("design.interface")}</legend>
          {options.map((option) => (
            <VisualChoiceCard
              key={option.value}
              selected={design === option.value}
              control={
                <input
                  type="radio"
                  name="design"
                  value={option.value}
                  checked={design === option.value}
                  onChange={() => setValue("design", option.value)}
                />
              }
              illustration={<img src={option.image} alt="" />}
              selectionIndicator={<Check size={14} strokeWidth={2.5} />}
            >
              <span className={styles.choiceTitle}>
                <span>{option.title}</span>
                {option.deprecated && (
                  <span className={styles.choiceBadge} data-kind="deprecated">
                    {t("design.deprecated")}
                  </span>
                )}
                {option.recommended && (
                  <span className={styles.choiceBadge} data-kind="recommended">
                    {t("design.recommended")}
                  </span>
                )}
              </span>
            </VisualChoiceCard>
          ))}
        </fieldset>
        {isDeprecatedInterfaceDesign(design) && (
          <div
            className={`floorp-notice floorp-notice-warning ${styles.deprecationNotice}`}
            role="note"
            data-testid="design-deprecation-notice"
          >
            <span className="text-sm">
              {t("design.deprecatedDesignWarning", {
                design: selectedTitle,
                recommended: recommendedTitle,
              })}
            </span>
            <button
              type="button"
              className={styles.deprecationAction}
              onClick={() => setValue("design", RECOMMENDED_INTERFACE_DESIGN)}
            >
              {t("design.switchToRecommendedDesign", {
                recommended: recommendedTitle,
              })}
            </button>
          </div>
        )}
        <div className={styles.extra}>
          <h3>{t("design.otherInterfaceSettings")}</h3>
          <div className={styles.row}>
            <label htmlFor="favicon-color">
              {t("design.useFaviconColorToBackgroundOfNavigationBar")}
            </label>
            <Switch
              id="favicon-color"
              checked={!!faviconColor}
              onChange={(e) => setValue("faviconColor", e.target.checked)}
            />
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
