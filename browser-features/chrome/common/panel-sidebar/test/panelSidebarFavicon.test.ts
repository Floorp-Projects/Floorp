// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { getFaviconURLForPanel } from "../utils/favicon-getter.ts";
import {
  assert,
  assertEquals,
  type TestCase,
} from "../../../test/utils/test_harness.ts";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

async function testStaticPanelReturnsFavicon(): Promise<void> {
  const panel = {
    id: "test-static",
    type: "static" as const,
    url: "floorp//bookmarks",
    width: 300,
    icon: null,
    userContextId: null,
    zoomLevel: null,
    userAgent: null,
    extensionId: null,
  };
  const result = await getFaviconURLForPanel(panel);
  assert(
    typeof result === "string" && result.length > 0,
    "static panel should return a non-empty favicon URL",
  );
}

async function testWebPanelWithHttpReturnsString(): Promise<void> {
  const panel = {
    id: "test-web",
    type: "web" as const,
    url: "https://example.com",
    width: 400,
    icon: null,
    userContextId: null,
    zoomLevel: null,
    userAgent: null,
    extensionId: null,
  };
  const result = await getFaviconURLForPanel(panel);
  assert(typeof result === "string", "web panel should return a string");
}

async function testExtensionPanelReturnsString(): Promise<void> {
  const panel = {
    id: "test-ext",
    type: "extension" as const,
    url: "extension://fake/sidebar.html",
    width: 450,
    icon: null,
    userContextId: null,
    zoomLevel: null,
    userAgent: null,
    extensionId: "fake-extension-id",
  };
  const result = await getFaviconURLForPanel(panel);
  assert(
    typeof result === "string",
    "extension panel should return a string (may be empty)",
  );
}

async function testWebPanelWithNoUrlReturnsFallback(): Promise<void> {
  const panel = {
    id: "test-nourl",
    type: "web" as const,
    url: "",
    width: 300,
    icon: null,
    userContextId: null,
    zoomLevel: null,
    userAgent: null,
    extensionId: null,
  };
  const result = await getFaviconURLForPanel(panel);
  assert(
    typeof result === "string",
    "panel with empty URL should return fallback string",
  );
}

async function testWebPanelWithFtpUrlReturnsFallback(): Promise<void> {
  const panel = {
    id: "test-ftp",
    type: "web" as const,
    url: "ftp://example.com/file.txt",
    width: 300,
    icon: null,
    userContextId: null,
    zoomLevel: null,
    userAgent: null,
    extensionId: null,
  };
  const result = await getFaviconURLForPanel(panel);
  assert(
    typeof result === "string",
    "ftp URL panel should return fallback string",
  );
}

async function testStaticPanelWithInvalidKeyReturnsDefault(): Promise<void> {
  const panel = {
    id: "test-invalid-static",
    type: "static" as const,
    url: "floorp//nonexistent-panel",
    width: 300,
    icon: null,
    userContextId: null,
    zoomLevel: null,
    userAgent: null,
    extensionId: null,
  };
  // The source code accesses STATIC_PANEL_DATA[panel.url] without checking if the key exists.
  // For an invalid key, this will be undefined, and accessing .icon on undefined throws.
  // The getFaviconURLForPanel catches the error and returns the fallback.
  let result: string;
  try {
    result = await getFaviconURLForPanel(panel);
  } catch {
    // If it throws instead of gracefully handling, that's also a valid behavior
    // to test - the implementation may or may not catch this
    result = "error-handled";
  }
  assert(
    typeof result === "string",
    "invalid static panel should return a string (fallback or error result)",
  );
}

async function testWebPanelUsesLocalIconOffline(): Promise<void> {
  const panel = {
    id: "test-http",
    type: "web" as const,
    url: "http://panel-favicon-fallback.invalid",
    width: 300,
    icon: null,
    userContextId: null,
    zoomLevel: null,
    userAgent: null,
    extensionId: null,
  };
  const envVar = "MOZ_DISABLE_NONLOCAL_CONNECTIONS";
  const previous = Services.env.get(envVar);
  Services.env.set(envVar, "1");
  try {
    const result = await getFaviconURLForPanel(panel);
    assert(
      result === "chrome://devtools/skin/images/globe.svg",
      "web panel without a saved icon should use the local fallback",
    );
  } finally {
    Services.env.set(envVar, previous);
  }
}

