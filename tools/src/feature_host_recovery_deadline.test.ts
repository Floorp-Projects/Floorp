// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertRejects } from "@std/assert";
import { M3cSerialQueue } from "../../browser-features/modules/modules/feature-host/M3cSerialQueue.ts";

// Keep the module's Gecko globals out of the Deno host type environment.
const deadline = new URL(
  "../../browser-features/modules/modules/RecoveryDeadline.ts",
  import.meta.url,
);
const { armRecoveryDeadline, readBeforeDeadline, isRecoveryDeadline }: {
  armRecoveryDeadline(ms: number, expire: () => void): () => void;
  readBeforeDeadline<T>(
    read: () => Promise<T>,
    ms: number,
    now: () => number,
  ): Promise<T>;
  isRecoveryDeadline(error: unknown): boolean;
} = await import(deadline.href);

function timer(fault?: "setup" | "cancel") {
  const original = { setTimeout, clearTimeout };
  const delays: number[] = [];
  const cancelled: number[] = [];
  let fire: (() => void) | undefined;
  Object.assign(globalThis, {
    setTimeout(callback: () => void, ms: number) {
      delays.push(ms);
      fire = callback;
      if (fault === "setup") throw new Error("timer unavailable");
      return 47;
    },
    clearTimeout(id: number) {
      cancelled.push(id);
      if (fault === "cancel") {
        fire?.();
        throw new Error("timer cancellation failed");
      }
    },
  });
  return {
    delays,
    cancelled,
    deliver() {
      assert(fire);
      fire();
    },
    [Symbol.dispose]() {
      Object.assign(globalThis, original);
    },
  };
}

Deno.test("a recovery deadline expires once even on repeated delivery", () => {
  using clock = timer();
  let expired = 0;
  const cancel = armRecoveryDeadline(1500, () => expired++);
  assertEquals(clock.delays, [1500]);
  assertEquals(expired, 0);
  clock.deliver();
  assertEquals(expired, 1);
  clock.deliver();
  cancel();
  assertEquals(clock.cancelled, [47]);
  assertEquals(expired, 1);
});

Deno.test("cancelling fences reentrant and late delivery even if clearTimeout throws", () => {
  using clock = timer("cancel");
  let expired = 0;
  const cancel = armRecoveryDeadline(1500, () => expired++);
  cancel();
  cancel();
  assertEquals(clock.cancelled, [47]);
  clock.deliver();
  assertEquals(expired, 0);
});

Deno.test("timer setup failure expires immediately while signed close waits for a held write", async () => {
  const queue = new M3cSerialQueue();
  const started = Promise.withResolvers<void>();
  const write = Promise.withResolvers<void>();
  const events: string[] = [];
  const pending = queue.schedule(() => async () => {
    started.resolve();
    await write.promise;
    events.push("written");
  }, "disable");
  await started.promise;
  const closed = queue.close(() => {
    events.push("released");
    return Promise.resolve();
  });
  try {
    using clock = timer("setup");
    const cancel = armRecoveryDeadline(1500, () => events.push("withdraw"));
    assertEquals(clock.delays, [1500]);
    assertEquals(events, ["withdraw"]);
    clock.deliver();
    cancel();
    assertEquals(queue.pendingCount, 1);
    assertEquals(events, ["withdraw"]);
  } finally {
    write.resolve();
    await Promise.all([pending, closed]);
  }
  assertEquals(events, ["withdraw", "written", "released"]);
});

Deno.test("signed data cannot appear absent at the deadline even when the timer is delayed", async () => {
  for (const end of [1500, 1501, NaN, Infinity, -1]) {
    using clock = timer();
    let elapsed = 0;
    const result = readBeforeDeadline(
      () => {
        assertEquals(clock.delays, [1500]);
        elapsed = end;
        return Promise.resolve(null);
      },
      1500,
      () => elapsed,
    );
    assert(isRecoveryDeadline(await assertRejects(() => result)));
    assertEquals(clock.cancelled, [47]);
  }
});

Deno.test("read completion in a microtask must still fit the data budget", async () => {
  using clock = timer();
  let elapsed = 0;
  const result = readBeforeDeadline(
    async () => {
      await Promise.resolve();
      elapsed = 1502;
      return Uint8Array.of(42);
    },
    1500,
    () => elapsed,
  );
  assert(isRecoveryDeadline(await assertRejects(() => result)));
  assertEquals(clock.cancelled, [47]);
});

Deno.test("a missing timer or invalid initial clock does not issue a signed read", async () => {
  for (const fault of ["setup", undefined] as const) {
    using clock = timer(fault);
    let calls = 0;
    const read = () => {
      calls++;
      return Promise.resolve(null);
    };
    const result = readBeforeDeadline(read, 1500, () => fault ? 0 : NaN);
    assert(isRecoveryDeadline(await assertRejects(() => result)));
    assertEquals(calls, 0);
    assertEquals(clock.cancelled, []);
  }
});

Deno.test("cancellation failure cannot replace data or hide a provider fault", async () => {
  using clock = timer("cancel");
  let elapsed = 0;
  const data = Uint8Array.of(42);
  const result = await readBeforeDeadline(
    () => {
      elapsed = 1499;
      return Promise.resolve(data);
    },
    1500,
    () => elapsed,
  );
  assertEquals(result, data);
  const fault = new Error("read failure");
  const failed = readBeforeDeadline(() => Promise.reject(fault), 1500, () => 0);
  assert((await assertRejects(() => failed)) === fault);
  assertEquals(clock.cancelled, [47, 47]);
});

Deno.test("a late rejection remains observed after signed read expiry", async () => {
  using clock = timer();
  const pending = Promise.withResolvers<null>();
  const result = readBeforeDeadline(() => pending.promise, 1500, () => 0);
  clock.deliver();
  assert(isRecoveryDeadline(await assertRejects(() => result)));
  pending.reject(new Error("late"));
  assertEquals(clock.cancelled, [47]);
});
