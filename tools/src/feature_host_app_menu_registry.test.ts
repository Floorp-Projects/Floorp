// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";

async function fixture(now = () => performance.now()) {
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
    now,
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
  const makeWindow = () => {
    const target = Object.assign(new EventTarget(), {
      closed: false,
      toolbar: { visible: true },
      location: { href: "chrome://browser/content/browser.xhtml" },
      document: {
        documentElement: { getAttribute: () => "navigator:browser" },
        getElementById: () => ({ getAttribute: () => "false" }),
      },
      PanelUI: { hide() {} },
    });
    const createTab = () => ({
      isConnected: true,
      ownerDocument: target.document,
      hidden: false,
      closing: false,
    });
    const tabs = [createTab()];
    return Object.assign(target, {
      gBrowser: {
        tabs,
        selectedTab: tabs[0],
        addTab(url: string) {
          opened.push(url);
          const tab = createTab();
          tabs.push(tab);
          return tab;
        },
      },
    });
  };
  const win = makeWindow();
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
    windows = [win],
    isCurrent = () => true,
  ) => {
    const lease = registry.beginGeneration(
      { featureId: claim.featureId, hostEpoch: claim.hostEpoch, generation },
      onFailure,
      isCurrent,
    );
    registry.stageDescriptor(lease, { command: "open-hub" });
    const { signal } = new AbortController();
    await registry.stageAndWait(lease, windows, signal);
    await registry.publishAndWait(lease, windows, signal);
    registry.prepareEnable(lease);
    registry.enable(lease);
    return lease;
  };
  const adapter = { render: () => "rendered", setEnabled() {}, remove() {} };
  return {
    registry,
    win,
    makeWindow,
    publish,
    adapter,
    opened,
    [Symbol.dispose]: () => cleanup.dispose(),
  };
}

for (const phase of ["stage", "publish", "admit"] as const) {
  Deno.test(`a synchronous menu render cannot outlive its ${phase} deadline`, async () => {
    let now = 0;
    using t = await fixture(() => now);
    const { registry, win, adapter } = t;
    const lease = registry.beginGeneration(
      { featureId: "hub-panel-menu", hostEpoch: "test", generation: 1 },
      () => {},
      () => true,
    );
    registry.stageDescriptor(lease, { command: "open-hub" });
    const signal = new AbortController().signal;
    const connection = registry.registerAdapter(win, {
      ...adapter,
      render() {
        now += 50;
        return "rendered";
      },
    });
    if (phase !== "stage") {
      await registry.stageAndWait(
        lease,
        phase === "admit" ? [] : [win],
        signal,
        51,
      );
    }
    if (phase === "admit") {
      await registry.publishAndWait(lease, [], signal);
      registry.prepareEnable(lease);
      registry.enable(lease);
    }
    await assertRejects(
      () =>
        phase === "stage"
          ? registry.stageAndWait(lease, [win], signal, 50)
          : phase === "publish"
          ? registry.publishAndWait(lease, [win], signal, 50)
          : registry.admitWindow(lease, win, signal, 50),
      Error,
      "app-menu adapter readiness timed out",
    );
    connection.notifyReady();
    assertEquals(connection.invoke(lease.owner), false);
    assertEquals(registry.diagnosticsForTests.pendingAcknowledgements, 0);
    assertEquals(registry.revoke(lease), []);
    connection.dispose();
  });
}

Deno.test("each window retains its full menu readiness interval", async () => {
  let now = 0;
  using t = await fixture(() => now);
  const other = Object.assign(new EventTarget(), t.win);
  const windows = [t.win, other];
  const connections = windows.map((win) =>
    t.registry.registerAdapter(win, {
      ...t.adapter,
      render() {
        now += 1999;
        return "rendered";
      },
    })
  );
  const lease = await t.publish(1, undefined, windows);
  assertEquals(now, 4 * 1999);
  assert(connections.every((connection) => connection.invoke(lease.owner)));
  assertEquals(t.registry.diagnosticsForTests.pendingAcknowledgements, 0);
  assertEquals(t.registry.revoke(lease), []);
  for (const connection of connections) connection.dispose();
});

