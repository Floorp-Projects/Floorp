// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertRejects } from "@std/assert";

async function fixture(mode = "test", policy = "findbar-placement") {
  const globals = ["Services", "ChromeUtils", "Components"].map((name) =>
    [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  const events: string[] = [];
  const digest = "a".repeat(64);
  let shared = false;
  let invalid = false;
  let exposed = false;
  let stopFails = false;
  const actor = {
    sendQuery(op: string) {
      events.push(op);
      if (op === "Start") {
        return Promise.resolve({
          pid: invalid ? 11 : 22,
          remoteType: process.remoteType,
          health: "v1",
          digest,
          request: '{"type":"findbar-placement.register","placement":"top"}',
        });
      }
      if (op === "Health") return Promise.resolve("v1");
      if (op === "Stop" && stopFails) {
        return Promise.reject(new Error("unavailable"));
      }
      return Promise.resolve(true);
    },
  };
  const process = {
    childID: 2,
    osPid: 22,
    canSend: true,
    remoteType: "",
    getActor: () => actor,
  };
  let before: typeof process | undefined;
  const mock = (name: string, value: unknown) =>
    Object.defineProperty(globalThis, name, { configurable: true, value });
  const observers = new Set<unknown>();
  mock("Services", {
    appinfo: { processID: 11 },
    prefs: { getStringPref: () => "test", getBoolPref: () => true },
    uuid: { generateUUID: () => "{" + crypto.randomUUID() + "}" },
    obs: {
      addObserver: (o: unknown) => observers.add(o),
      removeObserver: (o: unknown) => observers.delete(o),
    },
  });
  mock("Components", {
    classes: {
      "@mozilla.org/processtools-service;1": {
        getService: () => ({
          kill: (pid: number) => events.push("kill-" + pid),
        }),
      },
    },
    interfaces: {},
  });
  mock("ChromeUtils", {
    importESModule: () => ({ setTimeout, clearTimeout }),
    registerProcessActor: () => {},
    unregisterProcessActor: () => {},
    getAllDOMProcesses: () =>
      exposed || shared ? [process] : before ? [before] : [],
    requestProcInfo: () =>
      Promise.resolve({
        children: [{
          pid: 22,
          childID: 2,
          type: "webIsolated",
          origin: process.remoteType.split("=")[1],
          windows: shared ? [{}] : [],
        }],
      }),
    ensureHeadlessContentProcess: (remoteType: string) => {
      events.push("allocate");
      process.remoteType = remoteType;
      exposed = true;
      return Promise.resolve({
        domProcess: process,
        invalidateKeepAlive: () => events.push("release"),
      });
    },
  });
  // Emulate the module build substitution, keeping the startup prefs on.
  const source = await Deno.readTextFile(
    new URL(
      "../../browser-features/modules/modules/feature-host/WindowPolicyProcess.sys.mts",
      import.meta.url,
    ),
  );
  const { WindowPolicyProcess } = await import(
    "data:application/typescript," + encodeURIComponent(
      source.replaceAll("import.meta.env.MODE", JSON.stringify(mode)),
    ) + "#" + crypto.randomUUID()
  );
  const lifecycle = new WindowPolicyProcess(
    policy,
    "v1",
    digest,
    () => events.push("unavailable"),
  );
  return {
    events,
    remoteType: () => process.remoteType,
    observers,
    lifecycle,
    activate: () =>
      lifecycle.activate("{}", () => {
        events.push("publish");
        return "{}";
      }),
    existing: (type: string, differentActor = false) => {
      process.remoteType = type;
      before = differentActor ? { ...process } : process;
    },
    wrongPid: () => {
      invalid = true;
    },
    shared: () => {
      shared = true;
    },
    failStop: () => {
      stopFails = true;
    },
    close: () => {
      for (const [name, desc] of globals) {
        if (desc) {
          Object.defineProperty(globalThis, name, desc);
        } else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

Deno.test("isolated Findbar requires an exact child identity and a dedicated process", async () => {
  for (const failure of ["wrongPid", "shared"] as const) {
    const t = await fixture();
    try {
      t[failure]();
      await assertRejects(t.activate);
      await t.lifecycle.deactivate();
      assertEquals(t.events.includes("publish"), false);
      assertEquals(t.events.includes("release"), true);
      assertEquals(t.observers.size, 0);
    } finally {
      t.close();
    }
  }
});
Deno.test("when ownership changes during shutdown, never terminate the shared process", async () => {
  const t = await fixture();
  try {
    await t.activate();
    assertEquals(t.events.includes("publish"), true);
    t.shared();
    t.failStop();
    await assertRejects(() => t.lifecycle.deactivate());
    assertEquals(t.events.some((event) => event.startsWith("kill-")), false);
    assertEquals(t.events.at(-1), "release");
    assertEquals(t.observers.size, 0);
  } finally {
    t.close();
  }
});

Deno.test("production and stage deny isolated startup before process allocation", async () => {
  for (const mode of ["production", "stage", "test-packaged"]) {
    const t = await fixture(mode);
    try {
      await assertRejects(t.activate);
      assertEquals(t.events, []);
      assertEquals(t.observers.size, 0);
    } finally {
      await t.lifecycle.deactivate();
      t.close();
    }
  }
});

Deno.test("only the very same unused Gecko preallocation can become the new child", async () => {
  for (
    const [type, replaced] of [["web", false], ["webIsolated", false], [
      "prealloc",
      true,
    ], ["prealloc", false]] as const
  ) {
    const t = await fixture();
    try {
      t.existing(type, replaced);
      if (type === "prealloc" && !replaced) {
        await t.activate();
        assertEquals(t.events, ["allocate", "Start", "publish"]);
      } else {
        await assertRejects(t.activate);
        assertEquals(t.events, ["allocate"]);
      }
    } finally {
      await t.lifecycle.deactivate();
      t.close();
    }
    assertEquals(t.events.at(-1), "release");
    assertEquals(t.observers.size, 0);
  }
});

Deno.test("Back uses a separate origin and is denied before allocation outside test builds", async () => {
  for (const mode of ["production", "stage", "test-packaged", "dev", "test"]) {
    const t = await fixture(mode, "back-button-visibility");
    try {
      if (mode === "test" || mode === "dev") {
        await t.activate();
        assertEquals(
          /^webIsolated=https:\/\/fh-back-[a-f0-9-]{36}\.invalid$/.test(
            t.remoteType(),
          ),
          true,
        );
      } else {
        await assertRejects(t.activate);
        assertEquals(t.events, []);
      }
    } finally {
      await t.lifecycle.deactivate();
      t.close();
    }
  }
});

Deno.test("Wheel, Forward and Multirow use distinct assigned origins in test builds only", async () => {
  for (
    const [id, prefix] of [
      ["tab-strip-wheel-guard", "fh-wheel-"],
      ["forward-button-visibility", "fh-forward-"],
      ["multirow-newtab-placement", "fh-multirow-"],
    ]
  ) {
    for (
      const mode of ["production", "stage", "test-packaged", "dev", "test"]
    ) {
      const t = await fixture(mode, id);
      try {
        if (mode === "test" || mode === "dev") {
          await t.activate();
          assertEquals(
            t.remoteType().startsWith("webIsolated=https://" + prefix),
            true,
          );
          assertEquals(t.events, ["allocate", "Start", "publish"]);
        } else {
          await assertRejects(t.activate);
          assertEquals(t.events, []);
        }
      } finally {
        await t.lifecycle.deactivate();
        t.close();
      }
    }
  }
});
