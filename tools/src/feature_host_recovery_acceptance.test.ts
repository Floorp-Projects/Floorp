// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  recoveryPlan,
  recoveryScript,
} from "./feature_host_recovery_acceptance.ts";

Deno.test("the pending opening and a rejected journal use independent opt-out runs", () => {
  assert(new Function("return async function(){" + recoveryScript + "}")());
  for (const name of ["skip-pending", "skip-failed"]) {
    const run = recoveryPlan(["--" + name]);
    assertEquals(run.boots, [name, "skipped"]);
    assert(run.skipTrial && !run.failPolicy && !run.missingHost);
    assert(!run.findbarLifecycle && !run.identityTrial);
  }
  for (
    const flags of [
      ["--skip-pending", "--skip-failed"],
      ["--skip-pending", "--missing-host"],
      ["--unknown"],
      ["--skip-pending", "--skip-pending"],
    ]
  ) assertThrows(() => recoveryPlan(flags));
});

Deno.test("recovery runs still require every previous boot in order", () => {
  const baseline = [
    "active",
    "blocked",
    "corrupt",
    "hidden",
    "all-failed",
    "blocked-after-failure",
  ];
  for (const flags of [[], ["--unavailable-policy"]]) {
    const run = recoveryPlan(flags);
    assertEquals(run.boots, baseline);
    assertEquals(run.failPolicy, flags.length > 0);
    assert(!run.skipTrial);
  }
  for (const flag of ["--missing-host", "--missing-host-identity"]) {
    const run = recoveryPlan([flag]);
    assertEquals(run.boots, [
      "seed-without-host",
      "all-failed",
      "blocked-after-failure",
    ]);
    assert(run.missingHost && !run.skipTrial);
    assertEquals(run.identityTrial, flag.endsWith("-identity"));
  }
  const lifecycle = recoveryPlan(["--findbar-lifecycle"]);
  assert(lifecycle.findbarLifecycle && !lifecycle.skipTrial);
  assertEquals(lifecycle.boots, ["active", "disabled", "resumed"]);
});
