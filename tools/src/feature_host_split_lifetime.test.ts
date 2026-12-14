// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertThrows } from "@std/assert";
import { setImmediate } from "node:timers/promises";
import { createRoot } from "solid-js";

// Run the real session adapter and ordering helpers, with an isolated
// synthetic chrome window and no access to a profile.
const file = new URL(
  "../../browser-features/chrome/common/split-view/patches/session-restore.ts",
  import.meta.url,
);
const types = new URL("../data/types.ts", file);
const config = (windowOnly: boolean) =>
  "data:application/typescript," + encodeURIComponent(`
  import { DEFAULT_CONFIG, DEFAULT_PANE_SIZES } from "${types}";
  export const splitViewWindowOnly = ${windowOnly};
  export const defaults = { ...DEFAULT_CONFIG };
  export const splitViewConfig = () => defaults;
  export const splitViewPaneSizes = () => DEFAULT_PANE_SIZES;
`);
const adapter = await Deno.readTextFile(file);
const source = (settings: string) =>
  adapter
    .replace('"solid-js"', JSON.stringify(import.meta.resolve("solid-js")))
    .replace('"../data/config.js"', JSON.stringify(settings))
    .replace(
      /"(\.\.\/[^"]+)\.js"/g,
      (_, path) => JSON.stringify(new URL(path + ".ts", file)),
    );

const activate = "TabSplitViewActivate";
const deactivate = "TabSplitViewDeactivate";
const restoring = "SSWindowRestoring";
const busy = "SSWindowStateBusy";
const ready = "SSWindowStateReady";
const restoredTopic = "sessionstore-windows-restored";

