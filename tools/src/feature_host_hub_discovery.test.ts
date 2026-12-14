// SPDX-License-Identifier: MPL-2.0

import {
  assert,
  assertEquals,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";

// Each synthetic window has its own module global. The connection tests
// provide a real registry and a synchronous actor substitute.
const source = (await Deno.readTextFile(
  new URL(
    "../../browser-features/modules/modules/feature-host/HubPageDiscovery.sys.mts",
    import.meta.url,
  ),
)).replace(/^import [^;]+;$/gm, "")
  .replace(/^export /gm, "")
  .replaceAll("import.meta.env.MODE", '"test"');
const { create } = await import(
  "data:application/typescript," + encodeURIComponent(`
export function create(win, registry) {
  const globalThis = {}, featureRecovery = {blocked: false};
  const getSharedHubRegistry = () => registry;
  const launchDevPorts = () => ({});
  const getFeatureWindowIdentity = () => "primary";
  const isEligibleFeatureWindow = window => window === win && !window.closed;
  const Services = {
    prefs: {getStringPref: () => "test", getBoolPref: () => false},
    uuid: {generateUUID: () => crypto.randomUUID()},
    wm: {getEnumerator() {
      let pending = true;
      return {hasMoreElements: () => pending, getNext() {pending = false; return win;}};
    }},
  };
  ${source}
  const discovery = HubPageDiscoveryService.discoveryIdentityForTests();
  return {
    discover: () => discovery.discoverLiveHubDocuments(["primary"]),
    service: HubPageDiscoveryService, discovery,
  };
}
`)
);

interface LiveDocument {
  isLive(): boolean;
  close(): void;
  onClosed(callback: () => void): () => void;
  onParentClientAvailable(callback: () => void): () => void;
  ensureParentClient():
    | { requestId: string | null; connectionNonce: string }
    | null;
}

const kinds = ["progress", "TabClose", "unload"] as const;
type Kind = typeof kinds[number];

function fixture(registry?: unknown) {
  const context: { parent: null; currentWindowGlobal: object | null } = {
    parent: null,
    currentWindowGlobal: null,
  };
  function navigate() {
    context.currentWindowGlobal = {
      isClosed: false,
      documentURI: { spec: "about:hub" },
      browsingContext: context,
    };
  }
  navigate();
  const browser = {
    browsingContext: context,
    ownerDocument: { defaultView: {} },
  };
  const active = new Set<unknown>();
  const added: Kind[] = [], removed: Kind[] = [];
  const fault: { add?: Kind; remove?: Kind; close?: "gone" | "current" } = {};
  const failure = new Error("registration failed after adding the listener");
  function add(kind: Kind, listener: unknown) {
    active.add(listener);
    added.push(kind);
    if (kind === "TabClose" && fault.close) {
      if (fault.close === "gone") context.currentWindowGlobal = null;
      (listener as (event: unknown) => void)({
        target: { linkedBrowser: browser },
      });
    }
    if (fault.add === kind) throw failure;
  }
  function remove(kind: Kind, listener: unknown) {
    removed.push(kind);
    if (fault.remove === kind) throw new Error("removal unconfirmed");
    active.delete(listener);
  }
  const win = {
    closed: false,
    addEventListener: add,
    removeEventListener: remove,
    gBrowser: {
      browsers: [browser],
      tabContainer: { addEventListener: add, removeEventListener: remove },
      addTabsProgressListener: (listener: unknown) => add("progress", listener),
      removeTabsProgressListener: (listener: unknown) =>
        remove("progress", listener),
    },
  };
  browser.ownerDocument.defaultView = win;
  const { discover, service, discovery }: {
    discover(): LiveDocument[];
    service: {
      connectActor(
        actor: object,
        manager: object,
        id: string,
      ): ReturnType<LiveDocument["ensureParentClient"]>;
      handleAcknowledgement(actor: object, json: string): boolean;
    };
    discovery: {
      currentConnection(
        actor: object,
      ): ReturnType<LiveDocument["ensureParentClient"]>;
    };
  } = create(win, registry);
  return {
    discover,
    navigate,
    fault,
    failure,
    win,
    added,
    removed,
    active,
    service,
    discovery,
  };
}

async function connectionFixture() {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "ChromeUtils");
  Object.defineProperty(globalThis, "ChromeUtils", {
    configurable: true,
    value: { importESModule: () => ({ setTimeout, clearTimeout }) },
  });
  try {
    const { HubRegistry } = await import(
      new URL(
        "../../browser-features/modules/modules/feature-host/HubRegistry.sys.mts",
        import.meta.url,
      ).href
    );
    const registry = new HubRegistry({ epoch: "test" });
    const t = fixture(registry);
    const [browser] = t.win.gBrowser.browsers;
    const actor = {
      sendAsyncMessage(_name: string, _data: string) {},
    };
    const manager = Object.assign(
      browser.browsingContext.currentWindowGlobal!,
      {
        getActor: () => actor,
      },
    );
    Object.assign(browser.browsingContext, {
      top: { embedderElement: browser },
    });
    const [doc] = t.discover();
    return {
      doc,
      actor,
      registry,
      current: () => t.discovery.currentConnection(actor),
      connect: (id: string) => t.service.connectActor(actor, manager, id),
      ack: (requestId: string, connectionNonce: string) =>
        t.service.handleAcknowledgement(
          actor,
          JSON.stringify({
            type: "snapshot-ack",
            requestId,
            connectionNonce,
            epoch: "test",
            hubRevision: 0,
          }),
        ),
      [Symbol.dispose]: () => doc.close(),
    };
  } finally {
    if (previous) Object.defineProperty(globalThis, "ChromeUtils", previous);
    else Reflect.deleteProperty(globalThis, "ChromeUtils");
  }
}