for (
  const step of [
    "setup",
    "notification",
    "failure",
    "render",
    "cleanup",
  ] as const
) {
  Deno.test(`late menu ${step} cannot race the readiness timer`, async () => {
    let now = 0;
    using t = await fixture(() => now);
    let available = true;
    let advancing = false;
    const failures: string[] = [];
    const connection = t.registry.registerAdapter(t.win, {
      ...t.adapter,
      render() {
        if (advancing && step === "render") now += 2_000;
        return available ? "rendered" : null;
      },
    });
    const lease = await t.publish(1, (_owner, _id, error, kind) => {
      failures.push(kind + " " + error.message);
    });
    const add = t.win.addEventListener.bind(t.win);
    t.win.addEventListener = (...args) => {
      add(...args);
      if (step === "setup") now += 2_000;
    };
    available = false;
    connection.notifyReady();
    assertEquals(
      t.registry.diagnosticsForTests.pendingAcknowledgements,
      step === "setup" ? 0 : 1,
    );
    const duringCleanup: boolean[] = [];
    const remove = t.win.removeEventListener.bind(t.win);
    t.win.removeEventListener = (...args) => {
      remove(...args);
      if (step === "cleanup") {
        now += 2_000;
        duringCleanup.push(connection.invoke(lease.owner));
      }
    };
    available = true;
    advancing = true;
    if (step === "notification") now += 2_000;
    if (step === "failure") {
      now += 2_000;
      assertEquals(
        connection.reportFailure(lease.owner, new Error("late")),
        false,
      );
    }
    connection.notifyReady();
    assertEquals(duringCleanup, step === "cleanup" ? [false] : []);
    assertEquals(connection.invoke(lease.owner), false);
    // Re-notifying before the failure reaches the host must not grant a new wait.
    connection.notifyReady();
    assertEquals(
      connection.reportFailure(lease.owner, new Error("late")),
      false,
    );
    assertEquals(connection.invoke(lease.owner), false);
    assertEquals(t.registry.diagnosticsForTests.pendingAcknowledgements, 0);
    assertEquals(t.opened, []);
    await Promise.resolve();
    assertEquals(failures, [
      "readiness-timeout app-menu adapter readiness timed out",
    ]);
    assertEquals(t.registry.revoke(lease), []);
    connection.dispose();
  });
}

for (const action of ["render", "forget", "revoke"] as const) {
  Deno.test(
    "a failing unload listener removal cannot strand a menu wait during " +
      action,
    async () => {
      using t = await fixture();
      const lease = t.registry.beginGeneration(
        { featureId: "hub-panel-menu", hostEpoch: "test", generation: 1 },
        () => {},
        () => true,
      );
      t.registry.stageDescriptor(lease, { command: "open-hub" });
      const control = new AbortController();
      let abortRemovals = 0;
      const signal: EventTarget = control.signal;
      const remove = signal.removeEventListener.bind(signal);
      signal.removeEventListener = (...args) => {
        abortRemovals++;
        remove(...args);
      };
      const pending = t.registry.stageAndWait(lease, [t.win], control.signal);
      assertEquals(t.registry.diagnosticsForTests.pendingAcknowledgements, 1);
      t.win.removeEventListener = () => {
        throw new Error("private-window-title");
      };
      if (action === "render") t.registry.registerAdapter(t.win, t.adapter);
      if (action === "forget") t.registry.forgetWindow(lease, t.win);
      const errors = t.registry.revoke(lease);
      assertEquals(t.registry.diagnosticsForTests.pendingAcknowledgements, 0);
      assertEquals(abortRemovals, 1);
      await assertRejects(
        () => pending,
        Error,
        "app-menu readiness cleanup failed",
      );
      assertEquals(errors.map((e: Error) => e.message), [
        "app-menu readiness cleanup failed",
      ]);
      assertEquals(t.registry.revoke(lease), []);
      // The listener left in a disappearing window is inert.
      t.win.dispatchEvent(new Event("unload"));
      control.abort();
      assertEquals(abortRemovals, 1);
    },
  );
}

Deno.test("late menu cleanup failure denies commands even before the failure callback", async () => {
  using t = await fixture();
  let available = true;
  const failures: string[] = [];
  const connection = t.registry.registerAdapter(t.win, {
    ...t.adapter,
    render: () => available ? "rendered" : null,
  });
  const lease = await t.publish(1, (_owner, _id, error, kind) => {
    failures.push(kind + " " + error.message);
  });
  available = false;
  connection.notifyReady();
  assertEquals(t.registry.diagnosticsForTests.pendingAcknowledgements, 1);
  t.win.removeEventListener = () => {
    throw new Error("private-window-title");
  };
  available = true;
  connection.notifyReady();
  assertEquals(connection.invoke(lease.owner), false);
  assertThrows(() => t.registry.prepareEnable(lease), Error, "cleanup failed");
  assertThrows(() => t.registry.enable(lease), Error, "cleanup failed");
  assertEquals(connection.invoke(lease.owner), false);
  assertEquals(t.opened, []);
  assertEquals(t.registry.diagnosticsForTests.pendingAcknowledgements, 0);
  await Promise.resolve();
  assertEquals(failures, ["render app-menu readiness cleanup failed"]);
  assertEquals(t.registry.revoke(lease).length, 1);
  connection.dispose();
});

