// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { HUB_PANEL_MENU_DEFINITION as menu } from "../../browser-features/packages/hub-panel-menu/catalog.ts";

async function fixture(
  mode = "test",
  policy = "findbar-placement",
  menuOptIn = false,
) {
  const globals = ["Services", "ChromeUtils", "Components"].map((name) =>
    [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  const events: string[] = [];
  const isMenu = policy === menu.featureId;
  const version = isMenu ? "hub-menu-v1" : "v1";
  const digest = isMenu ? menu.fixtures["hub-menu-v1"].digest : "a".repeat(64);
  let shared = false;
  let invalid = false;
  let exposed = false;
  let stopFails = false;
  let brokenObserver = false;
  let brokenRelease = false;
  let allocation: Promise<void> | undefined;
  let runtime = "test";
  const watchers = new Map<string, () => void>();
  let onStart: (() => void) | undefined;
  const actor = {
    sendQuery(op: string) {
      events.push(op);
      if (op === "Start") {
        onStart?.();
        return Promise.resolve({
          pid: invalid ? 11 : 22,
          remoteType: process.remoteType,
          health: version,
          digest,
          request: isMenu
            ? '{"type":"app-menu.register","descriptor":{"command":"open-hub"}}'
            : '{"type":"findbar-placement.register","placement":"top"}',
        });
      }
      if (op === "Health") return Promise.resolve(version);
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
    prefs: {
      getStringPref: () => runtime,
      addObserver: (name: string, callback: () => void) =>
        watchers.set(name, callback),
      removeObserver: (name: string, callback: () => void) => {
        if (watchers.get(name) === callback) watchers.delete(name);
      },
      getBoolPref: (key: string) =>
        key === "nora.dev.hub_panel_menu_process" ? menuOptIn : true,
    },
    uuid: { generateUUID: () => "{" + crypto.randomUUID() + "}" },
    obs: {
      addObserver: (o: unknown) => observers.add(o),
      removeObserver: (o: unknown) => {
        if (brokenObserver) throw new Error("observer removal failed");
        return observers.delete(o);
      },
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
      return Promise.resolve(allocation).then(() => ({
        domProcess: process,
        invalidateKeepAlive: () => {
          events.push("release");
          if (brokenRelease) throw new Error("release failed");
        },
      }));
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
    version,
    digest,
    () => events.push("unavailable"),
  );
  return {
    events,
    watchers,
    setRuntime(value: string) {
      runtime = value;
      watchers.get("nora.startup.mode")?.();
    },
    menuEnabled(value: boolean) {
      menuOptIn = value;
      watchers.get("nora.dev.hub_panel_menu_process")?.();
    },
    onStart(callback: () => void) {
      onStart = callback;
    },
    remoteType: () => process.remoteType,
    observers,
    lifecycle,
    activate: () =>
      lifecycle.activate("{}", () => {
        events.push("publish");
        return "{}";
      }),
    peer: () =>
      new WindowPolicyProcess(
        "back-button-visibility",
        version,
        digest,
        () => events.push("peer unavailable"),
      ),
    gate: (promise?: Promise<void>) => {
      allocation = promise;
    },
    failCleanup: (kind: "observer" | "keep") => {
      brokenObserver = kind === "observer";
      brokenRelease = kind === "keep";
    },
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

Deno.test("losing the trial runtime while allocating a process permanently fences its generation", async () => {
  const t = await fixture();
  const allocation = Promise.withResolvers<void>();
  try {
    t.gate(allocation.promise);
    const activating = t.activate();
    assertEquals(t.events, ["allocate"]);
    t.setRuntime("production");
    t.setRuntime("test");
    allocation.resolve();
    await assertRejects(() => activating);
    await t.lifecycle.deactivate();
    assertEquals(t.events, ["allocate", "unavailable", "release"]);
    assertEquals(t.watchers.size, 0);
    assertEquals(t.observers.size, 0);
  } finally {
    await t.lifecycle.deactivate();
    t.close();
  }
});

Deno.test("removing the AppMenu opt-in during Start drops the reply before publication", async () => {
  const t = await fixture("dev", menu.featureId, true);
  try {
    t.onStart(() => t.menuEnabled(false));
    await assertRejects(t.activate);
    await t.lifecycle.deactivate();
    assertEquals(t.events, [
      "allocate",
      "Start",
      "unavailable",
      "Stop",
      "release",
    ]);
    assertEquals(t.watchers.size, 0);
    assertEquals(t.observers.size, 0);
  } finally {
    await t.lifecycle.deactivate();
    t.close();
  }
});

Deno.test("revocation retires a live policy once without allowing a later attachment", async () => {
  const t = await fixture();
  try {
    await t.activate();
    t.setRuntime("dev");
    assertEquals(t.lifecycle.health(), "v1");
    t.setRuntime("production");
    t.setRuntime("test");
    assertThrows(() => t.lifecycle.health());
    await assertRejects(() => t.lifecycle.attachWindow("{}"));
    await t.lifecycle.deactivate();
    assertEquals(t.events, [
      "allocate",
      "Start",
      "publish",
      "unavailable",
      "Stop",
      "release",
    ]);
    assertEquals(t.watchers.size, 0);
    assertEquals(t.observers.size, 0);
  } finally {
    await t.lifecycle.deactivate();
    t.close();
  }
});

Deno.test("isolated Findbar requires an exact child identity and a dedicated process", async () => {
  for (const failure of ["wrongPid", "shared"] as const) {
    const t = await fixture();
    try {
      t[failure]();
      await assertRejects(t.activate);
      assertEquals(
        t.lifecycle.activationStepForTests,
        failure === "shared" ? "process-identity" : "process-reply",
      );
      await t.lifecycle.deactivate();
      assertEquals(t.events.includes("publish"), false);
      assertEquals(t.events.includes("release"), true);
      assertEquals(t.observers.size, 0);
    } finally {
      t.close();
    }
  }
});

Deno.test("child allocation and broker registration are distinguished without inspecting the error", async () => {
  for (const step of ["process-allocation", "registration"]) {
    const t = await fixture();
    const error = new Error("lifecycle deadline");
    try {
      if (step === "process-allocation") t.gate(Promise.reject(error));
      await assertRejects(() =>
        t.lifecycle.activate("{}", () => {
          throw error;
        })
      );
      assertEquals(t.lifecycle.activationStepForTests, step);
    } finally {
      await t.lifecycle.deactivate();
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

Deno.test("AppMenu needs its own explicit dev/test opt-in before process allocation", async () => {
  for (const mode of ["production", "stage", "test-packaged", "dev", "test"]) {
    for (const enabled of [false, true]) {
      const t = await fixture(mode, menu.featureId, enabled);
      try {
        if (enabled && (mode === "test" || mode === "dev")) {
          await t.activate();
          assertEquals(
            /^webIsolated=https:\/\/fh-menu-[a-f0-9-]{36}\.invalid$/.test(
              t.remoteType(),
            ),
            true,
          );
          assertEquals(t.events, ["allocate", "Start", "publish"]);
          assertEquals(t.lifecycle.health(), "hub-menu-v1");
        } else {
          await assertRejects(t.activate);
          assertEquals(t.events, []);
        }
      } finally {
        await t.lifecycle.deactivate();
        t.close();
      }
      assertEquals(t.observers.size, 0);
    }
  }
});

Deno.test("the AppMenu child verifies its own version, digest and capability before sandbox creation", async () => {
  const url = new URL(
    "../../browser-features/modules/actors/NRWindowPolicyProcessChild.sys.mts",
    import.meta.url,
  );
  const source = (await Deno.readTextFile(url))
    .replaceAll("import.meta.env.MODE", '"test"')
    .replaceAll(
      'from "../../packages/',
      'from "' + new URL("../../packages/", url).href,
    );
  // Stop at the first Gecko-only operation. No sandbox or native process
  // is simulated here. The real child code performs the catalog and SHA checks.
  const prelude = `
    class JSProcessActorChild {}
    const Services = {
      appinfo: { remoteType: "webIsolated=https://fh-menu-${crypto.randomUUID()}.invalid",
        appBuildID: "${
    menu.fixtures["hub-menu-v1"].compatibility.runtimeBuildIds[0]
  }" },
      scriptSecurityManager: { createNullPrincipal() { throw new Error("verified menu pin"); } }
    };
  `;
  const { NRWindowPolicyProcessChild } = await import(
    "data:application/typescript," + encodeURIComponent(prelude + source)
  );
  const start = (version: string, digest: string) =>
    new NRWindowPolicyProcessChild().receiveMessage({
      name: "Start",
      data: { version, digest, context: '{"epoch":"qa","generation":1}' },
    });
  for (const { version, digest } of Object.values(menu.fixtures)) {
    await assertRejects(
      () => start(version, digest),
      Error,
      "verified menu pin",
    );
  }
  await assertRejects(
    () => start("v1", menu.fixtures["hub-menu-v1"].digest),
    Error,
    "invalid policy start",
  );
  await assertRejects(
    () => start("hub-menu-v2", menu.fixtures["hub-menu-v1"].digest),
    Error,
    "incompatible policy fixture",
  );
});

Deno.test("pending Gecko allocations count across policies until late keep-alives are released", async () => {
  const t = await fixture();
  const gate = Promise.withResolvers<void>();
  try {
    await t.activate();
    t.gate(gate.promise);
    const peers = Array.from({ length: 11 }, t.peer);
    const starts = peers.map((p) => p.activate("{}", () => "{}"));
    void Promise.allSettled(starts);
    t.gate();
    const excess = t.peer();
    const attempt = () => excess.activate("{}", () => "{}");
    await assertRejects(attempt, Error, "process limit");
    assertEquals(excess.activationStepForTests, "process-limit");
    await assertRejects(
      () => peers[0].activate("{}", () => "{}"),
      Error,
      "invalid window policy generation",
    );
    assertEquals(t.events.filter((e) => e === "allocate").length, 12);
    // Stopping cannot wait behind allocation, nor return outstanding slots early.
    for (const p of peers) await p.deactivate();
    await assertRejects(attempt, Error, "process limit");
    await t.lifecycle.deactivate();
    assertEquals(t.events.slice(-2), ["Stop", "release"]);
    t.gate(gate.promise);
    const last = attempt();
    await excess.deactivate();
    gate.resolve();
    for (const promise of [...starts, last]) {
      await assertRejects(
        () => promise,
        Error,
        "retired window policy generation",
      );
    }
    assertEquals(t.events.filter((e) => e === "release").length, 13);
    assertEquals(t.events.filter((e) => e === "Start").length, 1);
    assertEquals(t.observers.size, 0);
    for (let i = 0; i < 14; i++) {
      t.gate(Promise.reject(new Error("native allocation failed")));
      const retry = t.peer();
      await assertRejects(
        () => retry.activate("{}", () => "{}"),
        Error,
        "native allocation failed",
      );
      await retry.deactivate();
    }
  } finally {
    gate.resolve();
    await t.lifecycle.deactivate();
    t.close();
  }
});

Deno.test("observer cleanup failure still releases the keep-alive and reports failure", async () => {
  const t = await fixture();
  try {
    await t.activate();
    t.failCleanup("observer");
    await assertRejects(
      () => t.lifecycle.deactivate(),
      Error,
      "observer removal failed",
    );
    await t.lifecycle.deactivate();
    assertEquals(t.events.slice(-2), ["Stop", "release"]);
  } finally {
    t.close();
  }
});

Deno.test("an unproven keep-alive release cannot refund its process slot", async () => {
  const t = await fixture();
  const gate = Promise.withResolvers<void>();
  try {
    await t.activate();
    t.failCleanup("keep");
    await assertRejects(
      () => t.lifecycle.deactivate(),
      Error,
      "release failed",
    );
    t.failCleanup("observer");
    t.gate(gate.promise);
    const peers = Array.from({ length: 11 }, t.peer);
    const starts = peers.map((p) => p.activate("{}", () => "{}"));
    void Promise.allSettled(starts);
    t.gate();
    await assertRejects(
      () => t.peer().activate("{}", () => "{}"),
      Error,
      "process limit",
    );
    for (const p of peers) await p.deactivate();
    gate.resolve();
    for (const promise of starts) {
      await assertRejects(
        () => promise,
        Error,
        "retired window policy generation",
      );
    }
    assertEquals(t.events.filter((e) => e === "allocate").length, 12);
  } finally {
    gate.resolve();
    t.close();
  }
});
