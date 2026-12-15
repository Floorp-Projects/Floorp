// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";

const tabSession = new URL(
  "../../browser-features/modules/modules/feature-host/TabSession.sys.mts",
  import.meta.url,
);
const {
  detachTabListeners,
  openTabSession,
  trackTabRestore,
  isTabRestoreReady,
} = await import(
  tabSession.href
);
const { watchTabRestore } = await import(
  new URL("./TabRestore.ts", tabSession).href
);

function fixture(tracking = true, openSession = openTabSession) {
  const ready = Promise.withResolvers<void>();
  const initialized = Promise.withResolvers<void>();
  const restored = Promise.withResolvers<void>();
  const document = {};
  const makeTab = (membership: string) => ({
    ownerDocument: document,
    isConnected: true,
    hidden: false,
    extension: "",
    linkedBrowser: { _sharingState: { webRTC: { sharing: false } } },
    membership,
    getAttribute(key: string) {
      return key === "floorpWorkspaceId" ? this.membership : null;
    },
    setAttribute(key: string, value: string) {
      assertEquals(key, "floorpWorkspaceId");
      this.membership = value;
    },
    hasAttribute: () => false,
    get url(): never {
      throw new Error("must not inspect URLs");
    },
  });
  const tabs = [makeTab(crypto.randomUUID()), makeTab(crypto.randomUUID())];
  const events = new EventTarget();
  function emit(type: string, tab: typeof tabs[number], trusted = false) {
    // Gecko dispatches on the tab and bubbles to the container.
    const event = new Event(type);
    Object.defineProperty(event, "target", { value: tab });
    if (trusted) Object.defineProperty(event, "isTrusted", { value: true });
    events.dispatchEvent(event);
  }
  const browser = {
    tabs,
    selectedTab: tabs[0],
    tabContainer: events,
    showTab(tab: typeof tabs[number]) {
      tab.hidden = false;
      emit("TabShow", tab);
    },
    hideTab(tab: typeof tabs[number]) {
      tab.hidden = true;
      emit("TabHide", tab);
    },
  };
  const win = Object.assign(new EventTarget(), {
    gBrowser: browser,
    document,
    closed: false,
    delayedStartupPromise: ready.promise,
    SessionStore: {
      promiseInitialized: initialized.promise,
      promiseAllWindowsRestored: restored.promise,
      getCustomTabValue: (tab: typeof tabs[number]) => tab.extension,
    },
    setTimeout,
    clearTimeout,
  });
  if (tracking) trackTabRestore(win);
  const controller = new AbortController();
  let eligible = true;
  let now = 0;
  const open = (
    generation = 1,
    deadline = 10000,
    initialVisibilityCandidates?: readonly string[],
    lookup?: (tab: typeof tabs[number]) => string | null,
  ) =>
    openSession(win, {
      featureId: "workspaces",
      generation,
      epoch: crypto.randomUUID(),
    }, {
      eligible: () => eligible,
      now: () => now,
      uuid: () => crypto.randomUUID(),
      signal: controller.signal,
      deadline,
      initialVisibilityCandidates,
      lookup,
    });
  return {
    win,
    tabs,
    events,
    emit,
    makeTab,
    controller,
    open,
    ready,
    initialized,
    restored,
    complete() {
      initialized.resolve();
      ready.resolve();
      restored.resolve();
    },
    exclude: () => {
      eligible = false;
    },
    expire: () => {
      now += 60000;
    },
  };
}

Deno.test("a tab visibility plan snapshots each indexed reference once", async () => {
  const t = fixture();
  t.tabs.push(t.makeTab(crypto.randomUUID()));
  t.complete();
  const session = await t.open();
  try {
    const start = session.observe();
    session.apply(start.cursor, [start.tabs[1].ref]);
    const view = session.observe();
    const reads = [0, 0];
    const plan = (index: number) =>
      Object.defineProperty([""], 0, {
        get() {
          reads[index - 1]++;
          return view.tabs[index].ref;
        },
      });
    session.apply(view.cursor, plan(2), plan(1));
    assertEquals(reads, [1, 1]);
    assertEquals(t.tabs.map((tab) => tab.hidden), [false, false, true]);
    assertEquals(t.win.gBrowser.selectedTab, t.tabs[0]);
  } finally {
    session.close();
  }
  assert(t.tabs.every((tab) => !tab.hidden));
});

Deno.test("a tab visibility plan checks the combined bound and duplicates before changing tabs", async () => {
  const t = fixture();
  t.complete();
  const session = await t.open();
  try {
    const view = session.observe(), ref = view.tabs[1].ref;
    const hide = [ref];
    let reads = 0;
    Object.defineProperty(hide, 0, {
      get() {
        reads++;
        return ref;
      },
    });
    assertThrows(
      () => session.apply(view.cursor, hide, [ref, ref]),
      Error,
      "INVALID",
    );
    assertEquals(reads, 0);
    assertThrows(
      () => session.apply(view.cursor, hide, [ref]),
      Error,
      "INVALID",
    );
    assertEquals(reads, 1);
    assert(t.tabs.every((tab) => !tab.hidden));
    assertEquals(session.changes(view.cursor), []);
    session.apply(view.cursor, [ref]);
    assert(t.tabs[1].hidden);
  } finally {
    session.close();
  }
});

Deno.test("retiring during a visibility plan stops the remaining reads before consulting tabs", async () => {
  const t = fixture();
  t.complete();
  const session = await t.open();
  const view = session.observe();
  let reads = 0;
  const hide = Object.defineProperty([""], 0, {
    get() {
      reads++;
      t.controller.abort();
      return view.tabs[1].ref;
    },
  });
  const show = Object.defineProperty([""], 0, {
    get() {
      reads++;
      return view.tabs[0].ref;
    },
  });
  assertThrows(() => session.apply(view.cursor, hide, show), Error, "RETIRED");
  assertEquals(reads, 1);
  assert(!session.current && t.tabs.every((tab) => !tab.hidden));
});

Deno.test("untracked windows cannot reserve visibility or leave Workspaces observers", async () => {
  const t = await workspaceFixture(undefined, false);
  t.complete();
  await assertRejects(() => t.open(1, 10000, ["peer"]), Error, "NOT_READY");
  await assertRejects(t.admit, Error, "NOT_READY");
  t.assertDetached();
  trackTabRestore(t.win);
  const session = await t.admit();
  assert(session.current);
  session.close();
  t.win.dispatchEvent(new Event("unload"));
  t.assertDetached();
});

async function trackerStartup() {
  // Run the shipped installer and admissions against the same document map.
  const source = (await Deno.readTextFile(tabSession))
    .replaceAll("import.meta.env.MODE", '"test"')
    .replace(
      /from "(\.\/[^"]+)"/g,
      (_, path) => `from "${new URL(path, tabSession)}"`,
    );
  const module = await import(
    "data:application/typescript," +
      encodeURIComponent(
        source +
          "\nexport const ChromeUtils = {}, Services = {}, console = {};",
      ) + "#" + crypto.randomUUID()
  );
  type Win = ReturnType<typeof fixture>["win"];
  const observers = new Map<string, (win: Win) => void>();
  const reports: unknown[][] = [];
  const obs = {
    addObserver(observer: (win: Win) => void, topic: string) {
      observers.set(topic, observer);
    },
  };
  module.ChromeUtils.importESModule = () => ({
    isCandidateFeatureWindow: (win: Win) => !win.closed,
  });
  module.console.error = (...args: unknown[]) => {
    reports.push(args);
    throw new Error("diagnostic unavailable");
  };
  return {
    obs,
    reports,
    window() {
      const t = fixture(false, module.openTabSession);
      t.complete();
      return t;
    },
    install(...windows: Win[]) {
      module.Services.obs = obs;
      module.Services.wm = {
        getEnumerator: () => ({
          hasMoreElements: () => windows.length > 0,
          getNext: () => windows.shift(),
        }),
      };
      module.installTabRestoreTracking();
    },
    opened: (win: Win) => observers.get("domwindowopened")!(win),
    delayed: (win: Win) =>
      observers.get("browser-delayed-startup-finished")!(win),
  };
}

Deno.test("a failed restore tracker and its diagnostic cannot interrupt window enumeration", async () => {
  const core = await trackerStartup();
  const first = core.window(), broken = core.window(), last = core.window();
  broken.win.addEventListener = () => {
    throw new Error("private detail");
  };
  core.install(first.win, broken.win, last.win);
  core.delayed(broken.win);
  await assertRejects(broken.open, Error, "NOT_READY");
  assertEquals(core.reports, [[
    "[FeatureHost] window restore tracking unavailable",
  ]]);
  const a = await first.open();
  const b = await last.open();
  assert(a.current && b.current);
  a.close();
  b.close();
});

for (const fault of ["closed", "partial"]) {
  Deno.test(
    "a failed load listener leaves later windows independent: " + fault,
    async () => {
      const core = await trackerStartup();
      const broken = core.window(), next = core.window();
      core.install();
      const add = broken.win.addEventListener.bind(broken.win);
      broken.win.addEventListener = (name, listener, options) => {
        if (name === "load") {
          if (fault === "closed") broken.win.closed = true;
          else add(name, listener, options);
          throw new Error("private detail");
        }
        add(name, listener, options);
      };
      broken.win.removeEventListener = () => {
        throw new Error("removal failed");
      };
      core.opened(broken.win);
      core.opened(next.win);
      broken.win.dispatchEvent(new Event("load"));
      next.win.dispatchEvent(new Event("load"));
      next.win.dispatchEvent(new Event("SSWindowStateBusy"));
      core.delayed(next.win);
      await assertRejects(
        broken.open,
        Error,
        fault === "closed" ? "UNAVAILABLE" : "NOT_READY",
      );
      assertEquals(core.reports, [[
        "[FeatureHost] window restore tracking unavailable",
      ]]);
      await assertRejects(next.open, Error, "NOT_READY");
      next.win.dispatchEvent(new Event("SSWindowStateReady"));
      const session = await next.open();
      assert(session.current);
      session.close();
    },
  );
}

Deno.test("failure to register the Core restore observer remains visible", async () => {
  const core = await trackerStartup();
  core.obs.addObserver = () => {
    throw new Error("observer service failed");
  };
  assertThrows(() => core.install(), Error, "observer service failed");
  assertEquals(core.reports, []);
});

Deno.test("passive Core restore observation cannot enable the tab session trial", async () => {
  const t = fixture(false);
  t.complete();
  const listener = t.win.addEventListener.bind(t.win);
  let count = 0;
  t.win.addEventListener = (key, callback, options) => {
    count++;
    listener(key, callback, options);
  };
  const passive = watchTabRestore(t.win);
  assert(passive.registered && passive.phase === "ready");
  assert(!isTabRestoreReady(t.win));
  await assertRejects(t.open, Error, "NOT_READY");
  t.win.dispatchEvent(new Event("SSWindowStateBusy"));
  trackTabRestore(t.win);
  assert(passive === watchTabRestore(t.win));
  assertEquals(count, 5);
  await assertRejects(t.open, Error, "NOT_READY");
  t.win.dispatchEvent(new Event("SSWindowStateReady"));
  const active = await t.open();
  assert(active.current && active.restoreEpoch === passive.epoch);
  t.win.dispatchEvent(new Event("unload"));
  assert(!passive.registered && passive.signal.aborted && !active.current);
});

Deno.test("tracking reserves the document before registration but admits only after it", async () => {
  const t = fixture(false);
  t.complete();
  const add = t.win.addEventListener.bind(t.win);
  const calls: string[] = [];
  let opening: Promise<unknown> | undefined;
  t.win.addEventListener = (name, listener, options) => {
    calls.push(name);
    add(name, listener, options);
    if (calls.length === 1) {
      trackTabRestore(t.win);
      opening = t.open();
    }
  };
  trackTabRestore(t.win);
  assert(opening);
  await assertRejects(() => opening!, Error, "NOT_READY");
  assertEquals(calls, [
    "SSWindowStateBusy",
    "SSWindowRestoring",
    "SSWindowStateReady",
    "unload",
    "pagehide",
  ]);
  const session = await t.open();
  assert(session.current);
  session.close();
});

Deno.test("a Busy captured during tracker setup survives until a real Ready", async () => {
  for (
    const stage of [
      "SSWindowStateBusy",
      "SSWindowRestoring",
      "SSWindowStateReady",
      "unload",
      "pagehide",
    ]
  ) {
    const t = fixture(false);
    t.complete();
    const add = t.win.addEventListener.bind(t.win);
    t.win.addEventListener = (name, listener, options) => {
      add(name, listener, options);
      if (name === stage) t.win.dispatchEvent(new Event("SSWindowStateBusy"));
    };
    trackTabRestore(t.win);
    t.win.addEventListener = add;
    await assertRejects(t.open, Error, "NOT_READY");
    t.win.dispatchEvent(new Event("SSWindowStateReady"));
    const session = await t.open();
    assert(session.current);
    session.close();
  }
});

function hideChrome(
  win: ReturnType<typeof fixture>["win"],
  target = win.document,
  trusted = true,
) {
  const event = new Event("pagehide");
  Object.defineProperty(event, "target", { value: target });
  if (trusted) Object.defineProperty(event, "isTrusted", { value: true });
  win.dispatchEvent(event);
}

Deno.test("only trusted pagehide on the tracked document releases its owned hides before unload", async () => {
  const t = fixture();
  const peer = fixture();
  t.complete();
  peer.complete();
  const session = await t.open();
  const other = await peer.open();
  const view = session.observe();
  session.apply(view.cursor, [view.tabs[1].ref]);
  assert(t.tabs[1].hidden);
  hideChrome(t.win, {});
  hideChrome(t.win, t.win.document, false);
  assert(session.current && isTabRestoreReady(t.win) && t.tabs[1].hidden);
  hideChrome(t.win);
  assert(!session.current && !isTabRestoreReady(t.win));
  assert(!t.tabs[1].hidden);
  assertThrows(() => session.apply(view.cursor, []), Error, "RETIRED");
  assertThrows(() => session.observe(), Error, "RETIRED");
  trackTabRestore(t.win);
  t.win.dispatchEvent(new Event("SSWindowStateReady"));
  await assertRejects(() => t.open(2), Error, "NOT_READY");
  assert(other.current && isTabRestoreReady(peer.win));
  other.close();
});

Deno.test("pagehide cancels pending admission before sticky startup results arrive", async () => {
  const t = fixture();
  const opening = t.open();
  hideChrome(t.win);
  t.complete();
  await assertRejects(() => opening, Error, "RETIRED");
  assert(!isTabRestoreReady(t.win));
  assert(!t.tabs[1].hidden);
});

Deno.test("a tracker retired during pagehide registration cannot be reactivated", async () => {
  for (const failure of ["registration", "pagehide"]) {
    const t = fixture(false);
    t.complete();
    const add = t.win.addEventListener.bind(t.win);
    const remove = t.win.removeEventListener.bind(t.win);
    const listeners = new Set<string>();
    t.win.removeEventListener = (name, listener, options) => {
      remove(name, listener, options);
      listeners.delete(name);
    };
    t.win.addEventListener = (name, listener, options) => {
      add(name, listener, options);
      listeners.add(name);
      if (name !== "pagehide") return;
      if (failure === "registration") throw new Error("after registration");
      hideChrome(t.win);
    };
    if (failure === "registration") {
      assertThrows(() => trackTabRestore(t.win), Error, "after registration");
    } else trackTabRestore(t.win);
    trackTabRestore(t.win);
    assertEquals([...listeners], []);
    assert(!isTabRestoreReady(t.win));
    await assertRejects(t.open, Error, "NOT_READY");
  }
});

Deno.test("unload before the pagehide listener is installed also removes the late listener", async () => {
  for (const throws of [false, true]) {
    const t = fixture(false);
    t.complete();
    const add = t.win.addEventListener.bind(t.win);
    const remove = t.win.removeEventListener.bind(t.win);
    const listeners = new Map<string, unknown>();
    t.win.addEventListener = (name, listener, options) => {
      if (name === "pagehide") t.win.dispatchEvent(new Event("unload"));
      add(name, listener, options);
      listeners.set(name, listener);
      if (throws && name === "pagehide") throw new Error("late add");
    };
    t.win.removeEventListener = (name, listener, options) => {
      remove(name, listener, options);
      if (listeners.get(name) === listener) listeners.delete(name);
    };
    if (throws) assertThrows(() => trackTabRestore(t.win), Error, "late add");
    else trackTabRestore(t.win);
    trackTabRestore(t.win);
    assertEquals([...listeners.keys()], []);
    assert(!isTabRestoreReady(t.win));
    await assertRejects(t.open, Error, "NOT_READY");
  }
});

Deno.test("failed tracking revokes partial listeners even when one removal fails", async () => {
  const t = fixture(false);
  t.complete();
  const add = t.win.addEventListener.bind(t.win);
  const remove = t.win.removeEventListener.bind(t.win);
  const installed: string[] = [];
  const removals: string[] = [];
  t.win.addEventListener = (name, listener, options) => {
    installed.push(name);
    add(name, listener, options);
    if (name === "unload") throw new Error("tracker registration");
  };
  t.win.removeEventListener = (name, listener, options) => {
    removals.push(name);
    if (name === "SSWindowStateReady") throw new Error("tracker removal");
    remove(name, listener, options);
  };
  assertThrows(() => trackTabRestore(t.win), Error, "tracker registration");
  assertEquals(removals.sort(), [
    "SSWindowRestoring",
    "SSWindowStateBusy",
    "SSWindowStateReady",
    "unload",
  ]);
  // The stale Ready listener is still attached. Neither it nor the later
  // delayed-startup hook can account for a Busy missed in the meantime.
  t.win.dispatchEvent(new Event("SSWindowStateReady"));
  trackTabRestore(t.win);
  assertEquals(installed.length, 4);
  await assertRejects(t.open, Error, "NOT_READY");
  const peer = fixture();
  peer.complete();
  const session = await peer.open();
  assert(session.current);
  session.close();
});

Deno.test("unload during tracker registration cannot revive a retired document", async () => {
  const t = fixture(false);
  t.complete();
  const add = t.win.addEventListener.bind(t.win);
  let installed = 0;
  t.win.addEventListener = (name, listener, options) => {
    installed++;
    add(name, listener, options);
    if (name === "unload") t.win.dispatchEvent(new Event("unload"));
  };
  trackTabRestore(t.win);
  trackTabRestore(t.win);
  assertEquals(installed, 4);
  t.win.addEventListener = add;
  await assertRejects(t.open, Error, "NOT_READY");
  t.win.document = {};
  for (const tab of t.tabs) tab.ownerDocument = t.win.document;
  trackTabRestore(t.win);
  const session = await t.open();
  assert(session.current);
  session.close();
});

Deno.test("an admission after Busy cannot read the window until its own Ready", async () => {
  const t = fixture(), peer = fixture();
  t.complete();
  peer.complete();
  trackTabRestore(t.win);
  trackTabRestore(peer.win);
  t.win.dispatchEvent(new Event("SSWindowStateBusy"));
  trackTabRestore(t.win);
  peer.win.dispatchEvent(new Event("SSWindowStateReady"));
  await assertRejects(() => t.open(), Error, "NOT_READY");
  const unaffected = await peer.open();
  const view = unaffected.observe();
  t.win.dispatchEvent(new Event("SSWindowStateReady"));
  const session = await t.open();
  assertEquals(session.observe().tabs.length, 2);
  assertEquals(unaffected.changes(view.cursor), []);
  session.close();
  unaffected.close();
});

Deno.test("a completed Busy/Ready invalidates only the original window's in-flight metadata decisions", async () => {
  const t = fixture(), peer = fixture();
  t.complete();
  peer.complete();
  const a = await t.open(), b = await peer.open();
  const epoch = a.restoreEpoch, other = b.restoreEpoch;
  t.win.dispatchEvent(new Event("SSWindowStateReady"));
  assertEquals(a.restoreEpoch, epoch);
  t.win.dispatchEvent(new Event("SSWindowStateBusy"));
  assert(!a.current);
  t.win.dispatchEvent(new Event("SSWindowStateReady"));
  assert(a.current && b.current);
  assert(a.restoreEpoch !== epoch);
  assertEquals(b.restoreEpoch, other);
  assertEquals(a.observe().tabs.length, 2);
  a.close();
  b.close();
});

Deno.test("replacement closes reads and writes before a session's own Restoring listener", async () => {
  const t = fixture(), peer = fixture();
  t.complete();
  peer.complete();
  const other = await peer.open();
  const peerView = other.observe();
  const errors: string[] = [];
  const live: boolean[] = [];
  let hides = 0;
  t.events.addEventListener("TabHide", () => hides++);
  t.win.addEventListener("SSWindowRestoring", () => {
    live.push(isTabRestoreReady(t.win), session.current);
    for (
      const operation of [
        () => session.changes(view.cursor),
        () => session.observe(),
        () => session.apply(view.cursor, [view.tabs[1].ref]),
      ]
    ) {
      try {
        operation();
      } catch (error) {
        errors.push((error as Error).message);
      }
    }
  });
  const session = await t.open();
  const view = session.observe();
  t.win.dispatchEvent(new Event("SSWindowRestoring"));
  assertEquals(live, [false, false]);
  assertEquals(errors, ["NOT_READY", "NOT_READY", "NOT_READY"]);
  assertEquals(hides, 0);
  assert(!t.tabs[1].hidden);
  assertThrows(() => session.changes(view.cursor), Error, "RETIRED");
  await assertRejects(t.open, Error, "NOT_READY");
  t.win.dispatchEvent(new Event("SSWindowStateReady"));
  await assertRejects(t.open, Error, "NOT_READY");
  t.win.dispatchEvent(new Event("SSWindowStateBusy"));
  await assertRejects(t.open, Error, "NOT_READY");
  assertEquals(other.changes(peerView.cursor), []);
  t.win.dispatchEvent(new Event("SSWindowStateReady"));
  const next = await t.open(2);
  assertEquals(next.restoreEpoch, 1);
  assert(next.current && other.current);
  assertThrows(() => session.observe(), Error, "RETIRED");
  next.close();
  other.close();
});

Deno.test("a replacement during Busy needs only Gecko's outer Ready", async () => {
  const t = fixture();
  t.complete();
  const session = await t.open();
  t.win.dispatchEvent(new Event("SSWindowStateBusy"));
  t.win.dispatchEvent(new Event("SSWindowRestoring"));
  await assertRejects(t.open, Error, "NOT_READY");
  t.win.dispatchEvent(new Event("SSWindowStateReady"));
  const next = await t.open(2);
  assert(next.current && !session.current && isTabRestoreReady(t.win));
  next.close();
});

Deno.test("an earlier Busy listener cannot reuse a live observation during dispatch", async () => {
  const t = fixture();
  t.complete();
  trackTabRestore(t.win);
  let current: boolean | undefined, error: unknown;
  t.win.addEventListener("SSWindowStateBusy", () => {
    current = session.current;
    try {
      session.observe();
    } catch (e) {
      error = e;
    }
  });
  const session = await t.open();
  const view = session.observe();
  t.win.dispatchEvent(new Event("SSWindowStateBusy"));
  assertEquals(current, false);
  assert(error instanceof Error && error.message === "NOT_READY");
  t.win.dispatchEvent(new Event("SSWindowStateReady"));
  assertThrows(() => session.changes(view.cursor), Error, "RESYNC_REQUIRED");
  assertEquals(session.observe().tabs.length, 2);
  session.close();
});

