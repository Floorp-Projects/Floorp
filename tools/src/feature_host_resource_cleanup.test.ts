// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";

// Exercise Core's resource ledger with the Gecko clock and timers substituted.
// No sandbox, native browser or child process is involved.
let coreNow = 0;
async function loadModule(timers?: object, now = () => coreNow) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "ChromeUtils");
  Object.defineProperty(globalThis, "ChromeUtils", {
    configurable: true,
    value: {
      now,
      importESModule(uri: string) {
        assertEquals(uri, "resource://gre/modules/Timer.sys.mjs");
        return timers ?? { setTimeout, clearTimeout };
      },
    },
  });
  try {
    const url = new URL(
      "../../browser-features/modules/modules/feature-host/M0ModuleHost.sys.mts",
      import.meta.url,
    );
    if (timers) url.search = crypto.randomUUID();
    return await import(url.href);
  } finally {
    if (saved) Object.defineProperty(globalThis, "ChromeUtils", saved);
    else Reflect.deleteProperty(globalThis, "ChromeUtils");
  }
}
const {
  M0ModuleHost,
  M0RecoveryDeadline,
  ResourceScope,
  activeM0DeadlineTimersForTests,
  isLifecycleDeadline,
  isResourceLimit,
  withM0Deadline,
} = await loadModule();

Deno.test("an interrupted startup read has its own deadline and never reports a lifecycle failure", async () => {
  for (
    const outcome of [
      "late",
      "late-error",
      "success",
      "failure",
      "same-message",
    ]
  ) {
    const gate = Promise.withResolvers<string>();
    const result = withM0Deadline(gate.promise, 5, "recovery");
    assertEquals(activeM0DeadlineTimersForTests(), 1);
    if (outcome === "success") {
      gate.resolve("journal");
      assertEquals(await result, "journal");
    } else if (outcome === "failure" || outcome === "same-message") {
      const fault = new Error(
        outcome === "failure" ? "io" : "recovery-deadline",
      );
      gate.reject(fault);
      assertEquals(await assertRejects(() => result), fault);
      assert(!(fault instanceof M0RecoveryDeadline));
    } else {
      const error = await assertRejects(
        () => result,
        Error,
        "recovery-deadline",
      );
      assert(!isLifecycleDeadline(error));
      assert(error instanceof M0RecoveryDeadline);
      if (outcome === "late") gate.resolve("late journal");
      else gate.reject(new Error("late io"));
      assertEquals(await assertRejects(() => result), error);
    }
    assertEquals(activeM0DeadlineTimersForTests(), 0);
  }
});

Deno.test("only the Core timer can report a lifecycle deadline through activation cleanup", async () => {
  for (const expired of [false, true]) {
    const runtime = new M0ModuleHost("epoch", 1, "digest", "", () => "{}");
    const failure = await assertRejects(() =>
      runtime.start([], {
        activate() {
          if (!expired) throw new Error("lifecycle deadline");
          return new Promise(() => {});
        },
        health: () => "v1",
        attachWindow() {},
        deactivate() {},
      })
    );
    assertEquals(isLifecycleDeadline(failure), expired);
    assertEquals(activeM0DeadlineTimersForTests(), 0);
  }
});

for (const phase of ["activate", "attachWindow"] as const) {
  for (const point of ["request", "return", "cancel"] as const) {
    Deno.test(
      phase + " checks its budget at " + point + " before the timer task",
      async () => {
        for (const elapsed of [1_999, 2_000]) {
          let now = 0;
          let running = false;
          const fixture = await loadModule({
            setTimeout: () => 1,
            clearTimeout() {
              if (point === "cancel" && running) now = elapsed;
            },
          }, () => now);
          let calls = 0;
          let retained: ((json: string) => string) | undefined;
          const host = new fixture.M0ModuleHost(
            "epoch",
            1,
            "digest",
            "",
            () => {
              calls++;
              return "{}";
            },
          );
          const step = (_: string, send: (json: string) => string) => {
            retained = send;
            running = true;
            if (point === "request") {
              now = elapsed;
              try {
                send("{}");
              } catch {
                // Swallowing the broker error cannot make this step succeed.
              }
            }
            if (point === "return") {
              return Promise.resolve().then(() => {
                now = elapsed;
              });
            }
          };
          const start = () =>
            host.start([], {
              activate: phase === "activate" ? step : () => {},
              attachWindow: phase === "attachWindow" ? step : () => {},
              health: () => "v1",
              deactivate() {},
            });
          if (phase === "attachWindow") await start();
          const run = phase === "activate"
            ? start
            : () => host.attachWindow("window");
          try {
            if (elapsed === 2_000) {
              const failure = await assertRejects(run);
              assert(fixture.isLifecycleDeadline(failure));
              assert(retained);
              assertThrows(() => retained!("{}"));
              assertEquals(calls, 0);
            } else {
              await run();
              assert(retained);
              now += 10_000;
              assertEquals(retained("{}"), "{}");
              assertEquals(calls, point === "request" ? 2 : 1);
            }
          } finally {
            running = false;
            await host.stop("test");
            assertEquals(fixture.activeM0DeadlineTimersForTests(), 0);
          }
        }
      },
    );
  }
}

