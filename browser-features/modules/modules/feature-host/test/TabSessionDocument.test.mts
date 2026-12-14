// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import {
  assert,
  assertEquals,
  runTests,
} from "../../../../chrome/test/utils/test_harness.ts";
import {
  openTestWindow,
  reloadBrowserDocument,
} from "./WindowPolicyTestUtils.ts";

const { isTabRestoreReady, openTabSession } = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/TabSession.sys.mjs",
) as typeof import("../TabSession.sys.mts");
const { isEligibleFeatureWindow } = ChromeUtils.importESModule(
  "resource://noraneko/modules/feature-host/WindowIdentity.sys.mjs",
) as typeof import("../WindowIdentity.sys.mts");

const uuid = () => Services.uuid.generateUUID().toString();
function open(win: Window, generation: number, onClose?: () => void) {
  const clock = win.performance;
  if (!clock) throw new Error("missing window clock");
  return openTabSession(win, {
    featureId: "workspaces",
    epoch: uuid(),
    generation,
  }, {
    eligible: () => isEligibleFeatureWindow(win),
    now: () => clock.now(),
    uuid,
    signal: new AbortController().signal,
    initialVisibilityCandidates: ["workspaces"],
    onClose,
  });
}

function rejectedBy(action: () => unknown, code: string) {
  try {
    action();
    return false;
  } catch (error) {
    return (error as Error).message === code;
  }
}

async function testDocumentReplacement() {
  const peer = await openTestWindow(false);
  try {
    await peer.delayedStartupPromise;
    const unaffected = await open(peer, 1);
    const other = unaffected.observe();
    try {
      const win = await openTestWindow(false);
      try {
        await win.delayedStartupPromise;
        const original = win.document;
        const selected = win.gBrowser.selectedTab;
        const member = win.gBrowser.addTab("about:blank", {
          inBackground: true,
          triggeringPrincipal: Services.scriptSecurityManager
            .getSystemPrincipal(),
        });
        const membership = uuid();
        member.setAttribute("floorpWorkspaceId", membership);
        let closed = 0;
        const session = await open(win, 1, () => closed++);
        const before = session.observe();
        assert(before.tabs.length > 0 && session.current, "active tab session");
        const row = before.tabs[win.gBrowser.tabs.indexOf(member)];
        assert(
          row && row.membership === membership && !row.hidden && !row.selected,
          "workspace member present",
        );
        session.apply(before.cursor, [row.ref]);
        assert(member.hidden, "session owns a native hide");
        let released = false;
        let witnessed = false;
        let retired = false;
        const onHide = (event: Event) => {
          if (!event.isTrusted || event.target !== original) return;
          witnessed = true;
          released = member.isConnected && !member.hidden &&
            member.getAttribute("floorpWorkspaceId") === membership &&
            win.gBrowser.selectedTab === selected;
          retired = !isTabRestoreReady(win) && !session.current &&
            closed === 1 &&
            rejectedBy(() => session.observe(), "RETIRED");
        };
        win.addEventListener("pagehide", onHide, true);
        try {
          await reloadBrowserDocument(win);
          assert(witnessed, "browser chrome pagehide observed");
          assert(retired, "old tab session revoked at pagehide before unload");
          assert(
            released,
            "owned hide released before unload without changing membership or selection",
          );
          assertEquals(closed, 1, "retired once");
          assert(
            win.document !== original && isTabRestoreReady(win),
            "replacement admitted independently",
          );
          const replacement = await open(win, 2);
          try {
            const after = replacement.observe();
            assert(
              rejectedBy(
                () => replacement.changes(before.cursor),
                "RESYNC_REQUIRED",
              ),
              "old cursor rejected",
            );
            assert(
              rejectedBy(() => session.changes(before.cursor), "RETIRED"),
              "old session inert",
            );
            assert(
              after.tabs.length > 0 && replacement.current,
              "replacement sees native tabs",
            );
            replacement.changes(after.cursor);
            assert(unaffected.current, "other document remains active");
            unaffected.changes(other.cursor);
          } finally {
            replacement.close();
          }
        } finally {
          win.removeEventListener("pagehide", onHide, true);
          session.close();
        }
      } finally {
        win.close();
      }
    } finally {
      unaffected.close();
    }
  } finally {
    peer.close();
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("TabSessionDocument.test.mts", [{
    name: "only the departing browser document loses tab access at pagehide",
    fn: testDocumentReplacement,
  }]);
}
