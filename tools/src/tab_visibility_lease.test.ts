// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertThrows } from "@std/assert";
import { TabVisibilityLease } from "../../browser-features/modules/modules/feature-host/TabVisibilityLease.ts";

const workspace = { featureId: "workspaces", epoch: "host", generation: 1 };
const other = { ...workspace, featureId: "other" };

Deno.test("UV-16: denial is local to the assigned revision and never changes ownership", () => {
  const doc = {}, peer = {};
  const registry = TabVisibilityLease.forDocument(doc);
  const ids = [workspace.featureId, other.featureId];
  let revokes = 0;
  const revision = registry.configure(ids, workspace.featureId, 0);
  assertThrows(() => registry.claim(other, () => {}, 0), Error, "STALE");
  assert(!TabVisibilityLease.deniedByAssignment(doc));
  const active = registry.claim(workspace, () => revokes++);
  assert(active.acquire());
  assertThrows(
    () => registry.claim(other, () => {}, revision),
    Error,
    "RESOURCE_CONFLICT",
  );
  assert(active.current && TabVisibilityLease.deniedByAssignment(doc));
  assert(
    !TabVisibilityLease.conflicted(doc) &&
      !TabVisibilityLease.deniedByAssignment(peer),
  );
  assertThrows(() => registry.configure(ids, null, 0), Error, "STALE");
  assert(TabVisibilityLease.deniedByAssignment(doc) && active.current);
  assertEquals(revokes, 0);
  const suspended = registry.configure([], null, revision);
  assert(!TabVisibilityLease.deniedByAssignment(doc) && !active.current);
  assertEquals(revokes, 1);
  assertThrows(
    () => registry.claim(other, () => {}),
    Error,
    "RESOURCE_CONFLICT",
  );
  assert(!TabVisibilityLease.deniedByAssignment(doc));
  registry.configure(ids, other.featureId, suspended);
  assertThrows(
    () => registry.claim(workspace, () => {}),
    Error,
    "RESOURCE_CONFLICT",
  );
  assert(TabVisibilityLease.deniedByAssignment(doc));
  registry.close();
  assert(!TabVisibilityLease.deniedByAssignment(doc));
});

Deno.test("UV-16: a rejected contender cannot erase the interrupted owner's conflict", () => {
  for (const [a, b] of [[workspace, other], [other, workspace]]) {
    const doc = {}, peer = {};
    const registry = TabVisibilityLease.forDocument(doc);
    const first = registry.claim(a, () => {});
    assert(!TabVisibilityLease.conflicted(doc));
    assert(first.acquire());
    const contender = registry.claim(b, () => {});
    assert(!contender.acquire());
    contender.release();
    assert(!first.current);
    assert(
      TabVisibilityLease.conflicted(doc),
      "the first session still receives RESOURCE_CONFLICT",
    );
    assert(!TabVisibilityLease.conflicted(peer));
    assert(first.acquire());
    assert(!TabVisibilityLease.conflicted(doc));
    const again = registry.claim(b, () => {});
    again.release();
    assert(TabVisibilityLease.conflicted(doc));
    first.release();
    assert(!TabVisibilityLease.conflicted(doc));
    registry.configure([a.featureId, b.featureId], null, 0);
    again.release();
    assert(TabVisibilityLease.conflicted(doc));
    registry.close();
    assert(!TabVisibilityLease.conflicted(doc));
  }
});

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

Deno.test("Core can suspend only the exact visibility owner in the originating document", () => {
  const doc = {}, second = {};
  const registry = TabVisibilityLease.forDocument(doc);
  const hidden = new Map<object, string>();
  const released: string[] = [];
  const acquire = (label: string) => {
    const claim = registry.claim(
      workspace,
      () => {
        released.push(label);
        hidden.clear();
      },
      registry.revision,
      hidden,
    );
    assert(claim.acquire());
    return claim;
  };
  const first = acquire("first");
  assert(!TabVisibilityLease.suspendAction(doc));
  hidden.set({}, "workspace");
  const stale = TabVisibilityLease.suspendAction(doc);
  assert(stale);
  first.release();
  const replacement = acquire("replacement");
  hidden.set({}, "workspace");
  const suspend = TabVisibilityLease.suspendAction(doc);
  assert(suspend && !TabVisibilityLease.suspendAction(second));
  stale();
  assert(replacement.current && hidden.size === 1);
  suspend();
  suspend();
  assert(!replacement.current && !replacement.acquire());
  assertEquals(released, ["first", "replacement"]);
  assert(!TabVisibilityLease.suspendAction(doc));
  assert(!TabVisibilityLease.conflicted(doc));
  assertThrows(() => registry.claim(workspace, () => {}));
  const other = TabVisibilityLease.forDocument(second).claim(
    workspace,
    () => {},
  );
  assert(other.acquire());
  other.release();
});

