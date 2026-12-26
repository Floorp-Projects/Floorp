// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser
import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";
import {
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
        const writer = savedUnreadBadgeForPanel({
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
        });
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
