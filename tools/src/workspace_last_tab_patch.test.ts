// SPDX-License-Identifier: MPL-2.0

import {
  assert,
  assertEquals,
  assertNotStrictEquals,
  assertStrictEquals,
} from "@std/assert";

Deno.test("workspace last-tab protection matches in production and local Runtime patches", async () => {
  const sourcePath = "browser/components/tabbrowser/Tabbrowser.sys.mjs";
  const source = await Deno.readTextFile(
    ".github/patches/floorp-runtime/common/workspace-last-tab.patch",
  );
  const local = await Deno.readTextFile(
    "tools/patches/workspace-last-tab.patch",
  );
  assertEquals(
    local.replaceAll("\r\n", "\n"),
    source.replaceAll("\r\n", "\n").replaceAll(
      sourcePath,
      `moz-src/${sourcePath}`,
    ),
  );
});

Deno.test("the Runtime invalidates only the pending tab load and retains no navigation data", async () => {
  const patch = await Deno.readTextFile(
    "tools/patches/workspace-last-tab.patch",
  );
  const additions = patch.split(/^@@[^\n]*\n/m).map((hunk) =>
    hunk.split("\n").filter((line) => line.startsWith("+")).map((line) =>
      line.slice(1)
    ).join("\n")
  );
  const read = additions.find((hunk) => hunk.includes("floorpTabLoadToken("));
  const init = additions.find((hunk) => hunk.includes("new WeakMap("));
  const revoke = additions.find((hunk) => hunk.includes(".delete(browser)"));
  assert(read && init && revoke);
  const { owner, request } = new Function(`
    ${init}
    return {
      owner: {document:{},${read}},
      request(browser) { ${revoke} }
    };
  `)();
  const tab = () => ({
    ownerDocument: owner.document,
    isConnected: true,
    linkedBrowser: {},
  });
  const a = tab(), b = tab();
  const first = owner.floorpTabLoadToken(a);
  const second = owner.floorpTabLoadToken(b);
  assert(first && second && Object.isFrozen(first));
  assertEquals(Reflect.ownKeys(first), []);
  assertNotStrictEquals(first, second);
  request(b.linkedBrowser);
  assertStrictEquals(owner.floorpTabLoadToken(a), first);
  assertNotStrictEquals(owner.floorpTabLoadToken(b), second);
  request(a.linkedBrowser);
  assertNotStrictEquals(owner.floorpTabLoadToken(a), first);
  a.isConnected = false;
  b.ownerDocument = {};
  assertEquals(owner.floorpTabLoadToken(a), null);
  assertEquals(owner.floorpTabLoadToken(b), null);
});
