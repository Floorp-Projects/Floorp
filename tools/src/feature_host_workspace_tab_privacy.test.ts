// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertStrictEquals } from "@std/assert";

const root = new URL(
  "../../browser-features/chrome/common/workspaces/",
  import.meta.url,
);
// Use the actual membership codec and manager. Keep the synthetic chrome
// window and console local to each test. No profile or process-wide hooks.
const { zWorkspaceID } = await import(new URL("utils/type.ts", root).href);
const sources = await Promise.all([
  "utils/workspace-snapshot.ts",
  "utils/tab-replacement-lifecycle.ts",
  "workspacesTabManager.tsx",
].map(async (path) =>
  (await Deno.readTextFile(new URL(path, root)))
    .replace(/^import [^;]+;$/gm, "")
    .replace(/^export /gm, "")
));
const { create } = await import(
  "data:application/typescript," + encodeURIComponent(`
export function create({globalThis, document, Services, console, data, session, zWorkspaceID}) {
  const WORKSPACE_TAB_ATTRIBUTION_ID = "floorpWorkspaceId";
  const WORKSPACE_LAST_SHOW_ID = "floorpWorkspaceLastShowId";
  const WORKSPACE_PENDING_EXIT_PREF_NAME = "pending";
  const configStore = {closePopupAfterClick: false};
  const workspacesDataStore = {data};
  const enabled = () => true, workspaceConfigReady = enabled, workspaceDataReady = enabled;
  const createEffect = () => {}, onCleanup = () => {};
  const isRight = result => result._tag === "Right";
  ${sources.join("\n")}
  return new WorkspacesTabManager({}, data, session);
}
`)
);

const a = "11111111-1111-4111-8111-111111111111";
const b = "22222222-2222-4222-8222-222222222222";
const missing = "33333333-3333-4333-8333-333333333333";
const membership = "floorpWorkspaceId";
const url = "https://tab.invalid/workspace-title?form=synthetic-value";
const failure = new Error("/synthetic/profile " + url);
const fail = (): never => {
  throw failure;
};

function fixture(ids: string[], session?: object, brokenConsole = false) {
  const logs: unknown[][] = [];
  const record = (level: string) => (...args: unknown[]) => {
    logs.push([level, ...args]);
    if (brokenConsole) fail();
  };
  const document = { querySelectorAll: fail };
  const tabs = ids.map((id) => ({
    ownerDocument: document,
    isConnected: true,
    hasAttribute: (name: string) => name === membership,
    getAttribute: (name: string) => name === membership ? id : null,
  }));
  const opened: string[] = [];
  const gBrowser = {
    tabs,
    visibleTabs: tabs,
    selectedTab: tabs[0],
    addTab(target: string) {
      opened.push(target);
      return fail();
    },
    getBrowserForTab: fail,
    removeTab: fail,
  };
  let selected = a;
  const manager = create({
    zWorkspaceID,
    globalThis: Object.assign(new EventTarget(), { gBrowser }),
    document,
    Services: {
      prefs: { getBoolPref: () => false, getStringPref: () => url },
      scriptSecurityManager: { getSystemPrincipal: () => ({}) },
    },
    console: {
      debug: record("debug"),
      error: record("error"),
      warn: record("warn"),
      log: record("log"),
    },
    data: {
      size: 2,
      isWorkspaceID: (id: string) => id === a || id === b,
      getRawWorkspace: () => ({ userContextId: 0 }),
      getSelectedWorkspaceID: () => selected,
      getDefaultWorkspaceID: () => a,
      setCurrentWorkspaceID: (id: string) => selected = id,
    },
    session,
  });
  manager.active = true;
  return { manager, logs, opened, gBrowser, selected: () => selected };
}

Deno.test("unreadable and missing restored memberships log only their categories", () => {
  const { manager, logs, gBrowser, selected } = fixture([url, missing, b], {
    current: true,
    observe: () => ({ tabs: [] }),
    apply: () => {},
  });
  const original = gBrowser.selectedTab;
  manager.initializeWorkspace();
  assertStrictEquals(gBrowser.selectedTab, original);
  assertEquals(selected(), b);
  assertEquals(gBrowser.tabs.map((tab) => tab.getAttribute(membership)), [
    url,
    missing,
    b,
  ]);
  assertEquals(logs.flat().filter((arg) => arg === url || arg === missing), []);
  const types = new Set(logs.map((line) => line[1]));
  assertEquals(
    types,
    new Set([
      "WorkspacesTabManager: invalid workspace id format",
      "WorkspacesTabManager: workspace id not found in store",
    ]),
  );
  for (const message of logs) assertEquals(message, ["warn", message[1]]);
});

Deno.test("last-show, switch and fallback failures never print browser exceptions", () => {
  const { manager, opened, logs, selected } = fixture([a]);
  manager.changeWorkspace(b);
  assertEquals(selected(), a);
  assertEquals(opened, [url, url, "about:newtab"]);
  assertEquals(logs, [
    [
      "debug",
      "WorkspacesTabManager: failed to persist previous workspace last-show",
    ],
    ["error", "Failed to change workspace"],
    ["error", "Critical error handling workspace change"],
    ["debug", "gBrowser.addTab called in changeWorkspace"],
    ["error", "Fatal error creating new tab"],
  ]);
});

Deno.test("container and close failures with browsing data stay local to the operation", () => {
  const { manager, gBrowser, logs } = fixture([a, b]);
  assertEquals(
    manager.tabHasOriginUserContextId(gBrowser.selectedTab, 0),
    false,
  );
  assertEquals(manager.removeTabByWorkspaceId(b), false);
  assertEquals(gBrowser.tabs.length, 2);
  assertEquals(logs, [
    ["error", "[WorkspacesTabManager] Failed to inspect tab origin attributes"],
    ["error", "Error removing tab"],
  ]);
});

const unreadable = Object.defineProperty({}, "message", { get: fail });
Deno.test("a broken console cannot prevent restored selection or the native fallback", () => {
  const restored = fixture([url, missing, b], {
    current: true,
    observe: () => ({ tabs: [] }),
    apply() {},
  }, true);
  restored.manager.initializeWorkspace();
  assertEquals(restored.selected(), b);
  const legacy = fixture([a], undefined, true);
  legacy.manager.changeWorkspace(b);
  assertEquals(legacy.opened, [url, url, "about:newtab"]);
  assertEquals(legacy.selected(), a);
});

for (
  const [context, error, reason, brokenConsole] of [
    ["known rejection", new Error("STALE"), "STALE", false],
    ["unknown error", failure, "UNKNOWN", false],
    ["unreadable error message", unreadable, "UNKNOWN", false],
    ["console failure", failure, "UNKNOWN", true],
  ] as const
) {
  Deno.test(`managed visibility releases its session despite ${context}`, () => {
    let closed = 0;
    const { manager, logs } = fixture([b], {
      current: true,
      observe() {
        throw error;
      },
      close: () => closed++,
    }, brokenConsole);
    try {
      manager.updateTabsVisibility();
    } finally {
      assertEquals(closed, 1, "a diagnostic failure cannot prevent cleanup");
    }
    assertEquals(logs, [[
      "error",
      "[Workspaces] Visibility session unavailable",
      reason,
    ]]);
  });
}