for (const action of ["resume", "release", "close", "fail"]) {
  Deno.test(
    "restore cleanup can only return the original live lease: " + action,
    () => {
      const doc = {};
      const registry = TabVisibilityLease.forDocument(doc);
      const revision = registry.configure([workspace.featureId], null, 0);
      let calls = 0;
      const hidden = new Map([[{}, "workspace"]]);
      const claim = registry.claim(
        workspace,
        () => {
          if (++calls !== 1) return;
          assert(!claim.current && !claim.acquire());
          assert(TabVisibilityLease.protects(doc, {}));
          assertEquals(TabVisibilityLease.suspendAction(doc), undefined);
          assertThrows(
            () => registry.configure([], null, revision),
            Error,
            "unavailable",
          );
          assertThrows(
            () => registry.claim(other, () => {}),
            Error,
            "unavailable",
          );
          claim.pause();
          if (action === "close") registry.close();
          if (action === "release") claim.release();
          if (action === "fail") throw new Error("unproven");
          hidden.clear();
        },
        revision,
        hidden,
      );
      assert(claim.acquire());
      if (action === "fail") {
        assertThrows(() => claim.pause(), Error, "unproven");
      } else claim.pause();
      assertEquals(calls, 1);
      assertEquals(registry.revision, revision);
      assertEquals(claim.current, action === "resume");
      assertEquals(claim.acquire(), action === "resume");
      assertEquals(TabVisibilityLease.cleanupFailed(doc), action === "fail");
      assertEquals(TabVisibilityLease.suspendAction(doc), undefined);
      claim.release();
      assertEquals(calls, action === "resume" ? 2 : 1);
      if (action === "close" || action === "fail") {
        assertThrows(
          () => registry.claim(workspace, () => {}),
          Error,
          "unavailable",
        );
      } else {
        const replacement = registry.claim(workspace, () => {});
        assert(replacement.acquire());
        claim.pause();
        assert(replacement.current);
        replacement.release();
      }
    },
  );
}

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

for (const action of ["release", "pause", "conflict"] as const) {
  Deno.test(`a callable thenable cannot complete visibility cleanup on ${action}`, async () => {
    const doc = {};
    const registry = TabVisibilityLease.forDocument(doc);
    const pending = Promise.withResolvers<void>();
    const delayed = Object.assign(() => {}, {
      then: pending.promise.then.bind(pending.promise),
    });
    const claim = registry.claim(workspace, () => delayed);
    assert(claim.acquire());
    try {
      assertThrows(
        () => {
          if (action === "conflict") registry.claim(other, () => {});
          else claim[action]();
        },
        Error,
        "synchronous",
      );
      assert(TabVisibilityLease.cleanupFailed(doc));
      assert(!claim.current && !claim.acquire());
      assertThrows(() => registry.claim(other, () => {}));
    } finally {
      pending.resolve();
      await pending.promise;
    }
    assert(!claim.current && !claim.acquire());
    assertThrows(() => registry.claim(workspace, () => {}));
    const peer = TabVisibilityLease.forDocument({}).claim(workspace, () => {});
    assert(peer.acquire());
    peer.release();
  });
}

Deno.test("UV-16: predeclared contenders never acquire by arriving first or waiting out the preferred owner", () => {
  for (const order of [[workspace, other], [other, workspace]]) {
    const registry = new TabVisibilityLease();
    const ids = order.map((candidate) => candidate.featureId);
    assertEquals(registry.revision, 0);
    const contested = registry.configure(ids, null, 0);
    assertEquals(contested, 1);
    for (const candidate of order) {
      assertThrows(
        () => registry.claim(candidate, () => {}),
        Error,
        "RESOURCE_CONFLICT",
      );
    }
    const chosen = registry.configure(ids, workspace.featureId, contested);
    ids.splice(0);
    const released: string[] = [];
    for (const candidate of order) {
      if (candidate === workspace) {
        const claim = registry.claim(candidate, () => released.push("old"));
        assert(claim.acquire() && claim.current);
      } else {
        assertThrows(
          () => registry.claim(candidate, () => {}),
          Error,
          "RESOURCE_CONFLICT",
        );
      }
    }
    assertEquals(released, []);
    assertThrows(
      () => registry.configure(["other"], null, contested),
      Error,
      "STALE",
    );
    assertEquals(released, []);
    const next = registry.configure(["other"], null, chosen);
    assertEquals(next, 3);
    assertEquals(released, ["old"]);
    assertThrows(
      () => registry.claim(workspace, () => {}),
      Error,
      "RESOURCE_CONFLICT",
    );
    assertThrows(() => registry.claim(other, () => {}, chosen), Error, "STALE");
    const single = registry.claim(other, () => released.push("other"));
    assert(single.acquire());
    single.release();
    assertThrows(
      () => registry.claim(workspace, () => {}),
      Error,
      "RESOURCE_CONFLICT",
    );
    assertEquals(released, ["old", "other"]);
  }
});

