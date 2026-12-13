// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";

// Exercise Core's resource ledger with the Gecko timer service substituted.
// No sandbox, native browser or child process is involved.
async function loadModule() {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "ChromeUtils");
  Object.defineProperty(globalThis, "ChromeUtils", {
    configurable: true,
    value: {
      importESModule(uri: string) {
        assertEquals(uri, "resource://gre/modules/Timer.sys.mjs");
        return { setTimeout, clearTimeout };
      },
    },
  });
  try {
    return await import(
      new URL(
        "../../browser-features/modules/modules/feature-host/M0ModuleHost.sys.mts",
        import.meta.url,
      ).href
    );
  } finally {
    if (saved) Object.defineProperty(globalThis, "ChromeUtils", saved);
    else Reflect.deleteProperty(globalThis, "ChromeUtils");
  }
}
const { M0ModuleHost, ResourceScope, activeM0DeadlineTimersForTests } =
  await loadModule();

function opaqueFailure() {
  let reads = 0;
  const failure = {
    [Symbol.toPrimitive]() {
      reads++;
      throw new Error("must not invoke a failed feature");
    },
  };
  return { failure, reads: () => reads };
}

Deno.test("a rejected task settles in both ledgers even if the reason cannot be stringified", async () => {
  const root = new ResourceScope();
  const child = root.child("owned");
  const { failure, reads } = opaqueFailure();
  const caught = await child.runTask(() => Promise.reject(failure)).catch((
    e: unknown,
  ) => e);
  const report = await root.disposeAll(100);
  assert(caught === failure);
  assertEquals(reads(), 0);
  assertEquals(report.taskFailures, 1);
  assertEquals(report.observedTaskRejections, 1);
  assertEquals(report.pendingTasks, 0);
  assertEquals(report.timedOut, false);
  assertEquals(root.childCount, 0);
  assert(report.errors.length > 0);
});

Deno.test("activation rejection always retires the generation and runs cleanup", async () => {
  const { failure, reads } = opaqueFailure();
  const runtime = new M0ModuleHost("epoch", 1, "digest", "", () => "{}");
  let retired = 0;
  runtime.scope.register(() => {
    retired++;
  });
  await assertRejects(() =>
    runtime.start([], {
      activate() {
        throw failure;
      },
      health() {
        return "ok";
      },
      attachWindow() {},
      deactivate() {
        retired++;
      },
    })
  );
  assertEquals(retired, 2);
  assert(runtime.scope.revoked);
  assertEquals(reads(), 0);
  assertEquals(runtime.scope.resourceCount, 0);
  assertEquals(activeM0DeadlineTimersForTests(), 0);
});

Deno.test("failed deactivation and resource cleanup cannot erase other cleanup evidence", async () => {
  const { failure, reads } = opaqueFailure();
  const runtime = new M0ModuleHost("epoch", 1, "digest", "", () => "{}");
  const inaccessible = new Error("original");
  Object.defineProperty(inaccessible, "message", {
    get() {
      throw new Error("getter executed");
    },
  });
  runtime.scope.register(() => {
    throw inaccessible;
  });
  runtime.scope.register(() => {
    throw new Error("second failure");
  });
  await runtime.start([], {
    activate() {},
    health() {
      return "ok";
    },
    attachWindow() {},
    deactivate() {
      throw failure;
    },
  });
  const report = await runtime.stop("test");
  assertEquals(reads(), 0);
  assertEquals(report.timedOut, false);
  assertEquals(report.pendingResources, 0);
  assert(report.errors.includes("Error: second failure"));
  assert(!JSON.stringify(report).includes("getter executed"));
  assert(report.errors.length >= 2);
  assertEquals(activeM0DeadlineTimersForTests(), 0);
});

Deno.test("each attachment has its own window authority, even when both windows are live", async () => {
  const { decodeBrokerRequest } = await import(
    new URL(
      "../../browser-features/modules/modules/feature-host/BrokerRequest.ts",
      import.meta.url,
    ).href
  );
  const accepted: string[] = [];
  const callbacks = new Map<string, (request: string) => string>();
  const runtime = new M0ModuleHost(
    "epoch",
    1,
    "digest",
    "",
    (
      _epoch: string,
      _generation: number,
      json: string,
      source: string | null,
    ) => {
      const payload = decodeBrokerRequest(json, source);
      accepted.push(payload.windowId ?? "root");
      return "{}";
    },
  );
  await runtime.start(["first", "other"], {
    activate(_context: string, request: (request: string) => string) {
      callbacks.set("root", request);
    },
    health() {
      return "ok";
    },
    attachWindow(context: string, request: (request: string) => string) {
      callbacks.set(JSON.parse(context).windowId, request);
    },
    deactivate() {},
  });
  const mark = (id: string) => JSON.stringify({ type: "marker", windowId: id });
  const global = '{"type":"hub.register","descriptor":{}}';
  try {
    callbacks.get("root")!(global);
    callbacks.get("first")!(mark("first"));
    callbacks.get("other")!(mark("other"));
    assertThrows(() => callbacks.get("first")!(mark("other")));
    assertThrows(() => callbacks.get("other")!(mark("first")));
    assertThrows(() => callbacks.get("root")!(mark("first")));
    assertThrows(() => callbacks.get("other")!(global));
    assertEquals(accepted, ["root", "first", "other"]);
    await runtime.detachWindow("first");
    const old = callbacks.get("first")!;
    await runtime.attachWindow("first");
    assertThrows(() => old(mark("first")));
    callbacks.get("first")!(mark("first"));
    assertEquals(accepted, ["root", "first", "other", "first"]);
  } finally {
    await runtime.stop("test");
  }
});