Deno.test("tab observation never admits partial windows, even on late or reversed delivery", async () => {
  for (const late of [false, true]) {
    const t = fixture();
    if (late) t.complete();
    const opening = t.open();
    if (!late) {
      t.restored.resolve();
      t.initialized.resolve();
      assertEquals(
        await Promise.race([opening, Promise.resolve("waiting")]),
        "waiting",
      );
      t.ready.resolve();
    }
    const s = await opening;
    const view = s.observe();
    assertEquals(view.tabs.length, 2);
    assert(view.tabs[0].selected && !view.tabs[1].selected);
    assertEquals(view.tabs[1].membership, t.tabs[1].membership);
    assert(!JSON.stringify(view).includes("ownerDocument"));
    t.events.dispatchEvent(new Event("TabMove"));
    const changes = s.changes(view.cursor);
    assertEquals(changes.length, 1);
    assertEquals(changes[0].event, "TabMove");
    assertThrows(
      () => s.apply(view.cursor, [view.tabs[1].ref]),
      Error,
      "STALE",
    );
    assert(!t.tabs[1].hidden);
    s.close();
  }
});

Deno.test("window close, restore replacement, private and bounded readiness reject admission", async () => {
  for (
    const failure of [
      "unload",
      "SSWindowStateBusy",
      "private",
      "cancel",
      "timeout",
    ]
  ) {
    const t = fixture();
    if (failure === "private") t.exclude();
    const p = t.open(1, failure === "timeout" ? 5 : 10000);
    if (failure === "cancel") t.controller.abort();
    else t.win.dispatchEvent(new Event(failure));
    await assertRejects(() => p);
    t.complete();
    assert(!t.tabs[1].hidden);
  }
});

function admissionTimer(
  win: ReturnType<typeof fixture>["win"],
  onClear: () => void,
) {
  let deliver: (() => void) | undefined;
  let clears = 0;
  win.setTimeout = new Proxy(win.setTimeout, {
    apply(_target, _receiver, args) {
      deliver = args[0];
      return 0;
    },
  });
  win.clearTimeout = (id) => {
    if (id === 0) clears++;
    onClear();
  };
  return {
    fire() {
      assert(deliver);
      deliver();
    },
    get clears() {
      return clears;
    },
  };
}

for (const fault of ["late", "reentrant", "throws"]) {
  Deno.test(
    "a cancelled admission timer cannot retire a live lease on " + fault,
    async () => {
      const t = await workspaceFixture();
      const timer = admissionTimer(t.win, () => {
        if (fault === "reentrant") timer.fire();
        if (fault === "throws") throw new Error("injected clear failure");
      });
      t.complete();
      const session = await t.admit();
      assertEquals(timer.clears, 1);
      const view = session.observe();
      session.apply(view.cursor, [view.tabs[1].ref]);
      assert(t.tabs[1].hidden);
      timer.fire();
      assert(session.current && t.tabs[1].hidden);
      assertEquals(t.observers.size, 3);
      session.close();
      assert(!t.tabs[1].hidden);
      t.assertDetached();
    },
  );
}

for (const cause of ["not ready", "expired", "aborted", "busy"]) {
  Deno.test("admission timer cleanup cannot mask " + cause, async () => {
    const t = await workspaceFixture();
    if (cause === "not ready") t.win.gBrowser.tabs = [];
    const timer = admissionTimer(t.win, () => {
      if (cause === "expired") t.expire();
      if (cause === "aborted") t.controller.abort();
      if (cause === "busy") t.win.dispatchEvent(new Event("SSWindowStateBusy"));
      throw new Error("injected clear failure");
    });
    t.complete();
    const waiting = cause === "busy" ? t.admit : t.open;
    const expected = cause === "busy" || cause === "not ready"
      ? "NOT_READY"
      : "RETIRED";
    await assertRejects(waiting, Error, expected);
    assertEquals(timer.clears, 1);
    timer.fire();
    t.assertDetached();
  });
}

for (
  const changed of [
    "window startup",
    "initialization",
    "all windows",
    "session store",
    "unreadable before",
    "unreadable after",
    "timer cleanup",
    "tab container",
    "late empty selection",
  ]
) {
  Deno.test(
    "tab readiness rejects a stale native source before taking a lease: " +
      changed,
    async () => {
      const t = fixture();
      const old = { ...t.win.SessionStore };
      const unresolved = new Promise<void>(() => {});
      const native = t.win.gBrowser;
      const timer = admissionTimer(t.win, () => {
        if (changed === "timer cleanup") t.win.gBrowser = { ...native };
        if (changed === "tab container") {
          native.tabContainer = new EventTarget();
        }
        if (changed === "late empty selection") {
          native.selectedTab = t.makeTab("absent");
        }
      });
      const unavailable = () =>
        Object.defineProperty(t.win.SessionStore, "promiseInitialized", {
          get() {
            throw new Error("failed to query the native store");
          },
        });
      if (changed === "unreadable before") unavailable();
      const opening = t.open();
      if (changed === "unreadable after") unavailable();
      if (changed === "window startup") {
        t.win.delayedStartupPromise = unresolved;
      }
      if (changed === "initialization") {
        t.win.SessionStore.promiseInitialized = unresolved;
      }
      if (changed === "all windows") {
        t.win.SessionStore.promiseAllWindowsRestored = unresolved;
      }
      if (changed === "session store") t.win.SessionStore = old;
      t.complete();
      try {
        await assertRejects(() => opening, Error, "NOT_READY");
        assertEquals(timer.clears, 1);
        t.win.gBrowser = native;
        native.selectedTab = t.tabs[0];
        native.tabContainer = t.events;
        t.win.delayedStartupPromise = t.ready.promise;
        t.win.SessionStore = old;
        Object.assign(t.win, { setTimeout, clearTimeout });
        const next = await t.open(2);
        const view = next.observe();
        t.emit("TabMove", t.tabs[1]);
        assertEquals(next.changes(view.cursor).length, 1);
        next.close();
      } finally {
        t.controller.abort();
      }
    },
  );
}

for (const changed of ["container", "store", "container during install"]) {
  Deno.test(
    "an observation stays bound to the native source that registered it: " +
      changed,
    async () => {
      const t = fixture();
      t.complete();
      const add = t.events.addEventListener.bind(t.events);
      const remove = t.events.removeEventListener.bind(t.events);
      const listeners = new Set<string>();
      let interrupt = changed === "container during install";
      t.events.addEventListener = (...args) => {
        const [name] = args;
        add(...args);
        listeners.add(name);
        if (interrupt && name === "TabMove") {
          t.win.gBrowser.tabContainer = new EventTarget();
        }
      };
      t.events.removeEventListener = (...args) => {
        remove(...args);
        listeners.delete(args[0]);
      };
      try {
        if (changed === "container during install") {
          await assertRejects(() => t.open(), Error, "RETIRED");
          assertEquals([...listeners], []);
          t.win.gBrowser.tabContainer = t.events;
          await assertRejects(() => t.open(), Error, "RETIRED");
          interrupt = false;
        } else {
          const session = await t.open();
          const first = session.observe();
          session.apply(first.cursor, [first.tabs[1].ref]);
          assert(t.tabs[1].hidden);
          const view = session.observe();
          const activeStore = t.win.SessionStore;
          if (changed === "container") {
            t.win.gBrowser.tabContainer = new EventTarget();
          } else {
            t.win.SessionStore = { ...activeStore };
          }
          assert(!session.current);
          t.win.gBrowser.tabContainer = t.events;
          t.win.SessionStore = activeStore;
          assert(!session.current && !t.tabs[1].hidden);
          assertThrows(() => session.changes(view.cursor), Error, "RETIRED");
          assert(!t.tabs[1].hidden);
          assertThrows(() => session.observe(), Error, "RETIRED");
        }
        assertEquals([...listeners], []);
        t.win.gBrowser.tabContainer = t.events;
        const next = await t.open(2);
        assert(next.current);
        next.close();
        assertEquals([...listeners], []);
      } finally {
        t.controller.abort();
      }
    },
  );
}

for (const source of ["window", "store", "restored"] as const) {
  for (const duringInstall of [true, false]) {
    Deno.test(`startup promise replacement retires tab operations: ${source}, install=${duringInstall}`, async () => {
      const t = fixture();
      t.complete();
      const native = { ...t.win.SessionStore };
      const waiting = new Promise<void>(() => {});
      const replace = () => {
        if (source === "window") t.win.delayedStartupPromise = waiting;
        else if (source === "store") {
          t.win.SessionStore.promiseInitialized = waiting;
        } else t.win.SessionStore.promiseAllWindowsRestored = waiting;
      };
      let interrupted = false;
      const add = t.events.addEventListener.bind(t.events);
      const remove = t.events.removeEventListener.bind(t.events);
      const installed = new Set<string>();
      t.events.addEventListener = (...args) => {
        add(...args);
        installed.add(args[0]);
        if (duringInstall && !interrupted && args[0] === "TabMove") {
          interrupted = true;
          replace();
        }
      };
      t.events.removeEventListener = (...args) => {
        remove(...args);
        installed.delete(args[0]);
      };
      try {
        if (duringInstall) {
          await assertRejects(() => t.open(), Error, "RETIRED");
          assert(interrupted);
        } else {
          const session = await t.open();
          const before = session.observe();
          replace();
          assertThrows(
            () => session.apply(before.cursor, [before.tabs[1].ref]),
            Error,
            "RETIRED",
          );
          assert(!session.current);
          assertThrows(() => session.observe(), Error, "RETIRED");
        }
        assertEquals([...installed], []);
        assert(!t.tabs[1].hidden);
        t.win.delayedStartupPromise = t.ready.promise;
        Object.assign(t.win.SessionStore, native);
        const next = await t.open(2);
        const current = next.observe();
        t.emit("TabMove", t.tabs[1]);
        assertEquals(next.changes(current.cursor).length, 1);
        next.close();
        assertEquals([...installed], []);
      } finally {
        t.controller.abort();
      }
    });
  }
}

Deno.test("an expired admission cannot contend for visibility before timer delivery", async () => {
  for (const deadline of [1, 60000]) {
    const t = fixture();
    t.complete();
    const live = await t.open();
    const view = live.observe();
    live.apply(view.cursor, [view.tabs[1].ref]);
    let clock = 42, ended = 0;
    const contender = openTabSession(t.win, {
      featureId: "late",
      epoch: crypto.randomUUID(),
      generation: 1,
    }, {
      uuid: crypto.randomUUID.bind(crypto),
      eligible: () => true,
      now: () => clock,
      onClose: () => ended++,
      signal: t.controller.signal,
      deadline,
    });
    clock += Math.min(deadline, 15000);
    await assertRejects(() => contender, Error, "RETIRED");
    assertEquals(ended, 1);
    assert(live.current && t.tabs[1].hidden);
    live.close();
    assert(!t.tabs[1].hidden);
  }
});

Deno.test("a Ready before timer delivery cannot extend the wait or grant a lease with an invalid clock", async () => {
  for (const elapsed of [9999, 10000, NaN, Infinity, -1]) {
    const t = fixture();
    trackTabRestore(t.win);
    t.win.dispatchEvent(new Event("SSWindowStateBusy"));
    t.complete();
    let clock = 123;
    const waiting = openTabSession(t.win, {
      featureId: "workspaces",
      epoch: crypto.randomUUID(),
      generation: 1,
    }, {
      uuid: () => crypto.randomUUID(),
      eligible: () => true,
      now: () => clock,
      waitForRestore: true,
      signal: t.controller.signal,
    });
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    clock += elapsed;
    t.win.dispatchEvent(new Event("SSWindowStateReady"));
    if (elapsed === 9999) {
      const lease = await waiting;
      assert(lease.current);
      lease.close();
    } else await assertRejects(() => waiting, Error, "RETIRED");
    const next = await t.open(2);
    assert(next.current);
    next.close();
  }
});

Deno.test("membership, window and generation fence all visibility writes and cleanup", async () => {
  const t = fixture();
  t.complete();
  const a = await t.open();
  const first = a.observe();
  const ref = first.tabs[1].ref;
  assertThrows(() => a.apply(first.cursor, [first.tabs[0].ref]));
  assertThrows(() => a.apply(first.cursor, [ref, ref]));
  t.tabs[1].membership = crypto.randomUUID();
  assertThrows(() => a.apply(first.cursor, [ref]), Error, "STALE");
  const current = a.observe();
  assertThrows(() => a.apply(first.cursor, []));
  a.apply(current.cursor, [current.tabs[1].ref]);
  assert(t.tabs[1].hidden);
  assertEquals(a.changes(current.cursor)[0].origin, "workspaces");
  a.close();
  assert(!t.tabs[1].hidden);
  const b = await t.open(2);
  const next = b.observe();
  assertThrows(() => b.apply(next.cursor, [ref]));
  assertThrows(() => a.apply(current.cursor, []));
  assert(!t.tabs[1].hidden);
  b.apply(next.cursor, [next.tabs[1].ref]);
  a.close();
  assert(t.tabs[1].hidden);
  t.tabs[1].extension = "other";
  b.close();
  assert(t.tabs[1].hidden, "never reveal a new extension owner's tab");
});

Deno.test("an empty queue cannot conceal a silent change to the observed tab", async (t) => {
  for (
    const field of [
      "membership",
      "identity",
      "ownership",
      "selection",
      "visibility",
      "replacement",
      "order",
      "pane",
      "sharing",
      "missing",
    ]
  ) {
    await t.step(field, async () => {
      const f = fixture();
      f.complete();
      const [first, tab] = f.tabs;
      const membership = tab.membership;
      const id = crypto.randomUUID();
      let token = id;
      const session = await f.open(
        1,
        10000,
        undefined,
        (candidate) => candidate === tab ? token : null,
      );
      try {
        const view = session.observe();
        assertEquals(session.changes(view.cursor), []);
        switch (field) {
          case "membership":
            tab.membership = crypto.randomUUID();
            break;
          case "identity":
            token = crypto.randomUUID();
            break;
          case "ownership":
            tab.extension = "other";
            break;
          case "selection":
            f.win.gBrowser.selectedTab = tab;
            break;
          case "visibility":
            tab.hidden = true;
            break;
          case "replacement":
            f.tabs[0] = f.makeTab(first.membership);
            break;
          case "order":
            f.tabs.reverse();
            break;
          case "pane":
            Object.assign(tab, { splitview: {} });
            break;
          case "sharing":
            tab.linkedBrowser._sharingState.webRTC.sharing = true;
            break;
          case "missing":
            f.tabs.pop();
            break;
        }
        assertThrows(
          () => session.changes(view.cursor),
          Error,
          "RESYNC_REQUIRED",
        );
        Object.assign(tab, {
          membership,
          extension: "",
          hidden: false,
          splitview: undefined,
        });
        f.win.gBrowser.selectedTab = first;
        tab.linkedBrowser._sharingState.webRTC.sharing = false;
        token = id;
        f.tabs.splice(0, f.tabs.length, first, tab);
        assertThrows(
          () => session.changes(view.cursor),
          Error,
          "RESYNC_REQUIRED",
        );
        assertThrows(
          () => session.apply(view.cursor, [view.tabs[1].ref]),
          Error,
          "RESYNC_REQUIRED",
        );
        assert(session.current && !tab.hidden);
        const fresh = session.observe();
        assertEquals(session.changes(fresh.cursor), []);
        session.apply(fresh.cursor, [fresh.tabs[1].ref]);
        assert(tab.hidden);
        assertEquals(
          session.changes(fresh.cursor).map((r: { event: string }) => r.event),
          ["TabHide"],
        );
      } finally {
        session.close();
      }
      assert(!tab.hidden);
    });
  }
});

Deno.test("checking for an empty queue cannot certify an interrupted read", async (t) => {
  for (
    const fault of [
      "retire",
      "restore",
      "read",
      "busy",
      "replacement",
      "notification",
    ]
  ) {
    await t.step(fault, async () => {
      const f = fixture();
      f.complete();
      const session = await f.open();
      try {
        const view = session.observe();
        const store = f.win.SessionStore;
        const read = store.getCustomTabValue;
        let called = false;
        store.getCustomTabValue = (tab) => {
          if (!called && tab === f.tabs[1]) {
            called = true;
            if (fault === "retire") session.close();
            if (fault === "restore") {
              f.win.dispatchEvent(new Event("SSWindowStateBusy"));
              f.win.dispatchEvent(new Event("SSWindowStateReady"));
            }
            if (fault === "read") throw new Error("SessionStore unavailable");
            if (fault === "busy") {
              assertThrows(() => session.changes(view.cursor), Error, "BUSY");
              assertThrows(() => session.observe(), Error, "BUSY");
              assertThrows(
                () => session.apply(view.cursor, [view.tabs[1].ref]),
                Error,
                "BUSY",
              );
              assert(!tab.hidden);
            }
            if (fault === "replacement") {
              f.tabs[0].membership = crypto.randomUUID();
            }
            if (fault === "notification") f.emit("TabMove", tab);
          }
          return read(tab);
        };
        if (fault === "busy") assertEquals(session.changes(view.cursor), []);
        else if (fault === "notification") {
          assertEquals(session.changes(view.cursor)[0].event, "TabMove");
        } else {
          assertThrows(
            () => session.changes(view.cursor),
            Error,
            fault === "retire" ? "RETIRED" : "RESYNC_REQUIRED",
          );
        }
        assert(called);
        if (fault !== "retire") {
          const fresh = session.observe();
          assertEquals(session.changes(fresh.cursor), []);
        }
      } finally {
        session.close();
      }
    });
  }
});

for (
  const fault of [
    "expired",
    "backward",
    "nonfinite event",
    "nonfinite read",
    "nested delivery",
    "read throws",
    "event throws",
    "retired during read",
  ]
) {
  Deno.test(
    "a broken tab notification clock cannot certify a partial stream: " + fault,
    async () => {
      const t = fixture();
      t.complete();
      let now = 40;
      let onClock: (() => void) | undefined;
      const session = await requestPolicy(
        t,
        "workspaces",
        ["workspaces"],
        t.controller.signal,
        () => {
          const run = onClock;
          onClock = undefined;
          run?.();
          return now;
        },
      );
      try {
        const first = session.observe();
        now = 50;
        t.emit("TabMove", t.tabs[0]);
        now = 60;
        assertEquals(session.changes(first.cursor).length, 1);
        const fail = () => {
          throw new Error("native failure details");
        };
        if (fault === "nonfinite event") now = NaN;
        if (fault === "event throws") onClock = fail;
        if (fault === "nested delivery") {
          onClock = () => t.emit("TabPinned", t.tabs[1]);
        }
        t.emit("TabSelect", t.tabs[1]);
        now = 70;
        if (fault === "nonfinite read") now = Infinity;
        if (fault === "backward") now = 59;
        if (fault === "expired") now = 30051;
        if (fault === "read throws") onClock = fail;
        if (fault === "retired during read") {
          onClock = () => t.controller.abort();
          assertThrows(() => session.changes(first.cursor), Error, "RETIRED");
          assert(!session.current);
          return;
        }
        assertThrows(
          () => session.changes(first.cursor),
          Error,
          "RESYNC_REQUIRED",
        );
        // Repairing the clock cannot resurrect an expired observation.
        now = 80;
        assertThrows(
          () => session.changes(first.cursor),
          Error,
          "RESYNC_REQUIRED",
        );
        assertThrows(
          () => session.apply(first.cursor, [first.tabs[1].ref]),
          Error,
          "RESYNC_REQUIRED",
        );
        assert(session.current && !t.tabs[1].hidden);
        const next = session.observe();
        t.emit("TabMove", t.tabs[0]);
        assertEquals(session.changes(next.cursor), [
          { event: "TabMove", revision: next.revision + 1, origin: "core" },
        ]);
      } finally {
        session.close();
      }
    },
  );
}

Deno.test("a clock callback replacing the observation cannot return events for the old cursor", async () => {
  const t = fixture();
  t.complete();
  let onClock: (() => void) | undefined;
  const s = await requestPolicy(
    t,
    "workspaces",
    ["workspaces"],
    t.controller.signal,
    () => {
      const run = onClock;
      onClock = undefined;
      run?.();
      return 100;
    },
  );
  try {
    const view = s.observe();
    t.emit("TabMove", t.tabs[0]);
    let fresh = "";
    onClock = () => {
      fresh = s.observe().cursor;
      t.emit("TabPinned", t.tabs[0]);
    };
    assertThrows(() => s.changes(view.cursor), Error, "RESYNC_REQUIRED");
    assertEquals(s.changes(fresh), [{
      event: "TabPinned",
      revision: view.revision + 2,
      origin: "core",
    }]);
  } finally {
    s.close();
  }
});

Deno.test("expired, overflowing or retired observations require resync", async () => {
  const t = fixture();
  t.complete();
  const s = await t.open();
  const previous = s.observe();
  for (let index = 0; index < 65; index++) {
    t.events.dispatchEvent(new Event("TabMove"));
  }
  assertThrows(() => s.changes(previous.cursor), Error, "RESYNC_REQUIRED");
  const current = s.observe();
  t.events.dispatchEvent(new Event("TabMove"));
  t.expire();
  assertThrows(() => s.changes(current.cursor), Error, "RESYNC_REQUIRED");
  const view = s.observe();
  s.apply(view.cursor, [view.tabs[1].ref]);
  t.win.dispatchEvent(new Event("SSWindowStateBusy"));
  assertThrows(() => s.observe());
  assertThrows(() => s.apply(view.cursor, []));
  assert(!t.tabs[1].hidden);
});

Deno.test("an observer loses authority on document or private-scope change", async () => {
  for (const change of ["document", "private", "controller"]) {
    const t = fixture();
    t.complete();
    const s = await t.open();
    const view = s.observe();
    if (change === "document") t.win.document = {};
    if (change === "private") t.exclude();
    if (change === "controller") t.controller.abort();
    assertThrows(() => s.apply(view.cursor, [view.tabs[1].ref]));
    assert(!t.tabs[1].hidden);
    s.close();
  }
});

Deno.test("a confirmed restored hide is released while changed ownership remains protected", async () => {
  const t = fixture();
  t.tabs[1].hidden = true;
  t.complete();
  const s = await t.open();
  const snapshot = s.observe();
  s.apply(snapshot.cursor, [snapshot.tabs[1].ref]);
  t.controller.abort();
  assert(!t.tabs[1].hidden);
  const w = fixture();
  w.complete();
  const b = await w.open();
  const next = b.observe();
  b.apply(next.cursor, [next.tabs[1].ref]);
  w.tabs[1].membership = crypto.randomUUID();
  b.close();
  assert(w.tabs[1].hidden);
});

for (
  const change of [
    "document",
    "private",
    "browser",
    "store",
    "other window",
    "pin",
    "split",
    "group",
    "closing",
    "history",
    "disconnected",
    "excluding view",
  ]
) {
  Deno.test(`cleanup cannot reveal a tab after a synchronous ${change} change in the ownership read`, async () => {
    const t = fixture();
    t.complete();
    const session = await t.open();
    const target = t.tabs[1];
    const view = session.observe();
    session.apply(view.cursor, [view.tabs[1].ref]);
    assert(target.hidden);
    const read = t.win.SessionStore.getCustomTabValue;
    let reads = 0, shows = 0;
    t.events.addEventListener("TabShow", () => shows++);
    t.win.SessionStore.getCustomTabValue = (tab) => {
      assert(tab === target);
      reads++;
      t.win.SessionStore.getCustomTabValue = read;
      switch (change) {
        case "document":
          t.win.document = {};
          break;
        case "private":
          t.exclude();
          break;
        case "browser":
          t.win.gBrowser = { ...t.win.gBrowser };
          break;
        case "store":
          t.win.SessionStore = { ...t.win.SessionStore };
          break;
        case "other window":
          tab.ownerDocument = {};
          break;
        case "pin":
          Object.assign(tab, { pinned: true });
          break;
        case "split":
          Object.assign(tab, { splitview: {} });
          break;
        case "group":
          Object.assign(tab, { group: {} });
          break;
        case "closing":
          Object.assign(tab, { closing: true });
          break;
        case "history":
          tab.hasAttribute = () => true;
          break;
        case "disconnected":
          tab.isConnected = false;
          break;
        case "excluding view":
          Object.assign(t.win, { FirefoxViewHandler: { tab } });
          break;
      }
      return read(tab);
    };
    session.close();
    assertEquals(reads, 1);
    assertEquals(shows, 0);
    assert(!session.current && target.hidden);
    assert(t.win.gBrowser.selectedTab === t.tabs[0]);
  });
}

