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
function open(
  win: Window,
  generation: number,
  onClose?: () => void,
  signal = new AbortController().signal,
) {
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
    signal,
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

async function testListenerRetirement(duringRegistration: boolean) {
  const win = await openTestWindow(false);
  try {
    await win.delayedStartupPromise;
    const container = win.gBrowser.tabContainer;
    const add = container.addEventListener.bind(container);
    const remove = container.removeEventListener.bind(container);
    const descriptors = Object.getOwnPropertyDescriptors(container);
    const controller = new AbortController();
    let interrupted: EventListener | undefined;
    let attached = false, closed = 0, attempts = 0;
    try {
      Object.defineProperty(container, "addEventListener", {
        configurable: true,
        value(
          type: string,
          fn: EventListener,
          options?: AddEventListenerOptions,
        ) {
          if (type === "TabMove" && !interrupted) {
            interrupted = fn;
            if (duringRegistration) controller.abort();
          }
          add(type, fn, options);
          if (type === "TabMove" && interrupted === fn) attached = true;
        },
      });
      Object.defineProperty(container, "removeEventListener", {
        configurable: true,
        value(type: string, fn: EventListener, options?: EventListenerOptions) {
          if (
            type === "TabMove" && interrupted === fn && ++attempts === 1 &&
            !duringRegistration
          ) {
            throw new Error("temporary removal failure");
          }
          remove(type, fn, options);
          if (type === "TabMove" && interrupted === fn) attached = false;
        },
      });
      const result = await open(win, 1, () => closed++, controller.signal).then(
        (session) => {
          session.close();
          return "admitted";
        },
        (error) => error.message,
      );
      assertEquals(
        result,
        duringRegistration ? "RETIRED" : "admitted",
        "only a completed registration delivers a session",
      );
      assert(interrupted && closed === 1, "one retirement");
      assertEquals(
        attempts,
        duringRegistration ? 1 : 2,
        "only a failed removal gets a second attempt",
      );
      assert(
        !attached,
        "retired TabMove listener was removed after its registration returned",
      );
    } finally {
      if (interrupted) remove("TabMove", interrupted);
      for (const name of ["addEventListener", "removeEventListener"] as const) {
        const previous = descriptors[name];
        if (previous) Object.defineProperty(container, name, previous);
        else Reflect.deleteProperty(container, name);
      }
    }
    const next = await open(win, 2);
    try {
      assert(
        next.current && next.observe().tabs.length > 0,
        "a fresh admission sees the live tabs",
      );
    } finally {
      next.close();
    }
  } finally {
    win.close();
  }
}

async function testRetainedAdmissionCallback(
  event: "abort" | "TabMove" | "SSWindowStateReady",
) {
  const { admitWorkspaceTabs } = ChromeUtils.importESModule(
    "resource://noraneko/modules/feature-host/WorkspaceTabSession.sys.mjs",
  ) as typeof import("../WorkspaceTabSession.sys.mts");
  const pref = "nora.dev.workspace_tab_session";
  const prefs = Services.prefs;
  const saved = prefs.prefHasUserValue(pref)
    ? prefs.getBoolPref(pref)
    : undefined;
  const win = await openTestWindow(false);
  const owner = new AbortController();
  const collect = async () => {
    await new Promise<void>((resolve) =>
      Services.tm.dispatchToMainThread(() => resolve())
    );
    Components.utils.forceGC();
    Components.utils.forceCC();
    Components.utils.forceGC();
  };
  let failed = 0;
  async function retire() {
    const session = await admitWorkspaceTabs(win, owner.signal);
    const lifetime = new WeakRef(session.signal);
    assert(
      session.current && lifetime.deref() === session.signal,
      "live signal control",
    );
    session.close();
    assert(
      session.signal.aborted && !owner.signal.aborted,
      "only Core's admission retired",
    );
    return lifetime;
  }
  try {
    await win.delayedStartupPromise;
    prefs.setBoolPref(pref, true);
    const target: EventTarget = event === "abort"
      ? owner.signal
      : event === "TabMove"
      ? win.gBrowser.tabContainer
      : win;
    const previous = Object.getOwnPropertyDescriptor(
      target,
      "removeEventListener",
    );
    const remove = target.removeEventListener.bind(target);
    let held: EventListener | undefined;
    try {
      Object.defineProperty(target, "removeEventListener", {
        configurable: true,
        value(type: string, fn: EventListener, options?: EventListenerOptions) {
          if (type !== event || (held && fn !== held)) {
            return remove(type, fn, options);
          }
          failed++;
          held = fn;
          throw new Error("owner refuses listener removal");
        },
      });
      const lifetime = await retire();
      assertEquals(failed, 2, "persistent removal failure was bounded");
      for (let i = 0; i < 3; i++) await collect();
      const next = await admitWorkspaceTabs(win, new AbortController().signal);
      try {
        owner.abort();
        assert(
          next.current && !next.signal.aborted,
          "late abort cannot stop the successor",
        );
        assert(
          !lifetime.deref(),
          "a retained " + event +
            " listener does not retain the retired Core signal",
        );
      } finally {
        next.close();
      }
    } finally {
      if (previous) {
        Object.defineProperty(target, "removeEventListener", previous);
      } else Reflect.deleteProperty(target, "removeEventListener");
      if (held) remove(event, held);
    }
  } finally {
    owner.abort();
    if (saved === undefined) prefs.clearUserPref(pref);
    else prefs.setBoolPref(pref, saved);
    win.close();
  }
}

export async function runAllTests(): Promise<void> {
  await runTests("TabSessionDocument.test.mts", [{
    name:
      "a caller retaining an abort listener cannot keep a retired Workspaces session alive",
    fn: () => testRetainedAdmissionCallback("abort"),
  }, {
    name:
      "a retained tab listener cannot keep a retired Workspaces session alive",
    fn: () => testRetainedAdmissionCallback("TabMove"),
  }, {
    name:
      "a retained restore listener cannot keep a retired Workspaces session alive",
    fn: () => testRetainedAdmissionCallback("SSWindowStateReady"),
  }, {
    name:
      "Core retires a listener even if it was registered after synchronous cancellation",
    fn: () => testListenerRetirement(true),
  }, {
    name:
      "Core retries a failed native listener removal once before the next admission",
    fn: () => testListenerRetirement(false),
  }, {
    name: "only the departing browser document loses tab access at pagehide",
    fn: testDocumentReplacement,
  }]);
}
