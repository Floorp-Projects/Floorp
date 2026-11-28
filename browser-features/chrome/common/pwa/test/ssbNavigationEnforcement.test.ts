// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  runTests,
  type TestCase,
} from "../../../test/utils/test_harness.ts";
import type { Manifest } from "../type.ts";

const { SsbRunnerUtils, PwaNavigationPolicyTestHooks } = ChromeUtils
  .importESModule(
    "resource://noraneko/modules/pwa/SsbCommandLineHandler.sys.mjs",
  );

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await sleep(200);
  }
  return predicate();
}

/**
 * Loopback-only HTTP server answering every connection with the same raw
 * response. It never reads the request: a synchronous read would block the
 * browser main thread, because the client finishes sending only after the
 * server responds.
 */
function startServer(
  response: string,
): { port: number; stop: () => void } {
  const socket = Cc["@mozilla.org/network/server-socket;1"].createInstance(
    Ci.nsIServerSocket,
  );
  socket.init(-1, true, -1);
  socket.asyncListen({
    onSocketAccepted(_serv: nsIServerSocket, transport: nsISocketTransport) {
      try {
        const output = transport.openOutputStream(0, 0, 0);
        output.write(response, response.length);
        output.close();
      } catch (error) {
        console.error("[ssbNavigationEnforcement.test] server error", error);
      }
    },
    onStopListening() {},
  });
  return { port: socket.port, stop: () => socket.close() };
}

/**
 * Request-counting server listening on all interfaces. The counter is the
 * observable for enforcement: a vetoed navigation never reaches the network.
 */
function startCountingServer(
  response: string,
): { port: number; requests: () => number; stop: () => void } {
  const socket = Cc["@mozilla.org/network/server-socket;1"].createInstance(
    Ci.nsIServerSocket,
  );
  socket.init(-1, false, -1);
  let count = 0;
  socket.asyncListen({
    onSocketAccepted(_serv: nsIServerSocket, transport: nsISocketTransport) {
      count++;
      try {
        const output = transport.openOutputStream(0, 0, 0);
        output.write(response, response.length);
        output.close();
      } catch (error) {
        console.error("[ssbNavigationEnforcement.test] server error", error);
      }
    },
    onStopListening() {},
  });
  return {
    port: socket.port,
    requests: () => count,
    stop: () => socket.close(),
  };
}

/**
 * Non-loopback IPv4 address of this machine, resolved through DNS, or null
 * when the machine only has loopback connectivity.
 */
function getNonLoopbackIPv4(): string | null {
  try {
    const dns = Cc["@mozilla.org/network/dns-service;1"].getService(
      Ci.nsIDNSService,
    );
    const rec = dns.resolve(dns.myHostName, 0) as unknown as {
      hasMore: () => boolean;
      getNextAddrAsString: () => string;
    };
    while (rec.hasMore()) {
      const addr = rec.getNextAddrAsString();
      if (addr.includes(".") && !addr.startsWith("127.")) {
        return addr;
      }
    }
  } catch (error) {
    console.error("[ssbNavigationEnforcement.test] dns error", error);
  }
  return null;
}

function makeLoopbackManifest(port: number, path = "/"): Manifest {
  const startUrl = `http://127.0.0.1:${port}${path}`;
  return {
    id: `enforcement-test-${port}`,
    name: "Enforcement Test",
    start_url: startUrl,
    scope: startUrl,
    display: "standalone",
    icons: [],
  } as unknown as Manifest;
}

function makeExampleManifest(): Manifest {
  return {
    ...makeLoopbackManifest(0),
    start_url: "https://example.com/",
  };
}

function closeQuietly(win: Window | undefined): void {
  try {
    win?.close();
  } catch {
    // window may already be closed
  }
}

function fakeDocumentLoadInfo(embedder: unknown): nsILoadInfo {
  return {
    externalContentPolicyType: Ci.nsIContentPolicy.TYPE_DOCUMENT,
    browsingContext: { embedderElement: embedder },
  } as unknown as nsILoadInfo;
}

/**
 * Decision logic driven through the exported hooks with a real browser
 * element inside an opened PWA window. The contract-registered components
 * cannot be driven with fake load information because XPConnect type-checks
 * component method arguments, so the logic is exercised here while the
 * Gecko-mediated chain is covered by the real navigation tests.
 */