for (const reason of ["close", "restore pause"]) {
  Deno.test(`a new owner during TabShow survives ${reason} without blocking other tabs`, async () => {
    const t = fixture();
    t.complete();
    const session = await t.open();
    const target = t.tabs[1];
    const view = session.observe();
    session.apply(view.cursor, [view.tabs[1].ref]);
    const show = t.win.gBrowser.showTab;
    let shows = 0;
    t.win.gBrowser.showTab = (tab) => {
      assert(tab === target && tab.hidden);
      shows++;
      tab.hidden = false;
      t.emit("TabShow", tab, true);
      t.win.gBrowser.hideTab(tab);
      tab.extension = "other";
    };
    if (reason === "restore pause") {
      t.win.dispatchEvent(new Event("SSWindowStateBusy"));
      t.win.dispatchEvent(new Event("SSWindowStateReady"));
      assert(session.current && !session.observe().tabs[1].mutable);
    }
    session.close();
    assertEquals(shows, 1);
    assert(!session.current && target.hidden && target.extension === "other");
    t.win.gBrowser.showTab = show;
    t.tabs.push(t.makeTab(crypto.randomUUID()));
    const next = await t.open(2);
    const fresh = next.observe();
    assert(!fresh.tabs[1].mutable && !fresh.tabs[1].hiddenByOwner);
    next.apply(fresh.cursor, [fresh.tabs[2].ref]);
    assert(t.tabs[2].hidden);
    next.close();
    assert(!t.tabs[2].hidden && target.hidden && target.extension === "other");
    assert(t.win.gBrowser.selectedTab === t.tabs[0]);
  });
}

for (const fault of ["missing", "wrong tab", "untrusted", "no owner"]) {
  Deno.test(`unproven visibility cleanup still blocks successors: ${fault}`, async () => {
    const t = fixture();
    t.complete();
    const session = await t.open();
    const target = t.tabs[1];
    const view = session.observe();
    session.apply(view.cursor, [view.tabs[1].ref]);
    t.win.gBrowser.showTab = (tab) => {
      if (fault !== "missing") {
        tab.hidden = false;
        t.emit(
          "TabShow",
          fault === "wrong tab" ? t.tabs[0] : tab,
          fault !== "untrusted",
        );
        t.win.gBrowser.hideTab(tab);
      }
      if (fault !== "no owner") tab.extension = "other";
    };
    assertThrows(() => session.close(), Error, "VISIBILITY_CLEANUP_FAILED");
    assert(target.hidden && !session.current);
    await assertRejects(() => t.open(2), Error, "visibility unavailable");
  });
}

Deno.test("visibility observations distinguish owned effects from unrelated hidden tabs", async () => {
  const t = fixture();
  const tab = t.tabs[1];
  tab.hidden = true;
  t.complete();
  const session = await t.open();
  const initial = session.observe();
  assertEquals(initial.tabs[1].hiddenByOwner, false);
  session.apply(initial.cursor, [initial.tabs[1].ref]);
  const claimed = session.observe();
  assertEquals(claimed.tabs[1].hiddenByOwner, true);
  assertEquals(initial.tabs[1].hiddenByOwner, false, "snapshot is immutable");
  tab.extension = "extension";
  assertEquals(session.observe().tabs[1].hiddenByOwner, false);
  tab.extension = "";
  tab.membership = crypto.randomUUID();
  assertEquals(session.observe().tabs[1].hiddenByOwner, false);
  session.close();
  assert(tab.hidden, "no reveal after transfer");
});

for (
  const stage of [
    "observed",
    "stop",
    "owner read",
    "native",
    "pause",
    "after move",
  ]
) {
  Deno.test(
    "a hide does not follow a replacement tab record at " + stage,
    async () => {
      const ids = new WeakMap<object, string>();
      const t = await workspaceFixture(
        undefined,
        true,
        (tab) => ids.get(tab) ?? null,
      );
      const member = t.tabs[1];
      ids.set(member, crypto.randomUUID());
      const peer = t.makeTab(member.membership);
      t.tabs.push(peer);
      ids.set(peer, crypto.randomUUID());
      t.complete();
      const s = await t.admit();
      const first = s.observe();
      s.apply(
        first.cursor,
        first.tabs.slice(1).map((row: { ref: string }) => row.ref),
      );
      const view = s.observe();
      assert(view.tabs[1].hiddenByOwner && view.tabs[2].hiddenByOwner);
      if (stage === "after move") {
        assert(
          s.moveMember(view.cursor, 1, view.tabs[1].ref, crypto.randomUUID()),
        );
      }
      const retained = member.membership;
      if (stage === "native") {
        const show = t.win.gBrowser.showTab;
        t.win.gBrowser.showTab = (
          tab,
          options?: { floorpCanApply?: () => boolean },
        ) => {
          if (tab === member) ids.set(tab, crypto.randomUUID());
          if (options?.floorpCanApply && !options.floorpCanApply()) return;
          show(tab);
        };
      } else if (stage === "owner read") {
        const read = t.win.SessionStore.getCustomTabValue;
        t.win.SessionStore.getCustomTabValue = (tab) => {
          const value = read(tab);
          if (tab === member) {
            ids.set(tab, crypto.randomUUID());
          }
          return value;
        };
      } else {
        ids.set(member, crypto.randomUUID());
      }
      if (stage === "observed") {
        const after = s.observe();
        assert(!after.tabs[1].hiddenByOwner && after.tabs[2].hiddenByOwner);
      }
      if (stage === "pause") {
        t.win.dispatchEvent(new Event("SSWindowStateBusy"));
      }
      t.disable();
      assert(
        !s.current && !peer.hidden,
        "the other owned hide is still released",
      );
      assert(
        member.hidden,
        "the previous owner cannot release a replacement record",
      );
      assertEquals(member.membership, retained);
      assertEquals(t.win.gBrowser.selectedTab, t.tabs[0]);
      t.assertDetached();
    },
  );
}

Deno.test("never expose malformed workspace annotations to an observation", async () => {
  const t = fixture();
  t.tabs[1].membership = "https://example.invalid/";
  t.complete();
  const s = await t.open();
  const view = s.observe();
  assertEquals(view.tabs[1].membership, null);
  assertThrows(() => s.apply(view.cursor, [view.tabs[1].ref]));
  s.close();
});

Deno.test("Ready during TabShow cannot publish or hide again inside a restore pause", async () => {
  const t = fixture();
  t.complete();
  const s = await t.open();
  const before = s.observe();
  s.apply(before.cursor, [before.tabs[1].ref]);
  let current = false, observed = false, shown = 0;
  t.events.addEventListener("TabShow", () => {
    if (++shown !== 1) return;
    t.win.dispatchEvent(new Event("SSWindowStateReady"));
    current = s.current;
    try {
      const nested = s.observe();
      observed = true;
      s.apply(nested.cursor, [nested.tabs[1].ref]);
    } catch {
      // No new observation may enter a previous observation's cleanup.
    }
  });
  t.win.dispatchEvent(new Event("SSWindowStateBusy"));
  assertEquals({ current, observed, shown }, {
    current: false,
    observed: false,
    shown: 1,
  });
  assert(s.current && !t.tabs[1].hidden);
  assertThrows(() => s.changes(before.cursor), Error, "RESYNC_REQUIRED");
  const view = s.observe();
  s.apply(view.cursor, [view.tabs[1].ref]);
  assert(t.tabs[1].hidden);
  s.close();
  assertEquals(shown, 2);
  assert(!t.tabs[1].hidden);
});

Deno.test("another Busy during a restore release cannot recursively recheck the same hide", async () => {
  const t = fixture();
  t.complete();
  const s = await t.open();
  const before = s.observe();
  s.apply(before.cursor, [before.tabs[1].ref]);
  let reads = 0;
  const read = t.win.SessionStore.getCustomTabValue;
  t.win.SessionStore.getCustomTabValue = (tab) => {
    if (++reads < 4) t.win.dispatchEvent(new Event("SSWindowStateBusy"));
    return read(tab);
  };
  t.win.dispatchEvent(new Event("SSWindowStateBusy"));
  assertEquals(reads, 1);
  assert(!s.current && !t.tabs[1].hidden);
  t.win.dispatchEvent(new Event("SSWindowStateReady"));
  assert(s.current);
  s.close();
});

Deno.test("a lazy tab restore invalidates the observation but only a whole window restore retires the lease", async () => {
  const t = fixture();
  t.complete();
  const s = await t.open();
  const before = s.observe();
  t.win.dispatchEvent(new Event("SSWindowStateBusy"));
  assertThrows(() => s.observe());
  assertThrows(() => s.apply(before.cursor, [before.tabs[1].ref]));
  t.win.dispatchEvent(new Event("SSWindowStateReady"));
  assert(s.current);
  assertThrows(() => s.changes(before.cursor), Error, "RESYNC_REQUIRED");
  const after = s.observe();
  s.apply(after.cursor, [after.tabs[1].ref]);
  assert(t.tabs[1].hidden);
  t.win.dispatchEvent(new Event("SSWindowRestoring"));
  assert(!s.current && !t.tabs[1].hidden);
  assertThrows(() => s.observe());
  assertThrows(() => s.apply(after.cursor, []));
});

Deno.test("a lazy restore finishing inside observation cannot publish an invalid cursor", async () => {
  const t = fixture();
  t.complete();
  const s = await t.open();
  const read = t.win.SessionStore.getCustomTabValue;
  t.win.SessionStore.getCustomTabValue = (tab) => {
    t.win.SessionStore.getCustomTabValue = read;
    t.win.dispatchEvent(new Event("SSWindowStateBusy"));
    t.win.dispatchEvent(new Event("SSWindowStateReady"));
    return read(tab);
  };
  assertThrows(() => s.observe(), Error, "RESYNC_REQUIRED");
  const fresh = s.observe();
  assertEquals(s.changes(fresh.cursor), []);
  assert(s.current);
  s.close();
});

for (const interrupt of ["restore", "observe"]) {
  Deno.test(`a synchronous ${interrupt} during visibility preflight invalidates the old cursor before hiding`, async () => {
    const t = fixture();
    t.complete();
    const session = await t.open();
    const original = session.observe();
    const read = t.win.SessionStore.getCustomTabValue;
    let hides = 0;
    let replacement: ReturnType<typeof session.observe> | undefined;
    t.events.addEventListener("TabHide", () => hides++);
    t.win.SessionStore.getCustomTabValue = (tab) => {
      if (tab === t.tabs[1]) {
        t.win.SessionStore.getCustomTabValue = read;
        if (interrupt === "restore") {
          t.win.dispatchEvent(new Event("SSWindowStateBusy"));
          t.win.dispatchEvent(new Event("SSWindowStateReady"));
        } else {
          replacement = session.observe();
        }
      }
      return read(tab);
    };
    try {
      const apply = () =>
        session.apply(original.cursor, [original.tabs[1].ref]);
      assertThrows(apply, Error, "RESYNC_REQUIRED");
      assertEquals(hides, 0);
      assert(session.current && !t.tabs[1].hidden);
      assertThrows(apply, Error, "RESYNC_REQUIRED");
      const fresh = replacement ?? session.observe();
      assert(fresh.cursor !== original.cursor);
      assertEquals(session.changes(fresh.cursor), []);
      session.apply(fresh.cursor, [fresh.tabs[1].ref]);
      assert(t.tabs[1].hidden);
      assertEquals(hides, 1);
    } finally {
      session.close();
    }
    assert(!t.tabs[1].hidden);
  });
}

for (
  const change of [
    "identity",
    "membership",
    "selection",
    "order",
    "hidden",
    "removed",
    "split",
    "extension",
    "sharing",
    "pinned",
  ]
) {
  Deno.test(
    "a later identity lookup changes an earlier tab without a tab event: " +
      change,
    async () => {
      const t = fixture();
      t.complete();
      const [first, last] = t.tabs;
      let id = change === "identity" ? crypto.randomUUID() : null;
      let armed = false;
      const session = await t.open(1, 10000, undefined, (tab) => {
        if (armed && tab === last) {
          armed = false;
          switch (change) {
            case "identity":
              id = crypto.randomUUID();
              break;
            case "membership":
              first.membership = crypto.randomUUID();
              break;
            case "selection":
              t.win.gBrowser.selectedTab = last;
              break;
            case "order":
              t.tabs.reverse();
              break;
            case "hidden":
              first.hidden = true;
              break;
            case "removed":
              t.tabs.shift();
              t.win.gBrowser.selectedTab = last;
              break;
            case "split":
              Object.assign(first, { splitview: { tabs: [first, last] } });
              break;
            case "extension":
              first.extension = "peer";
              break;
            case "sharing":
              first.linkedBrowser._sharingState.webRTC.sharing = true;
              break;
            case "pinned":
              Object.assign(first, { pinned: true });
              break;
          }
        }
        return tab === first ? id : null;
      });
      try {
        const before = session.observe();
        armed = true;
        assertThrows(() => session.observe(), Error, "RESYNC_REQUIRED");
        assert(!armed && session.current);
        assertThrows(
          () => session.changes(before.cursor),
          Error,
          "RESYNC_REQUIRED",
        );
        const fresh = session.observe();
        assertEquals(fresh.tabs.length, t.tabs.length);
        if (change === "identity") assertEquals(fresh.tabs[0].persistentId, id);
        if (["extension", "sharing", "pinned", "split"].includes(change)) {
          assertEquals(fresh.tabs[0].mutable, false);
        }
        assertEquals(
          fresh.tabs.filter((row: { selected: boolean }) => row.selected)
            .length,
          1,
        );
        for (const [i, tab] of t.tabs.entries()) {
          const row = fresh.tabs[i];
          assertEquals(row.membership, tab.membership);
          assertEquals(row.selected, tab === t.win.gBrowser.selectedTab);
          assertEquals(row.hidden, tab.hidden);
        }
        assertEquals(session.changes(fresh.cursor), []);
      } finally {
        session.close();
      }
    },
  );
}

Deno.test("a nested snapshot cannot advance the baseline of an unfinished read", async () => {
  const t = fixture();
  t.complete();
  const s = await t.open();
  const read = t.win.SessionStore.getCustomTabValue;
  let rejection;
  t.win.SessionStore.getCustomTabValue = (tab) => {
    t.win.SessionStore.getCustomTabValue = read;
    t.emit("TabMove", tab);
    try {
      s.observe();
    } catch (error) {
      rejection = (error as Error).message;
    }
    return read(tab);
  };
  assertThrows(() => s.observe(), Error, "RESYNC_REQUIRED");
  assertEquals(rejection, "BUSY");
  const fresh = s.observe();
  assertEquals(fresh.revision, 1);
  assertEquals(s.changes(fresh.cursor), []);
  s.close();
});

Deno.test("visibility commits require exactly one matching native notification per mutation", async () => {
  for (const fault of ["missing", "target", "type", "duplicate", "move"]) {
    const t = fixture();
    t.tabs.push(t.makeTab(crypto.randomUUID()));
    t.complete();
    const s = await t.open();
    const view = s.observe();
    let writes = 0;
    let origins: string[] = [];
    t.win.gBrowser.hideTab = (tab) => {
      writes++;
      tab.hidden = true;
      if (fault === "target") t.emit("TabHide", t.tabs[2]);
      if (fault === "type") t.emit("TabMove", tab);
      if (fault === "duplicate" || fault === "move") {
        t.emit("TabHide", tab);
        t.emit(fault === "duplicate" ? "TabHide" : "TabMove", tab);
      }
      origins = s.changes(view.cursor).map((event: { origin: string }) =>
        event.origin
      );
    };
    assertThrows(
      () => s.apply(view.cursor, [view.tabs[1].ref, view.tabs[2].ref]),
      Error,
      "STALE",
    );
    assertEquals(writes, 1);
    assertEquals(
      origins,
      fault === "missing"
        ? []
        : fault === "target" || fault === "type"
        ? ["core"]
        : ["workspaces", "core"],
    );
    assert(!s.current && t.tabs.every((tab) => !tab.hidden));
  }
});

Deno.test("the last ownership read cannot authorize a retired visibility write", async () => {
  for (const hide of [true, false]) {
    const t = fixture();
    t.complete();
    const s = await t.open();
    const target = t.tabs[1];
    target.hidden = !hide;
    const view = s.observe();
    const selected = t.win.gBrowser.selectedTab;
    let reads = 0, writes = 0;
    for (const event of ["TabShow", "TabHide"]) {
      t.events.addEventListener(event, () => writes++);
    }
    t.win.SessionStore.getCustomTabValue = (tab) => {
      if (tab === target && ++reads === 2) t.controller.abort();
      return tab.extension;
    };
    const keys = [view.tabs[1].ref];
    assertThrows(
      () => s.apply(view.cursor, hide ? keys : [], hide ? [] : keys),
      Error,
      "RETIRED",
    );
    assertEquals(reads, 2);
    assertEquals(writes, 0);
    assertEquals(target.hidden, !hide);
    assert(!s.current && t.win.gBrowser.selectedTab === selected);
  }
});

Deno.test("a change during the final ownership read prevents a stale action before TabHide", async () => {
  const t = fixture();
  t.complete();
  const s = await t.open();
  const view = s.observe();
  let reads = 0, writes = 0;
  t.events.addEventListener("TabHide", () => writes++);
  t.win.SessionStore.getCustomTabValue = (tab) => {
    if (tab === t.tabs[1] && ++reads === 2) t.emit("TabMove", t.tabs[0]);
    return tab.extension;
  };
  assertThrows(() => s.apply(view.cursor, [view.tabs[1].ref]), Error, "STALE");
  assertEquals(writes, 0);
  assert(!t.tabs[1].hidden && !s.current);
});

for (
  const change of [
    "membership before hide",
    "membership before show",
    "foreign hide",
  ]
) {
  Deno.test(`the final read cannot override a silent ${change}`, async () => {
    const t = fixture();
    t.complete();
    const target = t.tabs[1];
    const selected = t.win.gBrowser.selectedTab;
    const hide = change === "membership before hide";
    const foreign = change === "foreign hide";
    const next = foreign ? target.membership : crypto.randomUUID();
    target.hidden = !hide;
    let armed = false, reads = 0, writes = 0;
    const session = await t.open(1, 10000, undefined, (tab) => {
      if (armed && foreign && tab === target && ++reads === 2) {
        target.extension = "other";
      }
      return null;
    });
    const view = session.observe();
    t.win.SessionStore.getCustomTabValue = (tab) => {
      if (!foreign && tab === target && ++reads === 2) target.membership = next;
      return tab.extension;
    };
    for (const event of ["TabShow", "TabHide"]) {
      t.events.addEventListener(event, () => writes++);
    }
    const keys = [view.tabs[1].ref];
    armed = true;
    assertThrows(
      () => session.apply(view.cursor, hide ? keys : [], hide ? [] : keys),
      Error,
      "STALE",
    );
    assertEquals(writes, 0);
    assertEquals(reads, 2);
    assertEquals(target.membership, next);
    assertEquals(target.extension, foreign ? "other" : "");
    assertEquals(target.hidden, !hide);
    assert(!session.current && t.win.gBrowser.selectedTab === selected);
  });
}

Deno.test("a final native callback cannot silently change an earlier tab's state", async () => {
  const t = fixture();
  t.tabs.push(t.makeTab(crypto.randomUUID()));
  t.complete();
  const s = await t.open();
  const view = s.observe();
  const hide = t.win.gBrowser.hideTab;
  t.win.gBrowser.hideTab = (tab) => {
    hide(tab);
    if (tab === t.tabs[2]) t.tabs[1].extension = "other";
  };
  assertThrows(
    () => s.apply(view.cursor, [view.tabs[1].ref, view.tabs[2].ref]),
    Error,
    "STALE",
  );
  assert(!s.current && t.tabs[1].hidden && !t.tabs[2].hidden);
});

Deno.test("WebRTC sharing tabs cannot be hidden before or after observation", async () => {
  const t = fixture();
  t.complete();
  const s = await t.open();
  const before = s.observe();
  t.tabs[1].linkedBrowser._sharingState.webRTC.sharing = true;
  assertThrows(
    () => s.apply(before.cursor, [before.tabs[1].ref]),
    Error,
    "STALE",
  );
  const view = s.observe();
  assert(!view.tabs[1].mutable);
  assertThrows(() => s.apply(view.cursor, [view.tabs[1].ref]), Error, "DENIED");
  assert(!t.tabs[1].hidden && s.current);
  s.close();
});

// Keep the real Core session and adapter, substituting Gecko globals and
// admission predicates in a fixture-local scope.
async function workspaceBinding() {
  const source = await Deno.readTextFile(
    new URL(
      "../../browser-features/modules/modules/feature-host/WorkspaceTabSession.sys.mts",
      import.meta.url,
    ),
  );
  const { bind } = await import(
    "data:application/typescript," +
      encodeURIComponent(
        `export function bind(detachTabListeners, Services, openTabSession, isEligibleFeatureWindow, lookup) {
        const featureRecovery = { blocked: false };
        const Components = { utils: { isESModuleLoaded: () => !!lookup } };
        const ChromeUtils = { importESModule: () => ({createTabIdentityReader:()=>lookup}) };
        ${
          source.replace(/^import .*;$/gm, "")
            .replaceAll("import.meta.env.MODE", '"test"')
            .replace("export async function", "async function")
        }
        return admitWorkspaceTabs;
      }`,
      )
  );
  return bind.bind(undefined, detachTabListeners);
}

async function workspaceFixture(
  fault?: string,
  tracking = true,
  lookup?: (tab: object) => string | null,
) {
  const bind = await workspaceBinding();
  const t = fixture(tracking);
  const win = Object.assign(t.win, { performance, private: false });
  function fail(name: string) {
    if (name !== fault) return;
    fault = undefined;
    throw new Error("injected " + name);
  }
  const listeners = [win, t.events, t.controller.signal].map(
    (target: EventTarget) => {
      const entries = new Map<string, Set<unknown>>();
      const add = target.addEventListener.bind(target);
      const remove = target.removeEventListener.bind(target);
      target.addEventListener = (name, fn, options) => {
        if (fault === "cancel during " + name) {
          fault = undefined;
          t.controller.abort();
        }
        add(name, fn, options);
        if (!entries.has(name)) entries.set(name, new Set());
        entries.get(name)!.add(fn);
        fail(name);
      };
      target.removeEventListener = (name, fn, options) => {
        fail("before remove " + name);
        remove(name, fn, options);
        entries.get(name)?.delete(fn);
        fail("remove " + name);
      };
      return () =>
        [...entries.keys()].filter((name) => entries.get(name)!.size);
    },
  );
  win.setTimeout = new Proxy(setTimeout, {
    apply(target, receiver, args) {
      fail("timer");
      return Reflect.apply(target, receiver, args);
    },
  });
  const observers = new Map<string, () => void>();
  let enabled = true;
  let mode: string | null = "test";
  let onRead: (() => void) | undefined;
  const admit = bind(
    {
      uuid: { generateUUID: () => crypto.randomUUID() },
      prefs: {
        getStringPref(name: string) {
          assertEquals(name, "nora.startup.mode");
          if (mode === null) throw new Error("unreadable startup mode");
          return mode;
        },
        getBoolPref(name: string) {
          const current = enabled;
          if (name === "floorp.workspaces.enabled") {
            const notify = onRead;
            onRead = undefined;
            notify?.();
          }
          return current;
        },
        addObserver(name: string, changed: () => void) {
          fail("before " + name);
          if (fault === "cancel during " + name) {
            fault = undefined;
            t.controller.abort();
          }
          assert(!observers.has(name));
          observers.set(name, changed);
          fail(name);
        },
        removeObserver(name: string, changed: () => void) {
          if (observers.get(name) !== changed) {
            throw new Error("not registered");
          }
          if (fault === "retain " + name) {
            throw new Error("observer still retained");
          }
          fail("before remove " + name);
          observers.delete(name);
          fail("remove " + name);
        },
      },
    },
    openTabSession,
    () => !win.private,
    lookup,
  );
  return {
    ...t,
    win,
    observers,
    admit: () => admit(win, t.controller.signal),
    onNextRead(fn: () => void) {
      onRead = fn;
    },
    setMode(value: string | null, notify = true) {
      mode = value;
      if (notify) observers.get("nora.startup.mode")?.();
    },
    disable() {
      enabled = false;
      observers.get("floorp.workspaces.enabled")!();
    },
    assertDetached() {
      assertEquals([...observers.keys()], []);
      assertEquals(listeners.map((registered) => registered()), [[], [], []]);
    },
  };
}

