// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
  type TestCase,
} from "../../../../../chrome/test/utils/test_harness.ts";

interface TrackerInstance {
  activeRequests: Map<number, Set<nsIRequest>>;
  trackRedirect(oldChannel: nsIChannel, newChannel: nsIChannel): void;
  observe(subject: nsISupports, topic: string, data: string | null): void;
  pruneFinished(bcid: number): void;
  getActiveCount(bcid: number): number;
  getActiveURLs(bcid: number): string[];
  clearForContext(bcid: number): void;
}

interface TrackerModule {
  GlobalHTTPTracker: TrackerInstance;
}

interface TestTab {
  linkedBrowser: XULBrowserElement;
}

interface TestGBrowser {
  addTab(
    uri: string,
    options: { triggeringPrincipal: nsIPrincipal },
  ): TestTab;
  removeTab(tab: TestTab, options?: { animate?: boolean }): void;
}

function getTracker(): TrackerInstance {
  // Use the packaged singleton, which is the instance the browser actually
  // keeps alive, rather than a bundled copy of the module.
  const { GlobalHTTPTracker } = ChromeUtils.importESModule(
    "resource://noraneko/modules/os-apis/web/shared/GlobalHTTPTracker.sys.mjs",
  ) as unknown as TrackerModule;
  return GlobalHTTPTracker;
}

function getTestGBrowser(): TestGBrowser {
  const testGBrowser = (window as unknown as { gBrowser?: TestGBrowser })
    .gBrowser;
  assert(
    testGBrowser !== undefined,
    "gBrowser should be available in a browser integration test",
  );
  return testGBrowser;
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(50);
  }
  assert(predicate(), `Timed out waiting for ${label}`);
}

function createRealHttpChannel(url: string): nsIChannel {
  return Services.io.newChannelFromURI(
    Services.io.newURI(url),
    null as never,
    Services.scriptSecurityManager.getSystemPrincipal(),
    null as never,
    Ci.nsILoadInfo.SEC_ALLOW_CROSS_ORIGIN_SEC_CONTEXT_IS_NULL as number,
    Ci.nsIContentPolicy.TYPE_OTHER,
  );
}

