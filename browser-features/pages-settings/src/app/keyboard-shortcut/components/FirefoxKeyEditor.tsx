/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Button } from "../../../../../../libs/ui/button.tsx";
import { Modal } from "../../../../../../libs/ui/modal.tsx";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  comboToCanonicalCode,
  formatXulComboText,
  type Modifiers,
  modifiersToXulString,
  recordingEventToXulKey,
  type XulCombo,
  type XulKeyDefinition,
  xulKeyToCode,
  xulStringToModifiers,
} from "../../../../../modules/common/NRKeySyncCombo.ts";
import type { FirefoxKeyEntry } from "../../../../../modules/common/NRKeySyncTypes.ts";
import type { ShortcutConfig } from "../../../types/pref.ts";
import { Input } from "@/components/common/input.tsx";
import { keySync } from "../../../lib/rpc/keysync.ts";
import { useKeyboardShortcutConfig } from "../dataManager.ts";
import { useFirefoxKeys } from "../firefoxKeysManager.ts";
import {
  formatModifierLabel,
  formatModifierSymbol,
  isMac,
} from "../platform.ts";
import type { FirefoxKeyEditorProps } from "../types.ts";

/** Floorp shortcut that the edited combo would shadow at runtime. */
interface FloorpConflict {
  actionId: string;
  shortcutText: string;
}

function lookupForXulKey(definition: XulKeyDefinition) {
  return "key" in definition
    ? { key: definition.key }
    : { keycode: definition.keycode };
}

function formatXulKeyDefinition(
  definition: XulKeyDefinition,
  mac: boolean,
): string {
  return formatXulComboText(
    { modifiers: "", ...lookupForXulKey(definition) },
    mac,
  );
}

function canonicalCodeForXulKey(
  modifiers: Modifiers,
  definition: XulKeyDefinition,
): string | null {
  const code = xulKeyToCode(lookupForXulKey(definition));
  return code === null ? null : comboToCanonicalCode(modifiers, code);
}

/**
 * Editor dialog for one mirrored Firefox `<key>`. Records the key body with
 * Firefox's layout-dependent XUL semantics (unlike Floorp's physical-key
 * recorder), warns about non-blocking conflicts with sibling Firefox keys and
 * Floorp's own shortcuts (which keep runtime priority), and persists the
 * change through keySync.changeKey so it lands
 * in customKeys.json. The list refreshes via the push subscription.
 */
