/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Button } from "../../../../../../libs/ui/button.tsx";
import { Modal } from "../../../../../../libs/ui/modal.tsx";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  comboToCanonicalCode,
  formatXulComboText,
  isValidXulShortcut,
  type Modifiers,
  modifiersToXulString,
  recordingEventToXulKey,
  type XulCombo,
  xulComboToCanonicalXulKey,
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
  isWindows,
} from "../platform.ts";
import {
  isLayoutDependentConflictCandidate,
  keyBodiesAreLayoutDependent,
  normalizeFloorpShortcutKeyCode,
} from "../shortcutDisplay.ts";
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

function lookupForEntry(entry: FirefoxKeyEntry): XulKeyDefinition | null {
  if (entry.key) return { key: entry.key };
  if (entry.keycode) return { keycode: entry.keycode };
  return null;
}

function sameModifiers(a: Modifiers, b: Modifiers): boolean {
  return a.alt === b.alt && a.ctrl === b.ctrl && a.meta === b.meta &&
    a.shift === b.shift;
}

function xulKeyMatchesEntry(
  definition: XulKeyDefinition,
  entry: FirefoxKeyEntry,
): boolean {
  if (entry.key) {
    return "key" in definition && definition.key === entry.key;
  }
  if (entry.keycode) {
    return "keycode" in definition && definition.keycode === entry.keycode;
  }
  return false;
}

function canonicalXulKeyForDefinition(
  modifiers: Modifiers,
  definition: XulKeyDefinition,
  mac: boolean,
): string | null {
  return xulComboToCanonicalXulKey({
    modifiers: modifiersToXulString(modifiers, mac),
    ...lookupForXulKey(definition),
  }, mac);
}

