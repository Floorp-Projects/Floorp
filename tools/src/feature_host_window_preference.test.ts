// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertThrows } from "@std/assert";
import { observeWindowPreference } from "../../browser-features/chrome/utils/window-preference.ts";

function fixture() {
  const owner = Object.assign(new EventTarget(), {
    document: {},
    closed: false,
  });
  const listeners = new Set<() => void>();
  let removals = 0;
  const unload = () => owner.dispatchEvent(new Event("unload"));
  const prefs = {
    addObserver(key: string, run: () => void) {
      assertEquals(key, "test");
      listeners.add(run);
    },
    removeObserver(key: string, run: () => void) {
      assertEquals(key, "test");
      removals++;
      run(); // A final synchronous delivery cannot reenter a retired view.
      listeners.delete(run);
    },
  };
  return { owner, prefs, listeners, unload, removals: () => removals };
}

Deno.test("UV-06 closing one document removes just its preference observer and retires queued notifications", () => {
  const { owner, prefs, listeners, unload, removals } = fixture();
  const other = fixture();
  const counts = [0, 0];
  const stop = observeWindowPreference(owner, prefs, "test", () => counts[0]++);
  const stopPeer = observeWindowPreference(
    other.owner,
    prefs,
    "test",
    () => counts[1]++,
  );
  const pending = [...listeners];
  for (const notify of pending) notify();
  assertEquals(counts, [1, 1]);
  unload();
  stop();
  assertEquals(listeners.size, 1);
  assertEquals(removals(), 1);
  for (const notify of pending) notify();
  assertEquals(counts, [1, 2]);
  stopPeer();
  other.unload();
  assertEquals(listeners.size, 0);
  assertEquals(removals(), 2);
});

Deno.test("UV-04 replacement and early unload cannot keep a new observer alive", () => {
  for (const change of ["closed", "during", "replace", "after", "failed"]) {
    const { owner, prefs, listeners, unload } = fixture();
    let calls = 0;
    if (change === "closed") owner.closed = true;
    const add = prefs.addObserver;
    prefs.addObserver = (key, run) => {
      if (change === "during") unload();
      add(key, run);
      if (change === "failed") throw new Error("observer registration failed");
    };
    const start = () =>
      observeWindowPreference(owner, prefs, "test", () => calls++);
    if (change === "failed") {
      assertThrows(start, Error, "observer registration failed");
    } else start();
    if (change === "replace") owner.document = {};
    if (change === "after") owner.closed = true;
    for (const notify of listeners) notify();
    assertEquals(calls, 0, change);
    assertEquals(listeners.size, 0, change);
    unload();
  }
});

Deno.test("UV-11 a broken unload target does not strand a preference observer", () => {
  const { owner, prefs, listeners } = fixture();
  const stop = observeWindowPreference(owner, prefs, "test", () => {
    throw new Error("unexpected notification");
  });
  owner.removeEventListener = () => {
    throw new Error("retired target");
  };
  assertThrows(stop, Error, "retired target");
  assertEquals(listeners.size, 0);
});

Deno.test("UV-11 removal failure cannot reauthorize a preference callback", () => {
  const { owner, prefs, listeners } = fixture();
  let calls = 0;
  prefs.removeObserver = () => {
    throw new Error("removal failed");
  };
  const stop = observeWindowPreference(owner, prefs, "test", () => calls++);
  assertThrows(stop, Error, "removal failed");
  for (const notify of listeners) notify();
  assertEquals(calls, 0);
});
