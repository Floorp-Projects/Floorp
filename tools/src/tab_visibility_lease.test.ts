// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertThrows } from "@std/assert";
import { TabVisibilityLease } from "../../browser-features/modules/modules/feature-host/TabVisibilityLease.ts";

const workspace = { featureId: "workspaces", epoch: "host", generation: 1 };
const other = { ...workspace, featureId: "other" };

Deno.test("UV-16: two eligible visibility candidates leave the Core default in either order", () => {
  for (const [a, b] of [[workspace, other], [other, workspace]]) {
    const window = new TabVisibilityLease();
    const released: string[] = [];
    const first = window.claim(a, () => released.push(a.featureId));
    const second = window.claim(b, () => released.push(b.featureId));
    assert(!first.acquire());
    assert(!second.acquire());
    assert(!first.current && !second.current);
    assertEquals(released, []);
    first.release();
    assert(!second.current);
    assert(second.acquire() && second.current);
    window.close();
    assertEquals(released, [b.featureId]);
  }
});

Deno.test("a late conflict withdraws the visible effect before another claim can acquire", () => {
  for (const [a, b] of [[workspace, other], [other, workspace]]) {
    const window = new TabVisibilityLease();
    let effect: string | null = null;
    const first = window.claim(a, () => {
      assert(!first.current && !first.acquire());
      effect = null;
    });
    assert(first.acquire());
    effect = a.featureId;
    const second = window.claim(b, () => {
      throw new Error("no effect");
    });
    assertEquals(effect, null);
    assert(!first.acquire() && !second.acquire());
    second.release();
    assert(!first.current);
    assert(first.acquire());
    window.close();
  }
});

Deno.test("old generations cannot alter another owner or window, including after close", () => {
  const left = new TabVisibilityLease();
  const right = new TabVisibilityLease();
  const released: string[] = [];
  const old = left.claim(workspace, () => released.push("old"));
  const peer = right.claim(workspace, () => released.push("peer"));
  assert(old.acquire() && peer.acquire());
  old.release();
  const next = left.claim(
    { ...workspace, generation: 2 },
    () => released.push("next"),
  );
  assert(next.acquire());
  old.release();
  assert(!old.acquire() && !old.current && next.current);
  assertEquals(released, ["old"]);
  left.close();
  left.close();
  next.release();
  assert(!next.current && !next.acquire() && peer.current);
  assertThrows(() => left.claim(workspace, () => {}));
  assertEquals(released, ["old", "next"]);
  right.close();
  assertEquals(released, ["old", "next", "peer"]);
});

Deno.test("unproven visibility cleanup blocks takeover, including reentrant requests", () => {
  const window = new TabVisibilityLease();
  const claim = window.claim(workspace, () => {
    assert(!claim.current && !claim.acquire());
    assertThrows(() => window.claim(other, () => {}));
    throw new Error("cleanup failed");
  });
  assert(claim.acquire());
  assertThrows(() => window.claim(other, () => {}), Error, "cleanup failed");
  assert(!claim.current && !claim.acquire());
  assertThrows(() => window.claim(other, () => {}));
  window.close();
});

Deno.test("window visibility admission is bounded and rejects invalid owners without disturbing the active policy", () => {
  const window = new TabVisibilityLease();
  const claim = window.claim(workspace, () => {});
  assert(claim.acquire());
  for (
    const owner of [
      workspace,
      { ...other, featureId: "" },
      { ...other, epoch: "" },
      { ...other, generation: 0 },
      { ...other, generation: 1.5 },
      { ...other, generation: Number.MAX_SAFE_INTEGER + 1 },
    ]
  ) {
    assertThrows(() => window.claim(owner, () => {}));
    assert(claim.current);
  }
  for (let i = 1; i < 16; i++) {
    window.claim({ ...other, featureId: "candidate-" + i }, () => {});
  }
  assertThrows(() => window.claim(other, () => {}));
  claim.release();
  assert(!window.claim(other, () => {}).acquire());
  window.close();
});

Deno.test("a pending cleanup cannot grant a replacement lease", () => {
  const window = new TabVisibilityLease();
  const pending = Promise.withResolvers<void>();
  const claim = window.claim(workspace, () => pending.promise);
  assert(claim.acquire());
  try {
    assertThrows(() => claim.release(), Error, "synchronous");
    assert(!claim.current);
    assertThrows(() => window.claim(other, () => {}));
  } finally {
    pending.resolve();
    window.close();
  }
});
