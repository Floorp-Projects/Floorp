// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { runTests } from "../../../test/utils/test_harness.ts";
import { exercise } from "./workspace-managed-move-utils.ts";

export async function runAllTests(): Promise<void> {
  await runTests("workspaceInterruptedSwitch.test.ts", [
    {
      name: "a moved tab stays unassigned when selection was interrupted",
      fn: () => exercise("claim-reorder"),
    },
    {
      name:
        "managed deletion stops when the user moves the source during selection",
      fn: () => exercise("delete-reorder"),
    },
    ...[true, false].flatMap((managed) =>
      (["delete-reveal", "delete-create", "delete-empty"] as const).map(
        (scenario) => ({
          name: (managed ? "managed" : "legacy") + " destination " + scenario,
          fn: () => exercise(scenario, managed),
        }),
      )
    ),
    ...[true, false].flatMap((managed) =>
      (["show-owner", "show-unassigned", "redirect-member"] as const).map((
        scenario,
      ) => ({
        name: (managed ? "managed" : "legacy") + " interrupted switch " +
          scenario,
        fn: () => exercise(scenario, managed),
      }))
    ),
    ...[true, false].flatMap((managed) =>
      (["claim", "claim-member", "claim-redirect", "claim-owner"] as const).map(
        (scenario) => ({
          name: (managed ? "managed" : "legacy") + " empty workspace " +
            scenario,
          fn: () => exercise(scenario, managed),
        }),
      )
    ),
  ]);
}
