// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { DownloadBarManager } from "../downloadbar-manager.tsx";
import { assertEquals, runTests } from "../../../test/utils/test_harness.ts";

function replaceGlobal(key: PropertyKey, value: unknown): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, value });
  return () => {
    if (descriptor) {
      Object.defineProperty(globalThis, key, descriptor);
    } else {
      Reflect.deleteProperty(globalThis, key);
    }
  };
}

function testUnloadReleasesPrefObserver(): void {
  // Materialize the lazy browser global before replacing it.
  void Services;

  const prefObservers = new Set<() => void>();
  const unloadListeners = new Set<(event: Event) => void>();
  const originalAddEventListener = globalThis.addEventListener;
  const restorers = [
    replaceGlobal("Services", {
      prefs: {
        getBoolPref: () => false,
        addObserver: (_name: string, observer: () => void) => {
          prefObservers.add(observer);
        },
        removeObserver: (_name: string, observer: () => void) => {
          prefObservers.delete(observer);
        },
      },
    }),
    replaceGlobal("gFloorp", {}),
    replaceGlobal(
      "addEventListener",
      (
        type: string,
        listener: (event: Event) => void,
        options?: AddEventListenerOptions,
      ) => {
        if (type === "unload") {
          unloadListeners.add(listener);
        } else {
          originalAddEventListener.call(globalThis, type, listener, options);
        }
      },
    ),
  ];

  try {
    new DownloadBarManager();
    assertEquals(prefObservers.size, 1, "manager registers one pref observer");
    assertEquals(unloadListeners.size, 1, "manager registers unload cleanup");

    for (const listener of unloadListeners) {
      listener(new Event("unload"));
    }
    assertEquals(prefObservers.size, 0, "unload removes the pref observer");
  } finally {
    for (const restore of restorers.reverse()) restore();
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("downloadbarManagerLifecycle.test.ts", [
    {
      name: "window unload releases the download-bar pref observer",
      fn: testUnloadReleasesPrefObserver,
    },
  ]);
}
