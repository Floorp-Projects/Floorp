// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertStrictEquals } from "@std/assert";

const file = "split-view-restored-pair.patch";
const target = "browser/components/tabbrowser/Tabbrowser.sys.mjs";

Deno.test("restored pair handling matches between source and extracted Runtime", async () => {
  const source = await Deno.readTextFile(
    ".github/patches/floorp-runtime/common/" + file,
  );
  const local = await Deno.readTextFile("tools/patches/" + file);
  assertEquals(local, source.replaceAll(target, "moz-src/" + target));
});

Deno.test("only the exact visible normal pair bypasses native split creation", async () => {
  const patch = await Deno.readTextFile("tools/patches/" + file);
  const body = patch.split("\n").filter((line) =>
    line.startsWith("+") && !line.startsWith("+++")
  ).map((line) => line.slice(1)).join("\n");
  const fallback = Symbol("native path");
  const doc = {};
  const native = {
    isConnected: true,
    hidden: false,
    ownerDocument: doc,
    tabs: [] as unknown[],
  };
  const pair = [0, 1].map((i) => ({
    splitview: native,
    isConnected: true,
    closing: false,
    hidden: false,
    ownerDocument: doc,
    hiddenBy: "",
    "floorp.splitViewPaneIndex": String(i),
    "floorp.splitViewGroupId": "legacy",
  }));
  native.tabs = pair;
  const win = { private: false };
  const browser = {
    documentGlobal: win,
    document: doc,
    activeSplitView: native,
  };
  let reads = 0;
  const lazy = {
    PrivateBrowsingUtils: { isWindowPrivate: (w: typeof win) => w.private },
    SessionStore: {
      getCustomTabValue: (tab: Record<string, string>, key: string) => {
        reads++;
        return tab[key];
      },
    },
  };
  // Exercise the exact hunk. Falling through must leave the existing
  // Runtime validation, ID allocation and telemetry in charge.
  const retry = new Function(
    "lazy",
    "fallback",
    "tabs",
    "id",
    "insertBefore",
    "trigger",
    body + "\nreturn fallback;",
  ).bind(browser, lazy, fallback);
  function request(
    tabs: unknown[] = pair,
    id: unknown = "legacy",
    insertBefore = tabs[0],
    trigger: unknown = null,
  ) {
    return retry(tabs, id, insertBefore, trigger);
  }
  assertStrictEquals(request([...pair]), native);
  win.private = true;
  reads = 0;
  assertStrictEquals(request(), fallback);
  assertEquals(reads, 0, "no private metadata read");
  win.private = false;
  for (const id of [null, 1, "", "other", "x".repeat(129)]) {
    assertStrictEquals(request(pair, id), fallback);
  }
  for (
    const tabs of [[pair[0]], [pair[0], pair[0]], [...pair].reverse(), [
      pair[0],
      pair[1],
      pair[1],
    ]]
  ) assertStrictEquals(request(tabs), fallback);
  const incomplete = [pair[0]];
  incomplete.length = 2;
  assertStrictEquals(request(incomplete), fallback, "missing second pane");
  assertStrictEquals(request(pair, "legacy", pair[1]), fallback);
  for (const trigger of ["menu_add", "menu_open", ""]) {
    assertStrictEquals(request(pair, "legacy", pair[0], trigger), fallback);
  }
  function changed(target: object, patch: Record<string, unknown>) {
    const saved = { ...target };
    Object.assign(target, patch);
    try {
      assertStrictEquals(
        request(),
        fallback,
        JSON.stringify(Object.keys(patch)),
      );
    } finally {
      Object.assign(target, saved);
    }
  }
  changed(browser, { activeSplitView: null });
  changed(native, { tabs: [...pair, {}] });
  for (const element of [native, ...pair]) {
    changed(element, { ownerDocument: {} });
    changed(element, { isConnected: false });
    changed(element, { hidden: true });
  }
  for (const tab of pair) {
    changed(tab, { closing: true });
    changed(tab, { splitview: null });
    changed(tab, { hiddenBy: "peer" });
    changed(tab, { "floorp.splitViewGroupId": "" });
    changed(tab, { "floorp.splitViewPaneIndex": "unavailable" });
  }
  assertStrictEquals(request(), native);
});
