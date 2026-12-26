// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { batch } from "solid-js";
import { ExplicitTabUserContextOperations } from "../../browser-features/chrome/common/workspaces/utils/explicit-tab-user-context.ts";

// Run the actual archive, snapshot and tab-removal methods in the same
// synthetic browser. No profile files or live window services are involved.
const root = new URL(
  "../../browser-features/chrome/common/workspaces/",
  import.meta.url,
);
const [logSource, archiveSource, ...sources] = await Promise.all([
  "utils/workspace-log.ts",
  "utils/workspaces-archive-service.ts",
  "utils/tab-replacement-lifecycle.ts",
  "utils/workspace-snapshot.ts",
  "utils/workspace-visibility.ts",
  "workspacesTabManager.tsx",
  "workspacesService.ts",
].map(async (path) =>
  (await Deno.readTextFile(new URL(path, root)))
    .replace(/^import [^;]+;$/gm, "")
    .replace(/^export /gm, "")
));
const { create, archiveWithIO } = await import(
  "data:application/typescript," + encodeURIComponent(`
export function archiveWithIO(IOUtils) {
  const PathUtils = {profileDir: "profile", join: (...parts) => parts.join("/")};
  const Services = {uuid: {generateUUID: () => "{archive}"}};
  ${logSource}
  ${archiveSource}
  return new WorkspacesArchiveService();
}
export function create(input) {
  const console = input.console;
  const {globalThis, Services, document, ChromeUtils, workspacesDataStore, setWorkspacesDataStore} = input;
  const window = globalThis;
  const Ci = { nsIWebProgressListener: { LOCATION_CHANGE_ERROR_PAGE: 1 } };
  const WORKSPACE_TAB_ATTRIBUTION_ID = "floorpWorkspaceId";
  const WORKSPACE_TAB_MOVED_EVENT = "move";
  const WORKSPACE_LAST_SHOW_ID = "floorpWorkspaceLastShowId";
  const workspaceConfigReady = () => true, workspaceDataReady = () => true;
  const zWorkspaceID = {decode: right => ({right})}, isRight = () => true;
  const applyWorkspaceModalResult = (latest, result) => ({ ...latest, ...result });
  const i18next = { t: () => "New workspace" };
  const { batch } = input;
  ${logSource}
  ${sources.join("\n")}
  return {WorkspacesService, WorkspacesTabManager};
}
`)
);

const id = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const membership = "floorpWorkspaceId";

function tab(index: number) {
  const attrs = new Map([[membership, id]]);
  const url = "about:robots#" + index;
  return {
    state: JSON.stringify({ entries: [{ url }], index: 1 }),
    linkedBrowser: {
      browsingContext: { originAttributes: { userContextId: 0 } },
      currentURI: { spec: url },
      loadURI: (_uri: { spec: string }) => {},
    },
    isConnected: true,
    pinned: false,
    hidden: false,
    hasAttribute: (key: string) => attrs.has(key),
    getAttribute: (key: string) => attrs.get(key) ?? null,
    setAttribute: (key: string, value: string) => attrs.set(key, value),
    removeAttribute: (key: string) => attrs.delete(key),
  };
}
type Tab = ReturnType<typeof tab>;

function siblingWindow() {
  const selectedTab = tab(3);
  selectedTab.setAttribute(membership, other);
  return {
    closed: false,
    isPrivate: false,
    gBrowserInit: { delayedStartupFinished: true },
    gBrowser: { selectedTab, tabs: [selectedTab] },
    workspacesFuncs: { ownsTabVisibility: () => true },
  };
}

function fixture() {
  const logs: unknown[][] = [];
  const log = (...args: unknown[]) => {
    logs.push(args);
    if (api.brokenConsole) throw new Error("console unavailable");
  };
  const explicit = new ExplicitTabUserContextOperations();
  const lifetime = new AbortController();
  const pending = new Set<ReturnType<typeof setTimeout>>();
  const contexts: (number | null)[] = [];
  const opened: string[] = [];
  const skips: (boolean | undefined)[] = [];
  const tabs = [tab(1), tab(2)];
  const events: string[] = [];
  const siblings: ReturnType<typeof siblingWindow>[] = [];
  const data = new Map(
    [id, other].map((key) => [key, { name: key, userContextId: 0 }]),
  );
  const api = {
    active: true,
    brokenConsole: false,
    enumerationFailed: false,
    dataWrites: 0,
    navigation: "normal",
    hook: (_name: string) => {},
    archive: {
      tabs: [] as {
        url: string;
        state: unknown;
        pinned: boolean;
        isSelected?: boolean;
        userContextId?: number;
      }[],
      workspace: { name: "Saved" },
    },
    count: 0,
  };
  function record(name: string) {
    events.push(name);
    api.hook(name);
  }
  type Listener = { onLocationChange(...args: unknown[]): void };
  const listeners = new Set<Listener>();
  type Opening = (event: { target: Tab; isTrusted: boolean }) => void;
  const opening = new Set<Opening>();
  const loads = new WeakMap<Tab, object>();
  const browser = {
    floorpTabLoadToken: (tab: Tab) => loads.get(tab) ?? null,
    tabContainer: new EventTarget(),
    addTabsProgressListener: (listener: Listener) => listeners.add(listener),
    removeTabsProgressListener: (listener: Listener) =>
      listeners.delete(listener),
    tabs,
    selectedTab: tabs[0],
    removeTab(t: Tab) {
      tabs.splice(tabs.indexOf(t), 1);
      t.isConnected = false;
      record("close");
    },
    addTab(
      url: string,
      options: { userContextId: number; skipLoad?: boolean },
    ) {
      opened.push(url);
      skips.push(options.skipLoad);
      contexts.push(explicit.consumeNext());
      const t = tab(tabs.length + 1);
      Object.assign(t, { ownerDocument: document });
      const owner = t.linkedBrowser;
      owner.browsingContext.originAttributes.userContextId =
        options.userContextId ?? 0;
      owner.currentURI = { spec: "about:blank" };
      owner.loadURI = (uri) => {
        record("navigate");
        if (api.navigation === "silent") return;
        queueMicrotask(() => {
          owner.currentURI = api.navigation === "wrong"
            ? { spec: "about:robots#other" }
            : uri;
          for (const listener of listeners) {
            listener.onLocationChange(
              owner,
              { isTopLevel: true },
              null,
              owner.currentURI,
              api.navigation === "failed" ? 1 : 0,
            );
          }
        });
      };
      tabs.push(t);
      // Model trusted TabOpen and the manager's assignment to the current
      // workspace before any test hook can claim this tab.
      t.setAttribute(membership, manager.getSelectedWorkspaceID());
      loads.set(t, {});
      for (const listener of opening) listener({ target: t, isTrusted: true });
      record("open");
      return t;
    },
    getBrowserForTab: (t: Tab) => t.linkedBrowser,
    pinTab(t: Tab) {
      record("pin");
      t.pinned = true;
    },
  };
  const session = {
    promiseInitialized: Promise.resolve(),
    getCustomTabValue: (_tab: Tab, _key: string) => "",
    getTabState(t: Tab) {
      record("read");
      return t.state;
    },
    setTabState(t: Tab, value: string) {
      record("restore");
      t.state = value;
    },
  };
  const owner = {
    addEventListener: (type: string, listener: Opening) => {
      if (type === "TabOpen") opening.add(listener);
    },
    removeEventListener: (type: string, listener: Opening) => {
      if (type === "TabOpen") opening.delete(listener);
    },
    gBrowser: browser,
    TabContextMenu: { contextTab: tabs[0] },
    dispatchEvent(event: Event) {
      record(event.type);
      return true;
    },
    closed: false,
    isPrivate: false,
    gBrowserInit: { delayedStartupFinished: true },
    workspacesFuncs: { ownsTabVisibility: () => api.active },
    SessionStore: session,
    setTimeout: (fn: () => void) => {
      const timer = setTimeout(fn, 0);
      pending.add(timer);
      return timer;
    },
    clearTimeout: (timer: ReturnType<typeof setTimeout>) => {
      pending.delete(timer);
      clearTimeout(timer);
    },
  };
  const store = { data, order: [...data.keys()] };
  const document = {
    querySelectorAll: (selector: string) =>
      tabs.filter((t) =>
        t.getAttribute(membership) === (selector.includes(other) ? other : id)
      ),
  };
  for (const t of tabs) Object.assign(t, { ownerDocument: document });
  const { WorkspacesService, WorkspacesTabManager } = create({
    batch,
    console: { error: log, warn: log, info: log, debug: log },
    globalThis: owner,
    document,
    ChromeUtils: {
      importESModule: () => ({
        SessionStore: session,
        PrivateBrowsingUtils: {
          isWindowPrivate: (win: { isPrivate: boolean }) => win.isPrivate,
        },
      }),
    },
    Services: {
      wm: {
        getEnumerator(type: string) {
          assertEquals(type, "navigator:browser");
          if (api.enumerationFailed) throw new Error("window list unavailable");
          return [owner, ...siblings];
        },
      },
      scriptSecurityManager: { getSystemPrincipal: () => ({}) },
      io: { newURI: (spec: string) => ({ spec }) },
    },
    workspacesDataStore: store,
    setWorkspacesDataStore: (
      key: string,
      update: (list: string[]) => string[],
    ) => {
      if (key === "order") store.order = update(store.order);
      else if (key === "data") {
        const next = (update as unknown as (map: typeof data) => typeof data)(
          store.data,
        );
        if (next !== store.data) {
          store.data = next;
          api.dataWrites++;
        }
      }
    },
  });
  const manager = {
    isWorkspaceID: (key: string) => data.has(key),
    getSelectedWorkspaceID: () => other,
    getDefaultWorkspaceID: () => other,
    getRawWorkspace: (key: string) => data.get(key),
    createWorkspace: () => {
      record("create");
      return id;
    },
    deleteWorkspace: (key: string) => {
      record("delete");
      // WorkspacesDataManager.deleteWorkspace updates the data store once.
      api.dataWrites++;
      data.delete(key);
    },
  };
  const tabManager = Object.assign(
    Object.create(WorkspacesTabManager.prototype),
    {
      ownsTabVisibility: () => api.active,
      hasCurrentWindow: () => api.active,
      dataManagerCtx: manager,
      updateTabsVisibility: () => {},
    },
  );
  const service = Object.assign(Object.create(WorkspacesService.prototype), {
    explicitTabUserContextOperations: explicit,
    archiveLifetime: lifetime,
    tabManagerCtx: tabManager,
    dataManagerCtx: manager,
    syncController: { deleteWorkspace: () => Promise.resolve(record("sync")) },
    archiveService: {
      saveSnapshot: (saved: typeof api.archive) => {
        api.archive = saved;
        record("save");
        return Promise.resolve("archive");
      },
      loadSnapshot: () => Promise.resolve(api.archive),
      removeSnapshot: (_id: string, canRemove: () => boolean) => {
        record("lookup");
        if (!canRemove()) return Promise.resolve(false);
        record("discard");
        return Promise.resolve(true);
      },
    },
    changeWorkspace: () => record("select"),
  });
  return {
    owner,
    logs,
    lifetime,
    pending,
    contexts,
    opened,
    skips,
    api,
    tabManager,
    browser,
    tabs,
    service,
    data,
    store,
    siblings,
    events,
    session,
    listeners,
    loads,
    opening,
  };
}

