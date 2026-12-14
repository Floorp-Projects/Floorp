// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertThrows } from "@std/assert";

const feature = "findbar-placement";
const optIn = "nora.dev.findbar_placement_feature";
const manual = "nora.dev.hub_menu_manual_host";
const all = [
  ["hub-panel-menu", "nora.dev.hub_menu_feature"],
  [feature, optIn],
  ["multirow-newtab-placement", "nora.dev.multirow_newtab_feature"],
  ["forward-button-visibility", "nora.dev.forward_button_visibility_feature"],
  ["back-button-visibility", "nora.dev.back_button_visibility_feature"],
  ["tab-strip-wheel-guard", "nora.dev.tab_strip_wheel_guard_feature"],
];

async function setup(build = "test", safe = false, blocked = false) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "Services");
  const flags = new Map<string, boolean>(
    all.map(([, key]) => [key, true] as const),
  );
  const state = {
    mode: "test",
    locked: false,
    explicit: true,
    status: "quarantined",
    saves: 0,
    save: () => {},
  };
  const writes: string[] = [];
  const restore = () => {
    if (original) Object.defineProperty(globalThis, "Services", original);
    else Reflect.deleteProperty(globalThis, "Services");
  };
  const prefs = {
    getStringPref: () => state.mode,
    prefIsLocked: () => state.locked,
    prefHasUserValue: (key: string) => state.explicit && flags.has(key),
    getBoolPref: (key: string) =>
      key === "nora.featureHost.disableOnStartup"
        ? blocked
        : flags.get(key) ?? false,
    setBoolPref(key: string, value: boolean) {
      writes.push(key);
      flags.set(key, value);
    },
    savePrefFile() {
      state.saves++;
      state.save();
    },
  };
  Object.defineProperty(globalThis, "Services", {
    configurable: true,
    value: { prefs, appinfo: { inSafeMode: safe } },
  });
  try {
    const path = new URL(
      "../../browser-features/modules/modules/FeatureRecovery.sys.mts",
      import.meta.url,
    );
    const source = (await Deno.readTextFile(path)).replaceAll(
      "import.meta.env.MODE",
      JSON.stringify(build),
    )
      .replace(
        "./RecoveryDeadline.ts",
        new URL("./RecoveryDeadline.ts", path).href,
      );
    const { featureRecovery: recovery } = await import(
      "data:application/typescript," + encodeURIComponent(source) + "#" +
        crypto.randomUUID()
    );
    for (const [id] of [...all, ["unrelated"], ["__proto__"]]) {
      recovery.start(id, () =>
        id === feature
          ? Promise.resolve({
            get recoveryStatus() {
              return state.status;
            },
            get diagnostics(): never {
              throw new Error("unreadable journal");
            },
          })
          : Promise.reject(new Error("startup failed")));
    }
    await Promise.resolve();
    return { state, writes, flags, recovery, [Symbol.dispose]: restore };
  } catch (error) {
    restore();
    throw error;
  }
}

Deno.test("each failed automatic trial can be skipped independently without reading a journal", async () => {
  using env = await setup("dev");
  const { recovery, state, flags, writes } = env;
  const snapshot = recovery.snapshot();
  for (const [id, key] of all) {
    assertEquals(writes, []);
    const action = recovery.skipStartupAction(id);
    const second = recovery.skipStartupAction(id);
    assert(action && second);
    action();
    assertEquals(flags.get(key), false);
    assertEquals(recovery.skipStartupAction(id), undefined);
    second();
    assertEquals(writes.splice(0), [key]);
    assertEquals(recovery.snapshot(), snapshot);
    assertEquals(recovery.blockedOnStartup, false);
  }
  assertEquals(state.saves, 6);
  for (const id of ["unrelated", "__proto__", "absent"]) {
    assertEquals(recovery.skipStartupAction(id), undefined);
  }
});

Deno.test("an old skip cannot affect a later opt-in and save failure restores the previous choice", async () => {
  using env = await setup();
  const { recovery, state, writes, flags } = env;
  state.status = "stopped";
  const ask = () => recovery.skipStartupAction(feature);
  state.save = () => {
    throw new Error("disk full");
  };
  const failed = ask();
  const other = ask();
  assert(failed);
  assertThrows(failed);
  assertEquals(flags.get(optIn), true);
  assertEquals(writes.splice(0), [optIn, optIn]);
  state.save = () => {};
  const prior = ask();
  other();
  assertEquals(flags.get(optIn), false);
  flags.set(optIn, true);
  prior();
  assertEquals(writes, [optIn]);
  assertEquals(flags.get(optIn), true);
  assert(ask());
  assertEquals(state.saves, 2);
});

Deno.test("an intervening preference change during save cannot be reported as a successful skip", async () => {
  using env = await setup();
  const { recovery, state, flags, writes } = env;
  state.save = () => {
    flags.set(optIn, true);
  };
  const action = recovery.skipStartupAction(feature);
  assert(action);
  assertThrows(action);
  assertEquals(flags.get(optIn), true);
  assertEquals(writes, [optIn]);
  assertEquals(state.saves, 1);
  assert(recovery.skipStartupAction(feature));
});

Deno.test("skip is restricted at lookup and use to a failed automatic opted-in trial", async () => {
  for (
    const [build, safe, blocked] of [
      ["production", false, false],
      ["stage", false, false],
      ["test", true, false],
      ["test", false, true],
    ] as const
  ) {
    using env = await setup(build, safe, blocked);
    assertEquals(env.recovery.skipStartupAction(feature), undefined);
  }
  using env = await setup();
  const { recovery, state, flags, writes } = env;
  const ask = () => recovery.skipStartupAction(feature);
  for (
    const change of [
      { mode: "production" },
      { explicit: false },
      { locked: true },
      ...["active", "starting", "stopping", "disabled", "manual"].map(
        (status) => ({ status }),
      ),
    ]
  ) {
    const before = { ...state };
    const action = ask();
    assert(action);
    Object.assign(state, change);
    assertEquals(ask(), undefined);
    assertThrows(action);
    Object.assign(state, before);
  }
  flags.set(manual, true);
  assertEquals(recovery.skipStartupAction("hub-panel-menu"), undefined);
  assertEquals(writes, []);
  assertEquals(state.saves, 0);
});
