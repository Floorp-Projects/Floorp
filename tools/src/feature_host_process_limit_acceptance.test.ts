// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { smokeLimits } from "./feature_host_manual_input.ts";
import * as qa from "./feature_host_process_limit_acceptance.ts";

Deno.test("UV-18 refusal evidence includes only verified retry and quota fields", () => {
  for (const message of ["broker request limit", "Core broker request limit"]) {
    const rate = { code: "RATE_LIMITED", retryable: true };
    for (const retryAfterMs of [1, 1000]) {
      const expected = { ...rate, retryAfterMs };
      const error = Object.assign(new Error("private text"), expected, {
        extra: "secret",
      });
      assertEquals(qa.quotaDetails(error, message), expected);
    }
    for (
      const retryAfterMs of [undefined, 0, -1, 1.5, 1001, "1", NaN, Infinity]
    ) {
      assertThrows(() => qa.quotaDetails({ ...rate, retryAfterMs }, message));
    }
    for (
      const mismatch of [{ code: "QUOTA_EXCEEDED" }, { retryable: 1 }, {
        retryable: false,
      }]
    ) {
      assertThrows(() =>
        qa.quotaDetails({ ...rate, retryAfterMs: 10, ...mismatch }, message)
      );
    }
  }
  for (const message of ["generation resource limit", "Core resource limit"]) {
    const quota = { code: "QUOTA_EXCEEDED", retryable: false };
    assertEquals(
      qa.quotaDetails(Object.assign(new Error("private text"), quota), message),
      quota,
    );
    for (
      const mismatch of [{ code: "RATE_LIMITED" }, { retryable: true }, {
        retryAfterMs: 10,
      }, { retryAfterMs: undefined }]
    ) {
      assertThrows(() => qa.quotaDetails({ ...quota, ...mismatch }, message));
    }
  }
  assertThrows(() =>
    qa.quotaDetails(new Error("broker request limit"), "broker request limit")
  );
});

Deno.test("UV-18 concurrent registrations distinguish UTF-8, per-owner and global limits", () => {
  const message = JSON.stringify({
    type: "findbar-placement.register",
    placement: "top",
  });
  const encoder = new TextEncoder();
  function run(byteLimit: number, countLimit: number, receipt = '{"ok":true}') {
    let calls = 0;
    const result = qa.burstFindbarRegistration(message, (text) => {
      if (++calls > countLimit) throw new Error("broker request limit");
      if (encoder.encode(text).length > byteLimit) {
        throw new Error("broker request too large");
      }
      if (text === message) {
        assertEquals(calls, 128);
        return receipt;
      }
      JSON.parse(text);
      throw new Error("unsupported broker request");
    });
    assertEquals(calls, 129);
    assertEquals(result.sample.syntheticCharged, 127);
    assertEquals(result.sample.syntheticBytes, [8192, 8193]);
    assertEquals(result.sample.registrationBytes, 55);
  }
  run(8192, 128);
  for (
    const [bytes, count] of [[8191, 128], [8193, 128], [8192, 127], [8192, 129]]
  ) {
    assertThrows(() => run(bytes, count));
  }
  assertThrows(() => run(8192, 128, "{}"), Error, "registration not accepted");
  assertThrows(
    () => qa.burstFindbarRegistration("{}", () => ""),
    Error,
    "unexpected registration",
  );
  assertThrows(
    () =>
      qa.burstFindbarRegistration(message, () => {
        throw new Error("Core broker request limit");
      }),
    Error,
    "expected unsupported broker request",
  );
});

Deno.test("UV-18/25 Health load is opt-in and bounded before launch", () => {
  assertEquals(qa.ipcRounds([]), 0);
  assertEquals(qa.ipcRounds(["--ipc-rounds=1"]), 1);
  assertEquals(qa.ipcRounds(["--ipc-rounds=128"]), 128);
  for (const value of ["", "0", "-1", "1.5", "01", "1e2", "128 ", "129"]) {
    assertThrows(
      () => qa.ipcRounds(["--ipc-rounds=" + value]),
      Error,
      "--ipc-rounds",
    );
  }
  assertThrows(
    () => qa.ipcRounds(["--ipc-rounds=2", "--ipc-rounds=3"]),
    Error,
    "--ipc-rounds",
  );
  assertThrows(
    () => qa.ipcRounds(["--ipc-rounds", "2"]),
    Error,
    "--ipc-rounds",
  );
});

