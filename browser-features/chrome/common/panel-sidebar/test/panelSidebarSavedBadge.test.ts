// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser
import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";
import {
  pruneSavedUnreadBadges,
  removeSavedUnreadBadge,
  savedUnreadBadgeForPanel,
} from "../utils/saved-unread-badge.ts";

export async function runAllTests(): Promise<void> {
  await runTests("panelSidebarSavedBadge.test.ts", [{
    name: "a live writer repairs a saved count cleared by another window",
    fn: () => {
      const id = "shared-count-regression";
      const name = `floorp.panelSidebar.savedUnread.${id}`;
      const owned = Services.prefs.prefHasUserValue(name);
      const previous = Services.prefs.getStringPref(name, "");
      try {
        const panel = {
          id,
          type: "web",
          url: "https://messages.google.com/web/",
          width: 300,
          userContextId: 0,
          badgeStartupIdentity: JSON.stringify([
            "web",
            "https://messages.google.com/web/",
            0,
          ]),
          loadAtStartupForBadges: true,
          icon: null,
          zoomLevel: null,
          userAgent: null,
          extensionId: null,
        } as const;
        for (const badgeStartupIdentity of [undefined, "wrong"]) {
          const invalid = { ...panel, badgeStartupIdentity };
          Services.prefs.setStringPref(name, "stale");
          assertEquals(
            savedUnreadBadgeForPanel(invalid),
            undefined,
            "no writer without matching consent",
          );
          assert(
            !Services.prefs.prefHasUserValue(name),
            "invalid snapshot removed",
          );
          const value = JSON.stringify([panel.url, 0]) + ":3";
          Services.prefs.setStringPref(name, value);
          pruneSavedUnreadBadges([invalid], {
            getChildList: () => [name],
            getStringPref: () => value,
            clearUserPref: (key) => Services.prefs.clearUserPref(key),
          });
          assert(
            !Services.prefs.prefHasUserValue(name),
            "pruning rejects copied approval",
          );
        }
        const writer = savedUnreadBadgeForPanel(panel);
        assert(writer, "normal-window saved badge writer exists");
        writer.write("3");
        const expected = Services.prefs.getStringPref(name);
        removeSavedUnreadBadge(id);
        assertEquals(
          Services.prefs.prefHasUserValue(name),
          false,
          "other window clears storage",
        );
        writer.write("3");
        assertEquals(
          Services.prefs.getStringPref(name),
          expected,
          "same live value restores shared storage",
        );
      } finally {
        if (owned) Services.prefs.setStringPref(name, previous);
        else Services.prefs.clearUserPref(name);
      }
    },
  }]);
}
