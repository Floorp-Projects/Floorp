// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import enUS from "#i18n/en-US/browser-chrome.json" with {
  type: "json",
};
import jaJP from "#i18n/ja-JP/browser-chrome.json" with {
  type: "json",
};
import i18next from "i18next";
import {
  assert,
  assertEquals,
  type TestCase,
} from "../../../test/utils/test_harness.ts";
import {
  DEFAULT_DOWNLOADS_PROGRESS_STATE,
  downloadsProgressRingPercent,
  isDownloadsStaticPanel,
  normalizeDownloadsAttention,
  normalizeDownloadsPercentComplete,
  normalizeDownloadsProgressState,
  shouldShowDownloadsProgress,
} from "../utils/download-progress.ts";

function testDownloadsPanelDetectionUsesStaticUrl(): void {
  assert(
    isDownloadsStaticPanel({ type: "static", url: "floorp//downloads" }),
    "downloads static panel should be detected by URL",
  );
  assert(
    !isDownloadsStaticPanel({ type: "static", url: "floorp//history" }),
    "other static panels should not be detected",
  );
  assert(
    !isDownloadsStaticPanel({ type: "web", url: "floorp//downloads" }),
    "web panels should not be detected",
  );
}

function testPercentNormalization(): void {
  assertEquals(
    normalizeDownloadsPercentComplete(-1),
    -1,
    "-1 should stay inactive",
  );
  assertEquals(
    normalizeDownloadsPercentComplete(-20),
    -1,
    "negative values should become inactive",
  );
  assertEquals(
    normalizeDownloadsPercentComplete(0),
    0,
    "0 should remain active",
  );
  assertEquals(
    normalizeDownloadsPercentComplete(62.8),
    62,
    "fractions should floor",
  );
  assertEquals(
    normalizeDownloadsPercentComplete(120),
    100,
    "values should clamp to 100",
  );
  assertEquals(
    normalizeDownloadsPercentComplete(Number.NaN),
    -1,
    "NaN should become inactive",
  );
  assertEquals(
    normalizeDownloadsPercentComplete("62"),
    -1,
    "non-numbers should become inactive",
  );
}

function testAttentionNormalization(): void {
  assertEquals(
    normalizeDownloadsAttention(""),
    "",
    "empty attention should remain empty",
  );
  assertEquals(
    normalizeDownloadsAttention("success"),
    "success",
    "success attention should pass through",
  );
  assertEquals(
    normalizeDownloadsAttention("info"),
    "info",
    "info attention should pass through",
  );
  assertEquals(
    normalizeDownloadsAttention("warning"),
    "warning",
    "warning attention should pass through",
  );
  assertEquals(
    normalizeDownloadsAttention("severe"),
    "severe",
    "severe attention should pass through",
  );
  assertEquals(
    normalizeDownloadsAttention("unexpected"),
    "",
    "unknown attention should become empty",
  );
  assertEquals(
    normalizeDownloadsAttention(undefined),
    "",
    "missing attention should become empty",
  );
}

function testProgressVisibilityAndRingPercent(): void {
  assert(
    !shouldShowDownloadsProgress(DEFAULT_DOWNLOADS_PROGRESS_STATE),
    "inactive state should not show progress",
  );
  assertEquals(
    downloadsProgressRingPercent(DEFAULT_DOWNLOADS_PROGRESS_STATE),
    0,
    "inactive ring should use 0 percent",
  );

  const started = normalizeDownloadsProgressState({ percentComplete: 0 });
  assert(shouldShowDownloadsProgress(started), "0% state is active");
  assertEquals(
    downloadsProgressRingPercent(started),
    10,
    "ring should use Firefox's 10% minimum visual value",
  );

  const active = normalizeDownloadsProgressState({ percentComplete: 62 });
  assertEquals(
    downloadsProgressRingPercent(active),
    62,
    "active ring should use actual percent",
  );

  const complete = normalizeDownloadsProgressState({ percentComplete: 100 });
  assertEquals(
    downloadsProgressRingPercent(complete),
    100,
    "complete ring should use 100 percent",
  );
}

