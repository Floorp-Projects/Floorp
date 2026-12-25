// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser
import { assertEquals, runTests } from "../../../test/utils/test_harness.ts";
import { approvedPanelLoad, panelLoadIdentity } from "../utils/panel-load.ts";
import type { Panel } from "../utils/type.ts";

export async function runAllTests(): Promise<void> {
  const panel: Panel = {
    id: "approval",
    type: "web",
    url: "https://web.whatsapp.com/",
    width: 300,
    userContextId: 0,
    icon: null,
    zoomLevel: null,
    userAgent: null,
    extensionId: null,
    loadAtStartupForBadges: true,
  };
  const identity = panelLoadIdentity(panel);
  await runTests("panelSidebarLoad.test.ts", [{
    name:
      "deferred startup loads require the approved identity and current consent",
    fn: () => {
      assertEquals(
        approvedPanelLoad([panel], panel.id, identity, true, true),
        panel,
        "unchanged approval loads",
      );
      for (
        const changed of [
          { ...panel, url: "https://chat.google.com/" },
          { ...panel, userContextId: 1 },
          { ...panel, type: "static" as const },
          { ...panel, loadAtStartupForBadges: false },
        ]
      ) {
        assertEquals(
          approvedPanelLoad([changed], panel.id, identity, true, true),
          undefined,
          "queued host cannot load changed configuration",
        );
      }
      assertEquals(
        approvedPanelLoad([], panel.id, identity, true, true),
        undefined,
        "deletion cancels queued host",
      );
      assertEquals(
        approvedPanelLoad([panel], panel.id, identity, true, false),
        undefined,
        "disabled/private startup is denied",
      );
      assertEquals(
        approvedPanelLoad([panel], panel.id, null, true, true),
        undefined,
        "missing snapshot is denied",
      );
      const manual = { ...panel, loadAtStartupForBadges: false };
      assertEquals(
        approvedPanelLoad([manual], panel.id, identity, false, false),
        manual,
        "explicit manual opening does not require startup consent",
      );
    },
  }]);
}
