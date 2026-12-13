// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertMatch } from "@std/assert";

class MenuItem extends EventTarget {
  id = "";
  isConnected = true;
  children: MenuItem[] = [];
  parentNode: MenuItem | null = null;
  attrs = new Map<string, string>();
  setAttribute(key: string, value: string) {
    this.attrs.set(key, value);
  }
  appendChild(child: MenuItem) {
    child.parentNode = this;
    this.children.push(child);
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
      getElementById: (id: string) => id === "menu_ToolsPopup" ? tools : null,
      createXULElement: () => new MenuItem(),
    },
  });
}

async function exercise(
  mode: string,
  locale: string,
  tabFaults = false,
  twoWindows = false,
) {
  const previous = ["Services", "ChromeUtils"].map((key) =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const
  );
  const regular = windowMock(false);
  const pb = windowMock(true);
  const second = windowMock(false);
  const windows = twoWindows ? [regular, pb, second] : [regular, pb];
  let blocked = false;
  let writes = 0;
  Object.defineProperty(globalThis, "Services", {
    configurable: true,
    value: {
      appinfo: {},
      prefs: {
        getBoolPref: () => blocked,
        prefHasUserValue: () => true,
        setBoolPref: (_key: string, value: boolean) => {
          blocked = value;
          writes++;
        },
        savePrefFile() {},
      },
      locale: { appLocaleAsBCP47: locale },
      obs: { addObserver() {} },
      wm: {
        getEnumerator: () => ({
          hasMoreElements: () => windows.length > 0,
          getNext: () => windows.shift(),
        }),
      },
    },
  });
  Object.defineProperty(globalThis, "ChromeUtils", {
    configurable: true,
    value: {
      importESModule: () => ({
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
        "./feature-host/TabVisibilityLease.ts",
        new URL("./feature-host/TabVisibilityLease.ts", file).href,
      )
      .replace(
        /from "(\.\.\/[^"]+)"/g,
        (_, path) => "from " + JSON.stringify(new URL(path, file).href),
      );
    const menu = await import(
      "data:application/typescript," + encodeURIComponent(source)
    );
    menu.installFeatureRecoveryMenu();
    assertEquals(pb.tools.children.length, 0);
    if (mode === "production") {
      assertEquals(regular.tools.children.length, 0);
      return;
    }
    const popup = regular.tools.children[0].children[0];
    const render = () => popup.dispatchEvent(new Event("popupshowing"));
    if (twoWindows) {
      const other = second.tools.children[0].children[0];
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
    if (tabFaults) {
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

Deno.test("comparison explains interaction and conflict only during the normal-window trial", async () => {
  await exercise("test", "en-US");
  await exercise("dev", "ja-JP");
});

Deno.test("production never attaches a comparison menu", () =>
  exercise("production", "en-US"));

Deno.test("two visible startup actions cannot undo the same recovery choice", () =>
  exercise("test", "en-US", false, true));

Deno.test("Core can reveal another tab when a SessionStore or Workspaces ownership lookup fails", () =>
  exercise("test", "en-US", true));
