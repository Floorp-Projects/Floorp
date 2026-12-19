// SPDX-License-Identifier: MPL-2.0

import { assertEquals } from "@std/assert";

Deno.test("The packaged workspace modal uses image sources allowed by Firefox Debug", async () => {
  const html = await Deno.readTextFile(
    "browser-features/pages-modal-child/index.html",
  );
  const policy = html.match(
    /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/,
  )?.[1];
  const sources = policy?.match(/\bimg-src\s+([^;]+)/)?.[1].trim().split(/\s+/);
  assertEquals(sources, ["chrome:", "moz-icon:"]);
});

Deno.test("The packaged profile manager uses sources allowed by Firefox Debug", async () => {
  const html = await Deno.readTextFile(
    "browser-features/pages-profile-manager/index.html",
  );
  const policy = html.match(
    /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/,
  )?.[1];
  assertEquals(
    policy,
    "default-src chrome:; img-src chrome: moz-icon:; style-src chrome:; object-src 'none'",
  );
});

Deno.test("Floorp Start allows wallpaper images and uses packaged stylesheets", async () => {
  const html = await Deno.readTextFile(
    "browser-features/pages-newtab/index.html",
  );
  const policy = html.match(
    /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/,
  )?.[1];
  assertEquals(
    policy?.match(/\bstyle-src\s+([^;]+)/)?.[1],
    "chrome: 'unsafe-inline'",
  );
  assertEquals(
    policy?.match(/\bimg-src\s+([^;]+)/)?.[1],
    "chrome: moz-icon: https: blob: data:",
  );
});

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

Deno.test("Startup null-guard patches match in production and local builds", async () => {
  // These three patches fix console errors that fired on every launch
  // (see Floorp#3317): the shell-service lazy getter throwing when the
  // contract is unregistered in the build, DefaultBrowserCheck
  // dereferencing a null top window, and AIWindow toggling attributes
  // on a missing #main-window root. Production builds apply the
  // common patches to the Runtime source; local extracted builds use
  // the moz-src tools patches. Keep the changes identical.
  const mappings = [
    [
      "shell-service-unavailable-contract.patch",
      "moz-src-browser-components-shell-ShellService.sys.patch",
      "browser/components/shell/ShellService.sys.mjs",
    ],
    [
      "default-browser-check-window-guard.patch",
      "moz-src-browser-components-DefaultBrowserCheck.sys.patch",
      "browser/components/DefaultBrowserCheck.sys.mjs",
    ],
    [
      "aiwindow-main-window-guard.patch",
      "moz-src-browser-components-aiwindow-ui-modules-AIWindow.sys.patch",
      "browser/components/aiwindow/ui/modules/AIWindow.sys.mjs",
    ],
  ] as const;
  for (const [commonName, toolsName, sourcePath] of mappings) {
    const source = await Deno.readTextFile(
      `.github/patches/floorp-runtime/common/${commonName}`,
    );
    const packed = await Deno.readTextFile(`tools/patches/${toolsName}`);
    assertEquals(
      packed.replaceAll("\r\n", "\n"),
      source.replaceAll("\r\n", "\n").replaceAll(
        sourcePath,
        `moz-src/${sourcePath}`,
      ),
      toolsName,
    );
  }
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