async function fixture(fault?: string, windowOnly = false) {
  const settings = config(windowOnly) + "#" + crypto.randomUUID();
  const session = await import(
    "data:application/typescript," + encodeURIComponent(source(settings))
  );
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const observers = new Set<{ observe(): void }>();
  const writes: string[] = [];
  const layout = {
    raw: undefined as string | undefined,
    reads: 0,
    onRead: undefined as (() => void) | undefined,
  };
  const persistence: string[] = [];
  const groups: unknown[] = [];
  const logger = { debug() {}, warn() {}, error() {} };
  const fail = (step: string) => {
    if (fault === step) {
      fault = undefined;
      throw new Error("injected " + step);
    }
  };
  const events = {
    addEventListener(type: string, callback: (event: Event) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(callback);
      fail("add " + type);
    },
    removeEventListener(type: string, callback: (event: Event) => void) {
      fail("retain " + type);
      listeners.get(type)?.delete(callback);
      fail("remove " + type);
    },
  };
  const doc = {};
  const tabs = [0, 1].map((index) => ({
    index,
    ownerDocument: doc,
    isConnected: true,
    closing: false,
    linkedPanel: "panel-" + index,
    linkedBrowser: {},
    getAttribute: () => null,
    hasAttribute: () => false,
    setAttribute: (k: string) => writes.push("attr " + k),
    removeAttribute: (k: string) => writes.push("remove " + k),
  }));
  const browser = {
    tabs,
    tabContainer: events,
    addTabSplitView(group: typeof tabs) {
      groups.push(group);
    },
  };
  const before = new Map<string, PropertyDescriptor | undefined>();
  const mock = (key: string, value: unknown) => {
    if (!before.has(key)) {
      before.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    }
    Object.defineProperty(globalThis, key, { configurable: true, value });
  };
  mock("closed", false);
  mock("document", doc);
  mock("gBrowser", browser);
  mock("addEventListener", events.addEventListener);
  mock("removeEventListener", events.removeEventListener);
  mock("Services", {
    obs: {
      addObserver(observer: { observe(): void }, topic: string) {
        assertEquals(topic, restoredTopic);
        observers.add(observer);
        fail("add observer");
      },
      removeObserver(observer: { observe(): void }, topic: string) {
        assertEquals(topic, restoredTopic);
        observers.delete(observer);
        fail("remove observer");
      },
    },
    prefs: {
      getBoolPref: () => true,
      PREF_INVALID: 0,
      getPrefType: () => layout.raw === undefined ? 0 : 32,
      getStringPref(key: string, fallback?: string) {
        assertEquals(key, "floorp.splitView.sessionState");
        layout.onRead?.();
        fail("layout read " + ++layout.reads);
        return layout.raw ?? fallback;
      },
      setStringPref(key: string, value: string) {
        assertEquals(key, "floorp.splitView.sessionState");
        writes.push("pref");
        layout.raw = value;
      },
    },
  });
  const roots: Array<() => void> = [];
  function prepare(fallback = false) {
    const initialized = Promise.withResolvers<void>();
    const restored = Promise.withResolvers<void>();
    const delayed = Promise.withResolvers<void>();
    const store = {
      promiseInitialized: initialized.promise,
      promiseAllWindowsRestored: fallback ? undefined : restored.promise,
      persistTabAttribute: (name: string) => persistence.push(name),
      getCustomTabValue(tab: typeof tabs[number], name: string) {
        fail("read");
        fail("read " + tab.index);
        if (name === "floorp.splitViewPaneIndex") fail("pane");
        return name === "floorp.splitViewGroupId"
          ? "original"
          : String(tab.index);
      },
      setCustomTabValue: () => writes.push("set"),
      deleteCustomTabValue: () => writes.push("delete"),
    };
    mock("SessionStore", store);
    mock("delayedStartupPromise", delayed.promise);
    return {
      initialized,
      restored,
      start() {
        return createRoot((dispose) => {
          roots.push(dispose);
          session.initSessionRestore(logger);
          return dispose;
        });
      },
      async ready() {
        initialized.resolve();
        delayed.resolve();
        restored.resolve();
        await setImmediate();
      },
    };
  }
  const event = new CustomEvent(activate, { detail: { tabs } });
  return {
    prepare,
    browser,
    session,
    settings: await import(settings),
    inject: (step: string) => fault = step,
    mock,
    groups,
    layout,
    persistence,
    writes,
    observers,
    event,
    marker: () =>
      session.applySplitViewSessionMarkersForTabs(logger, tabs, "test"),
    signal(name: string, target: object = globalThis) {
      const event = new Event(name);
      Object.defineProperty(event, "target", { value: target });
      for (const deliver of listeners.get(name) ?? []) deliver(event);
    },
    callback(name: string) {
      const callbacks = [...(listeners.get(name) ?? [])];
      assertEquals(callbacks.length, 1, name);
      return callbacks[0];
    },
    retained() {
      return [...listeners].filter(([, callbacks]) => callbacks.size)
        .map(([name]) => name);
    },
    detached() {
      for (const [type, registered] of listeners) {
        assertEquals(registered.size, 0, type);
      }
      assertEquals(observers.size, 0);
    },
    [Symbol.dispose]() {
      try {
        for (const dispose of roots) dispose();
      } finally {
        for (const [key, descriptor] of before) {
          if (descriptor) Object.defineProperty(globalThis, key, descriptor);
          else Reflect.deleteProperty(globalThis, key);
        }
      }
    },
  };
}

const customGroup = {
  groupId: "original",
  layout: "vertical",
  paneSizes: {
    flexRatios: [0.25, 0.75],
    gridColRatio: 0.3,
    gridRowRatio: 0.7,
  },
};
const otherGroup = { groupId: "other", layout: "horizontal" };