Deno.test("archive restoration yields a newly claimed tab before writing saved content", async () => {
  for (const legacy of [true, false]) {
    for (
      const change of [
        "navigation",
        "unrelated",
        "membership",
        "selection",
        "metadata",
        "listener",
        "control",
      ]
    ) {
      const f = fixture();
      const url = "about:robots#saved";
      f.api.archive.tabs = [{
        state: legacy ? null : { entries: [{ url }] },
        url,
        pinned: false,
      }];
      const previous = f.browser.selectedTab;
      const listen = f.browser.addTabsProgressListener;
      f.browser.addTabsProgressListener = (listener) => {
        const result = listen(listener);
        if (change === "listener") f.loads.set(f.tabs.at(-1)!, {});
        return result;
      };
      f.api.hook = (event) => {
        if (event !== "open") return;
        const tab = f.tabs.at(-1)!;
        if (change === "navigation") f.loads.set(tab, {});
        if (change === "unrelated") f.loads.set(previous, {});
        if (change === "membership") tab.setAttribute(membership, "unknown");
        if (change === "selection") f.browser.selectedTab = tab;
        if (change === "metadata") {
          const remove = tab.removeAttribute;
          tab.removeAttribute = (key) => {
            const result = remove(key);
            if (key === "floorpWorkspaceLastShowId") f.loads.set(tab, {});
            return result;
          };
        }
      };
      const ok = change === "control" || change === "unrelated" ||
        (change === "listener" && !legacy);
      assertEquals(
        await f.service.restoreArchivedWorkspace("archive"),
        ok ? id : null,
        change,
      );
      assertEquals(f.events.includes("discard"), ok, change);
      assertEquals(
        f.events.includes(legacy ? "navigate" : "restore"),
        ok,
        change,
      );
      assertEquals(f.tabs.length, 3, change);
      assertEquals(f.opening.size, 0, change);
      assertEquals(f.listeners.size, 0, change);
      if (change === "membership") {
        assertEquals(f.tabs.at(-1)!.getAttribute(membership), "unknown");
      }
      if (change === "navigation") {
        assertEquals(f.tabs.at(-1)!.getAttribute(membership), other);
      }
      if (change === "selection") {
        assert(f.browser.selectedTab === f.tabs.at(-1));
      }
    }
  }
});

Deno.test("retirement synchronously releases the legacy URL wait and rejects late delivery", async () => {
  const { api, service, events, lifetime, listeners, pending } = fixture();
  api.archive.tabs = [{
    state: null,
    url: "about:robots#legacy",
    pinned: true,
  }];
  let released = false;
  api.hook = (step) => {
    if (step !== "navigate") return;
    lifetime.abort();
    released = listeners.size === 0 && pending.size === 0;
  };
  assertEquals(await service.restoreArchivedWorkspace("archive"), null);
  assert(released);
  assertEquals(events, ["create", "open", "navigate"]);
});

Deno.test("saved container is explicit and authoritative on creation and before archive removal", async () => {
  for (const legacy of [false, true]) {
    for (const mismatch of ["open", "lookup", "none"]) {
      const { api, service, tabs, events, contexts, opened } = fixture();
      api.archive.tabs = [{
        state: legacy ? null : { entries: [{ url: "about:robots#1" }] },
        url: "about:robots#1",
        pinned: false,
        userContextId: 7,
      }];
      api.hook = (step) => {
        if (step === mismatch) {
          tabs.at(-1)!.linkedBrowser.browsingContext.originAttributes
            .userContextId = 3;
        }
      };
      assertEquals(
        await service.restoreArchivedWorkspace("archive"),
        mismatch === "none" ? id : null,
        mismatch,
      );
      assertEquals(contexts, [7]);
      assertEquals(opened, ["about:blank"]);
      if (mismatch === "open") {
        assert(!events.includes(legacy ? "navigate" : "restore"));
      }
      assertEquals(events.includes("discard"), mismatch === "none");
    }
  }
});

Deno.test("URL-only restoration requires the expected top-level location through archive removal", async () => {
  for (const mode of ["silent", "wrong", "failed", "changed", "normal"]) {
    const { api, service, tabs, listeners, events } = fixture();
    api.navigation = mode;
    api.archive.tabs = [{
      state: null,
      url: "about:robots#expected",
      pinned: false,
    }];
    api.hook = (step) => {
      if (mode === "changed" && step === "lookup") {
        tabs.at(-1)!.linkedBrowser.currentURI.spec = "about:blank";
      }
    };
    if (mode === "normal") {
      assertEquals(await service.restoreArchivedWorkspace("archive"), id, mode);
    } else if (mode === "changed") {
      assertEquals(
        await service.restoreArchivedWorkspace("archive"),
        null,
        mode,
      );
    } else {
      await assertRejects(
        () => service.restoreArchivedWorkspace("archive"),
        Error,
        "archive-restore-partial-failure",
        mode,
      );
    }
    assertEquals(events.includes("discard"), mode === "normal", mode);
    assertEquals(listeners.size, 0, mode);
  }
});

Deno.test("restored state uses the recreated membership in both Runtime representations", async () => {
  const { api, service, tabs } = fixture();
  api.archive.tabs = [{
    state: { floorpWorkspaceId: other, entries: [{ url: "about:robots#1" }] },
    url: "about:robots#1",
    pinned: false,
  }];
  assertEquals(await service.restoreArchivedWorkspace("archive"), id);
  const state = JSON.parse(tabs.at(-1)!.state);
  assertEquals(state.attributes.floorpWorkspaceId, id);
  assertEquals(state.floorpWorkspaceId, id);
});

Deno.test("unreadable SessionStore state never becomes a destructive URL-only archive", async () => {
  for (const failure of ["initialization", "read", "malformed"]) {
    const { session, tabs, service, events, data, api } = fixture();
    if (failure === "initialization") {
      session.promiseInitialized = Promise.reject(new Error("unavailable"));
    }
    if (failure === "read") {
      api.hook = (name) => {
        if (name === "read" && ++api.count === 2) {
          throw new Error("read unavailable");
        }
      };
    }
    if (failure === "malformed") tabs[1].state = "[]";
    assertEquals(await service.archiveWorkspace(id), null, failure);
    assert(data.has(id));
    assertEquals(tabs.length, 2);
    assertEquals(
      events.filter((n) => ["save", "sync", "close", "delete"].includes(n)),
      [],
    );
  }
});

Deno.test("unusable history cannot authorize closing the live workspace", async () => {
  for (
    const state of [
      { entries: [] },
      { entries: [{ url: "about:robots#2" }], index: 2 },
      { entries: [{}, { url: "about:robots#2" }] },
    ]
  ) {
    const { tabs, service, events, data } = fixture();
    tabs[1].state = JSON.stringify(state);
    assertEquals(await service.archiveWorkspace(id), null);
    assert(data.has(id));
    assertEquals(tabs.length, 2);
    assertEquals(events.filter((n) => n !== "read"), []);
  }
});

Deno.test("a corrupt archive never creates even the first workspace or tab", async () => {
  const url = "about:robots#2";
  const legacy = { state: null, url: "about:robots#1", pinned: false };
  for (
    const rows of [
      { length: 0 },
      [legacy, null],
      ...[
        { entries: [] },
        { entries: { length: 0 } },
        { entries: [{ url }, {}] },
        { entries: [{ url }], index: 0 },
        { entries: [{ url }], index: 1.5 },
        { entries: [{ url }], userContextId: 7 },
        { entries: [{ url }], extData: { sample: 42 } },
      ].map((state) => [legacy, { state, url, pinned: false }]),
    ]
  ) {
    const { api, events, service, data, store } = fixture();
    Object.assign(api.archive, { tabs: rows });
    assertEquals(await service.restoreArchivedWorkspace("archive"), null);
    assertEquals(events, []);
    assertEquals(store.order, [...data.keys()]);
    assertEquals(api.dataWrites, 0);
  }
});

Deno.test("genuinely empty workspaces and blank tabs are still restorable", async () => {
  for (const blank of [false, true]) {
    const { api, events, service } = fixture();
    if (blank) {
      api.archive.tabs = [{
        state: { entries: [], index: 0 },
        url: "about:blank",
        pinned: false,
      }];
    }
    assertEquals(await service.restoreArchivedWorkspace("archive"), id);
    assertEquals(events.includes("open"), blank);
    assert(events.includes("discard"));
  }
});

for (const destination of ["capture", "archive"]) {
  Deno.test(
    "Core session-only IDs stay out of workspace " + destination +
      " without changing other data",
    async () => {
      for (const candidate of ["v1:" + id, "v1:unknown", "v2:" + id, ""]) {
        const { api, tabs, service } = fixture();
        const member = tabs[0];
        const key = "floorp-core-tab-id";
        const original = {
          ...JSON.parse(member.state),
          extData: { [key]: candidate, annotation: "kept", another: "" },
        };
        member.state = JSON.stringify(original);
        const snapshot = destination === "capture"
          ? await service.captureWorkspaceSnapshot(id)
          : (await service.archiveWorkspace(id)) === "archive"
          ? api.archive
          : null;
        assert(snapshot);
        const state = JSON.parse(JSON.stringify(snapshot.tabs[0].state));
        const expected = structuredClone(original);
        if (candidate === "v1:" + id) delete expected.extData[key];
        assertEquals(state, expected);
        assertEquals(JSON.parse(member.state), original);
      }
    },
  );
}

Deno.test("a page icon change during an archive write preserves the live source", async () => {
  const { api, tabs, service, events, data } = fixture();
  const state = { ...JSON.parse(tabs[0].state), image: null };
  tabs[0].state = JSON.stringify(state);
  const newer = { ...state, image: "chrome://global/skin/icons/info.svg" };
  api.hook = (step) => {
    if (step === "save") tabs[0].state = JSON.stringify(newer);
  };
  assertEquals(await service.archiveWorkspace(id), null);
  assertEquals(api.archive.tabs[0].state, state);
  assertEquals(JSON.parse(tabs[0].state), newer);
  assert(
    data.has(id) && tabs.length === 2 && !events.includes("sync") &&
      !events.includes("close"),
  );
});

