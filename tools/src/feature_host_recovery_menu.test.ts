// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertMatch, assertThrows } from "@std/assert";
import { TabVisibilityLease } from "../../browser-features/modules/modules/feature-host/TabVisibilityLease.ts";

class MenuItem extends EventTarget {
  id = "";
  ownerDocument?: object;
  isConnected = true;
  children: MenuItem[] = [];
  parentNode: MenuItem | null = null;
  attrs = new Map<string, string>();
  setAttribute(key: string, value: string) {
    this.attrs.set(key, value);
  }
  hasAttribute(key: string) {
    return this.attrs.has(key);
  }
  appendChild(child: MenuItem) {
    child.parentNode = this;
    this.children.push(child);
  }
  remove() {
    const parent = this.parentNode;
    if (!parent) return;
    parent.children.splice(parent.children.indexOf(this), 1);
    this.isConnected = false;
    this.parentNode = null;
  }
  replaceChildren() {
    for (const item of this.children) {
      item.isConnected = false;
      item.parentNode = null;
    }
    this.children = [];
  }
}

function windowMock(isPrivate: boolean) {
  const tools = new MenuItem();
  return Object.assign(new EventTarget(), {
    isPrivate,
    tools,
    toolbar: { visible: true },
    location: { href: "chrome://browser/content/browser.xhtml" },
    gBrowserInit: { delayedStartupFinished: true },
    document: {
      documentElement: { getAttribute: () => "navigator:browser" },
      getElementById: (id: string) =>
        id === "menu_ToolsPopup"
          ? tools
          : tools.children.find((item) => item.id === id) ?? null,
      createXULElement() {
        return Object.assign(new MenuItem(), { ownerDocument: this });
      },
    },
  });
}

type SplitScenario =
  | "split-restore"
  | "split-owners"
  | "split-claim"
  | "split-retarget"
  | "split-identity"
  | "split-load"
  | "split-unavailable";