Deno.test("Private Split View keeps layout and pane sizes local to each wrapper", async () => {
  using t = await fixture(undefined, true);
  const doc = {};
  t.mock("document", doc);
  const splitViews: { isConnected: boolean; ownerDocument: object }[] = [];
  t.mock("gBrowser", { splitViews });
  const old = t.prepare().start();
  const stop = t.prepare().start();
  const makeSplit = () => {
    const splitview = { isConnected: true, ownerDocument: doc };
    splitViews.push(splitview);
    return [0, 1].map(() => ({ splitview, ownerDocument: doc }));
  };
  const a = makeSplit(), b = makeSplit();
  const session = t.session;
  assertEquals(session.resolveLayoutForSplitTabs(a), "horizontal");
  // The picker changes both the current group and the window default.
  session.setPersistedGroupLayout(
    session.getSplitViewGroupIdForTabs(b),
    "vertical",
  );
  t.settings.defaults.layout = "vertical";
  assertEquals(session.resolveLayoutForSplitTabs(b), "vertical");
  assertEquals(session.resolveLayoutForSplitTabs(a), "horizontal");

  const c = makeSplit();
  assertEquals(session.resolveLayoutForSplitTabs(c), "vertical");
  const id = session.getSplitViewGroupIdForTabs(c);
  session.setPersistedGroupPaneSizes(id, customGroup.paneSizes);
  assertEquals(session.resolveLayoutForSplitTabs(c), "vertical");
  assertEquals(session.resolvePaneSizesForSplitTabs(c), customGroup.paneSizes);
  assertEquals(session.resolvePaneSizesForSplitTabs(b).gridColRatio, 0.5);
  old();
  assertEquals(session.getPersistedGroupLayout(id), "vertical");
  const removed = session.getSplitViewGroupIdForTabs(b);
  assert(removed);
  // Selecting another tab leaves the split in the native wrapper list.
  // An unsplit removes it, even before a queued resize finishes.
  splitViews.splice(1, 1);
  assertEquals(session.getPersistedGroupLayout(removed), null);
  session.setPersistedGroupPaneSizes(removed, customGroup.paneSizes);
  assertEquals(session.getPersistedGroupPaneSizes(removed), null);
  assertEquals(session.getSplitViewGroupIdForTabs(b), null);
  assertEquals(session.resolveLayoutForSplitTabs(a), "horizontal");
  assertEquals(session.resolvePaneSizesForSplitTabs(c), customGroup.paneSizes);
  a[0].splitview.isConnected = false;
  assertEquals(session.getSplitViewGroupIdForTabs(a), null);
  c[0].splitview.ownerDocument = {};
  assertEquals(session.getPersistedGroupLayout(id), null);
  c[0].splitview.ownerDocument = doc;
  stop();
  session.setPersistedGroupLayout(id, "vertical");
  assertEquals(session.getSplitViewGroupIdForTabs(c), null);
  assertEquals(session.getPersistedGroupLayout(id), null);
  const restart = t.prepare().start();
  const next = session.getSplitViewGroupIdForTabs(c);
  assert(next && next !== id);
  session.setPersistedGroupLayout(id, "horizontal");
  assertEquals(session.getPersistedGroupLayout(id), null);
  assertEquals(session.getPersistedGroupLayout(next), "vertical");
  t.mock("closed", true);
  assertEquals(session.getPersistedGroupLayout(next), null);
  restart();
  assertEquals(t.writes, []);
  assertEquals(t.layout.reads, 0);
  assertEquals(t.persistence, []);
  t.detached();
});

// The former activation path read layout and ratios separately (first and
// third read). Exercise both faults across repeated native and panel calls.
for (const read of [1, 3]) {
  Deno.test(
    "Split View preserves existing layout bytes after transient read failure " +
      read,
    async () => {
      using t = await fixture();
      const original = JSON.stringify(
        { groups: [customGroup, otherGroup] },
        null,
        2,
      );
      t.layout.raw = original;
      const s = t.prepare();
      s.start();
      await s.ready();
      t.inject("layout read " + read);
      for (let i = 0; i < 2; i++) {
        t.callback(activate)(t.event);
        t.marker();
      }
      assert(t.layout.reads >= read, "the one-shot fault was exercised");
      assertEquals(t.layout.raw, original);
      assert(!t.writes.includes("pref"));
      assertEquals(t.writes.filter((k) => k === "set").length, 16);
    },
  );
}

Deno.test("Split View fills missing group settings without changing existing values", async () => {
  for (const existing of [false, true]) {
    using t = await fixture();
    const partial = { groupId: "original", layout: "vertical" };
    if (existing) {
      t.layout.raw = JSON.stringify({ groups: [otherGroup, partial] });
    }
    const s = t.prepare();
    s.start();
    await s.ready();
    t.callback(activate)(t.event);
    assert(t.layout.raw);
    const expected = {
      groupId: "original",
      layout: existing ? "vertical" : "horizontal",
      paneSizes: {
        flexRatios: [0.5, 0.5],
        gridColRatio: 0.5,
        gridRowRatio: 0.5,
      },
    };
    assertEquals(JSON.parse(t.layout.raw), {
      groups: existing ? [otherGroup, expected] : [expected],
    });
    const writes = t.writes.filter((k) => k === "pref");
    t.marker();
    assertEquals(t.writes.filter((k) => k === "pref"), writes);
  }
});

