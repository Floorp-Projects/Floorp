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
import type {
  FirefoxKeyEntry,
  KeySyncChangeResult,
} from "../../../../modules/common/NRKeySyncTypes.ts";
import type { XulCombo } from "../../../../modules/common/NRKeySyncCombo.ts";
import { FirefoxKeyEditor } from "../../../src/app/keyboard-shortcut/components/FirefoxKeyEditor.tsx";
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
          keyboardShortcut: {
            firefoxKeyEditTitle: "Edit Firefox shortcut",
            firefoxKeyCustomized: "Customized",
            firefoxKeySaveFailed: "Save failed: {{error}}",
            firefoxKeyConflict:
              'Conflicts with "{{label}}" ({{shortcut}}). Floorp takes priority.',
            cancel: "Cancel",
            save: "Save",
            preview: "Preview",
            pressKey: "Press any key...",
            recording: "Recording...",
            key: "Key",
          },
        },
      },
    },
  });
  return testI18n;
}

function createEntry(): FirefoxKeyEntry {
  return {
    id: "key_test",
    keysetKind: "main",
    modifiers: "accel",
    key: "T",
    keycode: "",
    command: "",
    internal: false,
    reserved: false,
    customized: false,
    label: "Test key",
    shortcutText: "Ctrl+T",
    canonicalCode: "ctrl+KeyT",
  };
}

interface RenderedEditor {
  root: Root;
  host: HTMLDivElement;
  cleanup(): void;
}

async function renderEditor(onClose: () => void): Promise<RenderedEditor> {
  const i18nInstance = await getTestI18n();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(() => {
    root.render(
      <StandardUIProvider>
        <I18nextProvider i18n={i18nInstance}>
          <FirefoxKeyEditor entry={createEntry()} onClose={onClose} />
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

function queryModalScope(): ParentNode {
  return document.querySelector(".floorp-standard-ui") ?? document;
}

function findKeyInput(scope: ParentNode): HTMLInputElement {
  const input = [...scope.querySelectorAll("input")].find((el) =>
    el.getAttribute("aria-label") === "Key"
  );
  assert(input instanceof HTMLInputElement, "key input not found");
  return input;
}

function findSaveButton(scope: ParentNode): HTMLButtonElement {
  const button = [...scope.querySelectorAll("button")].find((el) =>
    el.textContent?.trim() === "Save"
  );
  assert(button instanceof HTMLButtonElement, "save button not found");
  return button;
}

async function nextPaint(): Promise<void> {
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  );
}

function dispatchLayoutKeydown(): void {
  const event = new KeyboardEvent("keydown", {
    key: "a",
    code: "KeyQ",
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(event, "keyCode", { value: 65 });
  Object.defineProperty(event, "repeat", { value: false });
  globalThis.dispatchEvent(event);
}

function patchKeySync(
  calls: Array<{ id: string; combo: XulCombo }>,
): () => void {
  const original = {
    getKeys: keySync.getKeys,
    isWriteEnabled: keySync.isWriteEnabled,
    changeKey: keySync.changeKey,
    subscribe: keySync.subscribe,
  };
  keySync.getKeys = () => Promise.resolve([]);
  keySync.isWriteEnabled = () => Promise.resolve(true);
  keySync.changeKey = (
    id: string,
    combo: XulCombo,
  ): Promise<KeySyncChangeResult> => {
    calls.push({ id, combo });
    return Promise.resolve({ ok: true });
  };
  keySync.subscribe = () => () => undefined;
  return () => {
    keySync.getKeys = original.getKeys;
    keySync.isWriteEnabled = original.isWriteEnabled;
    keySync.changeKey = original.changeKey;
    keySync.subscribe = original.subscribe;
  };
}

async function testLayoutCharacterIsSavedInsteadOfPhysicalCode(): Promise<
  void
> {
  const calls: Array<{ id: string; combo: XulCombo }> = [];
  const restoreKeySync = patchKeySync(calls);
  let closed = false;
  const rendered = await renderEditor(() => {
    closed = true;
  });
  try {
    const scope = queryModalScope();
    const input = findKeyInput(scope);

    await act(async () => {
      input.focus();
      input.dispatchEvent(new FocusEvent("focus"));
      await nextPaint();
    });
    await act(async () => {
      dispatchLayoutKeydown();
      await nextPaint();
    });

    assertEquals(
      input.value,
      "A",
      "the editor displays the layout character rather than the US physical key",
    );

    const save = findSaveButton(scope);
    await act(async () => {
      save.click();
      await nextPaint();
    });

    assertEquals(calls.length, 1, "changeKey should be called once");
    assertEquals(calls[0]?.id, "key_test", "the entry id is preserved");
    assertEquals(
      calls[0]?.combo.key,
      "A",
      "AZERTY A is saved as the layout character A",
    );
    assertEquals(
      calls[0]?.combo.keycode,
      undefined,
      "a character key does not write a keycode",
    );
    assertEquals(
      calls[0]?.combo.modifiers,
      "accel",
      "the existing modifiers are preserved",
    );
    assert(closed, "a successful save closes the editor");
  } finally {
    rendered.cleanup();
    restoreKeySync();
  }
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "layout character is saved instead of the physical code",
      fn: testLayoutCharacterIsSavedInsteadOfPhysicalCode,
    },
  ];
  await runTests("firefoxKeyEditor.test.tsx", tests);
}