function canonicalXulKeyForEntry(
  entry: FirefoxKeyEntry,
  mac: boolean,
): string | null {
  const definition = lookupForEntry(entry);
  if (definition === null) return null;
  return xulComboToCanonicalXulKey({
    modifiers: entry.modifiers,
    ...lookupForXulKey(definition),
  }, mac);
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
  const [floorpConflictUncertain, setFloorpConflictUncertain] = useState(false);
  const [layoutComparisonUnavailable, setLayoutComparisonUnavailable] =
    useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const { keys, loading: firefoxKeysLoading } = useFirefoxKeys();
  const { config } = useKeyboardShortcutConfig();

  const invalidCombo = xulKey !== null &&
    !isValidXulShortcut(modifiers, xulKey, isMac(), isWindows());

  const editorSessionActiveRef = useRef(true);

  useEffect(() => {
    editorSessionActiveRef.current = true;
    return () => {
      editorSessionActiveRef.current = false;
    };
  }, []);

  const formatKeyCode = (value: string): string => {
    if (!value) return "";
    return value.replace(/^(Key|Digit|Arrow)/, "");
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
    const mac = isMac();
    const canonicalXul = nextKey
      ? canonicalXulKeyForDefinition(nextModifiers, nextKey, mac)
      : null;
    const otherKey = canonicalXul === null
      ? undefined
      : keys.find((candidate) =>
        candidate.id !== entry.id &&
        canonicalXulKeyForEntry(candidate, mac) === canonicalXul
      );
    setKeyConflict(otherKey ?? null);

    const floorpBindings = Object.entries(config.shortcuts ?? {}).flatMap(
      ([actionId, bindings]) =>
        bindings.map((shortcut) => [actionId, shortcut] as const),
    );
    const canonicalCode = nextKey
      ? canonicalCodeForXulKey(nextModifiers, nextKey)
      : null;
    const exactFloorpMatch = canonicalCode === null
      ? undefined
      : floorpBindings.find(
        ([, shortcut]) =>
          comboToCanonicalCode(
            shortcut.modifiers,
            normalizeFloorpShortcutKeyCode(shortcut.key),
          ) === canonicalCode,
      );
    const firefoxKeyBody = nextKey
      ? {
        modifiers: modifiersToXulString(nextModifiers, mac),
        key: "key" in nextKey ? nextKey.key : "",
      }
      : null;
    const hasLayoutCandidate = firefoxKeyBody !== null &&
      floorpBindings.some(([, shortcut]) =>
        isLayoutDependentConflictCandidate(
          firefoxKeyBody,
          shortcut,
          mac,
        )
      );
    const uncertain = exactFloorpMatch !== undefined &&
      keyBodiesAreLayoutDependent(
        { key: firefoxKeyBody?.key ?? "" },
        exactFloorpMatch[1],
      );
    setFloorpConflict(
      exactFloorpMatch
        ? {
          actionId: exactFloorpMatch[0],
          shortcutText: formatFloorpShortcutText(exactFloorpMatch[1]),
        }
        : null,
    );
    setFloorpConflictUncertain(uncertain);
    setLayoutComparisonUnavailable(
      exactFloorpMatch === undefined && hasLayoutCandidate,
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
    if (saving || !xulKey || invalidCombo || entry.systemAssigned) return;
    const liveEntry = keys.find((candidate) => candidate.id === entry.id);
    const comparisonEntry = liveEntry ?? (firefoxKeysLoading ? entry : null);
    if (comparisonEntry !== null) {
      const liveModifiers = xulStringToModifiers(
        comparisonEntry.modifiers,
        isMac(),
      );
      if (
        sameModifiers(modifiers, liveModifiers) &&
        xulKeyMatchesEntry(xulKey, comparisonEntry)
      ) {
        onClose();
        return;
      }
    }
    setSaving(true);
    setSaveError(null);
    try {
      const combo: XulCombo = {
        modifiers: modifiersToXulString(modifiers, isMac()),
        ...lookupForXulKey(xulKey),
      };
      const result = await keySync.changeKey(entry.id, combo);
      if (result.ok) {
        if (editorSessionActiveRef.current) {
          onClose();
        }
        return;
      }
      if (!editorSessionActiveRef.current) {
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
      if (editorSessionActiveRef.current) {
        setSaveError(
          t("keyboardShortcut.firefoxKeySaveFailed", {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    } finally {
      if (editorSessionActiveRef.current) {
        setSaving(false);
      }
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
        {entry.systemAssigned && (
          <span className="badge badge-ghost badge-outline badge-sm">
            {t("keyboardShortcut.firefoxKeySystemAssigned")}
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

        {invalidCombo && (
          <div role="alert" className="floorp-notice floorp-notice-error">
            <span>{t("keyboardShortcut.invalidKeyDescription")}</span>
          </div>
        )}

        {keyConflict && (
          <div className="floorp-notice floorp-notice-warning">
            <span className="text-sm">
              {t("keyboardShortcut.firefoxKeySiblingConflict", {
                label: keyConflict.label,
                shortcut: keyConflict.shortcutText,
              })}
            </span>
          </div>
        )}

        {layoutComparisonUnavailable && (
          <div className="floorp-notice">
            <span className="text-sm">
              {t("keyboardShortcut.keyConflictLayoutUnavailableEditor")}
            </span>
          </div>
        )}

        {floorpConflict && (
          <div className="floorp-notice floorp-notice-warning">
            <span className="text-sm">
              {t(
                floorpConflictUncertain
                  ? (config.enabled
                    ? "keyboardShortcut.firefoxKeyFloorpRuntimeConflictLayoutUnavailable"
                    : "keyboardShortcut.firefoxKeyFloorpRuntimeConflictInactiveLayoutUnavailable")
                  : (config.enabled
                    ? "keyboardShortcut.firefoxKeyFloorpRuntimeConflict"
                    : "keyboardShortcut.firefoxKeyFloorpRuntimeConflictInactive"),
                {
                  label: floorpActionLabel(floorpConflict.actionId),
                  shortcut: floorpConflict.shortcutText,
                },
              )}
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
          disabled={!xulKey || invalidCombo || entry.systemAssigned}
        >
          {t("keyboardShortcut.save")}
        </Button>
      </div>
    </Modal>
  );
};