Deno.test("a changed Core ID while saving vetoes closure even though it is not archived", async () => {
  const { api, tabs, service, events, data } = fixture();
  const key = "floorp-core-tab-id";
  const original = {
    ...JSON.parse(tabs[1].state),
    extData: { [key]: "v1:" + id, annotation: "kept" },
  };
  tabs[1].state = JSON.stringify(original);
  api.hook = (step) => {
    if (step === "save") {
      original.extData[key] = "v1:" + other;
      tabs[1].state = JSON.stringify(original);
    }
  };
  assertEquals(await service.archiveWorkspace(id), null);
  assert(data.has(id) && tabs.length === 2 && !events.includes("close"));
  assert(!JSON.stringify(api.archive).includes(key));
  assertEquals(JSON.parse(tabs[1].state), original);
});

Deno.test("archive includes brace-wrapped restored memberships before closing exact tabs", async () => {
  const { api, tabs, service, events } = fixture();
  tabs[1].setAttribute(membership, "{" + id + "}");
  assertEquals(await service.archiveWorkspace(id), "archive");
  assertEquals(api.archive.tabs.map((t) => t.url), [
    "about:robots#1",
    "about:robots#2",
  ]);
  assertEquals(events.filter((e) => e === "close").length, 2);
  assertEquals(tabs.length, 0);
});

for (const action of ["archive", "delete"]) {
  const attempt = async (
    test: ReturnType<typeof fixture>,
    blocked: boolean,
  ) => {
    if (action === "archive") {
      assertEquals(
        await test.service.archiveWorkspace(id),
        blocked ? null : "archive",
      );
    } else {
      test.service.deleteWorkspace(id);
    }
    assertEquals(test.data.has(id), blocked, "shared metadata");
    assertEquals(
      test.store.order,
      blocked ? [id, other] : [other],
      "shared order",
    );
    assertEquals(test.events.includes("delete"), !blocked);
    assert(!test.events.includes("discard"));
  };

  Deno.test(`${action} preserves hidden members in another window even with no local members`, async () => {
    for (const localCount of [0, 2]) {
      for (const raw of [id, `{${id}}`]) {
        const test = fixture();
        if (!localCount) {
          for (const t of test.tabs) t.setAttribute(membership, other);
        }
        const peer = siblingWindow();
        const member = tab(4);
        member.setAttribute(membership, raw);
        member.hidden = true;
        const state = member.state;
        peer.gBrowser.tabs.push(member);
        test.siblings.push(peer);
        await attempt(test, true);
        assertEquals(test.tabs.length, 2);
        assertEquals(
          test.events.filter((e) => ["save", "sync", "close"].includes(e)),
          [],
        );
        assert(
          peer.gBrowser.tabs[1] === member && member.isConnected &&
            member.hidden,
        );
        assertEquals(member.getAttribute(membership), raw);
        assertEquals(member.state, state);
      }
    }
  });

  Deno.test(`${action} rechecks other windows during synchronous callbacks and storage`, async () => {
    const stages = action === "archive" ? ["read", "save"] : [];
    for (const stage of [...stages, "sync", "close", "last-close"]) {
      const test = fixture();
      const peer = siblingWindow();
      test.siblings.push(peer);
      const member = tab(4);
      test.api.hook = (step) => {
        if (
          stage === "last-close"
            ? step !== "close" || test.tabs.length
            : step !== stage
        ) return;
        if (!peer.gBrowser.tabs.includes(member)) {
          peer.gBrowser.tabs.push(member);
        }
      };
      await attempt(test, true);
      assert(peer.gBrowser.tabs.includes(member) && member.isConnected, stage);
      const closed = stage === "last-close" ? 2 : stage === "close" ? 1 : 0;
      assertEquals(
        test.events.filter((e) => e === "close").length,
        closed,
        stage,
      );
      assertEquals(test.tabs.length, 2 - closed, stage);
      if (stage === "read" || stage === "save") {
        assert(!test.events.includes("sync"), stage);
      }
      const saved = action === "archive" && stage !== "read";
      assertEquals(test.events.includes("save"), saved, stage);
      if (saved) assertEquals(test.api.archive.tabs.length, 2, stage);
    }
  });

  Deno.test(`${action} ignores closed windows and unrelated workspaces`, async () => {
    const test = fixture();
    const peer = siblingWindow();
    const closed = siblingWindow();
    closed.closed = true;
    closed.gBrowser.tabs.push(tab(4));
    test.siblings.push(peer, closed);
    await attempt(test, false);
    assertEquals(test.tabs.length, 0);
    assertEquals(test.events.filter((e) => e === "sync").length, 1);
    assertEquals(peer.gBrowser.tabs.length, 1);
    assertEquals(peer.gBrowser.selectedTab.getAttribute(membership), other);
    if (action === "archive") assertEquals(test.api.archive.tabs.length, 2);
  });

  Deno.test(`${action} cannot infer empty membership from an incomplete window list`, async () => {
    for (const fault of ["enumeration", "startup"]) {
      const test = fixture();
      const peer = siblingWindow();
      test.siblings.push(peer);
      test.api.enumerationFailed = fault === "enumeration";
      peer.gBrowserInit.delayedStartupFinished = fault !== "startup";
      await attempt(test, true);
      assertEquals(test.tabs.length, 2, fault);
      assertEquals(
        test.events.filter((e) => ["save", "sync", "close"].includes(e)),
        [],
        fault,
      );
    }
  });
}

Deno.test("selected tab's Gecko access clock changes on every read without changing its content", async () => {
  const { api, session, service, tabs } = fixture();
  const selected = tabs[0];
  const original = session.getTabState;
  let reads = 0;
  session.getTabState = (t) =>
    t === selected
      ? JSON.stringify({ ...JSON.parse(original(t)), lastAccessed: ++reads })
      : original(t);
  assertEquals(await service.archiveWorkspace(id), "archive");
  assert(reads > 1);
  assertEquals(
    (api.archive.tabs[0].state as { lastAccessed: number }).lastAccessed,
    1,
  );
});

Deno.test("only the exact archive read for restoration can be removed", async () => {
  for (
    const fault of ["changed", "metadata", "missing", "read", "retired", "same"]
  ) {
    let saved = {
      version: 1,
      snapshot: { workspace: { name: "Original" }, tabs: [] },
      attachment: 1,
    };
    let reads = 0, removals = 0, active = true;
    const archive = archiveWithIO({
      exists: () => fault !== "missing",
      readJSON: () => {
        if (++reads === 2) {
          if (fault === "read") throw new Error("read refused");
          if (fault === "retired") active = false;
        }
        return structuredClone(saved);
      },
      remove: () => {
        removals++;
      },
    });
    const snapshot = await archive.loadSnapshot("archive");
    assert(snapshot && snapshot.workspace.name === "Original");
    assertEquals(
      await archive.removeSnapshot("other", () => true, snapshot),
      false,
    );
    assertEquals(
      await archive.removeSnapshot(
        "archive",
        () => true,
        structuredClone(snapshot),
      ),
      false,
    );
    assertEquals(
      [reads, removals],
      [1, 0],
      "unrelated removals never reach the file",
    );
    if (fault === "changed") saved.snapshot.workspace.name = "Newer";
    if (fault === "metadata") saved = { ...saved, attachment: 2 };
    const ok = fault === "same";
    assertEquals(
      await archive.removeSnapshot("archive", () => active, snapshot),
      ok,
      fault,
    );
    assertEquals(removals, ok ? 1 : 0, fault);
    assertEquals(
      await archive.removeSnapshot("archive", () => true, snapshot),
      false,
      "a stale completion cannot replay",
    );
    assertEquals(removals, ok ? 1 : 0, fault);
    assertEquals(reads, fault === "missing" ? 1 : 2, fault);
  }
});

Deno.test("an unconfirmed archive cannot authorize a tab close or Sync deletion", async () => {
  for (const mode of ["short", "changed", "missing", "retire", "ok"]) {
    const { service, events, tabs, data, api, lifetime } = fixture();
    let stored = "", ioPath = "", reads = 0, writes = 0;
    const unicode = "作業🦊";
    data.get(id)!.name = unicode;
    service.archiveService = archiveWithIO({
      exists: () => true,
      writeJSON(path: string, record: unknown, options: unknown) {
        assertEquals(options, { mode: "create", flush: true });
        ioPath = path;
        writes++;
        stored = JSON.stringify(record);
        const size = new TextEncoder().encode(stored).length;
        if (mode === "changed") stored = stored.replace("robots#1", "robots#9");
        return mode === "short" ? size - 1 : size;
      },
      readJSON(path: string) {
        reads++;
        assertEquals(path, ioPath);
        if (mode === "missing") throw new Error("read failed");
        if (mode === "retire") lifetime.abort();
        return JSON.parse(stored);
      },
    });
    const ok = mode === "ok";
    assertEquals(
      await service.archiveWorkspace(id),
      ok ? "archive" : null,
      mode,
    );
    assertEquals(writes, 1);
    assert(stored.includes(unicode));
    assertEquals(reads, mode === "short" ? 0 : 1, mode);
    assertEquals(tabs.length, ok ? 0 : 2, mode);
    assertEquals(data.has(id), !ok, mode);
    assertEquals(events.includes("sync"), ok, mode);
    assertEquals(events.includes("close"), ok, mode);
    assertEquals(api.dataWrites, ok ? 1 : 0, mode);
  }
});

for (const stop of ["missing", "existing", "created", "written", "none"]) {
  Deno.test(`archive checks ownership after directory I/O (stop: ${stop})`, async () => {
    const { api, service, events, tabs, store, data, lifetime } = fixture();
    const directory = "profile/workspaces/archive";
    const writes: string[] = [];
    let persisted = "";
    service.archiveService = archiveWithIO({
      exists(path: string) {
        assertEquals(path, directory);
        if (stop === "missing" || stop === "existing") api.active = false;
        return Promise.resolve(stop === "existing");
      },
      makeDirectory(path: string) {
        writes.push(path);
        if (stop === "created") lifetime.abort();
        return Promise.resolve();
      },
      writeJSON(
        path: string,
        file: { version: number; snapshot: typeof api.archive },
      ) {
        writes.push(path);
        assertEquals(file.version, 1);
        assertEquals(file.snapshot.tabs.map((t) => t.url), [
          "about:robots#1",
          "about:robots#2",
        ]);
        if (stop === "written") api.active = false;
        persisted = JSON.stringify(file);
        return Promise.resolve({
          size: new TextEncoder().encode(persisted).byteLength,
          jsonLength: persisted.length,
        });
      },
      readJSON(path: string) {
        assertEquals(path, directory + "/archive.json");
        return JSON.parse(persisted);
      },
    });
    const saved = await service.archiveWorkspace(id);
    const expected = stop === "missing" || stop === "existing"
      ? []
      : [directory];
    if (stop === "written" || stop === "none") {
      expected.push(directory + "/archive.json");
    }
    assertEquals(writes, expected);
    assertEquals(saved, stop === "none" ? "archive" : null);
    assertEquals(tabs.length, stop === "none" ? 0 : 2);
    assertEquals(data.has(id), stop !== "none");
    assertEquals(store.order, stop === "none" ? [other] : [id, other]);
    assertEquals(events.includes("sync"), stop === "none");
  });
}

