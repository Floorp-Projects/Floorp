// SPDX-License-Identifier: MPL-2.0

import { assertEquals } from "@std/assert";

// Production patches source modules before packaging; local browser tests patch
// extracted modules. Keep the actual changes identical across both build paths.
Deno.test("Firefox 159 session and split patches match in production and local builds", async () => {
  const source = await Deno.readTextFile(
    ".github/patches/floorp-runtime/common/tab-state-and-split-view.patch",
  );
  const patches = source.replaceAll("\r\n", "\n").split("diff --git ").slice(1);
  const mappings = [
    [
      "browser/components/tabbrowser/Tabbrowser.sys.mjs",
      "moz-src/browser/components/tabbrowser/Tabbrowser.sys.mjs",
      "browser-chrome-browser-content-browser-tabbrowser-tabbrowser.patch",
    ],
    [
      "browser/components/sessionstore/SessionStore.sys.mjs",
      "moz-src/browser/components/sessionstore/SessionStore.sys.mjs",
      "browser-modules-sessionstore-SessionStore.sys.patch",
    ],
    [
      "browser/components/sessionstore/TabState.sys.mjs",
      "moz-src/browser/components/sessionstore/TabState.sys.mjs",
      "browser-modules-sessionstore-TabState.sys.patch",
    ],
    [
      "browser/themes/shared/tabbrowser/content-area.css",
      "browser/chrome/browser/skin/classic/browser/tabbrowser/content-area.css",
      "browser-chrome-browser-skin-classic-browser-tabbrowser-content-area.patch",
    ],
  ];
  assertEquals(patches.length, mappings.length);
  for (const [sourcePath, packedPath, filename] of mappings) {
    const matching = patches.filter((part) =>
      part.startsWith(`a/${sourcePath} b/${sourcePath}\n`)
    );
    assertEquals(matching.length, 1, sourcePath);
    const expected = ("diff --git " + matching[0]).replaceAll(
      sourcePath,
      packedPath,
    );
    const actual = await Deno.readTextFile(`tools/patches/${filename}`);
    assertEquals(actual.replaceAll("\r\n", "\n"), expected, filename);
  }
});

Deno.test("duplicateTab strips only the trial's recognized identity from the new tab state", async () => {
  const patch = await Deno.readTextFile(
    "tools/patches/browser-modules-sessionstore-SessionStore.sys.patch",
  );
  const key = "floorp-core-tab-id";
  const hunks = patch.split(/^@@ .*@@.*$/m).filter((hunk) =>
    hunk.includes(key)
  );
  assertEquals(hunks.length, 1);
  const hunk = hunks[0];
  const restore = hunk.indexOf("this.#restoreTab(newTab, tabState,");
  assertEquals(restore > hunk.indexOf(key), true);
  const added = hunk.slice(0, restore).split("\n")
    .filter((line) => line.startsWith("+"))
    .map((line) => line.slice(1)).join("\n");
  const duplicate = new Function(
    "tabState",
    '"use strict";\n' + added + "\nreturn tabState;",
  );
  const id = "v1:" + crypto.randomUUID();
  const annotation = { floorpWorkspaceId: "a", floorpSplitViewGroupId: "pair" };
  const extData = Object.freeze({ ...annotation, [key]: id });
  const source = Object.freeze({ extData, index: 2 });
  assertEquals(duplicate(source), { extData: annotation, index: 2 });
  assertEquals(source.extData[key], id);
  for (const unknown of ["", "v1:bad", "v2:" + crypto.randomUUID(), null]) {
    const original = { extData: { ...annotation, [key]: unknown } };
    assertEquals(duplicate(original), {
      extData: { ...annotation, [key]: unknown },
    });
  }
  assertEquals(duplicate({ index: 1 }), { index: 1 });
});

Deno.test("Workspace Sync engine registration matches in production and local builds", async () => {
  const source = await Deno.readTextFile(
    ".github/patches/floorp-runtime/common/workspace-sync.patch",
  );
  const packed = await Deno.readTextFile(
    "tools/patches/modules-services-sync-service.sys.patch",
  );
  assertEquals(
    packed,
    source.replaceAll(
      "services/sync/modules/service.sys.mjs",
      "modules/services-sync/service.sys.mjs",
    ),
  );
});

Deno.test("Crashed tab session history patch matches in production and local builds", async () => {
  const source = await Deno.readTextFile(
    ".github/patches/floorp-runtime/common/crashed-tab-session-history.patch",
  );
  const packed = await Deno.readTextFile(
    "tools/patches/browser-modules-sessionstore-SessionStore-crashed-tab-history.sys.patch",
  );
  assertEquals(
    packed.replaceAll("\r\n", "\n"),
    source.replaceAll("\r\n", "\n").replaceAll(
      "browser/components/sessionstore/SessionStore.sys.mjs",
      "moz-src/browser/components/sessionstore/SessionStore.sys.mjs",
    ),
  );
  // The parent-side history must be collected before the browser enters the
  // crashed state, because SessionStore ignores updates for crashed browsers.
  const lines = source.replaceAll("\r\n", "\n").split("\n");
  const call = lines.indexOf(
    "+    this.#collectSessionHistoryOnCrash(aBrowser);",
  );
  assertEquals(call >= 0, true);
  assertEquals(lines[call + 1], "     this.#enterCrashedState(aBrowser);");
});