Deno.test("partial late menu listener installation is undone and reported", async () => {
  using t = await fixture();
  let available = true;
  const failures: string[] = [];
  const connection = t.registry.registerAdapter(t.win, {
    ...t.adapter,
    render: () => available ? "rendered" : null,
  });
  const lease = await t.publish(1, (_owner, _id, error, kind) => {
    failures.push(kind + " " + error.message);
  });
  let removals = 0;
  const add = t.win.addEventListener.bind(t.win);
  const remove = t.win.removeEventListener.bind(t.win);
  t.win.addEventListener = (...args) => {
    add(...args);
    throw new Error("private-window-title");
  };
  t.win.removeEventListener = (...args) => {
    removals++;
    remove(...args);
  };
  available = false;
  connection.notifyReady();
  assertEquals(removals, 1);
  assertEquals(t.registry.diagnosticsForTests.pendingAcknowledgements, 0);
  await Promise.resolve();
  assertEquals(failures, ["render app-menu readiness setup failed"]);
  assertEquals(connection.invoke(lease.owner), false);
  assertEquals(t.registry.revoke(lease), []);
  connection.dispose();
});

Deno.test("closing a window after failed setup leaves acknowledged menu peers usable", async () => {
  using t = await fixture();
  let available = true;
  const failures: string[] = [];
  const connection = t.registry.registerAdapter(t.win, {
    ...t.adapter,
    render: () => available ? "rendered" : null,
  });
  const lease = await t.publish(1, (_owner, _id, _error, kind) => {
    failures.push(kind);
  });
  const other = Object.assign(new EventTarget(), t.win);
  const peer = t.registry.registerAdapter(other, t.adapter);
  await t.registry.admitWindow(lease, other, new AbortController().signal);
  t.win.addEventListener = () => {
    throw new Error("window unloading");
  };
  available = false;
  connection.notifyReady();
  t.registry.closeWindow(lease, t.win);
  await Promise.resolve();
  assertEquals(failures, []);
  assertEquals(t.registry.diagnosticsForTests.pendingAcknowledgements, 0);
  assertEquals(connection.invoke(lease.owner), false);
  assert(peer.invoke(lease.owner));
  assertEquals(t.opened, ["about:hub"]);
  assertEquals(t.registry.revoke(lease), []);
  peer.dispose();
});

for (const phase of ["render", "disable"] as const) {
  Deno.test(`a late menu ${phase} failure denies commands without inspecting the thrown value`, async () => {
    using t = await fixture();
    let ready = true;
    let inspected = false;
    const failure = Object.defineProperty(Object.create(null), "message", {
      get() {
        inspected = true;
        throw new Error("unavailable window");
      },
    });
    const connection = t.registry.registerAdapter(t.win, {
      ...t.adapter,
      render() {
        if (ready) return "rendered";
        if (phase === "render") throw failure;
        return null;
      },
      setEnabled(_owner: unknown, enabled: boolean) {
        if (!enabled) throw failure;
      },
    });
    const failures: string[] = [];
    const lease = await t.publish(1, (_owner, _id, error, kind) => {
      failures.push(kind + " " + error.message);
    });
    ready = false;
    connection.notifyReady();
    ready = true;
    connection.notifyReady();
    assertEquals(inspected, false);
    assertEquals(failures, ["render app-menu adapter render failed"]);
    assertEquals(connection.invoke(lease.owner), false);
    assertEquals(t.opened, []);
    assertEquals(t.registry.diagnosticsForTests.pendingAcknowledgements, 0);
    assertEquals(t.registry.revoke(lease), []);
    connection.dispose();
  });
}

