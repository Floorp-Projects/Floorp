// SPDX-License-Identifier: MPL-2.0

import { assertEquals } from "@std/assert";

// Production patches source modules before packaging; local browser tests patch
// extracted modules. Keep the actual changes identical across both build paths.
Deno.test("Firefox 162 session and split patches match in production and local builds", async () => {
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
      "browser/components/sessionstore/session.schema.json",
      "moz-src/browser/components/sessionstore/session.schema.json",
      "browser-modules-sessionstore-session.schema.patch",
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

Deno.test("Private container identity patch matches in production and local builds", async () => {
  const source = await Deno.readTextFile(
    ".github/patches/floorp-runtime/common/private-container-identity.patch",
  );
  const packed = await Deno.readTextFile(
    "tools/patches/private-container-identity.patch",
  );
  assertEquals(
    packed.replaceAll("\r\n", "\n"),
    source.replaceAll("\r\n", "\n").replaceAll(
      "toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs",
      "moz-src/toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs",
    ),
  );

  // The marker must be bound to containers.json rather than a profile pref.
  assertEquals(
    source.includes("floorp.privateContainer.userContextId"),
    false,
    "private-container identity must not use a stale numeric pref",
  );
  assertEquals(
    source.includes("+    this._readSerializedFloorpPrivateContainers(bytes);"),
    true,
    "shared store opening must migrate serialized markers",
  );
  assertEquals(
    source.includes("+    this._floorpPrivateContainers().clear();"),
    true,
    "resetDefault must clear private-container markers",
  );
  assertEquals(
    source.includes(
      "+    this._floorpPrivateContainers().delete(userContextId);",
    ),
    true,
    "remove must clear the deleted identity's marker",
  );
  assertEquals(
    source.includes(
      "const bytes = this._serializeWithFloorpPrivateContainers();",
    ),
    true,
    "save must serialize the marker into containers.json",
  );
});

Deno.test("Runtime refcount patch uses LF cargo checksums", async () => {
  const patch = await Deno.readTextFile(
    "tools/firefox-product-tests/runtime-refcount-logging.patch",
  );
  const lfChecksums = {
    "src/lib.rs":
      "93d810666f7671e5f641da9f1f609fd4f30c6241e61e5fd8ac5c5377fb532123",
    "src/scheduler.rs":
      "b71c6088ac1d73627efb3c3c1c0b3c1229cd44780cf37654e8422bbf3b23a6f9",
  };
  // These are the hashes produced when the same patched files are materialized
  // with Windows CRLF line endings. Cargo checksums in Mozilla CI use LF bytes.
  const crlfChecksums = {
    "src/lib.rs":
      "53e9b3dc3761e669ec76254930df64830ee7007442b7cd04fd7768acbf809c4b",
    "src/scheduler.rs":
      "b576998b4988777eb8843667fa17248846a456969b09986e6f150b0262723d1e",
  };

  for (const [path, hash] of Object.entries(lfChecksums)) {
    assertEquals(
      patch.includes(`"${path}":"${hash}"`),
      true,
      `${path} must use the LF cargo checksum`,
    );
  }
  for (const [path, hash] of Object.entries(crlfChecksums)) {
    assertEquals(
      patch.includes(`"${path}":"${hash}"`),
      false,
      `${path} must not use the CRLF cargo checksum`,
    );
  }
});
