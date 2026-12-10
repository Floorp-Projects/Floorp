// SPDX-License-Identifier: MPL-2.0

import { assert, assertEquals, assertMatch } from "@std/assert";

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
  assertMatch(
    schemaPatch,
    /^\+\s*"disallow": \{\n\+\s*"type": "string"\n\+\s*\},/m,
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
