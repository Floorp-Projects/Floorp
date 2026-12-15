// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertStrictEquals } from "@std/assert";

const file = "window-panel-subscriptions.patch";
const read = () => Deno.readTextFile("tools/patches/" + file);
Deno.test("panel subscriptions match in the locked source and extracted Runtime", async () => {
  const source = await Deno.readTextFile(
    ".github/patches/floorp-runtime/common/" + file,
  );
  assertEquals(
    await read(),
    source.replaceAll(
      "browser/base/content/browser-trustPanel.js",
      "browser/chrome/browser/content/browser/browser-trustPanel.js",
    ).replaceAll(
      "toolkit/components/passwordmgr/BreachAlertsData.sys.mjs",
      "moz-src/toolkit/components/passwordmgr/BreachAlertsData.sys.mjs",
    ),
  );
});

// Exercise the actual subscription code on a synthetic client. The window
// integration and real observer counts are verified in the bundled QA runner.
async function panelFixture() {
  const patch = await read();
  const added = patch.split("\n").filter((l) =>
    l.startsWith("+") && !l.startsWith("+++")
  )
    .map((l) => l.slice(1)).join("\n");
  const start = added.indexOf("  #readInitialData(");
  const end = added.indexOf("\n  }", start);
  assert(start >= 0 && end > start);
  const create = new Function(
    "client",
    "signal",
    "receive",
    `return new class {
      #breachClient = client;
      #ownerSignal = signal;
      onRemoteSettingsSync = receive;
      ${added.slice(start, end + 4)}
      start() { return this.#readInitialData(); }
    }()`,
  ) as (
    client: unknown,
    signal: AbortSignal | null,
    receive: (event: number) => void,
  ) => { start(): Promise<unknown[]> };
  const listeners = new Set<(event: number) => void>();
  const initial = Promise.withResolvers<unknown[]>();
  let reads = 0;
  const client = {
    get() {
      reads++;
      return initial.promise;
    },
    on(name: string, cb: (value: number) => void) {
      assertEquals(name, "sync");
      listeners.add(cb);
    },
    off(name: string, cb: (value: number) => void) {
      assertEquals(name, "sync");
      assert(listeners.delete(cb));
    },
  };
  const received: number[][] = [];
  return {
    initial,
    received,
    listeners,
    reads: () => reads,
    start(signal: AbortSignal | null) {
      const events: number[] = [];
      received.push(events);
      return create(client, signal, (v) => events.push(v)).start();
    },
  };
}

Deno.test("UV-06 only the closing owner stops waiting for the initial shared read", async () => {
  const f = await panelFixture();
  const first = new AbortController();
  const second = new AbortController();
  const abandoned = f.start(first.signal);
  const remaining = f.start(second.signal);
  const unscoped = f.start(null);
  const queued = [...f.listeners];
  assertEquals(queued.length, 3);
  first.abort();
  first.abort();
  assertEquals(f.listeners.size, 2);
  for (const cb of queued) cb(1);
  assertEquals(f.received, [[], [1], [1]]);
  const pending = Symbol("still waiting");
  assertEquals(await Promise.race([abandoned, Promise.resolve(pending)]), []);
  const data = [2, 3];
  f.initial.resolve(data);
  assertStrictEquals(await remaining, data);
  assertStrictEquals(await unscoped, data);
  second.abort();
  for (const cb of f.listeners) cb(4);
  assertEquals(f.received, [[], [1], [1, 4]]);
  assertEquals(f.listeners.size, 1);
});

Deno.test("UV-04 an already retired panel neither reads nor subscribes", async () => {
  const f = await panelFixture();
  const owner = new AbortController();
  owner.abort();
  const result = f.start(owner.signal);
  assertEquals(f.reads(), 0);
  assertEquals(f.listeners.size, 0);
  assertEquals(await result, []);
});

Deno.test("window startup dispatch matches in source and extracted Runtime", async () => {
  const patch = "window-startup-arguments.patch";
  const source = await Deno.readTextFile(
    ".github/patches/floorp-runtime/common/" + patch,
  );
  assertEquals(
    await Deno.readTextFile("tools/patches/" + patch),
    source.replaceAll(
      "toolkit/modules/BrowserUtils.sys.mjs",
      "modules/BrowserUtils.sys.mjs",
    ),
  );
});

Deno.test("delayed startup notifies once from the shared module with the original window", async () => {
  const file = "window-startup-notification.patch";
  const source = await Deno.readTextFile(
    ".github/patches/floorp-runtime/common/" + file,
  );
  assertEquals(
    await Deno.readTextFile("tools/patches/" + file),
    source
      .replaceAll(
        "browser/base/content/browser-init.js",
        "browser/chrome/browser/content/browser/browser-init.js",
      )
      .replaceAll(
        "toolkit/modules/BrowserUtils.sys.mjs",
        "modules/BrowserUtils.sys.mjs",
      ),
  );
  const [call, ...method] = source.split("\n").filter((line) =>
    line.startsWith("+") && !line.startsWith("+++")
  ).map((line) => line.slice(1));
  const notify = new Function(
    "Services",
    "window",
    "const BrowserUtils = {\n" + method.join("\n") + "\n};\n" + call,
  );
  const win = {};
  let calls = 0;
  notify({
    obs: {
      notifyObservers(subject: unknown, topic: string) {
        assertStrictEquals(subject, win);
        assertEquals(topic, "browser-delayed-startup-finished");
        calls++;
      },
    },
  }, win);
  assertEquals(calls, 1);
});