for (const phase of ["activate", "attachWindow"] as const) {
  Deno.test(
    "a failed " + phase + " callback reports revoked authority after stop",
    async () => {
      let calls = 0;
      const host = new M0ModuleHost("epoch", 1, "digest", "", () => {
        calls++;
        return "{}";
      });
      let saved!: (json: string) => string;
      const fail = (_: string, send: typeof saved) => {
        saved = send;
        throw new Error("rejected after registration");
      };
      const lifecycle = {
        activate: phase === "activate" ? fail : () => {},
        attachWindow: phase === "attachWindow" ? fail : () => {},
        health: () => "v1",
        deactivate() {},
      };
      if (phase === "activate") {
        await assertRejects(() => host.start([], lifecycle));
      } else {
        await host.start([], lifecycle);
        await assertRejects(() => host.attachWindow("one"));
        assertThrows(() => saved("{}"), Error, "lifecycle step failed");
      }
      await host.stop("shutdown");
      assertThrows(() => saved("{}"), Error, "resource scope revoked");
      assertEquals(calls, 0);
      assertEquals(activeM0DeadlineTimersForTests(), 0);
    },
  );

  Deno.test(
    phase + " cannot dispatch a request revoked by the final budget check",
    async () => {
      let calls = 0, interrupted = false;
      let onClock: (() => void) | undefined;
      const fixture = await loadModule({ setTimeout, clearTimeout }, () => {
        const run = onClock;
        onClock = undefined;
        run?.();
        return 100;
      });
      const host = new fixture.M0ModuleHost("epoch", 1, "digest", "", () => {
        calls++;
        return "{}";
      });
      const step = (_: string, send: (json: string) => string) => {
        onClock = () => {
          interrupted = true;
          if (phase === "attachWindow") host.scope.child("one").revoke();
          else host.scope.revoke();
        };
        send("{}");
      };
      const lifecycle = {
        activate: phase === "activate" ? step : () => {},
        attachWindow: phase === "attachWindow" ? step : () => {},
        health: () => "v1",
        deactivate() {},
      };
      try {
        if (phase === "activate") {
          await assertRejects(
            () => host.start([], lifecycle),
            Error,
            "resource scope revoked",
          );
        } else {
          await host.start([], lifecycle);
          assertEquals(await host.attachWindow("one"), false);
        }
        assert(interrupted);
        assertEquals(calls, 0);
      } finally {
        await host.stop("test");
      }
      assertEquals(fixture.activeM0DeadlineTimersForTests(), 0);
    },
  );
}

for (const phase of ["activate", "attachWindow"] as const) {
  Deno.test(
    phase + " cannot forward through a revoked trial clock",
    async () => {
      let calls = 0;
      let revoke: (() => void) | undefined;
      const runtime = new M0ModuleHost("epoch", 1, "digest", "", () => {
        calls++;
        return "{}";
      }, () => {
        const run = revoke;
        revoke = undefined;
        run?.();
        return 1;
      });
      let saved!: (json: string) => string;
      const save = (_: string, send: typeof saved) => {
        saved = send;
      };
      try {
        await runtime.start(["one"], {
          activate: phase === "activate" ? save : () => {},
          attachWindow: phase === "attachWindow" ? save : () => {},
          health: () => "ok",
          deactivate() {},
        });
        revoke = () =>
          phase === "activate"
            ? runtime.scope.revoke()
            : runtime.scope.child("one").revoke();
        assertThrows(() => saved("{}"), Error, "resource scope revoked");
        assertEquals(calls, 0);
      } finally {
        await runtime.stop("test");
      }
    },
  );
}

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

