// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { createRoot, createSignal } from "solid-js";
import { CHROME_EXTRAS_DEFAULTS } from "../../designs/chrome-extras.ts";
import { followChromeExtrasCSS } from "../styles/navigation-button-visibility.ts";
import { assertEquals, runTests } from "../../../test/utils/test_harness.ts";

function testStop(at: "forward" | "back" | "settings" | "design" | "cleanup") {
  const subscriptions: string[] = [];
  const releases: string[] = [];
  const late: (() => void)[] = [];
  const [design, setDesign] = createSignal("proton");
  let renders = 0;
  const dispose = createRoot((stop) => {
    const observe =
      (name: string) => (notify: (value: "user-setting" | null) => void) => {
        subscriptions.push(name);
        late.push(() => notify(null));
        notify("user-setting");
        if (at === name) stop();
        return () => {
          releases.push(name);
          if (at === "cleanup" && name === "back") {
            throw new Error("injected Back release failure");
          }
        };
      };
    followChromeExtrasCSS(
      null,
      () => {
        if (at === "settings") stop();
        return CHROME_EXTRAS_DEFAULTS;
      },
      () => {
        const value = design();
        if (at === "design") stop();
        return value;
      },
      () => renders++,
      observe("forward"),
      observe("back"),
    );
    return stop;
  });
  try {
    if (at === "cleanup") dispose();
    const expected = at === "forward" ? "forward" : "back,forward";
    assertEquals(subscriptions.sort().join(), expected, "no late subscription");
    assertEquals(releases.sort().join(), expected, "all observers released");
    for (const notify of late) notify();
    setDesign("lepton");
    assertEquals(renders, at === "cleanup" ? 1 : 0, "no retired CSS writes");
  } finally {
    dispose();
  }
  assertEquals(releases.length, subscriptions.length, "one release per owner");
}

export async function runAllTests(): Promise<void> {
  const steps = ["forward", "back", "settings", "design", "cleanup"] as const;
  await runTests(
    "navigationButtonLifetime.test.ts",
    steps.map((step) => ({
      name: "navigation policies respect window retirement during " + step,
      fn: () => testStop(step),
    })),
  );
}