function exerciseSplit(
  win: ReturnType<typeof windowMock>,
  popup: MenuItem,
  scenario: SplitScenario,
) {
  const membership = crypto.randomUUID();
  const makeTab = (workspace: string, hidden: boolean) =>
    Object.assign(new EventTarget(), {
      localName: "tab",
      ownerDocument: win.document,
      isConnected: true,
      pinned: false,
      closing: false,
      group: null,
      splitview: null as object | null,
      hidden,
      workspace,
      hiddenBy: "",
      token: crypto.randomUUID(),
      getAttribute(key: string) {
        return key === "floorpWorkspaceId" ? this.workspace : null;
      },
      hasAttribute(key: string) {
        return key === "floorpWorkspaceId";
      },
    });
  const other = crypto.randomUUID();
  const selected = makeTab(other, false);
  const left = makeTab(membership, true), right = makeTab(membership, true);
  const panes = [left, right];
  const wrapper = {
    localName: "tab-split-view-wrapper",
    tabs: [...panes],
    ownerDocument: win.document,
    isConnected: true,
    hidden: true,
    toggleAttribute(name: string, on: boolean) {
      if (name === "hidden") this.hidden = on;
    },
  };
  const replacement = { ...wrapper, tabs: [...panes] };
  left.splitview = right.splitview = wrapper;
  const shown: number[] = [];
  let selectedWrites = 0, dataWrites = 0, ordinaryShows = 0;
  const browser = {
    tabs: [selected, ...panes],
    get selectedTab() {
      return selected;
    },
    set selectedTab(_tab: typeof selected) {
      selectedWrites++;
    },
    showTab() {
      ordinaryShows++;
    },
    floorpShowSplitPane(tab: typeof left, split: typeof wrapper) {
      shown.push(panes.indexOf(tab));
      if (!tab.hidden || tab.splitview !== split || !split.tabs.includes(tab)) {
        return;
      }
      tab.hidden = false;
      tab.dispatchEvent(new Event("TabShow"));
    },
    floorpRevealSplitWrapper(split: typeof wrapper) {
      assert(
        !left.hidden && !right.hidden && !left.hiddenBy && !right.hiddenBy,
      );
      split.toggleAttribute("hidden", false);
    },
  };
  const regular = Object.assign(win, {
    gBrowser: browser,
    SessionStore: {
      getCustomTabValue(tab: typeof left, key: string) {
        return key === "hiddenBy" ? tab.hiddenBy : "";
      },
      setCustomTabValue() {
        dataWrites++;
      },
      deleteCustomTabValue() {
        dataWrites++;
      },
    },
    workspacesFuncs: undefined as { ownsTabVisibility(): boolean } | undefined,
  });
  const render = () => {
    popup.dispatchEvent(new Event("popupshowing"));
    const ordinary = popup.children.find((item) =>
      item.id === "floorp-feature-recovery-show-tab"
    );
    assert(ordinary?.hasAttribute("disabled"), "no ordinary tab reveal");
    const actions = popup.children.filter((item) =>
      item.id === "floorp-feature-recovery-show-split"
    );
    assert(actions.length <= 1);
    return actions[0];
  };
  const available = () => {
    const item = render();
    assert(item && !item.hasAttribute("disabled"), "missing split recovery");
    return item;
  };
  const invoke = (item: MenuItem) => item.dispatchEvent(new Event("command"));
  const unchanged = () => {
    assertEquals([ordinaryShows, selectedWrites, dataWrites], [0, 0, 0]);
    assert(browser.selectedTab === selected && !selected.hidden);
    assert(
      browser.tabs.length === 3 && browser.tabs[0] === selected &&
        browser.tabs[1] === left && browser.tabs[2] === right,
    );
    assertEquals(browser.tabs.map((tab) => tab.workspace), [
      other,
      membership,
      membership,
    ]);
  };
  if (scenario === "split-load") {
    const many = [selected];
    for (let i = 0; i < 256; i++) {
      const tabs = [makeTab(other, true), makeTab(other, true)];
      tabs[0].splitview = tabs[1].splitview = { ...wrapper, tabs };
      tabs[1].hiddenBy = "elsewhere";
      many.push(...tabs);
    }
    many.push(...panes);
    let reads = 0;
    browser.tabs = new Proxy(many, {
      get(t, key) {
        if (typeof key === "string" && /^\d+$/.test(key)) reads++;
        return Reflect.get(t, key);
      },
    });
    const item = available();
    assert(
      reads <= many.length * 8,
      "opening scanned " + reads + " tab positions",
    );
    invoke(item);
    assert(!left.hidden && !right.hidden && !wrapper.hidden);
    assert(many.slice(1, -2).every((t) => t.hidden));
    return;
  }
  if (scenario === "split-unavailable") {
    Object.defineProperty(browser, "selectedTab", {
      get() {
        throw new Error("tab selection unavailable");
      },
    });
    assert(!render());
    assert(
      popup.children.some((item) =>
        item.id === "floorp-feature-recovery-diagnostics"
      ),
    );
    assertEquals(shown, []);
    return;
  }
  if (scenario === "split-restore") {
    const stale = available();
    win.dispatchEvent(new Event("SSWindowStateBusy"));
    win.dispatchEvent(new Event("SSWindowStateReady"));
    invoke(stale);
    assertEquals(
      shown,
      [],
      "the same pair cannot inherit a pre-restore command",
    );
    win.dispatchEvent(new Event("SSWindowRestoring"));
    assert(!render());
    win.dispatchEvent(new Event("SSWindowStateBusy"));
    assert(!render());
    win.dispatchEvent(new Event("SSWindowStateReady"));
    left.addEventListener("TabShow", () => {
      win.dispatchEvent(new Event("SSWindowStateBusy"));
      win.dispatchEvent(new Event("SSWindowStateReady"));
    }, { once: true });
    invoke(available());
    assertEquals(
      shown,
      [0],
      "restoration during TabShow retires the remaining steps",
    );
    assert(!left.hidden && right.hidden && wrapper.hidden);
    unchanged();
    invoke(available());
  } else if (scenario === "split-identity") {
    for (const pane of panes) {
      const item = available();
      pane.token = crypto.randomUUID();
      invoke(item);
      assertEquals(shown, [], "an old command must still identify both panes");
      assert(left.hidden && right.hidden && wrapper.hidden);
    }
    left.addEventListener("TabShow", () => {
      right.token = crypto.randomUUID();
    }, { once: true });
    invoke(available());
    assertEquals(shown, [0]);
    assert(!left.hidden && right.hidden && wrapper.hidden);
    right.addEventListener("TabShow", () => {
      left.token = crypto.randomUUID();
    }, { once: true });
    invoke(available());
    assertEquals(shown, [0, 1]);
    assert(!left.hidden && !right.hidden && wrapper.hidden);
    unchanged();
    invoke(available());
  } else if (scenario === "split-owners") {
    const stale = available();
    const beforeClaim = available();
    invoke(stale);
    regular.workspacesFuncs = { ownsTabVisibility: () => true };
    invoke(beforeClaim);
    assert(!render(), "active Workspaces keeps ownership");
    regular.workspacesFuncs = { ownsTabVisibility: () => false };
    const beforePrivate = available();
    regular.isPrivate = true;
    invoke(beforePrivate);
    regular.isPrivate = false;
    right.workspace = other;
    assert(!render(), "different memberships");
    left.workspace = right.workspace = "not-a-workspace";
    assert(!render(), "matching malformed memberships");
    left.workspace = right.workspace = membership;
    assertEquals(shown, []);
    assert(left.hidden && right.hidden && wrapper.hidden);
    invoke(available());
  } else {
    if (scenario === "split-retarget") {
      const beforeSwap = available();
      left.splitview = right.splitview = replacement;
      invoke(beforeSwap);
      assertEquals(shown, [], "a command cannot follow a replacement wrapper");
      assert(wrapper.hidden && replacement.hidden);
      left.splitview = right.splitview = wrapper;
    }
    left.addEventListener("TabShow", () => {
      if (scenario === "split-claim") right.hiddenBy = "another-owner";
      else left.splitview = right.splitview = replacement;
    }, { once: true });
    invoke(available());
    assertEquals(shown, [0], "recheck both panes after synchronous TabShow");
    assert(
      !left.hidden && right.hidden && wrapper.hidden && replacement.hidden,
    );
    unchanged();
    if (scenario === "split-retarget") return;
    assertEquals(right.hiddenBy, "another-owner");
    assert(!render(), "the new owner prevents a retry");
    right.hiddenBy = "";
    invoke(available());
  }
  assertEquals(shown, [0, 1], "only each hidden pane is shown once");
  assert(!left.hidden && !right.hidden && !wrapper.hidden);
  assert(left.splitview === wrapper && right.splitview === wrapper);
  assert(!render(), "an already visible pair needs no action");
  unchanged();
}

