// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertThrows } from "@std/assert";

async function fixture() {
  const cleanup = new DisposableStack();
  const mock = (name: string, value: unknown) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    cleanup.defer(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  };
  mock("ChromeUtils", {
    importESModule: () => ({
      setTimeout,
      clearTimeout,
      PrivateBrowsingUtils: { isWindowPrivate: () => false },
    }),
  });
  mock("Services", {
    uuid: { generateUUID: () => crypto.randomUUID() },
    scriptSecurityManager: { getSystemPrincipal: () => ({}) },
  });
  const { AppMenuRegistry } = await import(
    new URL(
      "../../browser-features/modules/modules/feature-host/AppMenuRegistry.sys.mts",
      import.meta.url,
    ).href
  );
  const opened: string[] = [];
  const win = Object.assign(new EventTarget(), {
    closed: false,
    toolbar: { visible: true },
    location: { href: "chrome://browser/content/browser.xhtml" },
    document: {
      documentElement: { getAttribute: () => "navigator:browser" },
      getElementById: () => ({ getAttribute: () => "false" }),
    },
    gBrowser: { addTab: (url: string) => opened.push(url) },
    PanelUI: { hide() {} },
  });
  const registry = new AppMenuRegistry();
  const claim = registry.claimHost("hub-panel-menu", "test");
  cleanup.defer(() => claim.release());
  const publish = async (
    generation = 1,
    onFailure: (
      owner: unknown,
      id: string,
      error: Error,
      kind: string,
    ) => void = () => {
      throw new Error("unexpected menu failure");
    },
  ) => {
    const lease = registry.beginGeneration(
      { featureId: claim.featureId, hostEpoch: claim.hostEpoch, generation },
      onFailure,
      () => true,
    );
    registry.stageDescriptor(lease, { command: "open-hub" });
    const { signal } = new AbortController();
    await registry.stageAndWait(lease, [win], signal);
    await registry.publishAndWait(lease, [win], signal);
    registry.prepareEnable(lease);
    registry.enable(lease);
    return lease;
  };
  const adapter = { render: () => "rendered", setEnabled() {}, remove() {} };
  return {
    registry,
    win,
    publish,
    adapter,
    opened,
    [Symbol.dispose]: () => cleanup.dispose(),
  };
}

Deno.test("an adapter cannot impersonate the registry readiness deadline", async () => {
  using t = await fixture();
  const connection = t.registry.registerAdapter(t.win, t.adapter);
  const kinds: string[] = [];
  const lease = await t.publish(1, (_owner, _id, _error, kind) => {
    kinds.push(kind);
  });
  const spoof = new Error("app-menu adapter readiness timed out");
  assert(connection.reportFailure(lease.owner, spoof));
  assertEquals(kinds, ["render"]);
  assertEquals(connection.invoke(lease.owner), false);
  t.registry.revoke(lease);
  connection.dispose();
});

Deno.test("revoking a menu consumes its delivery before remove can dispose the same adapter", async () => {
  using t = await fixture();
  const removed: string[] = [];
  const connection = t.registry.registerAdapter(t.win, {
    ...t.adapter,
    remove(_request: unknown, reason: string) {
      removed.push(reason);
      connection.dispose();
    },
  });
  const lease = await t.publish();
  assertEquals(t.registry.revoke(lease, "replacement"), []);
  assertEquals(t.registry.revoke(lease), []);
  assertEquals(removed, ["replacement"]);
  assertEquals(t.registry.diagnosticsForTests.connections, 0);
  assertEquals(connection.invoke(lease.owner), false);
});

Deno.test("a reentrant menu registration keeps the only acknowledged connection", async () => {
  using t = await fixture();
  const { registry, win, adapter } = t;
  const nested = { ...adapter, remove: () => removed++ };
  let removed = 0;
  let current: { invoke(owner: unknown): boolean; dispose(): void } | undefined;
  const previous = registry.registerAdapter(win, {
    ...adapter,
    remove() {
      current = registry.registerAdapter(win, nested);
    },
  });
  const lease = await t.publish();
  assertThrows(
    () => registry.registerAdapter(win, adapter),
    Error,
    "replaced during cleanup",
  );
  assert(current);
  assertEquals(registry.diagnosticsForTests.connections, 1);
  assertEquals(registry.diagnosticsForTests.pendingAcknowledgements, 0);
  assertEquals(previous.invoke(lease.owner), false);
  assert(current.invoke(lease.owner));
  assertEquals(t.opened, ["about:hub"]);
  registry.revoke(lease);
  current.dispose();
  assertEquals(removed, 1);
  assertEquals(registry.diagnosticsForTests.connections, 0);
});

Deno.test("a synchronous menu readiness notification during disable keeps its acknowledgement", async () => {
  using t = await fixture();
  let available = true;
  let resumed = 0;
  const connection = t.registry.registerAdapter(t.win, {
    ...t.adapter,
    render: () => available ? "rendered" : null,
    setEnabled(_owner: unknown, enabled: boolean) {
      if (enabled || available) return;
      available = true;
      resumed++;
      connection.notifyReady();
    },
  });
  const lease = await t.publish();
  available = false;
  connection.notifyReady();
  assertEquals(resumed, 1);
  assertEquals(t.registry.diagnosticsForTests.pendingAcknowledgements, 0);
  assert(connection.invoke(lease.owner));
  assertEquals(t.opened, ["about:hub"]);
  t.registry.revoke(lease);
  connection.dispose();
});