for (const fault of ["foreign", "closed", "closing", "moved", "duplicate"]) {
  Deno.test(
    "Split View rejects a marker group with a " + fault +
      " pane before reading session data",
    async () => {
      using t = await fixture();
      const s = t.prepare();
      s.start();
      await s.ready();
      const pair = [...t.event.detail.tabs];
      const other = pair[1];
      if (fault === "foreign") other.ownerDocument = {};
      if (fault === "closed") other.isConnected = false;
      if (fault === "closing") other.closing = true;
      if (fault === "moved") t.browser.tabs.pop();
      if (fault === "duplicate") pair[1] = pair[0];
      let reads = 0;
      pair[0].getAttribute = () => {
        reads++;
        return null;
      };
      t.callback(activate)(
        new CustomEvent(activate, { detail: { tabs: pair } }),
      );
      assertEquals(reads, 0);
      assertEquals(t.writes, []);
      assertEquals(t.layout.reads, 0);
      if (fault === "moved") t.browser.tabs.push(other);
      other.ownerDocument = t.browser.tabs[0].ownerDocument;
      other.isConnected = true;
      other.closing = false;
      t.marker();
      assertEquals(t.writes.filter((k) => k === "set").length, 4);
    },
  );
}
for (const action of [activate, deactivate]) {
  Deno.test(
    "Split View stops " + action +
      " when an attribute change moves its pane to another window",
    async () => {
      using t = await fixture();
      const s = t.prepare();
      s.start();
      await s.ready();
      const tab = t.event.detail.tabs[0];
      const key = action === activate ? "setAttribute" : "removeAttribute";
      const write = tab[key];
      tab[key] = (name) => {
        const result = write(name);
        tab.ownerDocument = {};
        return result;
      };
      t.callback(action)(t.event);
      assertEquals(
        t.writes.filter((k) => k === "set" || k === "delete" || k === "pref"),
        [],
      );
      assertEquals(t.writes.length, 1);
    },
  );
}
Deno.test("Split View display cannot source a layout or positions from another window", async () => {
  using t = await fixture();
  const s = t.prepare();
  s.start();
  await s.ready();
  t.layout.raw = JSON.stringify({ groups: [customGroup] });
  const [first, second] = t.browser.tabs;
  const foreign = { ...second, ownerDocument: {} };
  let reads = 0;
  foreign.getAttribute = () => {
    reads++;
    return null;
  };
  assertEquals(t.session.getSplitViewGroupIdForTab(foreign), null);
  for (const tabs of [[first, foreign], [foreign, second]]) {
    assertEquals(t.session.getSplitViewGroupIdForTabs(tabs), null);
    assertEquals(t.session.resolveLayoutForSplitTabs(tabs), "horizontal");
    assertEquals(
      t.session.resolvePaneSizesForSplitTabs(tabs).gridColRatio,
      0.5,
    );
  }
  assertEquals(reads, 0);
  assertEquals(t.layout.reads, 0);
  assertEquals(
    t.session.getSplitViewGroupIdForTabs([first, second]),
    "original",
  );
  assertEquals(
    t.session.resolveLayoutForSplitTabs([first, second]),
    "vertical",
  );
  assertEquals(
    t.session.resolvePaneSizesForSplitTabs([first, second]),
    customGroup.paneSizes,
  );
});

Deno.test("Split View rechecks membership after a settings read before persisting layouts", async () => {
  using t = await fixture();
  const s = t.prepare();
  s.start();
  await s.ready();
  t.layout.raw = JSON.stringify({ groups: [otherGroup] });
  t.layout.onRead = () => {
    t.browser.tabs[0].isConnected = false;
  };
  t.marker();
  assertEquals(t.writes.filter((k) => k === "set").length, 4);
  assertEquals(t.layout.reads, 1);
  assertEquals(t.layout.raw, JSON.stringify({ groups: [otherGroup] }));
});