// The timer task cannot run during synchronous cleanup or while its
// promise reactions drain. Advance the Core clock independently.
for (const phase of ["abort", "deactivate", "resource", "cancel"]) {
  Deno.test("shared stop budget includes synchronous " + phase, async () => {
    for (const elapsed of [1_999, 2_000, 2_001]) {
      let now = 17;
      let timers = 0;
      let stopping = false;
      const calls: string[] = [];
      const step = (name: string) => {
        calls.push(name);
        if (phase === name) now += elapsed;
      };
      const fixture = await loadModule({
        setTimeout() {
          timers++;
          return timers;
        },
        clearTimeout() {
          timers--;
          if (stopping) step("cancel");
        },
      }, () => now);
      const host = new fixture.M0ModuleHost(
        "epoch",
        1,
        "digest",
        "",
        () => "{}",
      );
      const child = host.scope.child("closing");
      child.signal.addEventListener("abort", () => step("abort"));
      child.register(() => step("resource"));
      host.scope.register(() => step("sibling"));
      await host.start([], {
        activate() {},
        health: () => "ok",
        attachWindow() {},
        deactivate: () => step("deactivate"),
      });
      stopping = true;
      const stop = host.stop("disable");
      assert(host.scope.revoked && child.revoked);
      assert(host.stop("again") === stop);
      const report = await stop;
      assertEquals(calls.sort(), [
        "abort",
        "cancel",
        "deactivate",
        "resource",
        "sibling",
      ]);
      assertEquals(host.lifecycleForTests, null);
      assertEquals(host.scope.resourceCount, 0);
      assertEquals(host.scope.childCount, 0);
      assertEquals(report.pendingResources, 0);
      assertEquals(timers, 0);
      assertEquals(fixture.activeM0DeadlineTimersForTests(), 0);
      assertEquals(report.timedOut, elapsed >= 2_000, phase + " at " + elapsed);
      if (elapsed < 2_000) assertEquals(report.errors, []);
    }
  });
}

Deno.test("detaching starts the shared cleanup budget before abort listeners run", async () => {
  const parent = new ResourceScope();
  const child = parent.child("closing");
  let nested: Promise<unknown> | undefined;
  const calls: string[] = [];
  child.signal.addEventListener("abort", () => {
    coreNow += 40;
    nested = parent.disposeChild("closing");
    parent.child("closing").register(() => calls.push("replacement"));
  });
  child.register(() => {
    coreNow += 10;
    calls.push("original");
  });
  const disposal = parent.disposeChild("closing", 50);
  assert(disposal === nested);
  const report = await disposal;
  assertEquals(calls, ["original"]);
  assertEquals(parent.childCount, 1);
  const final = await parent.disposeAll(100);
  assertEquals(calls, ["original", "replacement"]);
  assertEquals(activeM0DeadlineTimersForTests(), 0);
  assert(report.timedOut);
  assert(final.timedOut);
});

Deno.test("an existing child disposal reports the same elapsed parent budget", async () => {
  const parent = new ResourceScope();
  const child = parent.child("closing");
  child.register(() => {
    coreNow += 50;
  });
  const root = parent.disposeAll(50);
  // A second caller sees the work already started under the root's budget.
  const closing = child.disposeAll(2_000);
  assertEquals(activeM0DeadlineTimersForTests(), 1);
  const [outer, inner] = await Promise.all([root, closing]);
  assertEquals(activeM0DeadlineTimersForTests(), 0);
  assertEquals(outer.pendingResources, 0);
  assertEquals(inner.pendingResources, 0);
  assert(outer.timedOut);
  assert(inner.timedOut);
});

