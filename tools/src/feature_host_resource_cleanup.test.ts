// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertRejects } from "@std/assert";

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
