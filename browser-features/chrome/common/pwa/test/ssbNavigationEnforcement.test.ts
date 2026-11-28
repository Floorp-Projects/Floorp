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

/**
 * Regression test for the container-migration race finding: the registered
 * redirect sink must veto redirects to non-loopback plaintext HTTP for loads
 * inside a PWA window. Driven directly through the contract-registered
 * component with a real PWA-window embedder element, so the verdict is
 * deterministic and does not depend on network timing.
 */
async function testRedirectSinkVetoWithRealPwaWindow(): Promise<void> {
  let win: Window | undefined;
  try {
    const ssb = {
      ...makeLoopbackManifest(0),
      start_url: "https://example.com/",
    };
    win = await SsbRunnerUtils.openSsbWindow(ssb) as Window;
    // deno-lint-ignore no-explicit-any
    const embedder = (win as any).gBrowser?.selectedBrowser;
    assert(embedder, "PWA window exposes a browser element");
    // The contract registration itself must exist: it is what Gecko consults
    // on real redirects.
    const sink = Cc["@floorp/pwa-redirect-policy;1"].createInstance(
      Ci.nsIChannelEventSink,
    );
    assert(!!sink, "redirect sink instantiates by contract");
    const fakeLoadInfo = {
      externalContentPolicyType: Ci.nsIContentPolicy.TYPE_DOCUMENT,
      browsingContext: { embedderElement: embedder },
    } as unknown as nsILoadInfo;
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
    try {
      win?.close();
    } catch {
      // window may already be closed
    }
  }
}

/**
 * Deterministic probe of the enforcement chain: instantiate the registered
 * policy by contract and drive it with a loadInfo whose embedder element is
 * a real browser element inside an opened PWA window.
 */
async function testPolicyLogicWithRealPwaWindow(): Promise<void> {
  let win: Window | undefined;
  try {
    const ssb = {
      ...makeLoopbackManifest(0),
      start_url: "https://example.com/",
    };
    win = await SsbRunnerUtils.openSsbWindow(ssb) as Window;
    // deno-lint-ignore no-explicit-any
    const gBrowser = (win as any).gBrowser;
    assert(gBrowser, "PWA window exposes gBrowser");
    // deno-lint-ignore no-explicit-any
    const docEl = (win as any).document?.documentElement;
    assert(
      !!docEl?.getAttribute?.("taskbartab"),
      `taskbartab attribute present on PWA window document element (got: ${
        docEl?.getAttribute?.("taskbartab")
      })`,
    );
    const policy = Cc["@floorp/pwa-navigation-policy;1"].createInstance(
      Ci.nsIContentPolicy,
    );
    assert(!!policy, "navigation policy instantiates by contract");
    const embedder = gBrowser.selectedBrowser;
    const fakeLoadInfo = {
      externalContentPolicyType: Ci.nsIContentPolicy.TYPE_DOCUMENT,
      browsingContext: { embedderElement: embedder },
    } as unknown as nsILoadInfo;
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
    const otherWindowLoadInfo = {
      externalContentPolicyType: Ci.nsIContentPolicy.TYPE_DOCUMENT,
      browsingContext: {
        // deno-lint-ignore no-explicit-any
        embedderElement: (globalThis as any).gBrowser?.selectedBrowser,
      },
    } as unknown as nsILoadInfo;
    const outside = PwaNavigationPolicyTestHooks.checkNavigation(
      httpUri,
      otherWindowLoadInfo,
    );
    assert(
      outside === Ci.nsIContentPolicy.ACCEPT,
      "policy does not affect non-PWA windows",
    );
  } finally {
    try {
      win?.close();
    } catch {
      // window may already be closed
    }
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
  ];
  await runTests("ssbNavigationEnforcement.test.ts", tests);
}