Deno.test("an unreadable cleanup clock cannot strand or confirm disposal", async () => {
  for (const when of ["start", "finish"]) {
    let first = true;
    const fixture = await loadModule({ setTimeout, clearTimeout }, () => {
      const initial = first;
      first = false;
      if (initial === (when === "start")) {
        throw new Error("private clock detail");
      }
      return 0;
    });
    const scope = new fixture.ResourceScope();
    let releases = 0;
    scope.register(() => {
      releases++;
    });
    const report = await scope.disposeAll(50);
    assert(scope.revoked);
    assertEquals(releases, 1);
    assertEquals(fixture.activeM0DeadlineTimersForTests(), 0);
    assert(!JSON.stringify(report).includes("private clock detail"));
    assertEquals(report.timedOut, false);
    assertEquals(report.errors, ["cleanup clock unavailable"]);
  }
});

async function faultyDeadline() {
  let fail: "start" | "cancel" | undefined;
  let late: (() => void) | undefined;
  const module = await loadModule({
    setTimeout(callback: () => void) {
      if (fail === "start") throw new Error("private timer detail");
      late = callback;
      return 1;
    },
    clearTimeout() {
      if (fail === "cancel") throw new Error("private timer detail");
      late = undefined;
    },
  });
  return {
    ...module,
    breakTimer(failure?: "start" | "cancel") {
      fail = failure;
    },
    fireLate: () => late?.(),
  };
}

for (const fault of ["start", "cancel"] as const) {
  Deno.test(
    "cleanup timer " + fault +
      " failure settles stop and preserves other failures",
    async () => {
      const fixture = await faultyDeadline();
      const runtime = new fixture.M0ModuleHost(
        "epoch",
        1,
        "digest",
        "",
        () => "{}",
      );
      let hooks = 0, releases = 0;
      runtime.scope.child("window").register(() => {
        releases++;
      });
      await runtime.start([], {
        activate() {},
        health: () => "ok",
        attachWindow() {},
        deactivate() {
          hooks++;
          if (fault === "start") {
            return new Promise<void>(() => {});
          }
          throw new Error("other cleanup failure");
        },
      });
      fixture.breakTimer(fault);
      const stopping = runtime.stop("disable");
      assert(runtime.scope.revoked);
      assert(runtime.stop("duplicate") === stopping);
      const report = await stopping;
      assertEquals(report.timedOut, fault === "start");
      assert(
        report.errors.some((detail: string) =>
          detail.includes("cleanup timer")
        ),
      );
      if (fault === "cancel") {
        assert(report.errors.includes("Error: other cleanup failure"));
      }
      assert(!JSON.stringify(report).includes("private timer detail"));
      assertEquals(hooks, 1);
      assertEquals(releases, 1);
      assertEquals(runtime.lifecycleForTests, null);
      fixture.fireLate();
      assertEquals(fixture.activeM0DeadlineTimersForTests(), 0);
    },
  );

  Deno.test(
    "detached scope timer " + fault + " failure reaches its parent",
    async () => {
      const fixture = await faultyDeadline();
      const parent = new fixture.ResourceScope();
      const child = parent.child("closing");
      let releases = 0;
      child.register(() => {
        releases++;
      });
      fixture.breakTimer(fault);
      const report = await parent.disposeChild("closing");
      assert(child.revoked);
      assertEquals(report.timedOut, fault === "start");
      assert(
        report.errors.some((detail: string) =>
          detail.includes("cleanup timer")
        ),
      );
      assert(!JSON.stringify(report).includes("private timer detail"));
      assertEquals(releases, 1);
      fixture.fireLate();
      assertEquals(fixture.activeM0DeadlineTimersForTests(), 0);
      fixture.breakTimer();
      const final = await parent.disposeAll(100);
      assert(
        final.errors.includes(
          report.errors.find((detail: string) =>
            detail.includes("cleanup timer")
          ),
        ),
      );
    },
  );
}

Deno.test("a missing deadline timer cannot admit an already resolved opening or a new activation", async () => {
  const fixture = await faultyDeadline();
  fixture.breakTimer("start");
  const result = fixture.withM0Deadline(Promise.resolve(true), 100, "recovery");
  const error = await assertRejects(() => result);
  assert(error instanceof M0RecoveryDeadline);
  let calls = 0;
  const host = new fixture.M0ModuleHost("epoch", 1, "digest", "", () => "{}");
  await assertRejects(
    () =>
      host.start([], {
        activate() {
          calls++;
        },
        health: () => "v1",
        attachWindow() {},
        deactivate() {},
      }),
    Error,
    "lifecycle timer unavailable",
  );
  assertEquals(calls, 0);
  assertEquals(fixture.activeM0DeadlineTimersForTests(), 0);
});

