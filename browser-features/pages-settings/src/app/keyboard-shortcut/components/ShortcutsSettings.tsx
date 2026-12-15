import styles from "@/components/common/settings-sections.module.css";
import shortcutStyles from "./keyboard-shortcut.module.css";
/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL-2.0/. */

import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { FirefoxKeyEntry } from "../../../../../modules/common/NRKeySyncTypes.ts";
import type { ShortcutConfig } from "../../../types/pref.ts";
import type { ShortcutsSettingsProps } from "../types.ts";
import { Button } from "../../../../../../libs/ui/button.tsx";
import { Input } from "../../../../../../libs/ui/input.tsx";
import { useAvailableActions } from "../../gesture/useAvailableActions.ts";
import { getKeyboardShortcutActionOptions } from "../actionCatalog.ts";
import { formatShortcutKey } from "../dataManager.ts";
import {
  buildUnifiedShortcutRows,
  filterUnifiedShortcutRows,
  getFloorpCanonicalCode,
  groupUnifiedShortcutRows,
  isLayoutDependentConflictCandidate,
  keyBodiesAreLayoutDependent,
  normalizeShortcutSearchText,
  resolveEditedShortcutIndex,
  type ShortcutCategoryId,
  type UnifiedShortcutRow,
} from "../shortcutDisplay.ts";
import { useFirefoxKeys } from "../firefoxKeysManager.ts";
import { FirefoxKeyEditor } from "./FirefoxKeyEditor.tsx";
import { ShortcutEditor } from "./ShortcutEditor.tsx";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/common/card.tsx";
import { ArrowDown, Keyboard, LockKeyhole, Search } from "lucide-react";
import { InfoTip } from "@/components/common/infotip.tsx";
import { keySync } from "../../../lib/rpc/keysync.ts";
import { formatModifierSymbol, isMac } from "../platform.ts";

const resetFirefoxKey = async (id: string): Promise<void> => {
  try {
    const result = await keySync.resetKey(id);
    if (!result.ok) {
      console.error(
        "[KeyboardShortcut] Failed to reset Firefox key",
        id,
        result.error,
      );
    }
  } catch (error) {
    console.error("[KeyboardShortcut] Failed to reset Firefox key", id, error);
  }
};

