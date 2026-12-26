// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../test/utils/test_harness.ts";
import { PrivateContainer } from "../PrivateContainer.ts";

type IdentityService = {
  ensureDataReady: () => void;
  getPublicIdentities?: () => unknown[];
};

const { ContextualIdentityService } = ChromeUtils.importESModule(
  "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs",
) as { ContextualIdentityService: IdentityService };

async function countPublicIdentityCalls(
  action: () => void | Promise<void>,
): Promise<number> {
  ContextualIdentityService.ensureDataReady();
  const target = ContextualIdentityService as unknown as Record<
    string,
    unknown
  >;
  const hadOwnPublicIdentities = Object.hasOwn(target, "getPublicIdentities");
  const original = target.getPublicIdentities;
  assert(
    typeof original === "function",
    "Firefox 162 public identity API is required",
  );

  let calls = 0;
  Object.defineProperty(target, "getPublicIdentities", {
    configurable: true,
    writable: true,
    value(this: unknown, ...args: unknown[]) {
      calls++;
      return Reflect.apply(
        original as (...innerArgs: unknown[]) => unknown,
        this,
        args,
      );
    },
  });
  try {
    await action();
  } finally {
    if (hadOwnPublicIdentities) {
      Object.defineProperty(target, "getPublicIdentities", {
        configurable: true,
        writable: true,
        value: original,
      });
    } else {
      Reflect.deleteProperty(target, "getPublicIdentities");
    }
  }
  return calls;
}

function closeTab(tab: XULElement | undefined): void {
  if (tab?.isConnected && globalThis.gBrowser.tabs.includes(tab)) {
    globalThis.gBrowser.removeTab(tab, { animate: false });
  }
}

async function testOrdinaryTabOpenDoesNotQueryContainerIdentities(): Promise<
  void
> {
  let tab: XULElement | undefined;
  try {
    const calls = await countPublicIdentityCalls(() => {
      tab = globalThis.gBrowser.addTab("about:blank", {
        inBackground: true,
        skipAnimation: true,
        triggeringPrincipal: Services.scriptSecurityManager
          .getSystemPrincipal(),
        userContextId: 0,
      });
    });

    assert(tab !== undefined, "ordinary fixture tab exists");
    assert(tab.linkedBrowser, "ordinary fixture creates its browser");
    assertEquals(
      calls,
      0,
      "opening an ordinary tab must not enumerate public container identities",
    );
  } finally {
    closeTab(tab);
  }
}

async function testPrivateTabOpenUsesOneIdentityLookup(): Promise<void> {
  PrivateContainer.StartupCreatePrivateContainer();
  const privateId = PrivateContainer.getPrivateContainerUserContextId();
  assert(
    typeof privateId === "number" && privateId > 0,
    "private container fixture exists",
  );

  let tab: XULElement | undefined;
  try {
    tab = globalThis.gBrowser.addTab("about:blank", {
      inBackground: true,
      skipAnimation: true,
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
      userContextId: privateId,
    });
    const browser = tab.linkedBrowser;
    assert(browser, "private fixture creates its browser");
    tab.removeAttribute("historydisabled");
    tab.removeAttribute("floorp-disablehistory");
    browser.removeAttribute("disablehistory");
    browser.removeAttribute("disableglobalhistory");

    const calls = await countPublicIdentityCalls(() => {
      tab!.dispatchEvent(new Event("TabOpen", { bubbles: true }));
    });

    assert(
      calls <= 1,
      `a private TabOpen target needs at most one private-id lookup, got ${calls}`,
    );
    assertEquals(
      tab.getAttribute("historydisabled"),
      "true",
      "private target history is disabled",
    );
    assertEquals(
      browser.getAttribute("disablehistory"),
      "true",
      "private target browser history is disabled",
    );
  } finally {
    closeTab(tab);
    // Closing the only private tab schedules container-data cleanup after 400ms.
    // Keep that mutation out of later fixtures.
    await new Promise((resolve) => globalThis.setTimeout(resolve, 401));
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("privateContainerTabModifications.test.ts", [
    {
      name: "ordinary TabOpen does not enumerate container identities",
      fn: testOrdinaryTabOpenDoesNotQueryContainerIdentities,
    },
    {
      name: "private TabOpen uses one identity lookup and disables history",
      fn: testPrivateTabOpenUsesOneIdentityLookup,
    },
  ]);
}