Deno.test("a rejected attachment cannot keep sending before its caller detaches it", async () => {
  let retained: ((json: string) => string) | undefined;
  let calls = 0;
  const host = new M0ModuleHost("epoch", 1, "digest", "", () => {
    calls++;
    return "{}";
  });
  await host.start([], {
    activate() {},
    health: () => "v1",
    attachWindow(_: string, send: (json: string) => string) {
      retained = send;
      return Promise.reject(new Error("failed attachment"));
    },
    deactivate() {},
  });
  try {
    await assertRejects(
      () => host.attachWindow("test"),
      Error,
      "failed attachment",
    );
    assert(retained);
    assertThrows(() => retained!("{}"));
    assertEquals(calls, 0);
  } finally {
    await host.stop("test");
    assertEquals(activeM0DeadlineTimersForTests(), 0);
  }
});

Deno.test("a missing recovery timer keeps submitted I/O under the startup deadline fence", async () => {
  const fixture = await faultyDeadline();
  fixture.breakTimer("start");
  const work = Promise.withResolvers<string>();
  const result = fixture.withM0Deadline(work.promise, 100, "recovery");
  const error = await assertRejects(() => result);
  assert(error instanceof M0RecoveryDeadline);
  assert(!fixture.isLifecycleDeadline(error));
  work.reject(new Error("late write"));
  assertEquals(fixture.activeM0DeadlineTimersForTests(), 0);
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

function checkLimit(error: Error, delay?: number) {
  assert("code" in error && "retryable" in error);
  if (delay === undefined) {
    assertEquals(error.code, "QUOTA_EXCEEDED");
    assertEquals(error.retryable, false);
    assert(!("retryAfterMs" in error));
  } else {
    assertEquals(error.code, "RATE_LIMITED");
    assertEquals(error.retryable, true);
    assert("retryAfterMs" in error);
    assertEquals(error.retryAfterMs, delay);
  }
}

for (const fault of ["local", "Core"]) {
  Deno.test(
    "an unreadable or regressing " + fault +
      " clock cannot reset the request window",
    async () => {
      let local = 10, core = 10, calls = 0;
      const read = (value: number) => {
        if (value === -Infinity) throw new Error("private clock detail");
        return value;
      };
      const env = await loadModule(
        { setTimeout, clearTimeout },
        () => read(core),
      );
      const host = new env.M0ModuleHost("epoch", 1, "digest", "", () => {
        calls++;
        return "{}";
      }, () => read(local));
      let send!: (json: string) => string;
      await host.start([], {
        activate(_: string, request: typeof send) {
          send = request;
        },
        health: () => "ok",
        attachWindow() {},
        deactivate() {},
      });
      const invalid = (time: number) => {
        if (fault === "local") local = time;
        else core = time;
        const e = assertThrows(
          () => send("{}"),
          Error,
          "broker clock unavailable",
        );
        assert(!e.message.includes("private"));
        assertEquals({ ...e }, { code: "RATE_LIMITED", retryable: false });
      };
      try {
        invalid(NaN);
        core = local = 10;
        for (let i = 0; i < 128; i++) send("{}");
        assertEquals(calls, 128);
        for (const time of [NaN, Infinity, -Infinity, 9]) invalid(time);
        assertEquals(calls, 128);
        assertEquals(host.scope.brokerRefusalsForTests, {
          rateLimited: 5,
          quotaExceeded: 0,
        });
        core = local = 1009;
        checkLimit(
          assertThrows(() => send("{}"), Error, "broker request limit"),
          1,
        );
        core = local = 1010;
        assertEquals(send("{}"), "{}");
        assertEquals(calls, 129);
      } finally {
        core = local = 2000;
        await host.stop("test");
      }
      assertEquals(env.activeM0DeadlineTimersForTests(), 0);
    },
  );
}

Deno.test("trial refusal describes when the next call can be made without requeuing it", async () => {
  let now = 1;
  let count = 0;
  const host = new M0ModuleHost("epoch", 1, "digest", "", () => {
    count++;
    return "{}";
  }, () => now);
  let send!: (json: string) => string;
  await host.start([], {
    activate(_: string, request: typeof send) {
      send = request;
    },
    health: () => "ok",
    attachWindow() {},
    deactivate() {},
  });
  try {
    for (let i = 0; i < 128; i++) {
      send("{}");
      host.scope.register(() => {});
      host.scope.child(String(i));
    }
    const limit = () =>
      assertThrows(() => send("{}"), Error, "broker request limit");
    checkLimit(limit(), 1000);
    now += 998.125;
    checkLimit(limit(), 2);
    now += 0.875;
    checkLimit(limit(), 1);
    const snapshot = host.scope.brokerRefusalsForTests;
    assertEquals(snapshot, { rateLimited: 3, quotaExceeded: 0 });
    snapshot.rateLimited = 99;
    checkLimit(
      assertThrows(
        () => host.scope.register(() => {}),
        Error,
        "generation resource limit",
      ),
    );
    checkLimit(
      assertThrows(
        () => host.scope.child("new"),
        Error,
        "generation window scope limit",
      ),
    );
    assertEquals(count, 128);
    assertEquals(host.scope.brokerRefusalsForTests, {
      rateLimited: 3,
      quotaExceeded: 2,
    });
    now++;
    assertEquals(send("{}"), "{}");
    assertEquals(count, 129);
    const next = new M0ModuleHost(
      "epoch",
      2,
      "digest",
      "",
      () => "{}",
      () => now,
    );
    assertEquals(next.scope.brokerRefusalsForTests, {
      rateLimited: 0,
      quotaExceeded: 0,
    });
    assertEquals(new ResourceScope().brokerRefusalsForTests, null);
    await next.stop("test");
  } finally {
    await host.stop("test");
  }
  const revoked = assertThrows(
    () => send("{}"),
    Error,
    "resource scope revoked",
  );
  assert(!("retryAfterMs" in revoked));
  assertEquals(host.scope.brokerRefusalsForTests, {
    rateLimited: 3,
    quotaExceeded: 2,
  });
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

Deno.test("only Core capacity failures survive activation error sanitization as a resource limit", async () => {
  for (const fault of ["resource", "window", "lookalike", "foreign"]) {
    const runtime = new M0ModuleHost(
      "epoch",
      1,
      "digest",
      "",
      () => "{}",
      () => 0,
    );
    const result = await assertRejects(() =>
      runtime.start([], {
        activate() {
          if (fault === "lookalike") throw new Error("Core resource limit");
          if (fault === "foreign") {
            throw new Proxy({}, {
              getPrototypeOf() {
                throw new Error("unexpected inspection");
              },
            });
          }
          for (let i = 0; i <= 128; i++) {
            if (fault === "resource") runtime.scope.register(() => {});
            else runtime.scope.child(String(i));
          }
        },
        health: () => "v1",
        attachWindow() {},
        deactivate() {},
      })
    );
    assertEquals(
      isResourceLimit(result),
      fault === "resource" || fault === "window",
    );
    assert(!isLifecycleDeadline(result));
    assertEquals(runtime.scope.resourceCount, 0);
    assertEquals(runtime.scope.childCount, 0);
  }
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
        runtime.scope.child(String(i));
        runtime.scope.register(() => {});
      }
    },
    attachWindow() {},
    health: () => "ok",
    deactivate() {},
  });
  assertEquals(calls, 129);
  assertEquals(runtime.scope.resourceCount, 129);
  assertEquals(runtime.scope.childCount, 129);
  assertEquals((await runtime.stop("test")).pendingResources, 0);
  assertEquals(runtime.scope.childCount, 0);
});