async function testPolicyLogicWithRealPwaWindow(): Promise<void> {
  let win: Window | undefined;
  try {
    win = await SsbRunnerUtils.openSsbWindow(makeExampleManifest()) as Window;
    // deno-lint-ignore no-explicit-any
    const gBrowser = (win as any).gBrowser;
    assert(gBrowser, "PWA window exposes gBrowser");
    // deno-lint-ignore no-explicit-any
    const docEl = (win as any).document?.documentElement;
    assert(
      !!docEl?.getAttribute?.("floorp-ssb-window"),
      "floorp-ssb-window attribute present on PWA window document element",
    );
    const policy = Cc["@floorp/pwa-navigation-policy;1"].createInstance(
      Ci.nsIContentPolicy,
    );
    assert(!!policy, "navigation policy instantiates by contract");
    const fakeLoadInfo = fakeDocumentLoadInfo(gBrowser.selectedBrowser);
    const httpUri = Services.io.newURI("http://192.0.2.1/x");
    const httpsUri = Services.io.newURI("https://example.com/x");
    const loopbackUri = Services.io.newURI("http://127.0.0.1/x");
    const call = (uri: nsIURI) =>
      PwaNavigationPolicyTestHooks.checkNavigation(uri, fakeLoadInfo) as number;
    assert(
      call(httpUri) === Ci.nsIContentPolicy.REJECT_REQUEST,
      `policy rejects non-loopback HTTP (got ${call(httpUri)})`,
    );
    assert(
      call(httpsUri) === Ci.nsIContentPolicy.ACCEPT,
      "policy accepts HTTPS",
    );
    assert(
      call(loopbackUri) === Ci.nsIContentPolicy.ACCEPT,
      "policy accepts loopback HTTP",
    );
    const outside = PwaNavigationPolicyTestHooks.checkNavigation(
      httpUri,
      fakeDocumentLoadInfo(
        (globalThis as unknown as {
          gBrowser?: { selectedBrowser?: unknown };
        }).gBrowser?.selectedBrowser,
      ),
    );
    assert(
      outside === Ci.nsIContentPolicy.ACCEPT,
      "policy does not affect non-PWA windows",
    );
  } finally {
    closeQuietly(win);
  }
}

/**
 * Redirect sink decision logic driven with a real PWA-window embedder
 * element. The sink itself is verified to be contract-registered, which is
 * what Gecko consults on real redirects.
 */
async function testRedirectSinkVetoWithRealPwaWindow(): Promise<void> {
  let win: Window | undefined;
  try {
    win = await SsbRunnerUtils.openSsbWindow(makeExampleManifest()) as Window;
    // deno-lint-ignore no-explicit-any
    const embedder = (win as any).gBrowser?.selectedBrowser;
    assert(embedder, "PWA window exposes a browser element");
    const sink = Cc["@floorp/pwa-redirect-policy;1"].createInstance(
      Ci.nsIChannelEventSink,
    );
    assert(!!sink, "redirect sink instantiates by contract");
    const fakeLoadInfo = fakeDocumentLoadInfo(embedder);
    const httpUri = Services.io.newURI("http://192.0.2.1/redirected");
    const httpsUri = Services.io.newURI("https://example.com/redirected");
    assert(
      PwaNavigationPolicyTestHooks.shouldVetoRedirect(httpUri, fakeLoadInfo),
      "redirect to non-loopback HTTP is vetoed in PWA window",
    );
    assert(
      !PwaNavigationPolicyTestHooks.shouldVetoRedirect(httpsUri, fakeLoadInfo),
      "redirect to HTTPS is allowed",
    );
  } finally {
    closeQuietly(win);
  }
}

/**
 * Web panels also stamp taskbartab on their chrome documents, so a window
 * carrying only that attribute must NOT be classified as a PWA: its
 * non-loopback HTTP loads have to pass, or ordinary intranet panels break.
 */
function testWebPanelLikeWindowIsNotVetoed(): void {
  const harnessDoc = (globalThis as unknown as {
    document?: { documentElement?: Element };
  }).document?.documentElement;
  assert(!!harnessDoc, "harness window document element exists");
  const hadAttr = harnessDoc.getAttribute("taskbartab");
  harnessDoc.setAttribute("taskbartab", "panel-emulation");
  try {
    const embedder = (globalThis as unknown as {
      gBrowser?: { selectedBrowser?: unknown };
    }).gBrowser?.selectedBrowser;
    assert(embedder, "harness window exposes a browser element");
    assert(
      !harnessDoc.getAttribute("floorp-ssb-window"),
      "harness window must not carry the PWA marker",
    );
    const fakeLoadInfo = fakeDocumentLoadInfo(embedder);
    const httpUri = Services.io.newURI("http://192.0.2.1/panel");
    const verdict = PwaNavigationPolicyTestHooks.checkNavigation(
      httpUri,
      fakeLoadInfo,
    );
    assert(
      verdict === Ci.nsIContentPolicy.ACCEPT,
      `taskbartab-only (web-panel-like) window is not vetoed (got ${verdict})`,
    );
    assert(
      !PwaNavigationPolicyTestHooks.shouldVetoRedirect(httpUri, fakeLoadInfo),
      "redirect sink does not veto taskbartab-only windows",
    );
  } finally {
    if (hadAttr === null || hadAttr === undefined) {
      harnessDoc.removeAttribute("taskbartab");
    } else {
      harnessDoc.setAttribute("taskbartab", hadAttr);
    }
  }
}

