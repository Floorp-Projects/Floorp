// SPDX-License-Identifier: MPL-2.0

import { hasBadgeStartupConsent } from "./panel-load.ts";
import type { Panel } from "./type.ts";

const SAVED_UNREAD_PREFIX = "floorp.panelSidebar.savedUnread.";

/** Name the local saved-count preference for a panel. */
function prefName(id: string): string | undefined {
  if (!id.isWellFormed()) return undefined;
  return `${SAVED_UNREAD_PREFIX}${encodeURIComponent(id)}`;
}

/** Remove the panel’s saved count from the profile. */
export function removeSavedUnreadBadge(id: string): void {
  const name = prefName(id);
  if (name) Services.prefs.clearUserPref(name);
}

/** Identify the URL and container associated with a saved count. */
function badgeIdentityPrefix(panel: Panel): string {
  return `${JSON.stringify([panel.url, panel.userContextId ?? 0])}:`;
}

/** Remove saved counts whose panel or matching URL and container no longer exist. */
export function pruneSavedUnreadBadges(
  panels: readonly Panel[],
  prefs: Pick<
    typeof Services.prefs,
    "getChildList" | "getStringPref" | "clearUserPref"
  >,
): void {
  for (const name of prefs.getChildList(SAVED_UNREAD_PREFIX)) {
    const saved = prefs.getStringPref(name, "");
    const matches = panels.some((panel) =>
      panel.type === "web" && hasBadgeStartupConsent(panel) &&
      prefName(panel.id) === name &&
      saved.startsWith(badgeIdentityPrefix(panel))
    );
    if (!matches) prefs.clearUserPref(name);
  }
}

/** Access the saved count for an opted-in Google Messages panel. */
export function savedUnreadBadgeForPanel(panel: Panel) {
  if (URL.parse(panel.url ?? "")?.origin !== "https://messages.google.com") {
    return;
  }
  const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
    "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  );
  if (PrivateBrowsingUtils.isWindowPrivate(window)) return;
  if (!hasBadgeStartupConsent(panel)) {
    removeSavedUnreadBadge(panel.id);
    return;
  }

  const name = prefName(panel.id);
  if (!name) return;
  const prefix = badgeIdentityPrefix(panel);
  const stored = Services.prefs.getStringPref(name, "");
  const count = stored.startsWith(prefix) ? stored.slice(prefix.length) : "";
  return {
    count: /^(?:[1-9][0-9]?|99\+)$/.test(count) ? count : "",
    write(count: string): void {
      // Read profile-wide storage, not a window-local cached count. Another
      // window may have cleared or updated it since this button last polled.
      const current = Services.prefs.getStringPref(name, "");
      if (count) {
        if (current !== prefix + count) {
          Services.prefs.setStringPref(name, prefix + count);
        }
      } else if (current) removeSavedUnreadBadge(panel.id);
    },
  };
}
