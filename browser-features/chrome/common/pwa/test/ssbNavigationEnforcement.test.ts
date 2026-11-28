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
      !!docEl?.getAttribute?.("floorp-ssb-window"),
      `floorp-ssb-window attribute present on PWA window document element (got: ${
        docEl?.getAttribute?.("floorp-ssb-window")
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

/**
 * Web panels also stamp taskbartab on their chrome documents, so a window
 * carrying only that attribute must NOT be classified as a PWA: its
 * non-loopback HTTP loads have to pass, or ordinary intranet panels break.
 */
function testWebPanelLikeWindowIsNotVetoed(): void {
  const harnessDoc = (globalThis as unknown as {
    document?: { documentElement?: Element };
  }).document?.documentElement as {
    getAttribute: (n: string) => string | null;
    setAttribute: (n: string, v: string) => void;
    removeAttribute: (n: string) => void;
  };
  assert(harnessDoc, "harness window document element exists");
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
    const fakeLoadInfo = {
      externalContentPolicyType: Ci.nsIContentPolicy.TYPE_DOCUMENT,
      browsingContext: { embedderElement: embedder },
    } as unknown as nsILoadInfo;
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
  ];
  await runTests("ssbNavigationEnforcement.test.ts", tests);
}