const lastShown = "floorpWorkspaceLastShowId";

async function markerFixture() {
  const ids = new Map<object, string>();
  const t = await workspaceFixture(
    undefined,
    true,
    (tab) => ids.get(tab) ?? null,
  );
  const [selected, previous] = t.tabs;
  const workspace = selected.membership;
  const markers = new Map<object, string>([[previous, workspace]]);
  const writes: string[] = [];
  for (const [i, tab] of t.tabs.entries()) {
    ids.set(tab, crypto.randomUUID());
    const read = tab.getAttribute.bind(tab);
    Object.assign(tab, {
      getAttribute(key: string) {
        return key === lastShown ? markers.get(tab) ?? null : read(key);
      },
      setAttribute(key: string, id: string) {
        assertEquals(key, lastShown);
        assertEquals(id, workspace);
        markers.set(tab, id);
        writes.push("set " + i);
      },
      removeAttribute(key: string) {
        assertEquals(key, lastShown);
        markers.delete(tab);
        writes.push("remove " + i);
      },
    });
  }
  t.complete();
  const session = await t.admit();
  const view = session.observe();
  const record = (
    index = 0,
    action = "switch",
    id = workspace,
    ref = view.tabs[index].ref,
  ) => session.recordLastShown(view.cursor, index, ref, id, action);
  return {
    ...t,
    ids,
    selected,
    previous,
    workspace,
    markers,
    writes,
    session,
    view,
    record,
  };
}

Deno.test("Core only moves the last-show marker from this workspace to its observed selection", async () => {
  const t = await markerFixture();
  try {
    const { session, record, view, workspace, writes } = t;
    assert(!record(1, "switch"));
    assert(!record(0, "forget"));
    assert(!record(0, "refresh", t.previous.membership));
    assert(!record(1, "forget", workspace, view.tabs[0].ref));
    assert(!record(0, "invalid"));
    assert(!record(0, "switch", "{" + workspace + "}"));
    assertEquals(writes, []);
    assertEquals(record(1, "forget"), { revision: 1, durability: "memory" });
    assert(!record(1, "forget"));
    assertEquals(record(0, "refresh"), { revision: 2, durability: "memory" });
    assert(!record());
    assertEquals(writes, ["remove 1", "set 0"]);
    assertThrows(() => session.changes(view.cursor), Error, "RESYNC_REQUIRED");
    const current = session.observe();
    assertThrows(() => record(), Error, "RESYNC_REQUIRED");
    t.markers.set(t.selected, t.previous.membership);
    assert(
      !session.recordLastShown(
        current.cursor,
        0,
        current.tabs[0].ref,
        workspace,
        "switch",
      ),
    );
    const fresh = session.observe();
    assert(
      !session.recordLastShown(
        fresh.cursor,
        0,
        fresh.tabs[0].ref,
        workspace,
        "refresh",
      ),
    );
    assertEquals(writes, ["remove 1", "set 0"]);
    assert(
      session.recordLastShown(
        fresh.cursor,
        0,
        fresh.tabs[0].ref,
        workspace,
        "switch",
      ),
    );
    assertEquals(writes, ["remove 1", "set 0", "set 0"]);
  } finally {
    t.session.close();
    t.assertDetached();
  }
});

for (
  const fault of [
    "wrong window",
    "old generation",
    "retired",
    "private",
    "no grant",
    "new selection",
    "membership",
    "other marker",
    "new identity",
    "old identity",
    "restore",
    "on-read stop",
    "on-read select",
    "on-read identity",
  ]
) {
  Deno.test(
    "last-show changes require the exact live selection and marker: " + fault,
    async () => {
      const t = await markerFixture();
      const { session, selected, previous, record, view, workspace, writes } =
        t;
      let other: typeof session | undefined;
      try {
        if (fault === "wrong window") {
          const peer = await markerFixture();
          other = peer.session;
          other.observe();
          assertThrows(
            () =>
              other.recordLastShown(
                view.cursor,
                1,
                view.tabs[1].ref,
                workspace,
                "forget",
              ),
            Error,
            "RESYNC_REQUIRED",
          );
          assertEquals(peer.writes, []);
          return;
        }
        if (fault === "old generation") {
          session.close();
          other = await t.admit();
          other.observe();
          assertThrows(
            () =>
              other.recordLastShown(
                view.cursor,
                1,
                view.tabs[1].ref,
                workspace,
                "forget",
              ),
            Error,
            "RESYNC_REQUIRED",
          );
        }
        if (fault === "retired") session.close();
        if (fault === "private") t.win.private = true;
        if (fault === "no grant") t.setMode("production", false);
        if (fault === "new selection") t.win.gBrowser.selectedTab = previous;
        if (fault === "membership") selected.membership = previous.membership;
        if (fault === "other marker") {
          t.markers.set(previous, previous.membership);
        }
        if (fault === "new identity") t.ids.set(selected, crypto.randomUUID());
        if (fault === "old identity") t.ids.set(previous, crypto.randomUUID());
        if (fault === "restore") {
          t.win.dispatchEvent(new Event("SSWindowStateBusy"));
        }
        if (fault.startsWith("on-read ")) {
          const read = previous.getAttribute;
          previous.getAttribute = (key) => {
            const value = read(key);
            if (key === lastShown) {
              if (fault === "on-read stop") session.close();
              if (fault === "on-read select") {
                t.win.gBrowser.selectedTab = previous;
              }
              if (fault === "on-read identity") {
                t.ids.set(selected, crypto.randomUUID());
              }
            }
            return value;
          };
        }
        if (
          ["old generation", "retired", "private", "no grant", "on-read stop"]
            .includes(fault)
        ) {
          assertThrows(() => record(1, "forget"), Error, "RETIRED");
        } else if (fault === "restore") {
          assertThrows(() => record(1, "forget"), Error, "NOT_READY");
        } else {
          assert(!record(1, "forget"));
        }
        assertEquals(writes, []);
      } finally {
        other?.close();
        session.close();
        t.assertDetached();
      }
    },
  );
}

for (
  const fault of [
    "stop on lookup",
    "replace on lookup",
    "retire on write",
    "native throw",
    "redirect",
    "reenter",
  ]
) {
  Deno.test("last-show transition fences a " + fault, async () => {
    const t = await markerFixture();
    const { ids, session, selected, previous, markers, record, writes, view } =
      t;
    try {
      assert(!("lastShown" in view.tabs[1]));
      assertEquals(view.tabs[0].persistentId, null);
      if (fault.endsWith("lookup")) {
        const get = ids.get.bind(ids);
        ids.get = (tab: object) => {
          if (tab === previous) {
            if (fault === "stop on lookup") session.close();
            else markers.set(previous, previous.membership);
          }
          return get(tab);
        };
        if (fault === "stop on lookup") {
          assertThrows(() => record(1, "forget"), Error, "RETIRED");
        } else assert(!record(1, "forget"));
        assertEquals(writes, []);
        return;
      }
      const replacement = crypto.randomUUID();
      let nested: unknown;
      const set = selected.setAttribute;
      selected.setAttribute = (key: string, id: string) => {
        set(key, id);
        if (fault === "retire on write") session.close();
        if (fault === "native throw") throw new Error("native failure");
        if (fault === "redirect") markers.set(selected, replacement);
        if (fault === "reenter") nested = record(1, "forget");
      };
      if (fault === "reenter") {
        assert(record());
        assertEquals(nested, false);
      } else {
        assertThrows(() => record(), Error, "WRITE_OUTCOME_UNKNOWN");
        assertThrows(
          () => record(),
          Error,
          fault === "retire on write" ? "RETIRED" : "RESYNC_REQUIRED",
        );
      }
      assertEquals(writes, ["set 0"]);
      assertEquals(
        markers.get(selected),
        fault === "redirect" ? replacement : t.workspace,
      );
    } finally {
      session.close();
      t.assertDetached();
    }
  });
}

for (
  const change of [
    "none",
    "membership",
    "marker",
    "selection",
    "identity",
    "event",
  ]
) {
  Deno.test(
    "refresh shares only the confirmed marker change with visibility: " +
      change,
    async () => {
      const t = await markerFixture();
      try {
        const { session, view, record, selected, previous, writes, workspace } =
          t;
        assert(record(1, "forget"));
        assert(record(0, "refresh"));
        const apply = () => session.apply(view.cursor, [view.tabs[1].ref]);
        if (change === "membership") previous.membership = workspace;
        if (change === "marker") t.markers.delete(selected);
        if (change === "selection") t.win.gBrowser.selectedTab = previous;
        if (change === "identity") t.ids.set(previous, crypto.randomUUID());
        if (change === "event") t.emit("TabMove", previous);
        if (change === "none") {
          assertEquals(apply(), { revision: 3, durability: "memory" });
          assert(previous.hidden);
        } else {
          assertThrows(apply, Error, "STALE");
          assert(!previous.hidden);
        }
        assertEquals(writes, ["remove 1", "set 0"]);
      } finally {
        t.session.close();
        t.assertDetached();
      }
    },
  );
}

for (
  const stage of ["before", "target read", "lookup", "membership", "control"]
) {
  Deno.test(
    "forget preserves a newer last-show choice during " + stage,
    async () => {
      const t = await markerFixture();
      const { markers, previous, selected, session, ids, writes, record } = t;
      const later = previous.membership;
      const target = stage === "membership" ? previous : selected;
      let changed = false;
      const replace = () => {
        if (changed) return;
        changed = true;
        markers.set(target, later);
      };
      try {
        if (stage === "before") replace();
        const read = previous.getAttribute;
        previous.getAttribute = (key) => {
          const value = read(key);
          if (stage === "target read" && key === lastShown) replace();
          if (stage === "membership" && key === "floorpWorkspaceId") replace();
          return value;
        };
        const identity = ids.get.bind(ids);
        ids.get = (tab: object) => {
          if (stage === "lookup" && tab === previous) replace();
          return identity(tab);
        };
        const result = record(1, "forget");
        if (stage === "control") {
          assert(result);
          assertEquals(writes, ["remove 1"]);
          assert(!markers.has(previous));
        } else {
          assert(changed);
          assert(!result);
          assertEquals(writes, []);
          assertEquals(markers.get(target), later);
          if (target === selected) {
            assertEquals(markers.get(previous), t.workspace);
          }
        }
      } finally {
        session.close();
        t.assertDetached();
      }
    },
  );
}

Deno.test("a concurrent selection during last-show removal invalidates the view without rolling back", async () => {
  const t = await markerFixture();
  const { markers, previous, selected, session, writes, record, view } = t;
  try {
    const { removeAttribute } = previous as typeof previous & {
      removeAttribute(key: string): void;
    };
    Object.assign(previous, {
      removeAttribute(key: string) {
        removeAttribute.call(previous, key);
        markers.set(selected, previous.membership);
      },
    });
    assertThrows(() => record(1, "forget"), Error, "WRITE_OUTCOME_UNKNOWN");
    assertThrows(() => record(1, "forget"), Error, "RESYNC_REQUIRED");
    assertThrows(() => record(0, "switch"), Error, "RESYNC_REQUIRED");
    assertThrows(() => session.changes(view.cursor), Error, "RESYNC_REQUIRED");
    const fresh = session.observe();
    assert(
      !session.recordLastShown(
        fresh.cursor,
        0,
        fresh.tabs[0].ref,
        t.workspace,
        "refresh",
      ),
    );
    assertEquals(writes, ["remove 1"]);
    assertEquals(markers.get(selected), previous.membership);
    assert(!markers.has(previous));
  } finally {
    session.close();
    t.assertDetached();
  }
});

Deno.test("a selected tab with an unreadable last-show hint cannot erase a prior choice", async () => {
  const t = await markerFixture();
  const { markers, previous, selected, session, writes, workspace } = t;
  try {
    markers.set(selected, "unknown");
    const view = session.observe();
    assert(
      !session.recordLastShown(
        view.cursor,
        1,
        view.tabs[1].ref,
        workspace,
        "forget",
      ),
    );
    assertEquals(writes, []);
    assertEquals(markers.get(selected), "unknown");
    assertEquals(markers.get(previous), workspace);
  } finally {
    session.close();
    t.assertDetached();
  }
});

for (const phase of ["observe", "changes", "unchanged"]) {
  Deno.test(
    "a silent marker change while checking a workspace snapshot: " + phase,
    async () => {
      const t = await markerFixture();
      const { markers, previous, session, writes, workspace, view, selected } =
        t;
      try {
        const read = previous.getAttribute;
        let count = 0;
        previous.getAttribute = (key) => {
          const value = read(key);
          if (
            key === "floorpWorkspaceId" &&
            ++count === (phase === "observe" ? 2 : 1) && phase !== "unchanged"
          ) {
            markers.set(previous, previous.membership);
          }
          return value;
        };
        if (phase === "unchanged") {
          assertEquals(session.changes(view.cursor), []);
          assertEquals(markers.get(previous), workspace);
        } else {
          const check = phase === "observe"
            ? () => session.observe()
            : () => session.changes(view.cursor);
          assertThrows(check, Error, "RESYNC_REQUIRED");
          assertEquals(markers.get(previous), previous.membership);
          assertThrows(
            () => session.changes(view.cursor),
            Error,
            "RESYNC_REQUIRED",
          );
        }
        assert(!markers.has(selected));
        assertEquals(writes, []);
        const fresh = session.observe();
        assertEquals(session.changes(fresh.cursor), []);
        assert(!("lastShown" in fresh.tabs[1]));
      } finally {
        session.close();
        t.assertDetached();
      }
    },
  );
}

Deno.test("a generic visibility grant cannot write workspace last-show annotations", async () => {
  const t = fixture();
  t.complete();
  const session = await t.open();
  try {
    const view = session.observe();
    assert(
      !session.recordLastShown(
        view.cursor,
        0,
        view.tabs[0].ref,
        t.tabs[0].membership,
        "switch",
      ),
    );
  } finally {
    session.close();
  }
});

Deno.test("Workspaces waits for its own latest Ready with one deadline and no early lease", async () => {
  const t = await workspaceFixture(undefined, true);
  const peer = await workspaceFixture(undefined, true);
  const deadlines: number[] = [];
  t.win.setTimeout = new Proxy(t.win.setTimeout, {
    apply(target, receiver, args) {
      deadlines.push(args[1]);
      return Reflect.apply(target, receiver, args);
    },
  });
  t.win.dispatchEvent(new Event("SSWindowStateBusy"));
  t.complete();
  peer.complete();
  let settled = false;
  const pending = t.admit();
  const markSettled = () => settled = true;
  void pending.then(markSettled, markSettled);
  const result = assertRejects(t.admit, Error, "already admitted");
  const live = await peer.admit();
  peer.win.dispatchEvent(new Event("SSWindowStateReady"));
  live.close();
  peer.assertDetached();
  await result;
  assert(!settled);
  t.win.dispatchEvent(new Event("SSWindowStateReady"));
  t.win.dispatchEvent(new Event("SSWindowStateBusy"));
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  assert(!settled);
  t.tabs.push(t.makeTab(crypto.randomUUID()));
  t.win.dispatchEvent(new Event("SSWindowStateReady"));
  const session = await pending;
  assert(session.current);
  assertEquals(session.observe().tabs.length, 3);
  assertEquals(deadlines, [10000]);
  session.close();
  t.assertDetached();
});

for (
  const cause of ["abort", "disabled", "unload", "SSWindowRestoring", "timeout"]
) {
  Deno.test("Workspaces cancels a restore wait on " + cause, async () => {
    const t = await workspaceFixture(undefined, true);
    let cancel: (() => void) | undefined;
    if (cause === "timeout") {
      t.win.setTimeout = new Proxy(t.win.setTimeout, {
        apply(_target, _receiver, args) {
          cancel = args[0];
          return 0;
        },
      });
    }
    const rejected = assertRejects(t.admit, Error, "RETIRED");
    t.win.dispatchEvent(new Event("SSWindowStateBusy"));
    t.complete();
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    assertEquals(t.observers.size, 3);
    if (cause === "timeout") cancel!();
    else if (cause === "abort") t.controller.abort();
    else if (cause === "disabled") t.disable();
    else t.win.dispatchEvent(new Event(cause));
    t.assertDetached();
    t.win.dispatchEvent(new Event("SSWindowStateReady"));
    await rejected;
    assert(!t.tabs[1].hidden);
    t.assertDetached();
  });
}

Deno.test("duplicate Workspaces admission cannot invalidate a pending owner or another window", async () => {
  const bind = await workspaceBinding();
  // Unlike the single-session fault fixture, Gecko allows several different
  // observers for a pref. Use one broker and one pref service for both windows.
  const observers = new Map<string, Set<() => void>>();
  let registrations = 0;
  const admit = bind(
    {
      uuid: { generateUUID: () => crypto.randomUUID() },
      prefs: {
        getStringPref: () => "test",
        getBoolPref: () => true,
        addObserver(name: string, callback: () => void) {
          registrations++;
          if (!observers.has(name)) observers.set(name, new Set());
          const set = observers.get(name)!;
          assert(!set.has(callback));
          set.add(callback);
        },
        removeObserver(name: string, callback: () => void) {
          const set = observers.get(name)!;
          assert(set.delete(callback));
          if (!set.size) observers.delete(name);
        },
      },
    },
    openTabSession,
    () => true,
  );
  const a = fixture(), b = fixture();
  const request = (t: typeof a, controller = t.controller) =>
    admit(Object.assign(t.win, { performance }), controller.signal);
  const duplicate = new AbortController();
  const pending = Promise.allSettled([
    request(a),
    request(a, duplicate),
    request(b),
  ]);
  b.complete();
  a.complete();
  const [first, denied, other] = await pending;
  assert(first.status === "fulfilled", "first request survives the duplicate");
  assert(denied.status === "rejected");
  assert(other.status === "fulfilled");
  assertEquals(registrations, 6, "duplicates register no pref observers");
  assertEquals([...observers.values()].map((set) => set.size), [2, 2, 2]);
  const session = first.value, peer = other.value;
  const view = session.observe(), adjacent = peer.observe();
  session.apply(view.cursor, [view.tabs[1].ref]);
  peer.apply(adjacent.cursor, [adjacent.tabs[1].ref]);
  duplicate.abort();
  await assertRejects(() => request(a, new AbortController()));
  assert(
    session.current && peer.current && a.tabs[1].hidden && b.tabs[1].hidden,
  );
  session.close();
  assert(!a.tabs[1].hidden && b.tabs[1].hidden && peer.current);
  assertEquals([...observers.values()].map((set) => set.size), [1, 1, 1]);
  const replacement = await request(a);
  const next = replacement.observe();
  replacement.apply(next.cursor, [next.tabs[1].ref]);
  session.close();
  assertThrows(() => session.apply(view.cursor, []), Error, "RETIRED");
  b.controller.abort();
  assert(!peer.current && !b.tabs[1].hidden);
  assert(replacement.current && a.tabs[1].hidden);
  replacement.close();
  assert(!a.tabs[1].hidden);
  assertEquals(observers.size, 0);
});

for (
  const fault of [
    "abort",
    "nora.startup.mode",
    "nora.dev.workspace_tab_session",
    "before floorp.workspaces.enabled",
    "floorp.workspaces.enabled",
    "SSWindowStateReady",
    "timer",
    "TabMove",
  ]
) {
  Deno.test(
    "failed Workspaces admission unwinds registrations after " + fault,
    async () => {
      const t = await workspaceFixture(fault);
      t.complete();
      await assertRejects(t.admit, Error, "injected " + fault);
      t.assertDetached();
      const retry = await t.admit();
      assert(retry.current);
      retry.close();
      t.assertDetached();
    },
  );
}

for (
  const name of [
    "nora.startup.mode",
    "nora.dev.workspace_tab_session",
    "floorp.workspaces.enabled",
    "TabMove",
    "TabHide",
  ]
) {
  Deno.test(
    "Workspaces cancellation inside registration retires even a late " + name,
    async () => {
      const t = await workspaceFixture("cancel during " + name);
      t.complete();
      await assertRejects(t.admit, Error, "RETIRED");
      assert(t.controller.signal.aborted && t.tabs.every((tab) => !tab.hidden));
      t.assertDetached();
    },
  );
}

Deno.test("Core retirement releases Workspaces observers without a feature close", async () => {
  for (
    const cause of [
      "missing notification",
      "excluded",
      "restore",
      "disabled",
      "abort",
    ]
  ) {
    const t = await workspaceFixture();
    t.complete();
    const session = await t.admit();
    assertEquals(
      new Set(t.observers.keys()),
      new Set([
        "nora.dev.workspace_tab_session",
        "floorp.workspaces.enabled",
        "nora.startup.mode",
      ]),
    );
    const view = session.observe();
    if (cause === "missing notification") {
      t.win.gBrowser.hideTab = (tab) => {
        tab.hidden = true;
      };
      assertThrows(
        () => session.apply(view.cursor, [view.tabs[1].ref]),
        Error,
        "STALE",
      );
    } else if (cause === "excluded") {
      t.win.private = true;
      assertThrows(() => session.observe(), Error, "RETIRED");
    } else {
      session.apply(view.cursor, [view.tabs[1].ref]);
      assert(t.tabs[1].hidden);
      if (cause === "restore") {
        t.win.dispatchEvent(new Event("SSWindowRestoring"));
      }
      if (cause === "disabled") t.disable();
      if (cause === "abort") t.controller.abort();
    }
    assert(!session.current && !t.tabs[1].hidden);
    t.assertDetached();
  }
});