for (const revokeAt of [0, 1, 2, null]) {
  Deno.test(
    "HUB activation checks the host between synchronous enable callbacks: " +
      revokeAt,
    async () => {
      using t = await fixture();
      const windows = [t.win, t.makeWindow()];
      const lease = t.registry.beginGeneration(
        { featureId: "hub-panel-menu", hostEpoch: "test", generation: 1 },
        () => {},
        () => true,
      );
      let enabled = 0, removed = 0;
      const connections = windows.map((w) =>
        t.registry.registerAdapter(w, {
          ...t.adapter,
          setEnabled(_owner: unknown, value: boolean) {
            if (value) enabled++;
          },
          remove() {
            removed++;
          },
        })
      );
      t.registry.stageDescriptor(lease, { command: "open-hub" });
      const { signal } = new AbortController();
      await t.registry.stageAndWait(lease, windows, signal);
      await t.registry.publishAndWait(lease, windows, signal);
      const prepare = () =>
        t.registry.prepareEnable(lease, () => {
          if (revokeAt === enabled) throw new Error("activation interrupted");
        });
      if (revokeAt === null) prepare();
      else assertThrows(prepare, Error, "activation interrupted");
      assertEquals(enabled, revokeAt ?? 2);
      assert(
        connections.every((connection) => !connection.invoke(lease.owner)),
      );
      assertEquals(t.opened, []);
      if (revokeAt === null) {
        t.registry.enable(lease);
        assert(
          connections.every((connection) => connection.invoke(lease.owner)),
        );
        assertEquals(t.opened.length, 2);
      }
      assertEquals(t.registry.revoke(lease), []);
      assertEquals(removed, 2);
      for (const connection of connections) connection.dispose();
    },
  );
}

Deno.test("an adapter that fails to enable cannot leave the command ready", async () => {
  using t = await fixture();
  const connection = t.registry.registerAdapter(t.win, {
    ...t.adapter,
    setEnabled() {
      throw Object.create(null);
    },
  });
  const lease = t.registry.beginGeneration(
    { featureId: "hub-panel-menu", hostEpoch: "test", generation: 1 },
    () => {},
    () => true,
  );
  t.registry.stageDescriptor(lease, { command: "open-hub" });
  const signal = new AbortController().signal;
  await t.registry.stageAndWait(lease, [t.win], signal);
  await t.registry.publishAndWait(lease, [t.win], signal);
  assertThrows(
    () => t.registry.prepareEnable(lease),
    Error,
    "app-menu adapter render failed",
  );
  assertThrows(
    () => t.registry.enable(lease),
    Error,
    "app-menu adapter render failed",
  );
  assertEquals(connection.invoke(lease.owner), false);
  assertEquals(t.registry.revoke(lease), []);
  connection.dispose();
});

Deno.test("reported menu errors preserve label validation without retaining window data", async () => {
  using t = await fixture();
  const connection = t.registry.registerAdapter(t.win, t.adapter);
  const messages = [
    "invalid HUB menu label",
    "https://private.invalid/?form=secret",
  ];
  const failures: Error[] = [];
  for (const [index, message] of messages.entries()) {
    const lease = await t.publish(index + 1, (_owner, _id, error) => {
      failures.push(error);
    });
    const reported = new Error(message, { cause: t.win });
    assert(connection.reportFailure(lease.owner, reported));
    assertEquals(connection.invoke(lease.owner), false);
    assertEquals(t.registry.revoke(lease), []);
  }
  assertEquals(failures.map((error) => error.message), [
    "invalid HUB menu label",
    "app-menu adapter render failed",
  ]);
  assert(failures.every((error) => !("cause" in error)));
  connection.dispose();
});

Deno.test("a menu removal error from a retired window cannot strand another window", async () => {
  using t = await fixture();
  const removed: string[] = [];
  const connection = t.registry.registerAdapter(t.win, {
    ...t.adapter,
    remove() {
      removed.push("first");
      throw Object.create(null);
    },
  });
  const failures: Error[] = [];
  const lease = await t.publish(
    1,
    (_owner, _id, error) => failures.push(error),
  );
  const other = Object.assign(new EventTarget(), t.win);
  const peer = t.registry.registerAdapter(other, {
    ...t.adapter,
    remove: () => removed.push("other"),
  });
  await t.registry.admitWindow(lease, other, new AbortController().signal);
  const errors = t.registry.revoke(lease);
  assertEquals(errors.length, 1);
  assertEquals(errors[0].message, "app-menu adapter removal failed");
  assertEquals(failures, [errors[0]]);
  assertEquals(connection.invoke(lease.owner), false);
  assertEquals(peer.invoke(lease.owner), false);
  assertEquals(t.registry.revoke(lease), []);
  connection.dispose();
  peer.dispose();
  assertEquals(removed, ["first", "other"]);
});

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