Deno.test("stop or movement during archive cannot close unrelated or newer work", async () => {
  for (
    const change of [
      "retire",
      "add",
      "replace",
      "move",
      "membership",
      "history",
      "pin",
      "selection",
      "metadata",
      "sync",
      "close",
    ]
  ) {
    const { api, browser, tabs, service, events, data } = fixture();
    api.hook = (step) => {
      if (
        step !== (change === "sync" || change === "close" ? change : "save")
      ) return;
      switch (change) {
        case "retire":
        case "sync":
        case "close":
          api.active = false;
          break;
        case "add":
          tabs.push(tab(3));
          break;
        case "replace":
          tabs[1] = tab(2);
          break;
        case "move":
          tabs.reverse();
          break;
        case "membership":
          tabs[1].setAttribute(membership, other);
          break;
        case "history":
          tabs[1].state = JSON.stringify({
            entries: [{ url: "about:blank" }, { url: "about:robots#2" }],
            index: 2,
          });
          break;
        case "pin":
          tabs[1].pinned = true;
          break;
        case "selection":
          browser.selectedTab = tabs[1];
          break;
        case "metadata":
          data.get(id)!.name = "renamed";
          break;
      }
    };
    assertEquals(await service.archiveWorkspace(id), null, change);
    assert(data.has(id), change);
    assertEquals(
      events.filter((e) => e === "close").length,
      change === "close" ? 1 : 0,
      change,
    );
    if (!["sync", "close"].includes(change)) {
      assert(!events.includes("sync"), change);
    }
  }
});

Deno.test("failed state, legacy URL or pin restoration retains the source archive", async () => {
  for (
    const fault of [
      "restore",
      "navigate",
      "pin",
      "retire",
      "lookup",
      "detached",
      "missing",
      "pin-refused",
      "no-state",
    ]
  ) {
    const { api, service, tabs, events, browser, session } = fixture();
    api.archive.tabs = [1, 2].map((i) => ({
      state: fault === "navigate"
        ? null
        : { entries: [{ url: "about:robots#" + i }] },
      url: "about:robots#" + i,
      pinned: true,
    }));
    api.hook = (name) => {
      if (name === fault && fault !== "lookup" && ++api.count === 2) {
        throw new Error("injected " + fault);
      }
      if (
        (fault === "retire" && name === "restore") ||
        (fault === "lookup" && name === "lookup")
      ) api.active = false;
      if (fault === "detached" && name === "lookup") {
        tabs.pop()!.isConnected = false;
      }
    };
    if (fault === "missing") {
      api.archive.tabs = [{ state: null, url: "", pinned: false }];
    }
    if (fault === "pin-refused") browser.pinTab = () => {};
    if (fault === "no-state") session.setTabState = () => {};
    const interrupted = ["retire", "lookup", "detached", "missing"].includes(
      fault,
    );
    if (interrupted) {
      assertEquals(
        await service.restoreArchivedWorkspace("archive"),
        null,
        fault,
      );
    } else {
      await assertRejects(
        () => service.restoreArchivedWorkspace("archive"),
        Error,
        "archive-restore-partial-failure",
        fault,
      );
    }
    assert(!events.includes("discard"), fault);
    assert(!events.includes("select"), fault);
  }
});

Deno.test("a cancelled close or reentrant navigation leaves remaining tabs and the workspace intact", async () => {
  for (const cancel of [true, false]) {
    const { api, service, browser, events, tabs, data } = fixture();
    if (cancel) browser.removeTab = () => events.push("cancel");
    else {api.hook = (step) => {
        if (step === "close" && tabs.length) {
          tabs[0].state = JSON.stringify({
            entries: [{ url: "about:robots#edited" }],
          });
        }
      };}
    assertEquals(await service.archiveWorkspace(id), null);
    assert(data.has(id));
    assertEquals(tabs.length, cancel ? 2 : 1);
    if (cancel) assertEquals(events.filter((e) => e === "cancel").length, 1);
  }
});

Deno.test("existing URL-only archives and full-state archives still restore successfully", async () => {
  for (const legacy of [true, false]) {
    const { api, service, events, skips } = fixture();
    api.archive.tabs = [{
      state: legacy ? null : { entries: [{ url: "about:robots#1" }] },
      url: "about:robots#1",
      pinned: true,
    }];
    assertEquals(await service.restoreArchivedWorkspace("archive"), id);
    assertEquals(skips, [true], "no competing about:blank navigation");
    assert(events.includes(legacy ? "navigate" : "restore"));
    assertEquals(
      events,
      legacy
        ? ["create", "open", "navigate", "pin", "lookup", "discard", "select"]
        : [
          "create",
          "open",
          "restore",
          "pin",
          "read",
          "read",
          "lookup",
          "read",
          "discard",
          "read",
          "select",
        ],
    );
  }
});

Deno.test("a stale Workspaces callback cannot discard a saved archive, including during file lookup", async () => {
  for (const phase of ["closed", "revoked", "lookup", "live"]) {
    const { service, api, lifetime, events } = fixture();
    if (phase === "closed") lifetime.abort();
    if (phase === "revoked") api.active = false;
    if (phase === "lookup") {
      api.hook = (event) => {
        if (event === "lookup") lifetime.abort();
      };
    }
    assertEquals(
      await service.deleteArchivedWorkspace("archive"),
      phase === "live",
    );
    assertEquals(
      events,
      phase === "live"
        ? ["lookup", "discard"]
        : phase === "lookup"
        ? ["lookup"]
        : [],
    );
  }
});

Deno.test("archive reads and captures cannot outlive their caller", async () => {
  const { service, lifetime, events } = fixture();
  service.archiveService.listSnapshots = () => {
    events.push("list");
    return Promise.resolve([{ archiveId: "existing" }]);
  };
  const capture = service.captureWorkspaceSnapshot(id);
  const list = service.listArchivedWorkspaces();
  lifetime.abort();
  assertEquals(await capture, null);
  assertEquals(await list, []);
  assertEquals(await service.captureWorkspaceSnapshot(id), null);
  assertEquals(await service.listArchivedWorkspaces(), []);
  assertEquals(events, ["list"]);
  const fresh = fixture();
  fresh.service.archiveService.listSnapshots =
    service.archiveService.listSnapshots;
  assertEquals(await fresh.service.listArchivedWorkspaces(), [{
    archiveId: "existing",
  }]);
  assertEquals(
    (await fresh.service.captureWorkspaceSnapshot(id))?.tabs.length,
    2,
  );
});

Deno.test("only a completed local removal can commit the queued Sync deletion", async () => {
  for (const stop of ["close", "cancel", "exception", "none"]) {
    const { api, service, browser, data } = fixture();
    let signal: AbortSignal | undefined;
    service.syncController.deleteWorkspace = (
      key: string,
      pending: AbortSignal,
    ) => {
      assertEquals(key, id);
      signal = pending;
      return Promise.resolve();
    };
    if (stop === "cancel") browser.removeTab = () => {};
    api.hook = (step) => {
      if (step !== "close") return;
      if (stop === "close") api.active = false;
      if (stop === "exception") throw new Error("close failed");
    };
    await service.archiveWorkspace(id);
    assert(signal instanceof AbortSignal);
    assertEquals(signal.aborted, stop !== "none");
    assertEquals(data.has(id), stop !== "none");
  }
});

Deno.test("normal workspace operations never inspect the Private window's tabs", async () => {
  const { siblings, service } = fixture();
  const pb = siblingWindow();
  pb.isPrivate = true;
  let queried = false;
  Object.defineProperty(pb, "gBrowser", {
    get() {
      queried = true;
      throw new Error("Private tab access");
    },
  });
  siblings.push(pb);
  assertEquals(await service.archiveWorkspace(id), "archive");
  assert(!queried);
});

Deno.test("a completed workspace dialog from a retired controller cannot start a write", async () => {
  for (const stop of ["entry", "dispose", "lease", "none"]) {
    const { api, service, lifetime, events } = fixture();
    const answer = Promise.withResolvers<{ name: string }>();
    service.modalCtx = {
      showWorkspacesModal: () => {
        events.push("open");
        return answer.promise;
      },
    };
    if (stop === "entry") lifetime.abort();
    const edit = service.manageWorkspaceFromDialog(id);
    if (stop === "dispose") lifetime.abort();
    if (stop === "lease") api.active = false;
    answer.resolve({ name: "Edited" });
    await edit;
    assertEquals(events, stop === "entry" ? [] : ["open"]);
    assertEquals(api.dataWrites, stop === "none" ? 1 : 0);
  }
});

Deno.test("an open workspace editor checks the submitted fields against the latest values", async () => {
  for (
    const change of [
      "name",
      "container",
      "unrelated",
      "same",
      "deleted",
      "retired",
      "no display",
    ]
  ) {
    const f = fixture();
    const { service, data, store, lifetime, api, owner, logs } = f;
    const answer = Promise.withResolvers<
      { name: string; userContextId: number }
    >();
    const notices: string[] = [];
    let removed = 0;
    if (change !== "no display") {
      Object.assign(owner, {
        gNotificationBox: {
          PRIORITY_WARNING_MEDIUM: 4,
          getNotificationWithValue: () => null,
          appendNotification: (_key: string, { label }: { label: string }) => {
            notices.push(label);
            return Promise.resolve({ isConnected: true });
          },
          removeNotification: () => removed++,
        },
      });
    }
    service.modalCtx = { showWorkspacesModal: () => answer.promise };
    const pending = service.manageWorkspaceFromDialog(id);
    const supplied = { name: "Edited", userContextId: 7 };
    const concurrent = "newer private workspace";
    if (change === "deleted") data.delete(id);
    if (change === "name" || change === "no display") {
      data.get(id)!.name = concurrent;
    }
    if (change === "container") data.set(id, { name: id, userContextId: 4 });
    if (change === "same") data.set(id, { ...supplied });
    if (change === "unrelated") {
      data.set(other, { name: concurrent, userContextId: 3 });
    }
    if (change === "retired") lifetime.abort();
    answer.resolve(supplied);
    const result = await pending;
    const ok = change === "unrelated" || change === "same";
    assertEquals(result, ok ? supplied : undefined, change);
    assertEquals(api.dataWrites, ok ? 1 : 0, change);
    assertEquals(store.data.get(id), ok ? supplied : data.get(id), change);
    assertEquals(store.data.get(other), data.get(other), change);
    const conflict = change === "name" || change === "container";
    assertEquals(notices.length, conflict ? 1 : 0, change);
    assertEquals(JSON.stringify([logs, notices]).includes(concurrent), false);
    if (conflict || change === "no display") {
      assert(JSON.stringify(logs).includes("VERSION_CONFLICT"));
    }
    lifetime.abort();
    await Promise.resolve();
    assertEquals(removed, conflict ? 1 : 0, change);
  }
});