for (const fault of ["no effect", "false show", "persistent failure"]) {
  Deno.test(
    "Workspaces keeps the owned hide through a failed show: " + fault,
    async () => {
      const t = await workspaceFixture();
      t.complete();
      const session = await t.admit();
      const target = t.tabs[1];
      const original = target.membership;
      const initial = session.observe();
      session.apply(initial.cursor, [initial.tabs[1].ref]);
      const view = session.observe();
      assert(target.hidden && view.tabs[1].hiddenByOwner);
      const show = t.win.gBrowser.showTab;
      let calls = 0;
      t.win.gBrowser.showTab = (tab) => {
        assert(tab === target && tab.hidden);
        if (++calls === 1) {
          if (fault === "false show") t.emit("TabShow", tab, true);
        } else if (fault !== "persistent failure") {
          show(tab);
        }
      };
      const apply = () => session.apply(view.cursor, [], [view.tabs[1].ref]);
      const failed = fault === "persistent failure";
      assertThrows(
        apply,
        Error,
        failed
          ? "VISIBILITY_CLEANUP_FAILED"
          : fault === "false show"
          ? "APPLY_FAILED"
          : "STALE",
      );
      assert(!session.current && t.win.gBrowser.selectedTab === t.tabs[0]);
      assertEquals(calls, 2, "one request and one bounded Core cleanup");
      assertEquals(target.hidden, failed);
      assertEquals(target.membership, original);
      t.assertDetached();
      assertThrows(apply, Error, "RETIRED");
      if (failed) {
        await assertRejects(t.admit, Error, "visibility unavailable");
      } else {
        const next = await t.admit();
        assert(next.current && !next.observe().tabs[1].hiddenByOwner);
        next.close();
      }
      t.assertDetached();
    },
  );
}

for (
  const type of [
    "abort",
    "TabHide",
    "SSWindowStateReady",
    "nora.startup.mode",
    "nora.dev.workspace_tab_session",
    "floorp.workspaces.enabled",
  ]
) {
  Deno.test(
    "a transient failure before removing " + type +
      " leaves no Workspaces listener",
    async () => {
      const t = await workspaceFixture("before remove " + type);
      t.complete();
      const session = await t.admit();
      const view = session.observe();
      session.apply(view.cursor, [view.tabs[1].ref]);
      assert(t.tabs[1].hidden);
      session.close();
      assert(!session.current && !t.tabs[1].hidden);
      t.assertDetached();
      const replacement = await t.admit();
      assert(replacement.current);
      replacement.close();
      t.assertDetached();
    },
  );
}

Deno.test("an undetachable Workspaces observer cannot read prefs after retirement", async () => {
  const name = "nora.dev.workspace_tab_session";
  const t = await workspaceFixture("retain " + name);
  t.complete();
  const session = await t.admit();
  const view = session.observe();
  session.apply(view.cursor, [view.tabs[1].ref]);
  assert(t.tabs[1].hidden);
  const callback = t.observers.get(name)!;
  let reads = 0;
  t.onNextRead(() => reads++);
  callback();
  assertEquals(reads, 1, "live callback observes the current grant");
  session.close();
  assert(!session.current && !t.tabs[1].hidden);
  assertEquals([...t.observers.keys()], [name]);
  t.onNextRead(() => reads++);
  callback();
  assertEquals(
    reads,
    1,
    "leftover observer must not reenter the retired session",
  );
});

Deno.test("one detached Workspaces listener cannot interrupt remaining cleanup", async () => {
  for (const type of ["abort", "TabHide", "nora.dev.workspace_tab_session"]) {
    const t = await workspaceFixture("remove " + type);
    t.complete();
    const session = await t.admit();
    const view = session.observe();
    session.apply(view.cursor, [view.tabs[1].ref]);
    assert(t.tabs[1].hidden);
    t.win.gBrowser.tabContainer = new EventTarget();
    session.close();
    session.close();
    assert(!session.current && !t.tabs[1].hidden);
    t.assertDetached();
  }
});

function requestPolicy(
  t: ReturnType<typeof fixture>,
  id: string,
  declarations: readonly string[],
  signal = t.controller.signal,
  now = () => 0,
) {
  return openTabSession(t.win, {
    featureId: id,
    generation: 1,
    epoch: crypto.randomUUID(),
  }, {
    eligible: () => true,
    uuid: () => crypto.randomUUID(),
    now,
    signal,
    initialVisibilityCandidates: declarations,
  });
}

for (const order of [["workspaces", "other"], ["other", "workspaces"]]) {
  Deno.test(
    "independent initial declarations have no implicit winner: " +
      order.join(" then "),
    async () => {
      const t = fixture();
      const both = order.map((id) => requestPolicy(t, id, [id]));
      t.complete();
      try {
        const results = await Promise.allSettled(both);
        assertEquals(
          results.map((r) =>
            r.status === "rejected" ? r.reason.message : "admitted"
          ),
          ["RESOURCE_CONFLICT", "RESOURCE_CONFLICT"],
        );
        for (const id of order) {
          await assertRejects(
            () => requestPolicy(t, id, [id]),
            Error,
            "RESOURCE_CONFLICT",
          );
        }
        assert(t.tabs.every((tab) => !tab.hidden));
      } finally {
        t.controller.abort();
      }
    },
  );

  Deno.test(
    "a late independent declaration withdraws the automatic hide: " +
      order.join(" then "),
    async () => {
      const t = fixture();
      t.complete();
      const first = await requestPolicy(t, order[0], [order[0]]);
      try {
        const v = first.observe(), row = v.tabs[1];
        first.apply(v.cursor, [row.ref]);
        assert(t.tabs[1].hidden && first.current);
        await assertRejects(
          () => requestPolicy(t, order[1], [order[1]]),
          Error,
          "RESOURCE_CONFLICT",
        );
        assert(!first.current && !t.tabs[1].hidden);
        assertThrows(() => first.apply(v.cursor, [row.ref]), Error, "RETIRED");
        await assertRejects(
          () => requestPolicy(t, order[0], [order[0]]),
          Error,
          "RESOURCE_CONFLICT",
        );
      } finally {
        t.controller.abort();
      }
    },
  );
}

Deno.test("a later full declaration cannot be ignored by a single automatic owner", async () => {
  const t = fixture();
  t.complete();
  const first = await requestPolicy(t, "workspaces", ["workspaces"]);
  try {
    await assertRejects(
      () => requestPolicy(t, "other", ["workspaces", "other"]),
      Error,
      "RESOURCE_CONFLICT",
    );
    assert(!first.current);
  } finally {
    t.controller.abort();
  }
});

for (const change of ["stop", "expire", "replace", "busy", "invalid"]) {
  Deno.test(
    "an invalid automatic declaration cannot withdraw a current owner on " +
      change,
    async () => {
      const t = fixture();
      t.complete();
      const current = await requestPolicy(t, "workspaces", ["workspaces"]);
      const control = new AbortController();
      let now = 0;
      const original = t.win.document;
      try {
        const view = current.observe();
        const hidden = t.tabs[1];
        current.apply(view.cursor, [view.tabs[1].ref]);
        const other = ["other"];
        Object.defineProperty(other, 0, {
          get() {
            if (change === "stop") control.abort();
            if (change === "expire") now = 10001;
            if (change === "replace") t.win.document = {};
            if (change === "busy") {
              t.win.dispatchEvent(new Event("SSWindowStateBusy"));
            }
            return change === "invalid" ? "" : "other";
          },
        });
        await assertRejects(() =>
          requestPolicy(t, "other", other, control.signal, () => now)
        );
        t.win.document = original;
        if (change === "busy") {
          t.win.dispatchEvent(new Event("SSWindowStateReady"));
        }
        assert(current.current);
        if (change !== "busy") assert(hidden.hidden);
        current.close();
        assert(!hidden.hidden);
        const next = await requestPolicy(t, "workspaces", ["workspaces"]);
        assert(next.current);
        next.close();
      } finally {
        control.abort();
        t.controller.abort();
      }
    },
  );
}

Deno.test("a change in the Core visibility assignment fences admissions awaiting a window", async () => {
  const t = fixture();
  const delayed = t.open(1);
  const assigned = t.open(2, 10000, ["workspaces"]);
  t.complete();
  await assertRejects(() => delayed, Error, "STALE");
  const owner = await assigned;
  assert(owner.current);
  owner.close();
});

for (const mode of ["production", null]) {
  const cause = mode ?? "unreadable mode";
  Deno.test("Workspaces cancels a pending admission on " + cause, async () => {
    const t = await workspaceFixture();
    const pending = t.admit();
    t.setMode(mode);
    t.assertDetached();
    t.setMode("test");
    await assertRejects(() => pending, Error, "RETIRED");
    t.complete();
    t.assertDetached();
    const next = await t.admit();
    assert(next.current);
    next.close();
    t.assertDetached();
  });

  Deno.test(
    "Workspaces recovers visibility and retires old requests on " + cause,
    async () => {
      const t = await workspaceFixture();
      t.complete();
      const old = await t.admit();
      const view = old.observe();
      old.apply(view.cursor, [view.tabs[1].ref]);
      assert(t.tabs[1].hidden);
      t.setMode(mode);
      assert(!t.tabs[1].hidden && !old.current);
      t.assertDetached();
      await assertRejects(t.admit, Error, "Workspaces tab session unavailable");
      t.setMode("test");
      const next = await t.admit();
      assertThrows(
        () => old.apply(view.cursor, [view.tabs[1].ref]),
        Error,
        "RETIRED",
      );
      assertThrows(() => old.observe(), Error, "RETIRED");
      assertThrows(() => old.changes(view.cursor), Error, "RETIRED");
      old.close();
      assert(next.current && !t.tabs[1].hidden);
      next.close();
      t.assertDetached();
    },
  );
}

Deno.test("Workspaces rechecks mode before returning a session and processing each request", async () => {
  const pending = await workspaceFixture();
  const opening = pending.admit();
  pending.setMode("production", false);
  pending.complete();
  await assertRejects(() => opening, Error, "RETIRED");
  pending.assertDetached();

  for (const method of ["observe", "apply", "changes"]) {
    const t = await workspaceFixture();
    t.complete();
    const session = await t.admit();
    t.setMode("dev");
    const view = session.observe();
    session.apply(view.cursor, [view.tabs[1].ref]);
    assert(t.tabs[1].hidden);
    const updated = session.observe();
    t.setMode(null, false);
    assertThrows(() => session[method](updated.cursor, []), Error, "RETIRED");
    assert(!session.current && !t.tabs[1].hidden);
    t.assertDetached();
  }
});

Deno.test("Workspaces cannot miss parent cancellation while registering its first listener", async () => {
  const t = await workspaceFixture();
  t.complete();
  const signal: EventTarget = t.controller.signal;
  const add = signal.addEventListener.bind(signal);
  signal.addEventListener = (name, fn, options) => {
    if (name === "abort") t.controller.abort();
    add(name, fn, options);
  };
  await assertRejects(t.admit, Error, "RETIRED");
  t.assertDetached();
});

for (const action of ["observe", "apply", "move", "assign"]) {
  Deno.test(
    "Workspaces loses permission during a native ownership read in " + action,
    async () => {
      const t = await workspaceFixture();
      t.complete();
      const old = await t.admit();
      const target = t.tabs[1];
      if (action === "assign") Reflect.set(target, "membership", null);
      const member = target.membership;
      const before = old.observe();
      const ref = before.tabs[1].ref;
      const next = crypto.randomUUID();
      const ss = t.win.SessionStore;
      const read = ss.getCustomTabValue;
      let fired = false, hides = 0;
      const count = () => hides++;
      t.events.addEventListener("TabHide", count);
      ss.getCustomTabValue = (tab) => {
        if (!fired && tab === target) {
          fired = true;
          t.setMode("production", false);
        }
        return read(tab);
      };
      const send = () => {
        switch (action) {
          case "observe":
            return old.observe();
          case "apply":
            return old.apply(before.cursor, [ref]);
          case "move":
            return old.moveMember(before.cursor, 1, ref, next);
          case "assign":
            return old.assignMissingMember(before.cursor, 1, ref, next);
        }
      };
      assertThrows(send, Error, "RETIRED");
      assert(fired && !target.hidden);
      assertEquals(target.membership, member);
      assertEquals(hides, 0);
      t.events.removeEventListener("TabHide", count);
      t.assertDetached();
      t.setMode("test");
      assert(!old.current);
      const fresh = await t.admit();
      const view = fresh.observe();
      if (action === "assign") {
        assert(
          fresh.assignMissingMember(view.cursor, 1, view.tabs[1].ref, next),
        );
      } else {
        fresh.apply(view.cursor, [view.tabs[1].ref]);
        assert(target.hidden);
      }
      fresh.close();
      assert(!target.hidden);
      t.assertDetached();
    },
  );
}

Deno.test("the controller receives one retirement signal even without a cooperative stop", async () => {
  const t = await workspaceFixture();
  t.complete();
  const session = await t.admit();
  try {
    let count = 0;
    const signal = session.signal;
    signal.addEventListener("abort", () => count++);
    t.win.dispatchEvent(new Event("SSWindowStateBusy"));
    t.win.dispatchEvent(new Event("SSWindowStateReady"));
    assert(!signal.aborted && session.current);
    t.win.dispatchEvent(new Event("SSWindowRestoring"));
    assert(signal.aborted && !session.current && !t.controller.signal.aborted);
    session.close();
    t.controller.abort();
    assertEquals(count, 1);
  } finally {
    session.close();
    t.assertDetached();
  }
});

for (const action of ["hide", "show", "offer", "move", "assign"]) {
  Deno.test(
    "a final membership read cannot authorize " + action + " after retirement",
    async () => {
      const t = await workspaceFixture();
      t.complete();
      const target = t.tabs[1];
      if (action === "assign") unassign(target);
      if (action === "show") target.hidden = true;
      const previous = target.membership;
      const session = await t.admit();
      const { cursor, tabs } = session.observe();
      const ref = tabs[1].ref;
      const read = target.getAttribute.bind(target);
      let reads = 0;
      const stopAt = action === "hide" || action === "show" ? 3 : 2;
      target.getAttribute = (key) => {
        const result = read(key);
        if (key === "floorpWorkspaceId" && ++reads === stopAt) {
          t.controller.abort();
        }
        return result;
      };
      const request = () => {
        switch (action) {
          case "hide":
            return session.apply(cursor, [ref]);
          case "show":
            return session.apply(cursor, [], [ref]);
          case "offer":
            return session.canMoveMember(cursor, 1, ref);
          case "move":
            return session.moveMember(cursor, 1, ref, crypto.randomUUID());
          case "assign":
            return session.assignMissingMember(
              cursor,
              1,
              ref,
              crypto.randomUUID(),
            );
        }
      };
      assertThrows(request, Error, "RETIRED");
      assert(t.controller.signal.aborted && !session.current);
      assertEquals(target.hidden, action === "show");
      assertEquals(target.membership, previous);
      t.assertDetached();
    },
  );
}

Deno.test("a hide comparison token captured during stop cannot strand a hidden tab", async () => {
  const t = fixture();
  t.complete();
  const token = crypto.randomUUID();
  const lookup = Object.assign(() => token, {
    captureHide() {
      t.controller.abort();
      return () => true;
    },
  });
  const session = await t.open(1, 10000, undefined, lookup);
  const { cursor, tabs } = session.observe();
  assertThrows(() => session.apply(cursor, [tabs[1].ref]), Error, "RETIRED");
  assert(t.controller.signal.aborted && !session.current && !t.tabs[1].hidden);
});

Deno.test("stopping during a hide comparison cannot transfer the old membership", async () => {
  let stop: (() => void) | undefined;
  const lookup = Object.assign(() => "original", {
    captureHide: () => (id: string | null) => {
      const end = stop;
      stop = undefined;
      end?.();
      return id === "original";
    },
  });
  const t = await workspaceFixture(undefined, true, lookup);
  t.complete();
  const session = await t.admit();
  const before = t.tabs[1].membership;
  const initial = session.observe();
  session.apply(initial.cursor, [initial.tabs[1].ref]);
  const view = session.observe();
  assert(t.tabs[1].hidden && view.tabs[1].hiddenByOwner);
  stop = () => t.controller.abort();
  assertThrows(
    () =>
      session.moveMember(view.cursor, 1, view.tabs[1].ref, crypto.randomUUID()),
    Error,
    "RETIRED",
  );
  assert(t.controller.signal.aborted && !session.current && !t.tabs[1].hidden);
  assertEquals(t.tabs[1].membership, before);
  t.assertDetached();
});

Deno.test("managed archive reads are bounded before I/O and only the current owner releases a slot", async () => {
  const t = await workspaceFixture();
  t.complete();
  const session = await t.admit();
  const reserve = () => session.reserveArchiveRestore(crypto.randomUUID());
  assertEquals(session.reserveArchiveRestore(""), null);
  assertEquals(session.reserveArchiveRestore("x".repeat(1025)), null);
  const releases = Array.from({ length: 4 }, reserve);
  for (const release of releases) assert(release);
  assertEquals(reserve(), null);
  releases[0]();
  assert(reserve());
  releases[0]();
  assertEquals(reserve(), null);
  session.close();
  t.assertDetached();
  const next = await t.admit();
  for (let i = 0; i < 4; ++i) {
    assert(next.reserveArchiveRestore(crypto.randomUUID()));
  }
  for (const release of releases) release();
  assertEquals(next.reserveArchiveRestore(crypto.randomUUID()), null);
  next.close();
  t.assertDetached();
});

Deno.test("one archive restoration at a time survives an old release and recovers on retirement", async () => {
  const t = await workspaceFixture();
  t.complete();
  const session = await t.admit();
  const id = crypto.randomUUID();
  const first = session.reserveArchiveRestore(id);
  assert(first);
  assertEquals(session.reserveArchiveRestore(id), null);
  const different = session.reserveArchiveRestore(crypto.randomUUID());
  assert(different);
  different();
  first();
  const active = session.reserveArchiveRestore(id);
  assert(active);
  first();
  assertEquals(session.reserveArchiveRestore(id), null);
  session.close();
  t.assertDetached();
  assertEquals(session.reserveArchiveRestore(id), null);

  const replacement = await t.admit();
  const current = replacement.reserveArchiveRestore(id);
  assert(current);
  active();
  assertEquals(replacement.reserveArchiveRestore(id), null);
  current();
  t.onNextRead(() => replacement.close());
  assertEquals(replacement.reserveArchiveRestore(id), null);
  t.assertDetached();

  const last = await t.admit();
  assert(last.reserveArchiveRestore(id));
  t.setMode(null, false);
  assertEquals(last.reserveArchiveRestore(crypto.randomUUID()), null);
  t.assertDetached();
  t.setMode("test");
  const afterModeLoss = await t.admit();
  assert(afterModeLoss.reserveArchiveRestore(id));
  afterModeLoss.close();
  t.assertDetached();
});

Deno.test("Workspaces current retires even when mode loss was not notified", async () => {
  const t = await workspaceFixture();
  t.complete();
  const session = await t.admit();
  const view = session.observe();
  session.apply(view.cursor, [view.tabs[1].ref]);
  assert(t.tabs[1].hidden);
  t.setMode(null, false);
  assert(!session.current);
  assert(!t.tabs[1].hidden);
  t.assertDetached();
  t.setMode("test");
  assert(!session.current);
  assertThrows(() => session.observe(), Error, "RETIRED");
  const next = await t.admit();
  assert(next.current);
  next.close();
  t.assertDetached();
});

Deno.test("Workspaces current cannot acknowledge a retired generation during a pref read", async () => {
  const t = await workspaceFixture();
  t.complete();
  const session = await t.admit();
  t.onNextRead(() => t.controller.abort());
  assert(!session.current);
  t.assertDetached();
});

for (const event of ["SSWindowStateBusy", "unload"]) {
  Deno.test(
    "current detects " + event + " during the eligibility check",
    async () => {
      const t = fixture();
      t.complete();
      let armed = false;
      const session = await openTabSession(t.win, {
        featureId: "workspaces",
        generation: 1,
        epoch: crypto.randomUUID(),
      }, {
        eligible() {
          if (armed) {
            armed = false;
            t.win.dispatchEvent(new Event(event));
          }
          return true;
        },
        now: () => 0,
        uuid: () => crypto.randomUUID(),
        signal: t.controller.signal,
      });
      const view = session.observe();
      session.apply(view.cursor, [view.tabs[1].ref]);
      assert(t.tabs[1].hidden);
      armed = true;
      assert(!session.current);
      assert(!armed && !t.tabs[1].hidden);
      t.win.dispatchEvent(new Event("SSWindowStateReady"));
      assertEquals(session.current, event === "SSWindowStateBusy");
      session.close();
    },
  );
}

for (const withIDs of [false, true]) {
  Deno.test(
    "a paused Workspaces owner cannot offer a move for a later Ready, IDs=" +
      withIDs,
    async () => {
      const t = await workspaceFixture(
        undefined,
        true,
        withIDs ? () => null : undefined,
      );
      t.complete();
      const session = await t.admit();
      const original = session.observe();
      t.win.dispatchEvent(new Event("SSWindowStateBusy"));
      assert(!session.current);
      assertThrows(() => session.captureMove(), Error, "NOT_READY");
      assertEquals(session.reserveArchiveRestore(crypto.randomUUID()), null);
      t.win.dispatchEvent(new Event("SSWindowStateReady"));
      assert(session.current);
      assertThrows(
        () => session.changes(original.cursor),
        Error,
        "RESYNC_REQUIRED",
      );
      const fresh = session.observe();
      const offer = session.captureMove();
      if (!withIDs) assertEquals(session.changes(fresh.cursor), []);
      const view = offer();
      assert(session.canMoveMember(view.cursor, 1, view.tabs[1].ref));
      assertThrows(() => offer(), Error, "STALE");
      t.disable();
      t.assertDetached();
    },
  );

  Deno.test(
    "a move menu can reobserve unchanged members without restoring old authority, IDs=" +
      withIDs,
    async () => {
      const tokens = new WeakMap<object, string>();
      const t = await workspaceFixture(
        undefined,
        true,
        withIDs ? (tab) => tokens.get(tab) ?? null : undefined,
      );
      t.complete();
      for (const tab of t.tabs) tokens.set(tab, crypto.randomUUID());
      const session = await t.admit();
      const offered = session.captureMove();
      const old = session.observe();
      t.emit("TabSelect", t.tabs[0]);
      const next = offered();
      assert(
        next.cursor !== old.cursor &&
          next.tabs.every((row: { persistentId: unknown }) =>
            row.persistentId === null
          ),
      );
      assert(session.canMoveMember(next.cursor, 1, next.tabs[1].ref));
      assertThrows(
        () => session.canMoveMember(old.cursor, 1, old.tabs[1].ref),
        Error,
        "RESYNC_REQUIRED",
      );
      assertThrows(() => offered(), Error, "STALE");
      if (withIDs) {
        for (const i of [1, 0]) {
          const act = session.captureMove();
          session.observe();
          tokens.set(t.tabs[i], crypto.randomUUID());
          assertThrows(() => act(), Error, "STALE");
        }
      }
      const last = session.captureMove();
      t.disable();
      assertThrows(() => last(), Error, "RETIRED");
      t.assertDetached();
    },
  );
}

function unassign(tab: ReturnType<typeof fixture>["tabs"][number]) {
  // A present but empty attribute is distinct from an absent one.
  Reflect.set(tab, "membership", null);
  tab.hasAttribute = (...keys: string[]) =>
    keys[0] === "floorpWorkspaceId" && tab.membership !== null;
}

Deno.test("only the Workspaces admission can fill an observed missing membership", async () => {
  const t = fixture();
  t.complete();
  unassign(t.tabs[1]);
  const s = await t.open();
  const v = s.observe();
  assert(
    !s.assignMissingMember(v.cursor, 1, v.tabs[1].ref, crypto.randomUUID()),
  );
  assertEquals(t.tabs[1].membership, null);
  assertEquals(s.changes(v.cursor), []);
  s.close();
});

