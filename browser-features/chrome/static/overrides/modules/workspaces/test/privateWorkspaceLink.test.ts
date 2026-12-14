// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import Workspaces from "#features-chrome/common/workspaces";
import { waitFor } from "#features-chrome/common/workspaces/test/workspace-last-tab-test-utils.ts";
import {
  assert,
  assertEquals,
  runTests,
} from "../../../../../test/utils/test_harness.ts";

async function checkLink(isPrivate: boolean, container: number) {
  const workspace = Workspaces.getCtx();
  assert(workspace, "the source has a workspace");
  const expectedId = isPrivate ? 0 : container;
  const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
    "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
  );
  const uri = "data:text/html,workspace-link-" + crypto.randomUUID();
  const target: { browser?: XULBrowserElement } = {};
  let finished = false;
  try {
    // Substitute only the source's lookup during synchronous link dispatch.
    const key = "getCurrentWorkspaceUserContextId";
    const previous = Object.getOwnPropertyDescriptor(workspace, key);
    let resolved = false;
    try {
      workspace[key] = () => {
        resolved = true;
        return container;
      };
      openTrustedLinkIn(uri, "window", {
        private: isPrivate,
        forceAllowDataURI: true,
        // Gecko supplies this link's target after delayed startup.
        resolveOnContentBrowserCreated(browser: XULBrowserElement) {
          const win = browser.ownerDocument.defaultView;
          if (finished && win && win !== window) win.close();
          else target.browser = browser;
        },
      });
    } finally {
      if (previous) Object.defineProperty(workspace, key, previous);
      else Reflect.deleteProperty(workspace, key);
    }
    await waitFor(
      () =>
        target.browser?.currentURI?.spec === uri &&
        !target.browser.webProgress?.isLoadingDocument,
      "the requested local page loads in the link's new window",
      30_000,
    );
    const browser = target.browser;
    const win = browser?.ownerDocument.defaultView;
    assert(browser && win && win !== window, "the link owns a new window");
    assertEquals(
      PrivateBrowsingUtils.isWindowPrivate(win),
      isPrivate,
      "the destination honors the requested privacy",
    );
    assertEquals(
      browser.browsingContext?.originAttributes.userContextId,
      expectedId,
      "only an ordinary destination inherits the workspace container",
    );
    const principal = browser.contentPrincipal as nsIPrincipal;
    assertEquals(
      principal.originAttributes.userContextId,
      expectedId,
      "the loaded document uses the intended container",
    );
    assertEquals(
      principal.originAttributes.privateBrowsingId,
      isPrivate ? 1 : 0,
      "the loaded document uses the intended private browsing state",
    );
    assertEquals(
      resolved,
      !isPrivate,
      "only an ordinary link resolves the workspace default",
    );
  } finally {
    finished = true;
    const win = target.browser?.ownerDocument.defaultView;
    if (win && win !== window && !win.closed) {
      win.close();
      await waitFor(() => win.closed, "the test's own link window closes");
    }
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("privateWorkspaceLink.test.ts", [{
    name: "Private links exclude the ordinary workspace container",
    fn: async () => {
      const { ContextualIdentityService } = ChromeUtils.importESModule(
        "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs",
      );
      const selected = gBrowser.selectedTab;
      const { userContextId } = ContextualIdentityService.create(
        "Private link regression",
        "fingerprint",
        "blue",
      );
      try {
        assert(userContextId > 0, "the ordinary container is distinct");
        await checkLink(false, userContextId);
        await checkLink(true, userContextId);
        assert(gBrowser.selectedTab === selected, "source selection survives");
      } finally {
        ContextualIdentityService.remove(userContextId);
      }
    },
  }]);
}