Deno.test("trial broker counts rejected and attached requests in one rolling generation window", async () => {
  let now = 0;
  let forwarded = 0;
  const runtime = new M0ModuleHost("epoch", 1, "digest", "", (
    _epoch: string,
    _generation: number,
    json: string,
  ) => {
    forwarded++;
    if (json === "bad") throw new Error("rejected by broker");
    return "{}";
  }, () => now);
  let root!: (json: string) => string;
  let attached!: (json: string) => string;
  await runtime.start(["window"], {
    activate(_context: string, request: typeof root) {
      root = request;
    },
    attachWindow(_context: string, request: typeof root) {
      attached = request;
    },
    health: () => "ok",
    deactivate() {},
  });
  try {
    assertThrows(() => root("bad"), Error, "rejected by broker");
    for (let i = 0; i < 63; i++) root("{}");
    now = 999;
    for (let i = 0; i < 64; i++) attached("{}");
    assertThrows(() => root("{}"), Error, "broker request limit");
    assertThrows(() => attached("{}"), Error, "broker request limit");
    assertEquals(forwarded, 128);
    const stale = attached;
    await runtime.detachWindow("window");
    await runtime.attachWindow("window");
    assertThrows(() => attached("{}"), Error, "broker request limit");
    now = 1000;
    assertThrows(() => stale("{}"), Error, "resource scope revoked");
    for (let i = 0; i < 64; i++) attached("{}");
    assertThrows(() => root("{}"), Error, "broker request limit");
    assertEquals(forwarded, 192);
  } finally {
    const report = await runtime.stop("test");
    assert(!report.timedOut && !report.errors.length);
  }
  assertThrows(() => root("{}"), Error, "resource scope revoked");
});

Deno.test("trial registrations and pending tasks share capacity until detached cleanup settles", async () => {
  const runtime = new M0ModuleHost(
    "epoch",
    1,
    "digest",
    "",
    () => "{}",
    () => 0,
  );
  const root = runtime.scope;
  const other = root.child("other");
  const draining = root.child("draining");
  const releaseTask = Promise.withResolvers<void>();
  const releaseCleanup = Promise.withResolvers<void>();
  const cleaning = Promise.withResolvers<void>();
  let cleaned = 0;
  let started = 0;
  const cleanup = () => {
    cleaned++;
  };
  const task = other.runTask(() => releaseTask.promise);
  draining.register(async () => {
    cleaning.resolve();
    await releaseCleanup.promise;
    cleanup();
  });
  try {
    for (let i = 0; i < 126; i++) root.register(cleanup);
    assertThrows(
      () => other.register(cleanup),
      Error,
      "generation resource limit",
    );
    assertThrows(
      () => root.runTask(() => started++),
      Error,
      "generation resource limit",
    );
    assertEquals(started, 0);
    const detached = runtime.detachWindow("draining");
    await cleaning.promise;
    assertThrows(
      () => root.register(cleanup),
      Error,
      "generation resource limit",
    );
    releaseCleanup.resolve();
    await detached;
    other.register(cleanup);
    assertThrows(
      () => root.register(cleanup),
      Error,
      "generation resource limit",
    );
    releaseTask.resolve();
    await task;
    root.register(cleanup);
    assertEquals(root.resourceCount, 128);
  } finally {
    releaseTask.resolve();
    releaseCleanup.resolve();
    const report = await runtime.stop("test");
    assert(!report.timedOut && !report.errors.length);
    assertEquals(report.pendingResources, 0);
    assertEquals(report.pendingTasks, 0);
  }
  assertEquals(cleaned, 129);
  assertEquals(activeM0DeadlineTimersForTests(), 0);
});

Deno.test("hosts without the dev/test clock retain existing admission behavior", async () => {
  let calls = 0;
  const runtime = new M0ModuleHost("epoch", 1, "digest", "", () => {
    calls++;
    return "{}";
  });
  await runtime.start([], {
    activate(_context: string, request: (json: string) => string) {
      for (let i = 0; i < 129; i++) {
        request("{}");
        runtime.scope.register(() => {});
      }
    },
    attachWindow() {},
    health: () => "ok",
    deactivate() {},
  });
  assertEquals(calls, 129);
  assertEquals(runtime.scope.resourceCount, 129);
  assertEquals((await runtime.stop("test")).pendingResources, 0);
});
