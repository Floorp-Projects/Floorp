// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import type {
  HubClientConnection,
  HubLiveDocument,
} from "../../browser-features/modules/modules/feature-host/HubRegistryTypes.ts";

let clock = () => performance.now();

async function loadRegistry() {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "ChromeUtils");
  Object.defineProperty(globalThis, "ChromeUtils", {
    configurable: true,
    value: {
      now: () => clock(),
      importESModule: () => ({ setTimeout, clearTimeout }),
    },
  });
  try {
    return await import(
      new URL(
        "../../browser-features/modules/modules/feature-host/HubRegistry.sys.mts",
        import.meta.url,
      ).href
    );
  } finally {
    if (previous) Object.defineProperty(globalThis, "ChromeUtils", previous);
    else Reflect.deleteProperty(globalThis, "ChromeUtils");
  }
}

const { HubRegistry, HubRegistryError } = await loadRegistry();

function fixture(withEntry = false) {
  const registry = new HubRegistry({ epoch: "registry" });
  const claim = registry.claimHost("hub-probe", "host");
  const lease = registry.beginGeneration({
    featureId: claim.featureId,
    hostEpoch: claim.hostEpoch,
    generation: 1,
  });
  if (withEntry) {
    lease.registerDescriptor(JSON.stringify({
      localId: "sample",
      route: "/extensions/hub-probe/sample",
      titleKey: "hotfixHub.sample.title",
      navigation: { labelKey: "hotfixHub.sample.navigation", order: 10 },
      view: {
        kind: "message",
        titleKey: "hotfixHub.sample.title",
        bodyKey: "hotfixHub.sample.body",
        params: { version: "hub-v1" },
      },
    }));
  }
  registry.sealGeneration(lease);
  const controller = new AbortController();
  const publish = (...documents: HubLiveDocument[]) =>
    registry.publishGeneration(lease, documents, controller.signal);
  function drained() {
    assertEquals(registry.diagnosticsForTests.pendingAcknowledgements, 0);
    assertEquals(registry.diagnosticsForTests.pendingTimers, 0);
  }
  return {
    registry,
    claim,
    lease,
    controller,
    publish,
    drained,
    [Symbol.dispose]: () => claim.release(),
  };
}

function page(id = "page") {
  const available = new Set<() => void>();
  const closed = new Set<() => void>();
  const client: HubClientConnection = {
    clientId: id,
    connectionId: id,
    windowId: "primary",
    isClosed: () => false,
    onClosed: () => () => {},
    sendSnapshot() {},
  };
  const doc: HubLiveDocument = {
    documentId: id,
    windowId: client.windowId,
    isLive: () => true,
    ensureParentClient: () => null,
    onClosed(callback) {
      closed.add(callback);
      return () => closed.delete(callback);
    },
    onParentClientAvailable(callback) {
      available.add(callback);
      return () => available.delete(callback);
    },
  };
  return { doc, client, available, closed };
}

for (const phase of ["available", "closed", "client", "send"]) {
  Deno.test(
    "HUB unwinds all document waits after failed registration: " + phase,
    async () => {
      using t = fixture();
      const first = page("first"), second = page("second");
      const fail = () => {
        throw Object.create(null);
      };
      if (phase === "available") second.doc.onParentClientAvailable = fail;
      if (phase === "closed") second.doc.onClosed = fail;
      if (phase === "client" || phase === "send") {
        second.doc.ensureParentClient = () => second.client;
        if (phase === "client") second.client.onClosed = fail;
        else second.client.sendSnapshot = fail;
      }
      await assertRejects(
        () => t.publish(first.doc, second.doc),
        HubRegistryError,
        "HUB document registration failed",
      );
      t.drained();
      assertEquals(t.registry.diagnosticsForTests.clients, 0);
      for (const p of [first, second]) {
        assertEquals(p.available.size, 0);
        assertEquals(p.closed.size, 0);
      }
    },
  );
}

for (const phase of ["available", "closed"]) {
  Deno.test(
    "HUB handles late " + phase +
      " callback failure without deferring to timeout",
    async () => {
      using t = fixture();
      const p = page();
      const pending = t.publish(p.doc);
      const fail = () => {
        throw Object.create(null);
      };
      if (phase === "available") p.doc.ensureParentClient = fail;
      else p.doc.isLive = fail;
      const [wake] = phase === "available" ? p.available : p.closed;
      try {
        wake();
      } catch {
        t.controller.abort();
      }
      await assertRejects(
        () => pending,
        HubRegistryError,
        "HUB document registration failed",
      );
      t.drained();
      assertEquals(p.available.size, 0);
      assertEquals(p.closed.size, 0);
    },
  );
}