Deno.test("HUB failed snapshot registration retires the actor binding and its nonce before retry", async () => {
  using t = await connectionFixture();
  let rejected = "";
  t.actor.sendAsyncMessage = (_name, json) => {
    rejected = JSON.parse(json).connectionNonce;
    throw Object.create(null);
  };
  assertThrows(() => t.connect("request"), Error, "HUB client snapshot failed");
  assert(rejected);
  assertEquals(t.registry.diagnosticsForTests.clients, 0);
  assertEquals(t.current(), null);
  assertEquals(t.doc.ensureParentClient()?.requestId, null);
  t.actor.sendAsyncMessage = () => {};
  const retry = t.connect("request");
  assert(retry && retry.connectionNonce !== rejected);
  assertStrictEquals(t.doc.ensureParentClient(), retry);
  assertStrictEquals(t.connect("request"), retry);
  assertEquals(t.registry.diagnosticsForTests.clients, 1);
  assert(!t.ack("request", rejected));
  assert(t.ack("request", retry.connectionNonce));
  t.doc.close();
  assertEquals(t.registry.diagnosticsForTests.clients, 0);
});

Deno.test("a failed HUB send cannot roll back a reentrant replacement", async () => {
  using t = await connectionFixture();
  t.actor.sendAsyncMessage = () => {
    t.actor.sendAsyncMessage = () => {};
    t.connect("new");
    throw Object.create(null);
  };
  assertThrows(() => t.connect("old"), Error, "HUB client snapshot failed");
  const current = t.current();
  assert(current && current.requestId === "new");
  assertStrictEquals(t.doc.ensureParentClient(), current);
  assertEquals(t.registry.diagnosticsForTests.clients, 1);
  assert(t.ack("new", current.connectionNonce));
});

Deno.test("HUB parent discovery preserves a request that arrives during its availability notification", async () => {
  using t = await connectionFixture();
  const once = t.doc.onParentClientAvailable(() => {
    once();
    t.connect("new");
  });
  const parent = t.doc.ensureParentClient();
  const current = t.current();
  assert(current && current.requestId === "new");
  assertStrictEquals(parent, current);
  assertStrictEquals(t.doc.ensureParentClient(), current);
  assert(t.ack("new", current.connectionNonce));
});