for (
  const when of ["before readiness", "during readiness", "reconnect", "active"]
) {
  Deno.test(
    "an active menu that loses its host does not render again: " + when,
    async () => {
      using t = await fixture();
      let current = true;
      const issued: boolean[] = [];
      let withdrawn = 0;
      const adapter = {
        ...t.adapter,
        render(request: { enabled: boolean }) {
          issued.push(request.enabled);
          return "rendered";
        },
        remove() {
          withdrawn++;
        },
      };
      let connection = t.registry.registerAdapter(t.win, adapter);
      const lease = t.registry.beginGeneration(
        { featureId: "hub-panel-menu", hostEpoch: "test", generation: 1 },
        () => {},
        () => current,
      );
      t.registry.stageDescriptor(lease, { command: "open-hub" });
      const { signal } = new AbortController();
      await t.registry.stageAndWait(lease, [t.win], signal);
      await t.registry.publishAndWait(lease, [t.win], signal);
      t.registry.prepareEnable(lease);
      t.registry.enable(lease);
      assertEquals(issued, [false, false]);
      if (when === "during readiness") {
        Object.defineProperty(t.win.toolbar, "visible", {
          get() {
            current = false;
            return true;
          },
        });
      } else current = when === "active";
      if (when === "reconnect") {
        connection = t.registry.registerAdapter(t.win, adapter);
      } else connection.notifyReady();
      assertEquals(current, when === "active");
      assertEquals(
        t.registry.diagnosticsForTests.pendingAcknowledgements,
        0,
        "retired windows do not start another wait",
      );
      assertEquals(issued, current ? [false, false, true] : [false, false]);
      assertEquals(connection.invoke(lease.owner), current);
      assertEquals(t.registry.revoke(lease), []);
      assertEquals(withdrawn, 1);
      assertEquals(t.registry.diagnosticsForTests.pendingAcknowledgements, 0);
      connection.dispose();
    },
  );
}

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

Deno.test("a menu failure while comparing the command owner cancels the command in the other window", async () => {
  using t = await fixture();
  const { registry, win, adapter } = t;
  const peer = t.makeWindow();
  const connection = registry.registerAdapter(win, adapter);
  const other = registry.registerAdapter(peer, adapter);
  let failures = 0;
  const lease = await t.publish(1, () => failures++, [win, peer]);
  const request = {
    ...lease.owner,
    get generation() {
      other.reportFailure(lease.owner, new Error("peer failure"));
      return lease.owner.generation;
    },
  };
  assertEquals(connection.invoke(request), false);
  assertEquals(failures, 1);
  assertEquals(t.opened, []);
  assertEquals(other.invoke(lease.owner), false);
  registry.revoke(lease);
});

Deno.test("a document retiring during an owner's failure report cannot disable a peer", async () => {
  using t = await fixture();
  const { registry, win, adapter } = t;
  const peer = t.makeWindow();
  const connection = registry.registerAdapter(win, adapter);
  const other = registry.registerAdapter(peer, adapter);
  let failures = 0;
  const lease = await t.publish(1, () => failures++, [win, peer]);
  let changed = false;
  const request = {
    ...lease.owner,
    get hostEpoch() {
      win.document = { ...win.document };
      changed = true;
      return lease.owner.hostEpoch;
    },
  };
  assertEquals(
    connection.reportFailure(request, new Error("old document")),
    false,
  );
  assert(changed);
  assertEquals(failures, 0);
  assert(other.invoke(lease.owner));
  assertEquals(t.opened, ["about:hub"]);
  registry.revoke(lease);
});

