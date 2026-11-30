// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../../../chrome/test/utils/test_harness.ts";
import {
  compareVersions,
  evaluateTargeting,
  isAllowedActionUrl,
  parseHistory,
  recordImpression,
  resolveContent,
  shouldShowWithHistory,
  validateNotificationFeed,
} from "../notification-utils.ts";
import type {
  RemoteNotification,
  RemoteNotificationContext,
} from "../types.ts";

function feedFixture(): unknown {
  return {
    schemaVersion: 1,
    generatedAt: "2026-11-29T00:00:00.000Z",
    notifications: [
      {
        id: "nova-lepton-family-deprecation-2026-12",
        revision: 1,
        priority: "warning",
        startAt: "2026-12-01T00:00:00.000Z",
        endAt: "2026-12-15T00:00:00.000Z",
        targeting: { protonCustomThemes: true },
        frequency: { once: true, maxImpressions: 1 },
        fallbackLocale: "en-US",
        content: {
          "en-US": {
            message:
              "Your current Floorp design is deprecated and may stop rendering correctly.",
            buttons: [
              {
                id: "open-design-settings",
                label: "Open settings",
                action: { type: "openUrl", url: "about:hub#/features/design" },
              },
            ],
          },
          "ja-JP": {
            message:
              "現在のブラウザーデザインは非推奨になりました。今後のバージョンで正常に表示されなくなる可能性があります。",
            buttons: [
              {
                id: "open-design-settings",
                label: "設定を開く",
                action: { type: "openUrl", url: "about:hub#/features/design" },
              },
            ],
          },
        },
      },
    ],
  };
}

function notificationFixture(): RemoteNotification {
  const feed = validateNotificationFeed(feedFixture());
  if (!feed) throw new Error("fixture must validate");
  return feed.notifications[0];
}

function contextFixture(
  overrides: Partial<RemoteNotificationContext> = {},
): RemoteNotificationContext {
  return {
    now: new Date("2026-12-01T00:00:00.000Z"),
    appVersion: "12.21.4",
    firefoxVersion: "154.0",
    os: "Darwin",
    locales: ["en-US"],
    designInterface: "lepton",
    usesProtonCustomTheme: true,
    getPref: () => undefined,
    ...overrides,
  };
}

function testFixtureValidates(): void {
  const feed = validateNotificationFeed(feedFixture());
  if (!feed) throw new Error("valid feed should parse");
  assertEquals(feed.notifications.length, 1, "one notification");
  assertEquals(feed.notifications[0].priority, "warning", "warning priority");
}

function testInvalidActionRejected(): void {
  const fixture = feedFixture() as {
    notifications: Array<
      {
        content: Record<
          string,
          { buttons: Array<{ action: { url: string } }> }
        >;
      }
    >;
  };
  fixture.notifications[0].content["en-US"].buttons[0].action.url =
    "javascript:alert(1)";
  assertEquals(
    validateNotificationFeed(fixture),
    null,
    "javascript actions must be rejected",
  );
  fixture.notifications[0].content["en-US"].buttons[0].action.url =
    "https://evil.example.com/phish";
  assertEquals(
    validateNotificationFeed(fixture),
    null,
    "non-floorp.app https actions must be rejected",
  );
  fixture.notifications[0].content["en-US"].buttons[0].action.url =
    "https://blog.floorp.app/posts/nova";
  assert(
    validateNotificationFeed(fixture) !== null,
    "floorp.app subdomain actions must be accepted",
  );
}

function testActionUrlPolicy(): void {
  assert(isAllowedActionUrl("about:hub#/features/design"), "about:hub hash");
  assert(isAllowedActionUrl("about:preferences"), "about:preferences");
  assert(isAllowedActionUrl("https://floorp.app/"), "floorp.app apex");
  assert(
    isAllowedActionUrl("https://blog.floorp.app/x"),
    "floorp.app subdomain",
  );
  assert(!isAllowedActionUrl("https://evil.com"), "external host rejected");
  assert(
    !isAllowedActionUrl("https://floorp.app.evil.com/"),
    "lookalike host rejected",
  );
  assert(
    !isAllowedActionUrl("https://evil-floorp.app/"),
    "hyphenated lookalike rejected",
  );
  assert(!isAllowedActionUrl("http://floorp.app/"), "plain http rejected");
  assert(!isAllowedActionUrl("javascript:alert(1)"), "javascript rejected");
  assert(!isAllowedActionUrl("about:config"), "other about pages rejected");
}

function testTargetsDeprecatedDesign(): void {
  const notification = notificationFixture();
  assert(
    evaluateTargeting(notification, contextFixture()),
    "detected Proton custom theme should match",
  );
  assert(
    evaluateTargeting(
      notification,
      contextFixture({ designInterface: "proton" }),
    ),
    "design interface is irrelevant when a userChrome theme is detected",
  );
  assert(
    !evaluateTargeting(
      notification,
      contextFixture({ usesProtonCustomTheme: false }),
    ),
    "no detected Proton custom theme should not match",
  );
}

