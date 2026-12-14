// SPDX-License-Identifier: MPL-2.0

import { assertEquals } from "@std/assert";

// Run the actual Workspaces static overrides. The native browser fixture tests
// the controllers in isolation, without the static bundle.
const file = new URL(
  "../../browser-features/chrome/static/overrides/modules/workspaces/index.ts",
  import.meta.url,
);
const source = (await Deno.readTextFile(file))
  .replaceAll('from "./', 'from "' + new URL(".", file).href)
  .replace(/^import .* from "#features-chrome\/.*";$/gm, "")
  .replace(
    "const { PrivateBrowsingUtils }",
    `export function install({
      globalThis, console, Workspaces, Services, ChromeUtils
    }) {
    const window = globalThis;
    const WORKSPACE_ENABLED_PREF_NAME = "floorp.workspaces.enabled";
    const { PrivateBrowsingUtils }`,
  )
  .replace("export const overrides", "const overrides") +
  "\nfor (const override of overrides) override();\n}";
const { install } = await import(
  "data:application/typescript," + encodeURIComponent(source)
);

type Options = { private?: boolean; userContextId?: number };
function fixture(isPrivate: boolean, pending = false) {
  const calls: (Options | undefined)[] = [];
  const logs: unknown[][] = [];
  const open = (_url: string, _where: string, options?: Options) => {
    calls.push(options);
  };
  const log = (...args: unknown[]) => logs.push(args);
  const win = {
    BrowserCommands: { openTab(_options: { url: string }) {} },
    openTrustedLinkIn: open,
    openUILinkIn: open,
  };
  install({
    globalThis: win,
    console: { log, debug: log, error: log },
    Services: {
      prefs: { getBoolPref: () => true, getIntPref: () => 0 },
      obs: { notifyObservers() {} },
    },
    ChromeUtils: {
      importESModule: () => ({
        PrivateBrowsingUtils: { isWindowPrivate: () => isPrivate },
      }),
    },
    Workspaces: {
      getCtx: () =>
        isPrivate ? null : {
          getCurrentWorkspaceUserContextId: () => 37,
          canOpenWorkspaceTab: () => !pending,
        },
    },
  });
  return { win, calls, logs };
}

const url = "https://example.invalid/private-marker";
Deno.test("Private links reach Gecko without consulting the ordinary workspace default", () => {
  for (
    const [isPrivate, pending] of [[false, false], [false, true], [true, false]]
  ) {
    const { win, calls } = fixture(isPrivate, pending);
    const options: Options = isPrivate ? {} : { private: true };
    for (const where of isPrivate ? ["tab"] : ["window", "chromeless"]) {
      for (const open of [win.openTrustedLinkIn, win.openUILinkIn]) {
        open(url, where, options);
        open(url, where, { ...options, userContextId: 0 });
        assertEquals(calls.splice(0), [options, {
          ...options,
          userContextId: 0,
        }]);
      }
    }
  }
});

Deno.test("Workspaces links and new-tab commands never log the URL", () => {
  for (const isPrivate of [true, false]) {
    const { win, calls, logs } = fixture(isPrivate);
    win.openTrustedLinkIn(url, "tab");
    win.openUILinkIn(url, "tab");
    win.BrowserCommands.openTab({ url });
    assertEquals(calls.length, 3);
    assertEquals(JSON.stringify(logs).includes(url), false);
  }
});

Deno.test("ordinary links retain workspace defaults, explicit choices and pending guards", () => {
  for (const pending of [true, false]) {
    const { win, calls } = fixture(false, pending);
    for (const open of [win.openTrustedLinkIn, win.openUILinkIn]) {
      open(url, "tab");
      open(url, "tab", { userContextId: 0 });
    }
    const expected = pending ? [0, 0] : [37, 0, 37, 0];
    assertEquals(calls.map((options) => options?.userContextId), expected);
  }
});
