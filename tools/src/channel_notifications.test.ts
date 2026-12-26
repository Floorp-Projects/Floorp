// SPDX-License-Identifier: MPL-2.0

import { assertEquals } from "@std/assert";
import {
  evaluateTargeting,
  notificationFeedUrl,
  validateNotificationFeed,
} from "../../browser-features/modules/modules/remote-notifications/notification-utils.ts";
import type { RemoteNotificationContext } from "../../browser-features/modules/modules/remote-notifications/types.ts";

const notice = {
  id: "fixture-daylight",
  revision: 1,
  priority: "info" as const,
  content: { en: { message: "Daylight fixture only." } },
  targeting: {
    appVersion: { min: "12.21.5-daylight.9", max: "12.21.5-daylight.11" },
    firefoxVersion: { min: "162.0b2", max: "162.0b4" },
  },
};
const v2 = {
  schemaVersion: 2,
  channel: "daylight",
  generatedAt: "2026-12-09T00:00:00Z",
  notifications: [notice],
};
const context: RemoteNotificationContext = {
  channel: "daylight",
  now: new Date("2026-12-09T01:00:00Z"),
  appVersion: "12.21.5-daylight.10",
  firefoxVersion: "162.0b3",
  compareGeckoVersions: (left, right) => left.localeCompare(right),
  os: "Linux",
  locales: ["en"],
  designInterface: null,
  usesProtonCustomTheme: false,
  getPref: () => undefined,
};

Deno.test("experimental notification feeds are scoped to the compiled product", () => {
  assertEquals(validateNotificationFeed(v2, "daylight")?.schemaVersion, 2);
  assertEquals(validateNotificationFeed(v2, "starlight"), null);
  assertEquals(validateNotificationFeed(v2), null);
  const v1 = {
    schemaVersion: 1,
    generatedAt: v2.generatedAt,
    notifications: [],
  };
  assertEquals(validateNotificationFeed(v1)?.schemaVersion, 1);
  assertEquals(validateNotificationFeed(v1, "daylight"), null);
  assertEquals(
    new URL(notificationFeedUrl()).pathname,
    "/notifications/v1/notifications.json",
  );
  assertEquals(
    new URL(notificationFeedUrl("daylight")).pathname,
    "/notifications/v2/daylight/notifications.json",
  );
});

Deno.test("experimental notifications compare exact snapshot sequence and Gecko beta", () => {
  assertEquals(evaluateTargeting(notice, context), true);
  assertEquals(
    evaluateTargeting(notice, { ...context, appVersion: "12.21.5-daylight.8" }),
    false,
  );
  assertEquals(
    evaluateTargeting(notice, {
      ...context,
      appVersion: "12.21.5-daylight.12",
    }),
    false,
  );
  assertEquals(
    evaluateTargeting(notice, { ...context, appVersion: "0.1.0-starlight.10" }),
    false,
  );
  assertEquals(
    evaluateTargeting(notice, { ...context, firefoxVersion: "162.0b1" }),
    false,
  );
  assertEquals(
    evaluateTargeting(notice, { ...context, compareGeckoVersions: undefined }),
    false,
  );
});

Deno.test("experimental feeds reject version bounds from the wrong product", () => {
  for (
    const appVersion of [
      { min: "12.21.5" },
      { max: "0.1.0-starlight.11" },
      { min: "12.21.5-daylight.11", max: "12.21.5-daylight.9" },
    ]
  ) {
    assertEquals(
      validateNotificationFeed({
        ...v2,
        notifications: [{ ...notice, targeting: { appVersion } }],
      }, "daylight"),
      null,
    );
  }
});

Deno.test("Daylight notification ranges cross a base reset", () => {
  const min = "12.21.5-daylight.65535";
  const max = "12.22.0-daylight.1";
  const acrossBases = {
    ...notice,
    targeting: { ...notice.targeting, appVersion: { min, max } },
  };
  assertEquals(
    validateNotificationFeed(
      { ...v2, notifications: [acrossBases] },
      "daylight",
    )
      ?.schemaVersion,
    2,
  );
  for (const appVersion of [min, max]) {
    assertEquals(
      evaluateTargeting(acrossBases, { ...context, appVersion }),
      true,
    );
  }
  for (const appVersion of ["12.21.5-daylight.65534", "12.22.0-daylight.2"]) {
    assertEquals(
      evaluateTargeting(acrossBases, { ...context, appVersion }),
      false,
    );
  }
});