Deno.test("a pending editor warning is bounded and belongs only to its originating window", async () => {
  for (const retire of [true, false]) {
    const { service, owner, lifetime, logs } = fixture();
    const pending = Promise.withResolvers<{ isConnected: boolean }>();
    let calls = 0;
    const removed: object[] = [];
    Object.assign(owner, {
      gNotificationBox: {
        PRIORITY_WARNING_MEDIUM: 4,
        getNotificationWithValue: () => null,
        appendNotification: () => {
          calls++;
          return pending.promise;
        },
        removeNotification: (node: object) => {
          removed.push(node);
        },
      },
    });
    const notice = { isConnected: true };
    const first = service.reportEditConflict();
    const duplicate = service.reportEditConflict();
    if (retire) lifetime.abort();
    else service.clearEditConflict();
    pending.resolve(notice);
    await Promise.all([first, duplicate]);
    assertEquals(calls, 1);
    assertEquals(removed, [notice]);
    assertEquals(service.clearEditConflict, undefined);
    assertEquals(logs.length, 2);
  }
});

Deno.test("the workspace dialog receives the window lifetime even before an answer", async () => {
  const { service, lifetime, api } = fixture();
  const answer = Promise.withResolvers<null>();
  let owner: AbortSignal | undefined;
  service.modalCtx = {
    showWorkspacesModal: (_id: string, signal: AbortSignal) => {
      owner = signal;
      return answer.promise;
    },
  };
  const pending = service.manageWorkspaceFromDialog(id);
  assert(owner && !owner.aborted);
  lifetime.abort();
  assert(owner.aborted);
  answer.resolve(null);
  await pending;
  assertEquals(api.dataWrites, 0);
});

Deno.test("failed editor setup leaves the workspace unchanged", async () => {
  const { service, api } = fixture();
  service.modalCtx = {
    showWorkspacesModal: () => Promise.reject(new Error("no dialog owner")),
  };
  await service.manageWorkspaceFromDialog(id);
  assertEquals(api.dataWrites, 0);
});

Deno.test("stale workspace menu actions cannot corrupt the first entry or reorder after stop", () => {
  for (
    const method of [
      "reorderWorkspaceUp",
      "reorderWorkspaceDown",
      "reorderWorkspaceTo",
    ]
  ) {
    const { service, store, lifetime } = fixture();
    const target = method === "reorderWorkspaceUp" ? other : id;
    service[method]("deleted", 1);
    assertEquals(store.order, [id, other]);
    service[method](target, 1);
    assertEquals(store.order, [other, id]);
    lifetime.abort();
    service[method](target === other ? id : other, 1);
    assertEquals(store.order, [other, id]);
  }
});

Deno.test("retired workspace commands cannot clear the store or create new records", () => {
  for (const stop of ["dispose", "lease"]) {
    for (
      const action of [
        "createNoNameWorkspace",
        "createWorkspace",
        "resetWorkspaces",
      ]
    ) {
      const { service, api, lifetime, events, store } = fixture();
      if (stop === "lease") api.active = false;
      else lifetime.abort();
      assertThrows(
        () => service[action]("new"),
        Error,
        "Workspaces unavailable",
      );
      assertEquals(events, []);
      assertEquals(api.dataWrites, 0);
      assertEquals(store.order, [id, other]);
    }
  }
});

Deno.test("a record-created observer can retire this window before order and metadata writes", async () => {
  for (const restore of [true, false]) {
    const { service, lifetime, api, store, events } = fixture();
    api.hook = (event) => {
      if (event === "create") lifetime.abort();
    };
    if (restore) {
      assertEquals(await service.restoreArchivedWorkspace("archive"), null);
    } else {assertThrows(
        () => service.createNoNameWorkspace(),
        Error,
        "Workspaces unavailable",
      );}
    assertEquals(events, ["create"]);
    assertEquals(store.order, [id, other]);
    assertEquals(api.dataWrites, 0);
  }
});

Deno.test("a menu decision never authorizes a later deletion across windows", async () => {
  const { service, siblings, data, events, api } = fixture();
  const peer = siblingWindow();
  siblings.push(peer);
  assert(service.hasExclusiveMembership(id));
  peer.gBrowser.tabs.push(tab(7));
  assert(!service.hasExclusiveMembership(id));
  assertEquals(await service.archiveWorkspace(id), null);
  service.deleteWorkspace(id);
  assertEquals(events, []);
  assert(data.has(id));
  peer.closed = true;
  assert(service.hasExclusiveMembership(id));
  api.enumerationFailed = true;
  assert(!service.hasExclusiveMembership(id));
});

for (
  const interrupted of [
    "selection",
    "resumed",
    "assignment",
    "observe",
    "refused",
    "observe-again",
    "control",
  ]
) {
  Deno.test(
    "restore fences the workspace refresh during " + interrupted,
    () => {
      const { tabManager, tabs, api } = fixture();
      const [selected, unassigned] = tabs;
      unassigned.removeAttribute(membership);
      const marker = "floorpWorkspaceLastShowId";
      let epoch = 0, applied = 0, observed = 0, closed = 0;
      const interrupt = () => {
        epoch++;
        api.active = interrupted === "resumed";
      };
      tabManager.dataManagerCtx.getSelectedWorkspaceID = () => {
        if (
          interrupted === "selection" || interrupted === "resumed"
        ) interrupt();
        return id;
      };
      let assignments = 0, direct = 0;
      let remembered = 0;
      tabManager.setWorkspaceIdToAttribute = () => {
        direct++;
      };
      tabManager.session = {
        get restoreEpoch() {
          return epoch;
        },
        get current() {
          return api.active;
        },
        observe() {
          observed++;
          if (
            interrupted === "observe" ||
            (observed === 2 && interrupted === "observe-again")
          ) {
            interrupt();
            throw new Error("NOT_READY");
          }
          return {
            cursor: "view-" + observed,
            tabs: tabs.map((tab, index) => ({
              ref: "tab-" + index,
              selected: tab === selected,
              mutable: true,
              get membership() {
                if (
                  tab === unassigned && interrupted === "assignment"
                ) interrupt();
                return tab.getAttribute(membership);
              },
            })),
          };
        },
        recordLastShown(
          cursor: string,
          index: number,
          ref: string,
          to: string,
          mode: string,
        ) {
          assertEquals([cursor, index, ref, to, mode], [
            "view-1",
            0,
            "tab-0",
            id,
            "refresh",
          ]);
          selected.setAttribute(marker, id);
          remembered++;
          return { revision: 1, durability: "memory" };
        },
        assignMissingMember(
          cursor: string,
          index: number,
          ref: string,
          to: string,
        ) {
          assignments++;
          assertEquals([cursor, index, ref, to], ["view-1", 1, "tab-1", id]);
          if (interrupted === "refused") return false;
          unassigned.setAttribute(membership, to);
          return { revision: 1, durability: "memory" };
        },
        apply(cursor: string) {
          assertEquals(cursor, interrupted === "refused" ? "view-1" : "view-2");
          applied++;
        },
        close() {
          closed++;
        },
      };
      delete tabManager.updateTabsVisibility;
      tabManager.updateTabsVisibility();
      if (interrupted === "selection" || interrupted === "resumed") {
        assert(!selected.hasAttribute(marker));
      }
      const wrote = interrupted === "control" ||
        interrupted === "observe-again";
      const reached = interrupted !== "selection" && interrupted !== "resumed";
      assertEquals(remembered, reached && interrupted !== "observe" ? 1 : 0);
      assertEquals(direct, 0);
      assertEquals(assignments, wrote || interrupted === "refused" ? 1 : 0);
      assertEquals(unassigned.getAttribute(membership), wrote ? id : null);
      assertEquals(observed, wrote ? 2 : reached ? 1 : 0);
      assertEquals(
        applied,
        interrupted === "control" || interrupted === "refused" ? 1 : 0,
      );
      assertEquals(closed, 0, "Busy must not retire the live session");
    },
  );
}

function moveFixture() {
  const f = fixture();
  const fixed = new Set<Tab>();
  f.tabManager.dataManagerCtx.getSelectedWorkspaceID = () => id;
  f.tabManager.session = {
    captureMove() {
      const offered = this.observe();
      return () => offered;
    },
    canMoveMember: (_cursor: string, index: number) =>
      !fixed.has(f.tabs[index]),
    selectMember(_cursor: string, index: number) {
      if (fixed.has(f.tabs[index]) || f.tabs[index].hidden) return false;
      f.browser.selectedTab = f.tabs[index];
      return { revision: 2, durability: "memory" };
    },
    moveMember(_cursor: string, index: number, _ref: string, to: string) {
      if (fixed.has(f.tabs[index])) return false;
      f.tabs[index].setAttribute(membership, to);
      return { durability: "memory", revision: 1 };
    },
    observe: () => ({
      cursor: "move",
      tabs: f.tabs.map((t, index) => ({
        ref: "tab-" + index,
        hidden: t.hidden,
        mutable: !fixed.has(t),
        membership: t.getAttribute(membership),
      })),
    }),
  };
  return { ...f, fixed };
}

for (
  const step of [
    "capture",
    "save",
    "list",
    "delete",
    "load",
    "consume",
    "navigation",
    "nested",
    "own",
  ]
) {
  Deno.test(
    "managed archive work remains bound to its starting restore epoch at " +
      step,
    async () => {
      const { api, service, tabManager, tabs, events, data } = moveFixture();
      const session = tabManager.session;
      session.restoreEpoch = 7;
      const change = () => session.restoreEpoch++;
      api.hook = (event) => {
        if (step === "save" && event === "save") change();
        if (
          step === "capture" && event === "read" && session.restoreEpoch === 7
        ) change();
        if (
          ["consume", "delete"].includes(step) && event === "lookup"
        ) change();
        if (step === "navigation" && event === "navigate") change();
        if (["nested", "own"].includes(step) && event === "restore") {
          change();
          if (step === "nested") change();
        }
      };
      if (step === "capture") {
        assertEquals(await service.captureWorkspaceSnapshot(id), null);
      } else if (step === "save") {
        tabManager.dataManagerCtx.getSelectedWorkspaceID = () => other;
        assertEquals(await service.archiveWorkspace(id), null);
        assert(events.includes("save"));
      } else if (step === "list") {
        service.archiveService.listSnapshots = () => {
          change();
          return Promise.resolve([{ archiveId: "archive" }]);
        };
        assertEquals(await service.listArchivedWorkspaces(), []);
      } else if (step === "delete") {
        assertEquals(await service.deleteArchivedWorkspace("archive"), false);
      } else {
        const url = "about:robots#saved";
        api.archive.tabs = [{
          url,
          state: step === "navigation" ? null : { entries: [{ url }] },
          pinned: false,
        }];
        if (step === "load") {
          service.archiveService.loadSnapshot = () => {
            change();
            return Promise.resolve(api.archive);
          };
        }
        assertEquals(
          await service.restoreArchivedWorkspace("archive"),
          step === "own" ? id : null,
        );
        assertEquals(events.includes("create"), step !== "load");
        assertEquals(tabs.length, step === "load" ? 2 : 3);
        if (step === "own") {
          assert(events.includes("discard"));
          return;
        }
      }
      assert(session.restoreEpoch > 7);
      assert(
        data.has(id) && !events.includes("discard") &&
          !events.includes("close") &&
          !events.includes("select") && !events.includes("sync"),
      );
    },
  );
}