Deno.test("a fresh assignment cannot act as a move or claim an unknown annotation", async () => {
  const t = await workspaceFixture();
  t.complete();
  const member = t.tabs[1], to = crypto.randomUUID();
  unassign(member);
  const s = await t.admit();
  for (const old of ["", "unreadable", "{" + to + "}", crypto.randomUUID()]) {
    member.membership = old;
    const v = s.observe();
    const assign = () => s.assignMissingMember(v.cursor, 1, v.tabs[1].ref, to);
    assert(!assign());
    assertEquals(member.membership, old);
    unassign(member);
    assert(
      !assign(),
      "removing the earlier annotation needs a fresh observation",
    );
    assertEquals(member.membership, null);
  }
  const { cursor, tabs, revision } = s.observe();
  const ref = tabs[1].ref;
  assert(!s.canMoveMember(cursor, 1, ref));
  assert(!s.moveMember(cursor, 1, ref, to));
  assert(!s.assignMissingMember(cursor, 1, tabs[0].ref, to));
  assert(!s.assignMissingMember(cursor, 0, ref, to));
  for (
    const invalid of ["", false, null, "{" + to + "}", "x".repeat(1024), {
      toString() {
        throw new Error("unexpected coercion");
      },
    }]
  ) {
    assert(!s.assignMissingMember(cursor, 1, ref, invalid));
  }
  assertEquals(member.membership, null);
  assertEquals(s.assignMissingMember(cursor, 1, ref, to), {
    revision: revision + 1,
    durability: "memory",
  });
  assertEquals(member.membership, to);
  assert(!s.assignMissingMember(cursor, 1, ref, crypto.randomUUID()));
  assertThrows(() => s.changes(cursor), Error, "RESYNC_REQUIRED");
  const fresh = s.observe();
  assertEquals(fresh.tabs[1].membership, to);
  assert(s.canMoveMember(fresh.cursor, 1, fresh.tabs[1].ref));
  t.disable();
  assertEquals(member.membership, to);
  t.assertDetached();
});

for (
  const fault of [
    "membership",
    "owner",
    "identity",
    "group",
    "pinned",
    "split",
    "capture",
    "history",
    "moved",
    "busy",
    "stop",
    "throw",
    "control",
  ]
) {
  Deno.test(
    "a missing membership is bound to the observed record: " + fault,
    async () => {
      let identity = "before";
      const t = await workspaceFixture(undefined, true, () => identity);
      t.complete();
      const member = t.tabs[1], to = crypto.randomUUID();
      unassign(member);
      const s = await t.admit();
      const { cursor, tabs } = s.observe();
      assert(tabs[1].mutable);
      const other = crypto.randomUUID();
      const write = member.setAttribute.bind(member);
      let writes = 0;
      member.setAttribute = (key, value) => {
        writes++;
        write(key, value);
        if (fault === "throw") throw new Error("injected after mutation");
      };
      if (fault === "membership") member.membership = other;
      if (fault === "owner") member.extension = "foreign";
      if (fault === "identity") identity = "after";
      if (fault === "group") Object.assign(member, { group: {} });
      if (fault === "split") Object.assign(member, { splitview: {} });
      if (fault === "pinned") Object.assign(member, { pinned: true });
      if (fault === "capture") {
        member.linkedBrowser._sharingState.webRTC.sharing = true;
      }
      if (fault === "history") {
        member.hasAttribute = (...keys: string[]) =>
          keys[0] === "floorp-disablehistory";
      }
      if (fault === "moved") t.tabs.reverse();
      if (fault === "busy") {
        t.win.dispatchEvent(new Event("SSWindowStateBusy"));
        t.win.dispatchEvent(new Event("SSWindowStateReady"));
      }
      if (fault === "stop") t.disable();
      const assign = () => s.assignMissingMember(cursor, 1, tabs[1].ref, to);
      if (fault === "stop") assertThrows(assign, Error, "RETIRED");
      else if (fault === "busy") assertThrows(assign, Error, "RESYNC_REQUIRED");
      else if (fault === "throw") {
        assertThrows(assign, Error, "WRITE_OUTCOME_UNKNOWN");
        assertThrows(assign, Error, "RESYNC_REQUIRED");
      } else assertEquals(!!assign(), fault === "control");
      const written = fault === "control" || fault === "throw";
      assertEquals(writes, written ? 1 : 0);
      assertEquals(
        member.membership,
        written ? to : fault === "membership" ? other : null,
      );
      s.close();
      t.assertDetached();
    },
  );
}

for (
  const fault of [
    "owner",
    "untrusted",
    "present",
    "late",
    "retired",
    "busy",
    "reentered",
    "history",
    "membership",
    "identity",
    "write",
    "control",
  ]
) {
  Deno.test(
    "Workspaces accepts the original opening only during dispatch: " + fault,
    async () => {
      let token = "first";
      const t = await workspaceFixture(undefined, true, () => token);
      t.complete();
      const session = await t.admit();
      const before = session.observe();
      const tab = t.makeTab(crypto.randomUUID());
      unassign(tab);
      if (fault === "present") tab.membership = "unknown";
      let writes = 0;
      const write = tab.setAttribute.bind(tab);
      tab.setAttribute = (key, value) => {
        writes++;
        write(key, value);
        if (fault === "write") throw new Error("after write");
      };
      t.tabs.push(tab);
      const to = crypto.randomUUID();
      const read = t.win.SessionStore.getCustomTabValue;
      let unrelated = 0;
      t.win.SessionStore.getCustomTabValue = (target) => {
        if (target !== tab) unrelated++;
        return read(target);
      };
      let assign: (() => unknown) | undefined;
      let result: unknown, second: unknown;
      const handle: EventListener = (event) => {
        assign = () => session.assignOpenedMember(event, to);
        if (fault === "late") return;
        if (fault === "owner") tab.extension = "another";
        if (fault === "present") unassign(tab);
        if (fault === "retired") t.disable();
        if (fault === "busy") {
          t.win.dispatchEvent(new Event("SSWindowStateBusy"));
          t.win.dispatchEvent(new Event("SSWindowStateReady"));
        }
        if (fault === "reentered") t.emit("TabMove", tab, true);
        if (fault === "history") {
          tab.hasAttribute = (...keys: string[]) =>
            keys[0] === "floorp-disablehistory";
        }
        if (fault === "membership") tab.membership = "other";
        if (fault === "identity") token = "new";
        try {
          result = assign();
          second = session.assignOpenedMember(event, crypto.randomUUID());
        } catch (error) {
          result = error;
        }
      };
      t.events.addEventListener("TabOpen", handle);
      try {
        t.emit("TabOpen", tab, fault !== "untrusted");
      } finally {
        t.events.removeEventListener("TabOpen", handle);
      }
      assert(assign);
      if (fault === "late") result = assign();
      if (fault === "retired") {
        assert(result instanceof Error && result.message === "RETIRED");
      } else if (fault === "write") {
        assert(
          result instanceof Error && result.message === "WRITE_OUTCOME_UNKNOWN",
        );
      } else if (fault === "control") {
        assert(result && !(result instanceof Error));
        assertEquals(second, false);
      } else assertEquals(result, false);
      const expected = fault === "control" || fault === "write";
      assertEquals(writes, expected ? 1 : 0);
      assertEquals(
        tab.membership,
        expected ? to : fault === "membership" ? "other" : null,
      );
      assertEquals(
        unrelated,
        0,
        "opening one tab must not read every other record",
      );
      if (expected) {
        assertThrows(
          () => session.changes(before.cursor),
          Error,
          "RESYNC_REQUIRED",
        );
      }
      session.close();
      t.assertDetached();
    },
  );
}

Deno.test("only Workspaces can commit an observed move, with no generic write authority", async () => {
  const t = fixture();
  t.complete();
  const s = await t.open();
  const { cursor, tabs } = s.observe();
  const member = t.tabs[1];
  const destination = crypto.randomUUID();
  assert(!s.moveMember(cursor, 1, tabs[1].ref, destination));
  assertEquals(member.membership, tabs[1].membership);
  assertEquals(s.changes(cursor), []);
  s.close();
});

Deno.test("move commits only its own annotation and preserves a hide for Core cleanup", async () => {
  const t = await workspaceFixture();
  t.complete();
  const s = await t.admit();
  const first = s.observe();
  const member = t.tabs[1], selected = t.tabs[0];
  s.apply(first.cursor, [first.tabs[1].ref]);
  assert(member.hidden);
  const { cursor, tabs, revision } = s.observe();
  const original = member.membership, to = crypto.randomUUID();
  assert(tabs[1].hiddenByOwner);
  for (
    const bad of [null, false, "", "x".repeat(512), "{" + to + "}", original, {
      toString() {
        throw new Error("coercion");
      },
    }]
  ) {
    assert(!s.moveMember(cursor, 1, tabs[1].ref, bad));
  }
  assert(!s.moveMember(cursor, 0, tabs[1].ref, to));
  assertEquals(member.membership, original);
  assertEquals(s.changes(cursor), []);
  assertEquals(s.moveMember(cursor, 1, tabs[1].ref, to), {
    revision: revision + 1,
    durability: "memory",
  });
  assertEquals(member.membership, to);
  assert(member.hidden && t.win.gBrowser.selectedTab === selected);
  assertThrows(() => s.changes(cursor), Error, "RESYNC_REQUIRED");
  const fresh = s.observe();
  assert(fresh.tabs[1].hiddenByOwner && fresh.tabs[1].membership === to);
  assertEquals(fresh.revision, revision + 1);
  t.disable();
  assert(
    !member.hidden,
    "a verified move carries the existing hide, not the old membership",
  );
  assertEquals(member.membership, to);
  assertThrows(
    () => s.moveMember(fresh.cursor, 1, fresh.tabs[1].ref, original),
    Error,
    "RETIRED",
  );
  assertEquals(member.membership, to);
  t.assertDetached();
});

for (
  const fault of [
    "control",
    "unknown",
    "unpin",
    "pin",
    "claimed",
    "hidden",
    "shared",
    "group",
    "split",
    "identity",
    "membership",
    "during",
    "retire",
    "post-pin",
    "post-owner",
  ]
) {
  Deno.test(
    "a restored pin is selectable without granting move or visibility: " +
      fault,
    async () => {
      const ids = new WeakMap<object, string>();
      const t = await workspaceFixture(
        undefined,
        true,
        (tab) => ids.get(tab) ?? null,
      );
      t.complete();
      const [source, target] = t.tabs;
      ids.set(target, crypto.randomUUID());
      Object.assign(target, { pinned: fault !== "pin" });
      const browser = t.win.gBrowser;
      const observer = await t.open();
      const initial = observer.observe();
      assert(
        !observer.selectMember(
          initial.cursor,
          1,
          initial.tabs[1].ref,
          "restored-pin",
        ),
      );
      observer.close();
      const session = await t.admit();
      let selected = source, writes = 0, injected = false;
      try {
        if (fault === "hidden") {
          target.hidden = true;
        }
        if (fault === "unknown") target.membership = "unknown";
        const view = session.observe();
        const ref = view.tabs[1].ref;
        if (fault !== "pin") {
          assert(!view.tabs[1].mutable);
          assert(!session.canMoveMember(view.cursor, 1, ref));
          assert(!session.selectMember(view.cursor, 1, ref));
        }
        if (fault === "unpin") Object.assign(target, { pinned: false });
        if (fault === "pin") Object.assign(target, { pinned: true });
        if (fault === "claimed") target.extension = "peer";
        if (fault === "shared") {
          target.linkedBrowser._sharingState.webRTC.sharing = true;
        }
        if (fault === "group") Object.assign(target, { group: {} });
        if (fault === "split") Object.assign(target, { splitview: {} });
        if (fault === "identity") ids.set(target, crypto.randomUUID());
        if (fault === "membership") target.membership = crypto.randomUUID();
        if (fault === "during" || fault === "retire") {
          t.win.SessionStore.getCustomTabValue = (tab) => {
            if (tab === target && !injected) {
              injected = true;
              if (fault === "during") {
                Object.assign(target, { pinned: false });
              } else session.close();
            }
            return tab.extension;
          };
        }
        Object.defineProperty(browser, "selectedTab", {
          get: () => selected,
          set: (tab: typeof target) => {
            writes++;
            selected = tab;
            t.emit("TabSelect", tab, true);
            if (fault === "post-pin") Object.assign(target, { pinned: false });
            if (fault === "post-owner") target.extension = "peer";
          },
        });
        const ask = () =>
          session.selectMember(view.cursor, 1, ref, "restored-pin");
        if (fault === "control") {
          assertEquals(ask(), {
            revision: view.revision + 1,
            durability: "memory",
          });
          assert(selected === target);
          const active = session.observe();
          assert(!active.tabs[1].mutable && active.tabs[1].selected);
        } else if (fault.startsWith("post-")) {
          assertThrows(ask, Error, "WRITE_OUTCOME_UNKNOWN");
          assert(selected === target);
        } else {
          if (fault === "retire") assertThrows(ask, Error, "RETIRED");
          else assert(!ask());
          assert(selected === source);
          if (fault === "during" || fault === "retire") assert(injected);
        }
        assertEquals(
          writes,
          fault === "control" || fault.startsWith("post-") ? 1 : 0,
        );
      } finally {
        session.close();
        t.assertDetached();
      }
    },
  );
}

Deno.test("only a managed Workspaces admission can select a current, visible ordinary member", async () => {
  const t = await workspaceFixture();
  t.complete();
  const browser = t.win.gBrowser;
  const [source, target] = t.tabs;
  const observer = await t.open();
  const offered = observer.observe();
  assert(!observer.selectMember(offered.cursor, 1, offered.tabs[1].ref));
  observer.close();
  const s = await t.admit();
  const view = s.observe();
  const { cursor, tabs, revision } = view;
  const ref = tabs[1].ref;
  let selected = source, writes = 0;
  Object.defineProperty(browser, "selectedTab", {
    get: () => selected,
    set(tab: typeof source) {
      writes++;
      selected = tab;
      t.emit("TabSelect", tab, true);
    },
  });
  assert(!s.selectMember(cursor, 0, ref));
  assert(!s.selectMember(cursor, 1, tabs[0].ref));
  assert(!s.selectMember(cursor, 1.5, ref));
  assertEquals(writes, 0);
  assertEquals(s.selectMember(cursor, 1, ref), {
    revision: revision + 1,
    durability: "memory",
  });
  assert(selected === target);
  assertEquals(s.changes(cursor), [
    { event: "TabSelect", revision: revision + 1, origin: "workspaces" },
  ]);
  assert(!s.selectMember(cursor, 1, ref));
  const fresh = s.observe();
  assertThrows(() => s.selectMember(cursor, 1, ref), Error, "RESYNC_REQUIRED");
  assert(fresh.tabs[1].selected);
  assertEquals(writes, 1);
  s.close();
  assertThrows(
    () => s.selectMember(fresh.cursor, 0, fresh.tabs[0].ref),
    Error,
    "RETIRED",
  );
  t.assertDetached();
});

for (
  const fault of [
    "hidden",
    "became-hidden",
    "pinned",
    "split",
    "group",
    "other-owner",
    "no-history",
    "private",
    "replaced",
    "reassigned",
    "invalid",
    "redirect",
  ]
) {
  Deno.test(
    "managed selection refuses without implicit reveal: " + fault,
    async () => {
      const tokens = new Map<object, string>();
      const t = await workspaceFixture(
        undefined,
        true,
        (tab) => tokens.get(tab) ?? null,
      );
      const browser = t.win.gBrowser;
      const [source, target] = t.tabs;
      tokens.set(source, crypto.randomUUID());
      tokens.set(target, crypto.randomUUID());
      const peer = t.makeTab(source.membership);
      t.tabs.push(peer);
      tokens.set(peer, crypto.randomUUID());
      if (fault === "hidden") {
        target.hidden = true;
      }
      if (fault === "invalid") target.membership = "not-an-id";
      t.complete();
      const s = await t.admit();
      const view = s.observe();
      const { cursor, tabs } = view;
      switch (fault) {
        case "became-hidden":
          target.hidden = true;
          break;
        case "pinned":
          Object.assign(target, { pinned: true });
          break;
        case "split":
          Object.assign(target, { splitview: { tabs: [target, peer] } });
          break;
        case "group":
          Object.assign(target, { group: {} });
          break;
        case "other-owner":
          target.extension = "independent";
          break;
        case "no-history":
          Object.assign(target, {
            hasAttribute: (name: string) => name === "floorp-disablehistory",
          });
          break;
        case "private":
          t.win.private = true;
          break;
        case "replaced":
          tokens.set(target, crypto.randomUUID());
          break;
        case "reassigned":
          target.membership = crypto.randomUUID();
          break;
        case "redirect":
          browser.selectedTab = peer;
          break;
      }
      const original = browser.selectedTab;
      const before = [target.hidden, target.extension, target.membership];
      let writes = 0;
      Object.defineProperty(browser, "selectedTab", {
        get: () => original,
        set: () => writes++,
      });
      const select = () => s.selectMember(cursor, 1, tabs[1].ref);
      if (fault === "private") assertThrows(select, Error, "RETIRED");
      else assert(!select());
      assertEquals(writes, 0);
      assertEquals(
        [target.hidden, target.extension, target.membership],
        before,
      );
      s.close();
      t.assertDetached();
    },
  );
}

for (
  const fault of [
    "normal",
    "lazy",
    "redirect",
    "missing-event",
    "throw",
    "silent",
    "extra-event",
    "new-owner",
    "membership",
    "identity",
    "retired",
    "busy",
    "full",
    "non-lazy",
    "nested",
  ]
) {
  Deno.test(
    "Core does not retry or reverse a native selection: " + fault,
    async () => {
      const tokens = new Map<object, string>();
      const t = await workspaceFixture(
        undefined,
        true,
        (tab) => tokens.get(tab) ?? null,
      );
      const browser = t.win.gBrowser;
      const [source, target] = t.tabs;
      const peer = t.makeTab(source.membership);
      t.tabs.push(peer);
      for (const tab of t.tabs) {
        tokens.set(tab, crypto.randomUUID());
      }
      let pending = fault === "lazy";
      Object.assign(target, {
        hasAttribute: (name: string) => name === "pending" && pending,
      });
      t.complete();
      const s = await t.admit();
      const { cursor, tabs, revision } = s.observe();
      let selected = source, writes = 0, nested: unknown;
      Object.defineProperty(browser, "selectedTab", {
        get: () => selected,
        set: (next: typeof source) => {
          writes++;
          if (fault === "silent") return;
          if (fault === "nested") {
            nested = s.selectMember(cursor, 2, tabs[2].ref);
          }
          if (fault === "busy" || fault === "lazy" || fault === "non-lazy") {
            t.win.dispatchEvent(new Event("SSWindowStateBusy"));
            if (fault !== "busy") {
              pending = false;
              t.win.dispatchEvent(new Event("SSWindowStateReady"));
            }
          }
          selected = next;
          if (fault !== "missing-event") t.emit("TabSelect", next, true);
          if (fault === "throw") throw new Error("native failed");
          if (fault === "redirect") {
            selected = peer;
            t.emit("TabSelect", peer, true);
          }
          if (fault === "extra-event") t.emit("TabMove", peer, true);
          if (fault === "new-owner") target.extension = "independent";
          if (fault === "identity") tokens.set(target, crypto.randomUUID());
          if (fault === "membership") target.membership = crypto.randomUUID();
          if (fault === "retired") s.close();
          if (fault === "full") {
            t.win.dispatchEvent(new Event("SSWindowRestoring"));
          }
        },
      });
      const select = () => s.selectMember(cursor, 1, tabs[1].ref);
      if (["normal", "lazy", "nested"].includes(fault)) {
        assertEquals(select(), {
          revision: revision + 1,
          durability: "memory",
        });
        if (fault === "nested") assertEquals(nested, false);
        if (fault === "lazy") {
          assertThrows(() => s.changes(cursor), Error, "RESYNC_REQUIRED");
          assert(s.current && s.observe().tabs[1].selected);
        }
      } else {
        assertThrows(select, Error, "WRITE_OUTCOME_UNKNOWN");
        if (s.current) assertThrows(select, Error, "RESYNC_REQUIRED");
      }
      assertEquals(writes, 1);
      assert(
        selected ===
          (fault === "redirect" ? peer : fault === "silent" ? source : target),
      );
      s.close();
      t.assertDetached();
    },
  );
}

for (
  const fault of [
    "owned peers",
    "untrusted",
    "unchecked",
    "duplicate",
    "unrelated",
    "unconfirmed",
    "late move",
    "second restore",
    "redirect",
    "retired",
  ]
) {
  Deno.test(
    "a lazy selection accounts only for Core releasing its own hides: " + fault,
    async () => {
      const t = await workspaceFixture();
      const [source, target] = t.tabs;
      const peers = [
        t.makeTab(target.membership),
        t.makeTab(target.membership),
      ];
      t.tabs.push(...peers);
      let pending = true;
      Object.assign(target, {
        hasAttribute: (key: string) => key === "pending" && pending,
      });
      t.complete();
      const session = await t.admit();
      const initial = session.observe();
      session.apply(
        initial.cursor,
        initial.tabs.slice(2).map((row: { ref: string }) => row.ref),
      );
      const view = session.observe();
      assert(peers.every((tab) => tab.hidden));
      let writes = 0, released = 0, selected = source;
      const browser = t.win.gBrowser;
      browser.showTab = (tab, options?: { floorpCanApply?: () => boolean }) => {
        assert(tab === peers[released++] && tab.hidden);
        if (fault !== "unchecked") assert(options?.floorpCanApply?.());
        if (fault === "unrelated") t.emit("TabShow", source, true);
        if (fault === "unconfirmed") t.emit("TabShow", tab, true);
        tab.hidden = false;
        if (fault !== "unconfirmed") {
          t.emit("TabShow", tab, fault !== "untrusted");
        }
        if (fault === "duplicate") t.emit("TabShow", tab, true);
      };
      Object.defineProperty(browser, "selectedTab", {
        get: () => selected,
        set(next: typeof target) {
          writes++;
          t.win.dispatchEvent(new Event("SSWindowStateBusy"));
          pending = false;
          t.win.dispatchEvent(new Event("SSWindowStateReady"));
          if (fault === "second restore") {
            t.win.dispatchEvent(new Event("SSWindowStateBusy"));
            t.win.dispatchEvent(new Event("SSWindowStateReady"));
          }
          selected = next;
          t.emit("TabSelect", next, true);
          if (fault === "redirect") {
            selected = peers[0];
            t.emit("TabSelect", selected, true);
          }
          if (fault === "late move") t.emit("TabMove", peers[0], true);
          if (fault === "retired") session.close();
        },
      });
      const select = () =>
        session.selectMember(view.cursor, 1, view.tabs[1].ref);
      if (fault === "owned peers") {
        assertEquals(select(), {
          revision: view.revision + 3,
          durability: "memory",
        });
      } else {
        assertThrows(select, Error, "WRITE_OUTCOME_UNKNOWN");
      }
      assertEquals([writes, released], [1, 2]);
      assert(peers.every((tab) => !tab.hidden));
      assert(selected === (fault === "redirect" ? peers[0] : target));
      assertEquals(session.current, fault !== "retired");
      if (session.current) {
        assertThrows(select, Error, "RESYNC_REQUIRED");
        const fresh = session.observe();
        assert(fresh.tabs[fault === "redirect" ? 2 : 1].selected);
        if (fault === "owned peers") {
          session.apply(fresh.cursor, [fresh.tabs[0].ref]);
          assert(source.hidden);
          browser.showTab = (tab) => {
            tab.hidden = false;
            t.emit("TabShow", tab, true);
          };
        }
      }
      session.close();
      assert(!source.hidden);
      t.assertDetached();
    },
  );
}

