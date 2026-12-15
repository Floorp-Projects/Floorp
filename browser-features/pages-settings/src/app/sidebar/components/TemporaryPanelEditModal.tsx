import { Select } from "../../../../../../libs/ui/dropdown.tsx";
import { Input } from "../../../../../../libs/ui/input.tsx";
import { Button } from "../../../../../../libs/ui/button.tsx";
import { Modal } from "../../../../../../libs/ui/modal.tsx";
import type React from "react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TemporaryWebPanelConfig } from "../../../../../modules/common/temporary-web-panel-types.ts";
import {
  validateHttpInputTemplate,
} from "../../../../../chrome/common/panel-sidebar/temporary/template.ts";
import {
  getContainers,
  getTemporarySearchEngines,
  type TemporarySearchEngine,
} from "../dataManager.ts";
import type { Container } from "../types.ts";

interface TemporaryPanelEditModalProps {
  config: TemporaryWebPanelConfig;
  onSave: (config: TemporaryWebPanelConfig) => Promise<void>;
  onClose: () => void;
}

export const TemporaryPanelEditModal: React.FC<TemporaryPanelEditModalProps> = (
  {
    config,
    onSave,
    onClose,
  },
) => {
  const { t } = useTranslation();
  const [editedConfig, setEditedConfig] = useState<TemporaryWebPanelConfig>(
    structuredClone(config),
  );
  const [containers, setContainers] = useState<Container[]>([]);
  const [searchEngines, setSearchEngines] = useState<TemporarySearchEngine[]>(
    [],
  );
  const [isLoading, setIsLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    let cancelled = false;
    void Promise.all([getContainers(), getTemporarySearchEngines()]).then(
      ([containerList, engineList]) => {
        if (cancelled) return;
        setContainers(containerList);
        setSearchEngines(engineList);
        setIsLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const update = (updates: Partial<TemporaryWebPanelConfig>) => {
    setEditedConfig((current) => ({ ...current, ...updates }));
  };

  const updateQuery = (
    updates: Partial<TemporaryWebPanelConfig["query"]>,
  ) => {
    setEditedConfig((current) => ({
      ...current,
      query: { ...current.query, ...updates },
    }));
  };

  const updateContainer = (
    updates: Partial<TemporaryWebPanelConfig["container"]>,
  ) => {
    setEditedConfig((current) => ({
      ...current,
      container: { ...current.container, ...updates },
    }));
  };

  const validate = (): boolean => {
    const nextErrors: Record<string, string> = {};
    if (
      editedConfig.urlTemplate &&
      validateHttpInputTemplate(
        editedConfig.urlTemplate,
        "https://example.com/input",
        "{url}",
        "{urlEncoded}",
      )
    ) {
      nextErrors.urlTemplate = t(
        "panelSidebar.temporary.errors.invalidUrlTemplate",
      );
    }
    if (
      editedConfig.query.mode === "custom" &&
      (!editedConfig.query.template ||
        validateHttpInputTemplate(
          editedConfig.query.template,
          "temporary query",
          "{query}",
          "{queryEncoded}",
        ))
    ) {
      nextErrors.queryTemplate = t(
        "panelSidebar.temporary.errors.invalidQueryTemplate",
      );
    }
    if (!Number.isFinite(editedConfig.width) || editedConfig.width < 0) {
      nextErrors.width = t("panelSidebar.temporary.errors.invalidWidth");
    }
    setErrors(nextErrors);
    return Object.keys(nextErrors).length === 0;
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving || !validate()) return;
    setSaving(true);
    setSaveError(false);
    try {
      await onSave(editedConfig);
    } catch (error) {
      console.error("[TemporaryWebPanel] Failed to save settings", error);
      setSaveError(true);
    } finally {
      setSaving(false);
    }
  };

  if (isLoading) {
    return (
      <Modal
        title={t("panelSidebar.temporary.title")}
        onClose={onClose}
        closeLabel={t("panelSidebar.cancel")}
      >
        <p role="status">{t("ui.loading")}</p>
      </Modal>
    );
  }

  return (
    <Modal
      wide
      title={t("panelSidebar.temporary.title")}
      onClose={onClose}
      closeLabel={t("panelSidebar.cancel")}
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        {saveError && (
          <p role="alert" className="floorp-notice floorp-notice-error">
            {t("ui.saveError")}
          </p>
        )}
        <fieldset disabled={saving} className="space-y-4">
          <div className="floorp-field">
            <label
              className="floorp-field-label"
              htmlFor="temporary-query-mode"
            >
              <span className="floorp-field-text">
                {t("panelSidebar.temporary.queryMode")}
              </span>
            </label>
            <Select
              id="temporary-query-mode"
              value={editedConfig.query.mode}
              onChange={(event) =>
                updateQuery({
                  mode: event.target.value as "default" | "engine" | "custom",
                })}
              className="w-full"
            >
              <option value="default">
                {t("panelSidebar.temporary.queryModeDefault")}
              </option>
              <option value="engine">
                {t("panelSidebar.temporary.queryModeEngine")}
              </option>
              <option value="custom">
                {t("panelSidebar.temporary.queryModeCustom")}
              </option>
            </Select>
          </div>

          {editedConfig.query.mode === "engine" && (
            <div className="floorp-field">
              <label className="floorp-field-label" htmlFor="temporary-engine">
                <span className="floorp-field-text">
                  {t("panelSidebar.temporary.searchEngine")}
                </span>
              </label>
              <Select
                id="temporary-engine"
                value={editedConfig.query.engineId ?? ""}
                onChange={(event) =>
                  updateQuery({ engineId: event.target.value || null })}
                className="w-full"
              >
                <option value="">
                  {t("panelSidebar.temporary.queryModeDefault")}
                </option>
                {searchEngines.map((engine) => (
                  <option key={engine.id} value={engine.id}>
                    {engine.name}
                  </option>
                ))}
              </Select>
            </div>
          )}

          {editedConfig.query.mode === "custom" && (
            <div className="floorp-field">
              <label
                className="floorp-field-label"
                htmlFor="temporary-query-template"
              >
                <span className="floorp-field-text">
                  {t("panelSidebar.temporary.queryTemplate")}
                </span>
              </label>
              <Input
                id="temporary-query-template"
                value={editedConfig.query.template}
                onChange={(event) =>
                  updateQuery({ template: event.target.value })}
                placeholder="https://example.com/search?q={queryEncoded}"
                aria-invalid={Boolean(errors.queryTemplate)}
                aria-describedby={errors.queryTemplate
                  ? "temporary-query-template-error"
                  : undefined}
                className="w-full"
              />
              <span className="floorp-field-hint">
                {t("panelSidebar.temporary.queryTemplateHint")}
              </span>
              {errors.queryTemplate && (
                <span
                  id="temporary-query-template-error"
                  role="alert"
                  className="floorp-field-hint text-error"
                >
                  {errors.queryTemplate}
                </span>
              )}
            </div>
          )}

          <div className="floorp-field">
            <label
              className="floorp-field-label"
              htmlFor="temporary-url-template"
            >
              <span className="floorp-field-text">
                {t("panelSidebar.temporary.urlTemplate")}
              </span>
            </label>
            <Input
              id="temporary-url-template"
              value={editedConfig.urlTemplate}
              onChange={(event) => update({ urlTemplate: event.target.value })}
              placeholder="https://web.archive.org/web/*/{url}"
              aria-invalid={Boolean(errors.urlTemplate)}
              aria-describedby={errors.urlTemplate
                ? "temporary-url-template-error"
                : undefined}
              className="w-full"
            />
            <span className="floorp-field-hint">
              {t("panelSidebar.temporary.urlTemplateHint")}
            </span>
            {errors.urlTemplate && (
              <span
                id="temporary-url-template-error"
                role="alert"
                className="floorp-field-hint text-error"
              >
                {errors.urlTemplate}
              </span>
            )}
          </div>

          <div className="floorp-field">
            <label className="floorp-field-label" htmlFor="temporary-icon">
              <span className="floorp-field-text">
                {t("panelSidebar.icon")}
              </span>
            </label>
            <Input
              id="temporary-icon"
              value={editedConfig.icon ?? ""}
              onChange={(event) => update({ icon: event.target.value })}
              className="w-full"
            />
          </div>

          <div className="floorp-field">
            <label className="floorp-field-label" htmlFor="temporary-width">
              <span className="floorp-field-text">
                {t("panelSidebar.width")} (px)
              </span>
            </label>
            <Input
              id="temporary-width"
              type="number"
              value={editedConfig.width}
              aria-invalid={Boolean(errors.width)}
              aria-describedby={errors.width
                ? "temporary-width-error"
                : undefined}
              onChange={(event) =>
                update({ width: Number(event.target.value) })}
              className="w-full"
            />
            {errors.width && (
              <span
                id="temporary-width-error"
                role="alert"
                className="floorp-field-hint text-error"
              >
                {errors.width}
              </span>
            )}
          </div>

          <div className="floorp-field">
            <label className="floorp-field-label" htmlFor="temporary-zoom">
              <span className="floorp-field-text">
                {t("panelSidebar.zoomLevel")}
              </span>
            </label>
            <Input
              id="temporary-zoom"
              type="number"
              step="0.1"
              value={editedConfig.zoomLevel ?? ""}
              onChange={(event) =>
                update({
                  zoomLevel: event.target.value
                    ? Number(event.target.value)
                    : null,
                })}
              className="w-full"
            />
          </div>

          <div className="floorp-field">
            <label
              className="floorp-field-label"
              htmlFor="temporary-container-mode"
            >
              <span className="floorp-field-text">
                {t("panelSidebar.container")}
              </span>
            </label>
            <Select
              id="temporary-container-mode"
              value={editedConfig.container.mode}
              onChange={(event) =>
                updateContainer({
                  mode: event.target.value as "inherit" | "none" | "fixed",
                })}
              className="w-full"
            >
              <option value="inherit">
                {t("panelSidebar.temporary.containerInherit")}
              </option>
              <option value="none">
                {t("panelSidebar.noContainer")}
              </option>
              <option value="fixed">
                {t("panelSidebar.temporary.containerFixed")}
              </option>
            </Select>
          </div>

          {editedConfig.container.mode === "fixed" && (
            <div className="floorp-field">
              <label
                className="floorp-field-label"
                htmlFor="temporary-fixed-container"
              >
                <span className="floorp-field-text">
                  {t("panelSidebar.temporary.fixedContainer")}
                </span>
              </label>
              <Select
                id="temporary-fixed-container"
                value={String(editedConfig.container.userContextId)}
                onChange={(event) =>
                  updateContainer({
                    userContextId: Number(event.target.value),
                  })}
                className="w-full"
              >
                <option value="0">{t("panelSidebar.noContainer")}</option>
                {containers.map((container) => (
                  <option key={container.id} value={String(container.id)}>
                    {container.label}
                  </option>
                ))}
              </Select>
            </div>
          )}

          <div className="floorp-field">
            <label className="cursor-pointer floorp-field-label justify-start gap-2">
              <input
                type="checkbox"
                checked={editedConfig.userAgent}
                onChange={(event) =>
                  update({ userAgent: event.target.checked })}
                className="floorp-checkbox"
              />
              <span className="floorp-field-text">
                {t("panelSidebar.useUserAgent")}
              </span>
            </label>
          </div>

          <div className="floorp-form-actions mt-6">
            <Button type="button" onClick={onClose} variant="secondary">
              {t("panelSidebar.cancel")}
            </Button>
            <Button type="submit" variant="primary">
              {t("panelSidebar.save")}
            </Button>
          </div>
        </fieldset>
      </form>
    </Modal>
  );
};