Deno.test("a refused or uncertain Core move cannot publish archived history or trigger a direct write", async () => {
  for (
    const result of ["refused", "unknown", "retired", "new-load", "control"]
  ) {
    const f = moveFixture();
    f.tabManager.dataManagerCtx.getSelectedWorkspaceID = () => other;
    f.api.archive.tabs = [{
      url: "about:robots#saved",
      state: { entries: [{ url: "about:robots#saved" }] },
      pinned: false,
    }];
    let moves = 0, writes = 0;
    f.tabManager.setWorkspaceIdToAttribute = () => {
      writes++;
    };
    f.tabManager.session.moveMember = (
      cursor: string,
      index: number,
      ref: string,
      destination: string,
    ) => {
      moves++;
      assertEquals([cursor, index, ref, destination], ["move", 2, "tab-2", id]);
      if (result === "refused") return false;
      f.tabs[index].setAttribute(membership, destination);
      if (result === "unknown") throw new Error("WRITE_OUTCOME_UNKNOWN");
      if (result === "retired") f.api.active = false;
      if (result === "new-load") f.loads.set(f.tabs[index], {});
      return { durability: "memory", revision: 1 };
    };
    assertEquals(
      await f.service.restoreArchivedWorkspace("archive"),
      result === "control" ? id : null,
      result,
    );
    assertEquals([moves, writes], [1, 0], result);
    assertEquals(f.events.includes("restore"), result === "control", result);
    assertEquals(f.events.includes("discard"), result === "control", result);
    assertEquals(
      f.tabs[2].getAttribute(membership),
      result === "refused" ? other : id,
      result,
    );
  }
});

for (const select of [true, false]) {
  for (
    const interruption of [
      "none",
      "denied",
      "unassigned",
      "restored",
      "retired",
      "reassigned",
      "pinned",
      "container",
      "native-claimed",
      "native-load",
      "late-native-pin",
      ...(select
        ? [
          "identity",
          "selection",
          "select-restore",
          "select-claim",
          "select-load",
        ]
        : []),
    ]
  ) {
    Deno.test(
      "container correction select=" + select + " with " + interruption,
      () => {
        const { tabManager, browser, tabs, fixed, api } = moveFixture();
        const [native, correction] = tabs;
        const tokens = new Map([[native, {}], [correction, {}]]);
        Object.assign(browser, {
          floorpTabLoadToken: (tab: typeof native) => tokens.get(tab),
        });
        if (interruption === "late-native-pin") {
          const unclaimed = tabManager.unclaimedReplacement.bind(tabManager);
          let readNative = false;
          tabManager.unclaimedReplacement = (
            tab: typeof native,
            workspace: string,
          ) => {
            const result = unclaimed(tab, workspace);
            if (tab === native) readNative = true;
            if (tab === correction && readNative) {
              native.setAttribute("pinned", "true");
            }
            return result;
          };
        }
        const session = tabManager.session;
        session.restoreEpoch = 4;
        native.linkedBrowser.browsingContext.originAttributes.userContextId = 2;
        let writes = 0;
        tabManager.setWorkspaceIdToAttribute = () => {
          writes++;
        };
        tabManager.openWorkspaceTab = () => {
          switch (interruption) {
            case "denied":
              fixed.add(correction);
              break;
            case "unassigned":
              correction.removeAttribute(membership);
              break;
            case "restored":
              session.restoreEpoch++;
              break;
            case "retired":
              api.active = false;
              break;
            case "reassigned":
              correction.setAttribute(membership, other);
              break;
            case "pinned":
              correction.setAttribute("pinned", "true");
              break;
            case "container":
              tabManager.dataManagerCtx.getRawWorkspace(id).userContextId = 3;
              break;
            case "native-claimed":
              native.setAttribute(membership, other);
              break;
            case "native-load":
              tokens.set(native, {});
              break;
          }
          return { tab: correction, userContextId: 0 };
        };
        const observe = session.observe;
        session.captureMove = () => () => {
          if (interruption === "identity") throw new Error("STALE");
          if (interruption === "selection") browser.selectedTab = native;
          if (interruption === "select-load") tokens.set(correction, {});
          if (interruption === "select-claim") {
            correction.setAttribute(membership, other);
          }
          if (interruption === "select-restore") {
            session.restoreEpoch++;
          }
          return observe();
        };
        const result = tabManager.reuseOrReplaceTrackedReplacement(
          native,
          id,
          select,
        );
        assertEquals(writes, 0, "an earlier TabOpen is never retried");
        const success = interruption === "none" ||
          interruption === "native-claimed" ||
          interruption === "late-native-pin";
        if (interruption === "late-native-pin") {
          assert(
            native.hasAttribute("pinned"),
            "the native tab was pinned during revalidation",
          );
        }
        assert(result === (success ? correction : null), "correction verified");
        assertEquals(tabs.includes(native), interruption !== "none");
        assert(tabs.includes(correction));
        assertEquals(
          correction.getAttribute(membership),
          interruption === "unassigned"
            ? null
            : interruption === "reassigned" || interruption === "select-claim"
            ? other
            : id,
        );
        if (select && success) assert(browser.selectedTab === correction);
        if (
          !select ||
          [
            "denied",
            "reassigned",
            "unassigned",
            "restored",
            "pinned",
            "retired",
            "container",
            "selection",
          ].includes(interruption)
        ) {
          assert(browser.selectedTab === native);
        }
      },
    );
  }
}

for (const inherited of [true, false]) {
  for (
    const outcome of [
      "pass",
      "denied",
      "retired",
      "restored",
      "identity",
      "changed",
    ]
  ) {
    Deno.test(
      "empty workspace goes through Core: inherited=" + inherited + ", " +
        outcome,
      () => {
        const { tabManager, tabs, browser, api } = moveFixture();
        const [original, added] = tabs;
        if (!inherited) added.removeAttribute(membership);
        let direct = 0, captured = 0, writes = 0;
        const s = tabManager.session;
        s.restoreEpoch = 0;
        tabManager.openWorkspaceTab = () => ({ tab: added, userContextId: 0 });
        tabManager.setWorkspaceIdToAttribute = () => {
          direct++;
        };
        const snapshot = s.observe;
        s.observe = () => ({
          cursor: "view",
          tabs: snapshot().tabs.map((row: object, index: number) => ({
            ...row,
            ref: "tab-" + index,
          })),
        });
        s.captureMove = () => {
          captured++;
          assert(browser.selectedTab === original);
          return () => {
            assert(browser.selectedTab === added);
            if (outcome === "identity") throw new Error("STALE");
            if (outcome === "changed") {
              added.setAttribute(membership, "intervening");
            }
            if (outcome === "restored") {
              s.restoreEpoch++;
            }
            if (outcome === "retired") api.active = false;
            return s.observe();
          };
        };
        const write =
          (move: boolean) =>
          (cursor: string, index: number, ref: string, destination: string) => {
            writes++;
            assertEquals([move, cursor, index, ref, destination], [
              inherited,
              "view",
              1,
              "tab-1",
              other,
            ]);
            if (outcome === "denied") return false;
            added.setAttribute(membership, destination);
            return { revision: 1, durability: "memory" };
          };
        s.moveMember = write(true);
        s.assignMissingMember = write(false);
        const result = tabManager.selectNewWorkspaceTab(other);
        assertEquals(direct, 0);
        assertEquals(captured, 1);
        assertEquals(writes, ["pass", "denied"].includes(outcome) ? 1 : 0);
        assertEquals(result, outcome === "pass");
        assertEquals(
          added.getAttribute(membership),
          outcome === "pass"
            ? other
            : outcome === "changed"
            ? "intervening"
            : inherited
            ? id
            : null,
        );
        assertEquals(original.getAttribute(membership), id);
        assertEquals(tabs, [original, added]);
      },
    );
  }
}

for (const inherited of [true, false]) {
  for (const outcome of ["accept", "denied", "unknown", "redirect"]) {
    Deno.test(
      "empty workspace selects only through Core: " + inherited + " " + outcome,
      () => {
        const f = moveFixture();
        const { browser, tabManager, tabs } = f;
        const [opener, target] = tabs;
        if (!inherited) target.removeAttribute(membership);
        const session = tabManager.session;
        tabManager.openWorkspaceTab = () => ({ tab: target, userContextId: 0 });
        const calls: unknown[][] = [];
        const writes: unknown[][] = [];
        session.selectMember = (
          cursor: string,
          index: number,
          ref: string,
          kind = "member",
        ) => {
          calls.push([cursor, index, ref, kind]);
          if (outcome === "denied") return false;
          browser.selectedTab = target;
          if (outcome === "unknown") throw new Error("WRITE_OUTCOME_UNKNOWN");
          if (outcome === "redirect") browser.selectedTab = opener;
          return { revision: 1, durability: "memory" };
        };
        const write = (...args: unknown[]) => {
          writes.push(args);
          target.setAttribute(membership, other);
          return { revision: 2, durability: "memory" };
        };
        session.assignMissingMember = write;
        session.moveMember = write;
        const ok = tabManager.selectNewWorkspaceTab(other);
        assertEquals(ok, outcome === "accept");
        assertEquals(calls, [[
          "move",
          1,
          "tab-1",
          inherited ? "member" : "unassigned",
        ]]);
        assertEquals(
          writes,
          outcome === "accept" ? [["move", 1, "tab-1", other]] : [],
        );
        assertEquals(
          target.getAttribute(membership),
          ok ? other : inherited ? id : null,
        );
        assert(
          browser.selectedTab ===
            (ok || outcome === "unknown" ? target : opener),
        );
      },
    );
  }
}