function testActiveWindow(): void {
  const notification = notificationFixture();
  assert(
    !evaluateTargeting(
      notification,
      contextFixture({ now: new Date("2026-11-30T23:59:59.000Z") }),
    ),
    "before startAt",
  );
  assert(
    evaluateTargeting(
      notification,
      contextFixture({ now: new Date("2026-12-01T00:00:00.000Z") }),
    ),
    "at startAt",
  );
  assert(
    !evaluateTargeting(
      notification,
      contextFixture({ now: new Date("2026-12-15T00:00:00.000Z") }),
    ),
    "at endAt is expired",
  );
}

function testLocaleFallback(): void {
  const notification = notificationFixture();
  assertEquals(
    resolveContent(notification, ["ja-JP"])?.buttons?.[0].label,
    "設定を開く",
    "exact Japanese locale",
  );
  assertEquals(
    resolveContent(notification, ["ja"])?.buttons?.[0].label,
    "設定を開く",
    "language-only Japanese locale",
  );
  assertEquals(
    resolveContent(notification, ["ja", "en-US"])?.buttons?.[0].label,
    "設定を開く",
    "language match wins over lower-priority exact fallback",
  );
  assertEquals(
    resolveContent(notification, ["fr-FR"])?.buttons?.[0].label,
    "Open settings",
    "fallback locale",
  );
}

function testOneTimeHistoryAndRevision(): void {
  const notification = notificationFixture();
  const first = recordImpression(
    {},
    notification,
    new Date("2026-12-01T01:00:00.000Z"),
  );
  assert(
    !shouldShowWithHistory(
      notification,
      first,
      new Date("2026-12-01T02:00:00.000Z"),
    ),
    "one impression consumed",
  );
  const revised = { ...notification, revision: 2 };
  assert(
    shouldShowWithHistory(revised, first, new Date("2026-12-01T02:00:00.000Z")),
    "new revision may be shown",
  );
}

function testDismissalAndActionSuppressAcrossSessions(): void {
  const notification = {
    ...notificationFixture(),
    frequency: { once: false, maxImpressions: 5, cooldownHours: 0 },
  };
  const base = {
    revision: 1,
    impressions: 1,
    firstShownAt: "2026-12-01T01:00:00.000Z",
    lastShownAt: "2026-12-01T01:00:00.000Z",
  };
  const dismissed = {
    [notification.id]: { ...base, dismissedAt: "2026-12-01T01:05:00.000Z" },
  };
  assert(
    !shouldShowWithHistory(
      notification,
      dismissed,
      new Date("2026-12-02T01:00:00.000Z"),
    ),
    "dismissed notification must not reappear with spare impressions",
  );
  const actioned = {
    [notification.id]: { ...base, actionedAt: "2026-12-01T01:05:00.000Z" },
  };
  assert(
    !shouldShowWithHistory(
      notification,
      actioned,
      new Date("2026-12-02T01:00:00.000Z"),
    ),
    "actioned notification must not reappear with spare impressions",
  );
  const revised = { ...notification, revision: 2 };
  assert(
    shouldShowWithHistory(revised, dismissed, new Date("2026-12-02T01:00:00Z")),
    "new revision resets dismissal",
  );
  const undismissed = { [notification.id]: base };
  assert(
    shouldShowWithHistory(
      notification,
      undismissed,
      new Date("2026-12-02T01:00:00.000Z"),
    ),
    "undismissed notification with spare impressions may reappear",
  );
}

function testHistoryParserIgnoresMalformedEntries(): void {
  const parsed = parseHistory(
    '{"good":{"revision":1,"impressions":1,"firstShownAt":"a","lastShownAt":"b"},"bad":{"revision":"x"}}',
  );
  assert(parsed.good, "good entry kept");
  assert(!parsed.bad, "bad entry dropped");
}

function testVersionComparison(): void {
  assert(compareVersions("12.21.4", "12.21.3") > 0, "patch comparison");
  assert(compareVersions("12.21.4", "12.21.4") === 0, "equal versions");
  assert(compareVersions("154.0", "12.21.4") > 0, "major comparison");
}

function testProtonCustomThemesFalseExcludesThemeUsers(): void {
  const notification = notificationFixture();
  const negative = {
    ...notification,
    targeting: { protonCustomThemes: false },
  };
  assert(
    !evaluateTargeting(negative, contextFixture()),
    "protonCustomThemes:false must exclude detected theme users",
  );
  assert(
    evaluateTargeting(
      negative,
      contextFixture({ usesProtonCustomTheme: false }),
    ),
    "protonCustomThemes:false must match users without themes",
  );
}

function testZeroMaxImpressionsBlocksFirstDisplay(): void {
  const notification = {
    ...notificationFixture(),
    frequency: { maxImpressions: 0 },
  };
  assert(
    !shouldShowWithHistory(notification, {}, new Date("2026-12-01T00:00:00Z")),
    "maxImpressions:0 must block even the first display",
  );
}