Deno.test("UV-18/25 QA load sends once per child at a time and samples Core with replies outstanding", async () => {
  for (const width of [1, 12]) {
    const active = new Set<number>();
    const counts = Array(width).fill(0);
    const release = Promise.withResolvers<void>();
    let inspected = 0;
    const senders = counts.map((_, lane) => async () => {
      assert(!active.has(lane));
      active.add(lane);
      counts[lane]++;
      await release.promise;
      active.delete(lane);
      return "v1";
    });
    const result = await qa.measureHealth(
      senders,
      128,
      () => performance.now(),
      smokeLimits.healthMs,
      async () => {
        try {
          assertEquals(active.size, width);
          inspected++;
        } finally {
          release.resolve();
        }
        await release.promise;
      },
    );
    assertEquals(inspected, 1);
    assertEquals(active.size, 0);
    assertEquals(counts, Array(width).fill(128));
    assertEquals(result.completed, width * 128);
    assert(result.elapsedMs > 0 && result.repliesPerSecond > 0);
  }
});

Deno.test("UV-25 Health uses nearest ranks and wall time up to last reply", async () => {
  let tick = 0;
  let remaining = 20;
  const sample = await qa.measureHealth(
    [() => {
      tick += remaining--;
      return Promise.resolve("v1");
    }],
    20,
    () => tick,
    smokeLimits.healthMs,
    () => Promise.resolve(),
  );
  assertEquals(sample, {
    completed: 20,
    elapsedMs: 210,
    p50Ms: 10,
    p95Ms: 19,
    maxMs: 20,
    repliesPerSecond: 20000 / 210,
  });
});

Deno.test("UV-18 Health fails closed on stale, rejected, late or missing replies without retry", async () => {
  for (const reply of ["stale", "rejected", "late", "missing"]) {
    let tick = 0, calls = 0;
    const send = () => {
      calls++;
      if (reply === "rejected") {
        return Promise.reject(new Error("disconnected"));
      }
      if (reply === "missing") return new Promise<never>(() => {});
      if (reply === "late") tick += smokeLimits.healthMs + 1;
      return Promise.resolve(reply === "late" ? "v1" : "v2");
    };
    await assertRejects(
      () =>
        qa.measureHealth(
          [send],
          128,
          () => tick,
          reply === "missing" ? 1 : smokeLimits.healthMs,
          () => Promise.resolve(),
        ),
      Error,
      reply === "rejected"
        ? "disconnected"
        : reply === "stale"
        ? "version"
        : "deadline",
    );
    assertEquals(calls, 1);
  }
});

Deno.test("UV-18 Attach pressure proves both refusal before IPC and rejection after retirement", async () => {
  for (
    const mode of ["bounded", "unbounded", "early", "stale", "child-refusal"]
  ) {
    let sent = 0, probes = 0, retired = false, outstanding = 0;
    const actor = {
      sendQuery(op: string) {
        if (op === "Attach") sent++;
        return Promise.resolve(op !== "Attach" || mode !== "child-refusal");
      },
    };
    const original = actor.sendQuery;
    const run = () =>
      qa.withAttachmentPressure(actor, async () => {
        if (
          outstanding >=
            (mode === "early" ? 127 : mode === "unbounded" ? 129 : 128)
        ) throw new Error("Window policy attachment limit");
        outstanding++;
        try {
          if (
            !await actor.sendQuery("Attach") || retired && mode !== "stale"
          ) throw new Error("window policy attachment rejected");
        } finally {
          outstanding--;
        }
      }, async () => {
        assertEquals(outstanding, 128);
        assertEquals(sent, 129);
        assert(await actor.sendQuery("Health"));
        assert(await actor.sendQuery("Stop"));
        probes++;
        retired = true;
      });
    if (mode === "bounded") {
      assertEquals(await run(), {
        sent: 129,
        held: 128,
        refused: 2,
        stale: 128,
      });
      assertEquals(probes, 1);
    } else await assertRejects(run, Error, "Attach");
    assertEquals(outstanding, 0);
    assertEquals(actor.sendQuery, original);
  }
});

Deno.test("UV-18 the pressure fixture forwards one pinned Findbar reply with zero or one Core slot left", () => {
  const registration = JSON.stringify({
    type: "findbar-placement.register",
    placement: "top",
  });
  for (const spare of [false, true]) {
    const lanes = Array<number>(12).fill(0);
    let attempts = 0;
    const submit = (message: string) => {
      assertEquals(message, registration);
      attempts++;
      const synthetic = lanes.reduce((a, b) => a + b, 0);
      assertEquals(synthetic, spare ? 1535 : 1536);
      if (synthetic === 1536) throw new Error("Core broker request limit");
      return "accepted";
    };
    const run = (message: string) =>
      qa.dispatchFindbarReply(
        lanes.map((_, i) => () => {
          lanes[i]++;
        }),
        message,
        submit,
        spare,
      );
    assertThrows(() => run("{}"), Error, "Findbar reply");
    assertEquals(attempts, 0);
    if (spare) assertEquals(run(registration), "accepted");
    else {assertThrows(
        () => run(registration),
        Error,
        "Core broker request limit",
      );}
    assertEquals(attempts, 1);
    assertEquals(lanes, [...Array(11).fill(128), spare ? 127 : 128]);
  }
});