Deno.test("managed moves cannot fall back to a direct attribute write on Core refusal", () => {
  for (const fault of ["deny", "retire", "control"]) {
    const { tabs, tabManager, events, browser } = moveFixture();
    const [a, b] = tabs;
    const s = tabManager.session;
    const write = s.moveMember.bind(s);
    let calls = 0;
    tabManager.setWorkspaceIdToAttribute = () => {
      throw new Error("direct membership write");
    };
    s.moveMember = (cursor: string, index: number, ref: string, to: string) => {
      calls++;
      if (fault === "retire") throw new Error("RETIRED");
      if (fault === "deny") return false;
      return write(cursor, index, ref, to);
    };
    tabManager.moveTabToWorkspace(other, a);
    assertEquals(calls, 1);
    assertEquals(a.getAttribute(membership), fault === "control" ? other : id);
    assertEquals(events, fault === "control" ? ["move"] : []);
    assert(browser.selectedTab === (fault === "control" ? b : a));
  }
});

for (
  const fault of [
    "hidden",
    "alternate",
    "deny",
    "unknown",
    "redirect",
    "stable",
  ]
) {
  Deno.test(
    "managed replacement after a move requires the original visible offer: " +
      fault,
    () => {
      const { tabManager, tabs, browser, events, api } = moveFixture();
      const [source, first] = tabs;
      const last = tab(3);
      if (fault === "alternate" || fault === "redirect") tabs.push(last);
      if (fault === "hidden" || fault === "alternate") first.hidden = true;
      if (fault === "redirect") api.hook = () => browser.selectedTab = last;
      const session = tabManager.session;
      const calls: unknown[][] = [];
      let observeCount = 0;
      const observe = session.observe;
      session.observe = () => {
        observeCount++;
        return observe();
      };
      session.selectMember = (cursor: string, index: number, ref: string) => {
        calls.push([cursor, index, ref]);
        if (fault === "deny") return false;
        if (fault === "unknown") throw new Error("WRITE_OUTCOME_UNKNOWN");
        browser.selectedTab = tabs[index];
        return { revision: 2, durability: "memory" };
      };
      const moved = tabManager.moveMembers(other, id, [source]);
      const ok = fault === "alternate" || fault === "stable";
      assertEquals(moved, ok);
      assertEquals(observeCount, 1);
      const index = fault === "alternate" ? 2 : 1;
      assertEquals(
        calls,
        fault === "hidden" || fault === "redirect"
          ? []
          : [["move", index, "tab-" + index]],
      );
      assertEquals(events, fault === "hidden" ? [] : ["move"]);
      assertEquals(
        source.getAttribute(membership),
        fault === "hidden" ? id : other,
      );
      assertEquals(first.hidden, fault === "hidden" || fault === "alternate");
      assert(
        browser.selectedTab ===
          (fault === "redirect" ? last : ok ? tabs[index] : source),
      );
    },
  );
}

Deno.test("move rejects stale source, destination or fallback before the first mutation", () => {
  for (
    const fault of [
      "retired",
      "closed",
      "detached",
      "missing",
      "fixed",
      "other-owner",
      "closing",
      "control",
    ]
  ) {
    const { tabs, tabManager, browser, data, api, events, fixed } =
      moveFixture();
    const [a, b] = tabs;
    if (fault === "retired") api.active = false;
    if (fault === "closed") a.isConnected = false;
    if (fault === "detached") tabs.shift();
    if (fault === "missing") data.delete(other);
    if (fault === "fixed") fixed.add(a);
    if (fault === "other-owner") fixed.add(b);
    if (fault === "closing") Object.assign(b, { closing: true });
    tabManager.moveTabToWorkspace(other, a);
    const success = fault === "control";
    assertEquals(a.getAttribute(membership), success ? other : id, fault);
    assertEquals(events, success ? ["move"] : [], fault);
    assert(browser.selectedTab === (success ? b : a), fault);
  }
});

Deno.test("move commands bind context and multiselection and never retarget another tab", () => {
  for (
    const fault of [
      "context",
      "source",
      "selected",
      "deleted",
      "retired",
      "control",
    ]
  ) {
    const { tabs, tabManager, browser, owner, data, api, events } =
      moveFixture();
    const c = tab(3);
    tabs.push(c);
    Object.assign(tabs[0], { multiselected: true });
    const selectedTabs = tabs.slice(0, 2);
    Object.assign(browser, { selectedTabs });
    const move = tabManager.captureTabContextMove();
    assert(move);
    if (fault === "context") owner.TabContextMenu.contextTab = c;
    if (fault === "source") tabs[1].setAttribute(membership, other);
    if (fault === "selected") selectedTabs[1] = c;
    if (fault === "deleted") data.delete(other);
    if (fault === "retired") api.active = false;
    move(other);
    const success = fault === "control";
    assertEquals(tabs.map((t) => t.getAttribute(membership)), [
      success ? other : id,
      success || fault === "source" ? other : id,
      id,
    ], fault);
    assertEquals(events, success ? ["move", "move"] : [], fault);
    assert(browser.selectedTab === (success ? c : tabs[0]), fault);
  }
});

Deno.test("the menu must use its original observation for all members and the selection fallback", () => {
  for (const changed of [0, 1, 2, -1]) {
    const { tabs, tabManager, browser, events } = moveFixture();
    tabs.push(tab(3));
    Object.assign(tabs[0], { multiselected: true });
    Object.assign(browser, { selectedTabs: tabs.slice(0, 2) });
    const tokens = tabs.map(() => crypto.randomUUID());
    const session = tabManager.session;
    const observe = session.observe;
    let calls = 0;
    session.observe = () => {
      calls++;
      const view = observe();
      return {
        ...view,
        cursor: String(calls),
        tabs: view.tabs.map((row: object, i: number) => ({
          ...row,
          ref: tokens[i],
        })),
      };
    };
    session.canMoveMember = (cursor: string, index: number, ref: string) =>
      cursor === String(calls) && tokens[index] === ref;
    const move = tabManager.captureTabContextMove();
    assert(move);
    if (changed >= 0) tokens[changed] = crypto.randomUUID();
    move(other);
    const ok = changed < 0;
    assertEquals(events, ok ? ["move", "move"] : []);
    assertEquals(
      tabs.map((t) => t.getAttribute(membership)),
      ok ? [other, other, id] : [id, id, id],
    );
    assert(browser.selectedTab === tabs[ok ? 2 : 0]);
    assertEquals(calls, 1);
  }
});

Deno.test("retirement inside the first move notification prevents further work", () => {
  const { tabs, tabManager, browser, events, api } = moveFixture();
  const c = tab(3);
  tabs.push(c);
  Object.assign(tabs[0], { multiselected: true });
  Object.assign(browser, { selectedTabs: tabs.slice(0, 2) });
  const move = tabManager.captureTabContextMove();
  assert(move);
  api.hook = () => {
    api.active = false;
  };
  move(other);
  assertEquals(tabs.map((t) => t.getAttribute(membership)), [other, id, id]);
  assertEquals(events, ["move"]);
  assert(browser.selectedTab === tabs[0]);
});

Deno.test("a rejected tab command never refreshes unrelated visibility", () => {
  const { tabManager, fixed, tabs } = moveFixture();
  let updates = 0;
  tabManager.updateTabsVisibility = () => {
    updates++;
  };
  const move = tabManager.captureTabContextMove();
  fixed.add(tabs[1]);
  move(other);
  assertEquals(updates, 0);
});

function deletionFixture(managed: boolean) {
  const f = moveFixture();
  if (!managed) f.tabManager.session = undefined;
  let current = id;
  let initial = id;
  const fallback = tab(3);
  fallback.setAttribute(membership, other);
  f.tabs.push(fallback);
  f.tabManager.dataManagerCtx.getSelectedWorkspaceID = () => current;
  f.tabManager.dataManagerCtx.getDefaultWorkspaceID = () => initial;
  f.tabManager.dataManagerCtx.setCurrentWorkspaceID = (next: string) =>
    current = next;
  f.tabManager.dataManagerCtx.setDefaultWorkspace = (next: string) =>
    initial = next;
  f.session.getCustomTabValue = (tab, key) =>
    key === "hiddenBy" && f.fixed.has(tab) ? "extension" : "";
  return { ...f, fallback, current: () => current, initial: () => initial };
}

for (const broken of [false, true]) {
  Deno.test(`workspace deletion and reset isolate diagnostic failures, broken console=${broken}`, async () => {
    const failure = new Error(
      "https://synthetic.invalid/?form=workspace-canary",
    );
    const f = deletionFixture(false);
    f.api.brokenConsole = broken;
    let reported: Promise<void> | undefined;
    f.service.syncController.deleteWorkspace = () => ({
      catch(handler: (reason: Error) => void) {
        return reported = Promise.reject(failure).catch(handler);
      },
    });
    f.service.deleteWorkspace(id);
    assert(reported);
    await reported;
    assert(!f.data.has(id));
    assertEquals(f.logs, [[
      "[WorkspacesSync] Could not sync workspace deletion",
    ]]);

    const reset = deletionFixture(false);
    reset.api.brokenConsole = broken;
    reset.tabManager.setWorkspaceIdToAttribute = () => {
      throw failure;
    };
    const thrown = assertThrows(
      () => reset.service.resetWorkspaces(),
      "reset propagate reassignment failure",
    );
    assert(thrown === failure);
    assertEquals(reset.logs, [
      ["WorkspacesService: resetting workspace data to defaults"],
      ["WorkspacesService: failed to reassign tabs on reset"],
    ]);
  });
}

Deno.test("cannot remove or archive the active workspace onto another owner's tab", async () => {
  for (const managed of [true, false]) {
    for (const operation of ["archive", "delete"]) {
      const f = deletionFixture(managed);
      const original = f.browser.selectedTab;
      f.fixed.add(f.fallback);
      if (operation === "archive") {
        assertEquals(await f.service.archiveWorkspace(id), null);
      } else f.service.deleteWorkspace(id);
      assertEquals(f.events, []);
      assertEquals(f.current(), id);
      assertEquals(f.initial(), id);
      assert(f.browser.selectedTab === original);
      assertEquals(f.tabs.length, 3);
      assert(f.data.has(id));
    }
  }
});