const tabTransitions = [
  "adopt before controller lookup",
  "append another hidden tab",
  "join a group",
  "become a split pane",
  "replace the browser",
  "replace SessionStore",
  "replace identity during final claim lookup",
  "replace identity during last recheck",
  "replace Workspaces",
  "move to a different window",
] as const;

async function exercise(
  mode: string,
  locale: string,
  scenario:
    | SplitScenario
    | "comparison"
    | "visibility"
    | "tabs"
    | { change: typeof tabTransitions[number] }
    | "two-windows"
    | "window-read"
    | "window-register"
    | "window-notify"
    | "window-append"
    | "nested-end"
    | "nested-retirement" = "comparison",
) {
  const previous = ["Services", "ChromeUtils", "Components"].map((key) =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const
  );
  const regular = windowMock(false);
  const pb = windowMock(true);
  const second = windowMock(false);
  const windows = scenario === "two-windows"
    ? [regular, pb, second]
    : [regular, pb];
  type Win = ReturnType<typeof windowMock>;
  let ready: ((win: Win) => void) | undefined;
  if (scenario === "window-read" || scenario === "window-register") {
    windows.unshift(second);
  }
  const unavailable = () => {
    throw new Error("synthetic document unavailable");
  };
  if (scenario === "window-read") {
    Object.defineProperty(second, "gBrowserInit", { get: unavailable });
  }
  if (scenario === "window-register" || scenario === "window-notify") {
    second.addEventListener = unavailable;
  }
  if (scenario === "window-append") {
    second.tools.appendChild = (child) => {
      MenuItem.prototype.appendChild.call(second.tools, child);
      unavailable();
    };
  }
  let blocked = false;
  let writes = 0;
  Object.defineProperty(globalThis, "Services", {
    configurable: true,
    value: {
      appinfo: {},
      prefs: {
        getBoolPref: () => blocked,
        getStringPref: () => mode,
        prefHasUserValue: () => true,
        setBoolPref: (_key: string, value: boolean) => {
          blocked = value;
          writes++;
        },
        savePrefFile() {},
      },
      locale: { appLocaleAsBCP47: locale },
      obs: {
        addObserver(callback: (win: Win) => void, topic: string) {
          if (topic === "browser-delayed-startup-finished") ready = callback;
        },
      },
      wm: {
        getEnumerator: () => ({
          hasMoreElements: () => windows.length > 0,
          getNext: () => windows.shift(),
        }),
      },
    },
  });
  const trial = scenario === "split-identity" ||
    (typeof scenario === "object" &&
      (scenario.change === "replace identity during final claim lookup" ||
        scenario.change === "replace identity during last recheck"));
  Object.defineProperty(globalThis, "Components", {
    configurable: true,
    value: {
      utils: {
        isESModuleLoaded: (url: string) =>
          trial && url.endsWith("/TabSessionIdentity.sys.mjs"),
      },
    },
  });
  Object.defineProperty(globalThis, "ChromeUtils", {
    configurable: true,
    value: {
      importESModule: (url: string) => ({
        createTabIdentityReader() {
          assert(trial && url.endsWith("/TabSessionIdentity.sys.mjs"));
          return (tab: { token: string }) => tab.token;
        },
        PrivateBrowsingUtils: {
          isWindowPrivate: (win: typeof pb) => win.isPrivate,
        },
      }),
    },
  });
  try {
    const file = new URL(
      "../../browser-features/modules/modules/FeatureRecoveryMenu.sys.mts",
      import.meta.url,
    );
    const core = new URL(
      "./FeatureRecovery.sys.mts?" + crypto.randomUUID(),
      file,
    );
    const { featureRecovery } = await import(core.href);
    const effects = new Map<string, boolean>();
    let calls = 0;
    let includeFindbar: ((enabled: boolean) => void) | undefined;
    const back = new AbortController();
    for (const id of ["findbar-placement", "back-button-visibility"]) {
      effects.set(id, true);
      const { signal } = id === "back-button-visibility"
        ? back
        : new AbortController();
      featureRecovery.start(id, () =>
        Promise.resolve({
          recoveryStatus: "active",
          windowPolicyTrial: () =>
            signal.aborted ? undefined : ({
              version: "v1",
              signal,
              current: () => !signal.aborted,
              include: (on: boolean) => {
                calls++;
                if (id === "findbar-placement" && includeFindbar) {
                  return includeFindbar(on);
                }
                effects.set(id, on);
              },
            }),
        }));
    }
    // Substitute only the build mode and resolve the module's own imports.
    const source = (await Deno.readTextFile(file))
      .replaceAll("import.meta.env.MODE", JSON.stringify(mode))
      .replace("./FeatureRecovery.sys.mts", core.href)
      .replace(
        /from "(\.\.?\/[^"]+)"/g,
        (_, path) => "from " + JSON.stringify(new URL(path, file).href),
      );
    const menu = await import(
      "data:application/typescript," + encodeURIComponent(source)
    );
    if (
      scenario === "window-read" || scenario === "window-register" ||
      scenario === "window-notify" || scenario === "window-append"
    ) {
      const messages: unknown[][] = [];
      const log = console.error;
      try {
        console.error = (...args) => messages.push(args);
        menu.installFeatureRecoveryMenu();
        assert(ready);
        if (scenario === "window-notify" || scenario === "window-append") {
          ready(second);
        }
      } finally {
        console.error = log;
      }
      assertEquals(messages, [["[FeatureHost] recovery menu unavailable"]]);
      assertEquals(
        second.tools.children.length,
        0,
        "no inert menu left after failure",
      );
      assertEquals(
        regular.tools.children.length,
        1,
        "already ready window retained",
      );
      const late = windowMock(false);
      ready(late);
      ready(pb);
      assertEquals(pb.tools.children.length, 0);
      if (scenario === "window-append") {
        second.tools.appendChild = MenuItem.prototype.appendChild;
        ready(second);
        assertEquals(
          second.tools.children.length,
          1,
          "fresh registration after failure",
        );
      }
      for (const win of [regular, late]) {
        ready(win);
        assertEquals(win.tools.children.length, 1, "duplicate ready event");
        const tab = {
          ownerDocument: win.document,
          hidden: true,
          isConnected: true,
          getAttribute: () => "workspace",
          hasAttribute: () => false,
        };
        Object.assign(win, {
          gBrowser: {
            tabs: [tab],
            showTab(target: typeof tab) {
              assert(target === tab);
              target.hidden = false;
            },
          },
          SessionStore: { getCustomTabValue: () => "" },
        });
        const popup = win.tools.children[0].children[0];
        popup.dispatchEvent(new Event("popupshowing"));
        const command = (name: string) =>
          popup.children.find((item) =>
            item.id === "floorp-feature-recovery-" + name
          );
        assert(command("startup") && command("diagnostics"));
        const reveal = command("show-tab");
        assert(reveal && !reveal.hasAttribute("disabled"));
        reveal.dispatchEvent(new Event("command"));
        assert(!tab.hidden, "reveal in this window");
      }
      assertEquals(writes, 0);
      return;
    }
    menu.installFeatureRecoveryMenu();
    assertEquals(pb.tools.children.length, 0);
    if (mode === "production") {
      assertEquals(regular.tools.children.length, 0);
      return;
    }
    const popup = regular.tools.children[0].children[0];
    const render = () => popup.dispatchEvent(new Event("popupshowing"));
    if (scenario === "visibility") {
      const registry = TabVisibilityLease.forDocument(regular.document);
      const owner = {
        featureId: "fixture-owner",
        epoch: "fixture-epoch",
        generation: 1,
      };
      const peer = { ...owner, featureId: "fixture-peer" };
      const notice = () => {
        render();
        return popup.children.find((item) =>
          item.id.endsWith("-visibility-conflict")
        );
      };
      const first = registry.claim(owner, () => {});
      assert(first.acquire());
      const contender = registry.claim(peer, () => {});
      contender.release();
      const interrupted = notice();
      assert(interrupted && interrupted.hasAttribute("disabled"));
      const text = interrupted.attrs.get("label") ?? "";
      assert(!text.includes("fixture"));
      assertMatch(text, locale.startsWith("ja") ? /停止/ : /stopped/i);
      first.release();
      assert(!notice());
      const ids = [peer.featureId, owner.featureId];
      registry.configure(ids, null, registry.revision);
      const undecided = notice();
      assert(undecided && undecided.hasAttribute("disabled"));
      const label = undecided.attrs.get("label") ?? "";
      assert(!label.includes("fixture"));
      assertMatch(label, locale.startsWith("ja") ? /標準/ : /default/i);
      assert(label !== text);
      registry.configure(ids, owner.featureId, registry.revision);
      assert(!notice());
      const reservation = () => {
        render();
        return popup.children.find((item) =>
          item.id.endsWith("-visibility-reserved")
        );
      };
      assert(!reservation());
      assertThrows(
        () => registry.claim(peer, () => {}),
        Error,
        "RESOURCE_CONFLICT",
      );
      const declined = reservation();
      assert(declined && declined.hasAttribute("disabled"));
      const message = declined.attrs.get("label") ?? "";
      assert(
        !message.includes("fixture") && message !== label && message !== text,
      );
      assertMatch(message, locale.startsWith("ja") ? /割り当て/ : /assigned/i);
      const selected = registry.claim(owner, () => {});
      assert(
        selected.acquire() && reservation() && !notice() && selected.current,
      );
      selected.release();
      assert(reservation() && !notice());
      registry.configure(ids, peer.featureId, registry.revision);
      assert(!reservation() && !notice());
      assertEquals(pb.tools.children.length, 0);
      assertEquals(writes, 0);
      return;
    }
    if (
      scenario === "split-owners" || scenario === "split-claim" ||
      scenario === "split-retarget" || scenario === "split-load" ||
      scenario === "split-unavailable" || scenario === "split-identity" ||
      scenario === "split-restore"
    ) {
      exerciseSplit(regular, popup, scenario);
      assertEquals(writes, 0);
      assertEquals(pb.tools.children.length, 0);
      return;
    }
    if (scenario === "two-windows") {
      const other = second.tools.children[0].children[0];
      render();
      const original = popup.children.find((item) =>
        item.id.endsWith("-startup")
      );
      assert(original);
      const parent = popup.parentNode;
      popup.ownerDocument = pb.document;
      original.dispatchEvent(new Event("command"));
      render();
      assert(popup.children.includes(original));
      popup.ownerDocument = regular.document;
      popup.parentNode = other.parentNode;
      original.dispatchEvent(new Event("command"));
      render();
      assert(popup.children.includes(original));
      popup.parentNode = parent;
      assertEquals(writes, 0);
      for (const target of [true, false]) {
        render();
        other.dispatchEvent(new Event("popupshowing"));
        const before = writes;
        for (const menu of [popup, other]) {
          const action = menu.children.find((item) =>
            item.id.endsWith("-startup")
          );
          assert(action);
          assertEquals(action.attrs.get("checked"), String(!target));
          action.dispatchEvent(new Event("command"));
          assertEquals(featureRecovery.blocked, false);
          assertEquals(featureRecovery.blockedOnStartup, target);
          assertEquals(action.attrs.get("checked"), String(target));
          assertEquals(writes, before + 1);
        }
      }
      return;
    }
    if (typeof scenario === "object") {
      const { change } = scenario;
      const tab = {
        token: crypto.randomUUID(),
        ownerDocument: regular.document,
        hidden: true,
        isConnected: true,
        group: null as object | null,
        splitview: null as object | null,
        getAttribute: () => "workspace",
        hasAttribute: () => false,
      };
      let shows = 0, inspections = 0, reads = 0;
      let armed = false;
      const browser = { tabs: [tab], showTab: () => shows++ };
      const controller = {
        ownsTabVisibility() {
          if (armed) inspections++;
          if (armed && change === "append another hidden tab") {
            if (inspections === 1) browser.tabs.push({ ...tab });
            return true;
          }
          return false;
        },
      };
      // Simulate a synchronous handoff on either side of the legacy
      // controller call. No replacement inherits the previous decision.
      const store = {
        getCustomTabValue(): string {
          if (!armed) return "";
          reads++;
          if (change === "adopt before controller lookup") {
            tab.ownerDocument = second.document;
          } else if (inspections) {
            if (change === "replace identity during final claim lookup") {
              tab.token = crypto.randomUUID();
            }
            if (
              change === "replace identity during last recheck" && reads === 3
            ) {
              tab.token = crypto.randomUUID();
            }
            if (change === "join a group") tab.group = {};
            if (change === "become a split pane") tab.splitview = {};
            if (change === "replace the browser") win.gBrowser = { ...browser };
            if (change === "replace SessionStore") {
              win.SessionStore = { ...store };
            }
            if (change === "replace Workspaces") {
              win.workspacesFuncs = { ownsTabVisibility: () => true };
            }
            if (change === "move to a different window") {
              tab.ownerDocument = second.document;
            }
          }
          return "";
        },
      };
      const win = Object.assign(regular, {
        gBrowser: browser,
        SessionStore: store,
        workspacesFuncs: controller,
      });
      render();
      const item = popup.children.find((child) =>
        child.id === "floorp-feature-recovery-show-tab"
      );
      assert(item && !item.hasAttribute("disabled"));
      armed = true;
      item.dispatchEvent(new Event("command"));
      const adopted = change === "adopt before controller lookup";
      assertEquals(
        inspections,
        adopted ? 0 : 1,
        "no foreign tab passed to Workspaces",
      );
      assertEquals(
        reads,
        adopted || change === "append another hidden tab"
          ? 1
          : change === "replace identity during last recheck"
          ? 3
          : 2,
      );
      assertEquals(shows, 0);
      return;
    }
    if (scenario === "tabs") {
      const tabs = Array.from({ length: 5 }, () => ({
        ownerDocument: regular.document,
        hidden: true,
        isConnected: true,
        hasAttribute: () => false,
        getAttribute: () => "workspace",
      }));
      type Tab = typeof tabs[number];
      let fault = false;
      let owner = "";
      let onCheck: (() => void) | undefined;
      const shown: Tab[] = [];
      Object.assign(regular, {
        gBrowser: {
          tabs,
          showTab(tab: Tab) {
            shown.push(tab);
            tab.hidden = false;
          },
        },
        SessionStore: {
          getCustomTabValue(tab: Tab) {
            if (tab === tabs[0]) throw new Error("unreadable owner");
            return tab === tabs[1] ? "other" : tab === tabs[4] ? owner : "";
          },
        },
        workspacesFuncs: {
          ownsTabVisibility(tab: Tab) {
            if (tab === tabs[2] || fault) throw new Error("unavailable");
            if (tab === tabs[4]) {
              const callback = onCheck;
              onCheck = undefined;
              callback?.();
            }
            return tab === tabs[3];
          },
        },
      });
      const recovery = () => {
        render();
        const item = popup.children.find((child) =>
          child.id === "floorp-feature-recovery-show-tab"
        );
        assert(item);
        return item;
      };
      const stale = recovery();
      assert(
        !stale.attrs.has("disabled"),
        "an unrelated ownership failure must not hide a proven recovery target",
      );
      fault = true;
      stale.dispatchEvent(new Event("command"));
      assertEquals(shown.length, 0);
      assert(
        recovery().attrs.has("disabled"),
        "no speculative reveal on failed lookup",
      );
      fault = false;
      const old = recovery();
      regular.dispatchEvent(new Event("SSWindowRestoring"));
      old.dispatchEvent(new Event("command"));
      assertEquals(shown.length, 0, "no reveal during native replacement");
      assert(recovery().attrs.has("disabled"));
      regular.dispatchEvent(new Event("SSWindowStateBusy"));
      assert(recovery().attrs.has("disabled"));
      assert(
        popup.children.some((item) =>
          item.id === "floorp-feature-recovery-diagnostics" &&
          !item.attrs.has("disabled")
        ),
      );
      regular.dispatchEvent(new Event("SSWindowStateReady"));
      const attached = recovery();
      regular.dispatchEvent(new Event("SSWindowStateBusy"));
      regular.dispatchEvent(new Event("SSWindowStateReady"));
      attached.dispatchEvent(new Event("command"));
      assertEquals(shown.length, 0, "a stale menu cannot cross Busy and Ready");
      const changing = recovery();
      onCheck = () => {
        regular.dispatchEvent(new Event("SSWindowStateBusy"));
        regular.dispatchEvent(new Event("SSWindowStateReady"));
      };
      changing.dispatchEvent(new Event("command"));
      assertEquals(onCheck, undefined);
      assertEquals(
        shown.length,
        0,
        "a restore during the last ownership check retires the reveal",
      );
      for (const change of ["owner", "render", "private", "move", "close"]) {
        const item = recovery();
        const candidate = tabs[4];
        onCheck = () => {
          if (change === "owner") owner = "other";
          if (change === "render") render();
          if (change === "private") regular.isPrivate = true;
          if (change === "move") tabs.pop();
          if (change === "close") candidate.isConnected = false;
        };
        item.dispatchEvent(new Event("command"));
        assertEquals(onCheck, undefined, change);
        assertEquals(shown.length, 0, change);
        assert(candidate.hidden, change);
        owner = "";
        regular.isPrivate = false;
        candidate.isConnected = true;
        if (change === "move") tabs.push(candidate);
      }
      onCheck = render;
      recovery();
      assertEquals(
        popup.children.filter((item) =>
          item.id === "floorp-feature-recovery-show-tab"
        ).length,
        1,
      );
      recovery().dispatchEvent(new Event("command"));
      assertEquals(shown.length, 1);
      assert(shown[0] === tabs[4]);
      assert(tabs.slice(0, 4).every((t) => t.hidden));
      assert(recovery().attrs.has("disabled"));
      return;
    }
    const row = (key: string) =>
      popup.children.find((item) =>
        item.id === "floorp-feature-recovery-trial-" + key
      );
    const command = (key: string) => {
      const item = row(key);
      assert(item && !item.attrs.has("disabled"), key);
      item.dispatchEvent(new Event("command"));
      render();
    };
    if (scenario === "nested-end" || scenario === "nested-retirement") {
      // Exercise the real registry's synchronous notification and prohibition
      // on reentering the same lease before that notification completes.
      const path = new URL("./feature-host/WindowPlacementRegistry.ts", file);
      const registry = (await Deno.readTextFile(path))
        .replaceAll("import.meta.env.MODE", JSON.stringify(mode))
        .replace("../FeatureRecovery.sys.mts", core.href)
        .replace(
          /from "(\.\/[^"]+)"/g,
          (_, url) => "from " + JSON.stringify(new URL(url, path).href),
        );
      const { createWindowPlacementRegistry } = await import(
        "data:application/typescript," + encodeURIComponent(registry)
      );
      const policy = createWindowPlacementRegistry(
        Symbol("test-findbar"),
        "test.findbar",
        "Findbar",
        ["top"],
      );
      const lease = policy.publish(regular, "top");
      includeFindbar = lease.include;
      const retiring = scenario === "nested-retirement";
      let nested = 0;
      const unsubscribe = policy.observe(regular, (value: string | null) => {
        effects.set("findbar-placement", value !== null);
        if (value !== null || nested++) return;
        if (retiring) {
          effects.set("back-button-visibility", false);
          back.abort();
          render();
        } else {
          row("end")!.dispatchEvent(new Event("command"));
        }
      });
      try {
        render();
        command("start");
        command("unknown");
        const stale = row("findbar-placement")!;
        stale.dispatchEvent(new Event("command"));
        assertEquals(nested, 1);
        assertEquals([...effects.values()], [true, !retiring], scenario);
        const after = calls;
        stale.dispatchEvent(new Event("command"));
        assertEquals(calls, after, "no commands from the ended comparison");
        render();
        assert(!row("end") && !row("result-0"));
        if (retiring) {
          assert(row("interrupted"));
          await Promise.resolve();
          assertEquals(calls, after, "no double restoration on abort delivery");
        } else {
          assert(!row("interrupted"));
          command("start");
          command("findbar-placement");
          await Promise.resolve();
          assertEquals([...effects.values()], [false, true]);
          command("end");
          assertEquals([...effects.values()], [true, true]);
        }
        assertEquals(writes, 0);
      } finally {
        unsubscribe();
        lease();
      }
      return;
    }
    render();
    assert(!row("interaction") && !row("limits"));
    command("start");
    const ja = locale.startsWith("ja");
    for (
      const [key, pattern] of [
        ["interaction", ja ? /別々.*影響/ : /different.*interact/],
        [
          "limits",
          ja ? /原因.*競合.*断定できません/ : /can’t prove.*cause.*conflict/,
        ],
      ] as const
    ) {
      const item = row(key);
      assert(item, "missing " + key + " guidance in " + locale);
      assertEquals(item.attrs.get("disabled"), "true");
      assertMatch(item.attrs.get("label") ?? "", pattern);
    }
    assert(!row("result-0"), "guidance must not create an observation");
    assertEquals([...effects.values()], [true, true]);
    command("back-button-visibility");
    command("unknown");
    assertEquals([...effects.values()], [true, false]);
    assertEquals(
      row("result-0")?.attrs.get("label"),
      (ja ? "判定できない" : "Inconclusive") + " — findbar-placement v1",
    );
    command("end");
    assertEquals([...effects.values()], [true, true]);
    assert(!row("interaction") && !row("limits") && !row("result-0"));

    command("start");
    command("findbar-placement");
    command("yes");
    const stale = row("findbar-placement");
    assert(stale);
    assertEquals([...effects.values()], [false, true]);
    effects.set("back-button-visibility", false);
    back.abort();
    await Promise.resolve();
    assertEquals(
      [...effects.values()],
      [true, false],
      "restore before another menu opening",
    );
    const restoredCalls = calls;
    stale.dispatchEvent(new Event("command"));
    assertEquals(calls, restoredCalls, "no stale calls after interruption");
    assertEquals(
      [...effects.values()],
      [true, false],
      "old menu action fenced",
    );
    render();
    assert(row("interrupted") && !row("result-0") && !row("end"));
  } finally {
    for (const [key, property] of previous) {
      if (property) Object.defineProperty(globalThis, key, property);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

Deno.test("visibility recovery distinguishes an interrupted owner from an undecided assignment", async () => {
  await exercise("test", "en-US", "visibility");
  await exercise("dev", "ja-JP", "visibility");
});

Deno.test("comparison explains interaction and conflict only during the normal-window trial", async () => {
  await exercise("test", "en-US");
  await exercise("dev", "ja-JP");
});

Deno.test("production never attaches a comparison menu", () =>
  exercise("production", "en-US"));

Deno.test("a closing window cannot interrupt registration on ready peers", () =>
  exercise("dev", "en-US", "window-read"));

Deno.test("failed recovery registration leaves no inert menu and preserves ready peers", () =>
  exercise("test", "ja", "window-register"));

Deno.test("failed delayed startup registration preserves the next recovery window", () =>
  exercise("test", "en-US", "window-notify"));

Deno.test("failed menu insertion removes only the new menu and permits a retry", () =>
  exercise("test", "en-US", "window-append"));

Deno.test("two visible startup actions cannot undo the same recovery choice", () =>
  exercise("test", "en-US", "two-windows"));

Deno.test("Core can reveal another tab when a SessionStore or Workspaces ownership lookup fails", () =>
  exercise("test", "en-US", "tabs"));

for (const change of tabTransitions) {
  Deno.test(
    "Core checks tab recovery across ownership reads: " + change,
    () => exercise("test", "en-US", { change }),
  );
}

Deno.test("ending the comparison inside a placement notification restores the effect", () =>
  exercise("test", "en-US", "nested-end"));

Deno.test("rendering during a comparison participant's retirement restores the survivor once", () =>
  exercise("test", "en-US", "nested-retirement"));

Deno.test("Core split recovery requires a current normal window and an unclaimed pair", () =>
  exercise("dev", "ja-JP", "split-owners"));

Deno.test("Core split recovery respects a sibling claim during TabShow and permits a fresh retry", () =>
  exercise("test", "en-US", "split-claim"));

Deno.test("Core split recovery never follows a wrapper replaced before or during TabShow", () =>
  exercise("test", "en-US", "split-retarget"));

Deno.test("Core split recovery checks both identities before each pane and its wrapper", () =>
  exercise("test", "en-US", "split-identity"));

Deno.test("opening recovery scans the tab list a bounded number of times across many claimed splits", () =>
  exercise("test", "en-US", "split-load"));

Deno.test("a window restore retires split recovery before and between reveals", () =>
  exercise("test", "en-US", "split-restore"));

Deno.test("unreadable selection cannot remove the other recovery commands", () =>
  exercise("test", "en-US", "split-unavailable"));