export const ShortcutsSettings = ({
  config,
  addShortcut,
  updateShortcut,
  deleteShortcut,
}: ShortcutsSettingsProps) => {
  const { t } = useTranslation();
  const availableActions = useAvailableActions();
  const { keys: firefoxKeys, writeEnabled, loading: firefoxKeysLoading } =
    useFirefoxKeys();
  const actions = getKeyboardShortcutActionOptions(
    (key, fallback) => t(key, fallback),
    availableActions,
  );
  const { rows, hiddenActionCount } = buildUnifiedShortcutRows(
    actions,
    config.shortcuts ?? {},
    firefoxKeys,
  );
  const categories = useMemo(
    () => groupUnifiedShortcutRows(rows),
    [rows],
  );
  const [searchQuery, setSearchQuery] = useState("");
  const visibleCategories = useMemo(
    () => filterUnifiedShortcutRows(categories, searchQuery, t),
    [categories, searchQuery, t],
  );
  const hasSearchQuery = normalizeShortcutSearchText(searchQuery).length > 0;
  const [editingAction, setEditingAction] = useState<string | null>(null);
  const [isEditorOpen, setIsEditorOpen] = useState(false);
  const [editingShortcut, setEditingShortcut] = useState<ShortcutConfig | null>(
    null,
  );
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editingEntry, setEditingEntry] = useState<FirefoxKeyEntry | null>(
    null,
  );

  const [pendingDeletionCount, setPendingDeletionCount] = useState(0);
  const pendingDeletionCountRef = useRef(0);
  const mountedRef = useRef(true);
  const editorSessionRef = useRef(0);
  const [editorSessionId, setEditorSessionId] = useState(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleDeleteShortcut = async (
    action: string,
    index: number,
  ): Promise<void> => {
    if (pendingDeletionCountRef.current > 0) return;
    pendingDeletionCountRef.current += 1;
    setPendingDeletionCount(pendingDeletionCountRef.current);
    try {
      await deleteShortcut(action, index);
    } finally {
      pendingDeletionCountRef.current = Math.max(
        0,
        pendingDeletionCountRef.current - 1,
      );
      if (mountedRef.current) {
        setPendingDeletionCount(pendingDeletionCountRef.current);
      }
    }
  };

  const floorpShortcuts = Object.values(config.shortcuts ?? {}).flat();
  const hasLayoutDependentComparison = floorpShortcuts.some((shortcut) =>
    firefoxKeys.some((entry) =>
      isLayoutDependentConflictCandidate(entry, shortcut, isMac())
    )
  );
  const findFloorpConflictForEntry = (entry: FirefoxKeyEntry) => {
    if (entry.canonicalCode === null) return null;
    return floorpShortcuts.find((shortcut) =>
      getFloorpCanonicalCode(shortcut) === entry.canonicalCode
    ) ?? null;
  };

  const openShortcutEditor = (
    shortcut: ShortcutConfig | null,
    actionId: string,
    index: number,
  ): void => {
    const nextSessionId = editorSessionRef.current + 1;
    editorSessionRef.current = nextSessionId;
    setEditorSessionId(nextSessionId);
    setEditingShortcut(shortcut);
    setEditingAction(actionId);
    setEditingIndex(index);
    setIsEditorOpen(true);
  };

  const closeShortcutEditor = (sessionId: number): void => {
    if (editorSessionRef.current !== sessionId) return;
    editorSessionRef.current += 1;
    setIsEditorOpen(false);
    setEditingShortcut(null);
    setEditingAction(null);
    setEditingIndex(null);
  };

  const handleSaveShortcut = async (shortcut: ShortcutConfig) => {
    if (!editingAction || editingIndex === null) return false;
    const saveSessionId = editorSessionRef.current;
    let saved = false;
    if (editingIndex < 0) {
      saved = await addShortcut(editingAction, shortcut);
    } else {
      if (!editingShortcut) return false;
      const currentIndex = resolveEditedShortcutIndex(
        config.shortcuts?.[editingAction] ?? [],
        editingShortcut,
      );
      if (currentIndex < 0) return false;
      saved = await updateShortcut(editingAction, currentIndex, shortcut);
    }
    if (!saved) return false;
    if (
      mountedRef.current && editorSessionRef.current === saveSessionId
    ) {
      setEditingShortcut(null);
      setEditingAction(null);
      setEditingIndex(null);
    }
    return true;
  };

  const renderShortcutText = (shortcut: ShortcutConfig) => (
    <div className="flex items-center space-x-2">
      {shortcut.modifiers.alt && <span>{formatModifierSymbol("alt")}</span>}
      {shortcut.modifiers.ctrl && <span>{formatModifierSymbol("ctrl")}</span>}
      {shortcut.modifiers.meta && <span>{formatModifierSymbol("meta")}</span>}
      {shortcut.modifiers.shift && <span>{formatModifierSymbol("shift")}</span>}
      <span>{formatShortcutKey(shortcut.key)}</span>
    </div>
  );

  const renderFloorpCell = (row: UnifiedShortcutRow) => {
    if (!row.shortcut) {
      return (
        <span className="text-base-content/50">
          {row.isAddRow
            ? t("keyboardShortcut.addAnotherShortcut")
            : t("keyboardShortcut.notSet")}
        </span>
      );
    }
    return (
      <div className="flex flex-wrap items-center gap-2">
        {renderShortcutText(row.shortcut)}
        {row.hasFirefoxConflict && (
          <span
            className="badge badge-warning badge-sm"
            title={t(
              row.firefoxConflictLayoutDependent
                ? "keyboardShortcut.keyConflictLayoutUnavailableHint"
                : "keyboardShortcut.firefoxKeyFloorpConflictHint",
            )}
          >
            {t(
              row.firefoxConflictLayoutDependent
                ? "keyboardShortcut.keyConflictLayoutUnavailable"
                : "keyboardShortcut.firefoxKeyFloorpConflict",
            )}
          </span>
        )}
      </div>
    );
  };

  const renderFirefoxCell = (row: UnifiedShortcutRow) => {
    const entry = row.firefoxKey;
    if (!entry) return null;
    const floorpConflict = findFloorpConflictForEntry(entry);
    const layoutDependent = floorpConflict !== null &&
      keyBodiesAreLayoutDependent(entry, floorpConflict);

    return (
      <div className="flex flex-wrap items-center gap-2">
        {entry.shortcutText
          ? <span className="font-mono">{entry.shortcutText}</span>
          : (
            <span className="text-base-content/50">
              {t("keyboardShortcut.notSet")}
            </span>
          )}
        {entry.customized && (
          <span className="badge badge-info badge-outline badge-sm">
            {t("keyboardShortcut.firefoxKeyCustomized")}
          </span>
        )}
        {entry.internal && (
          <span className={shortcutStyles.readOnlyStatus}>
            <LockKeyhole aria-hidden="true" />
            {t("keyboardShortcut.firefoxKeyInternal")}
          </span>
        )}
        {entry.systemAssigned && (
          <span className={shortcutStyles.readOnlyStatus}>
            <LockKeyhole aria-hidden="true" />
            {t("keyboardShortcut.firefoxKeySystemAssigned")}
          </span>
        )}
        {floorpConflict !== null && (
          <span
            className="badge badge-warning badge-sm"
            title={t(
              layoutDependent
                ? "keyboardShortcut.keyConflictLayoutUnavailableHint"
                : "keyboardShortcut.firefoxKeyFloorpConflictHint",
            )}
          >
            {t(
              layoutDependent
                ? "keyboardShortcut.keyConflictLayoutUnavailable"
                : "keyboardShortcut.firefoxKeyFloorpConflict",
            )}
          </span>
        )}
      </div>
    );
  };

  const renderRow = (row: UnifiedShortcutRow) => {
    const isFloorp = row.source === "floorp";
    const entry = row.firefoxKey;
    const canReset = entry?.customized && !entry.internal &&
      !entry.systemAssigned && entry.keysetKind === "main" && writeEnabled;

    return (
      <tr key={row.key}>
        <td>{row.name}</td>
        <td>
          <span className="badge badge-ghost badge-sm">
            {t(`keyboardShortcut.source.${row.source}`)}
          </span>
        </td>
        <td>{isFloorp ? renderFloorpCell(row) : renderFirefoxCell(row)}</td>
        <td>
          <div className={styles.actions}>
            {isFloorp && (
              <>
                <Button
                  type="button"
                  variant={row.shortcut ? "primary" : "secondary"}
                  disabled={pendingDeletionCount > 0}
                  onClick={() => {
                    if (pendingDeletionCountRef.current > 0) return;
                    if (row.actionId === null) return;
                    openShortcutEditor(
                      row.shortcut ?? null,
                      row.actionId,
                      row.shortcutIndex ?? -1,
                    );
                  }}
                >
                  {row.shortcut
                    ? t("keyboardShortcut.edit")
                    : t("keyboardShortcut.add")}
                </Button>
                {row.shortcut && (
                  <Button
                    type="button"
                    variant="danger"
                    disabled={pendingDeletionCount > 0}
                    onClick={() => {
                      if (
                        row.actionId !== null &&
                        row.shortcutIndex !== undefined
                      ) {
                        void handleDeleteShortcut(
                          row.actionId,
                          row.shortcutIndex,
                        );
                      }
                    }}
                  >
                    {t("keyboardShortcut.delete")}
                  </Button>
                )}
              </>
            )}
            {entry && !entry.internal && entry.keysetKind === "main" && (
              <Button
                type="button"
                variant="primary"
                disabled={!writeEnabled || entry.internal ||
                  entry.systemAssigned}
                onClick={() => setEditingEntry(entry)}
              >
                {t("keyboardShortcut.edit")}
              </Button>
            )}
            {entry && canReset && (
              <Button
                type="button"
                variant="danger"
                onClick={() => void resetFirefoxKey(entry.id)}
              >
                {t("keyboardShortcut.firefoxKeyReset")}
              </Button>
            )}
          </div>
        </td>
      </tr>
    );
  };

  const renderCategory = (category: {
    id: ShortcutCategoryId;
    actions: UnifiedShortcutRow[];
  }) => (
    <tbody
      key={category.id}
      id={`keyboard-shortcut-category-${category.id}`}
      tabIndex={-1}
    >
      <tr>
        <th className={shortcutStyles.categoryHeader} colSpan={4}>
          <span className={shortcutStyles.categoryHeaderInner}>
            <span
              className={shortcutStyles.categoryMarker}
              aria-hidden="true"
            />
            {t(`keyboardShortcut.categories.${category.id}`)}
            <span className={shortcutStyles.categoryCount}>
              {category.actions.length}
            </span>
          </span>
        </th>
      </tr>
      {category.actions.map(renderRow)}
    </tbody>
  );

  return (
    <Card className={styles.section}>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Keyboard className="size-5" />
          {t("keyboardShortcut.shortcuts")}
        </CardTitle>
        <CardDescription className={styles.description}>
          <span className="inline-flex items-center gap-2">
            {t("keyboardShortcut.shortcutsDescription")}
            <InfoTip
              description={t("keyboardShortcut.shortcutsTip")}
            />
          </span>
        </CardDescription>
      </CardHeader>
      <CardContent>
        <label className="mb-4 flex w-full items-center gap-2">
          <Search className="size-4 text-base-content/50" />
          <Input
            type="search"
            className="min-w-0 grow"
            aria-label={t("keyboardShortcut.searchLabel")}
            placeholder={t("keyboardShortcut.searchPlaceholder", {
              defaultValue: "Search shortcuts",
            })}
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.currentTarget.value)}
          />
        </label>
        {visibleCategories.length > 0 && (
          <nav
            aria-label={t("keyboardShortcut.categoryContents")}
            className="mb-4"
          >
            <ul className={shortcutStyles.categoryNav}>
              {visibleCategories.map((category) => (
                <li key={category.id}>
                  <button
                    type="button"
                    className={shortcutStyles.categoryJumpButton}
                    onClick={() => {
                      document
                        .getElementById(
                          `keyboard-shortcut-category-${category.id}`,
                        )
                        ?.scrollIntoView({
                          behavior: "smooth",
                          block: "start",
                        });
                    }}
                  >
                    <span
                      className={shortcutStyles.categoryMarker}
                      aria-hidden="true"
                    />
                    <span className={shortcutStyles.categoryName}>
                      {t(`keyboardShortcut.categories.${category.id}`)}
                    </span>
                    <span className={shortcutStyles.categoryCount}>
                      {category.actions.length}
                    </span>
                    <ArrowDown
                      className={shortcutStyles.categoryArrow}
                      aria-hidden="true"
                    />
                  </button>
                </li>
              ))}
            </ul>
          </nav>
        )}
        {!firefoxKeysLoading && !writeEnabled && (
          <div className="floorp-notice mb-4 text-base-content/70">
            <span className="text-sm">
              {t("keyboardShortcut.firefoxKeysReadOnly")}
            </span>
          </div>
        )}
        {!firefoxKeysLoading && hasLayoutDependentComparison && (
          <div className="floorp-notice mb-4 text-base-content/70">
            <span className="text-sm">
              {t("keyboardShortcut.keyConflictLayoutUnavailableNotice")}
            </span>
          </div>
        )}
        {!firefoxKeysLoading && hiddenActionCount > 0 && (
          <div className="floorp-notice mb-4 text-base-content/70">
            <span className="text-sm">
              {t("keyboardShortcut.hiddenByFirefox", {
                replacementCount: hiddenActionCount,
              })}
            </span>
          </div>
        )}
        <div className="overflow-x-auto">
          {visibleCategories.length === 0 && hasSearchQuery
            ? (
              <p className="mb-4 text-sm text-base-content/60">
                {t("keyboardShortcut.noSearchResults")}
              </p>
            )
            : (
              <table className={`floorp-table ${styles.table}`}>
                <thead>
                  <tr>
                    <th>{t("keyboardShortcut.action")}</th>
                    <th>{t("keyboardShortcut.source.title")}</th>
                    <th>{t("keyboardShortcut.shortcut")}</th>
                    <th>{t("keyboardShortcut.actions")}</th>
                  </tr>
                </thead>
                {visibleCategories.map(renderCategory)}
              </table>
            )}
        </div>

        {isEditorOpen && (
          <ShortcutEditor
            isOpen={isEditorOpen}
            onClose={() => closeShortcutEditor(editorSessionId)}
            onSave={handleSaveShortcut}
            initialShortcut={editingShortcut}
            existingShortcuts={Object.values(config.shortcuts).flat()}
            actionId={editingAction || ""}
          />
        )}
        {editingEntry && (
          <FirefoxKeyEditor
            entry={editingEntry}
            onClose={() => setEditingEntry(null)}
          />
        )}
      </CardContent>
    </Card>
  );
};
