// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertStrictEquals, assertThrows } from "@std/assert";
import { workspaceVisibility } from "../../browser-features/chrome/common/workspaces/utils/workspace-visibility.ts";

const root = new URL(
  "../../browser-features/chrome/common/workspaces/",
  import.meta.url,
);
// Use the actual membership codec and manager. Keep the synthetic chrome
// window and console local to each test. No profile or process-wide hooks.
const { zWorkspaceID } = await import(new URL("utils/type.ts", root).href);
const sources = await Promise.all([
  "utils/workspace-log.ts",
  "workspacesDataManagerBase.tsx",
  "utils/workspaces-archive-service.ts",
  "utils/workspace-snapshot.ts",
  "utils/workspace-visibility.ts",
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
  const configStore = {closePopupAfterClick: false, exitOnLastTabClose: data.exit};
  const workspacesDataStore = {data, defaultID: data.defaultID, order: data.order};
  const WORKSPACE_EMPTY_DEFAULT_ID = "00000000-0000-0000-0000-000000000000";
  const selectedWorkspaceID = () => data.selected;
  const setSelectedWorkspaceID = value => data.selected = value;
  const setWorkspacesDataStore = (key, value) => workspacesDataStore[key] =
    typeof value === "function" ? value(workspacesDataStore[key]) : value;
  const enabled = () => true, workspaceConfigReady = enabled, workspaceDataReady = enabled;
  const createEffect = () => {}, onCleanup = () => {};
  const isRight = result => result._tag === "Right";
  ${sources.join("\n")}
  if (data instanceof Map) return {manager: new WorkspacesDataManager(), workspacesDataStore};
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

for (const broken of [false, true]) {
  Deno.test(`real workspace ID fallback keeps profile values private with broken console=${broken}`, () => {
    const logs: unknown[][] = [];
    function log(...args: unknown[]) {
      logs.push(args);
      if (broken) fail();
    }
    for (const method of ["getDefaultWorkspaceID", "getSelectedWorkspaceID"]) {
      const data = Object.assign(new Map([[a, {}]]), {
        defaultID: missing,
        selected: url,
      });
      const { manager, workspacesDataStore } = create({
        data,
        zWorkspaceID,
        console: { warn: log, info: log },
      });
      assertEquals(manager[method](), a);
      assertEquals(workspacesDataStore.defaultID, a);
      if (method === "getSelectedWorkspaceID") assertEquals(data.selected, a);
    }
    assertEquals(logs.length, 7);
    for (const args of logs) {
      assertEquals(args.length, 1);
      assertEquals(typeof args[0], "string");
      for (const value of [url, missing, a]) {
        assertEquals(String(args[0]).includes(value), false);
      }
    }
  });
}

const empty = "00000000-0000-0000-0000-000000000000";

function workspaceAllocator(candidates: string[]) {
  const original = { name: url, icon: "tree", userContextId: 12 };
  const data = Object.assign(new Map([[a, original]]), {
    defaultID: missing,
    selected: b,
    order: ["44444444-4444-4444-8444-444444444444"],
  });
  let calls = 0;
  const { manager, workspacesDataStore: store } = create({
    data,
    zWorkspaceID,
    Services: {
      uuid: {
        generateUUID() {
          if (++calls > 8) throw new Error("unbounded workspace ID retry");
          return "{" + candidates[Math.min(calls, candidates.length) - 1] + "}";
        },
      },
    },
  });
  return { manager, store, data, original, calls: () => calls };
}

for (
  const [label, reserved] of [
    ["record missing from order", a],
    ["order entry without a record", "44444444-4444-4444-8444-444444444444"],
    ["selected ID", b],
    ["default ID", missing],
    ["first-run placeholder", empty],
  ]
) {
  Deno.test("workspace creation retries a collision with " + label, () => {
    const fresh = "55555555-5555-4555-8555-555555555555";
    const f = workspaceAllocator([reserved, fresh]);
    assertEquals(f.manager.createWorkspace("new"), fresh);
    assertEquals(f.calls(), 2);
    assertEquals([...f.store.data.keys()], [a, fresh]);
    assertStrictEquals(f.store.data.get(a), f.original);
    assertEquals(f.store.data.get(fresh).name, "new");
    assertEquals(f.store.defaultID, missing);
    assertStrictEquals(f.store.order, f.data.order);
    assertEquals(f.data.selected, b);
  });
}

Deno.test("workspace ID exhaustion and invalid generation leave every record untouched", () => {
  for (const [value, retries] of [[a, 4], [url, 1]] as const) {
    const f = workspaceAllocator([value]);
    const error = assertThrows(() => f.manager.createWorkspace("new"), Error);
    assertEquals(error.message.includes(value), false);
    assertEquals(f.calls(), retries);
    assertStrictEquals(f.store.data, f.data);
    assertStrictEquals(f.store.data.get(a), f.original);
    assertEquals(f.store.data.size, 1);
    assertStrictEquals(f.store.order, f.data.order);
    assertEquals(f.store.defaultID, missing);
    assertEquals(f.data.selected, b);
  }
});

Deno.test("a retired owner cannot insert a fresh workspace during a retry", () => {
  const fresh = "55555555-5555-4555-8555-555555555555";
  const f = workspaceAllocator([missing, fresh]);
  const check = () => {
    if (f.calls() === 2) throw failure;
  };
  assertStrictEquals(
    assertThrows(() => f.manager.createWorkspace("new", check)),
    failure,
  );
  assertEquals(f.calls(), 2);
  assertStrictEquals(f.store.data, f.data);
  assertStrictEquals(f.store.data.get(a), f.original);
  assertEquals(f.store.data.has(fresh), false);
});

Deno.test("a fresh record starts with the archive's complete metadata or stays absent", () => {
  const source = "66666666-6666-4666-8666-666666666666";
  const fresh = "55555555-5555-4555-8555-555555555555";
  for (const icon of [{}, { icon: null }, { icon: "🦊" }]) {
    const f = workspaceAllocator([source, fresh]);
    const snapshot = {
      workspaceId: source,
      name: "restored",
      userContextId: 3,
      ...icon,
    };
    const created = f.manager.createWorkspace("restored", () => {}, snapshot);
    assertEquals(created, fresh);
    assertEquals(f.store.data.get(created), {
      name: "restored",
      userContextId: 3,
      isSelected: null,
      isDefault: null,
      ...icon,
    });
    assertStrictEquals(f.store.data.get(a), f.original);
  }
  const f = workspaceAllocator([fresh]);
  const invalid = {
    workspaceId: source,
    name: "restored",
    get userContextId() {
      return fail();
    },
  };
  assertStrictEquals(
    assertThrows(() =>
      f.manager.createWorkspace("restored", () => {}, invalid)
    ),
    failure,
  );
  assertStrictEquals(f.store.data, f.data);
  assertEquals(f.store.data.has(fresh), false);
});

function fixture(
  ids: string[],
  session?: object,
  brokenConsole = false,
  exit = false,
) {
  const logs: unknown[][] = [];
  const record = (level: string) => (...args: unknown[]) => {
    logs.push([level, ...args]);
    if (brokenConsole) fail();
  };
  const document = { querySelectorAll: fail };
  const tabs = ids.map((id) => ({
    ownerDocument: document,
    isConnected: true,
    hasAttribute: (name: string): boolean => name === membership,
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
  const lifetime = new AbortController();
  if (session) Object.assign(session, { signal: lifetime.signal });
  const manager = create({
    zWorkspaceID,
    globalThis: Object.assign(new EventTarget(), { gBrowser }),
    document,
    Services: {
      prefs: {
        getBoolPref: (key: string) =>
          exit && key === "browser.tabs.closeWindowWithLastTab",
        getStringPref: () => url,
      },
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
      exit,
      isWorkspaceID: (id: string) => id === a || id === b,
      getRawWorkspace: () => ({ userContextId: 0 }),
      getSelectedWorkspaceID: () => selected,
      getDefaultWorkspaceID: () => a,
      setCurrentWorkspaceID: (id: string) => selected = id,
    },
    session,
  });
  manager.active = true;
  return {
    manager,
    logs,
    opened,
    gBrowser,
    selected: () => selected,
    lifetime,
  };
}

Deno.test("a managed tab session can retire independently of the chrome owner", () => {
  const { manager, lifetime } = fixture([a], { current: true });
  assertEquals(manager.ownsTabVisibility(), true);
  lifetime.abort();
  assertEquals(manager.ownsTabVisibility(), false);
});

for (const exit of [false, true]) {
  Deno.test(
    "last-tab handling never appropriates a survivor with changing membership, exit=" +
      exit,
    () => {
      const { manager, gBrowser } = fixture([a, b], undefined, false, exit);
      const [closing, survivor] = gBrowser.tabs;
      let reads = 0, writes = 0, switches = 0;
      survivor.getAttribute = (key: string) =>
        key === membership ? (++reads === 1 ? b : a) : null;
      manager.setWorkspaceIdToAttribute = () => writes++;
      manager.changeWorkspace = () => switches++;
      manager.updateTabsVisibility = () => {};
      manager.reuseOrReplaceTrackedReplacement = () => null;
      manager.handleTabClose({ target: closing });
      assertEquals(reads > 0, true);
      assertEquals(writes, 0);
      assertEquals(switches, 0);
      assertStrictEquals(gBrowser.selectedTab, closing);
    },
  );
}

for (const change of ["none", "reassign", "close", "select", "restore"]) {
  Deno.test(
    "last-tab switch rechecks the survivor after native correction: " + change,
    () => {
      const session = { current: true, restoreEpoch: 0 };
      const { manager, gBrowser } = fixture([a, b, a], session);
      const [closing, survivor, native] = gBrowser.tabs;
      const switched: string[] = [];
      manager.firefoxReplacementTracker.finishTabClose = () => native;
      manager.unclaimedReplacement = () => true;
      manager.reuseOrReplaceTrackedReplacement = () => {
        switch (change) {
          case "reassign":
            survivor.getAttribute = (key: string) =>
              key === membership ? a : null;
            break;
          case "close":
            survivor.isConnected = false;
            gBrowser.tabs.splice(1, 1);
            break;
          case "select":
            manager.dataManagerCtx.setCurrentWorkspaceID(b);
            break;
          case "restore":
            session.restoreEpoch++;
            break;
        }
        return native;
      };
      manager.setWorkspaceIdToAttribute = fail;
      manager.changeWorkspace = (id: string) => switched.push(id);
      manager.handleTabClose({ target: closing });
      assertEquals(switched, change === "none" ? [b] : []);
      assertStrictEquals(gBrowser.selectedTab, closing);
    },
  );
}

function switchFixture(fault = "none") {
  const calls: string[] = [];
  let version = 0;
  const view = () => ({
    cursor: "selection",
    tabs: [a, b, a].map((membership, index) => ({
      membership,
      mutable: true,
      hidden: false,
      selected: index === 0,
      ref: "ref-" + index,
    })),
  });
  const session = {
    current: true,
    restoreEpoch: 0,
    close: fail,
    observe: view,
    recordLastShown: () => ({ revision: 1, durability: "memory" }),
    canMoveMember: () => true,
    captureMove() {
      calls.push("capture");
      const initial = version;
      return () => {
        calls.push("refresh");
        if (version !== initial) throw new Error("STALE");
        const result = view();
        if (fault === "hidden") result.tabs[1].hidden = true;
        if (fault === "reassigned") result.tabs[1].membership = a;
        if (fault === "lost") result.tabs[1].mutable = false;
        return result;
      };
    },
    selectMember(cursor: string, index: number, ref: string) {
      calls.push(cursor + "/" + index + "/" + ref);
      if (fault === "reject") return false;
      if (fault === "unknown") throw new Error("WRITE_OUTCOME_UNKNOWN");
      env.gBrowser.selectedTab = env.gBrowser.tabs[index];
      return { revision: 1, durability: "memory" };
    },
  };
  const env = fixture([a, b, a], session);
  Object.assign(env.gBrowser.tabs[0].ownerDocument, {
    querySelectorAll: () => [],
  });
  env.manager.visibilityUnclaimed = () => true;
  const replace = () => version++;
  return { ...env, session, calls, replace };
}

for (const exact of [true, false]) {
  for (
    const fault of [
      "none",
      "reject",
      "unknown",
      "identity",
      "hidden",
      "reassigned",
      "lost",
    ]
  ) {
    Deno.test(
      "managed switch uses Core for " + (exact ? "exact" : "remembered") +
        " member: " + fault,
      () => {
        const { manager, gBrowser, calls, replace, selected, opened } =
          switchFixture(fault);
        const [source, target] = gBrowser.tabs;
        const offered = Object.assign(target, { hidden: exact });
        manager.revealBeforeSelection = () => {
          if (fault === "identity") replace();
          offered.hidden = false;
          return true;
        };
        let applied = 0;
        manager.updateTabsVisibility = () => applied++;
        manager.changeWorkspace(b, exact ? offered : undefined);
        const requested = ["none", "reject", "unknown"].includes(fault);
        assertEquals(calls, [
          "capture",
          "refresh",
          ...(requested ? ["selection/1/ref-1"] : []),
        ]);
        assertEquals(opened, []);
        assertEquals(applied, fault === "none" ? 1 : 0);
        assertEquals(selected(), fault === "none" ? b : a);
        assertStrictEquals(
          gBrowser.selectedTab,
          fault === "none" ? target : source,
        );
      },
    );
  }
}

for (
  const at of [
    "destination",
    "marker",
    "lookup",
    "resolved",
    "revealed",
    "commit",
  ]
) {
  for (const change of ["select", "restore", "retire"]) {
    Deno.test("managed switch stops on " + change + " during " + at, () => {
      const { session, manager, gBrowser, selected, opened } = switchFixture();
      const [source, target, latest] = gBrowser.tabs;
      let changed = false;
      const interrupt = (stage: string) => {
        if (changed || stage !== at) return;
        changed = true;
        if (change === "select") gBrowser.selectedTab = latest;
        if (change === "restore") session.restoreEpoch++;
        if (change === "retire") session.current = false;
      };
      let stage = "destination", reveals = 0, applied = 0;
      manager.dataManagerCtx.getRawWorkspace = () => {
        interrupt(stage);
        return { userContextId: 0 };
      };
      const readSource = source.getAttribute;
      source.getAttribute = (key) => {
        if (key === membership) interrupt("marker");
        return readSource(key);
      };
      const readTarget = target.getAttribute;
      target.getAttribute = (key) => {
        if (key === "floorpWorkspaceLastShowId") interrupt("lookup");
        return readTarget(key);
      };
      manager.resolveSwitchTab = () => {
        interrupt("resolved");
        return target;
      };
      manager.revealBeforeSelection = () => {
        reveals++;
        stage = "revealed";
        return true;
      };
      manager.visibilityUnclaimed = () => {
        stage = "commit";
        return true;
      };
      manager.updateTabsVisibility = () => applied++;
      manager.changeWorkspace(b);
      assertEquals(changed, true);
      assertEquals(selected(), a);
      assertEquals(applied, 0);
      assertEquals(opened, []);
      assertStrictEquals(
        gBrowser.selectedTab,
        change === "select" ? latest : at === "commit" ? target : source,
      );
      assertEquals(reveals, ["revealed", "commit"].includes(at) ? 1 : 0);
    });
  }
}

for (
  const fault of [
    "none",
    "already-loaded",
    "still-pending",
    "twice",
    "retired",
    "redirect",
  ]
) {
  Deno.test(
    "a native lazy selection needs its own completed restore: " + fault,
    () => {
      const { session, manager, gBrowser, selected, opened } = switchFixture();
      const [source, target, latest] = gBrowser.tabs;
      let pending = fault !== "already-loaded", active = source, selections = 0;
      const has = target.hasAttribute;
      target.hasAttribute = (name) => name === "pending" ? pending : has(name);
      Object.defineProperty(gBrowser, "selectedTab", {
        get: () => active,
        set: (tab: typeof source) => {
          selections++;
          active = fault === "redirect" ? latest : tab;
          session.restoreEpoch += fault === "twice" ? 2 : 1;
          if (fault === "retired") session.current = false;
          pending = fault === "still-pending";
        },
      });
      manager.resolveSwitchTab = () => target;
      manager.visibilityUnclaimed = () => true;
      let applied = 0;
      manager.updateTabsVisibility = () => applied++;
      manager.changeWorkspace(b);
      assertEquals(selections, 1);
      assertEquals(opened, []);
      assertStrictEquals(active, fault === "redirect" ? latest : target);
      assertEquals(selected(), fault === "none" ? b : a);
      assertEquals(applied, fault === "none" ? 1 : 0);
    },
  );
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

for (const operation of ["refresh", "switch"]) {
  for (
    const fault of [
      "retire",
      "select",
      "restore",
      "membership",
      "workspace",
      "newer-marker",
      "after-clear",
      "none",
    ]
  ) {
    Deno.test(
      operation + " protects the previous last-show annotation on " + fault,
      () => {
        const session = {
          current: true,
          restoreEpoch: 0,
          observe: () => ({
            cursor: "cursor",
            tabs: [a, a, b].map((membership, i) => ({
              ref: "tab" + i,
              membership,
              selected: i === 0,
            })),
          }),
          recordLastShown(
            cursor: string,
            index: number,
            ref: string,
            id: string,
            action: string,
          ) {
            assertEquals([cursor, ref, id], ["cursor", "tab" + index, a]);
            const target = gBrowser.tabs[index] as unknown as {
              setAttribute(name: string, value: string): void;
              removeAttribute(name: string): void;
            };
            if (action === "forget") {
              assertEquals(index, 1);
              target.removeAttribute(marker);
            } else {
              assertEquals(index, 0);
              assertEquals(action, operation);
              target.setAttribute(marker, id);
            }
            requests.push(action);
            return { revision: requests.length, durability: "memory" };
          },
          apply: () => {},
          close() {
            this.current = false;
          },
        };
        const { manager, gBrowser, lifetime } = fixture([a, a, b], session);
        const [source, previous] = gBrowser.tabs;
        const marker = "floorpWorkspaceLastShowId";
        const writes: string[] = [];
        const requests: string[] = [];
        let owner = a;
        Object.assign(source, {
          getAttribute(key: string) {
            return key === membership ? owner : null;
          },
          setAttribute(key: string, value: string) {
            writes.push(key + "=" + value);
          },
        });
        Object.assign(previous, {
          getAttribute(key: string) {
            if (key === marker && fault === "newer-marker") return b;
            return key === marker || key === membership ? a : null;
          },
          removeAttribute(key: string) {
            writes.push("-" + key);
            if (fault === "after-clear") lifetime.abort();
          },
        });
        let lookedUp = false;
        Object.assign(source.ownerDocument, {
          querySelectorAll() {
            lookedUp = true;
            if (fault === "retire") lifetime.abort();
            if (fault === "select") gBrowser.selectedTab = previous;
            if (fault === "restore") session.restoreEpoch++;
            if (fault === "membership") owner = b;
            if (fault === "workspace") {
              manager.dataManagerCtx.setCurrentWorkspaceID(b);
            }
            return [previous];
          },
        });
        manager.resolveSwitchTab = () => null;
        if (operation === "refresh") manager.updateTabsVisibility();
        else manager.changeWorkspace(b);
        assertEquals(lookedUp, true);
        assertEquals(
          requests,
          fault === "none"
            ? ["forget", operation]
            : fault === "after-clear"
            ? ["forget"]
            : [],
        );
        assertEquals(
          writes,
          fault === "none"
            ? ["-" + marker, marker + "=" + a]
            : fault === "after-clear"
            ? ["-" + marker]
            : [],
        );
      },
    );
  }
}

for (const operation of ["refresh", "switch"]) {
  for (const failure of ["false", "unknown"]) {
    Deno.test(
      "managed " + operation + " cannot fall back after marker outcome " +
        failure,
      () => {
        const writes: string[] = [];
        const commands: string[] = [];
        const { manager, gBrowser, selected } = fixture([a, b], {
          current: true,
          restoreEpoch: 0,
          observe: () => ({
            cursor: "now",
            tabs: [a, b].map((membership, i) => ({
              ref: String(i),
              membership,
              selected: i === 0,
            })),
          }),
          recordLastShown(
            value: string,
            index: number,
            ref: string,
            id: string,
            mode: string,
          ) {
            commands.push([value, index, ref, id, mode].join());
            if (failure === "unknown") throw new Error("WRITE_OUTCOME_UNKNOWN");
            return false;
          },
          apply: () => writes.push("apply"),
          close: () => {},
        });
        const tab = gBrowser.selectedTab;
        Object.assign(tab.ownerDocument, { querySelectorAll: () => [] });
        Object.assign(tab, {
          setAttribute() {
            writes.push("direct");
          },
        });
        manager.resolveSwitchTab = () => {
          writes.push("select");
          return null;
        };
        if (operation === "switch") manager.changeWorkspace(b);
        else manager.updateTabsVisibility();
        assertEquals(commands, [["now", 0, "0", a, operation].join()]);
        assertEquals(writes, []);
        assertEquals(selected(), a);
        assertStrictEquals(gBrowser.selectedTab, tab);
      },
    );
  }
}

Deno.test("a newer workspace selection during observation supersedes an older refresh", () => {
  let applied = 0;
  const session = {
    current: true,
    restoreEpoch: 0,
    observe() {
      manager.dataManagerCtx.setCurrentWorkspaceID(b);
      return { tabs: [] };
    },
    apply: () => applied++,
  };
  const { manager, selected } = fixture([b, a], session);
  manager.updateTabsVisibility();
  assertEquals(selected(), b);
  assertEquals(applied, 0);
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

for (const failOpens of [1, 2]) {
  for (const claim of ["membership", "hidden", "redirect"]) {
    Deno.test(
      "legacy fallback " + failOpens + " preserves a new " + claim + " claim",
      () => {
        const { manager, gBrowser, selected } = fixture([a]);
        const original = gBrowser.selectedTab;
        const other = { ...original };
        let owner = claim === "membership" ? b : a;
        let writes = 0;
        const tab = {
          ...original,
          hidden: claim === "hidden",
          getAttribute: (key: string) => key === membership ? owner : null,
          setAttribute: (key: string, value: string) => {
            if (key === membership) {
              owner = value;
              writes++;
            }
          },
        };
        const attempts: string[] = [];
        Object.assign(gBrowser, {
          addTab(target: string) {
            attempts.push(target);
            if (attempts.length <= failOpens) return fail();
            gBrowser.tabs.push(tab);
            if (claim === "redirect") {
              gBrowser.tabs.push(other);
              gBrowser.selectedTab = other;
            }
            return tab;
          },
        });
        manager.changeWorkspace(b);
        assertEquals(
          attempts,
          failOpens === 1 ? [url, url] : [url, url, "about:newtab"],
        );
        assertEquals(writes, 0);
        assertEquals(owner, claim === "membership" ? b : a);
        assertStrictEquals(
          gBrowser.selectedTab,
          claim === "redirect" ? other : original,
        );
        assertEquals(selected(), a);
      },
    );
  }
}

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

Deno.test("workspace visibility needs no tab identity and never conceals the selection", () => {
  for (const selected of [false, true]) {
    for (const hidden of [false, true]) {
      for (const hiddenByOwner of [false, true]) {
        const state = Object.freeze({ selected, hidden, hiddenByOwner });
        assertEquals(
          workspaceVisibility("current", state),
          hidden ? "show" : "keep",
        );
        assertEquals(
          workspaceVisibility("other", state),
          selected ? "keep" : "hide",
        );
        assertEquals(
          workspaceVisibility("unavailable", state),
          hiddenByOwner ? "show" : "keep",
        );
      }
    }
  }
});

Deno.test("managed visibility applies only eligible references against the offered cursor", () => {
  const tabs = Object.freeze([
    { membership: b, selected: true },
    { membership: a, hidden: true },
    { membership: b },
    { membership: missing, hidden: true },
    { membership: null, hidden: true },
    { membership: missing, hidden: true, hiddenByOwner: true },
    { membership: b, hidden: true },
    { membership: a },
    { membership: "{" + a + "}", hidden: true },
    { membership: "{" + b + "}" },
    { membership: a, hidden: true, mutable: false },
    { membership: b, mutable: false },
    { membership: missing, hidden: true, hiddenByOwner: true, mutable: false },
  ].map((row, i) =>
    Object.freeze({
      mutable: true,
      selected: false,
      hidden: false,
      hiddenByOwner: false,
      ref: "ref" + i,
      ...row,
    })
  ));
  const calls: unknown[][] = [];
  const requests: unknown[][] = [];
  const { manager, logs } = fixture([b], {
    current: true,
    observe: () => Object.freeze({ cursor: "original", tabs }),
    assignMissingMember: (...args: unknown[]) => {
      // A null membership may be an unreadable annotation. A refusal
      // leaves this row untouched and the original observation valid.
      requests.push(args);
      return false;
    },
    apply: (...args: unknown[]) => calls.push(args),
    close: fail,
  });
  manager.updateTabsVisibility();
  assertEquals(requests, [["original", 4, "ref4", a]]);
  assertEquals(calls, [["original", ["ref2", "ref6", "ref9"], [
    "ref1",
    "ref5",
    "ref8",
  ]]]);
  assertEquals(logs, []);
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