for (
  const change of [
    "removed",
    "closing",
    "adopted",
    "hidden",
    "unlisted",
    "other selection",
    "select cancelled",
    "removed during selection",
  ]
) {
  Deno.test(
    "HUB leaves the panel alone when its new tab is " + change,
    async () => {
      using t = await fixture();
      const { registry, win, adapter } = t;
      const connection = registry.registerAdapter(win, adapter);
      const lease = await t.publish();
      const browser = win.gBrowser;
      const add = browser.addTab;
      let selected = browser.selectedTab, calls = 0, hides = 0;
      Object.defineProperty(browser, "selectedTab", {
        get: () => selected,
        set(tab) {
          calls++;
          if (change === "select cancelled") return;
          selected = tab;
          if (change === "removed during selection") tab.isConnected = false;
        },
      });
      win.PanelUI.hide = () => {
        hides++;
      };
      browser.addTab = (url) => {
        const tab = add(url);
        if (change === "removed") tab.isConnected = false;
        if (change === "closing") tab.closing = true;
        if (change === "adopted") tab.ownerDocument = t.makeWindow().document;
        if (change === "hidden") tab.hidden = true;
        if (change === "unlisted") browser.tabs.pop();
        if (change === "other selection") selected = add("about:blank");
        return tab;
      };
      assertEquals(connection.invoke(lease.owner), false);
      assertEquals(
        calls,
        change === "select cancelled" || change === "removed during selection"
          ? 1
          : 0,
      );
      assertEquals(hides, 0);
      assert(registry.hasAdapter(win));
      registry.revoke(lease);
    },
  );
}

for (const boundary of ["open", "select", "hide", "uninterrupted"]) {
  Deno.test(
    "HUB loses its host during the last window check before " + boundary,
    async () => {
      using t = await fixture();
      let current = true, armed = false;
      const connection = t.registry.registerAdapter(t.win, t.adapter);
      const lease = await t.publish(1, undefined, [t.win], () => current);
      const browser = t.win.gBrowser;
      let selected = browser.selectedTab;
      const initial = selected;
      let hides = 0;
      t.win.PanelUI.hide = () => hides++;
      Object.defineProperty(browser, "selectedTab", {
        get() {
          armed = !t.opened.length
            ? boundary === "open"
            : selected === initial
            ? boundary === "select"
            : boundary === "hide";
          return selected;
        },
        set(tab) {
          selected = tab;
          armed = false;
        },
      });
      Object.defineProperty(t.win.toolbar, "visible", {
        get() {
          if (armed) current = false;
          return true;
        },
      });
      const success = boundary === "uninterrupted";
      assertEquals(connection.invoke(lease.owner), success);
      assertEquals(current, success);
      assertEquals(t.opened, boundary === "open" ? [] : ["about:hub"]);
      assertEquals(
        selected === initial,
        boundary === "open" || boundary === "select",
      );
      assertEquals(hides, Number(success));
      assertEquals(t.registry.revoke(lease), []);
      connection.dispose();
    },
  );
}

Deno.test("a retired HUB adapter cannot report a second cause during cleanup", async () => {
  using t = await fixture();
  let current = true;
  const failures: string[] = [];
  const connection = t.registry.registerAdapter(t.win, t.adapter);
  const lease = await t.publish(
    1,
    (_o, _id, _err, kind) => failures.push(kind),
    [t.win],
    () => current,
  );
  current = false;
  assertEquals(
    connection.reportFailure(lease.owner, new Error("late render")),
    false,
  );
  assertEquals(failures, []);
  assertEquals(t.registry.revoke(lease), []);
  connection.dispose();
});

for (const phase of ["before open", "TabOpen", "TabSelect"]) {
  Deno.test(
    "a command revoked on " + phase +
      " cannot continue its remaining window effects",
    async () => {
      using t = await fixture();
      const { registry, win, adapter } = t;
      const connection = registry.registerAdapter(win, adapter);
      const lease = await t.publish();
      const effects: string[] = [];
      const revoke = (step: string) => {
        effects.push(step);
        if (step === phase) registry.revoke(lease);
      };
      const browser = win.gBrowser;
      const add = browser.addTab;
      browser.addTab = (url) => {
        const tab = add(url);
        revoke("TabOpen");
        return tab;
      };
      Object.defineProperty(browser, "selectedTab", {
        set() {
          revoke("TabSelect");
        },
      });
      win.PanelUI.hide = () => effects.push("hide");
      Object.defineProperty(win, "gBrowser", {
        get() {
          if (!effects.length) revoke("before open");
          return browser;
        },
      });
      const command = connection.invoke(lease.owner);
      assertEquals(
        effects,
        ["before open", "TabOpen", "TabSelect"].slice(
          0,
          ["before open", "TabOpen", "TabSelect"].indexOf(phase) + 1,
        ),
      );
      assertEquals(t.opened, phase === "before open" ? [] : ["about:hub"]);
      assertEquals(command, false);
      assertEquals(connection.invoke(lease.owner), false);
      assertEquals(t.opened, phase === "before open" ? [] : ["about:hub"]);
    },
  );
}

