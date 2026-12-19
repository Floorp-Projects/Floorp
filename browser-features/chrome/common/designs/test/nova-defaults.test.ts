// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { assert, runTests } from "../../../test/utils/test_harness.ts";

export async function runAllTests(): Promise<void> {
  const defaults = Services.prefs.getDefaultBranch("");
  await runTests("nova-defaults", [
    {
      name: "Nova browser chrome is enabled by default",
      fn: () =>
        assert(
          defaults.getBoolPref("browser.nova.enabled", false),
          "Browser chrome should use Nova on a fresh profile",
        ),
    },
    {
      name: "Nova Firefox Home is enabled by default",
      fn: () =>
        assert(
          defaults.getBoolPref(
            "browser.newtabpage.activity-stream.nova.enabled",
            false,
          ),
          "Firefox Home should use Nova on a fresh profile",
        ),
    },
  ]);
}