/**
 * Real-chain test: navigating a PWA window to a non-loopback plaintext HTTP
 * address must never reach the network. The target is this machine's own
 * LAN address, so a broken veto is observable (the counting server would
 * receive the request) and a control navigation from the harness window
 * proves the address is reachable.
 */
async function testRealNavigationVetoedByGecko(): Promise<void> {
  const lanIp = getNonLoopbackIPv4();
  if (!lanIp) {
    console.warn(
      "[ssbNavigationEnforcement.test] no non-loopback IPv4, skipping",
    );
    return;
  }
  const server = startCountingServer(
    "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
  );
  let win: Window | undefined;
  try {
    win = await SsbRunnerUtils.openSsbWindow(makeExampleManifest()) as Window;
    // deno-lint-ignore no-explicit-any
    const pwaBrowser = (win as any).gBrowser?.selectedBrowser;
    assert(pwaBrowser, "PWA window exposes a selected browser");
    const target = `http://${lanIp}:${server.port}/direct`;
    pwaBrowser.loadURI(Services.io.newURI(target), {
      triggeringPrincipal: Services.scriptSecurityManager
        .getSystemPrincipal(),
    });
    // A non-vetoed local-network load reaches the server within a fraction
    // of a second; wait before concluding the zero count means veto.
    await sleep(3000);
    assert(
      server.requests() === 0,
      `PWA navigation to non-loopback HTTP reached the network ${server.requests()} time(s)`,
    );
    // Control: the same URL from the ordinary harness window must be
    // reachable, proving the zero count above means veto, not broken
    // networking.
    // deno-lint-ignore no-explicit-any
    const harnessBrowser = (globalThis as any).gBrowser?.selectedBrowser;
    harnessBrowser.loadURI(Services.io.newURI(target), {
      triggeringPrincipal: Services.scriptSecurityManager
        .getSystemPrincipal(),
    });
    const reached = await waitForCondition(() => server.requests() > 0, 8000);
    assert(
      reached,
      "control navigation from non-PWA window reaches the same server",
    );
  } finally {
    server.stop();
    closeQuietly(win);
    try {
      // deno-lint-ignore no-explicit-any
      (globalThis as any).gBrowser?.selectedBrowser?.loadURI(
        Services.io.newURI("about:blank"),
        {
          triggeringPrincipal: Services.scriptSecurityManager
            .getSystemPrincipal(),
        },
      );
    } catch {
      // best effort cleanup
    }
  }
}

/**
 * Real-chain redirect test: a loopback server redirects the PWA start URL
 * to a non-loopback plaintext HTTP target. The registered channel event
 * sink must veto the redirect before the target is ever contacted.
 */
async function testRealRedirectVetoedByGecko(): Promise<void> {
  const lanIp = getNonLoopbackIPv4();
  if (!lanIp) {
    console.warn(
      "[ssbNavigationEnforcement.test] no non-loopback IPv4, skipping",
    );
    return;
  }
  const target = startCountingServer(
    "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
  );
  const redirector = startServer(
    `HTTP/1.1 302 Found\r\nLocation: http://${lanIp}:${target.port}/landed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
  );
  let win: Window | undefined;
  try {
    win = await SsbRunnerUtils.openSsbWindow(
      makeLoopbackManifest(redirector.port),
    ) as Window;
    assert(!!win, "PWA window opened against loopback redirect server");
    await sleep(4000);
    assert(
      target.requests() === 0,
      `redirect to non-loopback HTTP reached the target ${target.requests()} time(s)`,
    );
  } finally {
    target.stop();
    redirector.stop();
    closeQuietly(win);
  }
}

export async function runAllTests(): Promise<void> {
  const tests: TestCase[] = [
    {
      name: "policy logic enforced with real PWA window embedder",
      fn: testPolicyLogicWithRealPwaWindow,
    },
    {
      name: "redirect sink vetoes non-loopback HTTP with real PWA embedder",
      fn: testRedirectSinkVetoWithRealPwaWindow,
    },
    {
      name: "taskbartab-only web-panel-like window is not vetoed",
      fn: testWebPanelLikeWindowIsNotVetoed,
    },
    {
      name: "Gecko vetoes a real non-loopback HTTP navigation in a PWA window",
      fn: testRealNavigationVetoedByGecko,
    },
    {
      name: "Gecko vetoes a real redirect to non-loopback HTTP in a PWA window",
      fn: testRealRedirectVetoedByGecko,
    },
  ];
  await runTests("ssbNavigationEnforcement.test.ts", tests);
}