Deno.test("Core request budget survives generation replacement and ignores individual clocks", async () => {
  let forwarded = 0;
  async function open(generation: number) {
    let send!: (json: string) => string;
    const host = new M0ModuleHost(
      "epoch-" + generation % 2,
      generation,
      "digest",
      "",
      (_epoch: string, _generation: number, json: string) => {
        forwarded++;
        if (json === "bad") throw new Error("broker rejected");
        return "ok";
      },
      () => generation * 10_000,
    );
    await host.start([], {
      activate(_context: string, request: typeof send) {
        send = request;
      },
      health: () => "ok",
      attachWindow() {},
      deactivate() {},
    });
    return { send, host };
  }

  coreNow += 1_000;
  const peer = await open(20);
  const other = await open(21);
  try {
    for (let generation = 0; generation < 12; generation++) {
      const { send, host } = await open(generation);
      try {
        assertThrows(() => send("bad"), Error, "broker rejected");
        for (let i = 1; i < 128; i++) send("{}");
        // A local rejection must not consume a shared slot.
        assertThrows(() => send("{}"), Error, "broker request limit");
      } finally {
        await host.stop("replacement");
      }
      assertThrows(() => send("{}"), Error, "resource scope revoked");
      if (generation === 0) coreNow += 999;
    }
    checkLimit(
      assertThrows(() => peer.send("{}"), Error, "Core broker request limit"),
      1,
    );
    assertEquals(forwarded, 12 * 128);
    // Only the first 128 have expired. Global refusal did not charge peer.
    coreNow++;
    for (let i = 0; i < 128; i++) peer.send("{}");
    checkLimit(
      assertThrows(() => other.send("{}"), Error, "Core broker request limit"),
      999,
    );
    coreNow += 999;
    assertEquals(other.send("{}"), "ok");
    assertEquals(forwarded, 13 * 128 + 1);
  } finally {
    await peer.host.stop("test");
    await other.host.stop("test");
    coreNow += 1_000;
  }
});

