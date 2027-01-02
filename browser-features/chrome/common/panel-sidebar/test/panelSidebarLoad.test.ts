// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser
import { assertEquals, runTests } from "../../../test/utils/test_harness.ts";
import {
  applyPanelStartupChoice,
  approvedPanelLoad,
  panelLoadIdentity,
  updatePanelLoadIntent,
} from "../utils/panel-load.ts";
import { observePanelData } from "../utils/panel-zoom-observer.ts";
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
    badgeStartupIdentity: JSON.stringify([
      "web",
      "https://web.whatsapp.com/",
      0,
    ]),
    loadAtStartupForBadges: true,
  };
  const identity = panelLoadIdentity(panel);
  for (
    const changed of [{ ...panel, url: "https://chat.google.com/" }, {
      ...panel,
      userContextId: 2,
    }, { ...panel, badgeStartupIdentity: undefined }]
  ) {
    assertEquals(
      approvedPanelLoad(
        [changed],
        changed.id,
        panelLoadIdentity(changed),
        true,
        true,
      ),
      undefined,
      "old editors cannot transfer consent",
    );
    const approved = applyPanelStartupChoice([changed], changed, true);
    assertEquals(
      approvedPanelLoad(
        approved,
        changed.id,
        panelLoadIdentity(changed),
        true,
        true,
      ),
      approved[0],
      "explicit reapproval restores startup",
    );
  }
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
  }, {
    name: "stale menus cannot grant consent to replacement identities",
    fn: () => {
      const changed = {
        ...panel,
        url: "https://chat.google.com/",
        loadAtStartupForBadges: false,
      };
      assertEquals(
        applyPanelStartupChoice([changed], panel, true)[0],
        changed,
        "edited destination is not authorized by stale menu",
      );
      const container = {
        ...panel,
        userContextId: 1,
        loadAtStartupForBadges: false,
      };
      assertEquals(
        applyPanelStartupChoice([container], panel, true)[0],
        container,
        "edited container is not authorized by stale menu",
      );
      const current = { ...panel, loadAtStartupForBadges: false };
      assertEquals(
        applyPanelStartupChoice([current], panel, false)[0]
          .loadAtStartupForBadges,
        false,
        "explicit disable does not toggle a newer value back on",
      );
      assertEquals(
        applyPanelStartupChoice([current], current, true)[0]
          .loadAtStartupForBadges,
        true,
        "fresh menu can explicitly authorize unchanged identity",
      );
    },
  }, {
    name: "a preview removes old explicit-open authority until clicked again",
    fn: () => {
      const load = { startupOnly: false, explicitlyOpened: true };
      updatePanelLoadIntent(load, true);
      assertEquals(
        load.startupOnly,
        false,
        "preview does not change startup-only state",
      );
      assertEquals(
        load.explicitlyOpened,
        false,
        "preview revokes prior open authority",
      );
      updatePanelLoadIntent(load, false);
      assertEquals(
        load.startupOnly,
        false,
        "click does not mark a startup load",
      );
      assertEquals(
        load.explicitlyOpened,
        true,
        "click restores explicit-open authority",
      );
    },
  }, {
    name: "panel data preference observer is removed once on teardown",
    fn: () => {
      let registered: nsIObserver | null = null;
      let added = 0;
      let removed = 0;
      let called = 0;
      const prefs = {
        addObserver: (name: string, observer: nsIObserver) => {
          assertEquals(name, "floorp.panelSidebar.data", "observe pref name");
          registered = observer;
          added++;
        },
        removeObserver: (name: string, observer: nsIObserver) => {
          assertEquals(name, "floorp.panelSidebar.data", "remove pref name");
          assertEquals(observer, registered, "remove the registered observer");
          removed++;
        },
      };
      const cleanup = observePanelData(
        prefs,
        "floorp.panelSidebar.data",
        () => called++,
      );
      assertEquals(added, 1, "observer is registered once");
      const observer = registered as nsIObserver | null;
      if (!observer || typeof observer === "function") {
        throw new Error("Expected an observer object");
      }
      observer.observe(
        Services.prefs,
        "nsPref:changed",
        "floorp.panelSidebar.data",
      );
      assertEquals(called, 1, "observer receives preference changes");
      cleanup();
      cleanup();
      assertEquals(removed, 1, "observer is removed only once");
    },
  }]);
}
