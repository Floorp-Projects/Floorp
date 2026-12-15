// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  findbarLayoutMatches,
  startupActivationMatches,
  startupPlan,
  startupScopeMatches,
  startupTabMatches,
} from "./feature_host_startup_acceptance.ts";

Deno.test("large sessions can opt into the default module set without changing probes", () => {
  for (const args of [[], ["--tabs-per-window=64"]]) {
    const expected = { ...startupPlan(args), defaultModules: true as const };
    assertEquals(startupPlan(["--default-modules", ...args]), expected);
    assertEquals(startupPlan([...args, "--default-modules"]), expected);
  }
  for (
    const extra of [
      "--default-modules",
      "--default-module",
      "--tabs-per-window=0",
      "--tabs-per-window=064",
      "--tabs-per-window=65",
    ]
  ) {
    assertThrows(() => startupPlan(["--default-modules", extra]));
  }
});

Deno.test("activation measurements match only the published host and disappear on release", () => {
  const timing = { start: 32, windows: 0 };
  const detail = { activationMs: { ...timing } };
  assert(startupActivationMatches(true, timing, detail));
  assert(startupActivationMatches(false, null, {}));
  assert(!startupActivationMatches(true, null, detail));
  assert(!startupActivationMatches(true, timing, {}));
  assert(!startupActivationMatches(false, timing, {}));
  assert(!startupActivationMatches(false, null, detail));
  assert(!startupActivationMatches(false, timing, detail));
  for (const key of ["start", "windows"]) {
    const stale = { ...timing, [key]: 31 };
    assert(!startupActivationMatches(true, stale, detail));
    for (
      const invalid of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]
    ) {
      const bad = { ...timing, [key]: invalid };
      assert(!startupActivationMatches(true, bad, { activationMs: bad }));
    }
  }
  const extra = { ...timing, epoch: "ignored" };
  assert(!startupActivationMatches(true, timing, { activationMs: extra }));
});

Deno.test("a live Findbar needs both its expected stylesheet and actual placement", () => {
  const content = { top: 60, bottom: 720 };
  const above = { top: 20, bottom: 60 };
  const below = { top: 720, bottom: 760 };
  for (const top of [true, false]) {
    const style = Number(top);
    const bar = top ? above : below;
    assert(findbarLayoutMatches(top, style, bar, content));
    assert(!findbarLayoutMatches(top, 2, bar, content));
    assert(!findbarLayoutMatches(top, 1 - style, bar, content));
    assert(!findbarLayoutMatches(top, style, top ? below : above, content));
    for (
      const wrong of [
        { top: 0, bottom: 0 },
        { top: 10, bottom: 9 },
        { top: 32, bottom: 66 },
        { top: 719, bottom: 744 },
        { top: NaN, bottom: 10 },
        { top: 720, bottom: Infinity },
      ]
    ) assert(!findbarLayoutMatches(top, style, wrong, content));
    assert(!findbarLayoutMatches(top, style, bar, { top: 70, bottom: 70 }));
  }
});

Deno.test("startup keeps both original tabs and probes distinct lazy tabs with holdouts", () => {
  assertEquals(startupPlan([]), { tabsPerWindow: 2, probes: [] });
  assertEquals(startupPlan(["--tabs-per-window=2"]), startupPlan([]));
  for (const count of [8, 31, 32, 64]) {
    const plan = startupPlan(["--tabs-per-window=" + count]);
    assertEquals(plan.tabsPerWindow, count);
    assertEquals(plan.probes.length, 3);
    assertEquals(new Set(plan.probes).size, 3);
    assert(plan.probes.every((i) => i > 2 && i < count));
    assert(plan.probes.includes(count - 1));
  }
  for (
    const args of [
      ["--tabs-per-window=1"],
      ["--tabs-per-window=7"],
      ["--tabs-per-window=65"],
      ["--tabs-per-window=08"],
      ["--tabs-per-window=1e1"],
      ["--tabs-per-window=8.5"],
      ["--tabs-per-window"],
      ["--tabs-per-window=32", "--tabs-per-window=64"],
    ]
  ) assertThrows(() => startupPlan(args), Error, "--tabs-per-window");
});

Deno.test("equal current URLs cannot hide changed window, position, history or lazy state", () => {
  const state = {
    id: "0-31",
    pending: true,
    linked: false,
    index: 2,
    entries: [{ url: "prior-0-31" }, { url: "same" }],
  };
  const matches = (row: typeof state, lazy = true) =>
    startupTabMatches(row, "0-31", "same", "prior-0-31", lazy);
  assert(matches(state));
  for (
    const changes of [
      { id: "1-31" },
      { id: "0-30" },
      { index: 1 },
      { entries: [{ url: "prior-1-31" }, { url: "same" }] },
      { entries: [{ url: "prior-0-31" }, { url: "different" }] },
      { entries: [...state.entries, { url: "unexpected" }] },
      { linked: true },
      { pending: false },
    ]
  ) assert(!matches({ ...state, ...changes }));
  const loaded = { ...state, pending: false, linked: true };
  assert(!matches(loaded));
  assert(!matches(state, false));
  assert(matches(loaded, false));
});

Deno.test("regular startup distinguishes window scopes, global menu, disabled and closed hosts", () => {
  const active = {
    observers: true,
    tracked: 3,
    windows: 3,
    resources: 3,
    childScopes: 3,
    pendingTasks: 0,
    taskFailures: 0,
    pendingStartup: 0,
    readyWaiters: 0,
    admissionTasks: 0,
    pendingDetaches: 0,
    cleanupFailures: 0,
  };
  for (const global of [false, true]) {
    const running = { ...active, resources: global ? 1 : 3 };
    const watching = { ...active, windows: 0, resources: 0, childScopes: 0 };
    const closed = { ...watching, observers: false, tracked: 0 };
    const disabled = global ? watching : closed;
    for (
      const [row, state] of [
        [running, "active"],
        [disabled, "disabled"],
        [closed, "closed"],
      ] as const
    ) {
      assert(startupScopeMatches(row, state, 3, global));
      for (const [key, value] of Object.entries(row)) {
        const stale = {
          ...row,
          [key]: typeof value === "boolean" ? !value : value + 1,
        };
        assert(
          !startupScopeMatches(stale, state, 3, global),
          state + " " + key,
        );
      }
    }
    assert(!startupScopeMatches(running, "active", 2, global));
    assert(!startupScopeMatches(running, "active", 3, !global));
    assert(!startupScopeMatches(watching, "closed", 3, global));
    assert(
      !startupScopeMatches(global ? closed : watching, "disabled", 3, global),
    );
  }
});