function testStateNormalization(): void {
  assertEquals(
    JSON.stringify(normalizeDownloadsProgressState({
      hasDownloads: true,
      percentComplete: 101,
      attention: "warning",
    })),
    JSON.stringify({
      hasDownloads: true,
      percentComplete: 100,
      attention: "warning",
    }),
    "state fields should normalize together",
  );
  assertEquals(
    JSON.stringify(normalizeDownloadsProgressState({})),
    JSON.stringify(DEFAULT_DOWNLOADS_PROGRESS_STATE),
    "empty state should become the default state",
  );
}

function testDownloadsIndicatorTranslationsExist(): void {
  const bundles = [
    enUS.panelSidebar.downloadsIndicator as unknown as Record<string, unknown>,
    jaJP.panelSidebar.downloadsIndicator as unknown as Record<string, unknown>,
  ];

  for (const bundle of bundles) {
    assert(
      typeof bundle.label === "string" && bundle.label.length > 0,
      "label should exist",
    );
    assert(
      typeof bundle.progressLabel === "string" &&
        bundle.progressLabel.includes("{{percent}}"),
      "progress label should interpolate percent",
    );
    assert(
      typeof bundle.progressAndAttentionLabel === "string" &&
        bundle.progressAndAttentionLabel.includes("{{percent}}") &&
        bundle.progressAndAttentionLabel.includes("{{attention}}"),
      "combined label should interpolate percent and attention",
    );
    const attention = bundle.attention as Record<string, unknown>;
    for (const key of ["success", "info", "warning", "severe"]) {
      assert(
        typeof attention[key] === "string" && attention[key].length > 0,
        `${key} attention label should exist`,
      );
    }
  }
}

function testProgressTranslationInterpolatesPercent(): void {
  for (const locale of ["en-US", "ja-JP"]) {
    const fixedT = i18next.getFixedT(locale);
    const label = fixedT("panelSidebar.downloadsIndicator.progressLabel", {
      percent: 62,
    });
    assert(
      label.includes("62"),
      `${locale} progress label should include the progress percent`,
    );
  }
}

function testProgressAndAttentionTranslationIncludesBothStates(): void {
  for (const locale of ["en-US", "ja-JP"]) {
    const fixedT = i18next.getFixedT(locale);
    const attention = fixedT(
      "panelSidebar.downloadsIndicator.attention.severe",
    );
    const label = fixedT(
      "panelSidebar.downloadsIndicator.progressAndAttentionLabel",
      { percent: 62, attention },
    );
    assert(
      label.includes("62"),
      `${locale} combined label should include the progress percent`,
    );
    assert(
      label.includes(attention),
      `${locale} combined label should include the attention state`,
    );
  }
}

export function runAllTests(): void {
  const tests: TestCase[] = [
    {
      name: "downloads panel detection uses static URL",
      fn: testDownloadsPanelDetectionUsesStaticUrl,
    },
    { name: "percent normalization", fn: testPercentNormalization },
    { name: "attention normalization", fn: testAttentionNormalization },
    {
      name: "progress visibility and ring percent",
      fn: testProgressVisibilityAndRingPercent,
    },
    { name: "state normalization", fn: testStateNormalization },
    {
      name: "downloads indicator translations exist",
      fn: testDownloadsIndicatorTranslationsExist,
    },
    {
      name: "progress translation interpolates percent",
      fn: testProgressTranslationInterpolatesPercent,
    },
    {
      name: "combined translation includes progress and attention",
      fn: testProgressAndAttentionTranslationIncludesBothStates,
    },
  ];

  const failures: string[] = [];
  for (const test of tests) {
    try {
      test.fn();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${test.name}: ${message}`);
    }
  }

  if (failures.length > 0) {
    throw new Error(
      `downloadProgress.test.ts failures: ${failures.join(" | ")}`,
    );
  }
}
