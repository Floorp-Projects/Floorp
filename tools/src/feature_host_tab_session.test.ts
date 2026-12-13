// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";

const { openTabSession } = await import(
  new URL(
    "../../browser-features/modules/modules/feature-host/TabSession.sys.mts",
    import.meta.url,
  ).href
);

function fixture() {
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
    hasAttribute: () => false,
    get url(): never {
      throw new Error("must not inspect URLs");
    },
  });
  const tabs = [makeTab(crypto.randomUUID()), makeTab(crypto.randomUUID())];
  const events = new EventTarget();
  function emit(type: string, tab: typeof tabs[number]) {
    // Gecko dispatches on the tab and bubbles to the container.
    const event = new Event(type);
    Object.defineProperty(event, "target", { value: tab });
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
  const controller = new AbortController();
  let eligible = true;
  let now = 0;
  const open = (generation = 1, deadline = 10000) =>
    openTabSession(win, {
      featureId: "workspaces",
      generation,
      epoch: crypto.randomUUID(),
    }, {
      eligible: () => eligible,
      now: () => now,
      uuid: () => crypto.randomUUID(),
      signal: controller.signal,
      deadline,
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