Deno.test("a menu replacement acknowledged during disable cannot be put back on hold by its predecessor", async () => {
  using t = await fixture();
  let available = true;
  let current: { invoke(owner: unknown): boolean; dispose(): void } | undefined;
  const previous = t.registry.registerAdapter(t.win, {
    ...t.adapter,
    render: () => available ? "rendered" : null,
    setEnabled(_owner: unknown, enabled: boolean) {
      if (!enabled) current = t.registry.registerAdapter(t.win, t.adapter);
    },
  });
  const lease = await t.publish();
  available = false;
  previous.notifyReady();
  assert(current);
  assertEquals(t.registry.diagnosticsForTests.connections, 1);
  assertEquals(t.registry.diagnosticsForTests.pendingAcknowledgements, 0);
  assertEquals(previous.invoke(lease.owner), false);
  assert(current.invoke(lease.owner));
  assertEquals(t.opened, ["about:hub"]);
  t.registry.revoke(lease);
  current.dispose();
});

Deno.test("closing a menu window during disable does not rearm its readiness deadline", async () => {
  using t = await fixture();
  let available = true;
  const connection = t.registry.registerAdapter(t.win, {
    ...t.adapter,
    render: () => available ? "rendered" : null,
    setEnabled(_owner: unknown, enabled: boolean) {
      if (!enabled) t.registry.closeWindow(null, t.win);
    },
  });
  const lease = await t.publish();
  available = false;
  connection.notifyReady();
  assertEquals(t.registry.diagnosticsForTests.connections, 0);
  assertEquals(t.registry.diagnosticsForTests.pendingAcknowledgements, 0);
  assertEquals(connection.invoke(lease.owner), false);
  assertEquals(t.opened, []);
  t.registry.revoke(lease);
});

Deno.test("a menu still unavailable during a synchronous readiness signal disables just once", async () => {
  using t = await fixture();
  let available = true;
  let disables = 0;
  const connection = t.registry.registerAdapter(t.win, {
    ...t.adapter,
    render: () => available ? "rendered" : null,
    setEnabled(_owner: unknown, enabled: boolean) {
      if (!enabled && ++disables < 3) connection.notifyReady();
    },
  });
  const lease = await t.publish();
  available = false;
  connection.notifyReady();
  assertEquals(disables, 1);
  assertEquals(t.registry.diagnosticsForTests.pendingAcknowledgements, 1);
  assertEquals(connection.invoke(lease.owner), false);
  available = true;
  connection.notifyReady();
  assertEquals(t.registry.diagnosticsForTests.pendingAcknowledgements, 0);
  assert(connection.invoke(lease.owner));
  assertEquals(t.opened, ["about:hub"]);
  t.registry.revoke(lease);
  connection.dispose();
});

Deno.test("closing a retired menu lease cannot disconnect the current generation", async () => {
  using t = await fixture();
  const { registry, win, adapter } = t;
  const removed: number[] = [];
  const connection = registry.registerAdapter(win, {
    ...adapter,
    remove(request: { owner: { generation: number } }) {
      removed.push(request.owner.generation);
    },
  });
  const first = await t.publish();
  registry.revoke(first);
  const second = await t.publish(2);
  registry.closeWindow(first, win);
  assertEquals(registry.diagnosticsForTests.connections, 1);
  assertEquals(connection.invoke(first.owner), false);
  assert(connection.invoke(second.owner));
  assertEquals(t.opened, ["about:hub"]);
  registry.closeWindow(second, win);
  registry.revoke(second);
  assertEquals(removed, [1, 2]);
  assertEquals(registry.diagnosticsForTests.connections, 0);
});

Deno.test("a menu replaced while rendering cannot receive a stale fallback callback", async () => {
  using t = await fixture();
  const { registry, win, adapter } = t;
  const seen: string[] = [];
  const publishing = t.publish();
  registry.registerAdapter(win, {
    ...adapter,
    render() {
      registry.registerAdapter(win, {
        ...adapter,
        setFallback: () => seen.push("current"),
      });
      return "rendered";
    },
    setFallback: () => seen.push("replaced"),
  });
  const lease = await publishing;
  assertEquals(seen, ["current"]);
  registry.closeWindow(lease, win);
});

Deno.test("a failing fallback renderer emits a fixed operation without its exception", async () => {
  using t = await fixture();
  const records: unknown[][] = [];
  const previous = console.error;
  const owner = Symbol("qa");
  const connection = t.registry.registerAdapter(t.win, {
    ...t.adapter,
    setFallback(reason: string | null) {
      if (reason) throw new Error("https://private.invalid/form?q=qa-secret");
    },
  });
  try {
    console.error = (...args: unknown[]) => {
      records.push(args);
    };
    t.registry.setFallback(owner, "verification-failed");
  } finally {
    console.error = previous;
    t.registry.setFallback(owner, null);
    connection.dispose();
  }
  assertEquals(records, [["[AppMenuRegistry] HUB fallback rendering failed"]]);
  assertEquals(t.registry.diagnosticsForTests.connections, 0);
});