Deno.test("HUB abort retires callbacks before broken cleanup and logging can wake stale clients", async () => {
  using t = fixture();
  const p = page(), peer = page("peer");
  let calls = 0;
  p.doc.onParentClientAvailable = (wake) => {
    p.available.add(wake);
    return () => {
      wake();
      throw Object.create(null);
    };
  };
  const pending = t.publish(p.doc, peer.doc);
  p.doc.ensureParentClient = () => {
    calls++;
    return p.client;
  };
  const previous = console.error;
  try {
    console.error = () => {
      throw Object.create(null);
    };
    t.controller.abort(new Error("publication aborted in flight"));
    await assertRejects(() => pending, Error, "publication aborted in flight");
  } finally {
    console.error = previous;
  }
  for (const wake of p.available) wake();
  assertEquals(calls, 0);
  assertEquals(t.registry.diagnosticsForTests.clients, 0);
  assertEquals(p.closed.size, 0);
  assertEquals(peer.available.size, 0);
  assertEquals(peer.closed.size, 0);
  t.drained();
});

Deno.test("HUB no longer accepts a close callback left behind by an aborted document", async () => {
  using t = fixture();
  const p = page();
  p.doc.onClosed = (wake) => {
    p.closed.add(wake);
    return () => {};
  };
  const pending = t.publish(p.doc);
  t.controller.abort(new Error("publication cancelled by owner"));
  await assertRejects(() => pending, Error, "publication cancelled by owner");
  t.registry.registerClient(p.client);
  p.doc.ensureParentClient = () => p.client;
  p.doc.isLive = () => false;
  for (const wake of p.closed) wake();
  assertEquals(t.registry.diagnosticsForTests.clients, 1);
  t.registry.removeClient(p.client);
  t.drained();
});

Deno.test("HUB abort does not evaluate thrown properties", async () => {
  using t = fixture();
  let read = false;
  const reason = Object.defineProperty(Object.create(null), "message", {
    get() {
      read = true;
      throw Object.create(null);
    },
  });
  t.controller.abort(reason);
  await assertRejects(
    () => t.publish(page().doc),
    HubRegistryError,
    "publication aborted",
  );
  assertEquals(read, false);
  assertEquals(t.registry.diagnosticsForTests.hubRevision, 0);
  t.drained();
});

Deno.test("a failed abort-listener removal cannot strand HUB waits or replace the cancellation reason", async () => {
  using t = fixture();
  const p = page();
  const signal: EventTarget = t.controller.signal;
  const remove = signal.removeEventListener.bind(signal);
  signal.removeEventListener = (...args) => {
    remove(...args);
    throw Object.create(null);
  };
  const pending = t.publish(p.doc);
  t.controller.abort(new Error("abort after acknowledgement"));
  await assertRejects(() => pending, Error, "abort after acknowledgement");
  assertEquals(p.available.size, 0);
  assertEquals(p.closed.size, 0);
  t.drained();
});

Deno.test("HUB client subscriptions cannot outlive a synchronous close", () => {
  using t = fixture();
  const p = page();
  let cancelled = 0, sends = 0;
  p.client.onClosed = (close) => {
    close();
    return () => cancelled++;
  };
  p.client.sendSnapshot = () => sends++;
  t.registry.registerClient(p.client);
  assertEquals(t.registry.diagnosticsForTests.clients, 0);
  assertEquals(sends, 0);
  assertEquals(cancelled, 1);
});

Deno.test("a failed HUB close subscription cannot remove a later registration", () => {
  using t = fixture();
  const p = page();
  const callbacks: Array<() => void> = [];
  p.client.onClosed = (close) => {
    callbacks.push(close);
    if (callbacks.length === 1) throw Object.create(null);
    return () => {};
  };
  let rejected = false;
  try {
    t.registry.registerClient(p.client);
  } catch {
    rejected = true;
  }
  assert(rejected);
  assertEquals(t.registry.diagnosticsForTests.clients, 0);
  t.registry.registerClient(p.client);
  callbacks[0]();
  assertEquals(t.registry.diagnosticsForTests.clients, 1);
  callbacks[1]();
  assertEquals(t.registry.diagnosticsForTests.clients, 0);
});