Deno.test("a HUB adapter cannot use a grant belonging to a previous document", async () => {
  using t = await fixture();
  const { registry, win, adapter } = t;
  const calls: string[] = [];
  const old = registry.registerAdapter(win, {
    ...adapter,
    render() {
      calls.push("render");
      return "rendered";
    },
    setFallback() {
      calls.push("fallback");
    },
  });
  const peer = t.makeWindow();
  const other = registry.registerAdapter(peer, adapter);
  const lease = await t.publish(1, undefined, [win, peer]);
  const count = calls.length;
  win.document = { ...win.document };
  assertEquals(old.invoke(lease.owner), false);
  assertEquals(t.opened, []);
  assertEquals(registry.hasAdapter(win), false);
  assertEquals(
    old.reportFailure(lease.owner, new Error("retired adapter")),
    false,
  );
  old.notifyReady();
  registry.setFallback(Symbol(), "verification-failed");
  assertEquals(calls.length, count);
  assert(other.invoke(lease.owner));
  assertEquals(t.opened, ["about:hub"]);
  registry.closeWindow(lease, win);
  registry.closeWindow(lease, peer);
  registry.revoke(lease);
});

for (const unplug of [false, true]) {
  Deno.test(
    "a new HUB document must wait for its own admission, old adapter " +
      (unplug ? "disconnected" : "still registered"),
    async () => {
      using t = await fixture();
      const { registry, win, adapter } = t;
      const old = registry.registerAdapter(win, adapter);
      const lease = await t.publish();
      if (unplug) old.dispose();
      win.document = { ...win.document };
      let renders = 0;
      const fresh = registry.registerAdapter(win, {
        ...adapter,
        render() {
          renders++;
          return "rendered";
        },
      });
      fresh.notifyReady();
      assertEquals(renders, 0);
      assertEquals(fresh.invoke(lease.owner), false);
      await registry.admitWindow(lease, win, new AbortController().signal);
      assertEquals(renders, 1);
      old.dispose();
      assertEquals(old.invoke(lease.owner), false);
      assert(fresh.invoke(lease.owner));
      registry.closeWindow(lease, win);
      registry.revoke(lease);
    },
  );
}

Deno.test("old menu removal cannot register an adapter on a replacement document", async () => {
  using t = await fixture();
  const { registry, win, adapter } = t;
  registry.registerAdapter(win, {
    ...adapter,
    remove() {
      win.document = { ...win.document };
    },
  });
  const lease = await t.publish();
  assertThrows(
    () => registry.registerAdapter(win, adapter),
    Error,
    "app-menu adapter window",
  );
  assertEquals(registry.hasAdapter(win), false);
  assertEquals(registry.diagnosticsForTests.connections, 0);
  registry.closeWindow(lease, win);
  registry.revoke(lease);
});

Deno.test("HUB publication does not transfer a staged document's readiness to its replacement", async () => {
  using t = await fixture();
  const { registry, win, adapter } = t;
  const lease = registry.beginGeneration(
    { featureId: "hub-panel-menu", hostEpoch: "test", generation: 1 },
    () => {
      throw new Error("unexpected menu failure");
    },
    () => true,
  );
  registry.stageDescriptor(lease, { command: "open-hub" });
  const { signal } = new AbortController();
  registry.registerAdapter(win, adapter);
  await registry.stageAndWait(lease, [win], signal);
  win.document = { ...win.document };
  let deliveries = 0;
  const next = registry.registerAdapter(win, {
    ...adapter,
    render() {
      deliveries++;
      return "rendered";
    },
  });
  await registry.publishAndWait(lease, [win], signal);
  registry.prepareEnable(lease);
  registry.enable(lease);
  assertEquals(deliveries, 0);
  assertEquals(next.invoke(lease.owner), false);
  await registry.admitWindow(lease, win, signal);
  assert(next.invoke(lease.owner));
  registry.closeWindow(lease, win);
  registry.revoke(lease);
});