for (const fault of ["event", "new-owner", "stop", "stable"]) {
  Deno.test(
    "the final admission for native selection catches " + fault,
    async () => {
      const t = await workspaceFixture();
      t.complete();
      const s = await t.admit();
      const { cursor, tabs } = s.observe();
      const [source, target] = t.tabs;
      const read = target.getAttribute.bind(target);
      let reads = 0, writes = 0, selected = source, interrupted = false;
      target.getAttribute = (name) => {
        const result = read(name);
        if (name === "floorpWorkspaceId" && ++reads === 3) {
          interrupted = true;
          if (fault === "new-owner") target.extension = "peer";
          if (fault === "stop") t.disable();
        }
        return result;
      };
      Object.assign(target, {
        hasAttribute: (name: string) => {
          if (name === "pending" && fault === "event") {
            t.emit("TabMove", source, true);
          }
          return false;
        },
      });
      Object.defineProperty(t.win.gBrowser, "selectedTab", {
        get: () => selected,
        set: (next: typeof source) => {
          writes++;
          selected = next;
          t.emit("TabSelect", next, true);
        },
      });
      const select = () => s.selectMember(cursor, 1, tabs[1].ref);
      if (fault === "stop") assertThrows(select, Error, "RETIRED");
      else assertEquals(!!select(), fault === "stable");
      if (fault !== "event") assert(interrupted);
      assertEquals(writes, fault === "stable" ? 1 : 0);
      assert(selected === (fault === "stable" ? target : source));
      s.close();
      t.assertDetached();
    },
  );
}

for (
  const record of [
    "unassigned",
    "assigned",
    "empty",
    "invalid",
    "acquired",
    "hidden",
    "redirect",
  ]
) {
  Deno.test(
    "selection before initial assignment requires actual absence: " + record,
    async () => {
      const t = await workspaceFixture();
      const [opener, target] = t.tabs;
      const browser = t.win.gBrowser;
      let raw = record === "assigned"
        ? target.membership
        : record === "empty"
        ? ""
        : record === "invalid"
        ? "bad"
        : null;
      target.getAttribute = (name) => name === "floorpWorkspaceId" ? raw : null;
      Object.assign(target, {
        hasAttribute: (name: string) =>
          name === "floorpWorkspaceId" && raw !== null,
      });
      if (record === "hidden") target.hidden = true;
      t.complete();
      const session = await t.admit();
      const view = session.observe();
      const ref = view.tabs[1].ref;
      let selected = opener, writes = 0;
      Object.defineProperty(browser, "selectedTab", {
        get: () => selected,
        set: (tab: typeof target) => {
          writes++;
          selected = tab;
          t.emit("TabSelect", tab, true);
          if (record === "redirect") raw = opener.membership;
        },
      });
      if (raw === null) assert(!session.selectMember(view.cursor, 1, ref));
      if (record === "acquired") raw = opener.membership;
      const ask = () => session.selectMember(view.cursor, 1, ref, "unassigned");
      if (record === "redirect") {
        assertThrows(ask, Error, "WRITE_OUTCOME_UNKNOWN");
      } else assertEquals(!!ask(), record === "unassigned");
      assertEquals(
        writes,
        record === "unassigned" || record === "redirect" ? 1 : 0,
      );
      assert(selected === (writes ? target : opener));
      if (record === "unassigned") assertEquals(raw, null);
      if (record === "redirect" || record === "acquired") {
        assertEquals(raw, opener.membership);
      }
      session.close();
      t.assertDetached();
    },
  );
}

Deno.test("a multi-move keeps only untouched members and their original fallback", async () => {
  const t = await workspaceFixture();
  const from = t.tabs[1].membership, to = crypto.randomUUID();
  t.tabs[0].membership = from;
  for (let i = 0; i < 66; i++) t.tabs.push(t.makeTab(from));
  t.complete();
  const s = await t.admit();
  const { cursor, tabs, revision } = s.observe();
  for (let i = 1; i < tabs.length; i++) {
    assertEquals(s.moveMember(cursor, i, tabs[i].ref, to), {
      revision: revision + i,
      durability: "memory",
    });
    assert(!s.canMoveMember(cursor, i, tabs[i].ref));
  }
  assert(s.canMoveMember(cursor, 0, tabs[0].ref));
  assertEquals(t.tabs[0].membership, from);
  assert(t.tabs.slice(1).every((tab) => tab.membership === to));
  t.tabs[1].membership = from;
  assert(
    !s.moveMember(cursor, 1, tabs[1].ref, to),
    "an old ref cannot be replayed after an external reversal",
  );
  t.emit("TabSelect", t.tabs[0]);
  assert(!s.moveMember(cursor, 0, tabs[0].ref, to));
  assertThrows(() => s.changes(cursor), Error, "RESYNC_REQUIRED");
  const fresh = s.observe();
  assertEquals(fresh.revision, revision + tabs.length);
  assertEquals(fresh.tabs[1].membership, from);
  s.close();
});

for (
  const fault of [
    "identity",
    "claim",
    "closing",
    "pinned",
    "sharing",
    "membership",
    "refresh",
  ]
) {
  Deno.test(
    "a prior move check cannot bypass " + fault + " at commit",
    async () => {
      const tokens = new WeakMap<object, string>();
      const t = await workspaceFixture(
        undefined,
        true,
        (tab) => tokens.get(tab) ?? null,
      );
      const target = t.tabs[1], to = crypto.randomUUID();
      tokens.set(target, crypto.randomUUID());
      t.complete();
      const s = await t.admit();
      const { cursor, tabs } = s.observe();
      const ref = tabs[1].ref;
      assert(s.canMoveMember(cursor, 1, ref));
      if (fault === "identity") {
        tokens.set(target, crypto.randomUUID());
      }
      if (fault === "claim") target.extension = "other";
      if (fault === "closing") Object.assign(target, { closing: true });
      if (fault === "pinned") Object.assign(target, { pinned: true });
      if (fault === "sharing") {
        target.linkedBrowser._sharingState.webRTC.sharing = true;
      }
      if (fault === "membership") target.membership = crypto.randomUUID();
      const prior = target.membership;
      if (fault === "refresh") {
        s.observe();
        assertThrows(
          () => s.moveMember(cursor, 1, ref, to),
          Error,
          "RESYNC_REQUIRED",
        );
      } else assert(!s.moveMember(cursor, 1, ref, to));
      assertEquals(target.membership, prior);
      assert(!target.hidden);
      s.close();
    },
  );
}

Deno.test("a membership write failure neither retries nor abandons Core cleanup", async () => {
  for (const fault of ["before", "after", "retired"]) {
    const t = await workspaceFixture();
    t.complete();
    const s = await t.admit();
    const first = s.observe();
    const member = t.tabs[1],
      from = member.membership,
      to = crypto.randomUUID();
    s.apply(first.cursor, [first.tabs[1].ref]);
    const { cursor, tabs } = s.observe();
    const original = member.setAttribute.bind(member);
    let writes = 0;
    member.setAttribute = (key, value) => {
      writes++;
      if (fault !== "before") original(key, value);
      if (fault === "retired") t.disable();
      else throw new Error("failed membership write");
    };
    const commit = () => s.moveMember(cursor, 1, tabs[1].ref, to);
    assertThrows(commit, Error, "WRITE_OUTCOME_UNKNOWN");
    assertThrows(
      commit,
      Error,
      fault === "retired" ? "RETIRED" : "RESYNC_REQUIRED",
    );
    s.close();
    assertEquals(writes, 1);
    assertEquals(member.membership, fault === "before" ? from : to);
    assert(
      !member.hidden,
      "Core recovers the tab without rewriting membership",
    );
    t.assertDetached();
  }
});

Deno.test("a move cannot claim another hide or change a silently replaced selection", async () => {
  for (
    const fault of ["foreign", "selected", "other selection", "hidden", "after"]
  ) {
    const t = await workspaceFixture();
    t.complete();
    const s = await t.admit();
    const member = t.tabs[1],
      from = member.membership,
      to = crypto.randomUUID();
    const peer = t.makeTab(from);
    t.tabs.push(peer);
    if (fault === "foreign") member.hidden = true;
    if (fault === "after") {
      const first = s.observe();
      s.apply(first.cursor, [first.tabs[1].ref]);
    }
    const { cursor, tabs } = s.observe();
    if (fault === "hidden") member.hidden = true;
    if (fault === "selected") t.win.gBrowser.selectedTab = member;
    if (fault === "other selection") t.win.gBrowser.selectedTab = peer;
    const ok = fault === "foreign" || fault === "after";
    assertEquals(!!s.moveMember(cursor, 1, tabs[1].ref, to), ok, fault);
    if (fault === "after") member.extension = "extension";
    s.close();
    assertEquals(member.membership, ok ? to : from);
    assertEquals(
      member.hidden,
      fault !== "selected" && fault !== "other selection",
    );
  }
});

Deno.test("a workspace move rechecks one live member without replacing its observation", async () => {
  const t = await workspaceFixture();
  t.complete();
  const session = await t.admit();
  const { cursor, tabs } = session.observe();
  const candidate = t.tabs[1];
  const check = () => session.canMoveMember(cursor, 1, tabs[1].ref);
  assert(check());
  assert(!session.canMoveMember(cursor, 0, tabs[1].ref));
  assert(!session.canMoveMember(cursor, 1, tabs[0].ref));
  assert(!session.canMoveMember(cursor, 2, tabs[1].ref));
  candidate.extension = "other-owner";
  assert(!check());
  candidate.extension = "";
  candidate.membership = crypto.randomUUID();
  assert(!check());
  candidate.membership = tabs[1].membership;
  assert(check());
  assertEquals(session.changes(cursor), []);
  t.tabs[1] = t.makeTab(candidate.membership);
  assert(!check());
  t.tabs[1] = candidate;
  t.emit("TabMove", candidate);
  assert(!check());
  session.observe();
  assertThrows(check, Error, "RESYNC_REQUIRED");
  t.disable();
  assertThrows(check, Error, "RETIRED");
});

Deno.test("ending the optional identity trial requires a fresh observation but not a Workspaces restart", async () => {
  let active = true;
  const ids = new WeakMap<object, string>();
  const lookup = Object.assign(
    (tab: object) => active ? ids.get(tab) ?? null : null,
    {
      active: () => active,
    },
  );
  const t = await workspaceFixture(undefined, true, lookup);
  const member = t.tabs[1];
  ids.set(member, crypto.randomUUID());
  t.complete();
  const session = await t.admit();
  const first = session.observe();
  session.apply(first.cursor, [first.tabs[1].ref]);
  const before = session.observe();
  assert(member.hidden && before.tabs[1].hiddenByOwner);
  const priorMove = session.captureMove();
  const offered = session.observe();
  active = false;
  assert(!session.canMoveMember(offered.cursor, 1, offered.tabs[1].ref));
  assertThrows(
    () => session.apply(offered.cursor, [], [offered.tabs[1].ref]),
    Error,
    "STALE",
  );
  assertThrows(() => priorMove(), Error, "STALE");
  assert(member.hidden && session.current);
  const fresh = session.observe();
  assert(fresh.tabs[1].mutable && !fresh.tabs[1].hiddenByOwner);
  session.apply(fresh.cursor, [], [fresh.tabs[1].ref]);
  assert(!member.hidden);
  const again = session.observe();
  session.apply(again.cursor, [again.tabs[1].ref]);
  assert(member.hidden);
  session.close();
  assert(!member.hidden);
});

Deno.test("an earlier Core assignment fences the very first read without blocking new tabs", async () => {
  const assigned = new WeakSet<object>();
  const readable = new WeakMap<object, string>();
  const lookup = Object.assign((tab: object) => readable.get(tab) ?? null, {
    assigned: (tab: object) => assigned.has(tab),
  });
  const t = await workspaceFixture(undefined, true, lookup);
  const target = t.tabs[1], newTab = t.makeTab(target.membership);
  t.tabs.push(newTab);
  assigned.add(target);
  t.complete();
  const session = await t.admit();
  try {
    const first = session.observe();
    assert(!first.tabs[1].mutable && first.tabs[2].mutable);
    assert(!session.canMoveMember(first.cursor, 1, first.tabs[1].ref));
    assert(session.canMoveMember(first.cursor, 2, first.tabs[2].ref));
    assertThrows(
      () => session.apply(first.cursor, [first.tabs[1].ref]),
      Error,
      "DENIED",
    );
    assert(!target.hidden);
    readable.set(target, crypto.randomUUID());
    const fresh = session.observe();
    assert(session.canMoveMember(fresh.cursor, 1, fresh.tabs[1].ref));
    session.apply(fresh.cursor, [fresh.tabs[1].ref]);
    assert(target.hidden);
  } finally {
    session.close();
  }
  assert(!target.hidden);
});

for (const reacquire of [false, true]) {
  Deno.test(
    "losing a known identity cannot restore write access on a fresh observation, new admission " +
      reacquire,
    async () => {
      const ids = new WeakMap<object, string>();
      const t = await workspaceFixture(
        undefined,
        true,
        (tab) => ids.get(tab) ?? null,
      );
      const member = t.tabs[1], other = t.makeTab(member.membership);
      t.tabs.push(other);
      const id = crypto.randomUUID();
      ids.set(member, id);
      ids.set(other, crypto.randomUUID());
      t.complete();
      let s = await t.admit();
      try {
        const first = s.observe();
        assert(
          first.tabs[1].mutable &&
            s.canMoveMember(first.cursor, 1, first.tabs[1].ref),
        );
        ids.delete(member);
        if (reacquire) {
          s.close();
          s = await t.admit();
        }
        const next = s.observe();
        const original = member.membership;
        assert(!next.tabs[1].mutable);
        assert(!s.canMoveMember(next.cursor, 1, next.tabs[1].ref));
        assertEquals(
          s.moveMember(next.cursor, 1, next.tabs[1].ref, crypto.randomUUID()),
          false,
        );
        assertThrows(
          () => s.apply(next.cursor, [next.tabs[1].ref]),
          Error,
          "DENIED",
        );
        assert(!member.hidden && member.membership === original);
        assert(s.canMoveMember(next.cursor, 2, next.tabs[2].ref));
        s.apply(next.cursor, [next.tabs[2].ref]);
        assert(other.hidden);
        ids.set(member, id);
        const fresh = s.observe();
        assert(
          fresh.tabs[1].mutable &&
            s.canMoveMember(fresh.cursor, 1, fresh.tabs[1].ref),
        );
        s.apply(fresh.cursor, [fresh.tabs[1].ref]);
        assert(member.hidden);
      } finally {
        s.close();
      }
      assert(!member.hidden && !other.hidden);
    },
  );
}

Deno.test("an unidentified observation cannot replace a previous hide's ownership check", async () => {
  const t = fixture();
  const member = t.tabs[1];
  let id: string | null = crypto.randomUUID();
  t.complete();
  const session = await t.open(
    1,
    10000,
    undefined,
    (tab) => tab === member ? id : null,
  );
  const first = session.observe();
  session.apply(first.cursor, [first.tabs[1].ref]);
  assert(member.hidden);
  id = null;
  const unreadable = session.observe();
  assert(!unreadable.tabs[1].hiddenByOwner);
  assertThrows(
    () => session.apply(unreadable.cursor, [unreadable.tabs[1].ref]),
    Error,
    "DENIED",
  );
  assertThrows(
    () => session.apply(unreadable.cursor, [], [unreadable.tabs[1].ref]),
    Error,
    "DENIED",
  );
  id = crypto.randomUUID();
  session.close();
  assert(member.hidden, "a different record cannot inherit the old hide");
});

for (const operation of ["move", "hide"]) {
  Deno.test(`a replaced tab ID invalidates a pending ${operation} on the same DOM node`, async () => {
    const t = fixture();
    t.complete();
    const member = t.tabs[1];
    let id = crypto.randomUUID(), hides = 0;
    t.events.addEventListener("TabHide", () => hides++);
    const session = await t.open(
      1,
      10000,
      undefined,
      (tab) => tab === member ? id : null,
    );
    try {
      const { cursor, tabs } = session.observe();
      assert(session.canMoveMember(cursor, 1, tabs[1].ref));
      id = crypto.randomUUID();
      if (operation === "move") {
        assert(!session.canMoveMember(cursor, 1, tabs[1].ref));
      } else {
        assertThrows(
          () => session.apply(cursor, [tabs[1].ref]),
          Error,
          "STALE",
        );
      }
      assertEquals(hides, 0);
      assert(!member.hidden);
      const fresh = session.observe();
      assertEquals(fresh.tabs[1].persistentId, id);
      assert(session.canMoveMember(fresh.cursor, 1, fresh.tabs[1].ref));
      session.apply(fresh.cursor, [fresh.tabs[1].ref]);
      assert(member.hidden && hides === 1);
    } finally {
      session.close();
    }
  });
}

for (const operation of ["observe", "move", "hide", "show"]) {
  Deno.test(`an ID replaced during the last ownership read prevents ${operation}`, async () => {
    const t = fixture();
    t.complete();
    const member = t.tabs[1];
    member.hidden = operation === "show";
    let id = crypto.randomUUID(), reads = 0, writes = 0;
    const s = await t.open(
      1,
      10000,
      undefined,
      (tab) => tab === member ? id : null,
    );
    try {
      const { cursor, tabs } = s.observe();
      const ref = tabs[1].ref;
      for (const event of ["TabShow", "TabHide"]) {
        t.events.addEventListener(event, () => writes++);
      }
      const last = operation === "move" ? 1 : 2;
      t.win.SessionStore.getCustomTabValue = (tab) => {
        if (tab === member && ++reads === last) id = crypto.randomUUID();
        return tab.extension;
      };
      if (operation === "move") {
        assert(!s.canMoveMember(cursor, 1, ref));
      } else if (operation === "observe") {
        assertThrows(() => s.observe(), Error, "RESYNC_REQUIRED");
      } else {
        assertThrows(
          () =>
            operation === "hide"
              ? s.apply(cursor, [ref])
              : s.apply(cursor, [], [ref]),
          Error,
          "STALE",
        );
      }
      assertEquals(reads, last);
      assertEquals(writes, 0);
      assertEquals(member.hidden, operation === "show");
      if (operation === "move" || operation === "observe") {
        const fresh = s.observe();
        assertEquals(fresh.tabs[1].persistentId, id);
        assert(s.canMoveMember(fresh.cursor, 1, fresh.tabs[1].ref));
      }
    } finally {
      s.close();
    }
  });
}

async function restoredSplitFixture(
  lookup?: (tab: object) => string | null,
  owner?: { featureId: string; epoch: string; generation: number },
  managedLookup = false,
) {
  const t = await workspaceFixture(
    undefined,
    true,
    managedLookup ? lookup : undefined,
  );
  const left = t.tabs[1], right = t.makeTab(left.membership);
  t.tabs.push(right);
  const panes = [left, right];
  const wrapper = {
    tabs: [...panes],
    isConnected: true,
    ownerDocument: t.win.document,
    hidden: true,
    toggleAttribute(name: string, on: boolean) {
      assertEquals(name, "hidden");
      this.hidden = on;
    },
  };
  for (const tab of panes) {
    Object.assign(tab, { hidden: true, splitview: wrapper });
  }
  const shown: number[] = [];
  const browser = Object.assign(t.win.gBrowser, {
    floorpShowSplitPane(tab: typeof left, split: typeof wrapper) {
      assert(split === wrapper);
      shown.push(panes.indexOf(tab));
      tab.hidden = false;
      t.emit("TabShow", tab);
    },
    floorpRevealSplitWrapper(split: typeof wrapper) {
      assert(split === wrapper && !left.hidden && !right.hidden);
      assert(!left.extension && !right.extension);
      split.toggleAttribute("hidden", false);
    },
    showTab: () => {
      throw new Error("no recursive show");
    },
  });
  t.complete();
  const session = owner
    ? await openNamed(t, owner)
    : lookup && !managedLookup
    ? await t.open(1, 10000, undefined, lookup)
    : await t.admit();
  const reveal = () => {
    const view = session.observe();
    return session.revealSplit(view.cursor, 1, view.tabs[1].ref);
  };
  return { ...t, session, browser, reveal, left, right, wrapper, shown };
}

for (const hide of [false, true]) {
  Deno.test(
    "retirement during native " + (hide ? "hide" : "show") +
      " cannot change visibility",
    async () => {
      const t = fixture();
      t.complete();
      const target = t.tabs[1];
      target.hidden = !hide;
      const session = await t.open();
      const view = session.observe();
      const ref = view.tabs[1].ref;
      const browser = t.win.gBrowser;
      const writes: string[] = [];
      for (const op of ["hideTab", "showTab"] as const) {
        const change = browser[op];
        browser[op] = (tab, ...args: unknown[]) => {
          t.controller.abort();
          const options = args.at(-1) as { floorpCanApply?: () => boolean };
          if (options.floorpCanApply && !options.floorpCanApply()) return;
          writes.push(op);
          change(tab);
        };
      }
      assertThrows(
        () => session.apply(view.cursor, hide ? [ref] : [], hide ? [] : [ref]),
        Error,
        "RETIRED",
      );
      assertEquals(writes, []);
      assertEquals(target.hidden, !hide);
      assert(!session.current);
    },
  );
}

for (const boundary of [0, 1, 2]) {
  Deno.test(
    "retirement in the native split check blocks step " + boundary,
    async () => {
      const t = await restoredSplitFixture();
      const { browser, wrapper, left, right, shown } = t;
      const pane = browser.floorpShowSplitPane;
      const publish = browser.floorpRevealSplitWrapper;
      const check = (current?: () => boolean) => {
        if (shown.length === boundary) t.disable();
        return !current || current();
      };
      browser.floorpShowSplitPane = (tab, split, current?: () => boolean) => {
        if (check(current)) pane(tab, split);
      };
      browser.floorpRevealSplitWrapper = (split, current?: () => boolean) => {
        if (check(current)) publish(split);
      };
      assertThrows(t.reveal, Error, "RETIRED");
      assertEquals(shown, [0, 1].slice(0, boundary));
      assert(wrapper.hidden && !t.session.current);
      assertEquals([left.hidden, right.hidden], [boundary === 0, boundary < 2]);
      t.assertDetached();
    },
  );
}

for (const lost of ["left", "right", "selected"] as const) {
  Deno.test(
    "a new split observation cannot bypass an unavailable " + lost +
      " identity",
    async () => {
      const ids = new WeakMap<object, string>();
      const t = await restoredSplitFixture((tab) => ids.get(tab) ?? null);
      const tab = lost === "selected" ? t.tabs[0] : t[lost];
      const id = crypto.randomUUID();
      ids.set(tab, id);
      try {
        t.session.observe();
        ids.delete(tab);
        assert(!t.reveal());
        assertEquals(t.shown, []);
        assert(t.wrapper.hidden && t.left.hidden && t.right.hidden);
        ids.set(tab, id);
        assert(t.reveal());
        assertEquals(t.shown, [0, 1]);
      } finally {
        t.session.close();
      }
    },
  );
}

Deno.test("changing only the second pane ID prevents either split pane being shown", async () => {
  const ids = new WeakMap<object, string>();
  const { session, left, right, wrapper, shown, reveal } =
    await restoredSplitFixture((tab) => ids.get(tab) ?? null);
  try {
    ids.set(right, crypto.randomUUID());
    const { cursor, tabs } = session.observe();
    ids.set(right, crypto.randomUUID());
    assert(!session.revealSplit(cursor, 1, tabs[1].ref));
    assertEquals(shown, []);
    assert(left.hidden && right.hidden && wrapper.hidden);
    assert(reveal());
    assertEquals(shown, [0, 1]);
  } finally {
    session.close();
  }
});

