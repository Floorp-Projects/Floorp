// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { IconProcesser } from "../iconProcesser.ts";
import type { Browser } from "../type.ts";
import { assertEquals, runTests } from "../../../test/utils/test_harness.ts";

export async function runAllTests(): Promise<void> {
  await runTests("iconProcesserLifetime.test.ts", [
    {
      name: "closing a tab during the Places lookup leaves no page icon",
      async fn() {
        // Reading the URI starts the asynchronous Places lookup. Simulate the
        // teardown states that can follow it before page actor lookup,
        // plus a getActor that throws on protocol mismatch (error pages
        // such as about:neterror), which must read as "no actor".
        for (const browsingContext of [
          null,
          { currentWindowGlobal: null },
          {
            currentWindowGlobal: {
              getActor: () => {
                throw new Error("protocol mismatch");
              },
            },
          },
        ]) {
          const browser = {
            currentURI: Services.io.newURI(
              "https://icon-lifetime.invalid/" + Services.uuid.generateUUID(),
            ),
            browsingContext,
          } as unknown as Browser;
          const icon = await new IconProcesser().getIconForBrowser(browser);
          assertEquals(icon, "", "a detached browser has no page actor");
        }
      },
    },
  ]);
}