Deno.test("a failing HUB close listener and logger cannot prevent later cleanup", () => {
  const t = fixture();
  const [doc] = t.discover();
  let closed = 0;
  const fail = () => {
    throw Object.create(null);
  };
  doc.onClosed(fail);
  doc.onClosed(() => closed++);
  const previous = console.error;
  try {
    console.error = fail;
    doc.close();
    doc.close();
  } finally {
    console.error = previous;
  }
  assertEquals(closed, 1);
  assertEquals(t.active.size, 0);
});

Deno.test("repeated HUB discovery reuses the live document and close is idempotent", () => {
  const s = fixture();
  const [doc] = s.discover();
  assert(doc.isLive());
  assertStrictEquals(s.discover()[0], doc);
  assertEquals(s.active.size, 3);
  assertEquals(s.added.toSorted(), kinds.toSorted());
  let closed = 0;
  doc.onClosed(() => closed++);
  doc.close();
  doc.close();
  assertEquals(closed, 1);
  assert(!doc.isLive());
  assertEquals(s.removed.toSorted(), kinds.toSorted());
  assertEquals(s.active.size, 0);
});

for (const kind of kinds) {
  Deno.test(
    "HUB unwinds partial discovery when adding " + kind +
      " throws after registration",
    () => {
      const s = fixture();
      s.fault.add = kind;
      assertStrictEquals(assertThrows(s.discover), s.failure);
      assert(s.added.includes(kind));
      assertEquals(s.removed.toSorted(), s.added.toSorted());
      assertEquals(s.active.size, 0);
      delete s.fault.add;
      const [retry] = s.discover();
      assert(retry.isLive());
      assertEquals(s.active.size, 3);
      retry.close();
      assertEquals(s.active.size, 0);
    },
  );

  Deno.test(
    "HUB cannot register the same manager again after failed " + kind +
      " removal",
    () => {
      const s = fixture();
      const [doc] = s.discover();
      s.fault.remove = kind;
      doc.close();
      assert(!doc.isLive());
      assertEquals(s.removed.toSorted(), kinds.toSorted());
      assertEquals(s.active.size, 1);
      delete s.fault.remove;
      assertThrows(s.discover, Error);
      assertEquals(s.added.length, 3);
      s.navigate();
      const [replacement] = s.discover();
      assert(replacement.isLive());
      assertEquals(s.added.length, 6);
      replacement.close();
      assertEquals(s.active.size, 1);
    },
  );
}

Deno.test("HUB keeps the registration failure when rollback also fails", () => {
  const s = fixture();
  s.fault.add = "unload";
  s.fault.remove = "progress";
  assertStrictEquals(assertThrows(s.discover), s.failure);
  assertEquals(s.removed.toSorted(), s.added.toSorted());
  delete s.fault.add;
  delete s.fault.remove;
  assertThrows(s.discover, Error);
  assertEquals(s.active.size, 1);
});

for (const close of ["gone", "current"] as const) {
  Deno.test(
    "TabClose during HUB registration leaves no closed document when manager is " +
      close,
    () => {
      const s = fixture();
      s.fault.close = close;
      if (close === "gone") assertEquals(s.discover(), []);
      else assertThrows(s.discover, Error);
      assert(s.added.includes("TabClose"));
      assertEquals(s.active.size, 0);
    },
  );
}

Deno.test("HUB releases listeners from their original browser and tab container", () => {
  const s = fixture();
  const [doc] = s.discover();
  const wrong: string[] = [];
  const browser = s.win.gBrowser;
  browser.tabContainer = {
    ...browser.tabContainer,
    removeEventListener: () => wrong.push("TabClose"),
  };
  s.win.gBrowser = {
    ...browser,
    removeTabsProgressListener: () => wrong.push("progress"),
  };
  doc.close();
  assertEquals(wrong, []);
  assertEquals(s.removed.toSorted(), kinds.toSorted());
  assertEquals(s.active.size, 0);
});
