// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { createRoot } from "solid-js";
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

function testOwnerDisposalReleasesPrefObserver(): void {
  // Materialize the lazy browser global before replacing it.
  void Services;

  const prefObservers = new Set<() => void>();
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
  ];

  try {
    const dispose = createRoot((disposeRoot) => {
      new DownloadBarManager();
      return disposeRoot;
    });
    assertEquals(prefObservers.size, 1, "manager registers one pref observer");

    dispose();
    assertEquals(
      prefObservers.size,
      0,
      "disposing the owning reactive root removes the pref observer",
    );
  } finally {
    for (const restore of restorers.reverse()) restore();
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("downloadbarManagerLifecycle.test.ts", [
    {
      name: "owner disposal releases the download-bar pref observer",
      fn: testOwnerDisposalReleasesPrefObserver,
    },
  ]);
}