for (const phase of ["publication", "disposal", "failed send"] as const) {
  Deno.test(
    "HUB continues past an unreadable client during " + phase,
    async () => {
      using t = fixture(true);
      const { client: lost } = page("lost"), { client: peer } = page("peer");
      let removed = 0, unreadable = false;
      const revisions: number[] = [];
      const gone = (): never => {
        throw Object.create(null);
      };
      lost.onClosed = () => () => {
        removed++;
      };
      lost.isClosed = () => unreadable ? gone() : false;
      lost.sendSnapshot = () => {
        if (phase === "failed send" && revisions.length) {
          unreadable = true;
          gone();
        }
      };
      peer.sendSnapshot = (data) =>
        revisions.push(JSON.parse(data).snapshot.hubRevision);
      t.registry.registerClient(lost);
      t.registry.registerClient(peer);
      unreadable = phase === "publication";
      await t.publish();
      assertEquals(revisions, [0, 1]);
      unreadable = true;
      t.lease.dispose();
      assertEquals(revisions, [0, 1, 2]);
      assertEquals(removed, 1);
      assertEquals(t.registry.diagnosticsForTests.clients, 1);
      assertEquals(t.registry.diagnosticsForTests.publishedEntries, 0);
      t.drained();
    },
  );
}

Deno.test("a synchronous HUB disposal cannot deliver an older revision to peers", async () => {
  using t = fixture(true);
  const { client: first } = page("first"), { client: second } = page("second");
  const revisions: number[] = [];
  first.sendSnapshot = (data) => {
    if (JSON.parse(data).snapshot.hubRevision === 1) t.lease.dispose();
  };
  second.sendSnapshot = (data) =>
    revisions.push(JSON.parse(data).snapshot.hubRevision);
  t.registry.registerClient(first);
  t.registry.registerClient(second);
  await assertRejects(
    () => t.publish(),
    HubRegistryError,
    "publication superseded",
  );
  assertEquals(revisions, [0, 2]);
  assertEquals(t.registry.diagnosticsForTests.publishedEntries, 0);
  t.drained();
});

Deno.test("failure from an older HUB send cannot erase a newer delivery", async () => {
  using t = fixture(true);
  const { client } = page();
  client.sendSnapshot = (data) => {
    if (JSON.parse(data).snapshot.hubRevision === 1) {
      t.lease.dispose();
      throw new Error("old delivery failed");
    }
  };
  t.registry.registerClient(client);
  await assertRejects(
    () => t.publish(),
    HubRegistryError,
    "publication superseded",
  );
  const ack = (hubRevision: number) =>
    t.registry.acknowledge(
      client,
      JSON.stringify({
        type: "snapshot-ack",
        epoch: "registry",
        hubRevision,
      }),
    );
  assertEquals(ack(1), false);
  assertEquals(ack(2), true);
  t.drained();
});

for (const action of ["publication", "removal", "existing"] as const) {
  Deno.test(
    "HUB rejects oversized " + action + " before changing the visible revision",
    async () => {
      using t = fixture(true);
      if (action !== "publication") await t.publish();
      const before = t.registry.getSnapshotForTests();
      let subscribed = 0;
      const docs = Array.from({ length: 129 }, (_, index) => {
        const { doc } = page("hub-" + index);
        doc.onParentClientAvailable = () => {
          subscribed++;
          return () => {};
        };
        return doc;
      });
      const { signal } = t.controller;
      const op = action === "publication"
        ? t.publish(...docs)
        : action === "removal"
        ? t.registry.publishRemoval(t.claim, docs, signal)
        : t.registry.waitForCurrentSnapshot(t.lease.owner, docs, signal);
      try {
        assertEquals(subscribed, 0);
        assertEquals(t.registry.getSnapshotForTests(), before);
        await assertRejects(
          () => op,
          HubRegistryError,
          "HUB publication wait limit",
        );
        t.drained();
      } finally {
        t.controller.abort();
        await Promise.allSettled([op]);
      }
    },
  );
}

