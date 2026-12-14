// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { runTests } from "../../../test/utils/test_harness.ts";
import { exercise } from "./workspace-managed-move-utils.ts";

export async function runAllTests(): Promise<void> {
  await runTests("workspaceManagedMove.test.ts", [
    {
      name:
        "managed empty workspace cannot claim an existing tab across restore",
      fn: () => exercise("claim-restore"),
    },
    {
      name: "only Core can fill an ordinary tab with no existing annotation",
      fn: () => exercise("fill"),
    },
    ...(["busy", "busy-ready"] as const).map((scenario) => ({
      name: "managed refresh interrupted by " + scenario,
      fn: () => exercise(scenario),
    })),
    { name: "managed native move to B", fn: () => exercise("move") },
    {
      name: "refuse a move whose only remaining member became hidden",
      fn: () => exercise("unowned-hide"),
    },
    {
      name: "refuse a move with no safe fallback",
      fn: () => exercise("other-owner"),
    },
    {
      name: "refuse a move after session retirement",
      fn: () => exercise("retired"),
    },
    {
      name: "refuse a move after the context tab changes",
      fn: () => exercise("retargeted"),
    },
    {
      name: "managed switch waits for another owner's release",
      fn: () => exercise("switch"),
    },
    {
      name: "managed switch can still reach an unclaimed member",
      fn: () => exercise("alternate"),
    },
    {
      name: "managed switch finds brace-wrapped restored memberships",
      fn: () => exercise("braced"),
    },
    {
      name: "managed switch ignores a last-show marker on a nonmember",
      fn: () => exercise("stale-last-show"),
    },
    {
      name: "legacy switch finds brace-wrapped restored memberships",
      fn: () => exercise("braced", false),
    },
    {
      name: "managed deletion skips a protected first destination member",
      fn: () => exercise("delete-alternate"),
    },
    {
      name: "legacy refresh and round trip preserve a background owner",
      fn: () => exercise("refresh", false),
    },
    {
      name: "legacy switch waits for another owner's release",
      fn: () => exercise("switch", false),
    },
    {
      name: "legacy switch can still reach an unclaimed member",
      fn: () => exercise("alternate", false),
    },
    {
      name: "legacy switch respects the other native split pane's owner",
      fn: () => exercise("split", false),
    },
    { name: "legacy native move to B", fn: () => exercise("move", false) },
    {
      name: "legacy move refuses an externally hidden fallback",
      fn: () => exercise("other-owner", false),
    },
  ]);
}