// Regression test for KAN-13: entries of a closed tab must be dropped when
// its browsing context is discarded, otherwise every HTTP channel a closed
// tab ever opened stays reachable from the tracker for the whole session.
async function testClosedTabEntriesAreDropped(): Promise<void> {
  const tracker = getTracker();
  const testGBrowser = getTestGBrowser();

  const tab = testGBrowser.addTab("about:blank", {
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
  let tabRemoved = false;
  let bcid: number | undefined;
  let retained = false;
  try {
    bcid = tab.linkedBrowser.browsingContext?.id;
    assert(bcid !== undefined, "the new tab should have a browsing context");

    // Stand in for a request the tab left behind (e.g. one still pending when
    // the tab closed) so the test does not depend on network access.
    tracker.activeRequests.set(
      bcid,
      new Set([{ name: "kan13-test" } as unknown as nsIRequest]),
    );

    testGBrowser.removeTab(tab, { animate: false });
    tabRemoved = true;

    const deadline = Date.now() + 10_000;
    while (tracker.activeRequests.has(bcid) && Date.now() < deadline) {
      await sleep(50);
    }
    retained = tracker.activeRequests.has(bcid);
  } finally {
    if (bcid !== undefined) tracker.clearForContext(bcid);
    if (!tabRemoved) testGBrowser.removeTab(tab, { animate: false });
  }

  assert(
    !retained,
    "closing a tab should drop its tracked requests once its browsing context is discarded",
  );
}

// Regression test for PR #3299: a real HTTP 302 redirect must keep the
// replacement channel tracked while its response is in flight, and once the
// replacement finishes, both the replacement and redirected predecessor must
// be dropped immediately without requiring a subsequent request or query.
async function testHttpRedirectTracksDelayedReplacementAndCleansPredecessor(): Promise<
  void
> {
  const tracker = getTracker();
  const testGBrowser = getTestGBrowser();

  const server = Cc["@mozilla.org/network/server-socket;1"].createInstance(
    Ci.nsIServerSocket,
  );
  const transports: nsISocketTransport[] = [];
  let slowHits = 0;
  let pendingSlowOutput: nsIOutputStream | null = null;
  let slowReleased = false;

  const sendResponse = (
    output: nsIOutputStream,
    statusLine: string,
    extraHeaders: string,
    body: string,
  ): void => {
    const reply =
      `${statusLine}\r\n${extraHeaders}Cache-Control: no-store\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
    output.write(reply, reply.length);
    output.close();
  };

  const releaseSlowResponse = (): void => {
    if (slowReleased) return;
    slowReleased = true;
    if (pendingSlowOutput) {
      const output = pendingSlowOutput;
      pendingSlowOutput = null;
      sendResponse(
        output,
        "HTTP/1.1 200 OK",
        "Content-Type: text/html; charset=utf-8\r\n",
        "<!doctype html><title>Redirect OK</title><p>Done</p>",
      );
    }
  };

  server.init(-1, true, -1);
  server.asyncListen({
    onSocketAccepted(
      _socket: nsIServerSocket,
      transport: nsISocketTransport,
    ): void {
      transports.push(transport);
      const stream = transport.openInputStream(0, 0, 0);
      if (!stream.QueryInterface) return;
      const input = stream.QueryInterface(Ci.nsIAsyncInputStream);
      const reader = Cc["@mozilla.org/scriptableinputstream;1"].createInstance(
        Ci.nsIScriptableInputStream,
      );
      reader.init(input);
      let headers = "";
      const callback = {
        onInputStreamReady(): void {
          const available = input.available();
          if (!available) return;
          headers += reader.read(available);
          if (!headers.includes("\r\n\r\n")) {
            input.asyncWait(callback, 0, 0, Services.tm.currentThread);
            return;
          }
          const target = headers.split(" ")[1] ?? "/";
          const output = transport.openOutputStream(0, 0, 0);
          if (target === "/redirect") {
            sendResponse(
              output,
              "HTTP/1.1 302 Found",
              "Location: /slow\r\n",
              "",
            );
          } else if (target === "/slow") {
            slowHits += 1;
            if (slowReleased) {
              sendResponse(
                output,
                "HTTP/1.1 200 OK",
                "Content-Type: text/html; charset=utf-8\r\n",
                "<!doctype html><title>Redirect OK</title><p>Done</p>",
              );
            } else {
              pendingSlowOutput = output;
            }
          } else {
            sendResponse(output, "HTTP/1.1 404 Not Found", "", "");
          }
        },
      };
      input.asyncWait(callback, 0, 0, Services.tm.currentThread);
    },
    onStopListening(): void {
      // no-op
    },
  });

  const redirectUrl = `http://127.0.0.1:${server.port}/redirect`;
  const tab = testGBrowser.addTab(redirectUrl, {
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
  let bcid: number | undefined;
  try {
    bcid = tab.linkedBrowser.browsingContext?.id;
    assert(bcid !== undefined, "the redirect tab should have a browsing context");

    await waitUntil(
      () => slowHits > 0,
      10_000,
      "loopback server to receive redirected /slow request",
    );

    const activeCountWhilePending = tracker.getActiveCount(bcid);
    const activeUrlsWhilePending = tracker.getActiveURLs(bcid);
    assert(
      activeCountWhilePending >= 1,
      `redirect replacement must stay active while /slow is pending (got ${activeCountWhilePending})`,
    );
    assert(
      activeUrlsWhilePending.some((url) => url.endsWith("/slow")),
      `active URLs should include /slow while pending (got ${
        JSON.stringify(activeUrlsWhilePending)
      })`,
    );

    releaseSlowResponse();

    // Check activeRequests directly without calling getActiveCount/pruneFinished
    // so we prove stop-time predecessor cleanup drops both channels immediately.
    const targetBcid = bcid;
    await waitUntil(
      () => !tracker.activeRequests.has(targetBcid),
      10_000,
      "tracker to drop replacement and redirected predecessor on stop",
    );
  } finally {
    releaseSlowResponse();
    testGBrowser.removeTab(tab, { animate: false });
    if (bcid !== undefined) tracker.clearForContext(bcid);
    server.close();
    for (const transport of transports) {
      try {
        transport.close(Cr.NS_OK);
      } catch {
        // ignore already-closed transports
      }
    }
  }
}

// A keepalive or beacon request can open after its tab is gone; the tracker
// must ignore discarded browsing contexts so no orphaned Set is created.
async function testDiscardedBrowsingContextRequestsAreIgnored(): Promise<void> {
  const tracker = getTracker();
  const testGBrowser = getTestGBrowser();

  const tab = testGBrowser.addTab("about:blank", {
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
  let bcid: number | undefined;
  let tabRemoved = false;
  try {
    bcid = tab.linkedBrowser.browsingContext?.id;
    assert(bcid !== undefined, "the tab should have a browsing context");

    testGBrowser.removeTab(tab, { animate: false });
    tabRemoved = true;

    const discardedBcid = bcid;
    await waitUntil(() => {
      const ctx = BrowsingContext.get(discardedBcid);
      return !ctx || ctx.isDiscarded;
    }, 10_000, "browsing context to be discarded");

    const fakeChannel = {
      loadInfo: { browsingContextID: discardedBcid },
      URI: { spec: "https://example.invalid/post-close-beacon" },
      status: Cr.NS_OK,
      QueryInterface() {
        return fakeChannel;
      },
    };
    tracker.observe(
      fakeChannel as unknown as nsISupports,
      "http-on-opening-request",
      null,
    );

    assert(
      !tracker.activeRequests.has(discardedBcid),
      "requests for a discarded browsing context must not be recorded",
    );
  } finally {
    if (bcid !== undefined) tracker.clearForContext(bcid);
    if (!tabRemoved) testGBrowser.removeTab(tab, { animate: false });
  }
}

// If a redirect is vetoed, the replacement channel never opens and never emits
// http-on-stop-request; ending the original channel must drop the replacement.
function testVetoedRedirectDropsReplacementWhenOriginalStops(): void {
  const tracker = getTracker();
  const bcid = 999_999_001;
  try {
    const oldChannel = {
      loadInfo: { browsingContextID: bcid },
      URI: { spec: "http://127.0.0.1/original" },
      status: Cr.NS_OK,
      QueryInterface() {
        return oldChannel;
      },
    };
    const replacement = createRealHttpChannel("http://127.0.0.1/vetoed");

    tracker.activeRequests.set(
      bcid,
      new Set([oldChannel as unknown as nsIRequest]),
    );
    tracker.trackRedirect(oldChannel as unknown as nsIChannel, replacement);
    assertEquals(
      tracker.activeRequests.get(bcid)?.size,
      2,
      "trackRedirect should add the HTTP replacement channel",
    );

    // Simulate a vetoed redirect (status !== Cr.NS_BINDING_REDIRECTED).
    oldChannel.status = Cr.NS_ERROR_ABORT;
    tracker.observe(
      oldChannel as unknown as nsISupports,
      "http-on-stop-request",
      null,
    );

    assert(
      !tracker.activeRequests.has(bcid),
      "stopping a vetoed original channel must also drop its replacement",
    );
  } finally {
    tracker.clearForContext(bcid);
  }
}

// If the same original channel attempts a second redirect, the earlier
// superseded replacement must be forgotten immediately instead of leaking.
function testRepeatedRedirectSupersedesStaleReplacement(): void {
  const tracker = getTracker();
  const bcid = 999_999_002;
  try {
    const oldChannel = {
      loadInfo: { browsingContextID: bcid },
      URI: { spec: "http://127.0.0.1/original" },
      status: Cr.NS_OK,
      QueryInterface() {
        return oldChannel;
      },
    };
    const firstReplacement = createRealHttpChannel("http://127.0.0.1/attempt1");
    const secondReplacement = createRealHttpChannel(
      "http://127.0.0.1/attempt2",
    );

    const requests = new Set<nsIRequest>([oldChannel as unknown as nsIRequest]);
    tracker.activeRequests.set(bcid, requests);

    tracker.trackRedirect(
      oldChannel as unknown as nsIChannel,
      firstReplacement,
    );
    tracker.trackRedirect(
      oldChannel as unknown as nsIChannel,
      secondReplacement,
    );

    assert(
      !requests.has(firstReplacement),
      "a superseded replacement must be removed when a new redirect replaces it",
    );
    assert(
      requests.has(secondReplacement),
      "the latest replacement must remain tracked",
    );
    assertEquals(requests.size, 2, "only original + latest replacement remain");

    oldChannel.status = Cr.NS_BINDING_REDIRECTED;
    assertEquals(
      tracker.getActiveCount(bcid),
      1,
      "pruning the redirected original should leave only the latest replacement",
    );
    assert(
      requests.has(secondReplacement),
      "the latest replacement must survive pruning of the redirected original",
    );
  } finally {
    tracker.clearForContext(bcid);
  }
}

// pruneFinished must tolerate a throwing status getter without breaking
// getActiveCount callers such as NetworkIdleHelper.
function testPruneFinishedHandlesThrowingStatusAndFailedChannels(): void {
  const tracker = getTracker();
  const bcid = 999_999_003;
  try {
    const throwingRequest = {
      get status(): number {
        throw new Error("simulated torn-down channel");
      },
    } as unknown as nsIRequest;
    const redirectedRequest = {
      status: Cr.NS_BINDING_REDIRECTED,
    } as unknown as nsIRequest;
    const liveRequest = {
      status: Cr.NS_OK,
    } as unknown as nsIRequest;

    const requests = new Set<nsIRequest>([
      throwingRequest,
      redirectedRequest,
      liveRequest,
    ]);
    tracker.activeRequests.set(bcid, requests);

    assertEquals(
      tracker.getActiveCount(bcid),
      1,
      "pruneFinished should drop throwing and redirected channels while keeping live ones",
    );
    assert(
      requests.has(liveRequest),
      "the live NS_OK request should still be tracked",
    );
  } finally {
    tracker.clearForContext(bcid);
  }
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "closed tab entries are dropped on browsing-context-discarded",
      fn: testClosedTabEntriesAreDropped,
    },
    {
      name:
        "HTTP 302 redirect tracks delayed replacement until completion and cleans predecessor",
      fn: testHttpRedirectTracksDelayedReplacementAndCleansPredecessor,
    },
    {
      name: "discarded browsing context requests are ignored on opening",
      fn: testDiscardedBrowsingContextRequestsAreIgnored,
    },
    {
      name: "vetoed redirect drops replacement when original channel stops",
      fn: testVetoedRedirectDropsReplacementWhenOriginalStops,
    },
    {
      name: "repeated redirect supersedes earlier replacement",
      fn: testRepeatedRedirectSupersedesStaleReplacement,
    },
    {
      name: "pruneFinished handles throwing status and failed channels",
      fn: testPruneFinishedHandlesThrowingStatusAndFailedChannels,
    },
  ];
  await runTests("GlobalHTTPTracker.test.mts", tests);
}
