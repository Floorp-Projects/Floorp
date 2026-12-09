import { assertEquals, assertRejects } from "@std/assert";
import {
  GitHubReleaseRateLimitError,
  latestDailyDebugRelease,
  selectDailyDebugRelease,
} from "./daily_debug_release.ts";

const bundleNames = [
  "windows-x86_64-artifacts.zip",
  "linux-x86_64-artifacts.zip",
  "linux-aarch64-artifacts.zip",
  "mac-universal-artifacts.zip",
  "firefox-pr-tests-linux-x86_64.tar",
];

function release(tag: string) {
  return {
    tag_name: tag,
    draft: false,
    prerelease: true,
    assets: bundleNames.map((name) => ({
      name,
      state: "uploaded",
      size: 3,
      digest: "sha256:" + "a".repeat(64),
    })),
  };
}

Deno.test("latest daily Debug skips unrelated, draft and incomplete releases", () => {
  const selected = selectDailyDebugRelease([
    release("daily-debug-9"),
    release("daily-29"),
    { ...release("daily-debug-16"), draft: true },
    { ...release("daily-debug-15"), prerelease: false },
    { ...release("daily-debug-14"), assets: [] },
    release("daily-debug-10"),
    release("daily-debug-10-2"),
  ]);
  assertEquals(selected?.tag, "daily-debug-10-2");
  assertEquals(
    selected?.assets["linux-x86_64-artifacts.zip"].downloadUrl,
    "https://github.com/Floorp-Projects/Floorp-Runtime/releases/download/daily-debug-10-2/linux-x86_64-artifacts.zip",
  );
});

Deno.test("Daily Debug lookup stops when GitHub quota cannot reset soon", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = () => {
    calls++;
    return Promise.resolve(
      new Response(null, {
        status: 403,
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
        },
      }),
    );
  };
  try {
    await assertRejects(
      () => latestDailyDebugRelease(),
      Error,
      "GitHub releases rate limit",
    );
    assertEquals(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("Daily Debug lookup authenticates release metadata without following redirects", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    assertEquals(
      String(input),
      "https://api.github.com/repos/Floorp-Projects/Floorp-Runtime/releases?per_page=100&page=1",
    );
    assertEquals(
      new Headers(init?.headers).get("authorization"),
      "Bearer test-token",
    );
    assertEquals(init?.redirect, "manual");
    return Promise.resolve(Response.json([release("daily-debug-1222-1")]));
  };
  try {
    assertEquals(
      (await latestDailyDebugRelease("test-token")).tag,
      "daily-debug-1222-1",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("Daily Debug lookup distinguishes secondary throttling from a forbidden request", async () => {
  const originalFetch = globalThis.fetch;
  const forbidden = (message: string) =>
    Response.json({ message }, {
      status: 403,
      headers: { "x-ratelimit-remaining": "42" },
    });
  try {
    globalThis.fetch = () =>
      Promise.resolve(forbidden("You have exceeded a secondary rate limit."));
    await assertRejects(
      () => latestDailyDebugRelease(),
      GitHubReleaseRateLimitError,
      "Retry in 60 seconds",
    );

    globalThis.fetch = () =>
      Promise.resolve(forbidden("Resource not accessible by integration"));
    const error = await assertRejects(
      () => latestDailyDebugRelease(),
      Error,
      "GitHub releases returned HTTP 403",
    );
    assertEquals(error instanceof GitHubReleaseRateLimitError, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("Daily Debug retries when a successful response body is interrupted", async () => {
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = () => {
    if (++attempts === 1) {
      return Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError("release response interrupted"));
            },
          }),
        ),
      );
    }
    return Promise.resolve(Response.json([release("daily-debug-1222-1")]));
  };
  try {
    assertEquals((await latestDailyDebugRelease()).tag, "daily-debug-1222-1");
    assertEquals(attempts, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