Deno.test("HUB reserves removal slots before callbacks and returns them after abort", async () => {
  using t = fixture(true);
  const { signal } = t.controller;
  const first = page(), second = page("second");
  const batch = Array.from({ length: 128 }, (_, i) => page("m" + i).doc);
  let nested: Promise<unknown> | undefined;
  first.doc.onParentClientAvailable = () => {
    nested = t.registry.publishRemoval(t.claim, [second.doc], signal);
    return () => {};
  };
  batch[0] = first.doc;
  const removal = t.registry.publishRemoval(t.claim, batch, signal);
  try {
    assert(nested);
    assertEquals(t.registry.diagnosticsForTests.pendingAcknowledgements, 128);
    assertEquals(second.available.size, 0);
    await assertRejects(
      () => nested!,
      HubRegistryError,
      "HUB publication wait limit",
    );
    assertEquals(t.registry.diagnosticsForTests.hubRevision, 1);
  } finally {
    t.controller.abort(new Error("test completed"));
    await Promise.allSettled([removal, nested]);
  }
  t.drained();
  const again = t.registry.publishRemoval(
    t.claim,
    [second.doc],
    new AbortController().signal,
  );
  assertEquals(second.available.size, 1);
  second.doc.isLive = () => false;
  for (const close of second.closed) close();
  await again;
  t.drained();
});

Deno.test("an oversized HUB discovery cannot subscribe even the first document", () => {
  let connections = 0;
  const pages = Array.from({ length: 129 }, (_, index) => {
    const { doc, client } = page("test" + index);
    doc.ensureParentClient = () => {
      connections++;
      return client;
    };
    return doc;
  });
  const registry = new HubRegistry({
    epoch: "pressure",
    discovery: { discoverLiveHubDocuments: () => pages },
  });
  assertThrows(
    () => registry.captureW0(["primary"]),
    HubRegistryError,
    "HUB publication wait limit",
  );
  assertEquals(connections, 0);
  assertEquals(registry.diagnosticsForTests.clients, 0);
  assertEquals(registry.diagnosticsForTests.hubRevision, 0);
  pages.pop();
  assertEquals(registry.captureW0(["primary"]).length, 128);
  assertEquals(connections, 128);
  assertEquals(registry.diagnosticsForTests.clients, 128);
});

for (const stage of ["broadcast", "setup", "reply"] as const) {
  Deno.test(
    "HUB counts synchronous " + stage + " against its publication deadline",
    async () => {
      using t = fixture(true);
      const { client, doc, closed, available } = page();
      let elapsed = 0;
      let installed = 0;
      const advance = () => {
        elapsed += 2001;
      };
      clock = () => elapsed;
      try {
        if (stage === "broadcast") {
          client.sendSnapshot = (json) => {
            if (JSON.parse(json).snapshot.hubRevision > 0) advance();
          };
          t.registry.registerClient(client);
        }
        const listen = doc.onParentClientAvailable;
        doc.onParentClientAvailable = (callback) => {
          installed++;
          if (stage === "setup") advance();
          return listen(callback);
        };
        let live = true;
        doc.isLive = () => live;
        const pending = t.publish(doc);
        if (stage === "reply") advance();
        live = false;
        for (const close of closed) close();
        await assertRejects(
          () => pending,
          HubRegistryError,
          "publication acknowledgement timed out",
        );
        assertEquals(installed, stage === "broadcast" ? 0 : 1);
        assertEquals(available.size, 0);
        assertEquals(closed.size, 0);
        t.drained();
      } finally {
        clock = () => performance.now();
      }
    },
  );
}

for (const action of ["abort", "supersede", "expire"] as const) {
  Deno.test(
    "HUB rechecks " + action + " during acknowledgement teardown",
    async () => {
      using t = fixture(true);
      const { doc, available, closed } = page();
      let elapsed = 0;
      clock = () => elapsed;
      try {
        const listen = doc.onClosed;
        doc.onClosed = (callback) => {
          const unbind = listen(callback);
          return () => {
            unbind();
            if (action === "abort") {
              t.controller.abort(new Error("window retired"));
            }
            if (action === "supersede") t.lease.dispose();
            if (action === "expire") elapsed = 2000;
          };
        };
        const pending = t.publish(doc);
        doc.isLive = () => false;
        for (const close of closed) close();
        await assertRejects(
          () => pending,
          Error,
          action === "abort"
            ? "window retired"
            : action === "supersede"
            ? "publication superseded"
            : "publication acknowledgement timed out",
        );
        assertEquals(available.size, 0);
        assertEquals(closed.size, 0);
        t.drained();
      } finally {
        clock = () => performance.now();
      }
    },
  );
}
