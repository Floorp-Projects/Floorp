// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  runTests,
} from "../../../../chrome/test/utils/test_harness.ts";
import { hostModule } from "./M3cSignedExecutionAcceptance.test.mts";
import { exerciseSignedWindowPolicy } from "./WindowPolicyTestUtils.ts";

const wheel = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/TabStripWheelGuard.sys.mjs",
) as typeof import("../TabStripWheelGuard.sys.mts");

await runTests("TabStripWheelGuardLifecycle.test.mts", [
  {
    name: "signed wheel updates and rolls back only its finite window policy",
    fn: () =>
      exerciseSignedWindowPolicy(
        wheel.TAB_STRIP_WHEEL_GUARD_DEFINITION,
        wheel.observeTabStripWheelGuard,
        "user-setting",
        "axis-only",
      ),
  },
  {
    name: "wheel capability cannot own Back and Back cannot own wheel",
    fn: () => {
      const id = wheel.TAB_STRIP_WHEEL_GUARD_DEFINITION.featureId;
      assert(
        hostModule.m0SignedCapabilitiesAllowedForTests(id, [id]),
        "wheel owns its own capability",
      );
      assert(
        !hostModule.m0SignedCapabilitiesAllowedForTests(id, [
          "back-button-visibility",
        ]),
        "wheel cannot own Back",
      );
      assert(
        !hostModule.m0SignedCapabilitiesAllowedForTests(
          "back-button-visibility",
          [id],
        ),
        "Back cannot own wheel",
      );
    },
  },
]);