Deno.test("Core retains timed-out work across stop and returns each slot exactly once", async () => {
  const hosts = Array.from(
    { length: 14 },
    (_, generation) =>
      new M0ModuleHost("epoch", generation, "digest", "", () => "{}", () => 0),
  );
  const [old, peer, ...active] = hosts;
  const cleanup = Promise.withResolvers<void>();
  const work = Promise.withResolvers<void>();
  const handle = old.scope.child("closing").register(() => cleanup.promise);
  const task = old.scope.runTask(() => work.promise);
  const disposal = handle.dispose();
  let started = 0;
  const register = (scope: typeof peer.scope) => scope.register(() => {});
  const full = () =>
    assert(
      isResourceLimit(assertThrows(
        () => register(peer.scope),
        Error,
        "Core resource limit",
      )),
    );
  try {
    await handle.dispose();
    await old.scope.disposeAll(0);
    const report = await old.stop("replacement");
    assert(report.timedOut);
    assertEquals(report.pendingTasks, 1);
    assertEquals(report.pendingResources, 1);
    // Eleven full generations, one with two slots left, two old debts.
    for (const { scope } of active) {
      const limit = scope === active.at(-1).scope ? 126 : 128;
      for (let i = 0; i < limit; i++) register(scope);
      if (limit === 128) {
        assertThrows(() => register(scope), Error, "generation resource limit");
      }
    }
    full();
    assertThrows(
      () => peer.scope.runTask(() => started++),
      Error,
      "Core resource limit",
    );
    assertEquals(started, 0);

    cleanup.resolve();
    await disposal;
    await handle.dispose();
    register(active.at(-1).scope);
    full();
    work.resolve();
    await task;
    register(active.at(-1).scope);
    full();
    await active[0].stop("released");
    await active[0].stop("repeat");
    for (let i = 0; i < 128; i++) register(peer.scope);
    const replacement = new M0ModuleHost(
      "new",
      1,
      "digest",
      "",
      () => "{}",
      () => 0,
    );
    hosts.push(replacement);
    assertThrows(
      () => register(replacement.scope),
      Error,
      "Core resource limit",
    );
  } finally {
    cleanup.resolve();
    work.resolve();
    await Promise.all([
      disposal,
      task,
      ...hosts.map((host) => host.stop("test")),
    ]);
  }
  assertEquals(activeM0DeadlineTimersForTests(), 0);
});

