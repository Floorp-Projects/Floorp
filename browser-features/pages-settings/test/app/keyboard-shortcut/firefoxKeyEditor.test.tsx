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
            firefoxKeySystemAssigned: "Managed by the OS",
            firefoxKeySaveFailed: "Save failed: {{error}}",
            invalidKeyDescription: "Please select a valid key.",
            firefoxKeyConflict:
              'Conflicts with "{{label}}" ({{shortcut}}). Floorp takes priority.',
            firefoxKeySiblingConflict:
              'Conflicts with Firefox sibling "{{label}}" ({{shortcut}}).',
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

function createEntry(
  overrides: Partial<FirefoxKeyEntry> = {},
): FirefoxKeyEntry {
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
    systemAssigned: false,
    label: "Test key",
    shortcutText: "Ctrl+T",
    canonicalCode: "ctrl+KeyT",
    ...overrides,
  };
}

interface RenderedEditor {
  root: Root;
  host: HTMLDivElement;
  cleanup(): void;
}

async function renderEditor(
  onClose: () => void,
  entryOverrides: Partial<FirefoxKeyEntry> = {},
): Promise<RenderedEditor> {
  const i18nInstance = await getTestI18n();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(() => {
    root.render(
      <StandardUIProvider>
        <I18nextProvider i18n={i18nInstance}>
          <FirefoxKeyEditor
            entry={createEntry(entryOverrides)}
            onClose={onClose}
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

function findCancelButton(scope: ParentNode): HTMLButtonElement {
  const button = [...scope.querySelectorAll("button")].find((el) =>
    el.textContent?.trim() === "Cancel"
  );
  assert(button instanceof HTMLButtonElement, "cancel button not found");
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

function dispatchCharacterKeydown(key: string, code = "Minus"): void {
  const event = new KeyboardEvent("keydown", {
    key,
    code,
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(event, "repeat", { value: false });
  globalThis.dispatchEvent(event);
}

function patchKeySync(
  calls: Array<{ id: string; combo: XulCombo }>,
  keys: FirefoxKeyEntry[] = [],
  changeKeyResult?: () => Promise<KeySyncChangeResult>,
): () => void {
  const original = {
    getKeys: keySync.getKeys,
    isWriteEnabled: keySync.isWriteEnabled,
    changeKey: keySync.changeKey,
    subscribe: keySync.subscribe,
  };
  keySync.getKeys = () => Promise.resolve(keys);
  keySync.isWriteEnabled = () => Promise.resolve(true);
  keySync.changeKey = (
    id: string,
    combo: XulCombo,
  ): Promise<KeySyncChangeResult> => {
    calls.push({ id, combo });
    return changeKeyResult ? changeKeyResult() : Promise.resolve({ ok: true });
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

async function recordCharacter(
  input: HTMLInputElement,
  key: string,
): Promise<void> {
  await act(async () => {
    input.focus();
    input.dispatchEvent(new FocusEvent("focus"));
    await nextPaint();
  });
  await act(async () => {
    dispatchCharacterKeydown(key);
    await nextPaint();
  });
}

async function testUnmappedFirefoxSiblingConflictIsDetected(): Promise<void> {
  const calls: Array<{ id: string; combo: XulCombo }> = [];
  const sibling = createEntry({
    id: "key_sibling",
    key: "ß",
    canonicalCode: null,
    label: "Sibling key",
    shortcutText: "Ctrl+ß",
  });
  const restoreKeySync = patchKeySync(calls, [createEntry(), sibling]);
  const rendered = await renderEditor(() => undefined);
  try {
    const scope = queryModalScope();
    await nextPaint();
    await recordCharacter(findKeyInput(scope), "ẞ");

    assert(
      scope.textContent?.includes(
        'Conflicts with Firefox sibling "Sibling key"',
      ),
      "printable case variants should conflict in normalized XUL space",
    );
  } finally {
    rendered.cleanup();
    restoreKeySync();
  }
}

async function testBarePrintableKeyCannotBeSaved(): Promise<void> {
  const calls: Array<{ id: string; combo: XulCombo }> = [];
  const restoreKeySync = patchKeySync(calls);
  const rendered = await renderEditor(() => undefined, {
    modifiers: "",
    key: "",
    keycode: "",
  });
  try {
    const scope = queryModalScope();
    await recordCharacter(findKeyInput(scope), "a");

    assert(
      scope.textContent?.includes("Please select a valid key."),
      "a bare printable key should show the invalid-key guidance",
    );
    const save = findSaveButton(scope);
    assertEquals(
      save.disabled,
      true,
      "a bare printable key cannot be saved",
    );
    await act(async () => {
      save.click();
      await nextPaint();
    });
    assertEquals(calls.length, 0, "an invalid combo must not reach changeKey");
  } finally {
    rendered.cleanup();
    restoreKeySync();
  }
}

async function testSystemAssignedKeyCannotBeSaved(): Promise<void> {
  const calls: Array<{ id: string; combo: XulCombo }> = [];
  const restoreKeySync = patchKeySync(calls);
  const rendered = await renderEditor(() => undefined, {
    systemAssigned: true,
  });
  try {
    const scope = queryModalScope();
    assert(
      scope.textContent?.includes("Managed by the OS"),
      "a system-assigned key should show its read-only status",
    );
    const save = findSaveButton(scope);
    assertEquals(
      save.disabled,
      true,
      "a system-assigned key cannot be saved",
    );
    await act(async () => {
      save.click();
      await nextPaint();
    });
    assertEquals(
      calls.length,
      0,
      "a system-assigned key must not reach changeKey",
    );
  } finally {
    rendered.cleanup();
    restoreKeySync();
  }
}

async function testUnchangedSaveDoesNotCustomizeKey(): Promise<void> {
  const calls: Array<{ id: string; combo: XulCombo }> = [];
  const restoreKeySync = patchKeySync(calls, [createEntry()]);
  let closeCount = 0;
  const rendered = await renderEditor(() => {
    closeCount += 1;
  });
  try {
    await act(async () => {
      await nextPaint();
    });
    const save = findSaveButton(queryModalScope());
    await act(async () => {
      save.click();
      await nextPaint();
    });
    assertEquals(calls.length, 0, "an unchanged save must not reach changeKey");
    assertEquals(closeCount, 1, "an unchanged save closes the editor");
  } finally {
    rendered.cleanup();
    restoreKeySync();
  }
}

async function testLiveBindingChangeDoesNotSuppressSave(): Promise<void> {
  const calls: Array<{ id: string; combo: XulCombo }> = [];
  const restoreKeySync = patchKeySync(calls, [
    createEntry({ key: "U", shortcutText: "Ctrl+U" }),
  ]);
  let closeCount = 0;
  const rendered = await renderEditor(() => {
    closeCount += 1;
  });
  try {
    await act(async () => {
      await nextPaint();
    });
    const save = findSaveButton(queryModalScope());
    await act(async () => {
      save.click();
      await nextPaint();
    });
    assertEquals(
      calls.length,
      1,
      "a live binding change must not be hidden by the stale editor entry",
    );
    assertEquals(
      calls[0]?.combo.key,
      "T",
      "saving writes the draft shown in the editor",
    );
    assertEquals(closeCount, 1, "a successful save closes the editor");
  } finally {
    rendered.cleanup();
    restoreKeySync();
  }
}

async function testDismissedEditorDoesNotCloseAgainAfterSave(): Promise<void> {
  const calls: Array<{ id: string; combo: XulCombo }> = [];
  const saveResolvers: Array<(result: KeySyncChangeResult) => void> = [];
  const restoreKeySync = patchKeySync(
    calls,
    [],
    () =>
      new Promise<KeySyncChangeResult>((resolve) => {
        saveResolvers.push(resolve);
      }),
  );
  let closeCount = 0;
  const rendered = await renderEditor(() => {
    closeCount += 1;
  });
  try {
    const scope = queryModalScope();
    await recordCharacter(findKeyInput(scope), "x");
    const save = findSaveButton(scope);
    await act(async () => {
      save.click();
      await nextPaint();
    });
    assertEquals(calls.length, 1, "the save request should start");

    const cancel = findCancelButton(scope);
    await act(async () => {
      cancel.click();
      await nextPaint();
    });
    assertEquals(closeCount, 1, "cancel closes the editor once");
    act(() => {
      rendered.root.unmount();
    });

    saveResolvers[0]?.({ ok: true });
    await act(async () => {
      await nextPaint();
    });
    assertEquals(
      closeCount,
      1,
      "the late save completion must not close a newer editor session",
    );
  } finally {
    rendered.host.remove();
    restoreKeySync();
  }
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "layout character is saved instead of the physical code",
      fn: testLayoutCharacterIsSavedInsteadOfPhysicalCode,
    },
    {
      name: "unmapped Firefox sibling case-variant conflict is detected",
      fn: testUnmappedFirefoxSiblingConflictIsDetected,
    },
    {
      name: "bare printable key cannot be saved",
      fn: testBarePrintableKeyCannotBeSaved,
    },
    {
      name: "system-assigned key cannot be saved",
      fn: testSystemAssignedKeyCannotBeSaved,
    },
    {
      name: "unchanged save does not customize the key",
      fn: testUnchangedSaveDoesNotCustomizeKey,
    },
    {
      name: "live binding change does not suppress save",
      fn: testLiveBindingChangeDoesNotSuppressSave,
    },
    {
      name: "dismissed editor does not close again after save",
      fn: testDismissedEditorDoesNotCloseAgainAfterSave,
    },
  ];
  await runTests("firefoxKeyEditor.test.tsx", tests);
}
