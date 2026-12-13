// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  startupPlan,
  startupTabMatches,
} from "./feature_host_startup_acceptance.ts";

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