Deno.test("sequential trial Attach replies keep a live scope until actual window cleanup", async () => {
  const host = new M0ModuleHost(
    "epoch",
    1,
    "digest",
    "",
    () => "{}",
    () => 0,
  );
  let calls = 0;
  let stops = 0;
  await host.start([], {
    activate() {},
    attachWindow() {
      calls++;
    },
    health: () => "ok",
    deactivate() {
      stops++;
    },
  });
  const draining = Promise.withResolvers<void>();
  const cleanup = Promise.withResolvers<void>();
  const full = () =>
    assertRejects(
      () => host.attachWindow("new"),
      Error,
      "generation window scope limit",
    );
  try {
    for (let i = 0; i < 128; i++) assert(await host.attachWindow(String(i)));
    const first = host.scope.child("0");
    first.register(() => {
      draining.resolve();
      return cleanup.promise;
    });
    // Existing lookups and the independent registration budget still work.
    for (let i = 1; i < 128; i++) {
      host.scope.child(String(i)).register(() => {});
    }
    assertEquals(host.scope.resourceCount, 128);
    await full();
    assertEquals(calls, 128);
    assertEquals(host.scope.childCount, 128);
    const detach = host.detachWindow("0");
    await draining.promise;
    assert(first.revoked);
    await full();
    assertEquals(calls, 128);
    cleanup.resolve();
    assert(!(await detach).timedOut);
    assertEquals(host.scope.childCount, 127);
    assert(await host.attachWindow("new"));
    assertEquals(calls, 129);
    await assertRejects(
      () => host.attachWindow("0"),
      Error,
      "generation window scope limit",
    );
    assertEquals(calls, 129);
  } finally {
    cleanup.resolve();
    const report = await host.stop("full");
    assert(!report.timedOut && !report.errors.length);
  }
  assertEquals(stops, 1);
  assertEquals(host.scope.childCount, 0);
  assertEquals(host.scope.resourceCount, 0);
  assertEquals(activeM0DeadlineTimersForTests(), 0);
});

Deno.test("a timed-out window keeps its Core scope slot across stop until its last task settles", async () => {
  const hosts = Array.from(
    { length: 14 },
    (_, generation) =>
      new M0ModuleHost("epoch", generation, "digest", "", () => "{}", () => 0),
  );
  const [old, peer, ...active] = hosts;
  const work = Promise.withResolvers<void>();
  const task = old.scope.child("closing").runTask(() => work.promise);
  const full = () =>
    assert(isResourceLimit(assertThrows(
      () => peer.scope.child("new"),
      Error,
      "Core window scope limit",
    )));
  try {
    assert((await old.scope.disposeAll(0)).timedOut);
    assert((await old.stop("replacement")).timedOut);
    assertEquals(old.scope.childCount, 1);
    for (const { scope } of active) {
      const count = scope === active.at(-1).scope ? 127 : 128;
      for (let i = 0; i < count; i++) scope.child(String(i));
    }
    full();
    assertEquals(peer.scope.childCount, 0);
    work.resolve();
    await task;
    // Wait for the already-queued cleanup promise chain, without wall time.
    for (let i = 0; i < 32 && old.scope.childCount; i++) {
      await Promise.resolve();
    }
    assertEquals(old.scope.childCount, 0);
    active.at(-1).scope.child("last");
    full();
    await active[0].stop("released");
    await active[0].stop("repeat");
    for (let i = 0; i < 128; i++) peer.scope.child(String(i));
    const replacement = new M0ModuleHost(
      "new",
      1,
      "digest",
      "",
      () => "{}",
      () => 0,
    );
    hosts.push(replacement);
    assertThrows(
      () => replacement.scope.child("new"),
      Error,
      "Core window scope limit",
    );
  } finally {
    work.resolve();
    await Promise.all([task, ...hosts.map((host) => host.stop("test"))]);
  }
  assertEquals(activeM0DeadlineTimersForTests(), 0);
});

Deno.test("a nested detach cannot forget a replacement window or refund a slot twice", async () => {
  const host = new M0ModuleHost("epoch", 1, "digest", "", () => "{}", () => 0);
  const { scope } = host;
  try {
    const first = scope.child("window");
    let replacement: unknown;
    first.signal.addEventListener("abort", () => {
      void host.detachWindow("window");
      replacement = scope.child("window");
    });
    await host.detachWindow("window");
    assert(replacement && scope.child("window") === replacement);
    for (let i = 1; i < 128; i++) scope.child(String(i));
    assertThrows(
      () => scope.child("extra"),
      Error,
      "generation window scope limit",
    );
  } finally {
    await host.stop("test");
  }
  assertEquals(scope.childCount, 0);
  assertEquals(activeM0DeadlineTimersForTests(), 0);
});