export const FirefoxKeyEditor = ({ entry, onClose }: FirefoxKeyEditorProps) => {
  const { t } = useTranslation();
  const [modifiers, setModifiers] = useState<Modifiers>(() =>
    xulStringToModifiers(entry.modifiers, isMac())
  );
  const [xulKey, setXulKey] = useState<XulKeyDefinition | null>(() => {
    if (entry.key) return { key: entry.key };
    if (entry.keycode) return { keycode: entry.keycode };
    return null;
  });
  const [isRecording, setIsRecording] = useState(false);
  const [keyConflict, setKeyConflict] = useState<FirefoxKeyEntry | null>(null);
  const [floorpConflict, setFloorpConflict] = useState<FloorpConflict | null>(
    null,
  );
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const { keys } = useFirefoxKeys();
  const { config } = useKeyboardShortcutConfig();

  const formatKeyCode = (value: string): string => {
    if (!value) return "";
    return value.replace(/^(Key|Digit|Arrow)/, "");
  };

  const normalizeKeyCode = (value: string): string => {
    if (/^[A-Z]$/.test(value)) {
      return `Key${value}`;
    }
    if (/^[0-9]$/.test(value)) {
      return `Digit${value}`;
    }
    return value;
  };

  const formatFloorpShortcutText = (shortcut: ShortcutConfig): string => {
    const parts: string[] = [];
    if (shortcut.modifiers.alt) parts.push(formatModifierSymbol("alt"));
    if (shortcut.modifiers.ctrl) parts.push(formatModifierSymbol("ctrl"));
    if (shortcut.modifiers.meta) parts.push(formatModifierSymbol("meta"));
    if (shortcut.modifiers.shift) parts.push(formatModifierSymbol("shift"));
    if (shortcut.key) parts.push(formatKeyCode(shortcut.key).toUpperCase());
    return parts.join(" + ");
  };

  /**
   * Non-blocking conflict checks: the edited combo is compared against the
   * other mirrored Firefox keys and against Floorp's own shortcuts. Both
   * are warnings only — saving stays possible.
   */
  /**
   * Resolves a Floorp action id to a display label. Keyboard-only actions
   * live under `keyboardShortcut.actionLabels`, everything else under
   * `mouseGesture.actions` (same fallback chain as the shortcut action
   * list); the raw id is the final fallback.
   */
  const floorpActionLabel = (actionId: string): string => {
    const keyboardOnlyLabel = t(
      `keyboardShortcut.actionLabels.${actionId}`,
    );
    if (keyboardOnlyLabel !== `keyboardShortcut.actionLabels.${actionId}`) {
      return keyboardOnlyLabel;
    }
    return t(`mouseGesture.actions.${actionId}`, actionId);
  };
  const checkConflicts = (
    nextModifiers: Modifiers,
    nextKey: XulKeyDefinition | null,
  ): void => {
    const canonical = nextKey
      ? canonicalCodeForXulKey(nextModifiers, nextKey)
      : null;
    if (!canonical) {
      setKeyConflict(null);
      setFloorpConflict(null);
      return;
    }

    const otherKey = keys.find(
      (candidate) =>
        candidate.id !== entry.id &&
        candidate.canonicalCode !== null &&
        candidate.canonicalCode === canonical,
    );
    setKeyConflict(otherKey ?? null);

    const floorpMatch = Object.entries(config.shortcuts ?? {}).flatMap(
      ([actionId, bindings]) =>
        bindings.map((shortcut) => [actionId, shortcut] as const),
    ).find(
      ([, shortcut]) =>
        comboToCanonicalCode(
          shortcut.modifiers,
          normalizeKeyCode(shortcut.key),
        ) === canonical,
    );
    setFloorpConflict(
      floorpMatch
        ? {
          actionId: floorpMatch[0],
          shortcutText: formatFloorpShortcutText(floorpMatch[1]),
        }
        : null,
    );
  };

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();

      const recorded = recordingEventToXulKey(e);
      if (!recorded) {
        return;
      }

      setXulKey(recorded);
      setIsRecording(false);
    };

    if (isRecording) {
      globalThis.addEventListener("keydown", handleKeyDown);
    }

    return () => {
      globalThis.removeEventListener("keydown", handleKeyDown);
    };
    // `modifiers` is included so the recorded-key conflict check always sees
    // the current checkbox state even when toggled mid-recording.
  }, [isRecording, modifiers]);

  useEffect(() => {
    checkConflicts(modifiers, xulKey);
    // Recheck when asynchronously loaded mirror/config values arrive so the
    // warning never stays based on stale recording-time values.
  }, [xulKey, modifiers, keys, config]);

  const previewText = (): string => {
    const parts: string[] = [];
    if (modifiers.alt) parts.push(formatModifierSymbol("alt"));
    if (modifiers.ctrl) parts.push(formatModifierSymbol("ctrl"));
    if (modifiers.meta) parts.push(formatModifierSymbol("meta"));
    if (modifiers.shift) parts.push(formatModifierSymbol("shift"));
    if (xulKey) parts.push(formatXulKeyDefinition(xulKey, isMac()));
    return parts.join(" + ");
  };

  const handleSave = async (): Promise<void> => {
    if (saving || !xulKey) return;
    setSaving(true);
    setSaveError(null);
    try {
      const combo: XulCombo = {
        modifiers: modifiersToXulString(modifiers, isMac()),
        ...lookupForXulKey(xulKey),
      };
      const result = await keySync.changeKey(entry.id, combo);
      if (result.ok) {
        onClose();
        return;
      }
      setSaveError(
        t("keyboardShortcut.firefoxKeySaveFailed", {
          error: result.error ?? "",
        }),
      );
    } catch (error) {
      console.error(
        "[KeyboardShortcut] Could not save Firefox key",
        entry.id,
        error,
      );
      setSaveError(
        t("keyboardShortcut.firefoxKeySaveFailed", {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title={t("keyboardShortcut.firefoxKeyEditTitle")}
      onClose={onClose}
      closeLabel={t("keyboardShortcut.cancel")}
      closeOnEscape={!isRecording}
    >
      <div className="mb-4 flex items-center gap-2">
        <span className="text-sm font-medium">{entry.label}</span>
        {entry.customized && (
          <span className="badge badge-info badge-outline badge-sm">
            {t("keyboardShortcut.firefoxKeyCustomized")}
          </span>
        )}
      </div>
      <div className="space-y-6">
        <div className="bg-base-200 rounded-lg p-4">
          <div className="text-sm text-base-content/70 mb-2">
            {t("keyboardShortcut.preview")}
          </div>
          <div
            className={`text-xl font-mono ${isRecording ? "text-primary" : ""}`}
          >
            {previewText() || t("keyboardShortcut.pressKey")}
          </div>
        </div>

        {saveError && (
          <div role="alert" className="floorp-notice floorp-notice-error">
            <span>{saveError}</span>
          </div>
        )}

        {keyConflict && (
          <div className="floorp-notice floorp-notice-warning">
            <span className="text-sm">
              {t("keyboardShortcut.firefoxKeyConflict", {
                label: keyConflict.label,
                shortcut: keyConflict.shortcutText,
              })}
            </span>
          </div>
        )}

        {floorpConflict && (
          <div className="floorp-notice floorp-notice-warning">
            <span className="text-sm">
              {t("keyboardShortcut.firefoxKeyConflict", {
                label: floorpActionLabel(floorpConflict.actionId),
                shortcut: floorpConflict.shortcutText,
              })}
            </span>
          </div>
        )}

        <div className="grid grid-cols-2 gap-4">
          <label className="floorp-field-label">
            <input
              type="checkbox"
              className="floorp-checkbox"
              aria-label={formatModifierLabel("alt")}
              checked={modifiers.alt}
              onChange={(e) =>
                setModifiers((prev) => ({
                  ...prev,
                  alt: e.target.checked,
                }))}
            />
            <span>{formatModifierLabel("alt")}</span>
          </label>
          <label className="floorp-field-label">
            <input
              type="checkbox"
              className="floorp-checkbox"
              aria-label={formatModifierLabel("ctrl")}
              checked={modifiers.ctrl}
              onChange={(e) =>
                setModifiers((prev) => ({
                  ...prev,
                  ctrl: e.target.checked,
                }))}
            />
            <span>{formatModifierLabel("ctrl")}</span>
          </label>
          <label className="floorp-field-label">
            <input
              type="checkbox"
              className="floorp-checkbox"
              aria-label={formatModifierLabel("meta")}
              checked={modifiers.meta}
              onChange={(e) =>
                setModifiers((prev) => ({
                  ...prev,
                  meta: e.target.checked,
                }))}
            />
            <span>{formatModifierLabel("meta")}</span>
          </label>
          <label className="floorp-field-label">
            <input
              type="checkbox"
              className="floorp-checkbox"
              aria-label={formatModifierLabel("shift")}
              checked={modifiers.shift}
              onChange={(e) =>
                setModifiers((prev) => ({
                  ...prev,
                  shift: e.target.checked,
                }))}
            />
            <span>{formatModifierLabel("shift")}</span>
          </label>
        </div>

        <div className="floorp-field">
          <label className="floorp-field-label">
            <span className="floorp-field-text">
              {t("keyboardShortcut.key")}
            </span>
          </label>
          <div className="relative">
            <Input
              aria-label={t("keyboardShortcut.key")}
              type="text"
              className="w-full"
              aria-invalid={Boolean(keyConflict)}
              value={xulKey ? formatXulKeyDefinition(xulKey, isMac()) : ""}
              readOnly
              placeholder={t("keyboardShortcut.pressKey")}
              onFocus={() => setIsRecording(true)}
              onBlur={() => setIsRecording(false)}
            />
            {isRecording && (
              <div className="absolute inset-0 flex items-center justify-center rounded-lg bg-base-200/50">
                <span className="text-primary">
                  {t("keyboardShortcut.recording")}
                </span>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="floorp-form-actions">
        <Button type="button" variant="secondary" onClick={onClose}>
          {t("keyboardShortcut.cancel")}
        </Button>
        <Button
          type="button"
          variant="primary"
          onClick={handleSave}
          aria-disabled={saving}
          aria-busy={saving}
          disabled={!xulKey}
        >
          {t("keyboardShortcut.save")}
        </Button>
      </div>
    </Modal>
  );
};