function testImpossibleWindowRejected(): void {
  const fixture = feedFixture() as {
    notifications: Array<{ startAt?: string; endAt?: string }>;
  };
  fixture.notifications[0].startAt = "2026-12-10T00:00:00.000Z";
  fixture.notifications[0].endAt = "2026-12-01T00:00:00.000Z";
  assertEquals(
    validateNotificationFeed(fixture),
    null,
    "endAt before startAt must be rejected",
  );
  fixture.notifications[0].endAt = "2026-12-10T00:00:00.000Z";
  assertEquals(
    validateNotificationFeed(fixture),
    null,
    "endAt equal to startAt must be rejected",
  );
}

function testStrictValidationRules(): void {
  type Mut = {
    notifications: Array<Record<string, unknown>>;
  };
  const infFixture = feedFixture() as Mut;
  infFixture.notifications[0].frequency = { maxImpressions: 1e400 };
  assertEquals(
    validateNotificationFeed(infFixture),
    null,
    "non-finite maxImpressions must be rejected",
  );
  const offsetless = feedFixture() as Mut;
  (offsetless.notifications[0] as { endAt?: string }).endAt =
    "2026-12-15T00:00:00";
  assertEquals(
    validateNotificationFeed(offsetless),
    null,
    "timestamp without timezone offset must be rejected",
  );
  const zoned = feedFixture() as Mut;
  (zoned.notifications[0] as { endAt?: string }).endAt =
    "2026-12-15T00:00:00+09:00";
  assert(
    validateNotificationFeed(zoned) !== null,
    "timestamp with numeric offset accepted",
  );
  const badPref = feedFixture() as Mut;
  badPref.notifications[0].targeting = {
    prefs: [{ name: "x", type: "bool", op: "eq", value: "true" }],
  };
  assertEquals(
    validateNotificationFeed(badPref),
    null,
    "bool pref condition with string value must be rejected",
  );
  const badOp = feedFixture() as Mut;
  badOp.notifications[0].targeting = {
    prefs: [{ name: "x", type: "string", op: "gt", value: "abc" }],
  };
  assertEquals(
    validateNotificationFeed(badOp),
    null,
    "gt on string pref must be rejected",
  );
  const goodPref = feedFixture() as Mut;
  goodPref.notifications[0].targeting = {
    prefs: [{ name: "x", type: "int", op: "in", value: [1, 2] }],
  };
  assert(
    validateNotificationFeed(goodPref) !== null,
    "int pref condition with in array accepted",
  );
}

function testNonStringEnumsRejected(): void {
  const fixture = feedFixture() as {
    notifications: Array<{ priority: unknown }>;
  };
  fixture.notifications[0].priority = ["warning"];
  assertEquals(
    validateNotificationFeed(fixture),
    null,
    "array priority must be rejected despite String coercion",
  );
}

function testInvalidFrequencyFieldsRejected(): void {
  const fixture = feedFixture() as {
    notifications: Array<{ frequency: Record<string, unknown> }>;
  };
  fixture.notifications[0].frequency = { once: false, cooldownHours: "24" };
  assertEquals(
    validateNotificationFeed(fixture),
    null,
    "string cooldownHours must be rejected, not silently dropped",
  );
  fixture.notifications[0].frequency = { maxImpressions: -1 };
  assertEquals(
    validateNotificationFeed(fixture),
    null,
    "negative maxImpressions must be rejected",
  );
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    { name: "fixture feed validates", fn: testFixtureValidates },
    { name: "invalid action URL is rejected", fn: testInvalidActionRejected },
    { name: "deprecated design targeting", fn: testTargetsDeprecatedDesign },
    { name: "start and expiry window", fn: testActiveWindow },
    { name: "locale fallback", fn: testLocaleFallback },
    {
      name: "one-time history and revision reset",
      fn: testOneTimeHistoryAndRevision,
    },
    {
      name: "dismissal and action suppress across sessions",
      fn: testDismissalAndActionSuppressAcrossSessions,
    },
    {
      name: "history parser ignores malformed entries",
      fn: testHistoryParserIgnoresMalformedEntries,
    },
    { name: "version comparison", fn: testVersionComparison },
    { name: "action URL policy", fn: testActionUrlPolicy },
    {
      name: "protonCustomThemes:false excludes theme users",
      fn: testProtonCustomThemesFalseExcludesThemeUsers,
    },
    {
      name: "maxImpressions:0 blocks first display",
      fn: testZeroMaxImpressionsBlocksFirstDisplay,
    },
    {
      name: "impossible active window rejected",
      fn: testImpossibleWindowRejected,
    },
    {
      name: "strict validation rules",
      fn: testStrictValidationRules,
    },
    { name: "non-string enums rejected", fn: testNonStringEnumsRejected },
    {
      name: "invalid frequency fields rejected",
      fn: testInvalidFrequencyFieldsRejected,
    },
  ];
  await runTests("remote-notifications/notification-utils.test.ts", tests);
}
