// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals } from "@std/assert";
import { M3cSerialQueue } from "../../browser-features/modules/modules/feature-host/M3cSerialQueue.ts";

// Keep the module's Gecko globals out of the Deno host type environment.
const deadline = new URL(
  "../../browser-features/modules/modules/RecoveryDeadline.ts",
  import.meta.url,
);
const { armRecoveryDeadline }: {
  armRecoveryDeadline(ms: number, expire: () => void): () => void;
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