Deno.test("Split View defers startup through replacement, then ignores subsequent lazy restores", async () => {
  using t = await fixture();
  const s = t.prepare();
  const dispose = s.start();
  t.signal(restoring);
  await s.ready();
  const blocked = () => {
    t.callback(activate)(t.event);
    t.callback(deactivate)(t.event);
    t.marker();
    assertEquals(t.writes, []);
  };
  blocked();
  t.signal(ready);
  t.signal(busy);
  t.signal(ready, {});
  blocked();
  assertEquals(t.groups, []);
  t.signal(ready);
  assertEquals(t.groups.length, 1);
  t.signal(ready);
  t.signal(busy);
  t.signal(restoring);
  blocked();
  t.signal(ready);
  assertEquals(t.groups.length, 1);
  t.callback(activate)(t.event);
  t.callback(deactivate)(t.event);
  for (const key of ["set", "delete"]) {
    assertEquals(t.writes.filter((k) => k === key).length, 4);
  }
  dispose();
  t.detached();
});

Deno.test("Split View reinitialization on the same document does not forget Busy", async () => {
  using t = await fixture();
  const s = t.prepare();
  const old = s.start();
  await s.ready();
  t.signal(busy);
  const next = s.start();
  old();
  await s.ready();
  t.marker();
  assertEquals(t.groups.length, 1);
  assertEquals(t.writes, []);
  t.signal(ready);
  assertEquals(t.groups.length, 2);
  t.marker();
  assertEquals(t.writes.filter((k) => k === "set").length, 4);
  next();
  t.detached();
});

Deno.test("Split View never starts from Ready alone or a replacement document", async () => {
  using t = await fixture();
  const s = t.prepare();
  s.start();
  t.signal(busy);
  t.signal(ready);
  t.marker();
  assertEquals(t.groups, []);
  assertEquals(t.writes, []);
  await s.ready();
  assertEquals(t.groups.length, 1);
  t.mock("document", {});
  t.marker();
  assertEquals(t.writes, []);
  t.detached();
});

for (const step of ["read", "attr", "remove", "pref", "restore"]) {
  Deno.test(
    "Split View cannot resume an old operation after Busy and Ready during " +
      step,
    async () => {
      using t = await fixture();
      const s = t.prepare();
      s.start();
      let hits = 0;
      const replace = () => {
        if (hits++ > 0) return;
        t.signal(busy);
        t.signal(ready);
      };
      const tab = t.event.detail.tabs[0];
      if (step === "restore") {
        tab.getAttribute = () => {
          replace();
          return null;
        };
      }
      await s.ready();
      assertEquals(t.groups.length, step === "restore" ? 0 : 1);
      if (step === "read") {
        tab.getAttribute = () => {
          replace();
          return null;
        };
      }
      if (step === "pref") {
        t.layout.raw = JSON.stringify({ groups: [otherGroup] });
        t.layout.onRead = replace;
      }
      if (step === "remove" || step === "attr") {
        const name = step === "remove" ? "removeAttribute" : "setAttribute";
        const original = tab[name];
        tab[name] = (key) => {
          const result = original(key);
          replace();
          return result;
        };
      }
      if (step !== "restore") {
        t.callback(step === "remove" ? deactivate : activate)(t.event);
      }
      assert(hits > 0);
      if (step === "pref") {
        assertEquals(t.layout.raw, JSON.stringify({ groups: [otherGroup] }));
        assertEquals(t.writes.filter((k) => k === "set").length, 4);
      } else {
        assertEquals(
          t.writes.length,
          ["remove", "attr"].includes(step) ? 1 : 0,
        );
      }
      t.writes.length = 0;
      t.marker();
      assertEquals(t.writes.filter((k) => k === "set").length, 4);
    },
  );
}

for (const step of [activate, deactivate, busy, restoring, ready, "observer"]) {
  Deno.test("Split View reverses partial registration at " + step, async () => {
    using t = await fixture("add " + step);
    const s = t.prepare(true);
    assertThrows(s.start, Error, "injected");
    await s.ready();
    assertEquals(t.persistence, []);
    assertEquals(t.groups, []);
    t.detached();
  });
  Deno.test(
    "Split View keeps detaching after one failure at " + step,
    async () => {
      using t = await fixture("remove " + step);
      const s = t.prepare(true);
      const dispose = s.start();
      dispose();
      await s.ready();
      assertEquals(t.persistence, []);
      t.detached();
    },
  );
}

