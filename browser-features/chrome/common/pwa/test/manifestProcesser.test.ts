// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { ManifestProcesser } from "../manifestProcesser.ts";
import type { Browser, Manifest } from "../type.ts";
import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../../test/utils/test_harness.ts";

const { ManifestObtainer } = ChromeUtils.importESModule(
  "moz-src:///dom/manifest/ManifestObtainer.sys.mjs",
);

function makeBrowserForManifest(
  spec: string,
  windowGlobal: object,
): Browser {
  return {
    currentURI: makeURI(spec),
    contentTitle: "Example page",
    browsingContext: { currentWindowGlobal: windowGlobal },
  } as unknown as Browser;
}

function makeWebManifest(): Manifest {
  return {
    id: "cached",
    name: "Example",
    start_url: "https://example.com/",
    scope: "https://example.com/",
    icon: "",
    icons: [{
      src: "https://example.com/icon.png",
      sizes: ["192x192"],
    }],
  };
}

async function withMockedManifestObtainer(
  obtainManifest: (browser: Browser) => Promise<Manifest | null>,
  test: () => Promise<void>,
): Promise<void> {
  const original = ManifestObtainer.browserObtainManifest;
  ManifestObtainer.browserObtainManifest = obtainManifest;
  try {
    await test();
  } finally {
    ManifestObtainer.browserObtainManifest = original;
  }
}

// Access private scopeIncludes via a test helper.
// Since scopeIncludes is private, we call it through the prototype with
// bracket notation to avoid TS access errors.
function scopeIncludes(scope: nsIURI, uri: nsIURI): boolean {
  const instance = new ManifestProcesser();
  return (instance as unknown as {
    scopeIncludes: (scope: nsIURI, uri: nsIURI) => boolean;
  })
    .scopeIncludes(scope, uri);
}

function makeURI(spec: string): nsIURI {
  return Services.io.newURI(spec);
}

