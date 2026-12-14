// SPDX-License-Identifier: MPL-2.0

import { assertEquals } from "@std/assert";
import {
  HOST_BUILD_ID,
  HOST_SCHEMA,
  localBuildIdentity,
} from "../../browser-features/modules/modules/feature-host/FeatureHostBuild.ts";

const id = "01a27600-25c7-7659-aa99-5591198a32fc";

Deno.test("local recovery identifies the current host compatibility contract independently of any package", () => {
  assertEquals(HOST_SCHEMA, 2);
  assertEquals(HOST_BUILD_ID, "m0-schema-2");
  assertEquals(localBuildIdentity("12.21.2", id), {
    version: "12.21.2",
    core: id,
  });
});

Deno.test("invalid build inputs stay local to their field and cannot inject text into recovery", () => {
  const unreadable = {
    toString: () => {
      throw new Error("unexpected coercion");
    },
  };
  for (
    const bad of [
      "",
      " ",
      null,
      undefined,
      17,
      unreadable,
      [],
      true,
      "https://private.invalid/title",
      "a".repeat(5000),
    ]
  ) {
    assertEquals(localBuildIdentity(bad, id), { version: null, core: id });
    assertEquals(localBuildIdentity("12.21.2", bad), {
      version: "12.21.2",
      core: null,
    });
  }
  for (const suffix of ["\n", "/profile", "?query", " title", "\u202e"]) {
    assertEquals(localBuildIdentity("12.21.2" + suffix, id + suffix), {
      version: null,
      core: null,
    });
  }
});
