// SPDX-License-Identifier: MPL-2.0

import { assertEquals } from "@std/assert";

// Test each actor in isolation. The child must bound IPC even if the parent
// is busy, and the parent must bound discovery independently of the sender.
const modules = new URL("../../browser-features/modules/", import.meta.url);
const actors = ["Child", "Parent"] as const;
const fixture = async (role: typeof actors[number]) => {
  const name = "NRFeatureHub" + role;
  const source = (await Deno.readTextFile(
    new URL("actors/" + name + ".sys.mts", modules),
  )).replace(/^import [^;]+;$/gm, "");
  const gate = source.includes("HubConnectGate")
    ? await Deno.readTextFile(new URL("common/HubConnectGate.ts", modules))
    : "";
  const { create } = await import(
    "data:application/typescript," +
      encodeURIComponent(`
export function create({timers, receive}) {
 const ChromeUtils = {importESModule: () => timers};
 const HubPageDiscoveryService = {
   connectActor: (_actor, _manager, id) => receive("Connect", id),
   disconnectRequest: (_actor, data) => receive("Disconnect", data),
   handleAcknowledgement: (_actor, data) => receive("Acknowledge", data),
   closeActor: () => receive("Close"),
 };
 class JSWindowActorParent { manager = {}; }
 class JSWindowActorChild {
   contentWindow = Object.assign(new EventTarget(), {Event, CustomEvent});
   sendAsyncMessage(key, data) { receive(key.split(":")[1], data); }
 }
 ${gate.replace(/^export /gm, "")}
 ${source.replace(/^export /gm, "")}
 return new ${name}();
}
`)
  );
  const calls: string[] = [];
  const pending = new Set<() => void>();
  const timers = {
    setTimeout(callback: () => void, delay: number) {
      assertEquals(delay, 50);
      pending.add(callback);
      return callback;
    },
    clearTimeout(callback: () => void) {
      pending.delete(callback);
    },
  };
  const actor = create({
    timers,
    receive(op: string, data: string) {
      if (op === "Disconnect") {
        try {
          const { requestId, connectionNonce } = JSON.parse(data);
          calls.push(
            op + " " + requestId +
              (connectionNonce === null ? "" : " nonce=" + connectionNonce),
          );
        } catch {
          calls.push(op + " malformed");
        }
      } else calls.push(op + (data ? " " + data : ""));
    },
  });
  actor.actorCreated?.();
  function send(op: string, data: unknown) {
    if (role === "Parent") {
      actor.receiveMessage({ name: "NRFeatureHub:" + op, data });
    } else {
      actor.handleEvent(
        new CustomEvent(
          "nora:feature-hub-" +
            (op === "Acknowledge" ? "ack" : op.toLowerCase()),
          { detail: data },
        ),
      );
    }
  }
  function tick() {
    for (const callback of [...pending]) {
      pending.delete(callback);
      callback();
    }
  }
  function deliver(requestId: string, hubRevision: number) {
    const connectionNonce = requestId + "-nonce", epoch = "epoch";
    if (role === "Child") {
      actor.receiveMessage({
        name: "NRFeatureHub:Snapshot",
        data: JSON.stringify({
          type: "snapshot",
          requestId,
          connectionNonce,
          snapshot: { epoch, hubRevision },
        }),
      });
    }
    return {
      type: "snapshot-ack",
      requestId,
      connectionNonce,
      epoch,
      hubRevision,
    };
  }
  return { actor, send, calls, pending, tick, deliver };
};

