// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import i18next, { type i18n } from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../../../chrome/test/utils/test_harness.ts";
import { StandardUIProvider } from "../../../../../libs/ui/standard-provider.tsx";
import { ShortcutsSettings } from "../../../src/app/keyboard-shortcut/components/ShortcutsSettings.tsx";
import type {
  KeyboardShortcutConfig,
  ShortcutConfig,
} from "../../../src/types/pref.ts";
import type { XulCombo } from "../../../../modules/common/NRKeySyncCombo.ts";
import { keySync } from "../../../src/lib/rpc/keysync.ts";

let testI18n: i18n | null = null;

async function getTestI18n(): Promise<i18n> {
  if (testI18n) return testI18n;
  testI18n = i18next.createInstance();
  await testI18n.use(initReactI18next).init({
    lng: "en",
    fallbackLng: false,
    interpolation: { escapeValue: false },
    resources: {
      en: {
        translation: {
          mouseGesture: {
            actions: {
              "gecko-back": "Back",
            },
          },
          keyboardShortcut: {
            edit: "Edit",
            add: "Add",
            delete: "Delete",
            cancel: "Cancel",
            save: "Save",
            editShortcut: "Edit Shortcut",
            preview: "Preview",
            pressKey: "Press any key...",
            recording: "Recording...",
            key: "Key",
            shortcuts: "Shortcuts",
            shortcutsDescription: "Configure shortcuts",
            shortcutsTip: "Shortcut tip",
            searchLabel: "Search shortcuts",
            searchPlaceholder: "Search shortcuts",
            categoryContents: "Categories",
            noSearchResults: "No results",
            notSet: "Not set",
            addAnotherShortcut: "Add another shortcut",
            keyConflict: "This shortcut is already in use",
            modal: {
              description: "Enter a key",
            },
            categories: {
              navigation: "Navigation",
              tabsWindows: "Tabs",
              pageContent: "Page",
              historyBookmarks: "History",
              tools: "Tools",
              floorp: "Floorp",
              firefoxOther: "Firefox",
            },
            source: {
              title: "Source",
              floorp: "Floorp",
              firefox: "Firefox",
            },
          },
          ui: {
            saveError: "Save failed",
          },
        },
      },
    },
  });
  return testI18n;
}

function createConfig(): KeyboardShortcutConfig {
  return {
    schemaVersion: 3,
    enabled: true,
    shortcuts: {
      "gecko-back": [{
        key: "KeyB",
        modifiers: { alt: false, ctrl: true, meta: false, shift: false },
        action: "gecko-back",
      }],
    },
  };
}

interface RenderedSettings {
  root: Root;
  host: HTMLDivElement;
  cleanup(): void;
}

function patchKeySync(): () => void {
  const original = {
    getKeys: keySync.getKeys,
    isWriteEnabled: keySync.isWriteEnabled,
    changeKey: keySync.changeKey,
    resetKey: keySync.resetKey,
    openAboutKeyboard: keySync.openAboutKeyboard,
    subscribe: keySync.subscribe,
  };
  keySync.getKeys = () => Promise.resolve([]);
  keySync.isWriteEnabled = () => Promise.resolve(false);
  keySync.changeKey = (_id: string, _combo: XulCombo) =>
    Promise.resolve({ ok: false, error: "unavailable" });
  keySync.resetKey = () => Promise.resolve({ ok: false, error: "unavailable" });
  keySync.openAboutKeyboard = () => Promise.resolve();
  keySync.subscribe = () => () => undefined;
  return () => {
    keySync.getKeys = original.getKeys;
    keySync.isWriteEnabled = original.isWriteEnabled;
    keySync.changeKey = original.changeKey;
    keySync.resetKey = original.resetKey;
    keySync.openAboutKeyboard = original.openAboutKeyboard;
    keySync.subscribe = original.subscribe;
  };
}

async function renderSettings(
  updateShortcut: (
    action: string,
    index: number,
    shortcut: ShortcutConfig,
  ) => Promise<boolean>,
): Promise<RenderedSettings> {
  const i18nInstance = await getTestI18n();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(() => {
    root.render(
      <StandardUIProvider>
        <I18nextProvider i18n={i18nInstance}>
          <ShortcutsSettings
            config={createConfig()}
            addShortcut={() => Promise.resolve(false)}
            updateShortcut={updateShortcut}
            deleteShortcut={() => Promise.resolve(false)}
          />
        </I18nextProvider>
      </StandardUIProvider>,
    );
  });
  return {
    root,
    host,
    cleanup() {
      act(() => root.unmount());
      host.remove();
    },
  };
}

async function nextPaint(): Promise<void> {
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  );
}

function queryModal(): Element | null {
  return document.querySelector(".floorp-standard-ui");
}

function queryModalScope(): ParentNode {
  return queryModal() ?? document;
}

function findButton(scope: ParentNode, text: string): HTMLButtonElement {
  const button = [...scope.querySelectorAll("button")].find((el) =>
    el.textContent?.trim() === text
  );
  assert(button instanceof HTMLButtonElement, `${text} button not found`);
  return button;
}

function findBackRow(): HTMLTableRowElement {
  const row = [...document.querySelectorAll("tr")].find((candidate) =>
    candidate.cells[0]?.textContent?.trim() === "Back"
  );
  assert(row instanceof HTMLTableRowElement, "Back row not found");
  return row;
}

async function openBackEditor(): Promise<void> {
  const edit = findButton(findBackRow(), "Edit");
  await act(async () => {
    edit.click();
    await nextPaint();
  });
  assert(queryModal(), "the shortcut editor should open");
}

async function testStaleSaveDoesNotCloseReopenedEditor(): Promise<void> {
  const restoreKeySync = patchKeySync();
  const updateResolvers: Array<(saved: boolean) => void> = [];
  const updateShortcut = () =>
    new Promise<boolean>((resolve) => {
      updateResolvers.push(resolve);
    });
  const rendered = await renderSettings(updateShortcut);
  try {
    await nextPaint();
    await openBackEditor();

    const save = findButton(queryModalScope(), "Save");
    await act(async () => {
      save.click();
      await nextPaint();
    });
    assertEquals(
      updateResolvers.length,
      1,
      "the first save should be pending",
    );

    const cancel = findButton(queryModalScope(), "Cancel");
    await act(async () => {
      cancel.click();
      await nextPaint();
    });
    assertEquals(queryModal(), null, "cancel closes the first editor");

    await openBackEditor();
    updateResolvers[0]?.(true);
    await act(async () => {
      await nextPaint();
    });

    assert(
      queryModal(),
      "the stale save completion must not close the reopened editor",
    );
  } finally {
    rendered.cleanup();
    restoreKeySync();
    document.querySelector(".floorp-standard-ui")?.remove();
  }
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "stale save does not close a reopened editor",
      fn: testStaleSaveDoesNotCloseReopenedEditor,
    },
  ];
  await runTests("shortcutsSettings.test.tsx", tests);
}