Deno.test("UV-16: visibility uses the validated candidate once, even if its source changes", () => {
  const registry = new TabVisibilityLease();
  let reads = 0;
  const candidates = ["workspaces"];
  Object.defineProperty(candidates, 0, {
    get: () => ++reads === 1 ? "workspaces" : "other",
  });
  const revision = registry.configure(candidates, null, 0);
  assertEquals(reads, 1);
  assertThrows(
    () => registry.claim(other, () => {}, revision),
    Error,
    "RESOURCE_CONFLICT",
  );
  assert(registry.claim(workspace, () => {}, revision).acquire());
});

Deno.test("UV-16: an assignment retired during candidate resolution cannot displace the new owner", () => {
  const registry = new TabVisibilityLease();
  const candidates = ["workspaces"];
  let revocations = 0;
  let active: (() => boolean) | undefined;
  Object.defineProperty(candidates, 0, {
    get() {
      if (!active) {
        const revision = registry.configure(["other"], null, 0);
        const newer = registry.claim(other, () => revocations++, revision);
        assert(newer.acquire());
        active = () => newer.current;
      }
      return "workspaces";
    },
  });
  assertThrows(() => registry.configure(candidates, null, 0), Error, "STALE");
  assertEquals(registry.revision, 1);
  assert(active?.());
  assertEquals(revocations, 0);
});

Deno.test("a window closed while reading candidates cannot publish an assignment", () => {
  const registry = new TabVisibilityLease();
  const candidates = ["workspaces"];
  Object.defineProperty(candidates, 0, {
    get() {
      registry.close();
      return "workspaces";
    },
  });
  assertThrows(
    () => registry.configure(candidates, null, 0),
    Error,
    "visibility unavailable",
  );
  assertEquals(registry.revision, 0);
});

Deno.test("assignment validates the entire declaration and fences reentry and stale releases", () => {
  const registry = new TabVisibilityLease();
  const first = registry.configure(["workspaces"], null, 0);
  const old = registry.claim(workspace, () => {
    assert(!old.current && !old.acquire());
    assertThrows(
      () => registry.configure(["other"], null, registry.revision),
      Error,
      "visibility unavailable",
    );
    assertThrows(
      () => registry.claim(other, () => {}),
      Error,
      "visibility unavailable",
    );
  });
  assert(old.acquire());
  for (
    const invalid of [
      [""],
      ["other", "other"],
      ["a".repeat(129)],
      Array.from({ length: 17 }, (_, i) => String(i)),
    ]
  ) {
    assertThrows(() => registry.configure(invalid, null, first));
  }
  assertThrows(() => registry.configure(["other"], "workspaces", first));
  assert(old.current);
  assertEquals(registry.revision, first);
  const next = registry.configure(["other", "workspaces"], "workspaces", first);
  assert(!old.current && !old.acquire());
  const renewed = registry.claim({ ...workspace, generation: 2 }, () => {});
  assert(renewed.acquire());
  old.release();
  assert(renewed.current);
  renewed.release();
  assertThrows(
    () => registry.claim(other, () => {}),
    Error,
    "RESOURCE_CONFLICT",
  );
  registry.configure([], null, next);
  assertThrows(
    () => registry.claim(workspace, () => {}),
    Error,
    "RESOURCE_CONFLICT",
  );
  registry.close();
  assertThrows(() =>
    registry.configure(["workspaces"], null, registry.revision)
  );
});

Deno.test("a failed revoke leaves a document-local diagnostic without granting a replacement", () => {
  const doc = {}, second = {};
  const registry = TabVisibilityLease.forDocument(doc);
  const claim = registry.claim(workspace, () => {
    throw new Error("private exception");
  });
  assert(claim.acquire());
  assert(!TabVisibilityLease.cleanupFailed(doc));
  assertThrows(claim.release, Error, "private exception");
  registry.close();
  assert(!claim.current && !claim.acquire());
  assertThrows(() => registry.claim(other, () => {}));
  assert(TabVisibilityLease.cleanupFailed(doc));
  assert(!TabVisibilityLease.conflicted(doc));
  TabVisibilityLease.forDocument(second).close();
  assert(!TabVisibilityLease.cleanupFailed(second));
});

