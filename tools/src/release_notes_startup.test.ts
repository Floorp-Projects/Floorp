// SPDX-License-Identifier: MPL-2.0

import { strict as assert } from "node:assert";
import { RELEASE_NOTES_PREFS } from "../../browser-features/modules/common/release-notes.ts";

const notes = "https://example.invalid/release/1";
const choice = "about:welcome?releaseNotes=1";
const membership = "floorpWorkspaceId";
const { showStartupReleaseNotes } = await import(
  new URL(
    "../../browser-features/modules/modules/release-notes-startup.ts",
    import.meta.url,
  ).href
);

function makeWindow(id = "selected") {
  const selected: string[] = [];
  const opened: string[] = [];
  const document = {};
  const events = new EventTarget();
  const chrome = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  const makeTab = (url: string, assigned?: string) => ({
    url,
    ownerDocument: document,
    isConnected: true,
    getAttribute: (name: string) => name === membership ? assigned : null,
    setAttribute(name: string, value: string) {
      assert.equal(name, membership);
      assigned = value;
    },
  });
  let current = makeTab("original", id);
  const win = {
    document,
    closed: false,
    gBrowserInit: { delayedStartupFinished: true },
    delayedStartupPromise: chrome.promise,
    addEventListener(name: string, listener: EventListener) {
      events.addEventListener(name, listener);
      waiting.resolve();
    },
    removeEventListener: events.removeEventListener.bind(events),
    get workspacesFuncs(): never {
      throw new Error("Workspaces startup failed");
    },
    tabOpen: (_tab: typeof current) => {},
    gBrowser: {
      addTab(url: string) {
        opened.push(url);
        const tab = makeTab(url);
        win.tabOpen(tab);
        return tab;
      },
      get selectedTab() {
        return current;
      },
      set selectedTab(tab) {
        selected.push(tab.url);
        current = tab;
      },
    },
  };
  return { win, selected, opened, events, chrome, waiting };
}

async function fixture(
  test: (ctx: {
    current: ReturnType<typeof makeWindow>;
    prefs: Map<string, string | boolean>;
    initialized: PromiseWithResolvers<void>;
    restored: PromiseWithResolvers<void>;
    run: (version?: Promise<boolean>) => Promise<void>;
  }) => Promise<void>,
) {
  const previous = ["Services", "ChromeUtils"].map((key) =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const
  );
  const prefs = new Map<string, string | boolean>();
  const initialized = Promise.withResolvers<void>();
  const restored = Promise.withResolvers<void>();
  const ctx = {
    current: makeWindow(),
    prefs,
    initialized,
    restored,
    run: (version = Promise.resolve(true)) =>
      showStartupReleaseNotes(notes, version),
  };
  const read = (key: string, fallback: unknown) => prefs.get(key) ?? fallback;
  try {
    Object.defineProperty(globalThis, "Services", {
      configurable: true,
      value: {
        wm: { getMostRecentWindow: () => ctx.current.win },
        scriptSecurityManager: { getSystemPrincipal: () => ({}) },
        prefs: {
          getBoolPref: read,
          getStringPref: read,
          setBoolPref: (key: string, value: boolean) => prefs.set(key, value),
        },
      },
    });
    Object.defineProperty(globalThis, "ChromeUtils", {
      configurable: true,
      value: {
        importESModule: () => ({
          SessionStore: {
            promiseInitialized: initialized.promise,
            promiseAllWindowsRestored: restored.promise,
          },
        }),
      },
    });
    await test(ctx);
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

Deno.test("release notes preserve restored membership even without Workspaces", () =>
  fixture(async (ctx) => {
    const original = ctx.current;
    const showing = ctx.run();
    ctx.initialized.resolve();
    await ctx.initialized.promise;
    await Promise.resolve();
    assert.deepEqual(original.opened, []);
    original.win.closed = true;
    ctx.current = makeWindow("other window");
    ctx.restored.resolve();
    await showing;
    assert.deepEqual(original.opened, []);
    assert.deepEqual(ctx.current.selected, [notes, choice]);
    assert.equal(
      ctx.current.win.gBrowser.selectedTab.getAttribute(membership),
      "other window",
    );
    assert.equal(ctx.prefs.get(RELEASE_NOTES_PREFS.promptShown), true);
  }));

Deno.test("release notes keep synchronous TabOpen attribution and prompt policy", () =>
  fixture(async ({ initialized, restored, current, prefs, run }) => {
    initialized.resolve();
    restored.resolve();
    prefs.set(RELEASE_NOTES_PREFS.confirmed, true);
    current.win.tabOpen = (tab) => tab.setAttribute(membership, "assigned");
    await run();
    assert.deepEqual(current.selected, [notes]);
    assert.equal(
      current.win.gBrowser.selectedTab.getAttribute(membership),
      "assigned",
    );
    prefs.set(RELEASE_NOTES_PREFS.mode, "disabled");
    await run();
    assert.deepEqual(current.opened, [notes]);
  }));

Deno.test("release notes do not assign membership when Workspaces is disabled", () =>
  fixture(async ({ initialized, restored, current, prefs, run }) => {
    prefs.set("floorp.workspaces.enabled", false);
    initialized.resolve();
    restored.resolve();
    await run();
    assert.deepEqual(current.selected, [notes, choice]);
    assert.equal(
      current.win.gBrowser.selectedTab.getAttribute(membership),
      undefined,
    );
  }));

Deno.test("a closing window cannot consume the one-time prompt", () =>
  fixture(async ({ initialized, restored, current, prefs, run }) => {
    initialized.resolve();
    restored.resolve();
    current.win.tabOpen = () => current.win.closed = true;
    await run();
    assert.deepEqual(current.opened, [notes]);
    assert.deepEqual(current.selected, []);
    assert(!prefs.has(RELEASE_NOTES_PREFS.promptShown));
  }));

Deno.test("late browser UI is awaited, window unload cancels the wait", async () => {
  for (const close of [false, true]) {
    await fixture(async ({ initialized, restored, current, prefs, run }) => {
      initialized.resolve();
      restored.resolve();
      current.win.gBrowserInit.delayedStartupFinished = false;
      const showing = run();
      await current.waiting.promise;
      assert.deepEqual(current.opened, []);
      if (close) {
        current.win.closed = true;
        current.events.dispatchEvent(new Event("unload"));
      } else {
        current.win.gBrowserInit.delayedStartupFinished = true;
        current.chrome.resolve();
      }
      await showing;
      assert.deepEqual(current.selected, close ? [] : [notes, choice]);
      assert.equal(prefs.has(RELEASE_NOTES_PREFS.promptShown), !close);
    });
  }
});

Deno.test("failed native restore leaves startup tabs and prompt state untouched", () =>
  fixture(async ({ initialized, restored, current, prefs, run }) => {
    const showing = run();
    initialized.resolve();
    restored.reject(new Error("restore failed"));
    await assert.rejects(showing, /restore failed/);
    assert.deepEqual(current.opened, []);
    assert(!prefs.has(RELEASE_NOTES_PREFS.promptShown));
  }));

Deno.test("late version information determines whether to show notes", () =>
  fixture(async ({ initialized, restored, current, run }) => {
    const version = Promise.withResolvers<boolean>();
    initialized.resolve();
    restored.resolve();
    const showing = run(version.promise);
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(current.opened, []);
    version.resolve(false);
    await showing;
    assert.deepEqual(current.selected, [choice]);
  }));