for (const role of actors) {
  Deno.test(
    role + " bounds HUB reconnects and delivers only the latest retry",
    async () => {
      const { send, calls, pending, tick } = await fixture(role);
      const neighbor = await fixture(role);
      send("Connect", "old");
      assertEquals(calls, ["Connect old"]);
      for (let i = 0; i < 2048; i++) send("Connect", "r" + i);
      assertEquals(calls, ["Connect old", "Disconnect old"]);
      assertEquals(pending.size, 1);
      neighbor.send("Connect", "peer");
      const rendered = JSON.stringify(neighbor.deliver("peer", 1));
      neighbor.send("Acknowledge", rendered);
      assertEquals(neighbor.calls, ["Connect peer", "Acknowledge " + rendered]);
      tick();
      assertEquals(calls, ["Connect old", "Disconnect old", "Connect r2047"]);
      for (let i = 0; i < 256; i++) send("Connect", "r2047");
      tick();
      assertEquals(calls, ["Connect old", "Disconnect old", "Connect r2047"]);
      assertEquals(pending.size, 0);
      send("Connect", "fresh");
      assertEquals(calls.at(-1), "Connect fresh");
    },
  );

  Deno.test(
    role + " keeps cancellation and stale disconnects distinct",
    async () => {
      const { send, calls, pending, tick } = await fixture(role);
      send("Connect", "first");
      send("Connect", "second");
      send("Connect", "third");
      for (const id of [null, {}, "", "a".repeat(81)]) send("Connect", id);
      for (
        const content of [
          { requestId: "first", connectionNonce: null },
          { requestId: "third", connectionNonce: "other" },
          { requestId: "third", connectionNonce: null, extra: true },
        ]
      ) send("Disconnect", JSON.stringify(content));
      send("Disconnect", "{");
      tick();
      assertEquals(calls.filter((x) => x.startsWith("Connect")), [
        "Connect first",
        "Connect third",
      ]);
      send("Connect", "fourth");
      send(
        "Disconnect",
        JSON.stringify({ requestId: "fourth", connectionNonce: null }),
      );
      tick();
      assertEquals(calls.filter((x) => x.startsWith("Connect")), [
        "Connect first",
        "Connect third",
      ]);
      assertEquals(pending.size, 0);
    },
  );

  Deno.test(
    role +
      " cannot assume a disconnect with an unverified nonce retired its predecessor",
    async () => {
      const { send, calls, tick } = await fixture(role);
      send("Connect", "old");
      send(
        "Disconnect",
        JSON.stringify({ requestId: "old", connectionNonce: "wrong" }),
      );
      send("Connect", "replacement");
      // The child knows that no snapshot issued this nonce. Independently
      // test the parent's handling of the same input from an IPC sender.
      assertEquals(calls, [
        "Connect old",
        ...(role === "Parent" ? ["Disconnect old nonce=wrong"] : []),
        "Disconnect old",
      ]);
      tick();
      assertEquals(calls.at(-1), "Connect replacement");
    },
  );

  Deno.test(
    role + " cancels timers and ignores already queued delivery on destruction",
    async () => {
      const { send, calls, pending, actor } = await fixture(role);
      send("Connect", "old");
      send("Connect", "next");
      const queued = [...pending];
      actor.didDestroy();
      assertEquals(pending.size, 0);
      const before = [...calls];
      for (const deliver of queued) deliver();
      send("Connect", "late");
      assertEquals(calls, before);
      assertEquals(pending.size, 0);
    },
  );
}

Deno.test("HUB only sends a single matching React ACK per delivered revision", async () => {
  const { send, calls, deliver } = await fixture("Child");
  send("Connect", "first");
  const ack = deliver("first", 1);
  const encoded = JSON.stringify(ack);
  for (
    const detail of [
      "{",
      JSON.stringify({ ...ack, epoch: "other" }),
      JSON.stringify({ ...ack, connectionNonce: "other" }),
      JSON.stringify({ ...ack, requestId: "other" }),
      JSON.stringify({ ...ack, hubRevision: 2 }),
      JSON.stringify({ ...ack, extra: true }),
    ]
  ) send("Acknowledge", detail);
  assertEquals(calls, ["Connect first"]);
  for (let i = 0; i < 2048; i++) send("Acknowledge", encoded);
  assertEquals(calls, ["Connect first", "Acknowledge " + encoded]);
  const update = JSON.stringify(deliver("first", 2));
  send("Acknowledge", encoded);
  send("Acknowledge", update);
  assertEquals(calls, [
    "Connect first",
    "Acknowledge " + encoded,
    "Acknowledge " + update,
  ]);
});

Deno.test("HUB release is scoped to the current request, independent of ACK pressure", async () => {
  const { actor, send, calls, deliver, tick } = await fixture("Child");
  send("Connect", "first");
  const ack = deliver("first", 7);
  const data = JSON.stringify({
    requestId: ack.requestId,
    connectionNonce: ack.connectionNonce,
  });
  tick();
  send(
    "Disconnect",
    JSON.stringify({ requestId: "first", connectionNonce: "foreign" }),
  );
  send(
    "Disconnect",
    JSON.stringify({ requestId: "other", connectionNonce: null }),
  );
  assertEquals(calls, ["Connect first"]);
  for (let i = 0; i < 2048; i++) send("Disconnect", data);
  send("Acknowledge", JSON.stringify(ack));
  assertEquals(calls, ["Connect first", "Disconnect first nonce=first-nonce"]);
  send("Connect", "replacement");
  const after = deliver("replacement", 1);
  actor.didDestroy();
  send("Acknowledge", JSON.stringify(after));
  send(
    "Disconnect",
    JSON.stringify({ requestId: after.requestId, connectionNonce: null }),
  );
  assertEquals(calls, [
    "Connect first",
    "Disconnect first nonce=first-nonce",
    "Connect replacement",
  ]);
});