Deno.test("replacement cannot reuse visibility after an unproven retirement", () => {
  const registry = new TabVisibilityLease();
  const current = registry.configure(["workspaces"], null, 0);
  const claim = registry.claim(workspace, () => {
    throw new Error("failed retirement");
  });
  assert(claim.acquire());
  assertThrows(
    () => registry.configure(["other"], null, current),
    Error,
    "failed retirement",
  );
  assert(!claim.current);
  assertThrows(
    () => registry.claim(other, () => {}),
    Error,
    "visibility unavailable",
  );
});

Deno.test("only current tab overrides block recovery in this document, including during release", () => {
  const doc = {}, tab = {}, second = {};
  const registry = TabVisibilityLease.forDocument(doc);
  const blocked = (target: object) => TabVisibilityLease.protects(doc, target);
  assert(!blocked(tab));
  registry.configure([], null, 0);
  assert(!TabVisibilityLease.conflicted(doc));
  registry.configure(["workspaces", "other"], null, 1);
  assert(TabVisibilityLease.conflicted(doc));
  assert(!TabVisibilityLease.conflicted(second));
  registry.configure(["workspaces", "other"], "workspaces", 2);
  assert(!TabVisibilityLease.conflicted(doc));
  const hidden = new Map<object, string>();
  const claim = registry.claim(
    workspace,
    () => {
      assert(blocked(tab));
    },
    3,
    hidden,
  );
  assert(claim.acquire());
  assert(!blocked(tab));
  hidden.set(tab, "membership");
  assert(blocked(tab));
  assert(!blocked({}));
  assert(!TabVisibilityLease.protects(second, tab));
  claim.release();
  assert(!blocked(tab));
});

Deno.test("a nested explicit choice supersedes the complete automatic declaration", () => {
  const doc = {};
  const registry = TabVisibilityLease.forDocument(doc);
  const both = ["workspaces", "other"];
  let released = 0;
  registry.initialize(["workspaces"], () => {});
  const first = registry.claim(workspace, () => released++);
  assert(first.acquire());
  registry.initialize(["workspaces"], () => {});
  assertEquals(registry.revision, 1);
  assertThrows(
    () =>
      registry.initialize(["other"], () => {
        registry.configure(both, "other", 1);
      }),
    Error,
    "STALE",
  );
  assertEquals(registry.revision, 2);
  assert(!first.current && released === 1);
  const next = registry.claim(other, () => released++);
  assert(next.acquire());
  const unexpected = () => {
    throw new Error("read a speculative declaration");
  };
  const ids = ["workspaces"];
  Object.defineProperty(ids, 0, { get: unexpected });
  registry.initialize(ids, unexpected);
  first.release();
  assert(next.current && !TabVisibilityLease.conflicted(doc));
  assertEquals(registry.revision, 2);
  assertEquals(released, 1);
  next.release();
  assertEquals(released, 2);
});

Deno.test("initial plan disagreement with failed cleanup closes the document to both policies", () => {
  const doc = {};
  const registry = TabVisibilityLease.forDocument(doc);
  registry.initialize(["other"], () => {});
  const owner = registry.claim(other, () => {
    throw new Error("injected cleanup");
  });
  assert(owner.acquire());
  assertThrows(
    () => registry.initialize(["workspaces"], () => {}),
    Error,
    "injected cleanup",
  );
  assert(!owner.current && TabVisibilityLease.cleanupFailed(doc));
  assert(!TabVisibilityLease.conflicted(doc));
  for (const id of [workspace, other]) {
    assertThrows(
      () => registry.claim(id, () => {}),
      Error,
      "visibility unavailable",
    );
  }
  assertThrows(
    () => registry.configure(["other"], null, registry.revision),
    Error,
    "visibility unavailable",
  );
});

Deno.test("a paused document never grants a fresh automatic plan after explicit suspension", () => {
  const doc = {}, tab = {};
  const registry = TabVisibilityLease.forDocument(doc);
  registry.initialize(["workspaces"], () => {});
  const hidden = new Set([tab]);
  const owner = registry.claim(workspace, () => hidden.clear(), 1, hidden);
  assert(owner.acquire());
  const stop = TabVisibilityLease.suspendAction(doc)!;
  stop();
  assert(!owner.current && !hidden.size);
  for (const id of [other, workspace]) {
    registry.initialize([id.featureId], () => {});
    assertThrows(
      () => registry.claim(id, () => {}),
      Error,
      "RESOURCE_CONFLICT",
    );
  }
  assertEquals(registry.revision, 2);
  assert(!TabVisibilityLease.conflicted(doc));
});