Deno.test("Split View retired callbacks cannot affect a new generation on the same browser", async () => {
  using t = await fixture();
  const old = t.prepare();
  const dispose = old.start();
  const enable = t.callback(activate);
  const disable = t.callback(deactivate);
  const next = t.prepare();
  next.start();
  await next.ready();
  await old.ready();
  assertEquals(t.groups.length, 1);
  assertEquals(t.persistence.length, 2);
  enable(t.event);
  disable(t.event);
  assertEquals(t.writes, []);
  dispose();
  t.callback(activate)(t.event);
  assertEquals(t.writes.filter((k) => k === "set").length, 4);
});

Deno.test("Split View observer is single use and cannot run after disposal", async () => {
  using t = await fixture();
  const s = t.prepare(true);
  const dispose = s.start();
  const [observer] = t.observers;
  observer.observe();
  observer.observe();
  await s.ready();
  assertEquals(t.groups.length, 1);
  assertEquals(t.observers.size, 0);
  dispose();
  observer.observe();
  await setImmediate();
  assertEquals(t.groups.length, 1);
  t.detached();
});

Deno.test("Split View retires the owner if the observer cannot unregister during delivery", async () => {
  using t = await fixture("remove observer");
  const s = t.prepare(true);
  s.start();
  const [observer] = t.observers;
  observer.observe();
  await s.ready();
  t.marker();
  assertEquals(t.writes, []);
  assertEquals(t.groups, []);
  t.detached();
});

Deno.test("Split View leaves a retained native callback inert across owner replacement", async () => {
  using t = await fixture("retain " + deactivate);
  const s = t.prepare();
  const dispose = s.start();
  await s.ready();
  dispose();
  assertEquals(t.retained(), [deactivate]);
  const stale = t.callback(deactivate);
  s.start();
  await s.ready();
  stale(t.event);
  assertEquals(t.writes, []);
  t.marker();
  assert(t.writes.includes("set"));
});

Deno.test("Split View old cleanup cannot clear markers for a reinitialized browser", async () => {
  using t = await fixture();
  const s = t.prepare();
  const old = s.start();
  await s.ready();
  const stale = t.callback(deactivate);
  const current = s.start();
  await s.ready();
  stale(t.event);
  assertEquals(t.writes, []);
  old();
  t.marker();
  assertEquals(t.writes.filter((k) => k === "set").length, 4);
  current();
  t.detached();
});

for (const fault of ["closed", "read 1"]) {
  Deno.test("Split View marker path revalidates " + fault, async () => {
    using t = await fixture();
    const s = t.prepare();
    s.start();
    await s.ready();
    const disable = t.callback(deactivate);
    if (fault === "closed") t.mock("closed", true);
    else t.inject(fault);
    t.marker();
    disable(t.event);
    assertEquals(t.writes, []);
    t.detached();
  });
}

for (
  const cause of [
    "unload",
    "closed",
    "replaced",
    "initialized",
    "restored",
    "read",
    "pane",
  ]
) {
  Deno.test(
    "Split View abandons stale or unavailable startup on " + cause,
    async () => {
      using t = await fixture(cause);
      const s = t.prepare();
      s.start();
      const enable = t.callback(activate);
      if (cause === "unload") t.callback("unload")(t.event);
      if (cause === "closed") t.mock("closed", true);
      if (cause === "replaced") t.mock("gBrowser", {});
      if (cause === "initialized") {
        s.initialized.reject(new Error("unavailable"));
      }
      if (cause === "restored") s.restored.reject(new Error("unavailable"));
      await s.ready();
      enable(t.event);
      t.marker();
      assertEquals(t.writes, []);
      assertEquals(t.groups, []);
      if (
        ["unload", "closed", "replaced", "initialized"].includes(cause)
      ) assertEquals(t.persistence, []);
      t.detached();
    },
  );
}
