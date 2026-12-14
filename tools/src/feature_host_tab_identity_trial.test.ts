// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals } from "@std/assert";
import { setImmediate } from "node:timers/promises";

const source = await Deno.readTextFile(
  new URL(
    "../../browser-features/modules/modules/feature-host/TabSessionIdentity.sys.mts",
    import.meta.url,
  ),
);
const pref = "nora.dev.tab_session_identity";
const key = "floorp-core-tab-id";

async function fixture(build = "test", explicit = true) {
  const module = await import(
    "data:application/typescript," +
      encodeURIComponent(
        source.replaceAll("import.meta.env.MODE", JSON.stringify(build)),
      ) +
      "#" + crypto.randomUUID()
  );
  const original = ["ChromeUtils", "Services"].map((name) =>
    [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const observers = {
    addObserver(...args: unknown[]) {
      const name = args.find((x) => typeof x === "string") as string;
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name)!.add(
        args.find((x) => typeof x === "function") as (
          ...args: unknown[]
        ) => void,
      );
    },
    removeObserver(...args: unknown[]) {
      const name = args.find((x) => typeof x === "string") as string;
      listeners.get(name)?.delete(
        args.find((x) => typeof x === "function") as (
          ...args: unknown[]
        ) => void,
      );
    },
  };
  const restored = Promise.withResolvers<void>();
  const store = {
    promiseInitialized: Promise.resolve(),
    promiseAllWindowsRestored: restored.promise,
    getInternalObjectState(t: Tab) {
      reads.push(t);
      duringRead?.();
      return t.values;
    },
    getCustomTabValue: (t: Tab, name: string) => t.values[name] ?? "",
    setCustomTabValue(t: Tab, name: string, value: string) {
      assertEquals(name, key);
      writes.push(t);
      t.values[name] = value;
    },
  };
  const window = (isPrivate = false) => {
    const doc = { defaultView: null as unknown };
    const w = Object.assign(new EventTarget(), {
      document: doc,
      isPrivate,
      closed: false,
      ready: true,
      eligible: true,
      delayedStartupPromise: Promise.resolve(),
      SessionStore: store,
      gBrowserInit: { delayedStartupFinished: true },
      gBrowser: { tabs: [] as Tab[] },
    });
    doc.defaultView = w;
    return w;
  };
  type Win = ReturnType<typeof window>;
  type Tab = {
    ownerDocument: Win["document"];
    isConnected: boolean;
    userContextId: number;
    values: Record<string, string>;
    hasAttribute: (n: string) => boolean;
  };
  const windows = [window(), window(), window(true)];
  const tab = (w: Win, flags: string[] = [], userContextId = 0) => {
    const t = {
      ownerDocument: w.document,
      isConnected: true,
      userContextId,
      values: {} as Record<string, string>,
      hasAttribute: (n: string) => flags.includes(n),
    };
    w.gBrowser.tabs.push(t);
    return t;
  };
  const reads: Tab[] = [], writes: Tab[] = [];
  let duringRead: (() => void) | undefined;
  let generated = false;
  let classify: (() => void) | undefined;
  let enabled = true;
  let failed = false;
  const queued: (() => void)[] = [];
  const fire = (name: string, w?: Win) => {
    for (const cb of listeners.get(name) ?? []) cb(w, name);
  };
  const mocks = {
    Services: {
      prefs: {
        ...observers,
        prefHasUserValue: (n: string) => explicit && n === pref,
        getStringPref: () => "test",
        getBoolPref: (n: string) => n === pref && enabled,
      },
      obs: observers,
      uuid: {
        generateUUID() {
          generated = true;
          return "{" + crypto.randomUUID() + "}";
        },
      },
      tm: { dispatchToMainThread: (fn: () => void) => queued.push(fn) },
      wm: {
        getEnumerator() {
          const list = [...windows];
          return {
            hasMoreElements: () => list.length > 0,
            getNext() {
              if (failed && list.length === 2) throw new Error("partial scan");
              return list.shift();
            },
          };
        },
      },
    },
    ChromeUtils: {
      importESModule: () => ({
        SessionStore: store,
        PrivateBrowsingUtils: { isWindowPrivate: (w: Win) => w.isPrivate },
        featureRecovery: { blocked: false },
        isEligibleFeatureWindow: (w: Win) =>
          w.eligible && !w.closed && !w.isPrivate,
        isCandidateFeatureWindow: (w: Win) =>
          w.eligible && !w.closed && !w.isPrivate,
        isTabRestoreReady: (w: Win) => w.ready,
        ContextualIdentityService: {
          getPublicIdentityFromId(id: number) {
            const callback = classify;
            classify = undefined;
            callback?.();
            return id === 9 ? undefined : { floorpPrivateContainer: id === 8 };
          },
        },
      }),
    },
  };
  for (const [name, value] of Object.entries(mocks)) {
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  return {
    windows,
    window,
    tab,
    onTabList(w: Win, callback: () => void) {
      const tabs = w.gBrowser.tabs;
      Object.defineProperty(w.gBrowser, "tabs", {
        configurable: true,
        get() {
          Object.defineProperty(w.gBrowser, "tabs", { value: tabs });
          callback();
          return tabs;
        },
      });
    },
    reads,
    writes,
    queued,
    fire,
    restored,
    start: () => module.installTabSessionIdentityTrial(),
    reader: () => module.createTabIdentityReader(),
    failScan: (v: boolean) => failed = v,
    intercept: (cb: () => void) => duringRead = cb,
    onFinalClassification(cb: () => void) {
      // The proposed UUID is followed by the last SessionStore read.
      // Interrupt its container check, regardless of earlier lookup counts.
      duringRead = () => {
        if (!generated) return;
        duringRead = undefined;
        classify = cb;
      };
    },
    revoke() {
      enabled = false;
      fire(pref);
      enabled = true;
      fire(pref);
    },
    async drain() {
      await setImmediate();
      for (let i = 0; i < 8 && queued.length; i++) {
        queued.shift()!();
        await setImmediate();
      }
      assertEquals(queued.length, 0);
    },
    [Symbol.dispose]() {
      fire("quit-application-granted");
      for (const [name, old] of original) {
        if (old) Object.defineProperty(globalThis, name, old);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

Deno.test("trial waits for all normal restores, coalesces bursts and never reads excluded tabs", async () => {
  using f = await fixture();
  const [a, b, pb] = f.windows;
  b.ready = false;
  const first = f.tab(a), second = f.tab(b, [], 1);
  f.tab(pb);
  f.tab(a, ["floorp-disablehistory"]);
  f.tab(b, ["historydisabled"]);
  f.tab(b, [], 8);
  f.tab(a, [], 9);
  const incompatible = f.tab(a);
  incompatible.values[key] = "v2:future";
  f.start();
  await f.drain();
  assertEquals(f.reads, []);
  f.restored.resolve();
  await f.drain();
  assertEquals(f.reads, []);
  b.ready = true;
  for (let i = 0; i < 100; i++) {
    b.dispatchEvent(new Event("SSWindowStateReady"));
  }
  assertEquals(f.queued.length, 1);
  await f.drain();
  assertEquals(f.writes, [first, second]);
  assert(first.values[key] !== second.values[key]);
  assertEquals(incompatible.values[key], "v2:future");
  assert(
    f.reads.every((t) => t === first || t === second || t === incompatible),
  );
  f.failScan(true);
  const late = f.tab(a);
  a.dispatchEvent(new Event("TabOpen"));
  await f.drain();
  assert(!Object.hasOwn(late.values, key));
  f.failScan(false);
  a.dispatchEvent(new Event("SSWindowStateReady"));
  await f.drain();
  assertEquals(f.writes, [first, second, late]);
  f.revoke();
  f.tab(b);
  b.dispatchEvent(new Event("TabOpen"));
  await f.drain();
  assertEquals(f.writes.length, 3);
});

Deno.test("tab identity resumes at the live limit after a close in either window", async () => {
  for (const animated of [false, true]) {
    using f = await fixture();
    const [a, b] = f.windows;
    const first = f.tab(a);
    for (let i = 0; i < 4094; i++) f.tab(a);
    const last = f.tab(b);
    const closing = f.tab(animated ? a : b);
    f.start();
    f.restored.resolve();
    await f.drain();
    assertEquals(f.reads.length, 0);
    assertEquals(f.writes.length, 0);
    const win = animated ? a : b;
    Object.assign(closing, { closing: true });
    win.dispatchEvent(new Event("TabClose"));
    // The element can remain in allTabs until the close animation ends.
    if (!animated) {
      win.gBrowser.tabs.pop();
      closing.isConnected = false;
    }
    for (let pass = 0; pass < 512 && f.queued.length; pass++) {
      const writes = f.writes.length, reads = f.reads.length;
      assertEquals(f.queued.length, 1);
      f.queued.shift()!();
      assert(
        f.writes.length - writes <= 32 && f.reads.length - reads <= 64,
        "yield to Core after a bounded number of SessionStore calls",
      );
    }
    await f.drain();
    assertEquals(f.writes.length, 4096);
    assert(first.values[key] && last.values[key]);
    assert(!f.reads.includes(closing) && !Object.hasOwn(closing.values, key));
    assertEquals(new Set(f.writes.map((tab) => tab.values[key])).size, 4096);
    // A later close below capacity should not schedule another full scan.
    b.dispatchEvent(new Event("TabClose"));
    assertEquals(f.queued.length, 0);
  }
});

for (const interrupt of ["restore", "late window"]) {
  Deno.test(
    "trial discards the window list on " + interrupt + " during tab counting",
    async () => {
      using f = await fixture();
      const [a, b] = f.windows;
      f.start();
      f.restored.resolve();
      await f.drain();
      const expected = [f.tab(a), f.tab(b)];
      const waiting = interrupt === "restore" ? a : f.window();
      f.onTabList(b, () => {
        // The first window has already passed the readiness check.
        waiting.ready = false;
        if (waiting === a) {
          a.dispatchEvent(new Event("SSWindowStateBusy"));
        } else {
          expected.push(f.tab(waiting));
          f.windows.push(waiting);
          f.fire("domwindowopened", waiting);
          waiting.dispatchEvent(new Event("load"));
        }
      });
      a.dispatchEvent(new Event("TabOpen"));
      await f.drain();
      assert(!waiting.ready);
      assertEquals([f.reads.length, f.writes.length], [0, 0]);
      waiting.ready = true;
      waiting.dispatchEvent(new Event("SSWindowStateReady"));
      await f.drain();
      assertEquals(f.writes, expected);
    },
  );
}

Deno.test("a close during tab counting resumes without another notification", async () => {
  using f = await fixture();
  const [a, b] = f.windows;
  f.start();
  f.restored.resolve();
  await f.drain();
  for (let i = 0; i < 4096; i++) f.tab(a);
  const last = f.tab(b);
  const closing = a.gBrowser.tabs.at(-1)!;
  f.onTabList(b, () => {
    Object.assign(closing, { closing: true });
    a.dispatchEvent(new Event("TabClose"));
  });
  b.dispatchEvent(new Event("TabOpen"));
  for (let turn = 0; turn < 512 && f.queued.length; turn++) f.queued.shift()!();
  assertEquals(f.queued.length, 0);
  assertEquals(f.writes.length, 4096);
  assert(last.values[key] && !f.reads.includes(closing));
});

function hideDocument(
  win: EventTarget & { document: object },
  target = win.document,
  trusted = true,
) {
  const event = new Event("pagehide");
  Object.defineProperty(event, "target", { value: target });
  if (trusted) Object.defineProperty(event, "isTrusted", { value: true });
  win.dispatchEvent(event);
}

Deno.test("only the departing chrome document loses existing identity observations", async () => {
  using f = await fixture();
  const [a, b] = f.windows;
  const member = f.tab(a), other = f.tab(b);
  f.start();
  f.restored.resolve();
  await f.drain();
  const read = f.reader();
  const before = read(member), peer = read(other);
  assert(before && peer && before !== peer);
  hideDocument(a, {});
  hideDocument(a, a.document, false);
  assertEquals(read(member), before);
  assertEquals(f.queued.length, 0);
  hideDocument(a);
  const reads = f.reads.length;
  assertEquals(read(member), null);
  assertEquals(f.reads.length, reads);
  assertEquals(read(other), peer);
  await f.drain();
  a.dispatchEvent(new Event("TabOpen"));
  assertEquals(f.queued.length, 0);
  assertEquals(f.writes, [member, other]);
});

Deno.test("a retiring scan cannot prevent Core comparing its previous hide during the same pagehide", async () => {
  using f = await fixture();
  const [a, b] = f.windows;
  const member = f.tab(a);
  f.start();
  f.restored.resolve();
  await f.drain();
  const read = f.reader();
  const token = read(member);
  const same = read.captureHide(member, token);
  assert(token && same(token));
  const pending = f.tab(b, [], 1);
  let cleanup: boolean | undefined;
  f.onFinalClassification(() => {
    a.ready = false;
    hideDocument(a);
    cleanup = same(read(member, true));
  });
  b.dispatchEvent(new Event("TabOpen"));
  await f.drain();
  assertEquals(cleanup, true);
  assertEquals(f.writes, [member]);
  assert(!Object.hasOwn(pending.values, key));
  assertEquals(read(member), null);
  member.values.hiddenBy = "other";
  assert(!same(read(member, true)));
  delete member.values.hiddenBy;
  member.values[key] = "v1:" + crypto.randomUUID();
  assert(!same(read(member, true)));
  f.revoke();
  assert(!same(read(member, true)));
});

Deno.test("departing browser chrome cancels a sliced identity pass until the replacement is ready", async () => {
  using f = await fixture();
  const [win, peer] = f.windows;
  const members = Array.from({ length: 128 }, () => f.tab(win));
  f.start();
  f.restored.resolve();
  for (let i = 0; i < 32 && !f.writes.length; i++) {
    await setImmediate();
    assertEquals(f.queued.length, 1);
    f.queued.shift()!();
  }
  const partial = f.writes.length;
  assert(partial > 0 && partial <= 32);
  const saved = members.map((t) => t.values[key]);
  win.ready = false;
  hideDocument(win);
  f.queued.shift()!();
  assertEquals(f.writes.length, partial);
  const sibling = f.tab(peer);
  // Late startup or Ready must not make the old members writable again.
  win.ready = true;
  win.dispatchEvent(new Event("SSWindowStateReady"));
  f.fire("browser-delayed-startup-finished", win);
  await f.drain();
  assertEquals(f.writes.length, partial);
  assert(!Object.hasOwn(sibling.values, key));
  win.document = { defaultView: win };
  win.gBrowser.tabs = [];
  const replacement = f.tab(win);
  f.fire("browser-delayed-startup-finished", win);
  await f.drain();
  assertEquals(f.writes.slice(partial), [replacement, sibling]);
  assertEquals(members.map((t) => t.values[key]), saved);
});

for (const target of ["current", "peer"]) {
  Deno.test(
    "pagehide on the " + target +
      " document during the last container check invalidates the entire order",
    async () => {
      using f = await fixture();
      const [a, b] = f.windows;
      const member = f.tab(a, [], 1);
      const leaving = target === "current" ? a : b;
      let called = false;
      f.onFinalClassification(() => {
        called = true;
        leaving.ready = false;
        hideDocument(leaving);
      });
      f.start();
      f.restored.resolve();
      await f.drain();
      assert(called);
      assertEquals(f.writes.length, 0);
      assert(!Object.hasOwn(member.values, key));
      leaving.closed = true;
      f.fire("domwindowclosed", leaving);
      await f.drain();
      assertEquals(f.writes, target === "current" ? [] : [member]);
    },
  );
}

for (const interrupt of ["revoke", "restore", "close"]) {
  Deno.test(
    "a pending identity batch stops before further writes on " + interrupt,
    async () => {
      using f = await fixture();
      const [win] = f.windows;
      const members = Array.from({ length: 128 }, () => f.tab(win));
      f.start();
      f.restored.resolve();
      await setImmediate();
      for (let i = 0; i < 32 && !f.writes.length; i++) {
        assertEquals(f.queued.length, 1);
        f.queued.shift()!();
        await setImmediate();
      }
      const partial = f.writes.length;
      assert(partial > 0 && partial <= 32);
      const saved = f.writes.map((tab) => tab.values[key]);
      const last = members.at(-1)!;
      if (interrupt === "revoke") {
        f.revoke();
      } else if (interrupt === "restore") {
        win.ready = false;
        win.dispatchEvent(new Event("SSWindowStateBusy"));
      } else {
        last.isConnected = false;
        win.gBrowser.tabs.pop();
        win.dispatchEvent(new Event("TabClose"));
      }
      assertEquals(f.queued.length, 1);
      f.queued.shift()!();
      assertEquals(f.writes.length, partial);
      if (interrupt === "restore") {
        win.ready = true;
        win.dispatchEvent(new Event("SSWindowStateReady"));
      }
      for (let i = 0; i < 32 && f.queued.length; i++) f.queued.shift()!();
      assertEquals(f.queued.length, 0);
      assertEquals(
        f.writes.length,
        interrupt === "revoke" ? partial : win.gBrowser.tabs.length,
      );
      assertEquals(
        members.slice(0, partial).map((tab) => tab.values[key]),
        saved,
      );
      if (interrupt !== "restore") assert(!Object.hasOwn(last.values, key));
    },
  );
}

Deno.test("Core distinguishes an unresolved assignment from a never-assigned tab before the first read", async () => {
  using f = await fixture();
  const [a, , pb] = f.windows;
  const active = f.tab(a), excluded = f.tab(pb);
  f.start();
  f.restored.resolve();
  await f.drain();
  const fresh = f.tab(a);
  const saved = active.values[key];
  active.values[key] = "v1:" + crypto.randomUUID();
  const reader = f.reader();
  assertEquals(reader(active), null);
  assert(
    reader.active(),
    "the reader is still required while the ID is unresolved",
  );
  assertEquals(reader(fresh), null);
  const before = f.reads.length;
  assert(reader.assigned(active));
  assert(!reader.assigned(excluded) && !reader.assigned(fresh));
  assertEquals(f.reads.length, before);
  active.values[key] = saved;
  assert(reader(active) && reader.assigned(active));
  f.revoke();
  assert(!reader.assigned(active));
  assert(!reader.active(), "trial revocation is distinct from a failed lookup");
  assertEquals(f.writes, [active]);
});

Deno.test("an admitted Core reader compares records locally and expires with the trial", async () => {
  using f = await fixture();
  const [a, , pb] = f.windows;
  const member = f.tab(a), other = f.tab(a);
  const excluded = f.tab(pb);
  assertEquals(f.reader(), undefined);
  f.start();
  const read = f.reader();
  assertEquals(read(member), null);
  f.restored.resolve();
  await f.drain();
  const token = read(member);
  assert(token && token !== read(other) && !member.values[key].includes(token));
  assertEquals(read(member), token);
  assertEquals(read(excluded), null);
  assert(!f.reads.includes(excluded));
  member.values[key] = "v1:" + crypto.randomUUID();
  assertEquals(read(member), null);
  a.dispatchEvent(new Event("SSWindowStateReady"));
  await f.drain();
  assert(read(member) && read(member) !== token);
  assertEquals(f.writes, [member, other]);
  f.intercept(() => f.revoke());
  assertEquals(read(other), null);
  assertEquals(f.reader(), undefined);
  const count = f.reads.length;
  assertEquals(read(member), null);
  assertEquals(f.reads.length, count);
});

Deno.test("a Core recovery command can compare an unassigned record without granting Workspaces access", async () => {
  using f = await fixture();
  const [a, b, pb] = f.windows;
  const member = f.tab(a), other = f.tab(b);
  const excluded = f.tab(pb), noHistory = f.tab(a, ["floorp-disablehistory"]);
  f.start();
  f.restored.resolve();
  await f.drain();
  const reader = f.reader();
  const original = member.values[key];
  member.values[key] = "v1:" + crypto.randomUUID();
  other.values[key] = member.values[key];
  assertEquals(reader(member), null);
  const old = reader.captureRecovery(member);
  assert(old && old(member) && !old(other));
  const second = "v1:" + crypto.randomUUID();
  member.values[key] = second;
  assert(!old(member));
  assertEquals(reader(member), null);
  const fresh = reader.captureRecovery(member);
  assert(fresh && fresh(member, true));
  member.values.hiddenBy = "other";
  assert(!fresh(member, true));
  delete member.values.hiddenBy;
  assert(fresh(member, true));
  assert(
    !reader.captureRecovery(excluded) && !reader.captureRecovery(noHistory),
  );
  assert(!f.reads.includes(excluded) && !f.reads.includes(noHistory));
  assertEquals(f.writes, [member, other]);
  assertEquals(member.values[key], second);
  member.values[key] = original;
  assert(!fresh(member));
  assert(reader(member));
  member.values[key] = second;
  f.revoke();
  assert(!fresh(member) && !reader.captureRecovery(member));
});

Deno.test("Core recovery distinguishes an unknown format from absent and newly readable tab IDs", async () => {
  using f = await fixture();
  const [a] = f.windows;
  const member = f.tab(a);
  f.start();
  f.restored.resolve();
  await f.drain();
  const reader = f.reader();
  member.values[key] = "v2:future";
  assertEquals(reader(member), null);
  const current = reader.captureRecovery(member);
  assert(current && current(member, true));
  member.values.hiddenBy = "other";
  assert(!current(member, true));
  delete member.values.hiddenBy;
  assertEquals(member.values[key], "v2:future");
  delete member.values[key];
  assert(!current(member));
  member.values[key] = "v1:" + crypto.randomUUID();
  assert(!current(member) && !current(member, true));
  assertEquals(reader(member), null);
  assertEquals(f.writes, [member]);
  f.revoke();
  assert(!current(member));
});

Deno.test("a Core hide remains bound to one record even across a rejected observation", async () => {
  using f = await fixture();
  const [a] = f.windows;
  const member = f.tab(a), peer = f.tab(a);
  f.start();
  f.restored.resolve();
  await f.drain();
  const read = f.reader();
  const original = member.values[key], token = read(member);
  const same = read.captureHide(member, token);
  assert(same(token) && !same(read(peer)));
  assert(!read.captureHide(member, read(peer))(token));
  member.values[key] = "v1:" + crypto.randomUUID();
  assert(!same(read(member, true)));
  member.values[key] = original;
  const renewed = read(member, true);
  assert(renewed && renewed !== token && same(renewed) && !same(token));
  member.values[key] = "v1:" + crypto.randomUUID();
  a.dispatchEvent(new Event("SSWindowStateReady"));
  await f.drain();
  const replacement = read(member, true);
  assert(replacement && !same(replacement));
  const other = read.captureHide(member, replacement);
  assert(other(replacement));
  f.revoke();
  assert(!other(replacement));
  assertEquals(f.writes, [member, peer]);
});

Deno.test("a final identity check needs the same unclaimed record", async () => {
  using f = await fixture();
  const member = f.tab(f.windows[0]);
  f.start();
  f.restored.resolve();
  await f.drain();
  const read = f.reader();
  const token = read(member);
  assert(token && read(member, true) === token);
  f.intercept(() => {
    member.values.hiddenBy = "extension";
  });
  assertEquals(read(member, true), null);
  assertEquals(member.values.hiddenBy, "extension");
  assert(read(member), "the ordinary observation still identifies this tab");
  assertEquals(f.writes, [member]);
});

Deno.test("a revoked generation cannot write through a reentrant SessionStore read", async () => {
  using f = await fixture();
  f.tab(f.windows[0]);
  f.start();
  f.intercept(() => f.revoke());
  f.restored.resolve();
  await f.drain();
  assertEquals(f.reads.length, 1);
  assertEquals(f.writes, []);
});

for (
  const change of ["no history", "document replacement", "tab removal"] as const
) {
  Deno.test(
    "trial cancels an ID write on " + change +
      " during final container classification",
    async () => {
      using f = await fixture();
      const [w] = f.windows;
      const flags: string[] = [];
      const tab = f.tab(w, flags, 1);
      tab.values.unrelated = "keep";
      let interrupted = false;
      f.onFinalClassification(() => {
        interrupted = true;
        if (change === "no history") flags.push("floorp-disablehistory");
        if (change === "document replacement") w.document = { defaultView: w };
        if (change === "tab removal") tab.isConnected = false;
      });
      f.start();
      f.restored.resolve();
      await f.drain();
      assert(interrupted, "the container service ran after the final read");
      assertEquals(f.writes.length, 0);
      assertEquals(tab.values, { unrelated: "keep" });
    },
  );
}

Deno.test("a delayed SessionStore in one window resumes the complete trial scan", async () => {
  using f = await fixture();
  const [a, b] = f.windows;
  const first = f.tab(a), second = f.tab(b);
  const store = b.SessionStore;
  Reflect.deleteProperty(b, "SessionStore");
  f.start();
  f.restored.resolve();
  await f.drain();
  assertEquals(f.reads.length, 0);
  assertEquals(f.writes.length, 0);
  b.SessionStore = store;
  f.fire("browser-delayed-startup-finished", b);
  await f.drain();
  assertEquals(f.writes.length, 2);
  assertEquals(f.writes, [first, second]);
  assert(
    first.values[key] && second.values[key] &&
      first.values[key] !== second.values[key],
  );
  f.fire("browser-delayed-startup-finished", b);
  await f.drain();
  assertEquals(f.writes.length, 2);
});

for (
  const [build, explicit] of [["test", false], ["stage", true], [
    "production",
    true,
  ]] as const
) {
  Deno.test(
    "trial rejects direct installation without both gates " + build,
    async () => {
      using f = await fixture(build, explicit);
      f.tab(f.windows[0]);
      f.start();
      f.restored.resolve();
      await f.drain();
      assertEquals(f.reads, []);
      assertEquals(f.writes, []);
    },
  );
}