for (
  const fault of [
    "accepted",
    "before-select",
    "restore",
    "retired",
    "rekey",
    "denied",
    "reordered",
    "redirect",
    "after-switch",
  ]
) {
  Deno.test("managed deletion waits for the target selection: " + fault, () => {
    const f = deletionFixture(true);
    const { browser, tabs, tabManager, fallback } = f;
    const [source, newer] = tabs;
    const session = tabManager.session;
    session.restoreEpoch = 3;
    let signal: AbortSignal | undefined;
    f.service.syncController.deleteWorkspace = (
      _key: string,
      attempt: AbortSignal,
    ) => {
      signal = attempt;
      f.events.push("sync");
      return Promise.resolve();
    };
    let accepted = 0, captures = 0, changed = false;
    const capture = session.captureMove.bind(session);
    session.captureMove = () => {
      captures++;
      const get = capture();
      return () => {
        if (fault === "rekey" && changed) throw new Error("STALE");
        return get();
      };
    };
    tabManager.revealBeforeSelection = () => {
      changed = true;
      if (fault === "before-select") browser.selectedTab = newer;
      if (fault === "restore") session.restoreEpoch++;
      if (fault === "retired") f.api.active = false;
      return true;
    };
    session.selectMember = (cursor: string, index: number, ref: string) => {
      assertEquals([cursor, index, ref], ["move", 2, "tab-2"]);
      accepted++;
      if (fault === "denied") return false;
      browser.selectedTab = fallback;
      if (fault === "redirect") browser.selectedTab = newer;
      if (fault === "reordered") {
        tabs.splice(0, 2, newer, source);
        throw new Error("WRITE_OUTCOME_UNKNOWN");
      }
      return { revision: 1, durability: "memory" };
    };
    tabManager.updateTabsVisibility = () => {
      if (fault === "after-switch") browser.selectedTab = newer;
    };
    f.service.deleteWorkspace(id);
    const ok = fault === "accepted";
    assertEquals(signal?.aborted, !ok);
    assertEquals(
      f.events,
      ok ? ["sync", "close", "close", "delete"] : ["sync"],
    );
    assertEquals(captures, 1);
    assertEquals(
      accepted,
      ["before-select", "restore", "retired", "rekey"].includes(fault) ? 0 : 1,
    );
    assertEquals(f.data.has(id), !ok);
    if (!ok) assert(tabs.length === 3 && tabs.every((t) => t.isConnected));
    assert(
      browser.selectedTab === (
        fault === "before-select" || fault === "redirect" ||
          fault === "after-switch"
          ? newer
          : ok || fault === "reordered"
          ? fallback
          : source
      ),
    );
  });
}

Deno.test("deletion refuses a connected member adopted by another document during Sync", () => {
  for (const managed of [false, true]) {
    const f = deletionFixture(managed);
    const target = f.tabs[0];
    const foreignDocument = {};
    f.api.hook = (step) => {
      if (step === "sync") {
        Object.assign(target, { ownerDocument: foreignDocument });
      }
    };
    f.service.deleteWorkspace(id);
    assert(Reflect.get(target, "ownerDocument") === foreignDocument);
    assert(target.isConnected && f.tabs.includes(target));
    assertEquals(f.events, ["sync"]);
    assert(f.data.has(id));
  }
});

Deno.test("deletion rechecks the replacement after Sync and after a default change", () => {
  for (const managed of [false, true]) {
    for (const timing of ["sync", "default", "control"]) {
      const f = deletionFixture(managed);
      const original = f.browser.selectedTab;
      const mark = () => f.fixed.add(f.fallback);
      if (timing === "sync") {
        f.api.hook = (step) => {
          if (step === "sync") mark();
        };
      }
      if (timing === "default") {
        const set = f.tabManager.dataManagerCtx.setDefaultWorkspace;
        f.tabManager.dataManagerCtx.setDefaultWorkspace = (key: string) => {
          set(key);
          mark();
        };
      }
      f.service.deleteWorkspace(id);
      if (timing === "control") {
        assert(f.browser.selectedTab === f.fallback);
        assertEquals(f.current(), other);
        assertEquals(f.events, ["sync", "close", "close", "delete"]);
        assert(!f.data.has(id));
      } else {
        assert(f.browser.selectedTab === original);
        assertEquals(f.events, ["sync"]);
        if (timing === "sync") assertEquals(f.initial(), id);
        assertEquals(f.current(), id);
        assert(f.data.has(id));
      }
    }
  }
});

for (
  const step of [
    "load",
    "restore",
    "navigate",
    "pin",
    "lookup",
    "discard",
    "return",
    "redirect",
    "control",
  ]
) {
  Deno.test(
    "restoring an archive preserves a later tab choice at " + step,
    async () => {
      const f = fixture();
      const { browser, tabs, api, service, events } = f;
      const [source, other] = tabs;
      const url = "about:robots#saved";
      api.archive.tabs = [{
        url,
        state: step === "navigate" ? null : { entries: [{ url }] },
        pinned: step === "pin",
        isSelected: true,
      }];
      const choices: Tab[] = [];
      let current = source;
      const select = (tab: Tab) => {
        current = tab;
        choices.push(tab);
        const event = new Event("TabSelect");
        Object.defineProperty(event, "target", { value: tab });
        browser.tabContainer.dispatchEvent(event);
      };
      Object.defineProperty(browser, "selectedTab", {
        get: () => current,
        set: (target: Tab) => {
          select(target);
          if (step === "redirect") select(other);
        },
      });
      api.hook = (name) => {
        if (name === step) select(other);
        if (step === "return" && name === "restore") {
          select(other);
          select(source);
        }
      };
      const pending = service.restoreArchivedWorkspace("archive");
      if (step === "load") select(other);
      assertEquals(await pending, id);
      const target = tabs.at(-1)!;
      const control = step === "control";
      assertEquals(events.includes("discard"), true);
      assertEquals(events.includes("select"), control);
      assert(
        current === (control ? target : step === "return" ? source : other),
      );
      assertEquals(
        choices.filter((t) => t === target).length,
        ["control", "redirect", "lookup", "discard"].includes(step) ? 1 : 0,
      );
    },
  );
}

for (const pinned of [false, true]) {
  for (
    const interrupt of [
      "none",
      "refuse",
      "unknown",
      "identity",
      "changed-pin",
      "retire",
      "redirect",
    ]
  ) {
    Deno.test(
      "managed archive selection checks Core pin=" + pinned + " " + interrupt,
      async () => {
        const f = moveFixture();
        const { service, browser, tabs, api, events, tabManager } = f;
        const source = browser.selectedTab;
        const url = "about:robots#managed";
        api.archive.tabs = [{
          url,
          state: { entries: [{ url }] },
          pinned,
          isSelected: true,
        }];
        const session = tabManager.session;
        const observe = session.observe;
        session.captureMove = () => () => {
          if (interrupt === "identity") throw new Error("STALE");
          const row = observe();
          if (interrupt === "retire") api.active = false;
          if (interrupt === "changed-pin") tabs.at(-1)!.pinned = !pinned;
          return row;
        };
        const calls: string[] = [];
        session.selectMember = (
          value: string,
          index: number,
          ref: string,
          kind: string,
        ) => {
          assertEquals(value, "move");
          assertEquals(index, 2);
          assertEquals(ref, "tab-2");
          calls.push(kind);
          if (interrupt === "refuse") return false;
          browser.selectedTab = interrupt === "redirect" ? tabs[1] : tabs[2];
          if (interrupt === "unknown") throw new Error("WRITE_OUTCOME_UNKNOWN");
          return { revision: 1, durability: "memory" };
        };
        api.hook = (step) => {
          if (step === "pin") f.fixed.add(tabs.at(-1)!);
        };
        const ok = interrupt === "none";
        assertEquals(
          await service.restoreArchivedWorkspace("archive"),
          ok ? id : null,
        );
        assertEquals(events.includes("discard"), ok);
        assertEquals(events.includes("select"), ok);
        assertEquals(
          calls,
          ["identity", "retire", "changed-pin"].includes(interrupt)
            ? []
            : [pinned ? "restored-pin" : "member"],
        );
        assert(
          browser.selectedTab ===
            (ok || interrupt === "unknown"
              ? tabs[2]
              : interrupt === "redirect"
              ? tabs[1]
              : source),
        );
        assertEquals(tabs.length, 3);
        assertEquals(tabs[2].getAttribute(membership), id);
      },
    );
  }
}

Deno.test("restore preserves a visibility claim acquired during tab creation, pin or selection", async () => {
  for (const phase of ["open", "pin", "select", "control"]) {
    const f = fixture();
    const previous = f.browser.selectedTab;
    const url = "about:robots#restore";
    f.api.archive.tabs = [{
      state: { entries: [{ url }] },
      url,
      pinned: phase === "pin",
      isSelected: true,
    }];
    let claimed: Tab | undefined;
    f.api.hook = (step) => {
      if (
        (phase === "open" && step === "open") ||
        (["pin", "select"].includes(phase) && step === "restore")
      ) {
        claimed = f.tabs.at(-1);
        if (phase === "open") claimed!.setAttribute(membership, other);
      }
    };
    f.session.getCustomTabValue = (tab, key) =>
      key === "hiddenBy" && tab === claimed ? "extension" : "";
    const ok = phase === "control";
    assertEquals(
      await f.service.restoreArchivedWorkspace("archive"),
      ok ? id : null,
      phase,
    );
    assertEquals(f.events.includes("discard"), ok, phase);
    assertEquals(f.events.includes("restore"), phase !== "open", phase);
    if (phase === "open") {
      assertEquals(f.tabs.at(-1)?.getAttribute(membership), other);
      assert(!f.tabs.at(-1)?.hasAttribute("usercontextid"));
    }
    assert(!f.events.includes("pin"));
    assert(f.browser.selectedTab === (ok ? f.tabs.at(-1) : previous), phase);
  }
});

Deno.test("identical URLs do not prove recovery of saved SessionStore custom values", async () => {
  for (const change of ["lost", "replaced", "later", "extra", "control"]) {
    const f = fixture();
    const url = "about:robots#same";
    const state = {
      entries: [{ url }],
      extData: { sample: "stored", empty: "" },
    };
    f.api.archive.tabs = [{ state, url, pinned: false }];
    const original = f.session.setTabState;
    f.session.setTabState = (tab, value) => {
      original(tab, value);
      const current = JSON.parse(tab.state);
      if (change === "lost") delete current.extData;
      if (change === "replaced") current.extData.sample = "other";
      if (change === "extra") current.extData.another = "new";
      tab.state = JSON.stringify(current);
    };
    f.api.hook = (step) => {
      if (change === "later" && step === "lookup") {
        const tab = f.tabs.at(-1)!;
        const current = JSON.parse(tab.state);
        delete current.extData.empty;
        tab.state = JSON.stringify(current);
      }
    };
    const ok = change === "control" || change === "extra";
    if (ok) {
      assertEquals(
        await f.service.restoreArchivedWorkspace("archive"),
        id,
        change,
      );
    } else if (change === "later") {
      assertEquals(
        await f.service.restoreArchivedWorkspace("archive"),
        null,
        change,
      );
    } else {
      await assertRejects(
        () => f.service.restoreArchivedWorkspace("archive"),
        Error,
        "archive-restore-partial-failure",
        change,
      );
    }
    assertEquals(f.events.includes("discard"), ok, change);
    assertEquals(state.extData, { sample: "stored", empty: "" });
  }
});