for (
  const fault of [
    "ready",
    "left-lazy",
    "right-lazy",
    "both-lazy",
    "hidden",
    "sibling-hidden",
    "sibling-claim",
    "sibling-id",
    "source-id",
    "ordinary",
    "replaced",
    "moved",
    "extra",
    "unfinished",
    "wrong-selection",
    "inactive",
    "post-claim",
    "post-id",
    "post-replace",
    "retire",
    "redirect",
    "restore",
    "event",
  ]
) {
  Deno.test(
    "split selection is bound to the original pair: " + fault,
    async () => {
      const ids = new WeakMap<object, string>();
      const t = await restoredSplitFixture(
        (tab) => ids.get(tab) ?? null,
        undefined,
        true,
      );
      const { session, wrapper, left, right } = t;
      const browser = Object.assign(t.browser, {
        activeSplitView: null as typeof wrapper | null,
      });
      const original = browser.selectedTab;
      for (const tab of t.tabs) ids.set(tab, crypto.randomUUID());
      try {
        if (fault !== "hidden") assert(t.reveal());
        if (fault === "ordinary") {
          const other = t.makeTab(left.membership);
          ids.set(other, crypto.randomUUID());
          t.tabs.push(other);
        }
        const lazy = new Set<typeof left>();
        if (
          ["left-lazy", "both-lazy", "extra", "unfinished"].includes(fault)
        ) lazy.add(left);
        if (
          ["right-lazy", "both-lazy", "extra", "unfinished"].includes(fault)
        ) lazy.add(right);
        for (const pane of [left, right]) {
          Object.assign(pane, {
            hasAttribute: (key: string) => key === "pending" && lazy.has(pane),
          });
        }
        const { cursor, tabs, revision } = session.observe();
        const ask = () => session.selectMember(cursor, 2, tabs[2].ref, "split");
        const replace = () => {
          const newer = { ...wrapper };
          for (const tab of [left, right]) {
            Object.assign(tab, { splitview: newer });
          }
        };
        if (fault === "sibling-hidden") left.hidden = true;
        if (fault === "sibling-claim") left.extension = "other";
        if (fault === "sibling-id") ids.set(left, crypto.randomUUID());
        if (fault === "source-id") ids.set(original, crypto.randomUUID());
        if (fault === "replaced") replace();
        if (fault === "moved") t.emit("TabMove", left, true);
        let selected = original, writes = 0;
        const load = (tab: typeof left) => {
          t.win.dispatchEvent(new Event("SSWindowStateBusy"));
          t.win.dispatchEvent(new Event("SSWindowStateReady"));
          if (fault !== "unfinished" || tab !== left) lazy.delete(tab);
        };
        Object.defineProperty(browser, "selectedTab", {
          get: () => selected,
          set: (tab: typeof left) => {
            writes++;
            selected = tab;
            if (lazy.has(right)) load(right);
            browser.activeSplitView = fault === "inactive" ? null : wrapper;
            t.emit("TabSelect", tab, true);
            if (lazy.has(left)) load(left);
            if (fault === "extra") load(right);
            if (fault === "post-claim") left.extension = "other";
            if (fault === "post-id") ids.set(left, crypto.randomUUID());
            if (fault === "post-replace") replace();
            if (fault === "wrong-selection") selected = left;
            if (fault === "redirect") {
              selected = original;
              t.emit("TabSelect", original, true);
            }
            if (fault === "retire") session.close();
            if (fault === "restore") {
              t.win.dispatchEvent(new Event("SSWindowRestoring"));
            }
            if (fault === "event") t.emit("TabMove", original, true);
          },
        });
        if (["ready", "left-lazy", "right-lazy", "both-lazy"].includes(fault)) {
          assertEquals(ask(), { revision: revision + 1, durability: "memory" });
          assert(session.current && selected === right && !lazy.size);
          assertEquals(writes, 1);
          if (fault === "ready") {
            assertEquals(session.changes(cursor), [{
              event: "TabSelect",
              revision: revision + 1,
              origin: "workspaces",
            }]);
          } else {assertThrows(
              () => session.changes(cursor),
              Error,
              "RESYNC_REQUIRED",
            );}
          assert(session.observe().tabs[2].selected);
        } else if (
          [
            "hidden",
            "sibling-hidden",
            "sibling-claim",
            "sibling-id",
            "source-id",
            "ordinary",
            "replaced",
            "moved",
          ].includes(fault)
        ) {
          assert(!ask());
          assertEquals(writes, 0);
          assert(selected === original);
        } else {
          assertThrows(ask, Error, "WRITE_OUTCOME_UNKNOWN");
          assertEquals(writes, 1);
          assert(
            selected ===
              (fault === "redirect"
                ? original
                : fault === "wrong-selection"
                ? left
                : right),
          );
          if (session.current) assertThrows(ask, Error, "RESYNC_REQUIRED");
        }
        assertEquals(t.shown, fault === "hidden" ? [] : [0, 1]);
      } finally {
        session.close();
        t.assertDetached();
      }
    },
  );
}

for (const phase of ["before", "after"]) {
  for (
    const change of [
      "own",
      "sibling",
      "sharing",
      "membership",
      "pinned",
      "order",
      "wrapper",
      "hidden",
      "closing",
      "protected",
    ]
  ) {
    Deno.test(
      "the last ownership read cannot change a pane " + phase +
        " split selection: " + change,
      async () => {
        const t = await restoredSplitFixture();
        const { session, wrapper, browser, left, right } = t;
        const original = browser.selectedTab;
        const store = t.win.SessionStore;
        const read = store.getCustomTabValue;
        let selected = original, writes = 0, reads = 0, injected = false;
        try {
          assert(t.reveal());
          const view = session.observe();
          Object.assign(store, {
            getInternalObjectState: (tab: typeof left) => ({
              hiddenBy: tab.extension,
            }),
          });
          Object.defineProperty(browser, "selectedTab", {
            get: () => selected,
            set: (tab: typeof left) => {
              writes++;
              selected = tab;
              Object.assign(browser, { activeSplitView: wrapper });
              t.emit("TabSelect", tab, true);
            },
          });
          store.getCustomTabValue = (tab) => {
            const value = read(tab);
            if (tab === right && ++reads === (phase === "before" ? 2 : 3)) {
              injected = true;
              switch (change) {
                case "own":
                  right.extension = "other";
                  break;
                case "sibling":
                  left.extension = "other";
                  break;
                case "sharing":
                  left.linkedBrowser._sharingState.webRTC.sharing = true;
                  break;
                case "membership":
                  left.membership = crypto.randomUUID();
                  break;
                case "pinned":
                  Object.assign(left, { pinned: true });
                  break;
                case "order":
                  wrapper.tabs.reverse();
                  break;
                case "wrapper":
                  wrapper.hidden = true;
                  break;
                case "hidden":
                  left.hidden = true;
                  break;
                case "closing":
                  Object.assign(left, { closing: true });
                  break;
                case "protected":
                  Object.assign(left, {
                    hasAttribute: (name: string) =>
                      name === "floorp-disablehistory",
                  });
                  break;
              }
            }
            return value;
          };
          const ask = () =>
            session.selectMember(view.cursor, 2, view.tabs[2].ref, "split");
          if (phase === "before") assert(!ask());
          else assertThrows(ask, Error, "WRITE_OUTCOME_UNKNOWN");
          assert(injected);
          assertEquals(writes, phase === "before" ? 0 : 1);
          assert(selected === (phase === "before" ? original : right));
          assertEquals(left.extension, change === "sibling" ? "other" : "");
          assertEquals(right.extension, change === "own" ? "other" : "");
          assert(session.current);
        } finally {
          store.getCustomTabValue = read;
          session.close();
          t.assertDetached();
        }
      },
    );
  }
}

Deno.test("a split-only switch can reveal the original pair without granting ordinary visibility or moves", async () => {
  const { session, browser, reveal, left, right, wrapper, shown } =
    await restoredSplitFixture();
  const original = browser.selectedTab;
  const { tabs, cursor } = session.observe();
  assert(!tabs[1].mutable && !tabs[2].mutable);
  assert(!session.canMoveMember(cursor, 1, tabs[1].ref));
  assert(!session.revealSplit(cursor, 1, tabs[2].ref));
  assertThrows(() => session.apply(cursor, [], [tabs[1].ref]), Error, "DENIED");
  assert(reveal());
  assert(!left.hidden && !right.hidden && !wrapper.hidden);
  assert(browser.selectedTab === original);
  assert(reveal(), "the visible pair remains a valid target");
  assertEquals(shown, [0, 1]);
  session.close();
});

Deno.test("no split reveal with an ordinary candidate, another owner or a stale observation", async () => {
  for (
    const fault of [
      "ordinary",
      "claimed",
      "moved",
      "foreign",
      "old",
      "incomplete-runtime",
      "replacement-selection",
      "reversed",
      "pinned",
      "sharing",
      "replaced",
      "stale",
    ]
  ) {
    const { session, browser, left, right, wrapper, shown, makeTab, emit } =
      await restoredSplitFixture();
    if (fault === "ordinary") browser.tabs.push(makeTab(left.membership));
    if (fault === "old") Reflect.deleteProperty(browser, "floorpShowSplitPane");
    if (fault === "incomplete-runtime") {
      Reflect.deleteProperty(browser, "floorpRevealSplitWrapper");
    }
    const { cursor, tabs } = session.observe();
    if (fault === "claimed") right.extension = "extension";
    if (fault === "replacement-selection") {
      browser.selectedTab = browser.tabs[0] = makeTab(crypto.randomUUID());
    }
    if (fault === "reversed") wrapper.tabs.reverse();
    if (fault === "moved") right.membership = crypto.randomUUID();
    if (fault === "foreign") right.ownerDocument = {};
    if (fault === "pinned") Object.assign(left, { pinned: true });
    if (fault === "sharing") {
      right.linkedBrowser._sharingState.webRTC.sharing = true;
    }
    if (fault === "replaced") {
      const replacement = { ...wrapper };
      for (const tab of wrapper.tabs) {
        Object.assign(tab, { splitview: replacement });
      }
    }
    if (fault === "stale") emit("TabMove", left);
    assert(!session.revealSplit(cursor, 1, tabs[1].ref), fault);
    assertEquals(shown, [], fault);
    assert(left.hidden && right.hidden && wrapper.hidden);
    session.close();
  }
});

Deno.test("TabShow cannot transfer a split reveal to a new owner, order, wrapper or generation", async () => {
  for (
    const fault of ["claim", "move", "reorder", "replace", "select", "stop"]
  ) {
    const {
      session,
      browser,
      left,
      right,
      wrapper,
      shown,
      events,
      reveal,
      disable,
    } = await restoredSplitFixture();
    events.addEventListener("TabShow", () => {
      if (fault === "claim") right.extension = "claimed";
      if (fault === "move") right.membership = crypto.randomUUID();
      if (fault === "reorder") wrapper.tabs.reverse();
      if (fault === "replace") Object.assign(left, { splitview: {} });
      if (fault === "select") browser.selectedTab = right;
      if (fault === "stop") disable();
    }, { once: true });
    if (fault === "stop") assertThrows(reveal, Error, "RETIRED");
    else assert(!reveal(), fault);
    assertEquals(shown, [0], fault);
    assert(!left.hidden && right.hidden && wrapper.hidden);
    if (fault === "claim") {
      assertEquals(right.extension, "claimed");
      assert(!reveal());
      right.extension = "";
      assert(reveal());
      assertEquals(shown, [0, 1]);
    }
    session.close();
  }
});

for (const before of ["first pane", "second pane", "wrapper"] as const) {
  Deno.test(
    "a split claim during the last owner read prevents the " + before,
    async () => {
      const tokens = new WeakMap<object, string>();
      const claimed = new WeakSet<object>();
      const t = await restoredSplitFixture((tab, unclaimed = false) =>
        unclaimed && claimed.has(tab) ? null : tokens.get(tab) ?? null
      );
      const { session, browser, left, right, wrapper, shown } = t;
      try {
        for (const tab of t.tabs) tokens.set(tab, crypto.randomUUID());
        const { cursor, tabs } = session.observe();
        const expected = before === "first pane"
          ? []
          : before === "second pane"
          ? [0]
          : [0, 1];
        const store = t.win.SessionStore;
        const read = store.getCustomTabValue;
        let rightReads = 0, wrapperCalls = 0;
        const revealWrapper = browser.floorpRevealSplitWrapper;
        browser.floorpRevealSplitWrapper = (split) => {
          wrapperCalls++;
          revealWrapper(split);
        };
        const peer = expected.length === 0 ? right : left;
        store.getCustomTabValue = (tab) => {
          const result = read(tab);
          if (
            tab === right && ++rightReads > 1 &&
            shown.length === expected.length
          ) {
            store.getCustomTabValue = read;
            claimed.add(peer);
            peer.extension = "other";
          }
          return result;
        };
        assert(!session.revealSplit(cursor, 1, tabs[1].ref));
        assert(claimed.has(peer) && session.current && wrapper.hidden);
        assertEquals(shown, expected);
        assertEquals(wrapperCalls, 0);
        assertEquals(peer.extension, "other");
        assertEquals(browser.selectedTab, t.tabs[0]);
        claimed.delete(peer);
        peer.extension = "";
        assert(t.reveal());
        assertEquals(shown, [0, 1]);
        assertEquals(wrapperCalls, 1);
      } finally {
        session.close();
      }
    },
  );

  Deno.test(
    "a final split ownership read can retire Workspaces before the " + before,
    async () => {
      const t = await restoredSplitFixture();
      const { session, browser, left, right, wrapper, shown } = t;
      const selected = browser.selectedTab;
      const { cursor, tabs } = session.observe();
      const expected = before === "first pane"
        ? []
        : before === "second pane"
        ? [0]
        : [0, 1];
      const store = t.win.SessionStore;
      const read = store.getCustomTabValue;
      let rightReads = 0, wrapperCalls = 0;
      const revealWrapper = browser.floorpRevealSplitWrapper;
      browser.floorpRevealSplitWrapper = (split) => {
        wrapperCalls++;
        revealWrapper(split);
      };
      store.getCustomTabValue = (tab) => {
        // The first pass binds the pair. Retire on the final pane check
        // after authorization, before the next native write.
        if (
          tab === right && ++rightReads > 1 && shown.length === expected.length
        ) {
          store.getCustomTabValue = read;
          t.disable();
        }
        return read(tab);
      };
      assertThrows(
        () => session.revealSplit(cursor, 1, tabs[1].ref),
        Error,
        "RETIRED",
      );
      assert(!session.current && browser.selectedTab === selected);
      t.assertDetached();
      assertEquals(shown, expected);
      assertEquals(wrapperCalls, 0);
      assert(wrapper.hidden);
      assertEquals([left.hidden, right.hidden], [
        expected.length < 1,
        expected.length < 2,
      ]);
    },
  );
}

function openNamed(
  t: ReturnType<typeof fixture>,
  owner: { featureId: string; epoch: string; generation: number },
  initial?: string[],
) {
  return openTabSession(t.win, owner, {
    eligible: () => true,
    uuid: () => crypto.randomUUID(),
    now: () => 0,
    signal: t.controller.signal,
    initialVisibilityCandidates: initial,
  });
}
Deno.test("a different identity during Ready cannot inherit the initial visibility choice", async () => {
  const t = fixture();
  const owner = { featureId: "other", epoch: "owner", generation: 1 };
  const pending = openNamed(t, owner, ["workspaces"]);
  owner.featureId = "workspaces";
  t.complete();
  try {
    await assertRejects(() => pending, Error, "RESOURCE_CONFLICT");
    const normal = await t.open(2);
    assert(normal.current);
    normal.close();
  } finally {
    t.controller.abort();
  }
});
Deno.test("the approved identity and event origin are sampled once, before waiting for Ready", async () => {
  const t = fixture();
  let reads = 0;
  const owner = {
    get featureId() {
      reads++;
      return "workspaces";
    },
    epoch: "first",
    generation: 1,
  };
  const pending = openNamed(t, owner, ["workspaces"]);
  t.complete();
  try {
    const session = await pending;
    Object.defineProperty(owner, "featureId", { value: "other" });
    const v = session.observe();
    session.apply(v.cursor, [v.tabs[1].ref]);
    assertEquals(session.changes(v.cursor), [{
      event: "TabHide",
      origin: "workspaces",
      revision: v.revision + 1,
    }]);
    assertEquals(reads, 1);
    session.close();
    assert(!t.tabs[1].hidden);
  } finally {
    t.controller.abort();
  }
});
Deno.test("a split-only reveal stays bound to its original admitted policy", async () => {
  const owner = { featureId: "other", epoch: "first", generation: 1 };
  const t = await restoredSplitFixture(undefined, owner);
  try {
    owner.featureId = "workspaces";
    assert(!t.reveal());
    assertEquals(t.shown, []);
    assert(t.left.hidden && t.right.hidden && t.wrapper.hidden);
  } finally {
    t.session.close();
  }
});
Deno.test("an invalid generation cannot withdraw an automatic hide before rejection", async () => {
  for (
    const invalid of [{ generation: 0 }, { epoch: "" }, { featureId: "" }, {
      featureId: "x".repeat(129),
    }]
  ) {
    const t = fixture();
    t.complete();
    const current = await t.open(1, 10000, ["workspaces"]);
    try {
      const v = current.observe();
      current.apply(v.cursor, [v.tabs[1].ref]);
      const owner = {
        featureId: "other",
        epoch: "other",
        generation: 1,
        ...invalid,
      };
      await assertRejects(
        () => openNamed(t, owner, ["other"]),
        Error,
        "invalid visibility owner",
      );
      assert(current.current && t.tabs[1].hidden);
      current.close();
      assert(!t.tabs[1].hidden);
    } finally {
      t.controller.abort();
    }
  }
});

const pendingOpen = (
  t: ReturnType<typeof fixture>,
  id: string,
  signal: AbortSignal = t.controller.signal,
  plan?: string[],
) =>
  openTabSession(t.win, {
    featureId: id,
    epoch: crypto.randomUUID(),
    generation: 1,
  }, {
    uuid: () => crypto.randomUUID(),
    now: () => 0,
    eligible: () => true,
    signal,
    initialVisibilityCandidates: plan,
    waitForRestore: true,
  }).then((s: { close(): void }) => {
    s.close();
    return "admitted";
  }, (e: Error) => e.message);
async function immediate(pending: Promise<string>) {
  // The over-limit command must settle without a Ready or a timer.
  await Promise.resolve();
  return await Promise.race([pending, Promise.resolve("pending")]);
}
Deno.test("tab readiness reserves at most 16 waits before declarations, timers or restore listeners", async () => {
  const t = fixture(), peer = fixture();
  const timers = new Set<number>();
  let created = 0;
  t.win.setTimeout = new Proxy(t.win.setTimeout, {
    apply() {
      timers.add(++created);
      return created;
    },
  });
  t.win.clearTimeout = (id) => {
    if (typeof id === "number") timers.delete(id);
  };
  const controls = Array.from({ length: 16 }, () => new AbortController());
  const work = controls.map((c, i) => pendingOpen(t, "test-" + i, c.signal));
  try {
    assertEquals(timers.size, 16);
    for (let i = 0; i < 32; ++i) {
      const overflow = pendingOpen(t, "over", undefined, ["over"]);
      work.push(overflow);
      assertEquals(await immediate(overflow), "QUOTA_EXCEEDED");
    }
    assertEquals(created, 16);
    peer.complete();
    const live = await peer.open();
    assert(live.current);
    live.close();
    controls[0].abort();
    assertEquals(await work[0], "RETIRED");
    assertEquals(timers.size, 15);
    const renewed = pendingOpen(t, "replacement");
    work.push(renewed);
    assertEquals(await immediate(renewed), "pending");
    assertEquals(timers.size, 16);
  } finally {
    for (const c of controls) c.abort();
    t.controller.abort();
    await Promise.all(work);
    assertEquals(timers.size, 0);
  }
  t.complete();
  const fresh = await requestPolicy(
    t,
    "workspaces",
    ["workspaces"],
    new AbortController().signal,
  );
  assert(fresh.current);
  fresh.close();
});
Deno.test("tab readiness bounds total and per-feature pending admissions across documents", async () => {
  const windows = Array.from({ length: 96 }, () => fixture());
  const pending: Promise<string>[] = [];
  const extra = fixture();
  try {
    for (const [i, t] of windows.entries()) {
      for (let j = 0; j < 16; ++j) {
        pending.push(pendingOpen(t, "test-" + Math.floor(i / 8)));
      }
      if (i === 7) {
        const full = pendingOpen(extra, "test-0");
        pending.push(full);
        assertEquals(await immediate(full), "QUOTA_EXCEEDED");
        const admitted = fixture();
        admitted.complete();
        assertEquals(await pendingOpen(admitted, "test-1"), "admitted");
      }
    }
    const global = pendingOpen(extra, "independent");
    pending.push(global);
    assertEquals(await immediate(global), "QUOTA_EXCEEDED");
    windows[0].win.dispatchEvent(new Event("unload"));
    assertEquals(
      await Promise.all(pending.slice(0, 16)),
      Array(16).fill("RETIRED"),
    );
    extra.complete();
    assertEquals(await pendingOpen(extra, "test-0"), "admitted");
    assertEquals(await pendingOpen(extra, "independent"), "admitted");
  } finally {
    for (const t of [...windows, extra]) t.controller.abort();
    await Promise.all(pending);
  }
});
Deno.test("repeated cancellation does not accumulate callbacks on the same pending startup promises", async () => {
  const t = fixture();
  const calls = [0, 0, 0];
  for (const [i, d] of [t.ready, t.initialized, t.restored].entries()) {
    d.promise.then = new Proxy(d.promise.then, {
      apply(fn, that, args) {
        calls[i]++;
        return Reflect.apply(fn, that, args);
      },
    });
  }
  for (let i = 0; i < 64; i++) {
    const cancelled = new AbortController();
    const pending = pendingOpen(t, "workspaces", cancelled.signal);
    cancelled.abort();
    assertEquals(await pending, "RETIRED");
  }
  const fresh = t.open();
  t.complete();
  const s = await fresh;
  assert(s.current);
  s.close();
  assertEquals(calls, [1, 1, 1]);
});

Deno.test("a shared startup rejection releases every waiter and accepts fresh milestones", async () => {
  const t = fixture();
  const first = Array.from(
    { length: 16 },
    (_, i) => pendingOpen(t, "trial-" + i),
  );
  t.ready.reject(new Error("private fixture must not be forwarded"));
  assertEquals(await Promise.all(first), Array(16).fill("NOT_READY"));
  t.win.delayedStartupPromise = Promise.resolve();
  const next = Array.from(
    { length: 16 },
    (_, i) => pendingOpen(t, "next-" + i),
  );
  await Promise.resolve();
  assertEquals(await immediate(next[15]), "pending");
  t.win.dispatchEvent(new Event("SSWindowRestoring"));
  assertEquals(await Promise.all(next), Array(16).fill("RETIRED"));
  t.complete();
  t.win.dispatchEvent(new Event("SSWindowStateReady"));
  await assertRejects(t.open, Error, "NOT_READY");
  t.win.dispatchEvent(new Event("SSWindowStateBusy"));
  t.win.dispatchEvent(new Event("SSWindowStateReady"));
  const s = await t.open();
  assert(s.current);
  s.close();
});

Deno.test("a shared startup promise never confuses the cancelled window with its peer", async () => {
  const t = fixture(), peer = fixture();
  const native = t.ready.promise;
  const cancelled = pendingOpen(t, "workspaces");
  peer.win.delayedStartupPromise = native;
  peer.win.SessionStore.promiseInitialized = native;
  peer.win.SessionStore.promiseAllWindowsRestored = native;
  const enabled = peer.open();
  t.controller.abort();
  assertEquals(await cancelled, "RETIRED");
  t.complete();
  const session = await enabled;
  assert(session.current);
  const before = session.observe();
  assertEquals(before.tabs.length, peer.tabs.length);
  session.apply(before.cursor, [before.tabs[1].ref]);
  assert(peer.tabs[1].hidden && !t.tabs[1].hidden);
  session.close();
  assert(!peer.tabs[1].hidden);
});
