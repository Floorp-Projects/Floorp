// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertStringIncludes } from "@std/assert";

Deno.test("single-tab visibility is identical in source and extracted Runtime patches", async () => {
  const file = "single-tab-visibility.patch";
  const target = "browser/components/tabbrowser/Tabbrowser.sys.mjs";
  const read = async (dir: string) =>
    (await Deno.readTextFile(dir + "/" + file)).replaceAll("\r\n", "\n");
  const source = await read(".github/patches/floorp-runtime/common");
  const extracted = await read("tools/patches");
  assertStringIncludes(source, `diff --git a/${target} b/${target}\n`);
  assertStringIncludes(source, "+  get floorpSingleTabVisibility() {");
  assertEquals(
    source.split("aOptions?.floorpSingleTab === true").length - 1,
    2,
    "both operations require explicit opt-in",
  );
  assertEquals(extracted, source.replaceAll(target, `moz-src/${target}`));
});
