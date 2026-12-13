// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertMatch } from "@std/assert";

class MenuItem extends EventTarget {
  id = "";
  isConnected = true;
  children: MenuItem[] = [];
  attrs = new Map<string, string>();
  setAttribute(key: string, value: string) {
    this.attrs.set(key, value);
  }
  appendChild(child: MenuItem) {
    this.children.push(child);
  }
  replaceChildren() {
    for (const item of this.children) item.isConnected = false;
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

async function exercise(mode: string, locale: string) {
  const previous = ["Services", "ChromeUtils"].map((key) =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const
  );
  const regular = windowMock(false);
  const pb = windowMock(true);
  const windows = [regular, pb];
  Object.defineProperty(globalThis, "Services", {
    configurable: true,
    value: {
      appinfo: {},
      prefs: { getBoolPref: () => false },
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
    for (const id of ["findbar-placement", "back-button-visibility"]) {
      effects.set(id, true);
      featureRecovery.start(id, () =>
        Promise.resolve({
          recoveryStatus: "active",
          windowPolicyTrial: () => ({
            version: "v1",
            current: () => true,
            include: (on: boolean) => effects.set(id, on),
          }),
        }));
    }
    // Substitute only the build mode and resolve the module's own imports.
    const source = (await Deno.readTextFile(file))
      .replaceAll("import.meta.env.MODE", JSON.stringify(mode))
      .replace("./FeatureRecovery.sys.mts", core.href)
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
