// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { createRoot } from "solid-js";
import { KeyboardShortcutService } from "../service.ts";
import { KEYBOARD_SHORTCUT_ENABLED_PREF } from "../config.ts";
import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";

type FakeWindow = Window & {
  listenerCount(type: string): number;
  markClosed(): void;
};

function createFakeWindow(): FakeWindow {
  const target = new EventTarget();
  const records = new Set<{
    type: string;
    listener: EventListenerOrEventListenerObject;
  }>();
  const originalAdd = target.addEventListener.bind(target);
  const originalRemove = target.removeEventListener.bind(target);

  target.addEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) => {
    if (listener) records.add({ type, listener });
    originalAdd(type, listener, options);
  };
  target.removeEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ) => {
    if (listener) {
      for (const record of records) {
        if (record.type === type && record.listener === listener) {
          records.delete(record);
          break;
        }
      }
    }
    originalRemove(type, listener, options);
  };

  return Object.assign(target, {
    closed: false,
    listenerCount(type: string) {
      return [...records].filter((record) => record.type === type).length;
    },
    markClosed() {
      this.closed = true;
    },
  }) as FakeWindow;
}

function marker(win: Window): boolean | undefined {
  return (win as Window & {
    __keyboardShortcutControllerAttached?: boolean;
  }).__keyboardShortcutControllerAttached;
}

async function withEnabledPref<T>(run: () => Promise<T> | T): Promise<T> {
  const original = Services.prefs.getBoolPref(
    KEYBOARD_SHORTCUT_ENABLED_PREF,
    true,
  );
  Services.prefs.setBoolPref(KEYBOARD_SHORTCUT_ENABLED_PREF, true);
  try {
    return await run();
  } finally {
    Services.prefs.setBoolPref(KEYBOARD_SHORTCUT_ENABLED_PREF, original);
  }
}

async function testServiceDoesNotAttachToOtherWindows(): Promise<void> {
  await withEnabledPref(() => {
    const ownWindow = createFakeWindow();
    const otherWindow = createFakeWindow();
    let disposeRoot = () => {};
    const service = createRoot((dispose) => {
      disposeRoot = dispose;
      return new KeyboardShortcutService(null, ownWindow);
    });
    try {
      assertEquals(marker(ownWindow), true, "own window has a controller");
      service.attachToWindow(otherWindow);
      assertEquals(
        marker(otherWindow),
        undefined,
        "other window must not be owned by this realm",
      );
      assertEquals(
        otherWindow.listenerCount("keydown"),
        0,
        "other window receives no keydown listener",
      );
    } finally {
      disposeRoot();
    }
  });
}

async function testRootDisposalReleasesOwnWindowController(): Promise<void> {
  await withEnabledPref(() => {
    const ownWindow = createFakeWindow();
    let disposeRoot = () => {};
    createRoot((dispose) => {
      disposeRoot = dispose;
      return new KeyboardShortcutService(null, ownWindow);
    });

    assertEquals(ownWindow.listenerCount("keydown"), 1, "keydown attached");
    assertEquals(ownWindow.listenerCount("unload"), 1, "unload attached");
    disposeRoot();
    assertEquals(marker(ownWindow), undefined, "root disposal clears marker");
    assertEquals(ownWindow.listenerCount("keydown"), 0, "keydown removed");
    assertEquals(ownWindow.listenerCount("unload"), 0, "unload removed");
  });
}

async function testWindowUnloadReleasesOwnWindowController(): Promise<void> {
  await withEnabledPref(() => {
    const ownWindow = createFakeWindow();
    let disposeRoot = () => {};
    createRoot((dispose) => {
      disposeRoot = dispose;
      return new KeyboardShortcutService(null, ownWindow);
    });
    try {
      ownWindow.dispatchEvent(new Event("unload"));
      ownWindow.markClosed();
      assertEquals(marker(ownWindow), undefined, "window unload clears marker");
      assertEquals(ownWindow.listenerCount("keydown"), 0, "keydown removed");
      assert(
        ownWindow.listenerCount("unload") <= 1,
        "unload listener is once-only",
      );
    } finally {
      disposeRoot();
    }
  });
}

export async function runAllTests(): Promise<void> {
  await runTests("keyboardShortcutServiceLifecycle.test.ts", [
    {
      name: "service does not attach controllers to other windows",
      fn: testServiceDoesNotAttachToOtherWindows,
    },
    {
      name: "root disposal releases the own-window controller",
      fn: testRootDisposalReleasesOwnWindowController,
    },
    {
      name: "window unload releases the own-window controller",
      fn: testWindowUnloadReleasesOwnWindowController,
    },
  ]);
}
