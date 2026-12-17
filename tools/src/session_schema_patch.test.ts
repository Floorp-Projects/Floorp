// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals } from "@std/assert";

const SOURCE_PATCH =
  ".github/patches/floorp-runtime/common/tab-state-and-split-view.patch";
const PACKED_PATCH =
  "tools/patches/browser-modules-sessionstore-session.schema.patch";
const SOURCE_SCHEMA_PATH =
  "browser/components/sessionstore/session.schema.json";
const PACKED_SCHEMA_PATH =
  "moz-src/browser/components/sessionstore/session.schema.json";

function extractPatchPart(source: string, sourcePath: string): string {
  const parts = source.replaceAll("\r\n", "\n").split("diff --git ").slice(1);
  const matching = parts.filter((part) =>
    part.startsWith(`a/${sourcePath} b/${sourcePath}\n`)
  );
  assertEquals(matching.length, 1, `schema patch part for ${sourcePath}`);
  return "diff --git " + matching[0];
}

Deno.test("SessionStore can save a closed tab's disabled capabilities", async () => {
  const source = await Deno.readTextFile(
    ".github/patches/floorp-runtime/common/session-docshell-capabilities.patch",
  );
  const packed = await Deno.readTextFile(
    "tools/patches/browser-modules-sessionstore-session-capabilities.schema.patch",
  );
  const patch = extractPatchPart(source, SOURCE_SCHEMA_PATH);
  assertEquals(
    packed.replaceAll("\r\n", "\n"),
    patch.replaceAll(SOURCE_SCHEMA_PATH, PACKED_SCHEMA_PATH),
  );

  // Constrain the existing property without redefining it or admitting other keys.
  const lines = patch.split("\n").slice(4);
  assert(!lines.some((line) => line.startsWith("-")));
  const added = lines.filter((line) => line.startsWith("+"))
    .map((line) => line.slice(1)).join("\n");
  // The tab-state patch extends the same object. A later duplicate key
  // could silently replace the capability pattern when the schema is parsed.
  const tabState = extractPatchPart(
    await Deno.readTextFile(SOURCE_PATCH),
    SOURCE_SCHEMA_PATH,
  );
  assertEquals(
    (patch + "\n" + tabState).match(/^\+\s*"disallow"\s*:/gm)?.length,
    1,
    "declare tab.disallow exactly once across the session schema patches",
  );
  assert(/"disallow": \{[^}]*"type": "string"/.test(tabState));
  const constraints = JSON.parse(`{${added.trimEnd().replace(/,$/, "")}}`);
  assertEquals(Object.keys(constraints), ["patternProperties"]);
  assertEquals(Object.keys(constraints.patternProperties), ["^disallow$"]);
  const format = new RegExp(
    constraints.patternProperties["^disallow$"].pattern,
  );

  // Both native CollectDocShellCapabilities implementations use this order.
  // An empty list clears a previous restriction. JavaScript is not serialized.
  const names = [
    "MetaRedirects",
    "Subframes",
    "Images",
    "Media",
    "DNSPrefetch",
    "WindowControl",
    "Auth",
    "ContentRetargeting",
    "ContentRetargetingOnChildren",
  ];
  for (let mask = 0; mask < 2 ** names.length; mask++) {
    const emitted = names.filter((_, i) => mask & (1 << i)).join(",");
    assert(format.test(emitted), `expected native disallow value: ${emitted}`);
  }
  for (
    const invalid of [
      "Javascript",
      "unknown",
      "Images,",
      ",Images",
      "Images,,Media",
      "Images Media",
      "Images,Javascript",
      "Images\n",
    ]
  ) {
    assert(!format.test(invalid), `unexpected disallow value: ${invalid}`);
  }
});

Deno.test("Firefox 162 session schema accepts Floorp tab state keys", async () => {
  const source = await Deno.readTextFile(SOURCE_PATCH);
  const schemaPatch = extractPatchPart(source, SOURCE_SCHEMA_PATH);
  const expectedKeys = [
    "floorpWorkspaceId",
    "floorpLastShowWorkspaceId",
    "floorpDisableHistory",
    "floorpSplitViewGroupId",
    "floorpSSB",
  ];
  for (const key of expectedKeys) {
    assert(
      schemaPatch.includes(`"${key}": {`),
      `schema patch must accept ${key}`,
    );
  }
  assert(
    /"disallow": \{[^}]*"type": "string"/.test(schemaPatch),
    "TabState persists disabled docshell capabilities as a string",
  );
  const disableStart = schemaPatch.indexOf('"floorpDisableHistory"');
  const disableEnd = schemaPatch.indexOf('"floorpSplitViewGroupId"');
  assert(
    disableStart >= 0 && disableEnd > disableStart,
    "disable block bounds",
  );
  const disableBlock = schemaPatch.slice(disableStart, disableEnd);
  assert(
    disableBlock.includes('"Floorp private-container history suppression"'),
    "floorpDisableHistory must be documented in the schema patch",
  );
  assert(
    disableBlock.includes('"boolean"'),
    "floorpDisableHistory must keep accepting legacy boolean states",
  );

  const packed = await Deno.readTextFile(PACKED_PATCH);
  assertEquals(
    packed.replaceAll("\r\n", "\n"),
    schemaPatch.replaceAll(SOURCE_SCHEMA_PATH, PACKED_SCHEMA_PATH),
    "production and extracted-build schema patches must stay identical",
  );
});

Deno.test("closed tab IDs are available while window restoration is pending", async () => {
  const patch = extractPatchPart(
    await Deno.readTextFile(SOURCE_PATCH),
    "browser/components/sessionstore/SessionStore.sys.mjs",
  );
  const hunk = patch.split(/^@@.*@@.*$/m).find((part) =>
    part.includes("WINDOW_RESTORE_IDS.set(window, ID)")
  );
  assert(hunk);
  const additions = hunk.split("\n").filter((line) => line.startsWith("+"))
    .map((line) => line.slice(1)).join("\n");
  // Exercise the actual additions at the point the pending state becomes
  // visible to SessionSaver, before #restoreWindow resets IDs.
  const queue = new Function(`
    return new class {
      #windowIds = new Map();
      #nextClosedId = 10;
      enqueue(window, state, ID) {
        if (window.id) this.#windowIds.set(window, window.id);
        ${additions}
      }
    }();
  `)();
  const existing = { closedId: 0, sourceWindowId: 4 };
  const entries: Array<
    { closedId?: number; sourceWindowId?: string | number }
  > = [existing, {}, { closedId: 2 }, { sourceWindowId: 5 }];
  const state = { windows: [{ _closedTabs: entries }, {}] };
  queue.enqueue({ id: "window1" }, state, "pending1");
  assertEquals(entries, [
    { closedId: 0, sourceWindowId: 4 },
    { closedId: 10, sourceWindowId: "window1" },
    { closedId: 2, sourceWindowId: "window1" },
    { closedId: 11, sourceWindowId: 5 },
  ]);
  const snapshot = {
    entries: [{ url: "about:robots" }],
    selected: 1,
    index: 1,
  };
  const win = { selected: 2, _closedTabs: [{ state: snapshot }] };
  queue.enqueue({ id: "window2" }, { windows: [win] }, "pending3");
  assertEquals(win.selected, 2);
  assertEquals<unknown>(snapshot, {
    entries: [{ url: "about:robots" }],
    index: 1,
  });
  const pending = {};
  queue.enqueue({}, { windows: [{ _closedTabs: [pending] }] }, "pending2");
  assertEquals(pending, { closedId: 13, sourceWindowId: "pending2" });
});