const tests: TestCase[] = [
  // --- scopeIncludes ---
  {
    name: "scopeIncludes: exact match returns true",
    fn() {
      const scope = makeURI("https://example.com/app/");
      const uri = makeURI("https://example.com/app/");
      assertEquals(scopeIncludes(scope, uri), true, "exact scope should match");
    },
  },
  {
    name: "scopeIncludes: URI within scope returns true",
    fn() {
      const scope = makeURI("https://example.com/app/");
      const uri = makeURI("https://example.com/app/page.html");
      assertEquals(
        scopeIncludes(scope, uri),
        true,
        "page within scope should match",
      );
    },
  },
  {
    name: "scopeIncludes: nested path within scope returns true",
    fn() {
      const scope = makeURI("https://example.com/app/");
      const uri = makeURI("https://example.com/app/sub/deep/page.html");
      assertEquals(
        scopeIncludes(scope, uri),
        true,
        "deeply nested path should match",
      );
    },
  },
  {
    name: "scopeIncludes: URI outside scope returns false",
    fn() {
      const scope = makeURI("https://example.com/app/");
      const uri = makeURI("https://example.com/other/page.html");
      assertEquals(
        scopeIncludes(scope, uri),
        false,
        "different path should not match",
      );
    },
  },
  {
    name: "scopeIncludes: different origin returns false",
    fn() {
      const scope = makeURI("https://example.com/app/");
      const uri = makeURI("https://other.com/app/page.html");
      assertEquals(
        scopeIncludes(scope, uri),
        false,
        "different origin should not match",
      );
    },
  },
  {
    name: "scopeIncludes: different scheme returns false",
    fn() {
      const scope = makeURI("https://example.com/app/");
      const uri = makeURI("http://example.com/app/page.html");
      assertEquals(
        scopeIncludes(scope, uri),
        false,
        "http vs https should not match",
      );
    },
  },
  {
    name: "scopeIncludes: different port returns false",
    fn() {
      const scope = makeURI("https://example.com:443/app/");
      const uri = makeURI("https://example.com:8080/app/page.html");
      assertEquals(
        scopeIncludes(scope, uri),
        false,
        "different port should not match",
      );
    },
  },
  {
    name: "scopeIncludes: root scope matches all paths on same origin",
    fn() {
      const scope = makeURI("https://example.com/");
      const uri = makeURI("https://example.com/any/path/here");
      assertEquals(
        scopeIncludes(scope, uri),
        true,
        "root scope should match all paths",
      );
    },
  },
  {
    name:
      "scopeIncludes: scope without trailing slash still works via filePath prefix",
    fn() {
      const scope = makeURI("https://example.com/app");
      const uri = makeURI("https://example.com/app/page.html");
      // /app is a prefix of /app/page.html via startsWith
      assertEquals(
        scopeIncludes(scope, uri),
        true,
        "scope without trailing slash should match sub-paths",
      );
    },
  },

  // --- ManifestProcesser instantiation ---
  {
    name: "ManifestProcesser can be instantiated",
    fn() {
      const mp = new ManifestProcesser();
      assert(mp !== null, "should create instance");
    },
  },
  {
    name: "web manifest metadata is deduped per document and URL",
    async fn() {
      let reads = 0;
      await withMockedManifestObtainer(() => {
        reads++;
        return Promise.resolve(makeWebManifest());
      }, async () => {
        const processer = new ManifestProcesser();
        const windowGlobal = {};
        const browser = makeBrowserForManifest(
          "https://example.com/app/",
          windowGlobal,
        );

        const [first, second] = await Promise.all([
          processer.getWebManifestMetadata(browser),
          processer.getWebManifestMetadata(browser),
        ]);
        assertEquals(reads, 1, "concurrent checks share one manifest read");
        assertEquals(first?.name, "Example", "first result has metadata");
        assertEquals(second?.name, "Example", "second result has metadata");

        first!.name = "mutated";
        const cached = await processer.getWebManifestMetadata(browser);
        assertEquals(reads, 1, "completed metadata is reused");
        assertEquals(
          cached?.name,
          "Example",
          "cached metadata cannot be mutated by a consumer",
        );

        processer.invalidateWebManifestCache(browser);
        await processer.getWebManifestMetadata(browser);
        assertEquals(reads, 2, "explicit invalidation refreshes metadata");

        const reloadedDocument = makeBrowserForManifest(
          "https://example.com/app/",
          {},
        );
        await processer.getWebManifestMetadata(reloadedDocument);
        assertEquals(reads, 3, "a reloaded document is not reused");

        const otherUrl = makeBrowserForManifest(
          "https://example.com/other",
          windowGlobal,
        );
        await processer.getWebManifestMetadata(otherUrl);
        assertEquals(reads, 4, "a different document URL is not reused");
      });
    },
  },
  {
    name: "web manifest cache evicts the oldest URL after twenty entries",
    async fn() {
      let reads = 0;
      await withMockedManifestObtainer(() => {
        reads++;
        return Promise.resolve(makeWebManifest());
      }, async () => {
        const processer = new ManifestProcesser();
        const windowGlobal = {};
        const firstUrl = "https://example.com/route-0";
        const latestUrl = "https://example.com/route-20";

        for (let index = 0; index <= 20; index++) {
          await processer.getWebManifestMetadata(
            makeBrowserForManifest(
              `https://example.com/route-${index}`,
              windowGlobal,
            ),
          );
        }
        assertEquals(reads, 21, "each initial route is read once");

        await processer.getWebManifestMetadata(
          makeBrowserForManifest(firstUrl, windowGlobal),
        );
        assertEquals(
          reads,
          22,
          "the oldest route is refetched after eviction",
        );

        await processer.getWebManifestMetadata(
          makeBrowserForManifest(latestUrl, windowGlobal),
        );
        assertEquals(
          reads,
          22,
          "the newest route remains cached while older entries are evicted",
        );
      });
    },
  },
  {
    name:
      "missing browsing context bypasses the document cache without throwing",
    async fn() {
      let reads = 0;
      await withMockedManifestObtainer(() => {
        reads++;
        return Promise.resolve(makeWebManifest());
      }, async () => {
        const processer = new ManifestProcesser();
        const browser = {
          currentURI: makeURI("https://example.com/app/"),
          contentTitle: "Example page",
          browsingContext: null,
        } as unknown as Browser;

        processer.invalidateWebManifestCache(browser);
        await processer.getWebManifestMetadata(browser);
        await processer.getWebManifestMetadata(browser);

        assertEquals(
          reads,
          2,
          "a browser without a browsing context cannot share the document cache",
        );
      });
    },
  },
  {
    name: "failed web manifest lookups are deduped per document",
    async fn() {
      let reads = 0;
      await withMockedManifestObtainer(() => {
        reads++;
        return Promise.reject(new Error("rate limited"));
      }, async () => {
        const processer = new ManifestProcesser();
        const browser = makeBrowserForManifest(
          "https://example.com/app/",
          {},
        );

        const results = await Promise.allSettled([
          processer.getWebManifestMetadata(browser),
          processer.getWebManifestMetadata(browser),
        ]);
        assertEquals(reads, 1, "concurrent failures share one manifest read");
        assert(
          results.every((result) => result.status === "rejected"),
          "all consumers observe the cached failure",
        );

        const reloadedDocument = makeBrowserForManifest(
          "https://example.com/app/",
          {},
        );
        const retry = await Promise.allSettled([
          processer.getWebManifestMetadata(reloadedDocument),
        ]);
        assertEquals(reads, 2, "a reloaded document allows one retry");
        assertEquals(
          retry[0].status,
          "rejected",
          "the retried failure is still surfaced",
        );
      });
    },
  },
  {
    name: "passive manifest metadata does not load icons",
    async fn() {
      await withMockedManifestObtainer(
        () => Promise.resolve(makeWebManifest()),
        async () => {
          let actorCalls = 0;
          const windowGlobal = {
            getActor: () => ({
              sendQuery: () => {
                actorCalls++;
                return Promise.resolve("data:image/png;base64,aa");
              },
            }),
          };
          const browser = makeBrowserForManifest(
            "https://example.com/app/",
            windowGlobal,
          );
          const metadata = await new ManifestProcesser()
            .getManifestMetadataFromBrowser(browser, true);

          assertEquals(
            actorCalls,
            0,
            "metadata checks must not use the icon actor",
          );
          assertEquals(
            metadata?.icons?.[0]?.src,
            "https://example.com/icon.png",
            "metadata keeps the original icon URL",
          );
        },
      );
    },
  },
  {
    name: "full manifest reuses metadata cache and hydrates icons explicitly",
    async fn() {
      let manifestReads = 0;
      await withMockedManifestObtainer(() => {
        manifestReads++;
        return Promise.resolve(makeWebManifest());
      }, async () => {
        let iconReads = 0;
        const windowGlobal = {
          getActor: () => ({
            sendQuery: (name: string) => {
              if (name === "LoadIcon") {
                iconReads++;
                return Promise.resolve("data:image/png;base64,aa");
              }
              return Promise.resolve(null);
            },
          }),
        };
        const browser = makeBrowserForManifest(
          "https://example.com/app/",
          windowGlobal,
        );
        const processer = new ManifestProcesser();

        await processer.getManifestMetadataFromBrowser(browser, true);
        const full = await processer.getManifestFromBrowser(browser, true);

        assertEquals(
          manifestReads,
          1,
          "full manifest creation reuses the cached document metadata",
        );
        assertEquals(
          iconReads,
          1,
          "full manifest creation loads the icon once",
        );
        assertEquals(
          full?.icons?.[0]?.src,
          "data:image/png;base64,aa",
          "full manifest contains the hydrated icon",
        );
      });
    },
  },
];

export async function runAllTests(): Promise<void> {
  await runTests("manifestProcesser.test.ts", tests);
}