Deno.test("a retired document's queued HUB timeout cannot quarantine its readmitted peer", async () => {
  let now = 0;
  using t = await fixture(() => now);
  const { registry, win, adapter } = t;
  const failures: string[] = [];
  let ready = true;
  const old = registry.registerAdapter(win, {
    ...adapter,
    render: () => ready ? "rendered" : null,
  });
  const lease = await t.publish(
    1,
    (_owner, _id, _error, kind) => failures.push(kind),
  );
  ready = false;
  old.notifyReady();
  assertEquals(registry.diagnosticsForTests.pendingAcknowledgements, 1);
  now = 2000;
  old.notifyReady();
  assertEquals(registry.diagnosticsForTests.pendingAcknowledgements, 0);
  assertEquals(old.invoke(lease.owner), false);
  // Replace the document and acknowledge its new admission before the
  // previous timeout reaches the generation failure handler.
  win.document = { ...win.document };
  const current = registry.registerAdapter(win, adapter);
  await registry.admitWindow(lease, win, new AbortController().signal);
  await Promise.resolve();
  assertEquals(failures, []);
  assert(current.invoke(lease.owner));
  assertEquals(t.opened, ["about:hub"]);
  registry.closeWindow(lease, win);
  assertEquals(registry.revoke(lease), []);
});

for (const failedCleanup of [false, true]) {
  Deno.test(
    "an unreadable menu document leaves only proven generation failures: " +
      failedCleanup,
    async () => {
      let now = 0;
      using t = await fixture(() => now);
      const { registry, win, adapter } = t;
      const failures: string[] = [];
      let ready = true;
      const old = registry.registerAdapter(win, {
        ...adapter,
        render: () => ready ? "rendered" : null,
      });
      const lease = await t.publish(
        1,
        (_owner, _id, error) => failures.push(error.message),
      );
      ready = false;
      old.notifyReady();
      if (failedCleanup) {
        win.removeEventListener = () => {
          throw new Error("no listener");
        };
      }
      now = 2000;
      old.notifyReady();
      const document = win.document;
      Object.defineProperty(win, "document", {
        configurable: true,
        get() {
          throw new Error("discarded docshell");
        },
      });
      try {
        await Promise.resolve();
        assertEquals(
          failures,
          failedCleanup ? ["app-menu readiness cleanup failed"] : [],
        );
      } finally {
        Object.defineProperty(win, "document", { value: document });
        registry.closeWindow(lease, win);
        assertEquals(registry.revoke(lease).length, failedCleanup ? 1 : 0);
      }
    },
  );
}

Deno.test("a new HUB connection installed during old waiter cleanup is not overwritten", async () => {
  using t = await fixture();
  const { registry, win, adapter } = t;
  let ready = true;
  const old = registry.registerAdapter(win, {
    ...adapter,
    render: () => ready ? "rendered" : null,
  });
  const lease = await t.publish();
  ready = false;
  old.notifyReady();
  assertEquals(registry.diagnosticsForTests.pendingAcknowledgements, 1);
  win.document = { ...win.document };
  let nested: { invoke(owner: unknown): boolean } | undefined;
  const remove = win.removeEventListener.bind(win);
  win.removeEventListener = (...args) => {
    remove(...args);
    win.removeEventListener = remove;
    nested = registry.registerAdapter(win, adapter);
  };
  assertThrows(
    () => registry.registerAdapter(win, adapter),
    Error,
    "replaced during cleanup",
  );
  assert(nested);
  assertEquals(registry.diagnosticsForTests.connections, 1);
  assertEquals(registry.diagnosticsForTests.pendingAcknowledgements, 0);
  await registry.admitWindow(lease, win, new AbortController().signal);
  assert(nested.invoke(lease.owner));
  assertEquals(old.invoke(lease.owner), false);
  registry.closeWindow(lease, win);
  assertEquals(registry.revoke(lease), []);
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

for (const timing of ["before", "during"] as const) {
  Deno.test(
    "aborting " + timing + " menu readiness ignores the supplied reason",
    async () => {
      using t = await fixture();
      const lease = t.registry.beginGeneration(
        { featureId: "hub-panel-menu", hostEpoch: "test", generation: 1 },
        () => {},
        () => true,
      );
      t.registry.stageDescriptor(lease, { command: "open-hub" });
      const controller = new AbortController();
      let reads = 0;
      const reason = {
        get message() {
          reads++;
          return "https://private.invalid/tab";
        },
      };
      if (timing === "before") controller.abort(reason);
      const pending = t.registry.stageAndWait(
        lease,
        [t.win],
        controller.signal,
      );
      if (timing === "during") {
        assertEquals(t.registry.diagnosticsForTests.pendingAcknowledgements, 1);
        controller.abort(reason);
      }
      await assertRejects(() => pending, Error, "app-menu wait aborted");
      assertEquals(reads, 0);
      assertEquals(t.registry.diagnosticsForTests.pendingAcknowledgements, 0);
      assertEquals(t.registry.revoke(lease), []);
    },
  );
}