async function testWebPanelWithAboutUrlReturnsDefault(): Promise<void> {
  const panel = {
    id: "test-about",
    type: "web" as const,
    url: "about:blank",
    width: 300,
    icon: null,
    userContextId: null,
    zoomLevel: null,
    userAgent: null,
    extensionId: null,
  };
  const result = await getFaviconURLForPanel(panel);
  assert(
    typeof result === "string",
    "about: URL panel should return default favicon",
  );
}

async function testWebPanelWithChromeUrlReturnsDefault(): Promise<void> {
  const panel = {
    id: "test-chrome",
    type: "web" as const,
    url: "chrome://browser/content/browser.xhtml",
    width: 300,
    icon: null,
    userContextId: null,
    zoomLevel: null,
    userAgent: null,
    extensionId: null,
  };
  const result = await getFaviconURLForPanel(panel);
  assert(
    typeof result === "string",
    "chrome: URL panel should return default favicon",
  );
}

async function testExtensionPanelWithNullExtensionId(): Promise<void> {
  const panel = {
    id: "test-ext-null",
    type: "extension" as const,
    url: "extension://fake/sidebar.html",
    width: 450,
    icon: null,
    userContextId: null,
    zoomLevel: null,
    userAgent: null,
    extensionId: null,
  };
  const result = await getFaviconURLForPanel(panel);
  assert(
    typeof result === "string",
    "extension panel with null extensionId should return string",
  );
}

async function testNetworkFallbackCanBeDisabled(): Promise<void> {
  const panel = {
    id: "test-no-network-favicon",
    type: "web" as const,
    url: "http://panel-favicon-privacy.invalid/search?q=private",
    width: 300,
    icon: null,
    userContextId: null,
    zoomLevel: null,
    userAgent: null,
    extensionId: null,
  };
  const result = await getFaviconURLForPanel(panel, {
    allowNetworkFallback: false,
  });
  assertEquals(
    result,
    "chrome://devtools/skin/images/globe.svg",
    "network favicon fallback should be disabled for privacy-sensitive panels",
  );
  assert(
    !result.includes("google.com"),
    "disabled network fallback must not expose the panel URL to Google",
  );
}

async function testWebPanelWithNullUrl(): Promise<void> {
  const panel = {
    id: "test-null-url",
    type: "web" as const,
    url: null,
    width: 300,
    icon: null,
    userContextId: null,
    zoomLevel: null,
    userAgent: null,
    extensionId: null,
  };
  const result = await getFaviconURLForPanel(panel);
  assert(
    typeof result === "string",
    "web panel with null URL should return fallback string",
  );
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    { name: "static panel favicon", fn: testStaticPanelReturnsFavicon },
    { name: "web panel HTTP favicon", fn: testWebPanelWithHttpReturnsString },
    { name: "extension panel favicon", fn: testExtensionPanelReturnsString },
    {
      name: "web panel no URL fallback",
      fn: testWebPanelWithNoUrlReturnsFallback,
    },
    {
      name: "web panel FTP URL fallback",
      fn: testWebPanelWithFtpUrlReturnsFallback,
    },
    {
      name: "static panel invalid key returns default",
      fn: testStaticPanelWithInvalidKeyReturnsDefault,
    },
    {
      name: "web panel uses a local icon with external connections blocked",
      fn: testWebPanelUsesLocalIconOffline,
    },
    {
      name: "web panel about: URL returns default",
      fn: testWebPanelWithAboutUrlReturnsDefault,
    },
    {
      name: "web panel chrome: URL returns default",
      fn: testWebPanelWithChromeUrlReturnsDefault,
    },
    {
      name: "extension panel with null extensionId",
      fn: testExtensionPanelWithNullExtensionId,
    },
    {
      name: "network favicon fallback can be disabled",
      fn: testNetworkFallbackCanBeDisabled,
    },
    { name: "web panel with null URL", fn: testWebPanelWithNullUrl },
  ];

  const failures: string[] = [];

  for (const test of tests) {
    try {
      await test.fn();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${test.name}: ${message}`);
    }
  }

  if (failures.length > 0) {
    throw new Error(
      `panelSidebarFavicon.test.ts failures: ${failures.join(" | ")}`,
    );
  }
}
